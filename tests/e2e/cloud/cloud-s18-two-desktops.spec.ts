/**
 * S18 多台电脑连同一台服务器, in the real Electron shell against a real server
 * (tests/e2e/cloud/cloudHelpers.ts). Two Abu desktops, each with its own data, pair with one
 * server: a conversation that runs on the first is synced to the server, listed on the second
 * with the first computer's name, and continued there only while the first is online and allows
 * remote control. A conversation in the cloud is listed on both, whichever sent it.
 */
import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import type { ElectronApplication, Locator, Page } from 'playwright';
import {
  closeAbuElectron,
  configureLocalMockProvider,
  createElectronDataRoot,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from '../electronHelpers';
import { startOpenAiMock, type OpenAiMock } from '../openAiMock';
import {
  buildCloudServer,
  buildTaskImage,
  chooseComposerFolder,
  chooseRunLocation,
  closeSettings,
  cloudReplyFiles,
  CloudServer,
  cloudTaskFinished,
  cloudTaskModel,
  eventually,
  makeFolder,
  openAbu,
  openCloudSettings,
  pairAndCarry,
  requireDocker,
  saveEvidence,
  sendMessage,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27894;
const READY_TIMEOUT = 45_000;
const TASK_TIMEOUT = 90_000;
const FIRST_COMPUTER = '老张的台式机';
const FIRST_REPLY = '客户名单整理好了。';
const REMOTE_REPLY = '电话号码加好了。';

const SCRIPTS: Record<string, CloudStep[]> = {
  整理客户名单: [{ reply: FIRST_REPLY }],
  再加上电话号码: [{ reply: REMOTE_REPLY }],
  写客户名单: [
    { tool: 'write_file', input: { path: '名单.md', content: '客户甲\n' } },
    { tool: 'present_files', input: { files: [{ path: '/workspace/名单.md' }] } },
    { reply: '名单写好了。' },
  ],
  补上客户乙: [
    { tool: 'edit_file', input: { path: '名单.md', old_content: '客户甲', new_content: '客户甲\n客户乙' } },
    { reply: '客户乙补好了。' },
  ],
};

interface Desktop { app: ElectronApplication; page: Page; dataRoot: ElectronDataRoot }
let desktops: Desktop[] = [];
let serverRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;
let mock: OpenAiMock | undefined;

async function pairedDesktop(): Promise<Desktop> {
  const dataRoot = createElectronDataRoot();
  const { app, page } = await openAbu(dataRoot);
  const desktop = { app, page, dataRoot };
  desktops.push(desktop);
  await configureLocalMockProvider(page, mock!.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
  await pairAndCarry(page, server!, server!.newCode());
  return desktop;
}

/** Names this computer in 「设置 → 云端 → 设备」; both desktops run on one machine and pair under its host name. */
async function nameThisComputer(page: Page, name: string): Promise<void> {
  await openCloudSettings(page);
  const table = page.getByTestId('cloud-devices').getByRole('table', { name: '设备' });
  const row = table.getByRole('row').filter({ hasText: '这台电脑' });
  await row.getByRole('button', { name: '修改名称' }).click();
  await table.getByRole('textbox', { name: '设备名称' }).fill(name);
  await table.getByRole('button', { name: '保存', exact: true }).click();
  await expect(row).toContainText(name);
  await closeSettings(page);
}

/** The sidebar rows of the conversations named `title`, with the sidebar in view. */
async function conversationRows(page: Page, title: string): Promise<Locator> {
  const showSidebar = page.getByRole('button', { name: '显示侧栏', exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  return page.locator('[data-conversation-row]').filter({ hasText: title });
}

async function setRemoteControl(page: Page, allowed: boolean): Promise<void> {
  await openCloudSettings(page);
  const control = page.getByRole('switch', { name: '允许远程控制这台电脑' });
  if ((await control.getAttribute('aria-checked') === 'true') !== allowed) await control.click();
  await expect(control).toHaveAttribute('aria-checked', String(allowed));
  await closeSettings(page);
}

/** The first computer's conversation: it runs there and its lines reach the server. */
async function conversationOnFirstComputer(first: Desktop): Promise<{ id: string; title: string }> {
  await chooseRunLocation(first.page, '这台电脑');
  await sendMessage(first.page, '整理客户名单');
  await expect(first.page.getByRole('main').getByText(FIRST_REPLY)).toBeVisible({ timeout: TASK_TIMEOUT });
  await eventually(() => firstComputerConversations().some((row) => row.lines > 0),
    'the conversation of the first computer is synced to the server', TASK_TIMEOUT);
  const [conversation] = firstComputerConversations();
  return conversation;
}

/** The conversations the server keeps for the first computer, with the lines it received of each. */
function firstComputerConversations(): { id: string; title: string; lines: number }[] {
  return server!.query(`SELECT c.id, c.title, m.received_lines AS lines FROM conversations c
    JOIN devices d ON d.id = c.device_id JOIN conversation_mirrors m ON m.conversation_id = c.id AND m.device_id = c.device_id
    WHERE c.location = 'device' AND c.deleted_at IS NULL AND d.name = ?`, FIRST_COMPUTER);
}

/** The second computer's row of the first computer's conversation, which names the first computer. */
async function listedRow(page: Page, title: string): Promise<Locator> {
  const showSidebar = page.getByRole('button', { name: '显示侧栏', exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  const row = page.locator('[data-conversation-row]').filter({ hasText: title }).filter({ hasText: FIRST_COMPUTER });
  await expect(row).toHaveCount(1, { timeout: TASK_TIMEOUT });
  return row;
}

function composer(page: Page): Locator {
  return page.locator('[data-chat-composer]');
}

test.describe('S18 多台电脑连同一台服务器', () => {
  test.describe.configure({ timeout: 300_000 });

  test.beforeAll(() => {
    requireDocker();
    buildCloudServer();
    buildTaskImage();
  });

  test.beforeEach(async () => {
    mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
    serverRoot = createElectronDataRoot();
    server = new CloudServer(serverRoot.rootDir, { port: PORT });
    await server.start();
  });

  test.afterEach(async () => {
    for (const desktop of desktops) await closeAbuElectron(desktop.app);
    await server?.stop();
    await mock?.close();
    for (const desktop of desktops) removeElectronDataRoot(desktop.dataRoot);
    if (serverRoot) removeElectronDataRoot(serverRoot);
    desktops = [];
    serverRoot = undefined;
    server = undefined;
    mock = undefined;
  });

  test('S18 Given another computer connected to the server, Then its conversation is listed here naming that computer, and opened while it does not allow remote control or is offline it can only be viewed, with the reason in the message field', async () => {
    const first = await pairedDesktop();
    const second = await pairedDesktop();
    await nameThisComputer(first.page, FIRST_COMPUTER);
    const conversation = await conversationOnFirstComputer(first);

    const row = await listedRow(second.page, conversation.title);
    await saveEvidence(second.page, 's18-listed');
    await row.click();
    const main = second.page.getByRole('main');
    await expect(main.getByTestId('conversation-location-badge')).toHaveText(FIRST_COMPUTER);
    await expect(main.getByText(FIRST_REPLY)).toBeVisible({ timeout: TASK_TIMEOUT });
    const field = composer(second.page);
    await expect(main.getByText(`这个对话保存在「${FIRST_COMPUTER}」上。去那台电脑的「设置 → 云端」开启「允许远程控制这台电脑」后，才能在这里接着发消息。`)).toBeVisible({ timeout: READY_TIMEOUT });
    await expect(field).toHaveCount(0);
    await saveEvidence(second.page, 's18-remote-control-off');

    // The first computer goes offline.
    await closeAbuElectron(first.app);
    desktops = desktops.filter((desktop) => desktop !== first);
    removeElectronDataRoot(first.dataRoot);
    await expect(main.getByText(`「${FIRST_COMPUTER}」当前没有在线，开机并连上服务器后才能在这里接着发消息。`)).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(field).toHaveCount(0);
    await saveEvidence(second.page, 's18-offline');
  });

  test('S18 Given the other computer is online and allows remote control, When its conversation is continued here, Then it runs on that computer and the reply shows here', async () => {
    const first = await pairedDesktop();
    const second = await pairedDesktop();
    await nameThisComputer(first.page, FIRST_COMPUTER);
    await setRemoteControl(first.page, true);
    const conversation = await conversationOnFirstComputer(first);

    await (await listedRow(second.page, conversation.title)).click();
    const field = composer(second.page);
    await expect(field).toBeEnabled({ timeout: READY_TIMEOUT });
    await field.fill('再加上电话号码');
    await field.press('Enter');
    await expect(second.page.getByRole('main').getByText(REMOTE_REPLY)).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(first.page.getByRole('main').getByText(REMOTE_REPLY)).toBeVisible({ timeout: TASK_TIMEOUT });
    expect(server!.query("SELECT location FROM conversations WHERE id = ?", conversation.id)).toEqual([{ location: 'device' }]);
    await saveEvidence(second.page, 's18-remote-reply');
  });

  test('S18 Given a cloud task that works in a folder of one computer, When the other opens it, Then it previews the result there and goes on with it, and the results reach the folder', async () => {
    const first = await pairedDesktop();
    const second = await pairedDesktop();
    const folder = makeFolder(first.dataRoot.rootDir, '客户', { '说明.md': '说明\n' });
    await chooseRunLocation(first.page, '云端');
    await chooseComposerFolder(first.app, first.page, folder);
    await sendMessage(first.page, '写客户名单');
    await cloudTaskFinished(server!, '写客户名单');
    await eventually(() => fs.existsSync(path.join(folder, '名单.md')), 'the result reaches the folder of the first computer', TASK_TIMEOUT);

    const { page } = second;
    const [{ title }] = server!.query<{ title: string }>('SELECT title FROM conversations');
    await (await conversationRows(page, title)).click({ timeout: TASK_TIMEOUT });
    const result = cloudReplyFiles(page);
    await expect(result.getByTitle('名单.md', { exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(result.getByTitle('说明.md', { exact: true })).toHaveCount(0);
    await result.getByTitle('点击预览', { exact: true }).first().click();
    await expect(page.getByText('这是云端任务做好的文件，保存到电脑后可以修改')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(page.getByText('客户甲').last()).toBeVisible();
    await saveEvidence(page, 's18-result-on-second-computer');

    await sendMessage(page, '补上客户乙');
    await expect(page.getByRole('main').getByText('客户乙补好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await eventually(() => fs.readFileSync(path.join(folder, '名单.md'), 'utf8') === '客户甲\n客户乙\n',
      'what the second computer asked for reaches the folder of the first', TASK_TIMEOUT);
  });

  test('S18 Given a cloud conversation, When it is renamed on one computer, Then both computers show the new name, after a restart as well', async () => {
    const first = await pairedDesktop();
    const second = await pairedDesktop();
    await chooseRunLocation(first.page, '云端');
    await sendMessage(first.page, '整理客户名单');
    await expect(first.page.getByRole('main').getByText(FIRST_REPLY)).toBeVisible({ timeout: TASK_TIMEOUT });
    await cloudTaskFinished(server!, '整理客户名单');

    const [{ title }] = server!.query<{ title: string }>('SELECT title FROM conversations');
    const name = '客户名单 🌿 #28';
    const rows = conversationRows;
    await (await rows(second.page, title)).click({ timeout: TASK_TIMEOUT });
    await expect(second.page.getByRole('main').getByText(FIRST_REPLY)).toBeVisible({ timeout: TASK_TIMEOUT });
    await (await rows(first.page, title)).click({ button: 'right' });
    await first.page.getByRole('menuitem', { name: '重命名', exact: true }).click();
    const field = first.page.getByRole('textbox', { name: '重命名', exact: true });
    await field.fill(name);
    await field.press('Enter');
    await expect(await rows(first.page, name)).toHaveCount(1);
    await expect(await rows(second.page, name)).toHaveCount(1, { timeout: TASK_TIMEOUT });
    await expect(second.page.getByRole('main').getByTitle(name)).toBeVisible();
    expect(server!.query('SELECT title FROM conversations')).toEqual([{ title: name }]);
    await saveEvidence(second.page, 's18-renamed');

    await closeAbuElectron(first.app);
    Object.assign(first, await openAbu(first.dataRoot));
    const reopened = await rows(first.page, name);
    await reopened.click({ timeout: TASK_TIMEOUT });
    await expect(first.page.getByRole('main').getByText(FIRST_REPLY)).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(first.page.getByRole('main').getByTitle(name)).toBeVisible();
    await expect(reopened).toHaveCount(1);
  });
});
