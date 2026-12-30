/**
 * S16 设备列表和移除设备, in the real Electron shell against a real server
 * (tests/e2e/cloud/cloudHelpers.ts). Two Abu desktops with their own data pair with one server:
 * 「这台电脑」 and another computer. A conversation of a computer that was removed can be taken
 * back to this one.
 */
import { expect, test } from '@playwright/test';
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
  buildCloudServer,
  chooseRunLocation,
  closeSettings,
  CloudServer,
  cloudTaskModel,
  eventually,
  openAbu,
  openCloudSettings,
  pairAndCarry,
  requireDocker,
  saveEvidence,
  sendMessage,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27883;
const READY_TIMEOUT = 45_000;
const SCRIPTS: Record<string, CloudStep[]> = {
  整理采购清单: [{ reply: '采购清单整理好了。' }],
  再加上预算: [{ reply: '预算加好了。' }],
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
  if (mock) await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
  await pairAndCarry(page, server!, server!.newCode());
  return desktop;
}

/** This computer and another one, both paired; 「设置 → 云端」 is open on this computer. */
async function twoComputers(): Promise<{ self: Desktop; other: Desktop; table: Locator }> {
  serverRoot = createElectronDataRoot();
  server = new CloudServer(serverRoot.rootDir, { port: PORT });
  await server.start();
  const self = await pairedDesktop();
  const other = await pairedDesktop();
  expect(serverDevices()).toHaveLength(2);
  await openCloudSettings(self.page);
  const table = self.page.getByTestId('cloud-devices').getByRole('table', { name: '设备' });
  await expect(table.getByRole('row')).toHaveCount(3, { timeout: READY_TIMEOUT });
  return { self, other, table };
}

/** `abu devices list` on the server: one `[deviceId, name, type, presence]` per device. */
function serverDevices(): string[][] {
  return server!.abu('devices', 'list').trim().split('\n').filter(line => !line.startsWith('还没有')).map(line => line.split('  '));
}

function thisComputerRow(table: Locator): Locator {
  return table.getByRole('row').filter({ hasText: '这台电脑' });
}

function otherRow(table: Locator): Locator {
  return table.getByRole('row').filter({ has: table.page().getByRole('button', { name: '移除' }) }).filter({ hasNotText: '这台电脑' });
}

