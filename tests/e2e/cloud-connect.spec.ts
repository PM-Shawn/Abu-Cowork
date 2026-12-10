/**
 * S1 安装服务器并连接 and S16 设备列表和移除设备, in the real Electron shell against a real
 * server: the bundled `abu` daemon (scripts/build-server.mjs) runs on loopback with no
 * connection service, and the desktop pairs with it through 「使用自己的地址」.
 */
import { expect, test } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ElectronApplication, Page } from 'playwright';
import {
  closeAbuElectron,
  createElectronDataRoot,
  dismissFirstRunOverlays,
  launchAbuElectron,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from './electronHelpers';

const READY_TIMEOUT = 45_000;
const REPO_ROOT = process.cwd();
const SERVER = path.join(REPO_ROOT, 'server', 'dist', 'abu.mjs');
// The same server built to speak protocol 2 and to accept only protocol 2 clients.
const NEWER_SERVER = path.join(REPO_ROOT, 'server', 'dist', 'abu-protocol-2.mjs');
const PORT = 27880;
const ADMIN_GROUP = execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim();
const ENV_IMAGE_VERSION = 'v0-test';
const ROUTE_NOTE = '服务器装好后会通过阿布的线路和你的电脑连接，不需要设置网络。对话和文件经过加密，阿布看不到。想让这台电脑只通过自己的线路连接服务器，打开「使用自己的地址」。';
const CODE_PATTERN = /[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}/;

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let daemon: ChildProcess | undefined;

function serverDir(): { dataDir: string; socket: string } {
  return { dataDir: path.join(dataRoot!.rootDir, 'srv'), socket: path.join(dataRoot!.rootDir, 'srv', 'admin.sock') };
}

function serverEnv(): NodeJS.ProcessEnv {
  const { dataDir, socket } = serverDir();
  return {
    ...process.env,
    ABU_DATA_DIR: dataDir,
    ABU_ADMIN_SOCKET: socket,
    ABU_PORT: String(PORT),
    ABU_ENV_IMAGE_VERSION: ENV_IMAGE_VERSION,
    ABU_RESOURCE_DIR: REPO_ROOT,
  };
}

/** Runs the `abu` command against the test server and returns what it printed. */
function abu(...args: string[]): string {
  return execFileSync(process.execPath, [SERVER, ...args], {
    cwd: REPO_ROOT,
    env: serverEnv(),
    encoding: 'utf8',
  });
}

function startServer(program = SERVER): void {
  const { dataDir } = serverDir();
  fs.mkdirSync(dataDir, { recursive: true });
  daemon = spawn(process.execPath, [program, 'daemon', '--admin-group', ADMIN_GROUP], {
    cwd: REPO_ROOT,
    env: serverEnv(),
    stdio: 'ignore',
  });
  abu('status', '--wait');
}

function currentCode(): string {
  return CODE_PATTERN.exec(abu('pair', '--print-current'))![0];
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

test.describe.serial('S1 安装服务器并连接', () => {
  test.beforeAll(() => {
    execFileSync(process.execPath, ['scripts/build-server.mjs'], { cwd: REPO_ROOT, stdio: 'ignore' });
    execFileSync(process.execPath, ['scripts/build-server.mjs', '--protocol-version', '2'], { cwd: REPO_ROOT, stdio: 'ignore' });
  });

  test.afterEach(async () => {
    if (app) {
      await closeAbuElectron(app);
      app = undefined;
    }
    if (daemon) {
      const exited = new Promise((resolve) => daemon!.once('exit', resolve));
      daemon.kill('SIGTERM');
      await exited;
      daemon = undefined;
    }
    if (dataRoot) {
      removeElectronDataRoot(dataRoot);
      dataRoot = undefined;
    }
  });

  test('Given a freshly installed server, When the pairing code is entered with its own address, Then this computer is connected and listed, and removing it on the server disconnects it', async () => {
    dataRoot = createElectronDataRoot();
    startServer();
    const code = currentCode();
    const page = await openApp();

    // Given no server is connected, choosing 「云端」 under the composer opens 「连接服务器」.
    const composer = page.getByPlaceholder('想让阿布帮你做点什么？');
    await composer.fill('整理这周的周报');
    await page.getByRole('combobox', { name: '在哪里运行' }).click();
    await page.getByRole('option', { name: '云端' }).click();
    const connectPage = page.getByRole('dialog', { name: '连接服务器' });
    await expect(connectPage).toBeVisible();
    await expect(connectPage.getByText(ROUTE_NOTE)).toBeVisible();
    await expect(connectPage.getByText('Windows 10 和 Windows Server 2022 上的服务器只能通过阿布的线路连接。')).toBeVisible();
    // Closing the page puts the run location back on 「这台电脑」 and keeps what was typed.
    await connectPage.getByRole('button', { name: '关闭' }).click();
    await expect(connectPage).toBeHidden();
    await expect(page.getByRole('combobox', { name: '在哪里运行' })).toHaveText(/这台电脑/);
    await expect(composer).toHaveValue('整理这周的周报');

    // When he opens 「设置 → 云端」, turns on 「使用自己的地址」 and enters the address and the code.
    await openCloudSettings(page);
    await expect(page.getByText('还没有连接服务器')).toBeVisible();
    await page.getByRole('button', { name: '连接服务器' }).click();
    const dialog = page.getByRole('dialog', { name: '连接服务器' });
    await dialog.getByRole('switch', { name: '使用自己的地址' }).click();
    await dialog.getByLabel('地址', { exact: true }).fill(`127.0.0.1:${PORT}`);
    await dialog.getByLabel('配对码', { exact: true }).fill(code.toLowerCase());
    await dialog.getByRole('button', { name: '连接' }).click();

    // Then the computer is connected without a server password.
    await expect(dialog.getByText(/^已连接服务器「.+」$/)).toBeVisible({ timeout: READY_TIMEOUT });
    await dialog.getByRole('button', { name: '完成' }).click();
    await expect(page.getByText('已连接', { exact: true })).toBeVisible();
    const devices = page.getByRole('table', { name: '设备' });
    await expect(devices.getByText('这台电脑')).toBeVisible();
    await expect(devices.getByRole('row')).toHaveCount(2);

    const listed = abu('devices', 'list');
    expect(listed).toMatch(/desktop\s+在线/);

    // When the device is removed on the server, Then this computer disconnects and has to pair again.
    const deviceId = listed.trim().split(/\s+/)[0];
    abu('devices', 'remove', deviceId);
    await expect(page.getByText('还没有连接服务器')).toBeVisible({ timeout: 5_000 });
  });

  test('Given a used pairing code or a stopped server, When the code is entered, Then the page says the code expired or the server is not online', async () => {
    dataRoot = createElectronDataRoot();
    startServer();
    const used = currentCode();
    abu('pair');
    const page = await openApp();
    await openCloudSettings(page);
    await page.getByRole('button', { name: '连接服务器' }).click();
    const dialog = page.getByRole('dialog', { name: '连接服务器' });
    await dialog.getByRole('switch', { name: '使用自己的地址' }).click();
    await dialog.getByLabel('地址', { exact: true }).fill(`127.0.0.1:${PORT}`);

    // `abu pair` replaced the first code.
    await dialog.getByLabel('配对码', { exact: true }).fill(used);
    await dialog.getByRole('button', { name: '连接' }).click();
    await expect(dialog.getByText('配对码已过期')).toBeVisible({ timeout: READY_TIMEOUT });
    await expect(dialog.getByText('abu pair', { exact: true })).toBeVisible();

    const exited = new Promise((resolve) => daemon!.once('exit', resolve));
    daemon!.kill('SIGTERM');
    await exited;
    daemon = undefined;
    await dialog.getByRole('button', { name: '连接' }).click();
    await expect(dialog.getByText('服务器没有在线')).toBeVisible({ timeout: READY_TIMEOUT });
  });

  test('Given the server runs a newer Abu than this computer, When the code is entered, Then the page asks to update the desktop app', async () => {
    dataRoot = createElectronDataRoot();
    startServer(NEWER_SERVER);
    const code = currentCode();
    const page = await openApp();
    await openCloudSettings(page);
    await page.getByRole('button', { name: '连接服务器' }).click();
    const dialog = page.getByRole('dialog', { name: '连接服务器' });
    await dialog.getByRole('switch', { name: '使用自己的地址' }).click();
    await dialog.getByLabel('地址', { exact: true }).fill(`127.0.0.1:${PORT}`);
    await dialog.getByLabel('配对码', { exact: true }).fill(code);
    await dialog.getByRole('button', { name: '连接' }).click();

    await expect(dialog.getByText('服务器上的阿布比这台电脑上的新，请更新电脑应用。')).toBeVisible({ timeout: READY_TIMEOUT });
    await expect(dialog.getByRole('button', { name: '检查更新' })).toBeVisible();
    await expect(dialog.getByText(/^已连接服务器/)).toHaveCount(0);
  });
});
