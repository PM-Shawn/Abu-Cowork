import { expect, test } from '@playwright/test';
import path from 'node:path';
import type { ElectronApplication, Page } from 'playwright';
import {
  closeAbuElectron, configureLocalMockProvider, createElectronDataRoot, pressWhenSettled,
  removeElectronDataRoot, type ElectronDataRoot,
} from '../electronHelpers';
import { startOpenAiMock, type MockReplyPlan, type MockRequest, type OpenAiMock } from '../openAiMock';
import {
  buildCloudServer, buildTaskImage, chooseRunLocation, closeSettings, CloudServer, cloudTaskModel,
  cloudTaskStatus, makeFolder, openAbu, openCloudSettings, pairAndCarry, requireDocker, sendMessage, withWaitStore,
} from './cloudHelpers';

const fileTask = '读取电脑上的周报';
const reason = '需要读取任务文件夹以外的周报文件';
const report = '本周交付了七份样稿';
const answer = `周报内容是“${report}”。`;
const browserTask = '打开报销网站';
const site = 'example.com';
const taskTimeout = 90_000;

let root: ElectronDataRoot;
let app: ElectronApplication;
let page: Page;
let server: CloudServer;
let mock: OpenAiMock;

interface ModelMessage {
  role: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
  content?: string;
}

// The desktop reassigns tool ids when serializing history. Follow the call in the
// transferred conversation and only quote the report once read_file returns it.
function taskModel(file: string) {
  const plans = cloudTaskModel({
    [fileTask]: [{ tool: 'read_device_file', input: { path: file, reason } }],
    [browserTask]: [{ tool: 'ask_user_question', input: { questions: [{
      header: '报销', question: '打开哪个页面？', multiSelect: false,
      options: [{ label: '报销单' }, { label: '发票' }],
    }] } }],
  });
  return plans.map(plan => (request: MockRequest): MockReplyPlan => {
    const { messages = [], tools } = request.body as { messages?: ModelMessage[]; tools?: unknown[] };
    const calls = messages.flatMap(message => message.tool_calls ?? []);
    const pending = calls.find(call => call.function.name === 'read_device_file');
    if (!tools?.length || !pending) return plan(request);
    const read = calls.find(call => call.function.name === 'read_file');
    if (!read) {
      const input = JSON.parse(pending.function.arguments) as { path: string };
      return { kind: 'tool-call', toolCallId: 'read-report', toolName: 'read_file', arguments: { path: input.path } };
    }
    const result = messages.find(message => message.role === 'tool' && message.tool_call_id === read.id);
    expect(result?.content).toContain(report);
    return { kind: 'complete', responseText: answer };
  });
}

function waitingRun() {
  const runs = server.query<{ id: string; conversation_id: string }>(
    "SELECT id, conversation_id FROM runs WHERE state = 'waiting'",
  );
  expect(runs).toHaveLength(1);
  return runs[0];
}

async function requestLocalFile() {
  await sendMessage(page, fileTask);
  await expect(cloudTaskStatus(page).getByText('下一步需要这台电脑')).toBeVisible({ timeout: taskTimeout });
  const run = waitingRun();
  expect(server.query(`SELECT json_extract(detail, '$.kind') AS kind, json_extract(detail, '$.reason') AS reason
    FROM approvals WHERE run_id = ? AND state = 'pending'`, run.id)).toEqual([{ kind: 'localStep', reason }]);
  return run;
}

async function showSidebar() {
  const show = page.getByRole('button', { name: '显示侧栏', exact: true });
  if (await show.isVisible()) await show.click();
}

async function expectReminder(runId: string, title: string, label: string, summary: string) {
  await showSidebar();
  const row = page.getByRole('region', { name: '等你处理' }).getByRole('button').filter({ hasText: title });
  await expect(row.getByText(label)).toBeVisible();

  // Match this wait's notice, then check that the desktop has consumed its event.
  const notice = () => server.query<{ seq: number }>(`SELECT seq FROM events WHERE type = 'notification'
    AND json_extract(payload, '$.kind') = 'action' AND json_extract(payload, '$.runId') = ?
    AND instr(json_extract(payload, '$.text'), ?) > 0 ORDER BY seq DESC LIMIT 1`, runId, summary)[0];
  await expect.poll(notice, { timeout: taskTimeout }).toBeDefined();
  const { seq } = notice();
  await expect.poll(() => page.evaluate(() => {
    const key = Object.keys(localStorage).find(name => name.startsWith('abu-cloud-event-cursor:'))!;
    return JSON.parse(localStorage.getItem(key)!).since as number;
  }), { timeout: taskTimeout }).toBeGreaterThanOrEqual(seq);
}

