import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import { closeAbuElectron, configureLocalMockProvider, createElectronDataRoot, removeElectronDataRoot } from '../electronHelpers';
import { startOpenAiMock } from '../openAiMock';
import {
  buildCloudServer, buildTaskImage, chooseComposerFolder, chooseRunLocation, CloudServer, cloudTaskFinished,
  cloudTaskModel, closeSettings, eventually, makeFolder, openAbu, openCloudSettings, pairAndCarry, requireDocker, sendMessage, startNewTask,
} from './cloudHelpers';

const prompt = '整理每日记录';
const parts = ['开头', '接续', '返回', '重启'].map(label => label + '这是一条完整的记录。'.repeat(32));
const reply = parts.join('');
const timeout = 90_000;
type Desktop = { page: Page; app: ElectronApplication };

async function runConversation({ app, page }: Desktop, location: '这台电脑' | '云端', folder: string) {
  await chooseRunLocation(page, location);
  await chooseComposerFolder(app, page, folder);
  await sendMessage(page, prompt);
  await expect(page.getByRole('main').getByText(parts[0])).toBeVisible({ timeout });
}

async function sidebar(page: Page) {
  const show = page.getByRole('button', { name: /^显示侧栏/ });
  if (await show.isVisible()) await show.click();
  return page.locator('[data-conversation-row]').filter({ has: page.getByTitle('在云端运行', { exact: true }) });
}

async function compareText(page: Page, count: number) {
  const text = parts.slice(0, count).join('');
  const paragraphs = page.getByRole('main').getByRole('paragraph').filter({ hasText: '开头这是一条完整的记录' });
  await expect(paragraphs).toHaveCount(1, { timeout });
  await expect(paragraphs).toHaveText(text, { timeout });
}

async function visibleWork(page: Page) {
  const work = page.getByRole('button', { name: /^用时/ }).first();
  await expect(work).toBeVisible({ timeout });
  if (await work.getAttribute('aria-expanded') === 'false') await work.click();
  const group = page.getByRole('button', { name: /^读取了/ }).first();
  if (await group.isVisible() && await group.getAttribute('aria-expanded') === 'false') await group.click();
  const step = page.getByRole('button', { name: '读取 notes.txt', exact: true });
  await expect(step).toBeVisible();
  const open = page.getByRole('button', { name: '显示面板', exact: true });
  if (await open.isVisible()) await open.click();
  const file = page.getByRole('region', { name: '所有文件' }).getByText('notes.txt', { exact: true });
  await expect(file).toBeVisible();
  return { step: await step.ariaSnapshot(), file: await file.innerText() };
}

test.beforeAll(() => {
  requireDocker();
  buildCloudServer();
  buildTaskImage();
});

