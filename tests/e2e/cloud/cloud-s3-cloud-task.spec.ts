/**
 * S3 在云端开始任务, in the real Electron shell against a real server (tests/e2e/cloud/cloudHelpers.ts).
 * The desktop has the loopback model, pairs through 「使用自己的地址」 and carries its settings; each
 * task then runs in a real environment of the server (Docker, image `abu-task:e2e`), driven by
 * scripted model replies that run commands and write files.
 */
import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import type { ElectronApplication, Page } from 'playwright';
import {
  closeAbuElectron,
  configureLocalMockProvider,
  createElectronDataRoot,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from '../electronHelpers';
import { CHAT_PLACEHOLDER, startOpenAiMock, type OpenAiMock } from '../openAiMock';
import {
  answerOpenDialog,
  buildCloudServer,
  buildTaskImage,
  chooseComposerFolder,
  chooseRunLocation,
  CloudServer,
  cloudTaskFinished,
  cloudTaskModel,
  cloudTaskStatus,
  eventually,
  makeFolder,
  openAbu,
  pairAndCarry,
  patchPersistedStores,
  requireDocker,
  runLocation,
  saveEvidence,
  sendMessage,
  startNewTask,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27882;
const TASK_TIMEOUT = 90_000;
const HANDED_OFF = '已交给云端，可以合上电脑了';
const LOCAL_CONNECTOR = '本机笔记';

const SCRIPTS: Record<string, CloudStep[]> = {
  整理周报: [
    { tool: 'run_command', input: { command: 'ls -A && sleep 6' } },
    { tool: 'write_file', input: { path: '周报.md', content: '# 本周完成\n' } },
    { reply: '周报整理好了。' },
  ],
  读一下资料: [
    { tool: 'run_command', input: { command: 'ls -A' } },
    { reply: '资料都读过了。' },
  ],
  写一份结果: [
    { tool: 'write_file', input: { path: 'result.md', content: '云端的结果\n' } },
    { reply: '结果写好了。' },
  ],
  慢慢做: [
    // Long enough that the task sent after it is still waiting when its conversation shows.
    { tool: 'run_command', input: { command: 'sleep 60' } },
    { reply: '慢慢做完了。' },
  ],
  排在后面: [
    { reply: '排在后面的也做完了。' },
  ],
  看看附件: [
    // The message names the attachment where the task sees it (src/core/cloud/attachments.ts).
    { tool: 'run_command', input: { command: 'cat /workspace/.abu-attachments/会议记录.pdf' } },
    { reply: '附件看过了。' },
  ],
  在这台电脑上做: [
    { reply: '在这台电脑上做完了。' },
  ],
};

const ATTACHMENT_TEXT = 'ABU_CLOUD_ATTACHMENT meeting on Wednesday at 3 pm';

/** A one-page PDF whose content stream holds `ATTACHMENT_TEXT` as plain text. */
function attachmentPdf(): string {
  const stream = `BT /F1 14 Tf 40 160 Td (${ATTACHMENT_TEXT}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  return `${pdf}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;
let mock: OpenAiMock | undefined;

/** A paired desktop on the loopback model, with its settings carried to a running server. */
async function prepare({ permissionMode = 'autonomous', connectors = {} }: {
  permissionMode?: 'standard' | 'autonomous';
  connectors?: Record<string, unknown>;
} = {}): Promise<Page> {
  dataRoot = createElectronDataRoot();
  mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
  server = new CloudServer(dataRoot.rootDir, { port: PORT });
  await server.start();
  const opened = await openAbu(dataRoot);
  app = opened.app;
  const page = opened.page;
  await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode });
  if (Object.keys(connectors).length > 0) await patchPersistedStores(page, { 'abu-mcp-store': { created: 1, state: { servers: connectors } } });
  await pairAndCarry(page, server);
  return page;
}

/** The task requests the server's worker sent to the loopback model for a script. */
function requestsOf(marker: string) {
  return mock!.requests.filter((request) => request.purpose === 'task' && JSON.stringify(request.body).includes(marker)
    && Array.isArray((request.body as { tools?: unknown[] }).tools));
}

/** The text of the tool results the model received in a script's requests. */
function toolResultsOf(marker: string): string {
  return requestsOf(marker).map((request) => JSON.stringify((request.body as { messages: { role: string; content: unknown }[] })
    .messages.filter((message) => message.role === 'tool'))).join('\n');
}

/** The messages in the conversation that read exactly `text`. */
function sentMessages(page: Page, text: string) {
  return page.getByRole('main').getByRole('paragraph').filter({ hasText: new RegExp(`^${text}$`) });
}

/** The files of every task folder on the server. */
function serverTaskFiles(): string[] {
  const base = path.join(server!.dataDir, 'workspaces');
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { recursive: true, encoding: 'utf8' });
}

