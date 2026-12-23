/**
 * S13 云端的占用空间和同时运行的任务, in the real Electron shell against a real server
 * (tests/e2e/cloud/cloudHelpers.ts). Covers storage usage breakdown, deleting a cloud conversation,
 * cleaning intermediate files outside the task folder, low-space reminders, concurrency default
 * and modification, and unified FIFO queuing across new tasks, scheduled tasks and triggers.
 */
import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  answerOpenDialog,
  buildCloudServer,
  buildTaskImage,
  chooseComposerFolder,
  chooseRunLocation,
  CloudServer,
  cloudTaskFinished,
  cloudTaskModel,
  closeSettings,
  eventually,
  makeFolder,
  openAbu,
  openCloudSettings,
  pairAndCarry,
  requireDocker,
  saveEvidence,
  sendMessage,
  startNewTask,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27888;
const TASK_TIMEOUT = 90_000;
const GIB = 2 ** 30;
const WEBHOOK_ORIGIN = 'https://e2e.abu.local';
// What another device adds to the cloud folder while 占用空间 is open in the delete case.
const ADDED_FOLDER_BYTES = 3 * 2 ** 20;

/** The bytes of an amount as 占用空间 shows it (`displayBytes` in `CloudManagement.tsx`), e.g. 「云端文件夹 8.2 kB」. */
function shownBytes(text: string): number {
  const amount = /([\d.,]+)\s*(B|kB|MB|GB|TB)(?![A-Za-z])/.exec(text);
  if (!amount) throw new Error(`No amount of space in: ${text}`);
  const steps = ['B', 'kB', 'MB', 'GB', 'TB'].indexOf(amount[2]);
  return Number(amount[1].replaceAll(',', '')) * 1000 ** steps;
}

const SCRIPTS: Record<string, CloudStep[]> = {
  生成报告并留中间文件: [
    { tool: 'write_file', input: { path: 'result.md', content: '最终结果内容\n'.repeat(200) } },
    { tool: 'run_command', input: { command: "printf 'temp-outside' > /tmp/intermediate.bin && printf 'home-scratch' > /home/abu/scratch.txt" } },
    { reply: '报告写好了。' },
  ],
  整理空间测试: [
    { tool: 'write_file', input: { path: 'output.md', content: '空间测试内容\n'.repeat(400) } },
    { reply: '空间测试完成。' },
  ],
  占满名额: [
    { tool: 'run_command', input: { command: 'sleep 25' } },
    { reply: '占满名额的任务完成了。' },
  ],
  排队新任务: [
    { reply: '排队的新任务完成了。' },
  ],
  排队定时指令: [
    { reply: '排队的定时任务完成了。' },
  ],
  排队监听指令: [
    { reply: '排队的监听任务完成了。' },
  ],
};

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;
let mock: OpenAiMock | undefined;

async function prepare({ webhookOrigin }: { webhookOrigin?: string } = {}): Promise<Page> {
  dataRoot = createElectronDataRoot();
  mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
  server = new CloudServer(dataRoot.rootDir, { port: PORT, webhookOrigin });
  await server.start();
  const opened = await openAbu(dataRoot);
  app = opened.app;
  const page = opened.page;
  await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
  await pairAndCarry(page, server);
  return page;
}

