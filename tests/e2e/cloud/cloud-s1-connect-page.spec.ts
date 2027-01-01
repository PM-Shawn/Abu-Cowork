/**
 * S1 安装服务器并连接: the 「连接服务器」 page in the real Electron shell, opened from the
 * composer and from 「设置 → 云端」, and pairing with a real server through its address
 * (tests/e2e/cloud/cloudHelpers.ts). Expired codes, an offline server and a newer server are in
 * cloud-connect.spec.ts.
 */
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Locator, Page } from 'playwright';
import {
  closeAbuElectron,
  createElectronDataRoot,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from '../electronHelpers';
import { expectInstallCommands, serveInstallRelease } from '../installRelease';
import {
  buildCloudServer,
  closeSettings,
  CloudServer,
  openAbu,
  openCloudSettings,
  pairWithOwnAddress,
  requireDocker,
  saveEvidence,
} from './cloudHelpers';

const PORT = 27885;
const READY_TIMEOUT = 45_000;
const CHAT_PLACEHOLDER = '想让阿布帮你做点什么？';
const REQUIREMENTS = '服务器要求： Linux、macOS 13.5 以上或 Windows 最低 2 核 4 GB，同时运行一个任务 推荐 4 核 8 GB，同时运行两个任务 磁盘 40 GB 以上 Windows 需要处理器开启虚拟化（云上的 Windows 服务器需要支持嵌套虚拟化），安装时重启一次';
const ROUTE_NOTE = '服务器装好后会通过阿布的线路和你的电脑连接，不需要设置网络。对话和文件经过加密，阿布看不到。想让这台电脑只通过自己的线路连接服务器，打开「使用自己的地址」。';

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;

async function open(): Promise<Page> {
  dataRoot = createElectronDataRoot();
  const opened = await openAbu(dataRoot);
  app = opened.app;
  await serveInstallRelease(opened.page);
  return opened.page;
}

function composerLocation(page: Page): Locator {
  return page.getByRole('combobox', { name: '在哪里运行' });
}

async function expectConnectPage(page: Page): Promise<Locator> {
  const dialog = page.getByTestId('cloud-connect-page');
  await expect(dialog.getByRole('heading', { name: '连接服务器' })).toBeVisible();
  await expect(dialog.getByRole('heading', { name: '1. 在服务器上运行安装命令' })).toBeVisible();
  await expectInstallCommands(dialog);
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await dialog.getByRole('button', { name: '查看服务器配置要求' }).hover();
  await expect(page.getByRole('tooltip')).toHaveText(REQUIREMENTS);
  // Radix judges a leaving pointer by its next move, so one jump is not enough.
  const heading = (await dialog.getByRole('heading', { name: '连接服务器' }).boundingBox())!;
  await page.mouse.move(heading.x + 10, heading.y + 5, { steps: 10 });
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await expect(dialog.getByText(ROUTE_NOTE, { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('switch')).toHaveCount(0);
  await expect(dialog.getByLabel('地址', { exact: true })).toBeEditable();
  await expect(dialog.getByRole('heading', { name: '2. 填入服务器上显示的配对码' })).toBeVisible();
  await expect(dialog.getByLabel('配对码', { exact: true })).toBeEditable();
  await expect(dialog.getByRole('button', { name: '连接', exact: true })).toBeVisible();
  return dialog;
}

test.describe('S1 安装服务器并连接', () => {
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

  test('S1 Given no server is connected, When 云端 is chosen under the message field, Then 「连接服务器」 offers requirements, an address and a pairing code field', async () => {
    const page = await open();
    await expect(composerLocation(page)).toHaveText('这台电脑');
    await composerLocation(page).click();
    await page.getByRole('option', { name: '云端' }).click();
    await expectConnectPage(page);
    await saveEvidence(page, 's1-connect-page');
  });

  test('S1 Given no server is connected, When 「连接服务器」 is pressed in 设置 → 云端, Then the same page opens', async () => {
    const page = await open();
    await openCloudSettings(page);
    await expect(page.getByTestId('cloud-settings').getByText('还没有连接服务器', { exact: true })).toBeVisible();
    await page.getByTestId('cloud-settings').getByRole('button', { name: '连接服务器' }).click();
    await expectConnectPage(page);
  });

  test('S1 Given a server with an address, When the address and code are entered, Then this computer connects through it, and the address field shows the Windows note', async () => {
    const page = await open();
    server = new CloudServer(dataRoot!.rootDir, { port: PORT });
    await server.start();
    await openCloudSettings(page);
    await page.getByTestId('cloud-settings').getByRole('button', { name: '连接服务器' }).click();
    const dialog = await expectConnectPage(page);
    await expect(dialog.getByText('Windows 10 和 Windows Server 2022 上的服务器只能通过阿布的线路连接。', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await closeSettings(page);

    // The page asks nothing but the address and the code: no server password.
    await pairWithOwnAddress(page, server);
    await expect(dialog.getByRole('heading', { name: '要带到云端的东西' })).toBeVisible({ timeout: READY_TIMEOUT });
    // 「连接」 has left with its step: the focus stays in this window, not in the settings window behind it.
    await expect(dialog).toBeFocused();
    await expect(dialog.getByRole('textbox')).toHaveCount(0);
    const devices = server.abu('devices', 'list').trim().split('\n');
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatch(/ {2}desktop {2}在线$/);
    await saveEvidence(page, 's1-own-address-connected');
  });

  test('S1 Given the page was opened from the message field, When it is closed, Then the run location is 这台电脑 again and the typed message stays', async () => {
    const page = await open();
    const draft = '帮我整理这周的周报';
    await page.getByPlaceholder(CHAT_PLACEHOLDER).fill(draft);
    await composerLocation(page).click();
    await page.getByRole('option', { name: '云端' }).click();
    const dialog = await expectConnectPage(page);
    await dialog.getByRole('button', { name: '关闭' }).click();
    await expect(dialog).toBeHidden();
    await expect(composerLocation(page)).toHaveText('这台电脑');
    await expect(page.getByPlaceholder(CHAT_PLACEHOLDER)).toHaveValue(draft);
  });
});
