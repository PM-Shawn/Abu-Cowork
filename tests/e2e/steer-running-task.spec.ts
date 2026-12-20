/**
 * Real-Electron acceptance for steering a running task: a message the user
 * sends while a task works joins that task at its next step.
 *
 * A loopback model scripts the task: its first step asks for a file read and
 * is held open by the test, so the message is typed while the task is known to
 * be running. The loop runs in the sidecar and the queue lives in the shell,
 * so the take crosses that boundary (`input.takeSteering`).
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
  type MockReplySource,
  type OpenAiMock,
} from './openAiMock';
import { persistedStoreVersion } from './storeVersions';

const PROJECT_NAME = 'E2E 运行中插话';
const FILE_NAME = '销售数据.md';
const FILE_TEXT = '# 销售数据\n华东 120\n华北 80\n';
const PROMPT = '读一下销售数据，做个总结';
const STEER_TEXT = '只要华东区的数据';
const FINAL_TEXT = '好的，只总结了华东区。';
const REPLY_TIMEOUT = 60_000;
/** The composer's placeholder while a task runs (`chat.inputPlaceholderMidTask`). */
const MID_TASK_PLACEHOLDER = /^追加指令/;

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

/** A gate the test opens: the mock answers the step it guards only then. */
function gate(): { open: () => void; opened: Promise<void> } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

/** Launch the app with a project whose folder holds `FILE_NAME`, and a new task open in that project. */
async function launchInProject(plansFor: (filePath: string) => MockReplySource[]): Promise<Page> {
  const root = createElectronDataRoot();
  dataRoot = root;
  const workspace = path.join(root.rootDir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const filePath = path.join(workspace, FILE_NAME);
  fs.writeFileSync(filePath, FILE_TEXT);
  const startedMock = await startOpenAiMock(plansFor(filePath));
  mock = startedMock;

  app = (await launchAbuElectron(root)).app;
  const page = await app.firstWindow({ timeout: READY_TIMEOUT });
  await waitForApp(page);
  await page.evaluate(({ name, workspacePath, version }) => {
    window.localStorage.setItem('abu-projects', JSON.stringify({
      state: {
        projects: {
          'project-steer': {
            id: 'project-steer', name, workspacePath, pinned: false, archived: false,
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
  await expect(page.getByPlaceholder(CHAT_PLACEHOLDER)).toBeVisible();
  return page;
}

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

test('a message sent while a task runs joins that task at its next step', async () => {
  const firstStep = gate();
  const readFile = (filePath: string): MockReplyPlan => ({
    kind: 'tool-call', toolCallId: 'call-steer-read', toolName: 'read_file', arguments: { path: filePath },
  });
  const page = await launchInProject((filePath) => [
    async () => { await firstStep.opened; return readFile(filePath); },
    { kind: 'complete', responseText: FINAL_TEXT },
  ]);

  const composer = page.getByPlaceholder(CHAT_PLACEHOLDER);
  await composer.fill(PROMPT);
  await composer.press('Enter');
  // The task is running: its first model step is out and held open.
  await expect.poll(() => taskRequests(mock!).length, { timeout: READY_TIMEOUT }).toBe(1);

  const midTask = page.getByPlaceholder(MID_TASK_PLACEHOLDER);
  await expect(midTask).toBeVisible({ timeout: READY_TIMEOUT });
  await midTask.fill(STEER_TEXT);
  await midTask.press('Enter');

  // Until the task reads it, the message waits above the composer and is not in the conversation,
  // and it has started no request of its own.
  const cancelQueued = page.getByRole('button', { name: '取消排队', exact: true });
  // A message steered into a run is stored under the id `steer-<queue id>` (userInputQueue.ts).
  const steeredBubble = page.locator('[data-message-id^="steer-"]').filter({ hasText: STEER_TEXT });
  await expect(cancelQueued).toHaveCount(1);
  await expect(steeredBubble).toHaveCount(0);
  expect(taskRequests(mock!)).toHaveLength(1);

  firstStep.open();

  // The file read is the tool step; the next model request of the same task carries the message
  // as a user message after the tool result.
  await expect(page.getByText(FINAL_TEXT)).toBeVisible({ timeout: REPLY_TIMEOUT });
  const requests = taskRequests(mock!);
  expect(requests).toHaveLength(2);
  expect(sentMessages(requests[0]).some((message) => textOf(message).includes(STEER_TEXT))).toBe(false);
  const second = sentMessages(requests[1]);
  const toolResult = second.findIndex((message) => message.role === 'tool');
  const steered = second.findIndex((message) => message.role === 'user' && textOf(message).includes(STEER_TEXT));
  expect(toolResult).toBeGreaterThan(-1);
  expect(steered).toBeGreaterThan(toolResult);

  // It left the queue and is shown once in the conversation, between the request and the answer.
  await expect(cancelQueued).toHaveCount(0);
  await expect(steeredBubble).toHaveCount(1);
  await expect(steeredBubble).toBeVisible();
  // One task, one answer: no second run was started for the message.
  await expect(page.getByRole('button', { name: /^用时/ })).toHaveCount(1, { timeout: REPLY_TIMEOUT });
  expect(taskRequests(mock!)).toHaveLength(2);
});
