/**
 * Real-Electron acceptance for what the user sees of a message sent while a
 * task runs:
 *   - the queue strip above the composer says where each waiting message goes
 *     (「下一步加入」 into the running task, 「结束后发送」 as its own turn), and
 *     its clock button moves a message from the first to the second;
 *   - a message typed while the task waits on a question card answers that
 *     card once, as a reply written in the chat.
 *
 * A loopback model scripts each task. In the strip journey its first step (a
 * file read) is held open by the test, so the messages are typed while the
 * task is known to be running.
 */
import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import type { ElectronApplication, Page } from 'playwright';
import {
  closeAbuElectron,
  configureLocalMockProvider,
  createElectronDataRoot,
  dismissFirstRunOverlays,
  launchAbuElectron,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from './electronHelpers';
import {
  CHAT_PLACEHOLDER,
  READY_TIMEOUT,
  startOpenAiMock,
  taskRequests,
  waitForApp,
  type MockReplyPlan,
  type OpenAiMock,
} from './openAiMock';
import { persistedStoreVersion } from './storeVersions';

const REPLY_TIMEOUT = 60_000;
/** `chat.inputPlaceholderMidTask`: the composer while a task runs. */
const MID_TASK_PLACEHOLDER = '追加指令（阿布会在下一步读取）...';

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let mock: OpenAiMock | undefined;

test.afterEach(async () => {
  if (app) await closeAbuElectron(app);
  app = undefined;
  if (mock) await mock.close();
  mock = undefined;
  if (dataRoot) removeElectronDataRoot(dataRoot);
  dataRoot = undefined;
});

interface SentMessage {
  role?: string;
  content?: unknown;
}

function sentMessages(request: { body: unknown }): SentMessage[] {
  return (request.body as { messages?: SentMessage[] }).messages ?? [];
}

function textOf(message: SentMessage): string {
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : ''))
    .join('');
}

function userTexts(request: { body: unknown }): string {
  return sentMessages(request).filter((message) => message.role === 'user').map(textOf).join('\n');
}

