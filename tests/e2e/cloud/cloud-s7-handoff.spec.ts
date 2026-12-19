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

  test('S7 Given a conversation of this computer handed to the cloud, When a message is sent, Then it runs on the server and shows once, and after 移回这台电脑 the next message runs here', async () => {
    dataRoot = createElectronDataRoot();
    mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
    server = new CloudServer(dataRoot.rootDir, { port: PORT });
    await server.start();
    const opened = await openAbu(dataRoot);
    app = opened.app;
    const page = opened.page;
    await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
    await pairAndCarry(page, server);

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