test.describe('S8 需要这台电脑的一步', () => {
  test.describe.configure({ timeout: 240_000 });
  test.beforeAll(() => {
    requireDocker();
    buildCloudServer();
    buildTaskImage();
  });
  test.beforeEach(async () => {
    root = createElectronDataRoot();
    // This folder stays on the computer and is never attached to the cloud task.
    const folder = makeFolder(root.rootDir, '资料', { '周报.txt': report });
    mock = await startOpenAiMock(taskModel(path.join(folder, '周报.txt')));
    server = new CloudServer(root.rootDir, { port: 27892 });
    await server.start();
    const opened = await openAbu(root);
    app = opened.app;
    page = opened.page;
    await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
    await pairAndCarry(page, server);
    await chooseRunLocation(page, '云端');
  });
  test.afterEach(async () => {
    if (app) await closeAbuElectron(app);
    await server?.stop();
    await mock?.close();
    if (root) removeElectronDataRoot(root);
  });

  test('S8 读取任务文件夹以外的文件时暂停，显示「下一步需要这台电脑」和原因，电脑收到提醒', async () => {
    const run = await requestLocalFile();
    await expectReminder(run.id, fileTask, '下一步需要这台电脑', reason);
    await expect(cloudTaskStatus(page).getByText(reason)).toBeVisible();
  });

  for (const [kind, label] of [
    ['login', `需要登录 ${site}`],
    ['verification', `需要你完成验证 ${site}`],
    ['payment', '需要你完成支付'],
  ] as const) {
    test(`S8 云端浏览器暂停并显示「${label}」，电脑收到提醒并提供接管按钮`, async () => {
      await sendMessage(page, browserTask);
      const status = cloudTaskStatus(page);
      const question = status.getByRole('group', { name: '打开哪个页面？' });
      await expect(question).toBeVisible({ timeout: taskTimeout });
      const run = waitingRun();
      // The E2E task image has no Chromium. The Vitest chromium project and real-server
      // acceptance cover page navigation and detection. Seed the same pending browser
      // step while the worker is suspended, then let the daemon publish it on answer.
      await withWaitStore(server, (store, waits) => {
        waits.enterWait(store, {
          runId: run.id, conversationId: run.conversation_id, toolUseId: `call-${browserTask}-1`,
          kind, detail: { site, origin: `https://${site}`, targetId: 'frame-1' },
        });
        // enterWait preserves the first wait. Match the kind suspend records for a browser step.
        store.db.prepare('UPDATE runs SET waiting_for = ? WHERE id = ?').run(kind, run.id);
      });
      await pressWhenSettled(question.getByRole('button', { name: /报销单/ }));
      await pressWhenSettled(question.getByRole('button', { name: '提交', exact: true }));
      await expect(status.getByText(label, { exact: true })).toBeVisible();
      const takeover = status.getByRole('button', { name: '在云端浏览器里接管', exact: true });
      await expect(takeover).toBeVisible();
      await expect(takeover).toBeEnabled();
      expect(waitingRun()).toEqual(run);

      // The injected wait bypasses RunService.suspend. A preferences sync makes the
      // daemon announce outstanding waits through its normal desktop notification route.
      await showSidebar();
      await openCloudSettings(page);
      await page.getByRole('navigation', { name: '设置' }).getByRole('button', { name: '安全', exact: true }).click();
      await page.getByRole('combobox', { name: '默认权限模式' }).click();
      await page.getByRole('option', { name: '请求批准', exact: true }).click();
      await closeSettings(page);
      await expectReminder(run.id, browserTask, label, site);
    });
  }

  test('S8 移回这台电脑后从暂停的读取步骤继续，显示周报内容', async () => {
    const run = await requestLocalFile();
    await page.getByRole('button', { name: '云端', exact: true }).click();
    await page.getByRole('menuitem', { name: '移回这台电脑' }).click();
    await expect(page.getByTestId('conversation-location-badge')).toHaveText('这台电脑', { timeout: taskTimeout });
    await expect(cloudTaskStatus(page)).toHaveCount(0);
    await expect(page.getByRole('main').getByText(answer, { exact: true })).toBeVisible({ timeout: taskTimeout });
    expect(server.query('SELECT location FROM conversations WHERE id = ?', run.conversation_id)).toEqual([{ location: 'device' }]);
  });
});
