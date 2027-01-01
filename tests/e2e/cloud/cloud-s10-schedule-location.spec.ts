/**
 * S10 定时任务在云端运行: the task editor's 「在哪里运行」 and server-side scheduled runs in the
 * real Electron shell paired with a real server (tests/e2e/cloud/cloudHelpers.ts).
 */
import { expect, test } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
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
import { persistedStoreVersion } from '../storeVersions';
import {
  buildCloudServer,
  buildTaskImage,
  CloudServer,
  cloudTaskModel,
  eventually,
  openAbu,
  pairAndCarry,
  patchPersistedStores,
  requireDocker,
  saveEvidence,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27884;
const TASK_TIMEOUT = 90_000;
const CLOUD_RESULTS = '在云端运行时，结果和审批显示在侧栏和「等你处理」里';
const EXISTING_ID = 'e2e-weekly-report';
const EXISTING_NAME = '每周周报';

const SCRIPTS: Record<string, CloudStep[]> = {
  整理云端周报: [
    { tool: 'write_file', input: { path: '周报.md', content: '# 本周周报\n已完成\n' } },
    { reply: '云端周报已生成。' },
  ],
  整理每小时周报: [
    { reply: '每小时周报已生成。' },
  ],
};

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;
let mock: OpenAiMock | undefined;

async function connected(seed?: () => Record<string, unknown>, withModel = false): Promise<Page> {
  dataRoot = createElectronDataRoot();
  if (withModel) mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
  server = new CloudServer(dataRoot.rootDir, { port: PORT });
  await server.start();
  const opened = await openAbu(dataRoot);
  app = opened.app;
  if (mock) await configureLocalMockProvider(opened.page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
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

/** Moves a cloud schedule's due time relative to SQLite's current wall clock so the daemon picks it up without waiting hours. */
function setScheduleDueOffsetMs(scheduleId: string, offsetMs: number): void {
  const db = new DatabaseSync(path.join(server!.dataDir, 'abu.db'));
  try {
    const { due } = db.prepare("SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) + ? AS due").get(offsetMs) as { due: number };
    db.prepare("UPDATE schedules SET next_run_at = ?, definition = json_set(definition, '$.nextRunAt', ?) WHERE id = ?")
      .run(due, due, scheduleId);
  } finally {
    db.close();
  }
}

test.describe('S10 定时任务在云端运行', () => {
  test.describe.configure({ timeout: 240_000 });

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

  test('S10 Given 在哪里运行 is 云端, When the scheduled time arrives while this computer is closed, Then the task runs on the server and this computer shows the result once it reopens', async () => {
    const page = await connected(undefined, true);
    const editor = await newTask(page);
    await expect(location(editor)).toHaveText('云端');
    await editor.getByLabel('任务名称', { exact: true }).fill('云端周报');
    await editor.getByLabel('任务指令', { exact: true }).fill('整理云端周报');
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(editor).toBeHidden();

    await eventually(() => serverSchedules().some((row) => row.name === '云端周报' && row.location === 'cloud'), 'the cloud schedule is stored on the server');
    const [schedule] = serverSchedules().filter((row) => row.name === '云端周报');

    // Close the desktop app completely before the scheduled time arrives.
    await closeAbuElectron(app!);
    app = undefined;

    setScheduleDueOffsetMs(schedule.id, -1_000);
    await eventually(
      () => server!.query<{ outcome: string }>('SELECT outcome FROM schedule_runs WHERE schedule_id = ? ORDER BY rowid DESC LIMIT 1', schedule.id)[0]?.outcome === 'completed',
      'the cloud scheduled task finishes on the server while this computer is closed',
      TASK_TIMEOUT,
    );
    expect(server!.query<{ state: string }>("SELECT state FROM runs WHERE source = 'schedule' ORDER BY rowid DESC LIMIT 1")).toEqual([{ state: 'finished' }]);

    // Reopen the desktop app after the server finished the scheduled run.
    const reopened = await openAbu(dataRoot!);
    app = reopened.app;
    const page2 = reopened.page;

    // Schedule detail shows the completed server run.
    await openSchedules(page2);
    const card = page2.locator('[data-automation-entry]').getByRole('button', { name: /云端周报/ });
    await expect(card).toBeVisible({ timeout: TASK_TIMEOUT });
    await card.click();
    await expect(page2.getByText('共执行 1 次')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(page2.getByText('已完成', { exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
    await saveEvidence(page2, 's10-server-run-history');

    // PRD S10 and W11: results of a cloud scheduled run appear in the desktop sidebar conversation
    // list and can be opened from the run history or sidebar to read the generated reply.
    await expect(page2.getByRole('button', { name: '查看会话' })).toBeVisible({ timeout: 10_000 });
    const showSidebar = page2.getByRole('button', { name: '显示侧栏', exact: true });
    if (await showSidebar.isVisible()) await showSidebar.click();
    const sidebarEntry = page2.locator('[data-conversation-row]').filter({ hasText: '云端周报' }).first();
    await expect(sidebarEntry).toBeVisible({ timeout: TASK_TIMEOUT });
    await sidebarEntry.click();
    await expect(page2.getByRole('main').getByText('云端周报已生成。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await saveEvidence(page2, 's10-server-run-result');
  });

  test('S10 Given a cloud scheduled task missed multiple times while the server was stopped, When the server restarts, Then it catches up only the latest run and reminds that it is a catch-up run', async () => {
    const page = await connected(undefined, true);
    const editor = await newTask(page);
    await expect(location(editor)).toHaveText('云端');
    await editor.getByLabel('任务名称', { exact: true }).fill('每小时周报');
    await editor.getByLabel('任务指令', { exact: true }).fill('整理每小时周报');
    await editor.getByRole('radio', { name: '每小时', exact: true }).click();
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(editor).toBeHidden();

    await eventually(() => serverSchedules().some((row) => row.name === '每小时周报' && row.location === 'cloud'), 'the hourly cloud schedule is stored on the server');
    const [schedule] = serverSchedules().filter((row) => row.name === '每小时周报');

    // Stop the server across three missed hourly occurrences, then restart it.
    await server!.stop();
    setScheduleDueOffsetMs(schedule.id, -3 * 60 * 60 * 1_000);
    await server!.start();

    await eventually(
      () => server!.query<{ outcome: string }>('SELECT outcome FROM schedule_runs WHERE schedule_id = ? ORDER BY rowid DESC LIMIT 1', schedule.id)[0]?.outcome === 'completed',
      'the server catches up the missed cloud schedule once',
      TASK_TIMEOUT,
    );
    const runs = server!.query<{ catchup: number; outcome: string }>('SELECT catchup, outcome FROM schedule_runs WHERE schedule_id = ?', schedule.id);
    expect(runs).toEqual([{ catchup: 1, outcome: 'completed' }]);

    await openSchedules(page);
    await page.locator('[data-automation-entry]').getByRole('button', { name: /每小时周报/ }).click();
    await expect(page.getByText('共执行 1 次')).toBeVisible({ timeout: TASK_TIMEOUT });
    // PRD S10: remind the user that this execution is a catch-up run.
    await expect(page.getByText(/补跑/).first()).toBeVisible({ timeout: TASK_TIMEOUT });
  });
});
