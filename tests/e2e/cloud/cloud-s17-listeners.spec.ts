/**
 * S17 监听事件在云端运行: the listener editor's 「在哪里运行」, the receiving address of a 网址回调
 * listener and its callbacks handled by the server while this computer is closed, in the real
 * Electron shell paired with a real server (tests/e2e/cloud/cloudHelpers.ts). The daemon serves
 * the callbacks of `ABU_WEBHOOK_ORIGIN` on loopback port 7811 (server/src/daemon/main.ts).
 */
import { expect, test } from '@playwright/test';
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

const PORT = 27893;
const TASK_TIMEOUT = 90_000;
const WEBHOOK_ORIGIN = 'https://e2e.abu.local';
/** The loopback port the daemon serves the callbacks of `ABU_WEBHOOK_ORIGIN` on. */
const WEBHOOK_PORT = 7811;
const EXISTING_ID = 'e2e-alert-listener';
const EXISTING_NAME = '机房告警';

const SCRIPTS: Record<string, CloudStep[]> = {
  处理监控告警: [{ reply: '告警已处理：磁盘使用率已恢复正常。' }],
};

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;
let mock: OpenAiMock | undefined;

async function connected(seed?: () => Record<string, unknown>, withModel = false): Promise<Page> {
  dataRoot = createElectronDataRoot();
  if (withModel) mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
  server = new CloudServer(dataRoot.rootDir, { port: PORT, webhookOrigin: WEBHOOK_ORIGIN });
  await server.start();
  const opened = await openAbu(dataRoot);
  app = opened.app;
  if (mock) await configureLocalMockProvider(opened.page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
  if (seed) await patchPersistedStores(opened.page, { 'abu-triggers': { state: seed(), created: persistedStoreVersion('abu-triggers') } });
  await pairAndCarry(opened.page, server);
  return opened.page;
}

async function openListeners(page: Page): Promise<void> {
  await page.getByRole('navigation', { name: /^(Main navigation|主导航)$/ }).getByRole('button', { name: /^(自动化|Automation)$/ }).click();
  await page.getByRole('button', { name: /^(监听事件|Triggers)$/ }).click();
}

/** Opens 「新建监听」 and returns the editor. */
async function newListener(page: Page): Promise<Locator> {
  await openListeners(page);
  await page.getByRole('main').getByRole('button', { name: /^(新建监听|New Trigger)$/ }).click();
  const editor = page.getByRole('dialog', { name: '新建监听' });
  await expect(editor).toBeVisible();
  return editor;
}

function location(editor: Locator): Locator {
  return editor.getByRole('combobox', { name: '在哪里运行' });
}

/** The receiving address 「HTTP 接收地址」 shows, as `POST <address>`. */
function receivingAddress(scope: Locator): Locator {
  return scope.locator('code').filter({ hasText: /^POST / });
}

function serverTriggers(): { id: string; location: string; name: string }[] {
  return server!.query("SELECT id, location, json_extract(definition, '$.name') AS name FROM triggers ORDER BY id");
}

/** Saves a new 网址回调 listener with `name` and `prompt` and returns its detail page. */
async function createCloudListener(page: Page, name: string, prompt: string): Promise<Locator> {
  const editor = await newListener(page);
  await expect(editor.getByRole('radio', { name: 'HTTP 接收', exact: true })).toBeChecked();
  await expect(location(editor)).toHaveText('云端');
  await editor.getByLabel('触发器名称', { exact: true }).fill(name);
  await editor.getByLabel('执行指令', { exact: true }).fill(prompt);
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toBeHidden();
  await eventually(() => serverTriggers().some((row) => row.name === name && row.location === 'cloud'), 'the server keeps the listener');
  await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible({ timeout: TASK_TIMEOUT });
  return page.getByRole('main');
}

test.describe('S17 监听事件在云端运行', () => {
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

  test('S17 Given the computer is connected, When a 网址回调 listener is created, Then it runs in the cloud and its edit page shows the server\'s receiving address', async () => {
    const page = await connected();
    const editor = await newListener(page);
    await expect(location(editor)).toHaveText('云端');
    await location(editor).click();
    await expect(page.getByRole('option', { name: '这台电脑' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(editor).toBeHidden();

    const detail = await createCloudListener(page, '监控告警', '处理监控告警：$EVENT_DATA');
    await expect(receivingAddress(detail)).toHaveText(new RegExp(`^POST ${WEBHOOK_ORIGIN}/hooks/[^/]+/[^/]+$`));
    const address = (await receivingAddress(detail).textContent())!.replace(/^POST /, '');

    await detail.getByRole('button', { name: '编辑', exact: true }).click();
    const edit = page.getByRole('dialog', { name: '编辑监听' });
    await expect(location(edit)).toHaveText('云端');
    await expect(edit.getByText('HTTP 接收地址', { exact: true })).toBeVisible();
    await expect(receivingAddress(edit)).toHaveText(`POST ${address}`);
    await expect(edit.getByText(/localhost/)).toHaveCount(0);
    await saveEvidence(page, 's17-cloud-address');
  });

  test('S17 Given a 网址回调 listener runs in the cloud, When a callback reaches its address while this computer is closed, Then the server handles it and the result shows in the conversation list once the computer reopens', async () => {
    const page = await connected(undefined, true);
    const detail = await createCloudListener(page, '监控告警', '处理监控告警：$EVENT_DATA');
    const address = new URL((await receivingAddress(detail).textContent())!.replace(/^POST /, ''));
    const [listener] = serverTriggers().filter((row) => row.name === '监控告警');

    await closeAbuElectron(app!);
    app = undefined;

    const response = await fetch(`http://127.0.0.1:${WEBHOOK_PORT}${address.pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alert: 'disk', usage: 0.93 }),
    });
    expect(response.ok).toBe(true);
    await eventually(
      () => server!.query<{ outcome: string }>('SELECT outcome FROM trigger_runs WHERE trigger_id = ? ORDER BY rowid DESC LIMIT 1', listener.id)[0]?.outcome === 'completed',
      'the server handles the callback while this computer is closed',
      TASK_TIMEOUT,
    );
    expect(server!.query<{ state: string }>("SELECT state FROM runs WHERE source = 'trigger'")).toEqual([{ state: 'finished' }]);

    const reopened = await openAbu(dataRoot!);
    app = reopened.app;
    const page2 = reopened.page;
    const showSidebar = page2.getByRole('button', { name: '显示侧栏', exact: true });
    if (await showSidebar.isVisible()) await showSidebar.click();
    const row = page2.locator('[data-conversation-row]').filter({ hasText: '监控告警' }).first();
    await expect(row).toBeVisible({ timeout: TASK_TIMEOUT });
    await row.click();
    await expect(page2.getByRole('main').getByText('告警已处理：磁盘使用率已恢复正常。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await saveEvidence(page2, 's17-callback-result');
  });

  test('S17 Given a listener already on this computer, Then it stays there, and changing 在哪里运行 to 云端 follows the rule of S10', async () => {
    const createdAt = Date.UTC(2026, 10, 2, 1);
    const page = await connected(() => ({
      triggers: {
        [EXISTING_ID]: {
          id: EXISTING_ID, name: EXISTING_NAME, status: 'active',
          source: { type: 'http' }, filter: { type: 'always' },
          action: { prompt: '处理机房告警：$EVENT_DATA', capability: 'read_tools' },
          debounce: { enabled: false, windowSeconds: 60 },
          createdAt, updatedAt: createdAt, runs: [], totalRuns: 0,
        },
      },
    }));
    // Pairing leaves the listener on this computer, with this computer's receiving address.
    expect(serverTriggers()).toEqual([]);
    await openListeners(page);
    const cards = page.locator('[data-automation-entry]');
    await expect(cards).toHaveCount(1);
    await cards.getByRole('button', { name: new RegExp(EXISTING_NAME) }).click();
    const detail = page.getByRole('main');
    await expect(receivingAddress(detail)).toHaveText(new RegExp(`^POST http://localhost:\\d+/trigger/${EXISTING_ID}$`));

    await detail.getByRole('button', { name: '编辑', exact: true }).click();
    const editor = page.getByRole('dialog', { name: '编辑监听' });
    await expect(location(editor)).toHaveText('这台电脑');
    await expect(editor.getByText('电脑要开着', { exact: true })).toBeVisible();
    await location(editor).click();
    await expect(page.getByRole('option', { name: '云端' })).toBeEnabled();
    await page.getByRole('option', { name: '云端' }).click();
    await expect(location(editor)).toHaveText('云端');
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(editor).toBeHidden();

    await eventually(() => serverTriggers().some((row) => row.id === EXISTING_ID && row.location === 'cloud'), 'the server runs the listener');
    expect(serverTriggers()).toHaveLength(1);
    await expect(receivingAddress(detail)).toHaveText(new RegExp(`^POST ${WEBHOOK_ORIGIN}/hooks/`), { timeout: TASK_TIMEOUT });
    await page.getByRole('button', { name: '返回列表' }).click();
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText(EXISTING_NAME);
    await saveEvidence(page, 's17-adopted');
  });
});
