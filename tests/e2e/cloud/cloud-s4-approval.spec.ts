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
    // Its name ends with the count once the waiting task is known.
    await reopened.page.getByRole('button', { name: /^显示侧栏/ }).click();
    const waiting = reopened.page.getByRole('region', { name: '等你处理' });
    await waiting.getByRole('button', { name: /等你确认/ }).click({ timeout: 90_000 });
    const dialog = reopened.page.getByRole('group', { name: '等你确认' });
    await expect(dialog).toContainText(command);
    await pressWhenSettled(dialog.getByRole('button', { name: '允许这一次' }));
    await expect(dialog).toBeHidden();
    await cloudTaskFinished(server, title);
    expect(server.query('SELECT state FROM approvals')).toEqual([{ state: 'allowed' }]);
  });

  test('S4 keeps the conversation, approval actions and composer visible with ten long paths at 700px', async () => {
    const { root } = await requestApproval();
    await closeAbuElectron(apps.pop()!);
    // Exercise the layout with a stored upload request, without sending files to a website.
    const toolName = 'abu-browser__upload_file';
    const files = Array.from({ length: 10 }, (_, i) => '/reports/' + 'weekly-reports/'.repeat(12) + i + '.pdf');
    await withWaitStore(server, store => {
      const detail = JSON.stringify({ kind: 'approval', toolName, site: 'https://example.org', files });
      expect(store.db.prepare("UPDATE approvals SET detail = ?, summary = ?, revision = revision + 1 WHERE state = 'pending'")
        .run(detail, toolName).changes).toBe(1);
    });
    const { app, page } = await openAbu(root);
    apps.push(app);
    const win = await app.browserWindow(page);
    await win.evaluate(window => window.setContentSize(900, 700));
    await expect.poll(() => page.evaluate(() => window.innerHeight)).toBe(700);
    await page.getByRole('button', { name: /^显示侧栏/ }).click();
    await page.getByRole('region', { name: '等你处理' }).getByRole('button', { name: /等你确认/ }).click({ timeout: 90_000 });
    const card = page.getByRole('group', { name: '等你确认' }).filter({ has: page.getByRole('button', { name: '拒绝' }) });
    const details = card.getByRole('group', { name: '等你确认' });
    await expect(details).toContainText(files[9]);
    const deny = card.getByRole('button', { name: '拒绝' });
    await expect(deny).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(details).toBeFocused();
    await page.keyboard.press('End');
    await expect(details.getByText(files[9], { exact: true })).toBeInViewport();
    await expect(deny).toBeInViewport({ ratio: 1 });
    await expect(card.getByRole('button', { name: '允许这一次' })).toBeInViewport({ ratio: 1 });
    await expect(page.locator('[data-chat-composer]')).toBeInViewport({ ratio: 1 });
    const messages = page.locator('[data-chat-scroll-content]');
    await expect(messages).toBeInViewport();
    await expect.poll(() => messages.evaluate(node => node.parentElement!.clientHeight)).toBeGreaterThan(0);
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
