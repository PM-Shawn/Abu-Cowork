/**
 * S2 把电脑上的东西带到云端, in the real Electron shell against a real server
 * (tests/e2e/cloud/cloudHelpers.ts). The desktop starts with memory, a skill, an expert, a model
 * service, connectors the user added (a web address, an address on this computer and, where a
 * spec needs it, a program on this computer) besides the browser connector Abu sets up itself,
 * and a site permission; it pairs through 「使用自己的地址」 and confirms 「要带到云端的东西」. The spec
 * then reads what the server holds.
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
import { persistedStoreVersion } from '../storeVersions';
import {
  buildCloudServer,
  closeSettings,
  CloudServer,
  desktopLibraryDir,
  eventually,
  keepConnectorsHere,
  openAbu,
  pairWithOwnAddress,
  patchPersistedStores,
  requireDocker,
  saveEvidence,
  writeLibraryFile,
} from './cloudHelpers';

const PORT = 27881;
const READY_TIMEOUT = 45_000;
const PROVIDER_NAME = 'Abu E2E loopback mock';
const PROVIDER_ID = 'abu-e2e-local-provider';
const PROVIDER_KEY = 'abu-e2e-test-key-not-a-real-secret';
const WEB_CONNECTOR = '天气服务';
const WEB_CONNECTOR_TOKEN = 'abu-e2e-connector-token-not-a-real-secret';
const LOCAL_CONNECTOR = '本机笔记';
const PROGRAM_CONNECTOR = '本机工具';
/** The browser connector Abu sets up on every computer (src/core/agent/mcpDiscovery.ts). */
const FIRST_PARTY_CONNECTOR = 'abu-browser-bridge';
const SCHEDULED_ID = 'e2e-weekly-report';
const SCHEDULED_NAME = '每周周报';
const LIBRARY = {
  'memory/weekly-report.md': '---\nname: 周报格式\ndescription: 周报用三段式\ntype: user\n---\n周报按「本周完成、问题、下周计划」三段写。\n',
  'memory/reply-tone.md': '---\nname: 回复语气\ndescription: 回复简短\ntype: feedback\n---\n回复保持简短。\n',
  'skills/weekly-report/SKILL.md': '---\nname: weekly-report\ndescription: 整理周报\n---\n按三段式整理周报。\n',
  'agents/editor/AGENT.md': '---\nname: editor\ndescription: 文字编辑\n---\n你是一位文字编辑。\n',
};

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;

/**
 * A desktop with every kind of thing the list names, and a running server. The connector program is
 * added only where a spec needs it: the server checks it in a connector environment, which can take
 * the check's whole minute on a test server without the connector image.
 */
async function prepare({ programConnector = false } = {}): Promise<Page> {
  dataRoot = createElectronDataRoot();
  for (const [relative, content] of Object.entries(LIBRARY)) writeLibraryFile(desktopLibraryDir(dataRoot), relative, content);
  server = new CloudServer(dataRoot.rootDir, { port: PORT });
  await server.start();
  const opened = await openAbu(dataRoot);
  app = opened.app;
  const page = opened.page;
  await configureLocalMockProvider(page, 'http://127.0.0.1:9/v1', { apiKey: PROVIDER_KEY, providerId: PROVIDER_ID, providerName: PROVIDER_NAME });
  await patchPersistedStores(page, {
    'abu-settings': { state: { browserSitePermissions: { 'example.com': 'allowed' }, permissionMode: 'smart' } },
    'abu-mcp-store': {
      created: 1,
      state: {
        servers: {
          [WEB_CONNECTOR]: {
            config: { name: WEB_CONNECTOR, transport: 'http', url: 'https://93.184.215.14/mcp', headers: { Authorization: `Bearer ${WEB_CONNECTOR_TOKEN}` }, enabled: false },
            status: 'disconnected', tools: [],
          },
          [LOCAL_CONNECTOR]: {
            config: { name: LOCAL_CONNECTOR, transport: 'http', url: 'http://localhost:3999/mcp', enabled: false },
            status: 'disconnected', tools: [],
          },
          ...(programConnector ? {
            [PROGRAM_CONNECTOR]: {
              config: { name: PROGRAM_CONNECTOR, transport: 'stdio', command: '/Users/example/bin/notes-mcp', args: [], env: {}, enabled: false },
              status: 'disconnected', tools: [],
            },
          } : {}),
        },
      },
    },
  });
  return page;
}