async function conversationText(page: Page, exception?: '正在准备文件' | '等待开始' | '正在重新连接') {
  const transcript = page.locator('[data-chat-scroll-content]');
  const composer = page.locator('[data-chat-input-area]');
  let text = await transcript.ariaSnapshot();
  if (exception) {
    const status = transcript.getByRole('status').filter({ hasText: exception });
    await expect(status).toHaveCount(1);
    await expect(status.locator('[data-ds-spinner]')).toHaveCount(1);
    expect(text).toContain(exception);
    text = text.replace(exception, '思考中');
  }
  // The conversation's own id is the one part of the input area that always differs.
  let input = (await composer.ariaSnapshot()).replace(/· #\w+/, '· #id');
  if (exception === '正在重新连接') {
    // A stop request needs the server, so the button waits for the connection.
    expect(input).toContain('button "停止" [disabled]');
    input = input.replace('button "停止" [disabled]', 'button "停止"');
  }
  // Only a run on this computer publishes the breakdown that turns the usage ring into a button.
  input = input.replace(/- button "\d+% 已用 · [^"]*":\n +- img/, '- img');
  // How long a run lasted before Stop depends on the clock.
  text = text.replace(/你在 \d+s 后停止了/g, '你在 #s 后停止了');
  return { text, input };
}

type ConversationText = Awaited<ReturnType<typeof conversationText>>;

/** Edit and regenerate need this computer to write the conversation: a cloud conversation hides both. */
function withoutRedo(state: ConversationText): ConversationText {
  return { ...state, text: state.text.replace(/^ *- button "(?:编辑|重新生成)"\n?/gm, '').trimEnd() };
}

test('U2 compares the reply, queue, stop, resume, failure and reconnect with this computer', async () => {
  test.setTimeout(360_000);
  const root = createElectronDataRoot();
  const server = new CloudServer(root.rootDir, { port: 27927 });
  const gate = Promise.withResolvers<void>();
  const model = await startOpenAiMock(Array.from({ length: 20 }, () => async request => {
    const body = JSON.stringify(request.body);
    if (body.includes('占用名额')) {
      await gate.promise;
      return { kind: 'complete' as const, responseText: '已释放' };
    }
    if (body.includes('模拟失败')) return { kind: 'http-error' as const, status: 400, body: { error: { message: 'Rejected' } } };
    if (body.includes('补充说明')) return { kind: 'complete' as const, responseText: '收到说明' };
    return { kind: 'hold-open' as const, partialText: '' };
  }));
  let desktop: Desktop | undefined;
  try {
    await server.start();
    desktop = await openAbu(root);
    const { page, app } = desktop;
    await configureLocalMockProvider(page, model.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
    await pairAndCarry(page, server);
    await openCloudSettings(page);
    const field = page.getByLabel('同时运行的任务数', { exact: true });
    if (await field.inputValue() !== '1') {
      await field.fill('1');
      await field.locator('xpath=ancestor::form').getByRole('button', { name: '保存', exact: true }).click();
      await eventually(() => server.query<{ value: string }>("SELECT value FROM settings WHERE key = 'concurrency'")[0]?.value === '1', 'one slot');
    }
    await closeSettings(page);
    const transcript = page.locator('[data-chat-scroll-content]');
    const stop = page.getByRole('button', { name: '停止', exact: true });
    const exercise = async (location: '云端' | '这台电脑', baseline?: ConversationText) => {
      await startNewTask(page);
      await chooseRunLocation(page, location);
      await chooseComposerFolder(app, page, makeFolder(root.rootDir, location, { 'notes.txt': 'notes'.repeat(1000000) }));
      await sendMessage(page, prompt);
      if (baseline) {
        for (const label of ['正在准备文件', '等待开始'] as const) {
          await expect(transcript.getByText(label)).toBeVisible({ timeout });
          // Stop works once this connection has read the new task from the server's list.
          await expect(async () => expect(await conversationText(page, label)).toEqual(baseline)).toPass({ timeout: 10_000 });
        }
        gate.resolve();
      }
      await expect(transcript.getByRole('status').filter({ hasText: '思考中' })).toBeVisible({ timeout });
      await expect(stop).toBeVisible();
      const running = await conversationText(page);
      if (baseline) {
        await page.evaluate(() => {
          const shell = (window as unknown as { __ABU_SHELL__: { cloud(action: string, request: object): Promise<unknown> } }).__ABU_SHELL__;
          return shell.cloud('link.close', { linkId: 1 });
        });
        await expect(transcript.getByText('正在重新连接')).toBeVisible();
        expect(await conversationText(page, '正在重新连接')).toEqual(baseline);
        await expect(transcript.getByText('思考中')).toBeVisible({ timeout });
      }
      const input = page.locator('[data-chat-composer]');
      await input.fill('补充说明');
      await input.press('Enter');
      await expect(page.locator('[data-delivery="steer"]')).toContainText('补充说明');
      const queued = await conversationText(page);
      await stop.click();
      const resume = page.getByRole('button', { name: '继续队列', exact: true });
      await expect(resume).toBeEnabled({ timeout });
      const stopped = await conversationText(page);
      await resume.click();
      await expect(transcript.getByText('收到说明')).toBeVisible({ timeout });
      await expect(page.locator('[data-delivery]')).toHaveCount(0);
      await expect(stop).toHaveCount(0, { timeout });
      return { running, queued, stopped, resumed: await conversationText(page) };
    };
    const local = await exercise('这台电脑');
    await startNewTask(page);
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '占用名额');
    await eventually(() => server.query("SELECT id FROM runs WHERE state='running'").length === 1, 'the slot is occupied');
    expect(await exercise('云端', local.running)).toEqual({
      ...local, stopped: withoutRedo(local.stopped), resumed: withoutRedo(local.resumed),
    });
    const fail = async (location: '云端' | '这台电脑') => {
      await startNewTask(page);
      await chooseRunLocation(page, location);
      await sendMessage(page, '模拟失败');
      await expect(transcript.getByText('发送失败')).toBeVisible({ timeout });
      await expect(transcript.getByRole('button', { name: '重试', exact: true })).toBeEnabled({ timeout });
      return conversationText(page);
    };
    const failure = await fail('这台电脑');
    expect(await fail('云端')).toEqual(withoutRedo(failure));
    // A message that never reached the server: Retry waits for the server, this computer can take it over.
    await startNewTask(page);
    await chooseRunLocation(page, '云端');
    await server.stop();
    await sendMessage(page, '模拟失败');
    await expect(transcript.getByText('服务器没有在线')).toBeVisible({ timeout });
    await expect(transcript.getByRole('button', { name: '重试', exact: true })).toBeDisabled();
    const here = transcript.getByRole('button', { name: '改用这台电脑', exact: true });
    await expect(here).toBeEnabled();
    await here.click();
    await expect(page.getByTestId('conversation-location-badge')).toHaveText('这台电脑');
  } finally {
    gate.resolve();
    if (desktop) await closeAbuElectron(desktop.app);
    await server.stop();
    await model.close();
    removeElectronDataRoot(root);
  }
});

test('streams one reply across reconnect, conversation changes and relaunch with the same steps and files', async () => {
  test.setTimeout(300_000);
  const root = createElectronDataRoot();
  const server = new CloudServer(root.rootDir, { port: 27926 });
  const gates = parts.map(() => Promise.withResolvers<void>());
  let streaming = false;
  const script = cloudTaskModel({ [prompt]: [{ tool: 'read_file', input: { path: 'notes.txt' } }, { reply }] });
  const model = await startOpenAiMock(script.map(answer => request => {
    const plan = answer(request);
    return streaming && plan.kind === 'complete' && plan.responseText === reply
      ? { ...plan, chunks: parts.length, afterChunk: index => gates[index].promise } : plan;
  }));
  let desktop: Desktop | undefined;
  try {
    await server.start();
    desktop = await openAbu(root);
    const { page } = desktop;
    await configureLocalMockProvider(page, model.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
    await pairAndCarry(page, server);
    const folder = (name: string) => makeFolder(root.rootDir, name, { 'notes.txt': 'Daily notes' });
    await runConversation(desktop, '这台电脑', folder('local'));
    await compareText(page, 4);
    const local = await visibleWork(page);
    await startNewTask(page);
    streaming = true;
    await runConversation(desktop, '云端', folder('remote'));
    await compareText(page, 1);
    const row = await sidebar(page);
    await expect(row).toHaveCount(1);
    // The fresh Electron profile has opened one control link since pairing.
    await page.evaluate(() => {
      const shell = (window as unknown as { __ABU_SHELL__: { cloud(action: string, request: object): Promise<unknown> } }).__ABU_SHELL__;
      return shell.cloud('link.close', { linkId: 1 });
    });
    await expect(page.getByTitle('在云端运行 · 服务器没有在线')).toBeVisible();
    gates[0].resolve();
    await expect(row).toHaveCount(1, { timeout });
    await compareText(page, 2);
    await startNewTask(page);
    gates[1].resolve();
    await (await sidebar(page)).click();
    await compareText(page, 3);
    await closeAbuElectron(desktop.app);
    desktop = undefined;
    gates[2].resolve();
    desktop = await openAbu(root);
    await (await sidebar(desktop.page)).click({ timeout });
    await compareText(desktop.page, 4);
    gates[3].resolve();
    await cloudTaskFinished(server, prompt);
    await compareText(desktop.page, 4);
    expect(await visibleWork(desktop.page)).toEqual(local);
  } finally {
    for (const gate of gates) gate.resolve();
    if (desktop) await closeAbuElectron(desktop.app);
    await server.stop();
    await model.close();
    removeElectronDataRoot(root);
  }
});
