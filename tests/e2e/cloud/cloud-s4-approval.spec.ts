import { expect, test } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import {
  closeAbuElectron, configureLocalMockProvider, createElectronDataRoot, pressWhenSettled,
  removeElectronDataRoot, type ElectronDataRoot,
} from '../electronHelpers';
import { startOpenAiMock, type OpenAiMock } from '../openAiMock';
import {
  buildCloudServer, buildTaskImage, chooseRunLocation, CloudServer, cloudTaskFinished,
  cloudTaskModel, cloudTaskStatus, openAbu, pairAndCarry, requireDocker, sendMessage, withWaitStore,
} from './cloudHelpers';

const title = '清理旧草稿';
const command = 'rm -f draft.txt';
const roots: ElectronDataRoot[] = [];
const apps: ElectronApplication[] = [];
let server: CloudServer;
let mock: OpenAiMock;

async function pairDesktop() {
  const root = createElectronDataRoot();
  roots.push(root);
  const { app, page } = await openAbu(root);
  apps.push(app);
  await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'standard' });
  await pairAndCarry(page, server, server.newCode());
  return { page, root };
}

async function requestApproval() {
  const { page, root } = await pairDesktop();
  await chooseRunLocation(page, '云端');
  await sendMessage(page, title);
  const dialog = page.getByRole('group', { name: '等你确认' });
  await expect(dialog).toContainText(command, { timeout: 90_000 });
  // The card arrives before the server's list has named its task, with its buttons disabled.
  await expect(dialog.getByRole('button', { name: '拒绝' })).toBeFocused();
  return { page, dialog, root };
}

test.describe('S4 云端任务确认', () => {
  test.describe.configure({ timeout: 240_000 });
  test.beforeAll(() => {
    requireDocker();
    buildCloudServer();
    buildTaskImage();
  });
  test.beforeEach(async () => {
    const root = createElectronDataRoot();
    roots.push(root);
    mock = await startOpenAiMock(cloudTaskModel({
      [title]: [
        { tool: 'write_file', input: { path: 'draft.txt', content: 'draft' } },
        { tool: 'run_command', input: { command } },
        { reply: '清理完成。' },
      ],
    }));
    server = new CloudServer(root.rootDir, { port: 27886 });
    await server.start();
  });
  test.afterEach(async () => {
    for (const app of apps.splice(0)) await closeAbuElectron(app);
    await server?.stop();
    await mock?.close();
    for (const root of roots.splice(0)) removeElectronDataRoot(root);
  });

  test('S4 批准后云端任务继续执行并完成', async () => {
    const { dialog } = await requestApproval();
    await pressWhenSettled(dialog.getByRole('button', { name: '允许这一次' }));
    await expect(dialog).toBeHidden();
    await cloudTaskFinished(server, title);
    expect(server.query('SELECT state FROM approvals')).toEqual([{ state: 'allowed' }]);
  });

  test('S4 等待批准时重新打开电脑应用，批准后云端任务继续执行并完成', async () => {
    const { page, root } = await requestApproval();
    const [event] = server.query<{ seq: number }>("SELECT seq FROM events WHERE type = 'run.state' ORDER BY seq DESC LIMIT 1");
    const since = await page.evaluate(() => {
      const key = Object.keys(localStorage).find(name => name.startsWith('abu-cloud-event-cursor:'))!;
      return JSON.parse(localStorage.getItem(key)!).since as number;
    });
    expect(since).toBeGreaterThanOrEqual(event.seq);
    await closeAbuElectron(apps.pop()!);

    const reopened = await openAbu(root);
    apps.push(reopened.app);
    // Sending the task collapsed the sidebar and persisted sidebarCollapsed across restart.
    await reopened.page.getByRole('button', { name: '显示侧栏', exact: true }).click();
    const waiting = reopened.page.getByRole('region', { name: '等你处理' });
    await waiting.getByRole('button', { name: /等你确认/ }).click({ timeout: 90_000 });
    const dialog = reopened.page.getByRole('group', { name: '等你确认' });
    await expect(dialog).toContainText(command);
    await pressWhenSettled(dialog.getByRole('button', { name: '允许这一次' }));
    await expect(dialog).toBeHidden();
    await cloudTaskFinished(server, title);
    expect(server.query('SELECT state FROM approvals')).toEqual([{ state: 'allowed' }]);
  });

  test('S4 另一台设备已经批准时，电脑上的确认卡片显示已处理', async () => {
    await pairDesktop();
    const [other] = server.query<{ id: string }>('SELECT id FROM devices');
    const { page, dialog } = await requestApproval();
    const [item] = server.query<{ id: string; revision: number }>("SELECT id, revision FROM approvals WHERE state = 'pending'");
    // Commit the other device's decision before the desktop receives the next run.state.
    await withWaitStore(server, (store, waits) => waits.decideApproval(store, {
      approvalId: item.id, revision: item.revision, allow: true, deviceId: other.id,
    }));
    await pressWhenSettled(dialog.getByRole('button', { name: '拒绝' }));
    await expect(cloudTaskStatus(page).getByText('已处理')).toBeVisible();
    await expect(dialog).toBeHidden();
    expect(server.query('SELECT state, decided_by FROM approvals')).toEqual([{ state: 'allowed', decided_by: other.id }]);
  });
});