test.describe('S3 在云端开始任务', () => {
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

  test('S3 Given a connected server, When 云端 and a folder are chosen and the task is sent, Then the upload finishes, 「已交给云端，可以合上电脑了」 shows and the title tag says 云端', async () => {
    const page = await prepare();
    const folder = makeFolder(dataRoot!.rootDir, '周报资料', { '本周.md': '周一到周五的记录\n' });
    await chooseRunLocation(page, '云端');
    await chooseComposerFolder(app!, page, folder);
    await sendMessage(page, '整理周报');

    await expect(cloudTaskStatus(page).getByText(HANDED_OFF)).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(page.getByTestId('conversation-location-badge')).toHaveText('云端');
    await saveEvidence(page, 's3-handed-off');
    // The task ran in the folder it was sent with.
    await cloudTaskFinished(server!, '整理周报');
    expect(serverTaskFiles().some((file) => file.endsWith('本周.md'))).toBe(true);
    expect(toolResultsOf('整理周报')).toContain('本周.md');
    await expect(cloudTaskStatus(page).getByText(HANDED_OFF)).toHaveCount(0);
  });

  test('S3 Given the task finished in the cloud, Then the conversation on this computer shows what Abu replied', async () => {
    const page = await prepare();
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '写一份结果');
    await cloudTaskFinished(server!, '写一份结果');
    await expect(page.getByRole('main').getByText('结果写好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
  });

  test('S3 Given the first new conversation, Then the run location is 这台电脑, and after a cloud task the next new conversation remembers 云端', async () => {
    const page = await prepare();
    await expect(runLocation(page)).toHaveText(/这台电脑/);
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '写一份结果');
    await cloudTaskFinished(server!, '写一份结果');

    await startNewTask(page);
    await expect(runLocation(page)).toHaveText(/云端/);
  });

  test('S3 Given a folder is chosen before sending, Then the upload size and estimated time show, and password and key files are listed under 「不上传的文件」 and stay on this computer', async () => {
    const page = await prepare();
    const folder = makeFolder(dataRoot!.rootDir, '项目资料', {
      '说明.md': '项目说明\n',
      '.env': 'TOKEN=abu-e2e-not-a-real-secret\n',
      'keys/id_rsa': 'abu-e2e-not-a-real-key\n',
    });
    await chooseRunLocation(page, '云端');
    await chooseComposerFolder(app!, page, folder);

    const preSend = page.getByTestId('cloud-pre-send-bar');
    await expect(preSend.getByText(/^上传大小：/)).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(preSend.getByText(/^预计时间：约 \d+ (秒|分钟)$/)).toBeVisible({ timeout: TASK_TIMEOUT });
    const excluded = preSend.getByRole('button', { name: '不上传的文件（2）' });
    await excluded.click();
    await expect(preSend.getByText('.env', { exact: true })).toBeVisible();
    await expect(preSend.getByText('keys/id_rsa', { exact: true })).toBeVisible();
    await saveEvidence(page, 's3-pre-send');

    await sendMessage(page, '读一下资料');
    await cloudTaskFinished(server!, '读一下资料');
    const uploaded = serverTaskFiles();
    expect(uploaded.some((file) => file.endsWith('说明.md'))).toBe(true);
    expect(uploaded.some((file) => file.endsWith('.env') || file.endsWith('id_rsa'))).toBe(false);
    expect(toolResultsOf('读一下资料')).not.toContain('.env');
  });

  test('S3 Given the autonomy is 请求批准, Then the composer says the task will stop and wait when it needs him, and choosing 替我审批 or 完全自主 takes the line away', async () => {
    const page = await prepare({ permissionMode: 'standard' });
    await chooseRunLocation(page, '云端');
    const hint = page.getByTestId('cloud-pre-send-bar').getByText('需要你确认时，任务会停下等你回来');
    await expect(hint).toBeVisible();

    await page.getByRole('button', { name: '请求批准', exact: true }).click();
    await page.getByRole('menuitemradio', { name: /^替我审批/ }).click();
    await expect(hint).toHaveCount(0);
    await page.getByRole('button', { name: '替我审批', exact: true }).click();
    await page.getByRole('menuitemradio', { name: /^完全自主/ }).click();
    await expect(hint).toHaveCount(0);
  });

  test('S3 Given a connector only for this computer, Then the composer lists it before sending with 「继续发送」 and 「改用这台电脑」', async () => {
    const page = await prepare({
      connectors: {
        [LOCAL_CONNECTOR]: {
          config: { name: LOCAL_CONNECTOR, transport: 'http', url: 'http://localhost:3999/mcp', enabled: true },
          status: 'disconnected', tools: [],
        },
      },
    });
    await chooseRunLocation(page, '云端');
    const notice = page.getByText(`以下连接器只能在这台电脑上用，用到时任务会暂停等这台电脑：${LOCAL_CONNECTOR}`);
    await expect(notice).toBeVisible();
    await saveEvidence(page, 's3-local-only-connector');

    // 「改用这台电脑」 puts the run location back on this computer.
    await page.getByRole('button', { name: '改用这台电脑', exact: true }).click();
    await expect(runLocation(page)).toHaveText(/这台电脑/);
    await expect(notice).toHaveCount(0);

    // 「继续发送」 sends the task to the cloud all the same.
    await chooseRunLocation(page, '云端');
    await page.getByPlaceholder(CHAT_PLACEHOLDER).fill('写一份结果');
    await page.getByRole('button', { name: '继续发送', exact: true }).click();
    await expect(page.getByTestId('conversation-location-badge')).toHaveText('云端', { timeout: TASK_TIMEOUT });
    await cloudTaskFinished(server!, '写一份结果');
  });

  test('S3 Given the server cannot be reached when sending, Then the conversation says why with 「重新上传」 and 「改用这台电脑」, and 「重新上传」 sends the task once the server is back', async () => {
    const page = await prepare();
    await chooseRunLocation(page, '云端');
    await server!.stop();
    await sendMessage(page, '写一份结果');

    const status = cloudTaskStatus(page);
    await expect(status.getByText('上传失败：服务器没有在线')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(status.getByRole('button', { name: '重新上传', exact: true })).toBeVisible();
    await expect(status.getByRole('button', { name: '改用这台电脑', exact: true })).toBeVisible();
    // What he typed stays in the conversation.
    await expect(sentMessages(page, '写一份结果')).toHaveCount(1);
    await saveEvidence(page, 's3-upload-failed');

    await server!.start();
    await eventually(() => server!.abu('devices', 'list').includes('在线'), 'the desktop reconnects to the restarted server', TASK_TIMEOUT);
    // The server lists the computer once its connection is open, a moment before the computer
    // has finished connecting on its side. A 重新上传 in that moment fails with the same reason,
    // and the person presses it again.
    const created = () => server!.query<{ count: number }>(`SELECT COUNT(*) AS count FROM conversations WHERE title LIKE '写一份结果%'`)[0]!.count > 0;
    for (let pressed = 1; !created(); pressed++) {
      if (pressed > 3) throw new Error('重新上传 did not send the task after 3 presses');
      await status.getByRole('button', { name: '重新上传', exact: true }).click();
      const deadline = Date.now() + 10_000;
      while (!created() && Date.now() < deadline) await page.waitForTimeout(250);
    }
    await cloudTaskFinished(server!, '写一份结果');
    await expect(status.getByText(/^上传失败/)).toHaveCount(0);
    await expect(page.getByTestId('conversation-location-badge')).toHaveText('云端');
  });

  test('S3 Given the upload failed, When 「改用这台电脑」 is pressed, Then the same message runs on this computer', async () => {
    const page = await prepare();
    await chooseRunLocation(page, '云端');
    await server!.stop();
    await sendMessage(page, '在这台电脑上做');
    const status = cloudTaskStatus(page);
    await expect(status.getByText('上传失败：服务器没有在线')).toBeVisible({ timeout: TASK_TIMEOUT });

    await status.getByRole('button', { name: '改用这台电脑', exact: true }).click();
    await expect(page.getByText('在这台电脑上做完了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(sentMessages(page, '在这台电脑上做')).toHaveCount(1);
    await expect(page.getByTestId('conversation-location-badge')).toHaveText('这台电脑');
  });

  test('S3 Given no folder is chosen, Then the task runs in an empty folder on the server', async () => {
    const page = await prepare();
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '读一下资料');
    await cloudTaskFinished(server!, '读一下资料');
    // `ls -A` in the task's folder listed nothing.
    expect(toolResultsOf('读一下资料')).not.toMatch(/\.md|\.txt/);
  });

  test('S3 Given the concurrent tasks are full, Then a new task shows 「排队中，前面还有 N 个任务」 and starts by itself when its turn comes', async () => {
    test.setTimeout(360_000);
    const page = await prepare();
    await chooseRunLocation(page, '云端');
    // The server runs as many tasks at once as its processors and memory allow by default (S13);
    // slow tasks fill those places until one waits in the queue. Whether a task waits is the
    // server's to say: the conversation shows 「已交给云端」 once the upload is done, before the
    // queue place arrives.
    const runState = (title: string) => server!.query<{ state: string }>(
      `SELECT r.state FROM runs r JOIN conversations c ON c.id = r.conversation_id WHERE c.title LIKE ? ORDER BY r.rowid DESC LIMIT 1`, `${title}%`,
    )[0]?.state;
    for (let sent = 1; ; sent++) {
      if (sent > 8) throw new Error('No task waited in the queue after 8 slow tasks');
      const title = `慢慢做 ${sent}`;
      await sendMessage(page, title);
      // A run is written as queued and the server starts it at once when a place is free, so the
      // row alone cannot tell; the task waits when its status reads 「排队中」 and is not running.
      const queued = cloudTaskStatus(page).getByText(/^排队中/);
      await expect.poll(
        async () => runState(title) === 'running' || await queued.isVisible(),
        { message: `「${title}」 either runs or shows 「排队中」`, timeout: TASK_TIMEOUT },
      ).toBe(true);
      if (runState(title) !== 'running') {
        // The first task in the queue reads 「排队中」, a later one 「排队中，前面还有 N 个任务」.
        await expect(queued).toBeVisible();
        await startNewTask(page);
        break;
      }
      await startNewTask(page);
    }
    const ahead = server!.query<{ count: number }>(`SELECT COUNT(*) AS count FROM run_queue`)[0]!.count;
    await sendMessage(page, '排在后面');
    await expect(cloudTaskStatus(page).getByText(`排队中，前面还有 ${ahead} 个任务`)).toBeVisible({ timeout: TASK_TIMEOUT });
    await saveEvidence(page, 's3-queued');
    await cloudTaskFinished(server!, '排在后面', 240_000);
    await expect(cloudTaskStatus(page).getByText(/^排队中/)).toHaveCount(0);
  });

  test('S3 Given a file attached in the composer, When the new cloud task is sent, Then the file goes with it and the task reads it', async () => {
    const page = await prepare();
    // The composer's file picker takes images and PDF files.
    const attachment = makeFolder(dataRoot!.rootDir, '附件', { '会议记录.pdf': attachmentPdf() });
    await chooseRunLocation(page, '云端');
    await answerOpenDialog(app!, [path.join(attachment, '会议记录.pdf')]);
    await page.getByTestId('composer-plus').click();
    await page.getByTestId('composer-menu-add-file').click();
    await expect(page.getByText('会议记录.pdf', { exact: true })).toBeVisible();
    await sendMessage(page, '看看附件');

    await cloudTaskFinished(server!, '看看附件');
    expect(toolResultsOf('看看附件')).toContain(ATTACHMENT_TEXT);
  });
});
