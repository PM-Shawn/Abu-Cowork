/**
 * S3 在云端开始任务, in the real Electron shell against a real server (tests/e2e/cloud/cloudHelpers.ts).
 * The desktop has the loopback model, pairs through the address of the server and carries its settings; each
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
  pressWhenSettled,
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
  writeBackCard,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27882;
const TASK_TIMEOUT = 90_000;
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
  再看一份附件: [
    { tool: 'run_command', input: { command: 'cat /workspace/.abu-attachments/*/会议记录.pdf' } },
    { reply: '这份附件也看过了。' },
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

/** Under a new task's message while the server cannot be reached and has heard nothing of it. */
const WAITS_FOR_SERVER = '还没连上服务器，连上后会自动发送。';

/** Starts a new task in the cloud and waits for its end. */
async function runTaskInCloud(page: Page, text: string): Promise<void> {
  await startNewTask(page);
  await chooseRunLocation(page, '云端');
  await sendMessage(page, text);
  await cloudTaskFinished(server!, text);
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

  test('S3 sending a folder shows the cloud location in the title', async () => {
    const page = await prepare();
    const folder = makeFolder(dataRoot!.rootDir, '周报资料', { '本周.md': '周一到周五的记录\n' });
    await chooseRunLocation(page, '云端');
    await chooseComposerFolder(app!, page, folder);
    await sendMessage(page, '整理周报');

    await expect(page.getByTestId('conversation-location-badge')).toHaveText('云端', { timeout: TASK_TIMEOUT });
    await saveEvidence(page, 's3-handed-off');
    // The task ran in the folder it was sent with.
    await cloudTaskFinished(server!, '整理周报');
    expect(serverTaskFiles().some((file) => file.endsWith('本周.md'))).toBe(true);
    expect(toolResultsOf('整理周报')).toContain('本周.md');
    // The write-back card and its undo action remain without a completion notice.
    const card = writeBackCard(page);
    await expect(card.getByRole('button', { name: /^已编辑 周报\.md/ })).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(card).not.toContainText('云端');
    await expect(card.getByRole('button', { name: '撤销', exact: true })).toBeVisible();
    await expect(cloudTaskStatus(page)).toBeEmpty();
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

  test('S3 sensitive files stay on this computer without a pre-send list', async () => {
    const page = await prepare();
    const folder = makeFolder(dataRoot!.rootDir, '项目资料', {
      '说明.md': '项目说明\n',
      '.env': 'TOKEN=abu-e2e-not-a-real-secret\n',
      'keys/id_rsa': 'abu-e2e-not-a-real-key\n',
    });
    await chooseRunLocation(page, '云端');
    await chooseComposerFolder(app!, page, folder);

    const preSend = page.getByTestId('cloud-pre-send-bar');
    await expect(preSend).toHaveCount(0);
    await saveEvidence(page, 's3-pre-send');

    await sendMessage(page, '读一下资料');
    await cloudTaskFinished(server!, '读一下资料');
    const uploaded = serverTaskFiles();
    expect(uploaded.some((file) => file.endsWith('说明.md'))).toBe(true);
    expect(uploaded.some((file) => file.endsWith('.env') || file.endsWith('id_rsa'))).toBe(false);
    expect(toolResultsOf('读一下资料')).not.toContain('.env');
  });

  test('S3 the composer stays quiet at every permission level', async () => {
    const page = await prepare({ permissionMode: 'standard' });
    await chooseRunLocation(page, '云端');
    const hint = page.getByTestId('cloud-pre-send-bar').getByText('需要你确认时，任务会停下等你回来');
    await expect(hint).toHaveCount(0);

    await page.getByRole('button', { name: '请求批准', exact: true }).click();
    await page.getByRole('menuitemradio', { name: /^替我审批/ }).click();
    await expect(hint).toHaveCount(0);
    await page.getByRole('button', { name: '替我审批', exact: true }).click();
    await page.getByRole('menuitemradio', { name: /^完全自主/ }).click();
    await expect(hint).toHaveCount(0);
  });

  test('S3 a local connector leaves the composer ready for Enter', async () => {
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
    await expect(notice).toHaveCount(0);
    await saveEvidence(page, 's3-local-only-connector');

    await expect(page.getByRole('button', { name: '改用这台电脑', exact: true })).toHaveCount(0);
    await page.getByPlaceholder(CHAT_PLACEHOLDER).fill('写一份结果');
    await expect(page.getByRole('button', { name: /^发送（/ })).toBeEnabled();
    await page.getByPlaceholder(CHAT_PLACEHOLDER).press('Enter');
    await expect(page.getByTestId('conversation-location-badge')).toHaveText('云端', { timeout: TASK_TIMEOUT });
    await cloudTaskFinished(server!, '写一份结果');
  });

  test('S3 Given the server is not online and Abu is closed after a send, When both are back, Then the task goes to the cloud by itself, once, with its folder', async () => {
    const page = await prepare();
    const folder = makeFolder(dataRoot!.rootDir, '周报资料', { '本周.md': '周一到周五的记录\n' });
    await chooseRunLocation(page, '云端');
    await chooseComposerFolder(app!, page, folder);
    await server!.stop();
    await sendMessage(page, '整理周报');

    const status = page.locator('[data-chat-scroll-content]');
    await expect(status.getByText(WAITS_FOR_SERVER)).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(status.getByRole('button', { name: '改用这台电脑', exact: true })).toBeVisible();
    // What he typed stays in the conversation.
    await expect(sentMessages(page, '整理周报')).toHaveCount(1);
    await saveEvidence(page, 's3-waits-for-server');

    await closeAbuElectron(app!);
    app = undefined;
    const reopened = await openAbu(dataRoot!);
    app = reopened.app;
    const next = reopened.page;
    const showSidebar = next.getByRole('button', { name: /^显示侧栏/ });
    if (await showSidebar.isVisible()) await showSidebar.click();
    await next.locator('[data-conversation-row]').filter({ hasText: '整理周报' }).first().click();
    await expect(sentMessages(next, '整理周报')).toHaveCount(1);
    await expect(next.getByText(WAITS_FOR_SERVER)).toBeVisible({ timeout: TASK_TIMEOUT });

    await server!.start();
    await cloudTaskFinished(server!, '整理周报');
    expect(serverTaskFiles().some((file) => file.endsWith('本周.md'))).toBe(true);
    expect(server!.query<{ count: number }>('SELECT COUNT(*) AS count FROM conversations')[0]!.count).toBe(1);
    await expect(next.getByText(WAITS_FOR_SERVER)).toHaveCount(0);
    await expect(next.getByTestId('conversation-location-badge')).toHaveText('云端', { timeout: TASK_TIMEOUT });
    await expect(sentMessages(next, '整理周报')).toHaveCount(1);
  });

  test('S3 Given the server is not online, When 「改用这台电脑」 is pressed, Then the same message runs on this computer', async () => {
    const page = await prepare();
    await chooseRunLocation(page, '云端');
    await server!.stop();
    await sendMessage(page, '在这台电脑上做');
    const status = page.locator('[data-chat-scroll-content]');
    await expect(status.getByText(WAITS_FOR_SERVER)).toBeVisible({ timeout: TASK_TIMEOUT });

    await status.getByRole('button', { name: '改用这台电脑', exact: true }).click();
    await expect(page.getByText('在这台电脑上做完了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(sentMessages(page, '在这台电脑上做')).toHaveCount(1);
    await expect(page.getByTestId('conversation-location-badge')).toHaveText('这台电脑');

    // The server never runs it: it holds the copy it keeps of any conversation of this computer.
    await server!.start();
    await eventually(() => server!.abu('devices', 'list').includes('在线'), 'the desktop reconnects to the restarted server', TASK_TIMEOUT);
    await runTaskInCloud(page, '写一份结果');
    expect(server!.query('SELECT c.title, c.location FROM runs r JOIN conversations c ON c.id = r.conversation_id'))
      .toEqual([{ title: expect.stringContaining('写一份结果'), location: 'cloud' }]);
    expect(server!.query("SELECT title FROM conversations WHERE location = 'cloud'")).toHaveLength(1);
    expect(server!.query("SELECT message_id FROM inputs i JOIN conversations c ON c.id = i.conversation_id WHERE c.location <> 'cloud'")).toEqual([]);
  });

  test('S3 Given the server goes offline after a task, When more messages are sent, Then they wait in the conversation, one can be put back, and the other goes once, with its file, after a restart', async () => {
    const page = await prepare();
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '写一份结果');
    await cloudTaskFinished(server!, '写一份结果');
    await expect(page.getByRole('main').getByText('结果写好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await server!.stop();

    const composer = page.locator('[data-chat-composer]');
    const notices = page.getByTestId('cloud-message-notice');
    const attachment = makeFolder(dataRoot!.rootDir, '附件', { '会议记录.pdf': attachmentPdf() });
    await answerOpenDialog(app!, [path.join(attachment, '会议记录.pdf')]);
    await page.getByTestId('composer-plus').click();
    await page.getByTestId('composer-menu-add-file').click();
    await expect(page.locator('[data-chat-input-area]').getByText('会议记录.pdf', { exact: true })).toBeVisible();
    await composer.fill('再看一份附件');
    await composer.press('Enter');
    await expect(composer).toHaveValue('');
    await composer.fill('最后检查一遍');
    await composer.press('Enter');
    await expect(composer).toHaveValue('');
    await expect(notices).toHaveText([/连上后会自动发送，不会重复发送。/, /连上后会自动发送，不会重复发送。/], { timeout: TASK_TIMEOUT });
    await saveEvidence(page, 's3-later-messages-wait');

    await notices.nth(1).getByRole('button', { name: '放回输入框', exact: true }).click();
    await expect(composer).toHaveValue('最后检查一遍');
    await expect(sentMessages(page, '最后检查一遍')).toHaveCount(0);
    await expect(notices).toHaveCount(1);

    await closeAbuElectron(app!);
    app = undefined;
    // The message has its own copy of the file.
    fs.rmSync(path.join(attachment, '会议记录.pdf'));
    const reopened = await openAbu(dataRoot!);
    app = reopened.app;
    const next = reopened.page;
    const showSidebar = next.getByRole('button', { name: /^显示侧栏/ });
    if (await showSidebar.isVisible()) await showSidebar.click();
    await next.locator('[data-conversation-row]').filter({ hasText: '写一份结果' }).first().click();
    await expect(next.getByTestId('cloud-message-notice')).toHaveText(/连上后会自动发送/, { timeout: TASK_TIMEOUT });
    await expect(next.locator('[data-chat-composer]')).toHaveValue('最后检查一遍');

    await server!.start();
    await expect(next.getByRole('main').getByText('这份附件也看过了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(sentMessages(next, '再看一份附件')).toHaveCount(1);
    await expect(next.getByTestId('cloud-message-notice')).toHaveCount(0);
    expect(toolResultsOf('再看一份附件')).toContain(ATTACHMENT_TEXT);
    expect(server!.query("SELECT i.state FROM inputs i JOIN conversations c ON c.id = i.conversation_id WHERE c.location = 'cloud'")).toHaveLength(2);
  });

  test('S3 Given a cloud conversation, When it is deleted, Then that waits for the server to be online, and it stays away after a restart', async () => {
    const page = await prepare();
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '写一份结果');
    await cloudTaskFinished(server!, '写一份结果');
    await expect(page.getByRole('main').getByText('结果写好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    const deleted = () => server!.query<{ deleted: number | null }>('SELECT deleted_at AS deleted FROM conversations').map((row) => row.deleted !== null);
    const showSidebar = page.getByRole('button', { name: /^显示侧栏/ });
    if (await showSidebar.isVisible()) await showSidebar.click();
    const row = page.locator('[data-conversation-row]').filter({ hasText: '写一份结果' });
    const remove = page.getByRole('menuitem', { name: '删除对话' });
    const openMenu = async () => {
      await row.first().hover();
      await row.first().getByRole('button', { name: '更多操作' }).click();
    };

    await server!.stop();
    await expect(async () => {
      await openMenu();
      const reason = await remove.getAttribute('title');
      await page.keyboard.press('Escape');
      expect(reason).toBe('服务器没有在线，连上后才能删除云端对话');
    }).toPass({ timeout: TASK_TIMEOUT });

    await server!.start();
    await expect(async () => {
      await openMenu();
      const waits = await remove.getAttribute('aria-disabled');
      if (waits === 'true') await page.keyboard.press('Escape');
      expect(waits).not.toBe('true');
    }).toPass({ timeout: TASK_TIMEOUT });
    await remove.click();
    const question = page.getByRole('alertdialog', { name: '删除这个对话？' });
    await expect(question.getByText(/的结果和文件夹副本一起删除。$/)).toBeVisible();
    expect(deleted()).toEqual([false]);
    await pressWhenSettled(question.getByRole('button', { name: '删除', exact: true }));
    await expect(row).toHaveCount(0, { timeout: TASK_TIMEOUT });
    expect(deleted()).toEqual([true]);
    await expect(page.getByRole('region', { name: '通知' }).getByText('这个对话已在另一台设备上删除。')).toHaveCount(0);

    await closeAbuElectron(app!);
    app = undefined;
    const reopened = await openAbu(dataRoot!);
    app = reopened.app;
    const show = reopened.page.getByRole('button', { name: /^显示侧栏/ });
    if (await show.isVisible()) await show.click();
    await eventually(() => server!.abu('devices', 'list').includes('在线'), 'the desktop connects again', TASK_TIMEOUT);
    await expect(reopened.page.locator('[data-conversation-row]').filter({ hasText: '写一份结果' })).toHaveCount(0);
  });

  test('S3 Given no folder is chosen, Then the task runs in an empty folder on the server', async () => {
    const page = await prepare();
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '读一下资料');
    await cloudTaskFinished(server!, '读一下资料');
    // `ls -A` in the task's folder listed nothing.
    expect(toolResultsOf('读一下资料')).not.toMatch(/\.md|\.txt/);
  });

  test('S3 a queued task shows 等待开始 and starts automatically', async () => {
    test.setTimeout(360_000);
    const page = await prepare();
    await chooseRunLocation(page, '云端');
    // The server runs as many tasks at once as its processors and memory allow by default (S13);
    // slow tasks fill those places until one waits in the queue.
    const runState = (title: string) => server!.query<{ state: string }>(
      `SELECT r.state FROM runs r JOIN conversations c ON c.id = r.conversation_id WHERE c.title LIKE ? ORDER BY r.rowid DESC LIMIT 1`, `${title}%`,
    )[0]?.state;
    for (let sent = 1; ; sent++) {
      if (sent > 8) throw new Error('No task waited in the queue after 8 slow tasks');
      const title = `慢慢做 ${sent}`;
      await sendMessage(page, title);
      // A run is written as queued and the server starts it at once when a place is free, so the
      // row alone cannot tell; the task waits when the reply shows the queue status.
      const queued = page.locator('[data-chat-scroll-content]').getByText('等待开始');
      await expect.poll(
        async () => runState(title) === 'running' || await queued.isVisible(),
        { message: `「${title}」 either runs or shows 「等待开始」`, timeout: TASK_TIMEOUT },
      ).toBe(true);
      if (runState(title) !== 'running') {
        await expect(queued).toBeVisible();
        await startNewTask(page);
        break;
      }
      await startNewTask(page);
    }
    await sendMessage(page, '排在后面');
    await expect(page.locator('[data-chat-scroll-content]').getByText('等待开始')).toBeVisible({ timeout: TASK_TIMEOUT });
    await saveEvidence(page, 's3-queued');
    await cloudTaskFinished(server!, '排在后面', 240_000);
    await expect(page.locator('[data-chat-scroll-content]').getByText('等待开始')).toHaveCount(0);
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