async function expectUnpaired(page: Page): Promise<void> {
  const settings = page.getByTestId('cloud-settings');
  await expect(settings.getByText('还没有连接服务器', { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });
  await expect(settings.getByRole('button', { name: '连接服务器' })).toBeVisible();
}

test.describe('S16 设备列表和移除设备', () => {
  test.beforeAll(() => {
    requireDocker();
    buildCloudServer();
  });

  test.afterEach(async () => {
    for (const desktop of desktops) await closeAbuElectron(desktop.app);
    await server?.stop();
    await mock?.close();
    mock = undefined;
    for (const desktop of desktops) removeElectronDataRoot(desktop.dataRoot);
    if (serverRoot) removeElectronDataRoot(serverRoot);
    desktops = [];
    serverRoot = undefined;
    server = undefined;
  });

  test('S16 Given 设置 → 云端 → 设备, Then it lists the paired computers with name, type, last seen and paired time, marks 这台电脑, and a name can be changed', async () => {
    const { self, table } = await twoComputers();
    for (const column of ['名称', '类型', '最近在线', '配对时间']) {
      await expect(table.getByRole('columnheader', { name: column, exact: true })).toBeVisible();
    }
    await expect(thisComputerRow(table)).toHaveCount(1);
    await expect(otherRow(table)).toHaveCount(1);
    for (const row of [thisComputerRow(table), otherRow(table)]) {
      await expect(row.getByRole('cell').nth(1)).toHaveText('电脑');
    }

    await thisComputerRow(table).getByRole('button', { name: '修改名称' }).click();
    const field = table.getByRole('textbox', { name: '设备名称' });
    await field.fill('老张的笔记本');
    await table.getByRole('button', { name: '保存', exact: true }).click();
    await expect(thisComputerRow(table)).toContainText('老张的笔记本');
    expect(serverDevices().map(([, name]) => name)).toContain('老张的笔记本');
    await saveEvidence(self.page, 's16-devices');
  });

  test('S16 When 移除 is pressed on another device and confirmed, Then it disconnects at once and needs pairing again', async () => {
    const { self, other, table } = await twoComputers();
    await otherRow(table).getByRole('button', { name: '移除' }).click();
    const question = self.page.getByRole('alertdialog', { name: '移除这台设备？' });
    await expect(question).toContainText('会立刻断开，要重新配对才能连接');
    await pressWhenSettled(question.getByRole('button', { name: '移除' }));

    await expect(table.getByRole('row')).toHaveCount(2);
    await expect(otherRow(table)).toHaveCount(0);
    expect(serverDevices()).toHaveLength(1);
    await openCloudSettings(other.page);
    await expectUnpaired(other.page);
    await saveEvidence(other.page, 's16-removed-computer');
  });

  test('S16 Given a conversation of a computer that was removed, When 「取回到这台电脑」 is pressed, Then it goes on here', async () => {
    test.setTimeout(240_000);
    mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
    const { self, other, table } = await twoComputers();
    await chooseRunLocation(other.page, '这台电脑');
    await sendMessage(other.page, '整理采购清单');
    await expect(other.page.getByRole('main').getByText('采购清单整理好了。')).toBeVisible({ timeout: READY_TIMEOUT });
    const held = () => server!.query<{ id: string; title: string; name: string; lines: number }>(`SELECT c.id, c.title, d.name, m.received_lines AS lines
      FROM conversations c JOIN devices d ON d.id = c.device_id JOIN conversation_mirrors m ON m.conversation_id = c.id
      WHERE c.location = 'device' AND c.title LIKE '整理采购清单%'`);
    await eventually(() => held().some(({ lines }) => lines >= 2), 'the conversation of the other computer reaches the server', READY_TIMEOUT);
    const [{ id, title, name }] = held();

    await otherRow(table).getByRole('button', { name: '移除' }).click();
    await pressWhenSettled(self.page.getByRole('alertdialog', { name: '移除这台设备？' }).getByRole('button', { name: '移除' }));
    await expect(table.getByRole('row')).toHaveCount(2);
    await closeSettings(self.page);

    const showSidebar = self.page.getByRole('button', { name: '显示侧栏', exact: true });
    if (await showSidebar.isVisible()) await showSidebar.click();
    await self.page.locator('[data-conversation-row]').filter({ hasText: title }).first().click();
    const main = self.page.getByRole('main');
    await expect(main.getByText('采购清单整理好了。')).toBeVisible({ timeout: READY_TIMEOUT });
    const takeBack = self.page.getByTestId('take-back');
    await expect(takeBack).toContainText(`这个对话原来在「${name}」上，那台电脑已经不能继续它。`, { timeout: READY_TIMEOUT });
    await saveEvidence(self.page, 's16-take-back');
    await takeBack.getByRole('button', { name: '取回到这台电脑' }).click();

    await expect(takeBack).toHaveCount(0, { timeout: READY_TIMEOUT });
    await expect(self.page.getByTestId('conversation-location-badge')).toHaveText('这台电脑', { timeout: READY_TIMEOUT });
    const [{ deviceId }] = server!.query<{ deviceId: string }>('SELECT device_id AS deviceId FROM conversations WHERE id = ?', id);
    expect(serverDevices().map(([device]) => device)).toEqual([deviceId]);
    await sendMessage(self.page, '再加上预算');
    await expect(main.getByText('预算加好了。')).toBeVisible({ timeout: READY_TIMEOUT });
    await expect(main.getByText('采购清单整理好了。')).toHaveCount(1);
    expect(server!.query('SELECT id FROM runs')).toEqual([]);
  });

  test('S16 When 移除其他全部设备 is confirmed, Then only this computer stays', async () => {
    const { self, other, table } = await twoComputers();
    const removeOthers = self.page.getByTestId('cloud-devices').getByRole('button', { name: '移除其他全部设备' });
    await removeOthers.click();
    const question = self.page.getByRole('alertdialog', { name: '移除其他全部设备？' });
    await expect(question).toContainText('只保留这台电脑');
    await pressWhenSettled(question.getByRole('button', { name: '移除其他全部设备' }));

    await expect(table.getByRole('row')).toHaveCount(2);
    await expect(thisComputerRow(table)).toHaveCount(1);
    await expect(removeOthers).toHaveCount(0);
    expect(serverDevices()).toHaveLength(1);
    await openCloudSettings(other.page);
    await expectUnpaired(other.page);
  });

  test('S16 Given no other computer at hand, Then a command on the server lists and removes devices', async () => {
    const { self } = await twoComputers();
    const devices = serverDevices();
    expect(devices).toHaveLength(2);
    for (const [, , type, presence] of devices) {
      expect(type).toBe('desktop');
      expect(presence).toBe('在线');
    }
    // Remove both, as for a lost computer: this computer is one of them.
    for (const [deviceId] of devices) {
      expect(server!.abu('devices', 'remove', deviceId)).toContain('已移除这台设备');
    }
    await eventually(() => serverDevices().length === 0, 'the server keeps no device', READY_TIMEOUT);
    await expectUnpaired(self.page);
  });
});
