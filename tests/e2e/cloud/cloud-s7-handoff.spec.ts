/**
 * S7 交给云端继续 and 移回这台电脑, in the real Electron shell against a real server
 * (tests/e2e/cloud/cloudHelpers.ts): a conversation that ran on this computer is handed to the
 * cloud from its title tag, a message sent to it then runs on the server and shows in the
 * conversation once, and after 移回这台电脑 the next message runs on this computer again.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import {
  closeAbuElectron, configureLocalMockProvider, createElectronDataRoot, pressWhenSettled, removeElectronDataRoot, type ElectronDataRoot,
} from '../electronHelpers';
import { startOpenAiMock, type OpenAiMock } from '../openAiMock';
import {
  answerOpenDialog,
  buildCloudServer,
  buildTaskImage,
  chooseComposerFolder,
  CloudServer,
  cloudTaskModel,
  cloudTaskStatus,
  conversationOf,
  eventually,
  makeFolder,
  openAbu,
  pairAndCarry,
  requireDocker,
  saveEvidence,
  sendMessage,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27883;
const TASK_TIMEOUT = 90_000;

const SCRIPTS: Record<string, CloudStep[]> = {
  整理这周的周报: [{ reply: '周报的提纲列好了。' }],
  再补一段总结: [{ reply: '总结补好了。' }],
  最后改一下标题: [{ reply: '标题改好了。' }],
  附上数据来源和日期: [{ reply: '来源和日期附上了。' }],
  核对附件里的数字: [{ reply: '数字核对好了。' }],
};

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;
let mock: OpenAiMock | undefined;

/** The messages in the conversation that read exactly `text`. */
function shownMessages(page: Page, text: string) {
  return page.getByRole('main').getByRole('paragraph').filter({ hasText: new RegExp(`^${text}$`) });
}

/** The runs the server holds, oldest first. */
function serverRuns(): { state: string }[] {
  return server!.query<{ state: string }>('SELECT state FROM runs ORDER BY rowid');
}