/** The connector's own row inside the expanded 连接器 section, without the section's row around it. */
function connectorRow(dialog: Locator, name: string): Locator {
  const page = dialog.page();
  return dialog.getByRole('listitem')
    .filter({ has: page.getByRole('checkbox', { name, exact: true }) })
    .filter({ hasNot: page.getByRole('list') });
}

async function openList(page: Page): Promise<Locator> {
  const dialog = await pairWithOwnAddress(page, server!);
  await expect(dialog.getByRole('heading', { name: '要带到云端的东西' })).toBeVisible({ timeout: READY_TIMEOUT });
  return dialog;
}

async function carry(dialog: Locator): Promise<void> {
  await pressWhenSettled(dialog.getByRole('button', { name: '带到云端' }));
  await expect(dialog.getByRole('button', { name: '完成' })).toBeVisible({ timeout: READY_TIMEOUT });
}

function serverFile(relative: string): string {
  return path.join(server!.libraryDir, relative);
}

function expectLibraryOnServer(): void {
  for (const [relative, content] of Object.entries(LIBRARY)) expect(fs.readFileSync(serverFile(relative), 'utf8')).toBe(content);
}

function connectorStatus(name: string): string | undefined {
  return server!.query<{ status: string }>("SELECT status FROM connectors WHERE json_extract(definition, '$.name') = ? AND deleted = 0", name)[0]?.status;
}

function settingKeys(prefix: string): string[] {
  return server!.query<{ key: string }>('SELECT key FROM settings WHERE key LIKE ? ORDER BY key', `${prefix}%`).map(({ key }) => key);
}

/** The preferences copy the server keeps for this desktop: each item with its value. */
function serverPreferences(): Record<string, { value?: unknown }> {
  const rows = server!.query<{ value: string }>("SELECT value FROM settings WHERE key LIKE 'migration:preferences:%'");
  expect(rows).toHaveLength(1);
  return (JSON.parse(rows[0].value) as { items: Record<string, { value?: unknown }> }).items;
}

