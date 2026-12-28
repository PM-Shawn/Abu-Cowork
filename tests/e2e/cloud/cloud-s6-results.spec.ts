/**
 * S6 结果回到电脑, in the real Electron shell against a real server (tests/e2e/cloud/cloudHelpers.ts).
 * Each cloud task works in a folder of this computer it was sent with, in a real environment of
 * the server, driven by scripted model replies; the spec then reads the folder, the card of the
 * files the write-back changed, and what the conversation says.
 */
import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import type { ElectronApplication, Page } from 'playwright';
import {
  closeAbuElectron,
  configureLocalMockProvider,
  createElectronDataRoot,
  pressWhenSettled,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from '../electronHelpers';
import { startOpenAiMock, type OpenAiMock } from '../openAiMock';
import {
  answerOpenDialog,
  buildCloudServer,
  buildTaskImage,
  chooseComposerFolder,
  chooseRunLocation,
  cloudReplyFiles,
  CloudServer,
  cloudTaskFinished,
  cloudTaskModel,
  cloudTaskStatus,
  eventually,
  makeFolder,
  openAbu,
  pairAndCarry,
  requireDocker,
  saveEvidence,
  sendMessage,
  writeBackCard,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27883;
const TASK_TIMEOUT = 90_000;

// write_file overwrites only a file the task has read, so the scripts change existing files with commands.
const SCRIPTS: Record<string, CloudStep[]> = {
  改方案: [
    { tool: 'run_command', input: { command: "printf '方案第二版\\n' > 方案.md" } },
    { tool: 'write_file', input: { path: '小结.md', content: '这周的小结\n' } },
    { tool: 'run_command', input: { command: 'rm 旧稿.md' } },
    { tool: 'present_files', input: { files: [{ path: '/workspace/小结.md' }] } },
    { reply: '方案改好了。' },
  ],
  加上标记: [
    { tool: 'edit_file', input: { path: '校对.txt', old_content: '原稿', new_content: '原稿（已核对）' } },
    { reply: '核对完成。' },
  ],
  等一下再改: [
    { tool: 'run_command', input: { command: 'sleep 12' } },
    { tool: 'run_command', input: { command: "printf '云端的甲\\n' > 甲.md && printf '云端的乙\\n' > 乙.md && rm 丙.md" } },
    { reply: '等完也改好了。' },
  ],
  晚点交结果: [
    { tool: 'run_command', input: { command: 'sleep 12' } },
    { tool: 'write_file', input: { path: '报告.md', content: '云端写的报告\n' } },
    { reply: '报告写好了。' },
  ],
  写到一半: [
    { tool: 'write_file', input: { path: '草稿.md', content: '写好的一半\n' } },
    { tool: 'run_command', input: { command: 'sleep 120' } },
    { reply: '全部写好了。' },
  ],
  写一份结果: [
    { tool: 'write_file', input: { path: 'result.md', content: '云端的结果\n' } },
    { tool: 'present_files', input: { files: [{ path: '/workspace/result.md' }] } },
    { reply: '结果写好了。' },
  ],
};

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;
let mock: OpenAiMock | undefined;

async function prepare(model = cloudTaskModel(SCRIPTS)): Promise<Page> {
  dataRoot = createElectronDataRoot();
  mock = await startOpenAiMock(model);
  server = new CloudServer(dataRoot.rootDir, { port: PORT });
  await server.start();
  const opened = await openAbu(dataRoot);
  app = opened.app;
  const page = opened.page;
  await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
  await pairAndCarry(page, server);
  return page;
}

/** Sends `message` as a cloud task working in `folder`. */
async function sendWithFolder(page: Page, folder: string, message: string): Promise<void> {
  await chooseRunLocation(page, '云端');
  await chooseComposerFolder(app!, page, folder);
  await sendMessage(page, message);
}

function read(folder: string, name: string): string {
  return fs.readFileSync(path.join(folder, name), 'utf8');
}

/** The state of every run the server keeps. */
function runStates(): string[] {
  return server!.query<{ state: string }>('SELECT state FROM runs').map(({ state }) => state);
}

async function waitForUploadedTask(page: Page): Promise<void> {
  // Stop is also available during preparation. Only change the source folder after upload.
  await expect(page.getByRole('button', { name: '停止', exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
  await eventually(() => runStates().includes('running'), 'the server starts the task with the uploaded folder', TASK_TIMEOUT);
}

test.describe('S6 结果回到电脑', () => {
  test.describe.configure({ timeout: 180_000 });

  test.beforeAll(() => {
    requireDocker();
    buildCloudServer();
    buildTaskImage();
  });

  test.afterEach(async () => {
    if (app) await closeAbuElectron(app);
    app = undefined;
    await server?.stop();
    server = undefined;
    await mock?.close();
    mock = undefined;
    if (dataRoot) removeElectronDataRoot(dataRoot);
    dataRoot = undefined;
  });

  test('S6 Given the task worked in a folder of this computer, When it finishes online, Then the reply shows the card of a local turn and 撤销 puts the folder back', async () => {
    const page = await prepare();
    const folder = makeFolder(dataRoot!.rootDir, '方案', { '方案.md': '方案第一版\n', '旧稿.md': '旧的稿子\n' });
    await sendWithFolder(page, folder, '改方案');
    await cloudTaskFinished(server!, '改方案');

    const card = writeBackCard(page);
    await expect(card).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(card.getByRole('button', { name: /^已编辑 3 个文件/ })).toBeVisible();
    for (const name of [/^方案\.md/, /^小结\.md/, /^旧稿\.md/]) await expect(card.getByRole('button', { name })).toBeVisible();
    await expect(card).not.toContainText('云端');
    expect(read(folder, '方案.md')).toBe('方案第二版\n');
    expect(read(folder, '小结.md')).toBe('这周的小结\n');
    expect(fs.existsSync(path.join(folder, '旧稿.md'))).toBe(false);
    // The file the reply presented is open beside the chat, and the task summary lists what changed.
    await expect(page.getByText('这周的小结')).toBeVisible({ timeout: TASK_TIMEOUT });
    await saveEvidence(page, 's6-write-back');
    await page.getByRole('tab', { name: '任务摘要' }).click();
    const changed = page.getByRole('region', { name: '改过的文件', exact: true });
    for (const name of ['方案.md', '小结.md', '旧稿.md']) await expect(changed.getByText(name)).toBeVisible();

    await card.getByRole('button', { name: '撤销', exact: true }).click();
    const question = page.getByRole('alertdialog', { name: '撤销这一轮的文件改动？' });
    await pressWhenSettled(question.getByRole('button', { name: '撤销', exact: true }));
    await expect(card.getByRole('button', { name: '放回改动', exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
    expect(read(folder, '方案.md')).toBe('方案第一版\n');
    expect(read(folder, '旧稿.md')).toBe('旧的稿子\n');
    expect(fs.existsSync(path.join(folder, '小结.md'))).toBe(false);
  });

  test('S6 Given the model failed after the task had changed a file, When he retries, Then he is asked about the file, it goes back first, and one message with one change is left', async () => {
    let failures = 1;
    const page = await prepare(cloudTaskModel(SCRIPTS).map(answer => (request) => {
      const plan = answer(request);
      return plan.kind === 'complete' && plan.responseText === '核对完成。' && failures-- > 0
        ? { kind: 'http-error', status: 400, body: { error: { message: 'Rejected' } } } : plan;
    }));
    const folder = makeFolder(dataRoot!.rootDir, '校对', { '校对.txt': '原稿' });
    await sendWithFolder(page, folder, '加上标记');
    const transcript = page.locator('[data-chat-scroll-content]');
    await expect(transcript.getByText('发送失败')).toBeVisible({ timeout: TASK_TIMEOUT });
    await eventually(() => read(folder, '校对.txt') === '原稿（已核对）', 'the change reaches the folder', TASK_TIMEOUT);

    const retry = transcript.getByRole('button', { name: '重试', exact: true });
    await expect(retry).toBeEnabled({ timeout: TASK_TIMEOUT });
    await retry.click();
    const question = page.getByTestId('redo-turn-dialog');
    await expect(question).toContainText('校对.txt', { timeout: TASK_TIMEOUT });
    await saveEvidence(page, 's6-retry-question');
    await pressWhenSettled(question.getByRole('button', { name: '重试', exact: true }));

    await expect(transcript.getByText('核对完成。', { exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(writeBackCard(page)).toHaveCount(1, { timeout: TASK_TIMEOUT });
    await expect(transcript.getByText('发送失败')).toHaveCount(0);
    await expect(transcript.getByText('加上标记', { exact: true })).toHaveCount(1);
    expect(read(folder, '校对.txt')).toBe('原稿（已核对）');
  });

  test('S6 Given he changed files on this computer after the upload, Then his files stay, the cloud versions go beside them as 「（云端）」 and 「（云端 2）」, and a file the task deleted that he changed is kept', async () => {
    const page = await prepare();
    const folder = makeFolder(dataRoot!.rootDir, '资料', { '甲.md': '甲\n', '乙.md': '乙\n', '丙.md': '丙\n' });
    await sendWithFolder(page, folder, '等一下再改');
    await waitForUploadedTask(page);

    // While the task waits, he edits the three files here; 乙 already has a 「（云端）」 file beside it.
    fs.writeFileSync(path.join(folder, '甲.md'), '电脑上改的甲\n');
    fs.writeFileSync(path.join(folder, '乙.md'), '电脑上改的乙\n');
    fs.writeFileSync(path.join(folder, '乙（云端）.md'), '他自己的文件\n');
    fs.writeFileSync(path.join(folder, '丙.md'), '电脑上改的丙\n');

    await cloudTaskFinished(server!, '等一下再改');
    const card = writeBackCard(page);
    await expect(card.getByText('甲.md 在电脑上也改过，云端版本另存为 甲（云端）.md')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(card.getByText('乙.md 在电脑上也改过，云端版本另存为 乙（云端 2）.md')).toBeVisible();
    await expect(card.getByText('云端删除了 丙.md，它在电脑上改过，已保留')).toBeVisible();
    await saveEvidence(page, 's6-saved-aside');

    expect(read(folder, '甲.md')).toBe('电脑上改的甲\n');
    expect(read(folder, '甲（云端）.md')).toBe('云端的甲\n');
    expect(read(folder, '乙.md')).toBe('电脑上改的乙\n');
    expect(read(folder, '乙（云端）.md')).toBe('他自己的文件\n');
    expect(read(folder, '乙（云端 2）.md')).toBe('云端的乙\n');
    expect(read(folder, '丙.md')).toBe('电脑上改的丙\n');
  });

  test('S6 Given the computer is off when the task finishes, When it connects to the server again, Then the results are written into the folder', async () => {
    const page = await prepare();
    const folder = makeFolder(dataRoot!.rootDir, '报告', { '提纲.md': '提纲\n' });
    await sendWithFolder(page, folder, '晚点交结果');
    await waitForUploadedTask(page);
    await closeAbuElectron(app!);
    app = undefined;

    await eventually(() => runStates().includes('finished'), 'the task finishes on the server while the computer is off', TASK_TIMEOUT);
    expect(fs.existsSync(path.join(folder, '报告.md'))).toBe(false);

    const reopened = await openAbu(dataRoot!);
    app = reopened.app;
    await eventually(() => fs.existsSync(path.join(folder, '报告.md')), 'the results reach the folder once the computer connects', TASK_TIMEOUT);
    expect(read(folder, '报告.md')).toBe('云端写的报告\n');
  });

  test('S6 Given a task that has written a file, When he stops it, Then the file is in the folder of this computer', async () => {
    const page = await prepare();
    const folder = makeFolder(dataRoot!.rootDir, '报告', { '提纲.md': '提纲\n' });
    await sendWithFolder(page, folder, '写到一半');
    // The model is asked for the step after the file once the file is written.
    await eventually(() => mock!.requests.some(request => JSON.stringify(request.body).includes('"role":"tool"')),
      'the task writes its file', TASK_TIMEOUT);
    await page.getByRole('button', { name: '停止', exact: true }).click();
    await eventually(() => runStates().includes('stopped'), 'the task stops on the server', TASK_TIMEOUT);
    await eventually(() => fs.existsSync(path.join(folder, '草稿.md')), 'the file reaches the folder', TASK_TIMEOUT);
    expect(read(folder, '草稿.md')).toBe('写好的一半\n');
    await expect(writeBackCard(page).getByRole('button', { name: /^已编辑 草稿\.md/ })).toBeVisible();
  });

  test('S6 Given the folder was moved or renamed, Then the conversation asks where to put the results, and they go into the folder he picks', async () => {
    const page = await prepare();
    const folder = makeFolder(dataRoot!.rootDir, '报告', { '提纲.md': '提纲\n' });
    await sendWithFolder(page, folder, '晚点交结果');
    await waitForUploadedTask(page);
    const moved = path.join(dataRoot!.rootDir, '报告（改名）');
    fs.renameSync(folder, moved);

    await cloudTaskFinished(server!, '晚点交结果');
    const status = cloudTaskStatus(page);
    const prompt = status.getByText(`原来的文件夹「${folder}」不在了，请选择结果存放的位置。`);
    await expect(prompt).toBeVisible({ timeout: TASK_TIMEOUT });
    await saveEvidence(page, 's6-missing-folder');
    await answerOpenDialog(app!, [moved]);
    await status.getByRole('button', { name: '选择存放位置', exact: true }).click();
    await eventually(() => fs.existsSync(path.join(moved, '报告.md')), 'the results go into the picked folder', TASK_TIMEOUT);
    expect(read(moved, '报告.md')).toBe('云端写的报告\n');
    await expect(prompt).toHaveCount(0);
  });

  test('S6 Given the task had no folder, Then the reply shows the result as a file card that opens in the preview, and 「保存到电脑」 saves one into the folder he picks', async () => {
    const page = await prepare();
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '写一份结果');
    await cloudTaskFinished(server!, '写一份结果');

    const results = cloudReplyFiles(page);
    await expect(results.getByTitle('result.md', { exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
    // The presented file opens by itself, and again from its card.
    const kept = page.getByText('这是云端任务做好的文件，保存到电脑后可以修改');
    await expect(kept).toBeVisible({ timeout: TASK_TIMEOUT });
    await page.getByRole('button', { name: '关闭 result.md', exact: true }).click();
    await expect(kept).toBeHidden();
    await results.getByTitle('点击预览', { exact: true }).click();
    await expect(kept).toBeVisible();
    await expect(page.getByText('云端的结果').last()).toBeVisible();
    await saveEvidence(page, 's6-reply-files');
    const target = makeFolder(dataRoot!.rootDir, '下载', {});
    await answerOpenDialog(app!, [target]);
    await results.getByRole('button', { name: '保存到电脑', exact: true }).click();
    await expect(page.getByRole('region', { name: '通知' }).getByText('已保存到电脑：result.md')).toBeVisible({ timeout: TASK_TIMEOUT });
    expect(read(target, 'result.md')).toBe('云端的结果\n');
  });
});