/** Expands the sidebar if an active conversation collapsed it, then opens 「设置 → 云端」. */
async function openCloudSettingsPanel(page: Page): Promise<void> {
  const showSidebar = page.getByRole('button', { name: '显示侧栏', exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  await openCloudSettings(page);
}

function storageSection(page: Page): Locator {
  return page.getByTestId('cloud-settings').locator('section').filter({
    has: page.getByRole('heading', { name: '占用空间', exact: true }),
  });
}

function expectedDefaultConcurrency(): number {
  const memTotal = Number(execFileSync('docker', ['info', '--format', '{{.MemTotal}}'], { encoding: 'utf8' }).trim());
  const cpus = os.availableParallelism();
  const gib = Math.round(memTotal / GIB);
  return Math.max(1, Math.min(Math.floor(cpus / 2), Math.floor(gib / 4)));
}

function setScheduleDueNow(scheduleId: string): void {
  const db = new DatabaseSync(path.join(server!.dataDir, 'abu.db'));
  try {
    const { due } = db.prepare("SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) - 1000 AS due").get() as { due: number };
    db.prepare("UPDATE schedules SET next_run_at = ?, definition = json_set(definition, '$.nextRunAt', ?) WHERE id = ?")
      .run(due, due, scheduleId);
  } finally {
    db.close();
  }
}

/** Writes a `storage.low` event into the stopped server's event log so reconnect delivers it over `events.subscribe`. */
function emitLowSpaceOnServer(target: CloudServer): void {
  const db = new DatabaseSync(path.join(target.dataDir, 'abu.db'));
  try {
    const { now } = db.prepare("SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS now").get() as { now: number };
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO settings(key, value, updated_at) VALUES('storageLowNotifiedAt', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(String(now), now);
      db.prepare("INSERT INTO events(type, conversation_id, payload, created_at) VALUES('storage.low', NULL, ?, ?)")
        .run(JSON.stringify({ freeBytes: 1024 }), now);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

function listServerContainers(dataDir: string): string[] {
  const listing = execFileSync('docker', [
    'container', 'ls', '-a', '--no-trunc', '--filter', 'label=org.abu.environment', '--format', '{{.ID}} {{.Label "org.abu.binding"}}',
  ], { encoding: 'utf8' });
  const ids: string[] = [];
  for (const line of listing.split('\n').filter(Boolean)) {
    const separator = line.indexOf(' ');
    const binding = JSON.parse(line.slice(separator + 1)) as string[];
    if (binding.some((arg) => arg.includes(`src=${dataDir}${path.sep}`))) {
      ids.push(line.slice(0, separator));
    }
  }
  return ids;
}

test.describe('S13 云端的占用空间和同时运行的任务', () => {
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

  test('S13 Given 设置 → 云端 is opened, Then 占用空间 shows each conversation, cloud folders, backups and free space, and lets him delete a conversation to free space', async () => {
    const page = await prepare();

    // Create a cloud folder with a file so 「云端文件夹」 has measurable usage.
    const source = makeFolder(dataRoot!.rootDir, '云端素材', { '素材.txt': '素材内容\n'.repeat(500) });
    await openCloudSettings(page);
    const panel = page.getByTestId('cloud-folders-panel');
    await panel.getByRole('button', { name: '新建云端文件夹' }).click();
    const dialog = page.getByRole('dialog', { name: '新建云端文件夹' });
    await dialog.getByLabel('文件夹名称').fill('素材库');
    await dialog.getByRole('button', { name: '创建', exact: true }).click();
    await expect(dialog).toBeHidden();
    await answerOpenDialog(app!, [path.join(source, '素材.txt')]);
    await page.getByTestId('cloud-folder-files-panel').getByRole('button', { name: '上传文件' }).click();
    await expect(page.getByTestId('cloud-folder-files-panel').getByText('素材.txt', { exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
    await closeSettings(page);

    // Run a cloud task with a folder so conversation usage is non-zero.
    const folder = makeFolder(dataRoot!.rootDir, '任务文件', { '说明.md': '说明内容\n'.repeat(300) });
    await chooseRunLocation(page, '云端');
    await chooseComposerFolder(app!, page, folder);
    await sendMessage(page, '整理空间测试');
    await cloudTaskFinished(server!, '整理空间测试');

    await openCloudSettingsPanel(page);
    const storage = storageSection(page);
    await expect(storage).toBeVisible({ timeout: TASK_TIMEOUT });
    const convRow = storage.locator('div').filter({ hasText: '整理空间测试' }).first();
    await expect(convRow).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(storage.getByText('云端文件夹', { exact: true })).toBeVisible();
    await expect(storage.getByText('备份', { exact: true })).toBeVisible();
    await expect(storage.getByText('剩余空间', { exact: true })).toBeVisible();
    await saveEvidence(page, 's13-storage-usage');

    // PRD S13: 「占用空间」 lets the user delete unneeded conversations to free space.
    const remove = convRow.getByRole('button', { name: /删除/ });
    await expect(remove).toBeVisible({ timeout: 10_000 });

    const [conv] = server!.query<{ id: string; workspace_id: string | null }>(
      "SELECT id, workspace_id FROM conversations WHERE title LIKE '整理空间测试%'",
    );
    const workspace = path.join(server!.dataDir, 'workspaces', conv.workspace_id ?? conv.id);
    expect(fs.existsSync(workspace)).toBe(true);
    // The rows of 云端文件夹 and 剩余空间: the name and, beside it, the amount.
    const foldersRow = storage.locator('div').filter({ hasText: /^云端文件夹/ }).first();
    const freeRow = storage.locator('div').filter({ hasText: /^剩余空间/ }).first();
    const foldersBefore = shownBytes(await foldersRow.innerText());
    // Another device adds a file to the cloud folder: the amounts on this page are as they were
    // read when it opened, and only a measurement read after this shows the folder larger.
    const [cloudFolder] = fs.readdirSync(path.join(server!.dataDir, 'cloud-folders'));
    fs.writeFileSync(path.join(server!.dataDir, 'cloud-folders', cloudFolder, '另一台设备的素材.bin'), Buffer.alloc(ADDED_FOLDER_BYTES, 1));
    expect(shownBytes(await foldersRow.innerText())).toBe(foldersBefore);

    // Deleting from 占用空间 asks first, by name; nothing is deleted before the answer.
    await remove.click();
    const question = page.getByRole('alertdialog', { name: '删除这个对话？' });
    await expect(question.getByText(/整理空间测试.*的结果和文件夹副本一起删除。$/)).toBeVisible({ timeout: 10_000 });
    expect(server!.query<{ deleted_at: number | null }>('SELECT deleted_at FROM conversations WHERE id = ?', conv.id)[0]?.deleted_at).toBeNull();
    await question.getByRole('button', { name: '删除', exact: true }).click();

    // The conversation leaves the list and the other rows stay; the server removes its files at
    // once, with no wait for its next storage check, and the free space is shown again.
    await expect(storage.getByText('整理空间测试')).toHaveCount(0, { timeout: 45_000 });
    await eventually(
      () => !fs.existsSync(workspace) && !fs.existsSync(path.join(server!.dataDir, 'conversations', conv.id))
        && !fs.existsSync(path.join(server!.dataDir, 'envs', conv.id)),
      'deleting from 占用空间 removes the results, the folder copy and the environment folder on the server',
      15_000,
    );
    await expect(storage.getByText('云端文件夹', { exact: true })).toBeVisible();
    await expect(storage.getByText('剩余空间', { exact: true })).toBeVisible();
    // The amounts are those of a measurement the server made after the delete: the cloud folder
    // is shown with what was added to it meanwhile, and the free space is shown beside it.
    await expect.poll(async () => shownBytes(await foldersRow.innerText()) - foldersBefore, {
      message: 'the amounts shown after the delete come from a measurement read after it', timeout: 15_000,
    }).toBeGreaterThanOrEqual(ADDED_FOLDER_BYTES / 2);
    expect(shownBytes(await freeRow.innerText())).toBeGreaterThan(0);
    await expect(storage.getByText('整理空间测试')).toHaveCount(0);
    // The sidebar no longer shows the conversation either.
    await closeSettings(page);
    await expect(page.locator('[data-conversation-row]').filter({ hasText: '整理空间测试' })).toHaveCount(0);
    await saveEvidence(page, 's13-storage-delete');
  });

  test('S13 Given a cloud conversation is deleted, Then its results and folder copy are removed together on the server', async () => {
    const page = await prepare();
    const folder = makeFolder(dataRoot!.rootDir, '要删的任务', { '原件.md': '原件内容\n' });
    await chooseRunLocation(page, '云端');
    await chooseComposerFolder(app!, page, folder);
    await sendMessage(page, '整理空间测试');
    await cloudTaskFinished(server!, '整理空间测试');

    const [conv] = server!.query<{ id: string; workspace_id: string | null }>(
      "SELECT id, workspace_id FROM conversations WHERE title LIKE '整理空间测试%'",
    );
    const workspaceId = conv.workspace_id ?? conv.id;
    expect(fs.existsSync(path.join(server!.dataDir, 'conversations', conv.id))).toBe(true);
    expect(fs.existsSync(path.join(server!.dataDir, 'workspaces', workspaceId))).toBe(true);

    // Delete the conversation from the sidebar row menu.
    const showSidebar = page.getByRole('button', { name: '显示侧栏', exact: true });
    if (await showSidebar.isVisible()) await showSidebar.click();
    const row = page.locator('[data-conversation-row]').filter({ hasText: '整理空间测试' }).first();
    await expect(row).toBeVisible({ timeout: TASK_TIMEOUT });
    await row.hover();
    await row.getByRole('button', { name: '更多操作' }).click();
    await page.getByRole('menuitem', { name: '删除对话' }).click();
    // A cloud conversation cannot be brought back: the delete asks first, by name.
    const question = page.getByRole('alertdialog', { name: '删除这个对话？' });
    await expect(question.getByText(/的结果和文件夹副本一起删除。$/)).toBeVisible({ timeout: 10_000 });
    expect(server!.query<{ deleted_at: number | null }>('SELECT deleted_at FROM conversations WHERE id = ?', conv.id)[0]?.deleted_at).toBeNull();
    await question.getByRole('button', { name: '删除', exact: true }).click();

    await eventually(
      () => server!.query<{ deleted_at: number | null }>('SELECT deleted_at FROM conversations WHERE id = ?', conv.id)[0]?.deleted_at !== null,
      'deleting the cloud conversation marks it deleted on the server',
      15_000,
    );
    await eventually(
      () => !fs.existsSync(path.join(server!.dataDir, 'workspaces', workspaceId))
        && !fs.existsSync(path.join(server!.dataDir, 'conversations', conv.id)),
      'deleting the cloud conversation removes its results and folder copy on the server',
      45_000,
    );
    // The Docker driver keeps the empty `envs/<id>` folder between runs; deleting the conversation removes it.
    expect(fs.existsSync(path.join(server!.dataDir, 'envs', conv.id))).toBe(false);
  });

  test('S13 Given a cloud task finishes, Then intermediate files outside the task folder are cleaned up automatically', async () => {
    const page = await prepare();
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '生成报告并留中间文件');
    await cloudTaskFinished(server!, '生成报告并留中间文件');

    const [conv] = server!.query<{ id: string; workspace_id: string | null }>(
      "SELECT id, workspace_id FROM conversations WHERE title LIKE '生成报告并留中间文件%'",
    );
    const workspaceId = conv.workspace_id ?? conv.id;
    // The task folder result stays on the server.
    expect(fs.existsSync(path.join(server!.dataDir, 'workspaces', workspaceId, 'result.md'))).toBe(true);

    // PRD S13 & tech plan §21: finishing a task destroys the environment and removes intermediate
    // files outside the task folder.
    await eventually(
      () => server!.query<{ env_state: string }>('SELECT env_state FROM runs WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1', conv.id)[0]?.env_state === 'none',
      'the finished task releases its environment so intermediate files outside /workspace are cleaned up',
      15_000,
    );
    expect(listServerContainers(server!.dataDir)).toHaveLength(0);
    // The conversation's folder stays, empty, until the conversation is deleted: Docker Desktop can
    // lose the next run's bind mount when that parent folder is created again.
    expect(fs.readdirSync(path.join(server!.dataDir, 'envs', conv.id))).toEqual([]);
  });

  test('S13 Given server free space is low, Then this computer reminds him', async () => {
    const page = await prepare();
    // Restart the server with a real `storage.low` event published into the server's event log so
    // the desktop receives it through `events.subscribe` upon reconnecting.
    await server!.stop();
    emitLowSpaceOnServer(server!);
    await server!.start();

    await expect(page.getByRole('region', { name: '通知' }).getByText('服务器剩余空间不足')).toBeVisible({ timeout: TASK_TIMEOUT });
    await saveEvidence(page, 's13-low-space-toast');
  });

  test('S13 Given 同时运行的任务数, Then its default is computed at 2 cores and 4 GB per task and he can change it', async () => {
    const page = await prepare();
    const expectedDefault = expectedDefaultConcurrency();
    const nextValue = expectedDefault === 1 ? 2 : 1;

    await openCloudSettings(page);
    const field = page.getByLabel('同时运行的任务数', { exact: true });
    await expect(field).toHaveValue(String(expectedDefault), { timeout: TASK_TIMEOUT });

    await field.fill(String(nextValue));
    const form = field.locator('xpath=ancestor::form');
    await form.getByRole('button', { name: '保存', exact: true }).click();
    await eventually(
      () => server!.query<{ value: string }>("SELECT value FROM settings WHERE key = 'concurrency'")[0]?.value === String(nextValue),
      'the updated concurrency setting is persisted on the server',
    );
    await saveEvidence(page, 's13-concurrency-saved');

    await closeSettings(page);
    await openCloudSettings(page);
    await expect(page.getByLabel('同时运行的任务数', { exact: true })).toHaveValue(String(nextValue), { timeout: TASK_TIMEOUT });
  });

  test('S13 Given concurrent task slots are full, Then new tasks, scheduled tasks and trigger tasks queue in arrival order', async () => {
    test.setTimeout(300_000);
    const page = await prepare({ webhookOrigin: WEBHOOK_ORIGIN });

    // Set concurrency to 1 so a single slow task fills the server cleanly.
    await openCloudSettings(page);
    const field = page.getByLabel('同时运行的任务数', { exact: true });
    await expect(field).toBeVisible({ timeout: TASK_TIMEOUT });
    if (await field.inputValue() !== '1') {
      await field.fill('1');
      await field.locator('xpath=ancestor::form').getByRole('button', { name: '保存', exact: true }).click();
      await eventually(() => server!.query<{ value: string }>("SELECT value FROM settings WHERE key = 'concurrency'")[0]?.value === '1', 'concurrency is set to 1');
    }
    await closeSettings(page);

    // Create a cloud scheduled task.
    await page.getByRole('navigation', { name: /^(Main navigation|主导航)$/ }).getByRole('button', { name: /^(自动化|Automation)$/ }).click();
    await page.getByRole('button', { name: /^(定时任务|Scheduled Tasks)$/ }).click();
    await page.getByRole('main').getByRole('button', { name: /^(新建任务|New Task)$/ }).click();
    const scheduleEditor = page.getByRole('dialog', { name: '新建任务' });
    await scheduleEditor.getByLabel('任务名称', { exact: true }).fill('排队定时');
    await scheduleEditor.getByLabel('任务指令', { exact: true }).fill('排队定时指令');
    await scheduleEditor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(scheduleEditor).toBeHidden();
    await eventually(() => server!.query<{ id: string }>("SELECT id FROM schedules WHERE location = 'cloud'").length === 1, 'cloud schedule saved');
    const [schedule] = server!.query<{ id: string }>("SELECT id FROM schedules WHERE location = 'cloud'");

    // Create a cloud HTTP webhook trigger and read its callback path from the detail view.
    await page.getByRole('button', { name: /^(监听事件|Triggers)$/ }).click();
    await page.getByRole('main').getByRole('button', { name: /^(新建监听|New Trigger)$/ }).click();
    const triggerEditor = page.getByRole('dialog', { name: '新建监听' });
    await triggerEditor.getByLabel('触发器名称', { exact: true }).fill('排队监听');
    await triggerEditor.getByLabel('执行指令', { exact: true }).fill('排队监听指令');
    await triggerEditor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(triggerEditor).toBeHidden();
    await expect(page.getByRole('heading', { name: '排队监听', level: 1 })).toBeVisible({ timeout: TASK_TIMEOUT });
    const webhookCode = page.locator('code').filter({ hasText: `POST ${WEBHOOK_ORIGIN}/hooks/` });
    await expect(webhookCode).toBeVisible({ timeout: TASK_TIMEOUT });
    const webhookPath = new URL((await webhookCode.textContent())!.replace(/^POST\s+/, '').trim()).pathname;

    // Start a slow task that fills the single concurrency slot.
    await startNewTask(page);
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '占满名额');
    await eventually(
      () => server!.query<{ state: string }>("SELECT r.state FROM runs r JOIN conversations c ON c.id = r.conversation_id WHERE c.title LIKE '占满名额%'")[0]?.state === 'running',
      'the first task occupies the sole slot',
      TASK_TIMEOUT,
    );

    // 1) Enqueue a new user task.
    await startNewTask(page);
    await sendMessage(page, '排队新任务');
    await expect(page.locator('[data-chat-scroll-content]').getByText('等待开始')).toBeVisible({ timeout: TASK_TIMEOUT });

    // 2) Trigger the cloud HTTP webhook so a trigger run enters the same queue.
    const webhookResponse = await fetch(`http://127.0.0.1:7811${webhookPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'queue-test' }),
    });
    expect(webhookResponse.ok).toBe(true);
    await eventually(
      () => server!.query<{ count: number }>("SELECT COUNT(*) AS count FROM runs WHERE source = 'trigger'")[0]!.count === 1,
      'the trigger run is queued',
      TASK_TIMEOUT,
    );

    // 3) Make the scheduled task due so it enters the same queue after the trigger run.
    setScheduleDueNow(schedule.id);
    await eventually(
      () => server!.query<{ count: number }>("SELECT COUNT(*) AS count FROM runs WHERE source = 'schedule'")[0]!.count === 1,
      'the scheduled run is queued',
      TASK_TIMEOUT,
    );

    // Wait for all four runs to finish and verify FIFO start order: user -> user -> trigger -> schedule.
    await eventually(
      () => server!.query<{ count: number }>("SELECT COUNT(*) AS count FROM runs WHERE state = 'finished'")[0]!.count === 4,
      'all four runs finish sequentially',
      180_000,
    );
    const ordered = server!.query<{ source: string; started_at: number }>(
      'SELECT source, started_at FROM runs ORDER BY started_at ASC, rowid ASC',
    );
    expect(ordered.map((row) => row.source)).toEqual(['user', 'user', 'trigger', 'schedule']);
  });
});