test.describe('S7 交给云端继续', () => {
  test.describe.configure({ timeout: 240_000 });

  test.beforeAll(() => {
    requireDocker();
    buildCloudServer();
    buildTaskImage();
  });

  test.afterEach(async () => {
    if (app) await closeAbuElectron(app);
    app = undefined;
    await server?.stop();
    server = undefined;
    await mock?.close();
    mock = undefined;
    if (dataRoot) removeElectronDataRoot(dataRoot);
    dataRoot = undefined;
  });

  async function pairedDesktop(plans: Parameters<typeof startOpenAiMock>[0]) {
    dataRoot = createElectronDataRoot();
    mock = await startOpenAiMock(plans);
    server = new CloudServer(dataRoot.rootDir, { port: PORT });
    await server.start();
    const opened = await openAbu(dataRoot);
    app = opened.app;
    const page = opened.page;
    await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
    await pairAndCarry(page, server);
    return page;
  }

  test('S7 keeps the queued messages paused after stopping the first in the cloud, and on this computer one goes on and one is edited', async () => {
    const boundary = Promise.withResolvers<void>();
    const page = await pairedDesktop(cloudTaskModel(SCRIPTS).map(answer => request => {
      const plan = answer(request);
      if (plan.kind === 'complete' && plan.responseText === '周报的提纲列好了。') {
        return { ...plan, chunks: 1, afterChunk: () => boundary.promise };
      }
      if (plan.kind === 'complete' && plan.responseText === '总结补好了。') {
        return { kind: 'hold-open', partialText: '正在补充周报内容' };
      }
      return plan;
    }));
    const main = page.getByRole('main');
    // A message sent while the task runs here joins its next step, unless the conversation moves first.
    const queued = main.locator('[data-delivery]');
    const resume = main.getByRole('button', { name: '继续队列', exact: true });
    const badge = page.getByTestId('conversation-location-badge');
    const composer = main.locator('[data-chat-composer]');
    try {
      await sendMessage(page, '整理这周的周报');
      await expect(main.getByText('周报的提纲列好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
      for (const text of ['再补一段总结', '最后改一下标题', '附上数据来源']) {
        await composer.fill(text);
        await composer.press('Enter');
        await expect(queued.getByText(text, { exact: true })).toBeVisible();
      }
      await expect(queued).toHaveText(['下一步加入再补一段总结', '下一步加入最后改一下标题', '下一步加入附上数据来源']);
      await page.getByRole('button', { name: '这台电脑', exact: true }).click();
      await page.getByRole('menuitem', { name: '交给云端继续' }).click();
      await expect(page.getByTestId('handoff-waiting')).toContainText('做完这一步后交给云端');
    } finally {
      boundary.resolve();
    }
    await expect(badge).toHaveText('云端', { timeout: TASK_TIMEOUT });
    await expect(main.getByText('正在补充周报内容')).toBeVisible({ timeout: TASK_TIMEOUT });
    await main.getByRole('button', { name: '停止', exact: true }).click();
    await eventually(() => serverRuns()[0]?.state === 'stopped', 'the first queued message stops on the server', TASK_TIMEOUT);
    await expect(queued).toHaveText(['已暂停最后改一下标题', '已暂停附上数据来源']);
    await expect(resume).toBeEnabled();
    await page.getByRole('button', { name: '云端', exact: true }).click();
    await page.getByRole('menuitem', { name: '移回这台电脑' }).click();
    await expect(badge).toHaveText('这台电脑', { timeout: TASK_TIMEOUT });
    await expect(queued).toHaveText(['已暂停最后改一下标题', '已暂停附上数据来源']);
    await expect(shownMessages(page, '最后改一下标题')).toHaveCount(0);
    await queued.filter({ hasText: '附上数据来源' }).getByRole('button', { name: '放回输入框', exact: true }).click();
    await expect(composer).toHaveValue('附上数据来源');
    await expect(queued).toHaveText(['已暂停最后改一下标题']);
    await resume.click();
    await expect(shownMessages(page, '标题改好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(shownMessages(page, '最后改一下标题')).toHaveCount(1);
    await expect(queued).toHaveCount(0);
    await composer.fill('附上数据来源和日期');
    await composer.press('Enter');
    await expect(shownMessages(page, '来源和日期附上了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(shownMessages(page, '附上数据来源')).toHaveCount(0);
    await expect(composer).toHaveValue('');
    expect(serverRuns()).toEqual([{ state: 'stopped' }]);
  });

  test('S7 finishes a move to the cloud after the application was closed during the upload, with the folder, and keeps what was being written', async () => {
    const page = await pairedDesktop(cloudTaskModel(SCRIPTS));
    const root = dataRoot!;
    const folder = makeFolder(root.rootDir, '周报', { '本周.md': '# 本周\n', '数据.csv': '1,2,3,4,5,6,7,8\n'.repeat(2_500_000) });
    await chooseComposerFolder(app!, page, folder);
    await sendMessage(page, '整理这周的周报');
    await expect(page.getByRole('main').getByText('周报的提纲列好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    const composer = page.locator('[data-chat-composer]');
    await composer.fill('还没写完的一句话');
    await server!.withUploadHalted(async () => {
      await page.getByRole('button', { name: '这台电脑', exact: true }).click();
      await page.getByRole('menuitem', { name: '交给云端继续' }).click();
    }, async () => {
      // Nothing can be sent while the conversation is on its way.
      await expect(page.getByText('此对话正在切换运行位置，或只能在云端运行。')).toBeVisible();
      await expect(composer).toHaveCount(0);
      await closeAbuElectron(app!);
      app = undefined;
    });
    const place = () => server!.query<{ location: string }>("SELECT location FROM conversations WHERE deleted_at IS NULL");
    expect(place().filter(({ location }) => location === 'cloud')).toEqual([]);

    const reopened = await openAbu(root);
    app = reopened.app;
    const next = reopened.page;
    const showSidebar = next.getByRole('button', { name: /^显示侧栏/ });
    if (await showSidebar.isVisible()) await showSidebar.click();
    await next.locator('[data-conversation-row]').filter({ hasText: '整理这周的周报' }).first().click();
    await expect(next.getByTestId('conversation-location-badge')).toHaveText('云端', { timeout: TASK_TIMEOUT });
    expect(place()).toEqual([{ location: 'cloud' }]);
    const sent = fs.readdirSync(path.join(server!.dataDir, 'workspaces'), { recursive: true, encoding: 'utf8' });
    expect(sent.filter(file => file.endsWith('本周.md'))).toHaveLength(1);
    await expect(next.locator('[data-chat-composer]')).toHaveValue('还没写完的一句话');
    expect(serverRuns()).toEqual([]);
    await saveEvidence(next, 's7-in-cloud-after-restart');

    // The conversation goes on there with the next message.
    await sendMessage(next, '再补一段总结');
    await expect(next.getByRole('main').getByText('总结补好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    expect(serverRuns()).toHaveLength(1);
  });

  test('S7 takes the full text of long results along in both directions', async () => {
    const long = (word: string) => ({ tool: 'run_command', input: { command: `seq -f "${word} line %.0f" 1 12000` } });
    // The middle of a long result is only in its file. `path` is the place in the order the conversation names the files.
    const middle = (index: number) => ({ tool: 'read_file', input: { path: index, offset: 5990, limit: 20 } });
    /** The results of all steps, as the model had them for its last reply. */
    let results: string[] = [];
    const page = await pairedDesktop(cloudTaskModel({
      在电脑上生成记录: [long('desk'), { reply: '第一份记录好了。' }],
      在云端读第一份: [middle(0), { reply: '第一份读到了。' }],
      在云端生成记录: [long('cloud'), { reply: '第二份记录好了。' }],
      回来读两份: [middle(0), middle(1), { reply: '两份都读到了。' }],
    }).map(answer => request => {
      const plan = answer(request);
      if (plan.kind === 'complete' && plan.responseText.endsWith('了。')) {
        results = conversationOf(request).flatMap(({ role, content }) => (role === 'tool' ? [JSON.stringify(content)] : []));
      }
      if (plan.kind !== 'tool-call' || plan.toolName !== 'read_file') return plan;
      const paths = [...new Set(Array.from(JSON.stringify(request.body).matchAll(/is saved at ([^"]+?\.txt)\./g), ([, file]) => file))];
      return { ...plan, arguments: { ...plan.arguments, path: paths[plan.arguments.path as number] } };
    }));
    const main = page.getByRole('main');
    const badge = page.getByTestId('conversation-location-badge');
    const say = async (text: string, reply: string) => {
      await sendMessage(page, text);
      await expect(main.getByText(reply)).toBeVisible({ timeout: TASK_TIMEOUT });
    };

    await say('在电脑上生成记录', '第一份记录好了。');
    expect(results).toEqual([expect.stringContaining('is saved at ')]);
    expect(results[0]).not.toContain('desk line 6000');
    await page.getByRole('button', { name: '这台电脑', exact: true }).click();
    await page.getByRole('menuitem', { name: '交给云端继续' }).click();
    await expect(badge).toHaveText('云端', { timeout: TASK_TIMEOUT });
    await say('在云端读第一份', '第一份读到了。');
    expect(results.at(-1)).toContain('desk line 6000');
    await say('在云端生成记录', '第二份记录好了。');
    await eventually(() => serverRuns().every(({ state }) => state === 'finished'), 'nothing runs on the server', TASK_TIMEOUT);
    const kept = fs.readdirSync(path.join(server!.dataDir, 'workspaces'), { recursive: true, encoding: 'utf8' });
    expect(kept.filter(file => file.includes('saved-results'))).toEqual([]);

    await page.getByRole('button', { name: '云端', exact: true }).click();
    await page.getByRole('menuitem', { name: '移回这台电脑' }).click();
    await expect(badge).toHaveText('这台电脑', { timeout: TASK_TIMEOUT });
    await say('回来读两份', '两份都读到了。');
    expect(results.slice(-2)).toEqual([expect.stringContaining('desk line 6000'), expect.stringContaining('cloud line 6000')]);
    await saveEvidence(page, 's7-long-results');
  });

  test('S7 finishes a move back after the application was closed, and brings the queued messages here with their files', async () => {
    const boundary = Promise.withResolvers<void>();
    const page = await pairedDesktop(cloudTaskModel(SCRIPTS).map(answer => request => {
      const plan = answer(request);
      if (plan.kind === 'complete' && plan.responseText === '总结补好了。') {
        return { ...plan, chunks: 1, afterChunk: () => boundary.promise };
      }
      return plan.kind === 'complete' && plan.responseText === '数字核对好了。' ? { kind: 'hold-open', partialText: '正在核对数字' } : plan;
    }));
    const root = dataRoot!;
    const files = { '数字.pdf': '%PDF-1.4\n%%EOF\n', '附表.pdf': '%PDF-1.4\n%2\n%%EOF\n' };
    const folder = makeFolder(root.rootDir, '附件', files);
    try {
      const main = page.getByRole('main');
      const composer = main.locator('[data-chat-composer]');
      await sendMessage(page, '整理这周的周报');
      await expect(main.getByText('周报的提纲列好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
      await page.getByRole('button', { name: '这台电脑', exact: true }).click();
      await page.getByRole('menuitem', { name: '交给云端继续' }).click();
      await expect(page.getByTestId('conversation-location-badge')).toHaveText('云端', { timeout: TASK_TIMEOUT });
      await eventually(() => serverRuns().every(({ state }) => state === 'finished'), 'nothing runs on the server', TASK_TIMEOUT);
      const before = serverRuns().length;
      await sendMessage(page, '再补一段总结');
      await eventually(() => serverRuns()[before]?.state === 'running', 'the message runs on the server', TASK_TIMEOUT);
      for (const [name, text] of [['数字.pdf', '核对附件里的数字'], ['附表.pdf', '再看一遍附表']]) {
        await answerOpenDialog(app!, [path.join(folder, name)]);
        await page.getByTestId('composer-plus').click();
        await page.getByTestId('composer-menu-add-file').click();
        await expect(page.locator('[data-chat-input-area]').getByText(name, { exact: true })).toBeVisible();
        await composer.fill(text);
        await composer.press('Enter');
        await expect(main.locator('[data-delivery]').filter({ hasText: text })).toHaveCount(1, { timeout: TASK_TIMEOUT });
      }
      await page.getByRole('button', { name: '云端', exact: true }).click();
      await page.getByRole('menuitem', { name: '移回这台电脑' }).click();
      await expect(page.getByTestId('handoff-waiting')).toContainText('做完这一步后移回这台电脑');
      await closeAbuElectron(app!);
      app = undefined;
      // The files the person picked are gone: only the server has them now.
      fs.rmSync(folder, { recursive: true });
    } finally {
      boundary.resolve();
    }
    const runs = serverRuns().length;
    await eventually(() => serverRuns()[runs - 1].state === 'finished', 'the step ends while the application is closed', TASK_TIMEOUT);

    const reopened = await openAbu(root);
    app = reopened.app;
    const next = reopened.page;
    const showSidebar = next.getByRole('button', { name: /^显示侧栏/ });
    if (await showSidebar.isVisible()) await showSidebar.click();
    await next.locator('[data-conversation-row]').filter({ hasText: '整理这周的周报' }).first().click();
    await expect(next.getByTestId('conversation-location-badge')).toHaveText('这台电脑', { timeout: TASK_TIMEOUT });
    await expect(shownMessages(next, '总结补好了。')).toHaveCount(1);

    // The first queued message runs here, with its file.
    await expect(next.getByRole('main').getByText('正在核对数字')).toBeVisible({ timeout: TASK_TIMEOUT });
    const request = JSON.stringify(mock!.requests.map(({ body }) => body).filter(body => JSON.stringify(body).includes('核对附件里的数字')).at(-1));
    const kept = /\[Attachment: `([^`]+数字\.pdf)`\]/u.exec(request)![1];
    expect(fs.readFileSync(kept, 'utf8')).toBe(files['数字.pdf']);
    expect(serverRuns()).toHaveLength(runs);

    // The one behind it goes back into the message field, with its file.
    const waiting = next.getByRole('main').locator('[data-delivery]');
    await expect(waiting).toHaveCount(1);
    await saveEvidence(next, 's7-moved-back-after-restart');
    await waiting.getByRole('button', { name: '放回输入框', exact: true }).click();
    await expect(next.locator('[data-chat-composer]')).toHaveValue('再看一遍附表');
    await expect(next.locator('[data-chat-input-area]').getByText('附表.pdf', { exact: true })).toBeVisible();
    await expect(waiting).toHaveCount(0);
  });

  test('S7 Given a move back that waits for a step, When the conversation is deleted, Then the step stops and nothing of it arrives here', async () => {
    const page = await pairedDesktop(cloudTaskModel(SCRIPTS).map(answer => request => {
      const plan = answer(request);
      return plan.kind === 'complete' && plan.responseText === '总结补好了。' ? { kind: 'hold-open', partialText: '正在补总结' } : plan;
    }));
    await sendMessage(page, '整理这周的周报');
    await expect(page.getByRole('main').getByText('周报的提纲列好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await page.getByRole('button', { name: '这台电脑', exact: true }).click();
    await page.getByRole('menuitem', { name: '交给云端继续' }).click();
    await expect(page.getByTestId('conversation-location-badge')).toHaveText('云端', { timeout: TASK_TIMEOUT });
    await sendMessage(page, '再补一段总结');
    await expect(page.getByRole('main').getByText('正在补总结')).toBeVisible({ timeout: TASK_TIMEOUT });
    await page.getByRole('button', { name: '云端', exact: true }).click();
    await page.getByRole('menuitem', { name: '移回这台电脑' }).click();
    await expect(page.getByTestId('handoff-waiting')).toContainText('做完这一步后移回这台电脑');

    const showSidebar = page.getByRole('button', { name: /^显示侧栏/ });
    if (await showSidebar.isVisible()) await showSidebar.click();
    const row = page.locator('[data-conversation-row]').filter({ hasText: '整理这周的周报' });
    await row.first().hover();
    await row.first().getByRole('button', { name: '更多操作' }).click();
    await page.getByRole('menuitem', { name: '删除对话' }).click();
    await pressWhenSettled(page.getByRole('alertdialog', { name: '删除这个对话？' }).getByRole('button', { name: '删除', exact: true }));

    await expect(row).toHaveCount(0, { timeout: TASK_TIMEOUT });
    expect(server!.query<{ location: string; deleted: number }>('SELECT location, deleted_at IS NOT NULL AS deleted FROM conversations'))
      .toEqual([{ location: 'cloud', deleted: 1 }]);
    await eventually(() => serverRuns().every(({ state }) => !['queued', 'running', 'waiting'].includes(state)), 'nothing runs on the server', TASK_TIMEOUT);
    await expect(page.getByRole('region', { name: '通知' }).getByText(/没有移回|已将对话移回/)).toHaveCount(0);
  });

  test('S7 Given a conversation of this computer handed to the cloud, When a message is sent, Then it runs on the server and shows once, and after 移回这台电脑 the next message runs here', async () => {
    const page = await pairedDesktop(cloudTaskModel(SCRIPTS));

    // Given a conversation that ran on this computer.
    await sendMessage(page, '整理这周的周报');
    await expect(page.getByRole('main').getByText('周报的提纲列好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    const tag = page.getByRole('button', { name: '这台电脑', exact: true });
    await expect(tag).toBeVisible();
    expect(serverRuns()).toEqual([]);

    // When it is handed to the cloud from its title tag.
    await tag.click();
    await page.getByRole('menuitem', { name: '交给云端继续' }).click();
    await expect(page.getByTestId('conversation-location-badge')).toHaveText('云端', { timeout: TASK_TIMEOUT });
    await expect(page.locator('[data-chat-composer]')).toBeVisible();
    await expect(cloudTaskStatus(page).getByText('已完成')).toHaveCount(0);
    // Its last turn had ended, so nothing runs there before the next message.
    expect(serverRuns()).toEqual([]);
    await saveEvidence(page, 's7-handed-off');

    // Then a message sent to it runs on the server, and it and the reply show once.
    await sendMessage(page, '再补一段总结');
    await eventually(() => serverRuns().length === 1 && serverRuns()[0].state === 'finished', 'the message runs on the server', TASK_TIMEOUT);
    await expect(page.getByRole('main').getByText('总结补好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(shownMessages(page, '再补一段总结')).toHaveCount(1);
    await expect(page.getByRole('main').getByText('总结补好了。')).toHaveCount(1);
    await expect(shownMessages(page, '整理这周的周报')).toHaveCount(1);
    await saveEvidence(page, 's7-cloud-reply');

    // When it moves back to this computer, Then the next message runs here and the status card is gone.
    await page.getByRole('button', { name: '云端', exact: true }).click();
    await page.getByRole('menuitem', { name: '移回这台电脑' }).click();
    await expect(page.getByTestId('conversation-location-badge')).toHaveText('这台电脑', { timeout: TASK_TIMEOUT });
    await expect(cloudTaskStatus(page)).toHaveCount(0);
    await sendMessage(page, '最后改一下标题');
    await expect(page.getByRole('main').getByText('标题改好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    expect(serverRuns()).toHaveLength(1);
    await expect(shownMessages(page, '再补一段总结')).toHaveCount(1);
    await saveEvidence(page, 's7-moved-back');
  });
});
