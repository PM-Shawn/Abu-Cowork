/**
 * 新对话先用第一句话的开头命名；第一轮回答结束后，由对话自己的模型写一个短标题换上
 * （src/core/session/titleGen.ts）。这里在真实的 Electron 外壳里看侧栏实际显示的名字。
 * 模型服务只有 ./openAiMock 的本机模拟，不接收真实凭据或用户内容。
 */
import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import type { ElectronApplication } from 'playwright';
import {
  closeAbuElectron,
  configureLocalMockProvider,
  createElectronDataRoot,
  launchAbuElectron,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from './electronHelpers';
import {
  CHAT_PLACEHOLDER,
  READY_TIMEOUT,
  startOpenAiMock,
  titleRequests,
  waitForApp,
  type OpenAiMock,
} from './openAiMock';

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let mock: OpenAiMock | undefined;

test.afterEach(async () => {
  if (app) await closeAbuElectron(app);
  app = undefined;
  if (dataRoot) removeElectronDataRoot(dataRoot);
  dataRoot = undefined;
  await mock?.close();
  mock = undefined;
});

test('after the first reply the sidebar shows the title the model wrote', async () => {
  const runId = randomUUID();
  // The first 30 characters name the conversation until the model's title arrives.
  const sliceStart = 'abu-e2e-first-message-';
  const prompt = `${sliceStart}${runId} 帮我把上周的客户报价按金额从高到低排一下`;
  const reply = `abu-e2e-title-reply-${runId}`;
  const title = '客户报价排序';
  mock = await startOpenAiMock([{ kind: 'complete', responseText: reply }], { titleResponseText: title });
  dataRoot = createElectronDataRoot();
  ({ app } = await launchAbuElectron(dataRoot));
  const page = await app.firstWindow({ timeout: READY_TIMEOUT });
  await waitForApp(page);
  await configureLocalMockProvider(page, mock.baseUrl);

  const input = page.getByPlaceholder(CHAT_PLACEHOLDER);
  await input.fill(prompt);
  await input.press('Enter');
  await expect(page.getByText(reply, { exact: true })).toBeVisible({ timeout: READY_TIMEOUT });

  const row = page.locator('[data-conversation-row][aria-current="true"]');
  await expect(row).toContainText(title, { timeout: READY_TIMEOUT });
  await expect(row).not.toContainText(sliceStart);

  // One task request and one title request, the latter about the first message.
  const purposes = mock.requests.map((request) => request.purpose).filter((purpose) => purpose !== 'memory');
  expect(purposes).toEqual(['task', 'title']);
  expect(JSON.stringify(titleRequests(mock)[0].body)).toContain(runId);
});
