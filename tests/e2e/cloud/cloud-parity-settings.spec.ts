import { expect, test } from '@playwright/test';
import type { Page } from 'playwright';
import { closeAbuElectron, configureLocalMockProvider, createElectronDataRoot, pressWhenSettled, removeElectronDataRoot } from '../electronHelpers';
import { compressionRequests, startOpenAiMock, type MockRequest } from '../openAiMock';
import {
  buildCloudServer, buildTaskImage, chooseRunLocation, CloudServer, eventually, openAbu, pairAndCarry, patchPersistedStores, requireDocker,
  sendMessage, startNewTask,
} from './cloudHelpers';

// The model, the permission mode, the usage ring, /compact and the thinking strength of a
// conversation: the same steps on this computer and in the cloud, compared.

const timeout = 90_000;
const SUMMARY = '已确认：接口保持不变';
const FIRST_MODEL = { id: 'deepseek-flash', label: '模型甲' };
const SECOND_MODEL = { id: 'deepseek-chat', label: '模型乙' };
const QUESTION = /第[一二三]问|删除旧稿|慢慢处理|强度[甲乙]/;
/** The question whose reply runs the command. */
const COMMANDS: Record<string, string> = { 删除旧稿: 'rm -f 旧稿.txt', 慢慢处理: 'sleep 8; echo 好了' };
type Place = '这台电脑' | '云端';
type RequestBody = { model?: string; thinking?: unknown; reasoning_effort?: unknown; messages?: Array<{ role?: string; content?: unknown }> };

test.beforeAll(() => {
  requireDocker();
  buildCloudServer();
  buildTaskImage();
});

/** The question of the scenario that a request answers: the one in its last user message that holds one. */
function questionOf(request: MockRequest): string {
  const messages = (request.body as RequestBody).messages ?? [];
  const last = messages.filter((message) => message.role === 'user').map((message) => JSON.stringify(message.content)).findLast((text) => QUESTION.test(text));
  return QUESTION.exec(last ?? '')?.[0] ?? '';
}

