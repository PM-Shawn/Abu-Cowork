/**
 * S7 交给云端继续 and 移回这台电脑, in the real Electron shell against a real server
 * (tests/e2e/cloud/cloudHelpers.ts): a conversation that ran on this computer is handed to the
 * cloud from its title tag, a message sent to it then runs on the server and shows in the
 * conversation once, and after 移回这台电脑 the next message runs on this computer again.
 */
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import { closeAbuElectron, configureLocalMockProvider, createElectronDataRoot, removeElectronDataRoot, type ElectronDataRoot } from '../electronHelpers';
import { startOpenAiMock, type OpenAiMock } from '../openAiMock';
import {
  buildCloudServer,
  buildTaskImage,
  CloudServer,
  cloudTaskModel,
  cloudTaskStatus,
  eventually,
  openAbu,
  pairAndCarry,
  requireDocker,
  saveEvidence,
  sendMessage,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27883;
const TASK_TIMEOUT = 90_000;
const HANDED_OFF = '已交给云端，可以合上电脑了';

const SCRIPTS: Record<string, CloudStep[]> = {
  整理这周的周报: [{ reply: '周报的提纲列好了。' }],
  再补一段总结: [{ reply: '总结补好了。' }],
  最后改一下标题: [{ reply: '标题改好了。' }],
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

  test('S7 keeps the second queued message paused after stopping the first in the cloud and resumes it on this computer', async () => {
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
    try {
      await sendMessage(page, '整理这周的周报');
      await expect(main.getByText('周报的提纲列好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
      const composer = main.locator('[data-chat-composer]');
      for (const text of ['再补一段总结', '最后改一下标题']) {
        await composer.fill(text);
        await composer.press('Enter');
        await expect(queued.getByText(text, { exact: true })).toBeVisible();
      }
      await expect(queued).toHaveText(['下一步加入再补一段总结', '下一步加入最后改一下标题']);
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
    await expect(queued).toHaveText(['已暂停最后改一下标题']);
    await expect(resume).toHaveCount(0);
    await page.getByRole('button', { name: '云端', exact: true }).click();
    await page.getByRole('menuitem', { name: '移回这台电脑' }).click();
    await expect(badge).toHaveText('这台电脑', { timeout: TASK_TIMEOUT });
    await expect(queued).toHaveText(['已暂停最后改一下标题']);
    await expect(shownMessages(page, '最后改一下标题')).toHaveCount(0);
    await resume.click();
    await expect(shownMessages(page, '标题改好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(shownMessages(page, '最后改一下标题')).toHaveCount(1);
    await expect(queued).toHaveCount(0);
    expect(serverRuns()).toEqual([{ state: 'stopped' }]);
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
    await expect(page.getByRole('region', { name: '通知' }).getByText(HANDED_OFF)).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(page.getByTestId('conversation-location-badge')).toHaveText('云端');
    await eventually(() => serverRuns().length === 1 && serverRuns()[0].state === 'finished', 'the run that continues the conversation finishes on the server', TASK_TIMEOUT);
    await expect(cloudTaskStatus(page).getByText('已完成')).toBeVisible({ timeout: TASK_TIMEOUT });
    await saveEvidence(page, 's7-handed-off');

    // Then a message sent to it runs on the server, and it and the reply show once.
    await sendMessage(page, '再补一段总结');
    await eventually(() => serverRuns().length === 2 && serverRuns()[1].state === 'finished', 'the message runs on the server', TASK_TIMEOUT);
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
    expect(serverRuns()).toHaveLength(2);
    await expect(shownMessages(page, '再补一段总结')).toHaveCount(1);
    await saveEvidence(page, 's7-moved-back');
  });
});