test.describe('S2 把电脑上的东西带到云端', () => {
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

  test('S2 Given pairing succeeded, Then the page lists what goes to the cloud with counts, and confirming carries it to the server', async () => {
    const page = await prepare();
    const dialog = await openList(page);
    await saveEvidence(page, 's2-migration-list');
    // A section's text runs on into the names it lists while collapsed.
    await expect(dialog.getByRole('list').first().getByRole('listitem').filter({ hasNot: page.getByRole('checkbox') })).toHaveText([
      /^记忆\s*2$/, /^技能和专家\s*2$/, /^模型服务和密钥\s*1(?!\d)/, /^连接器\s*2(?!\d)/, /^网站权限设置\s*1$/,
    ]);
    await dialog.getByRole('button', { name: /^连接器/ }).click();
    for (const name of [WEB_CONNECTOR, LOCAL_CONNECTOR]) {
      await expect(dialog.getByRole('checkbox', { name, exact: true })).toBeChecked();
    }
    // The browser connector Abu sets up itself stays on this computer; the server has its own browser.
    await expect(dialog.getByRole('checkbox', { name: FIRST_PARTY_CONNECTOR, exact: true })).toHaveCount(0);

    await carry(dialog);
    expectLibraryOnServer();
    expect(settingKeys('migration:providers:')).toEqual([`migration:providers:${PROVIDER_ID}`]);
    expect(settingKeys('migration:sitePermissions:')).toEqual(['migration:sitePermissions:example.com']);
    expect(connectorStatus(FIRST_PARTY_CONNECTOR)).toBeUndefined();
    await saveEvidence(page, 's2-migration-done');
  });

  test('S2 Given model services and connectors in the list, When one of each is unticked, Then they stay off the server and the connector is only for this computer', async () => {
    const page = await prepare();
    const dialog = await openList(page);

    await dialog.getByRole('button', { name: /^模型服务和密钥/ }).click();
    await dialog.getByRole('checkbox', { name: PROVIDER_NAME, exact: true }).click();
    await expect(dialog.getByRole('checkbox', { name: PROVIDER_NAME, exact: true })).not.toBeChecked();
    await keepConnectorsHere(dialog, WEB_CONNECTOR);
    await expect(connectorRow(dialog, WEB_CONNECTOR).getByText('只能在这台电脑上用', { exact: true })).toBeVisible();

    await carry(dialog);
    await expect(connectorRow(dialog, WEB_CONNECTOR).getByText('只能在这台电脑上用', { exact: true })).toBeVisible();
    await saveEvidence(page, 's2-migration-unticked');
    expect(settingKeys('migration:providers:')).toEqual([]);
    expect(connectorStatus(WEB_CONNECTOR)).toBeUndefined();
    // Memory, skills, experts and site permissions go as a whole.
    expectLibraryOnServer();
    expect(settingKeys('migration:sitePermissions:')).toEqual(['migration:sitePermissions:example.com']);
  });

  test('S2 Given how Abu works (settings such as the permission mode), Then they are not listed, always go to the server, and later changes on the computer follow', async () => {
    const page = await prepare();
    const dialog = await openList(page);
    await expect(dialog.getByRole('list').first().getByRole('listitem').filter({ hasNot: page.getByRole('checkbox') })).toHaveCount(5);
    await carry(dialog);

    const carried = serverPreferences();
    expect(carried.permissionMode.value).toBe('smart');
    expect(carried.language.value).toBe('zh-CN');
    // Window, appearance and shortcut settings belong to this computer's interface.
    for (const key of ['theme', 'shortcuts', 'windowBounds']) expect(carried[key]).toBeUndefined();

    await pressWhenSettled(dialog.getByRole('button', { name: '完成' }));
    await patchPersistedStores(page, { 'abu-settings': { state: { permissionMode: 'autonomous' } } });
    await eventually(() => serverPreferences().permissionMode.value === 'autonomous', 'the changed permission mode reaches the server');
  });

  test('S2 Given a connector at a web address, Then it goes to the server with its sign-in and the server uses it directly', async () => {
    const page = await prepare();
    const dialog = await openList(page);
    await carry(dialog);

    expect(connectorStatus(WEB_CONNECTOR)).toBe('ready');
    const [web] = server!.query<{ secret_ref: string | null; definition: string }>(
      "SELECT secret_ref, definition FROM connectors WHERE json_extract(definition, '$.name') = ?", WEB_CONNECTOR,
    );
    expect(web.secret_ref).not.toBeNull();
    // The sign-in is kept as a secret, never in the connector's row.
    expect(web.definition).not.toContain(WEB_CONNECTOR_TOKEN);
    // A connector at this computer's own address cannot be reached from the server, so the server keeps none.
    expect(connectorStatus(LOCAL_CONNECTOR)).toBeUndefined();
    await expect(connectorRow(dialog, LOCAL_CONNECTOR).getByText('只能在这台电脑上用', { exact: true })).toBeVisible();
    await expect(connectorRow(dialog, WEB_CONNECTOR).getByText('只能在这台电脑上用', { exact: true })).toHaveCount(0);
  });

  test('S2 Given a connector that runs as a program on the computer and cannot start on the server, Then it is marked 只能在这台电脑上用 and the rest is carried', async () => {
    // The server checks the program for up to a minute (PROBE_TIMEOUT_MS in server/src/daemon/connectors.ts).
    test.setTimeout(180_000);
    const page = await prepare({ programConnector: true });
    const dialog = await openList(page);
    await pressWhenSettled(dialog.getByRole('button', { name: '带到云端' }));
    await expect(dialog.getByRole('button', { name: '完成' })).toBeVisible({ timeout: 90_000 });
    // The test server has no image to start a connector program in, so it cannot start this one.
    await expect(connectorRow(dialog, PROGRAM_CONNECTOR).getByText('只能在这台电脑上用', { exact: true })).toBeVisible();
    expect(connectorStatus(PROGRAM_CONNECTOR)).toBeUndefined();
    expect(connectorStatus(WEB_CONNECTOR)).toBe('ready');
    expectLibraryOnServer();
    await saveEvidence(page, 's2-program-connector-local');
  });

  test('S2 Given a scheduled task already on the computer, Then it stays on the computer and runs there as before', async () => {
    const page = await prepare();
    const createdAt = Date.UTC(2026, 10, 2, 1);
    await patchPersistedStores(page, {
      'abu-schedule': {
        created: persistedStoreVersion('abu-schedule'),
        state: {
          tasks: {
            [SCHEDULED_ID]: {
              id: SCHEDULED_ID, name: SCHEDULED_NAME, prompt: '整理本周的周报。',
              schedule: { frequency: 'weekly', time: { hour: 9, minute: 0 }, dayOfWeek: 1 },
              // Paused: a missed run would otherwise be caught up while the spec runs.
              status: 'paused', createdAt, updatedAt: createdAt, lastRunAt: createdAt, runs: [], totalRuns: 3,
            },
          },
        },
      },
    });
    const dialog = await openList(page);
    await carry(dialog);
    await pressWhenSettled(dialog.getByRole('button', { name: '完成' }));
    await expect(dialog).toBeHidden();
    await closeSettings(page);

    expect(server!.query('SELECT id FROM schedules')).toEqual([]);
    await page.getByRole('navigation', { name: /^(Main navigation|主导航)$/ }).getByRole('button', { name: /^(自动化|Automation)$/ }).click();
    await page.getByRole('button', { name: /^(定时任务|Scheduled Tasks)$/ }).click();
    const cards = page.locator('[data-automation-entry]');
    await expect(cards).toHaveCount(1);
    await cards.getByRole('button', { name: new RegExp(SCHEDULED_NAME) }).click();
    await page.getByRole('button', { name: '编辑', exact: true }).click();
    const editor = page.getByRole('dialog', { name: '编辑任务' });
    await expect(editor.getByRole('combobox', { name: '在哪里运行' })).toHaveText('这台电脑');
    await expect(editor.getByText('电脑要开着', { exact: true })).toBeVisible();
    await saveEvidence(page, 's2-schedule-stays');
  });

  test('S2 Given the server drops while carrying, When the server is back and 「重新上传」 is pressed, Then everything he chose reaches the server', async () => {
    const page = await prepare();
    const dialog = await openList(page);
    await keepConnectorsHere(dialog, WEB_CONNECTOR);

    await server!.stop();
    await pressWhenSettled(dialog.getByRole('button', { name: '带到云端' }));
    const retry = dialog.getByRole('button', { name: '重新上传' });
    await expect(retry).toBeVisible({ timeout: READY_TIMEOUT });
    await expect(dialog.getByRole('button', { name: '完成' })).toHaveCount(0);
    await saveEvidence(page, 's2-migration-retry');
    expect(fs.existsSync(serverFile('memory/weekly-report.md'))).toBe(false);

    await server!.start();
    await eventually(() => server!.abu('devices', 'list').includes('在线'), 'the desktop reconnects to the restarted server', READY_TIMEOUT);
    // What he unticked before the server dropped is still unticked.
    const connectors = dialog.getByRole('button', { name: /^连接器/ });
    if (await connectors.getAttribute('aria-expanded') !== 'true') await connectors.click();
    await expect(dialog.getByRole('checkbox', { name: WEB_CONNECTOR, exact: true })).not.toBeChecked();
    await expect(dialog.getByRole('checkbox', { name: LOCAL_CONNECTOR, exact: true })).toBeChecked();
    await pressWhenSettled(retry);
    await expect(dialog.getByRole('button', { name: '完成' })).toBeVisible({ timeout: READY_TIMEOUT });
    expectLibraryOnServer();
    expect(connectorStatus(WEB_CONNECTOR)).toBeUndefined();
  });

  test('S2 Given the list cannot be read on this computer, Then the page says why with 「重试」, and 「重试」 shows the list once it can be read', async () => {
    const page = await prepare();
    const memory = path.join(desktopLibraryDir(dataRoot!), 'memory');
    fs.chmodSync(memory, 0o000);
    try {
      const dialog = await openList(page);
      await expect(dialog.getByText('无法读取或更新本机的库文件。', { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
      const retry = dialog.getByRole('button', { name: '重试', exact: true });
      await expect(retry).toBeVisible();
      await expect(dialog.getByRole('button', { name: /^连接器/ })).toHaveCount(0);
      await saveEvidence(page, 's2-read-failure');

      fs.chmodSync(memory, 0o755);
      await pressWhenSettled(retry);
      await expect(dialog.getByRole('list').first().getByRole('listitem').filter({ hasNot: page.getByRole('checkbox') }).first())
        .toHaveText(/^记忆\s*2$/, { timeout: READY_TIMEOUT });
      await expect(dialog.getByText('无法读取或更新本机的库文件。', { exact: true })).toHaveCount(0);
      await expect(retry).toHaveCount(0);
      await carry(dialog);
      expectLibraryOnServer();
      await saveEvidence(page, 's2-read-failure-retried');
    } finally {
      fs.chmodSync(memory, 0o755);
    }
  });
});
