import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Locator, Page } from 'playwright';
import { closeAbuElectron, configureLocalMockProvider, createElectronDataRoot, pressWhenSettled, removeElectronDataRoot } from '../electronHelpers';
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
  if (exception === '正在重新连接' || exception === '正在准备文件') {
    // The server holds the permission mode and the model: they change once it has the task and is connected.
    for (const control of ['完全自主', 'Abu E2E deterministic model']) {
      expect(input).toContain(`button "${control}" [disabled]`);
      input = input.replace(`button "${control}" [disabled]`, `button "${control}"`);
    }
  }
  // The tools offered on this computer and in the cloud differ, so the amounts of the usage ring do.
  input = input.replace(/"\d+% 已用 · [^"]*"/, '"#% 已用"');
  // How long a run lasted before Stop depends on the clock.
  text = text.replace(/你在 \d+s 后停止了/g, '你在 #s 后停止了');
  return { text, input };
}

type ConversationText = Awaited<ReturnType<typeof conversationText>>;

/** The usage ring opens its breakdown once a request has been sent to the model: until then it is a picture. */
function beforeFirstRequest(state: ConversationText): ConversationText {
  return { ...state, input: state.input.replace(/- button "#% 已用":\n +- img/, '- img') };
}

/** A cloud conversation runs again only once nothing waits on the server, and the queue of a stopped one does. */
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
          await expect(async () => expect(await conversationText(page, label)).toEqual(beforeFirstRequest(baseline))).toPass({ timeout: 10_000 });
        }
        gate.resolve();
      }
      await expect(transcript.getByRole('status').filter({ hasText: '思考中' })).toBeVisible({ timeout });
      await expect(stop).toBeVisible();
      // The first request is on its way to the model, in both places.
      await expect(page.locator('[data-chat-input-area]').getByRole('button', { name: /已用/ })).toBeVisible({ timeout });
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
      // The mark comes with the saved messages, which the cloud's copy here reads after the state of the run.
      await expect(transcript.getByText(/^你在 \d+s 后停止了$/)).toBeVisible({ timeout });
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
    expect(await exercise('云端', local.running)).toEqual({ ...local, stopped: withoutRedo(local.stopped) });
    const fail = async (location: '云端' | '这台电脑') => {
      await startNewTask(page);
      await chooseRunLocation(page, location);
      await sendMessage(page, '模拟失败');
      await expect(transcript.getByText('发送失败')).toBeVisible({ timeout });
      await expect(transcript.getByRole('button', { name: '重试', exact: true })).toBeEnabled({ timeout });
      return conversationText(page);
    };
    const failure = await fail('这台电脑');
    expect(await fail('云端')).toEqual(failure);
    // A message that never reached the server goes there by itself later, and this computer can take it over.
    await startNewTask(page);
    await chooseRunLocation(page, '云端');
    await server.stop();
    await sendMessage(page, '模拟失败');
    await expect(transcript.getByText('还没连上服务器，连上后会自动发送。')).toBeVisible({ timeout });
    await expect(transcript.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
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

test('edits a message and regenerates a reply as this computer does, with the files put back first', async () => {
  test.setTimeout(300_000);
  const FILE = '说明.txt';
  const root = createElectronDataRoot();
  const server = new CloudServer(root.rootDir, { port: 27937 });
  // A model names a file by its full path on this computer and inside /workspace in the cloud.
  const file = { path: FILE };
  const edit = (to: string) => ({ tool: 'edit_file', input: { get path() { return file.path; }, old_content: '第一稿', new_content: to } });
  const model = await startOpenAiMock(cloudTaskModel({
    写第一稿: [{ tool: 'write_file', input: { get path() { return file.path; }, content: '第一稿\n' } }, { reply: '第一稿写好了。' }],
    改成第二稿: [edit('第二稿'), { reply: '第二稿写好了。' }],
    // Its edit finds the first draft only in a file that was put back before the run.
    改成第三稿: [edit('第三稿'), { reply: '第三稿写好了。' }],
  }));
  let desktop: Desktop | undefined;
  try {
    await server.start();
    desktop = await openAbu(root);
    const { page, app } = desktop;
    await configureLocalMockProvider(page, model.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
    await pairAndCarry(page, server);
    const transcript = page.locator('[data-chat-scroll-content]');
    const dialog = page.getByTestId('redo-turn-dialog');
    const again = page.getByRole('button', { name: '重新生成', exact: true });
    const ended = async (reply: string, turns: number) => {
      await expect(transcript.getByText(reply, { exact: true })).toBeVisible({ timeout });
      await expect(again).toHaveCount(turns, { timeout });
    };
    const exercise = async (location: '云端' | '这台电脑', withFolder: boolean) => {
      await startNewTask(page);
      await chooseRunLocation(page, location);
      let folder: string | undefined;
      if (withFolder) {
        folder = makeFolder(root.rootDir, `说明-${location}`, { '旧稿.txt': '旧稿\n' });
        await chooseComposerFolder(app, page, folder);
      }
      file.path = folder && location === '这台电脑' ? path.join(folder, FILE) : FILE;
      await sendMessage(page, '写第一稿');
      await ended('第一稿写好了。', 1);
      folder ??= path.join(server.dataDir, 'workspaces',
        server.query<{ id: string }>("SELECT workspace_id AS id FROM conversations WHERE location = 'cloud' ORDER BY rowid DESC")[0].id);
      const text = () => fs.existsSync(path.join(folder!, FILE)) && fs.readFileSync(path.join(folder!, FILE), 'utf8');
      await sendMessage(page, '改成第二稿');
      await ended('第二稿写好了。', 2);
      // The results of a cloud run come into a folder of this computer after its reply.
      await expect.poll(text, { timeout }).toBe('第二稿\n');

      const second = page.locator('[data-message-id]').filter({ hasText: '改成第二稿' });
      await second.getByRole('button', { name: '编辑', exact: true }).click();
      await page.locator('[data-message-id]').getByRole('textbox').fill('改成第三稿');
      await page.getByRole('button', { name: '保存并重发', exact: true }).click();
      await expect(dialog.getByRole('checkbox', { name: '同时把文件恢复到这一轮开始之前' })).toBeChecked();
      const edited = await dialog.ariaSnapshot();
      await pressWhenSettled(dialog.getByRole('button', { name: '发送', exact: true }));
      await ended('第三稿写好了。', 2);
      await expect(dialog).toHaveCount(0);
      await expect(second).toHaveCount(0);
      await expect(transcript.getByText('第二稿写好了。', { exact: true })).toHaveCount(0);
      // Pressed at once: what the reply wrote is in the folder before the question comes.
      await again.first().click();
      await expect(dialog.getByTestId('redo-turn-will')).toContainText(FILE);
      expect(text()).toBe('第三稿\n');
      const regenerated = await dialog.ariaSnapshot();
      await pressWhenSettled(dialog.getByRole('button', { name: '重新生成', exact: true }));
      // The earlier reply has the same words, and it leaves together with the turn after it.
      await expect(transcript.getByText('改成第三稿')).toHaveCount(0, { timeout });
      await ended('第一稿写好了。', 1);
      await expect.poll(text, { timeout }).toBe('第一稿\n');
      if (withFolder) expect(fs.readFileSync(path.join(folder, '旧稿.txt'), 'utf8')).toBe('旧稿\n');
      return { edited, regenerated };
    };
    const local = await exercise('这台电脑', true);
    expect(await exercise('云端', true)).toEqual(local);
    await expect.poll(() => server.query('SELECT state FROM rerun_restores'), { timeout }).toEqual([]);
    // The server has no trash.
    expect(await exercise('云端', false)).toEqual({ ...local, regenerated: local.regenerated.replace('移到废纸篓', '删除') });
  } finally {
    if (desktop) await closeAbuElectron(desktop.app);
    await server.stop();
    await model.close();
    removeElectronDataRoot(root);
  }
});

test.describe('approvals on this computer and in the cloud', () => {
  test.describe.configure({ timeout: 300_000 });
  const cleanup = '清理两份旧稿';
  const planned = '先列计划再删除';
  const question = {
    questions: [{ header: '范围', question: '新的说明写给谁？', multiSelect: false, options: [{ label: '同事' }, { label: '客户' }] }],
  };
  // A model names a file by its full path on this computer and inside /workspace in the cloud.
  const note = { path: '说明.txt' };
  const written = { path: '说明.txt', content: '新的说明' };
  let root: ReturnType<typeof createElectronDataRoot>;
  let server: CloudServer;
  let model: Awaited<ReturnType<typeof startOpenAiMock>>;
  let desktop: Desktop | undefined;

  test.beforeEach(async () => {
    root = createElectronDataRoot();
    server = new CloudServer(root.rootDir, { port: 27929 });
    model = await startOpenAiMock(cloudTaskModel({
      [cleanup]: [
        { tool: 'run_command', input: { command: 'rm -f 旧稿一.txt', purpose: '删除第一份旧稿' } },
        { tool: 'run_command', input: { command: 'rm -f 旧稿二.txt', purpose: '删除第二份旧稿' } },
        { reply: '处理完了。' },
      ],
      [planned]: [
        { tool: 'report_plan', input: { steps: ['阅读旧的说明', '删除旧的说明'] } },
        { tool: 'read_file', input: note },
        { tool: 'ask_user_question', input: question },
        { tool: 'write_file', input: written },
        { reply: '说明写好了。' },
      ],
    }));
    await server.start();
    desktop = await openAbu(root);
    await configureLocalMockProvider(desktop.page, model.baseUrl, { supportsTools: true, permissionMode: 'standard' });
    await pairAndCarry(desktop.page, server);
  });

  test.afterEach(async () => {
    if (desktop) await closeAbuElectron(desktop.app);
    desktop = undefined;
    await server.stop();
    await model.close();
    removeElectronDataRoot(root);
  });

  const start = async (location: '云端' | '这台电脑', text: string, files: Record<string, string>) => {
    const { page, app } = desktop!;
    await startNewTask(page);
    await chooseRunLocation(page, location);
    const folder = makeFolder(root.rootDir, `${text}-${location}-${crypto.randomUUID().slice(0, 4)}`, files);
    await chooseComposerFolder(app, page, folder);
    await sendMessage(page, text);
    return folder;
  };

  test('U5 shows the same card for the same dangerous command, one after the other, and only its buttons answer', async () => {
    const { page } = desktop!;
    const card = page.locator('[data-approval-card]');
    const deny = card.getByRole('button', { name: '拒绝', exact: true });
    const composer = page.locator('[data-chat-composer]');
    const exercise = async (location: '云端' | '这台电脑') => {
      const folder = await start(location, cleanup, { '旧稿一.txt': '一', '旧稿二.txt': '二' });
      await expect(card).toHaveCount(1, { timeout });
      await expect(card).toContainText('rm -f 旧稿一.txt');
      await expect(card).toContainText('删除第一份旧稿');
      await expect(deny).toBeEnabled({ timeout });
      const first = await card.ariaSnapshot();
      await page.keyboard.press('Escape');
      await composer.fill('等一下');
      // The conversation hides the sidebar, which holds the settings, in the narrow test window.
      await page.getByRole('button', { name: /^显示侧栏/ }).click();
      await openCloudSettings(page);
      await closeSettings(page);
      await page.getByRole('button', { name: '隐藏侧栏', exact: true }).click();
      await expect(composer).toHaveValue('等一下');
      await expect(card).toContainText('rm -f 旧稿一.txt');
      await composer.fill('');
      await pressWhenSettled(deny);

      await expect(card).toContainText('rm -f 旧稿二.txt', { timeout });
      await expect(card).toHaveCount(1);
      await expect(deny).toBeEnabled({ timeout });
      const second = await card.ariaSnapshot();
      await pressWhenSettled(card.getByRole('button', { name: '允许这一次', exact: true }));
      await expect(card).toHaveCount(0, { timeout });
      await expect(page.locator('[data-chat-scroll-content]').getByText('处理完了。')).toBeVisible({ timeout });
      await eventually(() => !fs.existsSync(path.join(folder, '旧稿二.txt')), 'the approved command removed its file');
      expect(fs.existsSync(path.join(folder, '旧稿一.txt'))).toBe(true);
      return { first, second };
    };
    const local = await exercise('这台电脑');
    expect(await exercise('云端')).toEqual(local);
  });

  test('U5 Stop takes the card away and runs nothing', async () => {
    const { page } = desktop!;
    for (const location of ['这台电脑', '云端'] as const) {
      const folder = await start(location, cleanup, { '旧稿一.txt': '一', '旧稿二.txt': '二' });
      const card = page.locator('[data-approval-card]');
      await expect(card).toContainText('rm -f 旧稿一.txt', { timeout });
      await expect(card.getByRole('button', { name: '拒绝', exact: true })).toBeEnabled({ timeout });
      const stop = page.getByRole('button', { name: '停止', exact: true });
      await stop.click();
      await expect(card).toHaveCount(0, { timeout });
      await expect(stop).toHaveCount(0, { timeout });
      expect(fs.readdirSync(folder).sort()).toEqual(['旧稿一.txt', '旧稿二.txt'].sort());
    }
  });

  test('T2 asks the same question about a plan that deletes, changes nothing before the answer and does not ask again after a restart', async () => {
    const { page } = desktop!;
    const dock = page.getByRole('group', { name: /是否批准执行此计划/ });
    const progress = page.getByRole('region', { name: '进度', exact: true });
    const transcript = page.locator('[data-chat-scroll-content]');
    const answer = async (group: Locator, label: string | RegExp) => {
      await pressWhenSettled(group.getByRole('button', { name: label }).first());
      await pressWhenSettled(group.getByRole('button', { name: /^(提交|确认执行)$/ }));
      await expect(group).toHaveCount(0, { timeout });
    };
    const exercise = async (location: '云端' | '这台电脑') => {
      const folder = await start(location, planned, { '说明.txt': '旧的说明' });
      note.path = written.path = location === '云端' ? '说明.txt' : path.join(folder, '说明.txt');
      await expect(dock).toBeVisible({ timeout });
      await expect(dock).toContainText('2. 删除旧的说明');
      await expect(dock.getByRole('button', { name: /批准执行/ })).toBeEnabled({ timeout });
      const asked = [await dock.ariaSnapshot()];
      expect(fs.readFileSync(path.join(folder, '说明.txt'), 'utf8')).toBe('旧的说明');
      await answer(dock, /批准执行/);
      const next = page.getByRole('group', { name: '新的说明写给谁？' });
      await expect(next).toBeVisible({ timeout });
      if (location === '云端') await server.restart();
      const open = page.getByRole('button', { name: '显示面板', exact: true });
      if (await open.isVisible()) await open.click();
      await expect(progress).toContainText('删除旧的说明', { timeout });
      const steps = await progress.ariaSnapshot();
      await expect(next.getByRole('button', { name: /同事/ })).toBeEnabled({ timeout });
      asked.push(await next.ariaSnapshot());
      await answer(next, /同事/);
      await expect(transcript.getByText('说明写好了。')).toBeVisible({ timeout });
      await expect(dock).toHaveCount(0);
      await eventually(() => fs.readFileSync(path.join(folder, '说明.txt'), 'utf8') === '新的说明', 'the approved plan is carried out');
      return { asked, steps };
    };
    const local = await exercise('这台电脑');
    expect(await exercise('云端')).toEqual(local);
    expect(server.query('SELECT state FROM questions')).toHaveLength(2);

    // A plan that is refused changes nothing.
    const folder = await start('云端', planned, { '说明.txt': '旧的说明' });
    await expect(dock.getByRole('button', { name: /拒绝，重新规划/ })).toBeEnabled({ timeout });
    await answer(dock, /拒绝，重新规划/);
    const next = page.getByRole('group', { name: '新的说明写给谁？' });
    await expect(next.getByRole('button', { name: /同事/ })).toBeEnabled({ timeout });
    await answer(next, /同事/);
    await cloudTaskFinished(server, planned);
    await expect(transcript.getByText('说明写好了。')).toBeVisible({ timeout });
    expect(fs.readFileSync(path.join(folder, '说明.txt'), 'utf8')).toBe('旧的说明');
  });
});

test('a question can be closed, or answered in the message field, the same way in both places', async () => {
  test.setTimeout(300_000);
  const root = createElectronDataRoot();
  const server = new CloudServer(root.rootDir, { port: 27926 });
  const asking = '先问两次再写';
  const ask = (text: string) => ({ tool: 'ask_user_question', input: {
    questions: [{ header: '范围', question: text, multiSelect: false, options: [{ label: '同事' }, { label: '客户' }] }],
  } });
  const model = await startOpenAiMock(cloudTaskModel({ [asking]: [ask('写给谁？'), ask('写多长？'), { reply: '两个问题都处理了。' }] }));
  let desktop: Desktop | undefined;
  try {
    await server.start();
    desktop = await openAbu(root);
    const { page } = desktop;
    await configureLocalMockProvider(page, model.baseUrl, { supportsTools: true, permissionMode: 'standard' });
    await pairAndCarry(page, server);
    const transcript = page.locator('[data-chat-scroll-content]');
    const exercise = async (location: '云端' | '这台电脑') => {
      await startNewTask(page);
      await chooseRunLocation(page, location);
      await sendMessage(page, asking);
      const first = page.getByRole('group', { name: '写给谁？' });
      const close = first.getByRole('button', { name: '关闭', exact: true });
      await expect(close).toBeEnabled({ timeout });
      const cards = [await first.ariaSnapshot()];
      await pressWhenSettled(close);
      const second = page.getByRole('group', { name: '写多长？' });
      await expect(second.getByRole('button', { name: /同事/ })).toBeEnabled({ timeout });
      await expect(first).toHaveCount(0);
      await expect(page.getByRole('button', { name: '停止', exact: true })).toBeVisible();
      const composer = page.locator('[data-chat-composer]');
      await composer.fill('一页就够');
      await composer.press('Enter');
      await expect(second).toHaveCount(0, { timeout });
      await expect(composer).toHaveValue('');
      await expect(transcript.getByText('两个问题都处理了。')).toBeVisible({ timeout });
      await expect(page.locator('[data-delivery]')).toHaveCount(0);
      // The steps of a turn that has ended are folded.
      const work = transcript.getByRole('button', { name: /^用时/ });
      await expect(work).toHaveAttribute('aria-expanded', 'false', { timeout });
      await work.click();
      cards.push(await transcript.getByText('你在对话里回复了', { exact: true }).locator('xpath=../..').innerText());
      return cards;
    };
    const local = await exercise('这台电脑');
    expect(local[1]).toContain('一页就够');
    expect(await exercise('云端')).toEqual(local);
    expect(server.query('SELECT state, answer FROM questions ORDER BY rowid')).toEqual([
      { state: 'answered', answer: 'null' }, { state: 'answered', answer: JSON.stringify({ chatReply: '一页就够' }) },
    ]);
  } finally {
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
