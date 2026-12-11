/**
 * S11 云端文件夹, in the real Electron shell against a real server (tests/e2e/cloud/cloudHelpers.ts):
 * 「设置 → 云端」 makes a cloud folder and fills it, a new conversation works in it, and the
 * folder's files can be looked at, downloaded, added to and deleted.
 */
import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import type { ElectronApplication, Locator, Page } from 'playwright';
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
  CloudServer,
  cloudTaskFinished,
  cloudTaskModel,
  closeSettings,
  makeFolder,
  openAbu,
  openCloudSettings,
  pairAndCarry,
  requireDocker,
  runLocation,
  saveEvidence,
  sendMessage,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27884;
const TASK_TIMEOUT = 90_000;
const FOLDER_NAME = '每周资料';

const SCRIPTS: Record<string, CloudStep[]> = {
  用资料写周报: [
    { tool: 'run_command', input: { command: 'cat 本周数据.md' } },
    { tool: 'write_file', input: { path: '周报.md', content: '用本周数据写的周报\n' } },
    { reply: '周报用资料写好了。' },
  ],
};

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;
let mock: OpenAiMock | undefined;

async function prepare(): Promise<Page> {
  dataRoot = createElectronDataRoot();
  mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
  server = new CloudServer(dataRoot.rootDir, { port: PORT });
  await server.start();
  const opened = await openAbu(dataRoot);
  app = opened.app;
  const page = opened.page;
  await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
  await pairAndCarry(page, server);
  return page;
}

function foldersPanel(page: Page): Locator {
  return page.getByTestId('cloud-folders-panel');
}

