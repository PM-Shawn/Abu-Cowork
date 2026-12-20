import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import { closeAbuElectron, configureLocalMockProvider, createElectronDataRoot, removeElectronDataRoot } from '../electronHelpers';
import { startOpenAiMock } from '../openAiMock';
import {
  buildCloudServer, buildTaskImage, chooseComposerFolder, chooseRunLocation, CloudServer, cloudTaskFinished,
  cloudTaskModel, makeFolder, openAbu, pairAndCarry, requireDocker, sendMessage, startNewTask,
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
