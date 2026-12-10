/**
 * S10 定时任务在云端运行: the task editor's 「在哪里运行」 in the real Electron shell, paired
 * with a real server (tests/e2e/cloud/cloudHelpers.ts). Runs on the server are not part of this spec.
 */
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Locator, Page } from 'playwright';
import {
  closeAbuElectron,
  createElectronDataRoot,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from '../electronHelpers';
import { persistedStoreVersion } from '../storeVersions';
import {
  buildCloudServer,
  CloudServer,
  eventually,
  openAbu,
  pairAndCarry,
  patchPersistedStores,
  requireDocker,
  saveEvidence,
} from './cloudHelpers';

const PORT = 27884;
const CLOUD_RESULTS = '在云端运行时，结果和审批显示在侧栏和「等你处理」里';
const EXISTING_ID = 'e2e-weekly-report';
const EXISTING_NAME = '每周周报';

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;

async function connected(seed?: () => Record<string, unknown>): Promise<Page> {
  dataRoot = createElectronDataRoot();
  server = new CloudServer(dataRoot.rootDir, { port: PORT });
  await server.start();
  const opened = await openAbu(dataRoot);
  app = opened.app;
  if (seed) await patchPersistedStores(opened.page, { 'abu-schedule': { state: seed(), created: persistedStoreVersion('abu-schedule') } });
  await pairAndCarry(opened.page, server);
  return opened.page;
}

async function openSchedules(page: Page): Promise<void> {
  await page.getByRole('navigation', { name: /^(Main navigation|主导航)$/ }).getByRole('button', { name: /^(自动化|Automation)$/ }).click();
  await page.getByRole('button', { name: /^(定时任务|Scheduled Tasks)$/ }).click();
}

/** Opens 「新建任务」 and returns the editor. */
async function newTask(page: Page): Promise<Locator> {
  await openSchedules(page);
  await page.getByRole('main').getByRole('button', { name: /^(新建任务|New Task)$/ }).click();
  const editor = page.getByRole('dialog', { name: '新建任务' });
  await expect(editor).toBeVisible();
  return editor;
}

function location(editor: Locator): Locator {
  return editor.getByRole('combobox', { name: '在哪里运行' });
}

async function choose(editor: Locator, option: '云端' | '这台电脑'): Promise<void> {
  await location(editor).click();
  await editor.page().getByRole('option', { name: option }).click();
  await expect(location(editor)).toHaveText(option);
}

function serverSchedules(): { id: string; location: string; name: string }[] {
  return server!.query("SELECT id, location, json_extract(definition, '$.name') AS name FROM schedules ORDER BY id");
}

test.describe('S10 定时任务在云端运行', () => {
  test.beforeAll(() => {
    requireDocker();
    buildCloudServer();
  });

  test.afterEach(async () => {
    if (app) await closeAbuElectron(app);
    app = undefined;
    await server?.stop();
    server = undefined;
    if (dataRoot) removeElectronDataRoot(dataRoot);
    dataRoot = undefined;
  });

  test('S10 Given the computer is connected, When a scheduled task is created, Then 在哪里运行 is 云端, and a folder on this computer makes it 这台电脑 with 电脑要开着', async () => {
    const page = await connected();
    const editor = await newTask(page);
    await expect(location(editor)).toHaveText('云端');
    await expect(editor.getByText('电脑要开着', { exact: true })).toHaveCount(0);

    await editor.getByLabel('工作区路径', { exact: true }).fill(dataRoot!.rootDir);
    await expect(location(editor)).toHaveText('这台电脑');
    await expect(editor.getByText('电脑要开着', { exact: true })).toBeVisible();
    await saveEvidence(page, 's10-local-folder');
  });

  test('S10 Given the task uses a folder on this computer, Then 云端 cannot be chosen and the editor says 换成云端文件夹后才能在云端运行', async () => {
    const page = await connected();
    const editor = await newTask(page);
    await editor.getByLabel('工作区路径', { exact: true }).fill(dataRoot!.rootDir);
    await expect(editor.getByText('换成云端文件夹后才能在云端运行', { exact: true })).toBeVisible();
    await location(editor).click();
    await expect(page.getByRole('option', { name: '云端' })).toBeDisabled();
    await expect(page.getByRole('option', { name: '这台电脑' })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(location(editor)).toHaveText('这台电脑');
  });

  test('S10 Given 在哪里运行 is 云端, Then the results channel becomes one line saying results and approvals show in the sidebar and 「等你处理」', async () => {
    const page = await connected();
    const editor = await newTask(page);
    await expect(location(editor)).toHaveText('云端');
    await expect(editor.getByText(CLOUD_RESULTS, { exact: true })).toBeVisible();
    await expect(editor.getByText('结果与审批推送频道', { exact: true })).toHaveCount(0);
    await saveEvidence(page, 's10-cloud-results');
  });

  test('S10 Given 在哪里运行 is 这台电脑, Then 结果与审批推送频道 is chosen as before', async () => {
    const page = await connected();
    const editor = await newTask(page);
    await choose(editor, '这台电脑');
    await expect(editor.getByText('结果与审批推送频道', { exact: true })).toBeVisible();
    await expect(editor.getByRole('combobox', { name: '结果与审批推送频道' })).toBeVisible();
    await expect(editor.getByText(CLOUD_RESULTS, { exact: true })).toHaveCount(0);
  });

  test('S10 Given a scheduled task already on this computer, Then it stays there, and changing 在哪里运行 to 云端 leaves one task with its earlier runs kept on this computer', async () => {
    const createdAt = Date.UTC(2026, 10, 2, 1);
    const page = await connected(() => ({
      tasks: {
        [EXISTING_ID]: {
          id: EXISTING_ID, name: EXISTING_NAME, prompt: '整理本周的周报。',
          schedule: { frequency: 'weekly', time: { hour: 9, minute: 0 }, dayOfWeek: 1 },
          // Paused: a missed run would otherwise be caught up while the spec runs.
          status: 'paused', createdAt, updatedAt: createdAt, lastRunAt: createdAt, runs: [], totalRuns: 3,
        },
      },
    }));
    // Pairing leaves the task on this computer.
    expect(serverSchedules()).toEqual([]);
    await openSchedules(page);
    const cards = page.locator('[data-automation-entry]');
    await expect(cards).toHaveCount(1);
    await cards.getByRole('button', { name: new RegExp(EXISTING_NAME) }).click();
    await page.getByRole('button', { name: '编辑', exact: true }).click();
    const editor = page.getByRole('dialog', { name: '编辑任务' });
    await expect(location(editor)).toHaveText('这台电脑');

    await choose(editor, '云端');
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(editor).toBeHidden();

    await eventually(() => serverSchedules().some(row => row.id === EXISTING_ID && row.location === 'cloud'), 'the server runs the task');
    expect(serverSchedules()).toHaveLength(1);
    await page.getByRole('button', { name: '返回列表' }).click();
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText(EXISTING_NAME);
    const persisted = await page.evaluate(() => JSON.parse(window.localStorage.getItem('abu-schedule')!) as {
      state: { tasks: Record<string, unknown>; desktopHistory: Record<string, { totalRuns: number }> };
    });
    expect(persisted.state.tasks[EXISTING_ID]).toBeUndefined();
    expect(persisted.state.desktopHistory[EXISTING_ID].totalRuns).toBe(3);
    await saveEvidence(page, 's10-adopted');
  });
});