/** 「新建云端文件夹」 in 「设置 → 云端」, then 「上传文件」 with `files`; the settings window stays open. */
async function createFolderWith(page: Page, files: string[]): Promise<Locator> {
  await openCloudSettings(page);
  const panel = foldersPanel(page);
  await expect(panel.getByText('还没有云端文件夹')).toBeVisible();
  await panel.getByRole('button', { name: '新建云端文件夹' }).click();
  const dialog = page.getByRole('dialog', { name: '新建云端文件夹' });
  await dialog.getByLabel('文件夹名称').fill(FOLDER_NAME);
  await dialog.getByRole('button', { name: '创建', exact: true }).click();
  await expect(dialog).toBeHidden();
  const filesPanel = page.getByTestId('cloud-folder-files-panel');
  await expect(filesPanel.getByText('文件夹里还没有文件')).toBeVisible();
  await answerOpenDialog(app!, files);
  await filesPanel.getByRole('button', { name: '上传文件' }).click();
  const list = filesPanel.getByRole('list', { name: FOLDER_NAME });
  for (const file of files) await expect(list.getByText(path.basename(file), { exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
  return filesPanel;
}

/** The files the server keeps in its cloud folders. */
function serverFolderFiles(): string[] {
  const base = path.join(server!.dataDir, 'cloud-folders');
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { recursive: true, encoding: 'utf8' });
}

test.describe('S11 云端文件夹', () => {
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

  test('S11 Given he makes a cloud folder in 「设置 → 云端」 and uploads files, Then the folder stays on the server until he deletes it', async () => {
    const page = await prepare();
    const source = makeFolder(dataRoot!.rootDir, '电脑上的资料', { '本周数据.md': '销售额 120 万\n' });
    await createFolderWith(page, [path.join(source, '本周数据.md')]);
    await saveEvidence(page, 's11-folder-created');
    expect(serverFolderFiles().some((file) => file.endsWith('本周数据.md'))).toBe(true);
    expect(server!.query<{ name: string }>('SELECT name FROM cloud_folders WHERE deleted_at IS NULL')).toEqual([{ name: FOLDER_NAME }]);

    // The folder is still there after Abu restarts.
    await closeAbuElectron(app!);
    const reopened = await openAbu(dataRoot!);
    app = reopened.app;
    const page2 = reopened.page;
    await openCloudSettings(page2);
    const panel = foldersPanel(page2);
    await panel.getByRole('button', { name: FOLDER_NAME }).click();
    await expect(page2.getByTestId('cloud-folder-files-panel').getByRole('list', { name: FOLDER_NAME })
      .getByText('本周数据.md', { exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });

    // Until he deletes it.
    await panel.getByRole('listitem').filter({ hasText: FOLDER_NAME }).getByRole('button', { name: '删除', exact: true }).click();
    const question = page2.getByRole('alertdialog', { name: '删除云端文件夹？' });
    await expect(question.getByText(`删除后，服务器上的「${FOLDER_NAME}」和里面的文件不会保留。`)).toBeVisible();
    await pressWhenSettled(question.getByRole('button', { name: '删除', exact: true }));
    await expect(panel.getByText('还没有云端文件夹')).toBeVisible({ timeout: TASK_TIMEOUT });
    expect(server!.query('SELECT name FROM cloud_folders WHERE deleted_at IS NULL')).toEqual([]);
  });

  test('S11 Given a cloud folder chosen in the folder choice of a new conversation, Then the run location becomes 云端 by itself, nothing is uploaded, and the task works with the folder', async () => {
    const page = await prepare();
    const source = makeFolder(dataRoot!.rootDir, '电脑上的资料', { '本周数据.md': '销售额 120 万\n' });
    await createFolderWith(page, [path.join(source, '本周数据.md')]);
    await closeSettings(page);

    await expect(runLocation(page)).toHaveText(/这台电脑/);
    await page.getByRole('button', { name: '选择工作区' }).click();
    await page.getByRole('menuitemradio', { name: FOLDER_NAME }).click();
    await expect(runLocation(page)).toHaveText(/云端/);
    // A cloud folder is on the server already: no upload size to show.
    await expect(page.getByText(/^上传大小：/)).toHaveCount(0);
    await saveEvidence(page, 's11-folder-chosen');

    await sendMessage(page, '用资料写周报');
    await cloudTaskFinished(server!, '用资料写周报');
    const toolResults = mock!.requests.map((request) => JSON.stringify(request.body)).join('\n');
    expect(toolResults).toContain('销售额 120 万');
    // What the task wrote stays in the cloud folder.
    expect(serverFolderFiles().some((file) => file.endsWith('周报.md'))).toBe(true);
  });

  test('S11 Given he opens a cloud folder, Then he can look at its files, download one to this computer, upload another and delete one', async () => {
    const page = await prepare();
    const source = makeFolder(dataRoot!.rootDir, '电脑上的资料', { '本周数据.md': '销售额 120 万\n', '客户名单.md': '张三\n李四\n' });
    const filesPanel = await createFolderWith(page, [path.join(source, '本周数据.md')]);
    const list = filesPanel.getByRole('list', { name: FOLDER_NAME });

    // Download to this computer.
    const downloads = makeFolder(dataRoot!.rootDir, '下载', {});
    await answerOpenDialog(app!, [downloads]);
    await list.getByRole('listitem').filter({ hasText: '本周数据.md' }).getByRole('button', { name: '下载到电脑' }).click();
    await expect(page.getByRole('region', { name: '通知' }).getByText('已保存到电脑：本周数据.md')).toBeVisible({ timeout: TASK_TIMEOUT });
    expect(fs.readFileSync(path.join(downloads, '本周数据.md'), 'utf8')).toBe('销售额 120 万\n');

    // Upload another file.
    await answerOpenDialog(app!, [path.join(source, '客户名单.md')]);
    await filesPanel.getByRole('button', { name: '上传文件' }).click();
    await expect(list.getByText('客户名单.md', { exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(list.getByRole('listitem')).toHaveCount(2);

    // Delete one.
    await list.getByRole('listitem').filter({ hasText: '本周数据.md' }).getByRole('button', { name: '删除', exact: true }).click();
    const question = page.getByRole('alertdialog', { name: '删除文件？' });
    await expect(question.getByText('删除云端文件夹里的「本周数据.md」？')).toBeVisible();
    await pressWhenSettled(question.getByRole('button', { name: '删除', exact: true }));
    await expect(list.getByText('本周数据.md', { exact: true })).toHaveCount(0, { timeout: TASK_TIMEOUT });
    await expect(list.getByRole('listitem')).toHaveCount(1);
    await saveEvidence(page, 's11-folder-files');
    expect(serverFolderFiles().some((file) => file.endsWith('本周数据.md'))).toBe(false);
    expect(serverFolderFiles().some((file) => file.endsWith('客户名单.md'))).toBe(true);
  });

  test('S11 Given a password or key file, When it is uploaded to a cloud folder, Then the folder refuses it and says so', async () => {
    const page = await prepare();
    const source = makeFolder(dataRoot!.rootDir, '电脑上的资料', { '本周数据.md': '销售额 120 万\n', '.env': 'TOKEN=abu-e2e-not-a-real-secret\n' });
    const filesPanel = await createFolderWith(page, [path.join(source, '本周数据.md')]);
    await answerOpenDialog(app!, [path.join(source, '.env')]);
    await filesPanel.getByRole('button', { name: '上传文件' }).click();
    await expect(foldersPanel(page).getByText('密码、密钥类文件不会上传到云端。')).toBeVisible({ timeout: TASK_TIMEOUT });
    expect(serverFolderFiles().some((file) => file.endsWith('.env'))).toBe(false);
  });
});