test('the queue strip says where each message goes, and its clock button sends one after the task instead', async () => {
  const PROJECT_NAME = 'E2E 排队小条';
  const PROMPT = '读一下销售数据，做个总结';
  const STEER_TEXT = '只要华东区的数据';
  const LATER_TEXT = '再把总结翻译成英文';
  const FIRST_ANSWER = '好的，只总结了华东区。';
  const SECOND_ANSWER = 'Here is the summary in English.';

  const root = createElectronDataRoot();
  dataRoot = root;
  const workspace = path.join(root.rootDir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const filePath = path.join(workspace, '销售数据.md');
  fs.writeFileSync(filePath, '# 销售数据\n华东 120\n华北 80\n');

  let openFirstStep!: () => void;
  const firstStepOpened = new Promise<void>((resolve) => { openFirstStep = resolve; });
  const readFile: MockReplyPlan = {
    kind: 'tool-call', toolCallId: 'call-strip-read', toolName: 'read_file', arguments: { path: filePath },
  };
  const startedMock = await startOpenAiMock([
    async () => { await firstStepOpened; return readFile; },
    { kind: 'complete', responseText: FIRST_ANSWER },
    { kind: 'complete', responseText: SECOND_ANSWER },
  ]);
  mock = startedMock;

  app = (await launchAbuElectron(root)).app;
  const page: Page = await app.firstWindow({ timeout: READY_TIMEOUT });
  await waitForApp(page);
  await page.evaluate(({ name, workspacePath, version }) => {
    window.localStorage.setItem('abu-projects', JSON.stringify({
      state: {
        projects: {
          'project-queue-strip': {
            id: 'project-queue-strip', name, workspacePath, pinned: false, archived: false,
            createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000, lastActiveAt: 1_800_000_000_000,
          },
        },
      },
      version,
    }));
  }, { name: PROJECT_NAME, workspacePath: workspace, version: persistedStoreVersion('abu-projects') });
  await dismissFirstRunOverlays(page);
  await configureLocalMockProvider(page, startedMock.baseUrl, { supportsTools: true, permissionMode: 'standard' });
  await page.getByRole('button', { name: PROJECT_NAME, exact: true })
    .locator('xpath=..')
    .getByRole('button', { name: '新任务', exact: true })
    .click();

  const composer = page.getByPlaceholder(CHAT_PLACEHOLDER);
  await expect(composer).toBeVisible();
  await composer.fill(PROMPT);
  await composer.press('Enter');
  // The task is running: its first model step is out and held open.
  await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(1);

  const midTask = page.getByPlaceholder(MID_TASK_PLACEHOLDER, { exact: true });
  await expect(midTask).toBeVisible({ timeout: READY_TIMEOUT });
  await midTask.fill(STEER_TEXT);
  await midTask.press('Enter');
  await midTask.fill(LATER_TEXT);
  await midTask.press('Enter');

  // Both wait in the strip, each saying it joins the task at its next step.
  const pills = page.locator('[data-delivery]');
  const steerPill = pills.filter({ hasText: STEER_TEXT });
  const laterPill = pills.filter({ hasText: LATER_TEXT });
  await expect(pills).toHaveCount(2);
  for (const pill of [steerPill, laterPill]) {
    await expect(pill).toHaveAttribute('data-delivery', 'steer');
    await expect(pill).toContainText('下一步加入');
    await expect(pill).toHaveAttribute('title', '任务做完当前这一步后会读到这条消息');
    await expect(pill.getByRole('button', { name: '任务结束后再发', exact: true })).toBeVisible();
  }

  // The clock button of the second: it now waits for the end of the task and says so.
  await laterPill.getByRole('button', { name: '任务结束后再发', exact: true }).click();
  await expect(laterPill).toHaveAttribute('data-delivery', 'after-run');
  await expect(laterPill).toContainText('结束后发送');
  await expect(laterPill).toHaveAttribute('title', '任务结束后作为新的一轮发送');
  await expect(laterPill).not.toContainText('下一步加入');
  await expect(laterPill.getByRole('button', { name: '任务结束后再发', exact: true })).toHaveCount(0);
  await expect(laterPill.getByRole('button', { name: '取消排队', exact: true })).toBeVisible();
  await expect(steerPill).toHaveAttribute('data-delivery', 'steer');
  // Nothing has been sent for either message yet.
  expect(taskRequests(mock!)).toHaveLength(1);

  openFirstStep();

  // The running task reads the first message at its next step and not the second.
  await expect(page.getByText(FIRST_ANSWER)).toBeVisible({ timeout: REPLY_TIMEOUT });
  const joined = userTexts(taskRequests(mock!)[1]);
  expect(joined).toContain(STEER_TEXT);
  expect(joined).not.toContain(LATER_TEXT);

  // The second starts its own turn once the task has ended.
  await expect(page.getByText(SECOND_ANSWER)).toBeVisible({ timeout: REPLY_TIMEOUT });
  const requests = taskRequests(mock!);
  expect(requests).toHaveLength(3);
  const lastUser = sentMessages(requests[2]).filter((message) => message.role === 'user').at(-1);
  expect(textOf(lastUser ?? {})).toContain(LATER_TEXT);
  await expect(pills).toHaveCount(0);
  // Only the first was steered into a task; the second is the ordinary request of its own turn.
  await expect(page.locator('[data-message-id^="steer-"]')).toHaveCount(1);
  await expect(page.locator('[data-message-id^="steer-"]')).toContainText(STEER_TEXT);
  await expect(page.locator('[data-message-id]:not([data-message-id^="steer-"])').filter({ hasText: LATER_TEXT })).toHaveCount(1);
});

test('text typed while a question card is open answers the card once, as a reply written in the chat', async () => {
  const PROMPT = '帮我写一份周报';
  const QUESTION = '输出什么格式？';
  const REPLY_TEXT = '不用选了，按上周的格式写';
  const CLOSING = '好的，按上周的格式写好了。';

  const startedMock = await startOpenAiMock([
    {
      kind: 'tool-call',
      toolCallId: 'call-chat-reply-question',
      toolName: 'ask_user_question',
      arguments: {
        questions: [
          { header: '格式', question: QUESTION, multiSelect: false, options: [{ label: '详细版' }, { label: '简洁版' }] },
        ],
      },
    },
    { kind: 'complete', responseText: CLOSING },
  ]);
  mock = startedMock;
  dataRoot = createElectronDataRoot();
  app = (await launchAbuElectron(dataRoot)).app;
  const page: Page = await app.firstWindow({ timeout: READY_TIMEOUT });
  await waitForApp(page);
  await dismissFirstRunOverlays(page);
  await configureLocalMockProvider(page, startedMock.baseUrl, { supportsTools: true });
  await waitForApp(page);

  const composer = page.getByPlaceholder(CHAT_PLACEHOLDER);
  await composer.fill(PROMPT);
  await composer.press('Enter');

  // The task waits on the card: the dock shows the question and nothing further is requested.
  const dock = page.getByRole('group', { name: QUESTION });
  await expect(dock).toBeVisible({ timeout: READY_TIMEOUT });
  await expect(dock.getByRole('button', { name: /详细版/ })).toBeVisible();
  expect(taskRequests(mock!)).toHaveLength(1);

  const midTask = page.getByPlaceholder(MID_TASK_PLACEHOLDER, { exact: true });
  await midTask.fill(REPLY_TEXT);
  await midTask.press('Enter');

  // The card is answered with the text: the dock leaves, and the same task goes on.
  await expect(page.getByText(CLOSING)).toBeVisible({ timeout: REPLY_TIMEOUT });
  await expect(dock).toHaveCount(0);
  const requests = taskRequests(mock!);
  expect(requests).toHaveLength(2);
  const toolResult = sentMessages(requests[1]).find((message) => message.role === 'tool');
  expect(toolResult).toBeDefined();
  const result = textOf(toolResult!);
  expect(result).toContain('用户没有在卡片上选择，而是在对话里回复了');
  expect(result).toContain(REPLY_TEXT);
  // Not an option of the card, and not sent a second time as a message of its own.
  expect(result).not.toContain('用户已作答');
  expect(userTexts(requests[1])).not.toContain(REPLY_TEXT);

  // The settled card shows the reply under 「你在对话里回复了」; nothing was queued or steered.
  const card = page.getByText('你在对话里回复了', { exact: true }).locator('xpath=../..');
  await expect(card).toBeVisible();
  await expect(card).toContainText(REPLY_TEXT);
  await expect(page.locator('[data-delivery]')).toHaveCount(0);
  await expect(page.locator('[data-message-id^="steer-"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^用时/ })).toHaveCount(1, { timeout: REPLY_TIMEOUT });
});