test('U4 the model, permission, usage, /compact and thinking strength work as on this computer', async () => {
  test.setTimeout(420_000);
  const root = createElectronDataRoot();
  const server = new CloudServer(root.rootDir, { port: 27931 });
  let gate = Promise.withResolvers<void>();
  const model = await startOpenAiMock(Array.from({ length: 60 }, () => (request: MockRequest) => {
    const question = questionOf(request);
    const command = COMMANDS[question];
    if (command && (request.body as RequestBody).messages?.at(-1)?.role !== 'tool') {
      return { kind: 'tool-call' as const, toolCallId: `call-${command.slice(0, 2)}`, toolName: 'run_command', arguments: { command, purpose: question } };
    }
    return { kind: 'complete' as const, responseText: `${question}的答复` };
  }), {
    compressionReply: { kind: 'complete', responseText: SUMMARY, chunks: 1, afterChunk: () => gate.promise },
  });
  let desktop: Awaited<ReturnType<typeof openAbu>> | undefined;
  try {
    await server.start();
    desktop = await openAbu(root);
    const { page } = desktop;
    await configureLocalMockProvider(page, model.baseUrl, {
      supportsTools: true, supportsReasoning: true, permissionMode: 'standard',
      modelId: FIRST_MODEL.id, modelLabel: FIRST_MODEL.label, extraModels: [SECOND_MODEL],
    });
    await pairAndCarry(page, server);
    const transcript = page.locator('[data-chat-scroll-content]');
    const toolbar = page.getByTestId('composer-toolbar');
    const stop = page.getByRole('button', { name: '停止', exact: true });
    const notices = page.getByRole('region', { name: '通知' });
    const ask = async (question: string) => {
      await sendMessage(page, question);
      await expect(transcript.getByText(`${question}的答复`)).toBeVisible({ timeout });
      await expect(stop).toHaveCount(0, { timeout });
    };
    const lastRequest = (question: string) => model.requests
      .findLast((request) => request.purpose === 'task' && questionOf(request) === question)!.body as RequestBody;
    const usageRows = async () => {
      await page.getByTestId('context-indicator').click();
      const popover = page.getByTestId('context-breakdown-popover');
      await expect(popover).toBeVisible();
      expect(Number(await popover.getAttribute('data-tokens-used'))).toBeGreaterThan(0);
      const rows = await popover.locator('[data-testid^="context-breakdown-row-"]').evaluateAll((elements) => elements.map((element) => element.getAttribute('data-testid')));
      await page.keyboard.press('Escape');
      await expect(popover).toBeHidden();
      return rows;
    };

    const pickModel = async (from: string, to: string) => {
      await toolbar.getByRole('button', { name: from }).click();
      // The list names a model once more under Recent, and says of some that they can see images.
      await page.getByRole('dialog').getByRole('button', { name: to }).last().click();
      await expect(toolbar.getByRole('button', { name: to })).toBeVisible({ timeout });
    };

    const exercise = async (place: Place) => {
      await startNewTask(page);
      await chooseRunLocation(page, place);
      // A new task starts with the model picked last.
      if (place === '云端') await pickModel(SECOND_MODEL.label, FIRST_MODEL.label);
      await ask('第一问');
      const models = [lastRequest('第一问').model];
      const rows = await usageRows();

      await pickModel(FIRST_MODEL.label, SECOND_MODEL.label);
      await toolbar.getByRole('button', { name: '请求批准', exact: true }).click();
      await page.getByRole('menuitemradio', { name: '完全自主', exact: true }).click();
      await expect(toolbar.getByRole('button', { name: '完全自主', exact: true })).toBeVisible({ timeout });
      await ask('第二问');
      models.push(lastRequest('第二问').model);
      // With full autonomy the deleting command runs with no approval card.
      await ask('删除旧稿');
      await sendMessage(page, '慢慢处理');
      await expect(transcript.getByRole('button', { name: /正在执行命令/ })).toBeVisible({ timeout });
      await expect(transcript.getByText(/^已处理 \d+s$/)).toBeVisible();
      const working = steady(await transcript.ariaSnapshot());
      await expect(transcript.getByText('慢慢处理的答复')).toBeVisible({ timeout });
      await expect(stop).toHaveCount(0, { timeout });

      gate = Promise.withResolvers<void>();
      const before = compressionRequests(model).length;
      await sendMessage(page, '/compact');
      await expect(transcript.locator('[data-compact-status="pending"]')).toBeVisible({ timeout });
      await expect.poll(() => compressionRequests(model).length, { timeout }).toBe(before + 1);
      const summaryModel = (compressionRequests(model).at(-1)!.body as RequestBody).model;
      const compacting = steady(await transcript.ariaSnapshot());
      gate.resolve();
      const row = transcript.getByRole('button', { name: /已整理前面的内容（手动）/ });
      await expect(row).toBeVisible({ timeout });
      await expect(notices.getByText('已整理前面的内容', { exact: true })).toBeVisible({ timeout });
      await expect(transcript.locator('[data-compact-status="pending"]')).toHaveCount(0);
      await expect(page.locator('[data-chat-composer]')).toHaveValue('');
      await pressWhenSettled(row);
      await expect(transcript.getByText(SUMMARY)).toBeVisible();
      const compacted = steady(await transcript.ariaSnapshot());
      await ask('第三问');
      const next = JSON.stringify(lastRequest('第三问').messages);
      expect(next).toContain(SUMMARY);
      expect(next).not.toContain('第一问的答复');
      return { models, rows, working, summaryModel, compacting, compacted };
    };
    const local = await exercise('这台电脑');
    expect(local.models).toEqual([FIRST_MODEL.id, SECOND_MODEL.id]);
    expect(local.summaryModel).toBe(SECOND_MODEL.id);
    expect(await exercise('云端')).toEqual(local);
    expect(server.query('SELECT state FROM approvals')).toEqual([]);

    const revision = () => Number(server.query<{ value: string }>("SELECT value FROM settings WHERE key = 'migration:settingsCursor'")[0]?.value ?? 0);
    const fields = async (place: Place, question: string) => {
      await startNewTask(page);
      await chooseRunLocation(page, place);
      await ask(question);
      const { thinking, reasoning_effort } = lastRequest(question);
      return { thinking, reasoning_effort };
    };
    for (const effort of ['off', 'max'] as const) {
      const before = revision();
      await setThinking(page, effort);
      await eventually(() => revision() > before, 'the server has the thinking strength');
      const here = await fields('这台电脑', '强度甲');
      expect(here.thinking).toEqual({ type: effort === 'off' ? 'disabled' : 'enabled' });
      expect(await fields('云端', '强度乙')).toEqual(here);
    }
  } finally {
    gate.resolve();
    if (desktop) await closeAbuElectron(desktop.app);
    await server.stop();
    await model.close();
    removeElectronDataRoot(root);
  }
});

/** Edit and regenerate need this computer to write the conversation; how long a step took depends on the clock. */
function steady(text: string): string {
  return text.replace(/^ *- button "(?:编辑|重新生成)"\n?/gm, '').replace(/\d+(?:\.\d+)?s/g, '#s').trimEnd();
}

/** Sets the thinking strength of every model, as the model's settings do. */
async function setThinking(page: Page, thinkingEffort: 'off' | 'max'): Promise<void> {
  const providers = await page.evaluate(() => (JSON.parse(localStorage.getItem('abu-settings')!) as {
    state: { providers: Array<{ models: Array<{ declaredCapabilities?: Record<string, unknown> }> }> };
  }).state.providers);
  await patchPersistedStores(page, {
    'abu-settings': {
      state: {
        providers: providers.map((provider) => ({
          ...provider,
          models: provider.models.map((item) => ({ ...item, declaredCapabilities: { ...item.declaredCapabilities, thinkingEffort } })),
        })),
      },
    },
  });
}
