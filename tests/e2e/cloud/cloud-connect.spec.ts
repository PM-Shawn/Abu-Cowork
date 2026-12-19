/**
 * S1 安装服务器并连接 and S16 设备列表和移除设备, in the real Electron shell against a real
 * server (tests/e2e/cloud/cloudHelpers.ts): the bundled `abu` daemon runs on loopback with no
 * connection service, and the desktop pairs with it through 「使用自己的地址」.
 */
import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type { ElectronApplication, Page } from 'playwright';
import {
  closeAbuElectron,
  createElectronDataRoot,
  dismissFirstRunOverlays,
  launchAbuElectron,
  pressWhenSettled,
  REPO_ROOT,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from '../electronHelpers';
import { buildCloudServer, CloudServer, requireDocker } from './cloudHelpers';

const READY_TIMEOUT = 45_000;
// The same server built to speak protocol 2 and to accept only protocol 2 clients.
const NEWER_SERVER = path.join(REPO_ROOT, 'server', 'dist', 'abu-protocol-2.mjs');
const PORT = 27880;
const ROUTE_NOTE = '服务器装好后会通过阿布的线路和你的电脑连接，不需要设置网络。对话和文件经过加密，阿布看不到。想让这台电脑只通过自己的线路连接服务器，打开「使用自己的地址」。';

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;

async function startServer(program?: string): Promise<CloudServer> {
  server = new CloudServer(dataRoot!.rootDir, { port: PORT, program });
  await server.start();
  return server;
}

async function openApp(): Promise<Page> {
  app = (await launchAbuElectron(dataRoot)).app;
  const page = await app.firstWindow({ timeout: READY_TIMEOUT });
  await page.waitForLoadState('domcontentloaded');
  await expect(page.getByPlaceholder('想让阿布帮你做点什么？')).toBeVisible({ timeout: READY_TIMEOUT });
  await dismissFirstRunOverlays(page);
  return page;
}

async function openCloudSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^(我|Me|登录 \/ 注册|Sign in \/ Sign up)$/ }).first().click();
  await page.getByRole('menuitem', { name: /^(设置|Settings)$/ }).click();
  await page.getByRole('navigation', { name: '设置' }).getByRole('button', { name: '云端' }).click();
}

