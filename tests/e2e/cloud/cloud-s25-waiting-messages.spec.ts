/**
 * The messages that wait in a cloud conversation, in the real Electron shell against a real server
 * (tests/e2e/cloud/cloudHelpers.ts): after a stop one of them comes back into the message field with
 * its file and is sent again, and one whose run broke off says so and runs again only after the
 * person has confirmed it, also when it was edited and the application was restarted meanwhile.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import { closeAbuElectron, configureLocalMockProvider, createElectronDataRoot, pressWhenSettled, removeElectronDataRoot, type ElectronDataRoot } from '../electronHelpers';
import { startOpenAiMock, type OpenAiMock } from '../openAiMock';
import {
  answerOpenDialog,
  buildCloudServer,
  buildTaskImage,
  chooseRunLocation,
  CloudServer,
  cloudTaskModel,
  makeFolder,
  openAbu,
  pairAndCarry,
  requireDocker,
  saveEvidence,
  sendMessage,
  startNewTask,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27936;
const TASK_TIMEOUT = 90_000;
const MAY_HAVE_RUN = '这条可能已经执行过，结果没有写进对话。';

const SCRIPTS: Record<string, CloudStep[]> = {
  整理会议纪要: [{ reply: '纪要整理好了。' }],
  核对附件里的数字: [{ reply: '数字核对好了。' }],
  改一下纪要标题: [{ reply: '标题改好了。' }],
};

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;
let mock: OpenAiMock | undefined;

/** The messages in the conversation that read exactly `text`. */
function shownMessages(page: Page, text: string) {
  return page.getByRole('main').getByRole('paragraph').filter({ hasText: new RegExp(`^${text}$`) });
}

test.describe('S25 云端等待中的消息', () => {
  test.describe.configure({ timeout: 300_000 });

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

  test('S25 puts a waiting message back with its file, and runs one that broke off again only after a confirmation', async () => {
    dataRoot = createElectronDataRoot();
    // The first run gets no end from the model.
    mock = await startOpenAiMock(cloudTaskModel(SCRIPTS).map(answer => request => {
      const plan = answer(request);
      return plan.kind === 'complete' && plan.responseText === '纪要整理好了。' ? { kind: 'hold-open', partialText: '正在整理纪要' } : plan;
    }));
    server = new CloudServer(dataRoot.rootDir, { port: PORT });
    await server.start();
    const opened = await openAbu(dataRoot);
    app = opened.app;
    const page = opened.page;
    await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
    await pairAndCarry(page, server);

    const main = page.getByRole('main');
    const composer = page.locator('[data-chat-composer]');
    const queued = main.locator('[data-delivery]');
    const button = (name: string) => main.getByRole('button', { name, exact: true });
    await startNewTask(page);
    await chooseRunLocation(page, '云端');
    await sendMessage(page, '整理会议纪要');
    await expect(main.getByText('正在整理纪要')).toBeVisible({ timeout: TASK_TIMEOUT });

    const folder = makeFolder(dataRoot.rootDir, '附件', { '数字.pdf': '%PDF-1.4\n%%EOF\n' });
    await answerOpenDialog(app, [path.join(folder, '数字.pdf')]);
    await page.getByTestId('composer-plus').click();
    await page.getByTestId('composer-menu-add-file').click();
    const attached = page.locator('[data-chat-input-area]').getByText('数字.pdf', { exact: true });
    await expect(attached).toBeVisible();
    await composer.fill('核对附件里的数字');
    await composer.press('Enter');
    await expect(queued).toHaveCount(1, { timeout: TASK_TIMEOUT });
    await expect(attached).toHaveCount(0);
    await composer.fill('改一下纪要标题');
    await composer.press('Enter');
    await expect(queued).toHaveCount(2, { timeout: TASK_TIMEOUT });

    await button('停止').click();
    await expect(button('继续队列')).toBeEnabled({ timeout: TASK_TIMEOUT });
    await expect(button('放回输入框')).toHaveCount(2);
    await button('放回输入框').first().click();
    await expect(composer).toHaveValue('核对附件里的数字', { timeout: TASK_TIMEOUT });
    await expect(attached).toBeVisible();
    await expect(queued).toHaveCount(1);
    await saveEvidence(page, 's25-put-back');

    // What waits goes first, then the message that was sent again.
    const killed = server.killNextWorker();
    await composer.press('Enter');
    await killed;
    await expect(main.getByText(MAY_HAVE_RUN)).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(queued).toHaveCount(2);
    await saveEvidence(page, 's25-may-have-run');
    const killedNext = server.killNextWorker();
    await button('重新发送').click();
    await pressWhenSettled(page.getByRole('alertdialog').getByRole('button', { name: '再做一次', exact: true }));
    await killedNext;

    // The message with the file broke off this time. It is edited, over a restart, with the warning and the file.
    const broken = queued.filter({ hasText: '核对附件里的数字' });
    await expect(broken.getByRole('button', { name: '重新发送', exact: true })).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(main.getByText(MAY_HAVE_RUN)).toHaveCount(1);
    await broken.getByRole('button', { name: '放回输入框', exact: true }).click();
    await expect(composer).toHaveValue('核对附件里的数字', { timeout: TASK_TIMEOUT });
    await expect(page.getByRole('status').filter({ hasText: MAY_HAVE_RUN })).toBeVisible();
    // Nothing is left to decide about, so the queue goes on.
    await expect(shownMessages(page, '标题改好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(queued).toHaveCount(0);
    await composer.fill('核对附件里的数字，再写结论');
    await saveEvidence(page, 's25-edited-with-warning');
    await closeAbuElectron(app);
    app = undefined;
    fs.rmSync(path.join(folder, '数字.pdf'));
    const reopened = await openAbu(dataRoot);
    app = reopened.app;
    const next = reopened.page;
    const showSidebar = next.getByRole('button', { name: /^显示侧栏/ });
    if (await showSidebar.isVisible()) await showSidebar.click();
    await next.locator('[data-conversation-row]').filter({ hasText: '整理会议纪要' }).first().click();
    const field = next.locator('[data-chat-composer]');
    await expect(field).toHaveValue('核对附件里的数字，再写结论', { timeout: TASK_TIMEOUT });
    await expect(next.locator('[data-chat-input-area]').getByText('数字.pdf', { exact: true })).toBeVisible();
    await expect(next.getByRole('status').filter({ hasText: MAY_HAVE_RUN })).toBeVisible();
    await expect(shownMessages(next, '标题改好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await field.press('Enter');
    await pressWhenSettled(next.getByRole('alertdialog').getByRole('button', { name: '再做一次', exact: true }));

    await expect(shownMessages(next, '数字核对好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(next.getByRole('main').locator('[data-delivery]')).toHaveCount(0);
    await expect(next.getByText(MAY_HAVE_RUN)).toHaveCount(0);
    const asked = JSON.stringify(mock.requests.map(({ body }) => body));
    expect(asked).toMatch(/\.abu-attachments\/[^/]+\/数字\.pdf/);
    // The reply is on the page before the run has ended.
    await expect.poll(() => server.query<{ runs: number }>("SELECT COUNT(*) AS runs FROM runs WHERE state = 'finished'")).toEqual([{ runs: 2 }]);
  });
});