test.describe('S1 安装服务器并连接', () => {
  test.beforeAll(() => {
    requireDocker();
    buildCloudServer();
    execFileSync(process.execPath, ['scripts/build-server.mjs', '--protocol-version', '2'], { cwd: REPO_ROOT, stdio: 'ignore' });
  });

  test.afterEach(async () => {
    if (app) {
      await closeAbuElectron(app);
      app = undefined;
    }
    await server?.stop();
    server = undefined;
    if (dataRoot) {
      removeElectronDataRoot(dataRoot);
      dataRoot = undefined;
    }
  });

  test('Given a freshly installed server, When the pairing code is entered with its own address, Then this computer is connected and listed, and removing it on the server disconnects it', async () => {
    dataRoot = createElectronDataRoot();
    const code = (await startServer()).currentCode();
    const page = await openApp();

    // Given no server is connected, choosing 「云端」 under the composer opens 「连接服务器」.
    const composer = page.getByPlaceholder('想让阿布帮你做点什么？');
    await composer.fill('整理这周的周报');
    await page.getByRole('combobox', { name: '在哪里运行' }).click();
    await page.getByRole('option', { name: '云端' }).click();
    const connectPage = page.getByRole('dialog', { name: '连接服务器' });
    await expect(connectPage).toBeVisible();
    await expect(connectPage.getByText(ROUTE_NOTE)).toHaveCount(0);
    await expect(connectPage.getByText('Windows 10 和 Windows Server 2022 上的服务器只能通过阿布的线路连接。')).toBeVisible();
    // Closing the page puts the run location back on 「这台电脑」 and keeps what was typed.
    await connectPage.getByRole('button', { name: '关闭' }).click();
    await expect(connectPage).toBeHidden();
    await expect(page.getByRole('combobox', { name: '在哪里运行' })).toHaveText(/这台电脑/);
    await expect(composer).toHaveValue('整理这周的周报');

    // Enter the address and code in the cloud settings.
    await openCloudSettings(page);
    await expect(page.getByText('还没有连接服务器')).toBeVisible();
    await page.getByRole('button', { name: '连接服务器' }).click();
    // The window takes the name of the step it shows: 「连接服务器」, then 「要带到云端的东西」.
    const dialog = page.getByTestId('cloud-connect-page');
    await expect(dialog.getByRole('switch', { name: '使用自己的地址' })).toBeChecked();
    await dialog.getByLabel('地址', { exact: true }).fill(`127.0.0.1:${PORT}`);
    await dialog.getByLabel('配对码', { exact: true }).fill(code.toLowerCase());
    await dialog.getByRole('button', { name: '连接' }).click();

    // Then the computer is connected without a server password and offers what goes to the cloud.
    await expect(dialog.getByRole('heading', { name: '要带到云端的东西' })).toBeVisible({ timeout: READY_TIMEOUT });
    await pressWhenSettled(dialog.getByRole('button', { name: '带到云端' }));
    await pressWhenSettled(dialog.getByRole('button', { name: '完成' }));
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('switch', { name: '允许远程控制这台电脑' })).toBeFocused();
    await expect(page.getByText('已连接', { exact: true })).toBeVisible();
    const devices = page.getByRole('table', { name: '设备' });
    await expect(devices.getByText('这台电脑')).toBeVisible();
    await expect(devices.getByRole('row')).toHaveCount(2);

    const listed = server!.abu('devices', 'list');
    expect(listed).toMatch(/desktop\s+在线/);

    // When the device is removed on the server, Then this computer disconnects and has to pair again.
    const deviceId = listed.trim().split(/\s+/)[0];
    server!.abu('devices', 'remove', deviceId);
    await expect(page.getByText('还没有连接服务器')).toBeVisible({ timeout: 5_000 });
  });

  test('Given a used pairing code or a stopped server, When the code is entered, Then the page says the code expired or the server is not online', async () => {
    dataRoot = createElectronDataRoot();
    const running = await startServer();
    const used = running.currentCode();
    running.newCode();
    const page = await openApp();
    await openCloudSettings(page);
    await page.getByRole('button', { name: '连接服务器' }).click();
    const dialog = page.getByRole('dialog', { name: '连接服务器' });
    await expect(dialog.getByRole('switch', { name: '使用自己的地址' })).toBeChecked();
    await dialog.getByLabel('地址', { exact: true }).fill(`127.0.0.1:${PORT}`);

    // `abu pair` replaced the first code.
    await dialog.getByLabel('配对码', { exact: true }).fill(used);
    await dialog.getByRole('button', { name: '连接' }).click();
    await expect(dialog.getByText('配对码已过期')).toBeVisible({ timeout: READY_TIMEOUT });
    await expect(dialog.getByText('abu pair', { exact: true })).toBeVisible();

    await running.stop();
    await dialog.getByRole('button', { name: '连接' }).click();
    await expect(dialog.getByText('服务器没有在线')).toBeVisible({ timeout: READY_TIMEOUT });
  });

  test('Given the server runs a newer Abu than this computer, When the code is entered, Then the page asks to update the desktop app', async () => {
    dataRoot = createElectronDataRoot();
    const code = (await startServer(NEWER_SERVER)).currentCode();
    const page = await openApp();
    await openCloudSettings(page);
    await page.getByRole('button', { name: '连接服务器' }).click();
    const dialog = page.getByRole('dialog', { name: '连接服务器' });
    await expect(dialog.getByRole('switch', { name: '使用自己的地址' })).toBeChecked();
    await dialog.getByLabel('地址', { exact: true }).fill(`127.0.0.1:${PORT}`);
    await dialog.getByLabel('配对码', { exact: true }).fill(code);
    await dialog.getByRole('button', { name: '连接' }).click();

    await expect(dialog.getByText('服务器上的阿布比这台电脑上的新，请更新电脑应用。')).toBeVisible({ timeout: READY_TIMEOUT });
    await expect(dialog.getByRole('button', { name: '检查更新' })).toBeVisible();
    await expect(dialog.getByText(/^已连接服务器/)).toHaveCount(0);
  });
});
