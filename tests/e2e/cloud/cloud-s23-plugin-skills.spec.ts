/**
 * S23 云端任务使用这台电脑的插件技能和共用技能, in the real Electron shell against a real server
 * (tests/e2e/cloud/cloudHelpers.ts): the skills of an installed plugin and of `~/.agents/skills`
 * work in a cloud task as on this computer, and each new task follows what changed here.
 */
import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import type { ElectronApplication, Page } from 'playwright';
import { closeAbuElectron, configureLocalMockProvider, createElectronDataRoot, removeElectronDataRoot, type ElectronDataRoot } from '../electronHelpers';
import { startOpenAiMock, type OpenAiMock } from '../openAiMock';
import {
  buildCloudServer,
  buildTaskImage,
  chooseRunLocation,
  CloudServer,
  cloudTaskModel,
  conversationOf,
  openAbu,
  pairAndCarry,
  requireDocker,
  saveEvidence,
  sendMessage,
  startNewTask,
  writeLibraryFile,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27934;
const TASK_TIMEOUT = 90_000;
const SHARED = 'meeting-notes';
const BROKEN = 'broken-notes';
const PLUGIN = 'office-tools';
const PLUGIN_SKILL = 'contract-check';

const BOTH = '用会议技能和合同技能';
const CHANGED = '再用一次会议技能';
const DISABLED = '停用以后用合同技能';

const skillStep = (name: string): CloudStep => ({ tool: 'use_skill', input: { skill_name: name } });

const SCRIPTS: Record<string, CloudStep[]> = {
  [BOTH]: [
    skillStep(SHARED),
    { tool: 'read_skill_file', input: { skill_name: SHARED, path: 'reference/format.md' } },
    skillStep(PLUGIN_SKILL),
    { reply: '两个技能都用上了。' },
  ],
  [CHANGED]: [skillStep(SHARED), { reply: '按新的写法整理好了。' }],
  [DISABLED]: [skillStep(PLUGIN_SKILL), { reply: '合同技能已经停用。' }],
};

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;
let mock: OpenAiMock | undefined;

/** What the tools of the task `marker` gave the model, in order. */
function toolResults(marker: string): string[] {
  const results = mock!.requests.map(conversationOf).filter(messages => JSON.stringify(messages).includes(marker))
    .map(messages => messages.filter(message => message.role === 'tool'));
  return (results.filter(items => items.length > 0).at(-1) ?? [])
    .map(({ content }) => (typeof content === 'string' ? content : JSON.stringify(content)));
}

const manifest = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name}\n---\n${body}\n`;

/** A market folder with one plugin, which brings one skill. */
function writeMarket(root: string): string {
  const market = path.join(root, 'market');
  writeLibraryFile(market, '.claude-plugin/marketplace.json', JSON.stringify({
    name: 'office-market', owner: { name: 'E2E' }, plugins: [{ name: PLUGIN, description: 'Office tools', source: `./plugins/${PLUGIN}` }],
  }));
  writeLibraryFile(market, `plugins/${PLUGIN}/.abu-plugin/plugin.json`, JSON.stringify({ name: PLUGIN, version: '1.0.0', description: 'Office tools' }));
  writeLibraryFile(market, `plugins/${PLUGIN}/skills/${PLUGIN_SKILL}/SKILL.md`, manifest(PLUGIN_SKILL, '逐条核对合同的付款日期。'));
  return market;
}

async function openPlugins(page: Page): Promise<void> {
  const show = page.getByRole('button', { name: /^显示侧栏/ });
  if (await show.isVisible()) await show.click();
  await page.getByRole('navigation', { name: /^(Main navigation|主导航)$/ }).getByRole('button', { name: '扩展', exact: true }).click();
  await page.getByRole('main').getByRole('button', { name: '插件', exact: true }).click();
}

async function runCloudTask(page: Page, message: string, reply: string): Promise<void> {
  await startNewTask(page);
  await chooseRunLocation(page, '云端');
  await sendMessage(page, message);
  await expect(page.locator('[data-chat-scroll-content]').getByText(reply)).toBeVisible({ timeout: TASK_TIMEOUT });
}

test.describe('S23 云端任务使用这台电脑的插件技能和共用技能', () => {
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

  test('S23 Given a plugin and shared skills on this computer, When tasks run in the cloud, Then they use both, follow a change and a disabled plugin, and one broken skill stops nothing', async () => {
    dataRoot = createElectronDataRoot();
    const sharedSkills = path.join(dataRoot.appDataDir, 'Home', '.agents', 'skills');
    writeLibraryFile(sharedSkills, `${SHARED}/SKILL.md`, manifest(SHARED, '先写结论，再写待办。'));
    writeLibraryFile(sharedSkills, `${SHARED}/reference/format.md`, '每条待办写明负责人。\n');
    writeLibraryFile(sharedSkills, `${BROKEN}/SKILL.md`, manifest(BROKEN, '这个技能带着一个链接。'));
    fs.symlinkSync(path.join(sharedSkills, SHARED, 'SKILL.md'), path.join(sharedSkills, BROKEN, 'link.md'));
    const market = writeMarket(dataRoot.rootDir);

    mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
    server = new CloudServer(dataRoot.rootDir, { port: PORT });
    await server.start();
    const opened = await openAbu(dataRoot);
    app = opened.app;
    const { page } = opened;
    await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
    await pairAndCarry(page, server);

    // The plugin is installed while the server is connected, so the next task has to bring its skill.
    await openPlugins(page);
    await page.getByTestId('plugin-create-trigger').click();
    await page.getByTestId('plugin-create-menu').getByRole('menuitem', { name: '添加市场', exact: true }).click();
    await page.getByTestId('plugin-marketplace-dir-input').fill(market);
    await page.getByTestId('plugin-marketplace-submit').click();
    const entry = page.getByTestId('plugin-marketplace-entry').filter({ hasText: PLUGIN }).first();
    await entry.getByRole('button', { name: `安装: ${PLUGIN}`, exact: true }).click();
    await page.getByTestId('plugin-install-confirm').click();
    await expect(entry.getByTestId('plugin-installed-badge')).toBeVisible({ timeout: 45_000 });

    await runCloudTask(page, BOTH, '两个技能都用上了。');
    const [shared, reference, plugin] = toolResults(BOTH);
    expect(shared).toContain('先写结论，再写待办。');
    expect(reference).toContain('每条待办写明负责人。');
    expect(plugin).toContain('逐条核对合同的付款日期。');
    await saveEvidence(page, 's23-both-skills');

    writeLibraryFile(sharedSkills, `${SHARED}/SKILL.md`, manifest(SHARED, '先写待办，再写结论。'));
    await runCloudTask(page, CHANGED, '按新的写法整理好了。');
    expect(toolResults(CHANGED)[0]).toContain('先写待办，再写结论。');

    await openPlugins(page);
    await page.getByTestId('extensions-source-mine').click();
    const master = page.getByTestId('plugin-mine-row').filter({ hasText: PLUGIN }).first().getByRole('switch');
    await master.click();
    await expect(master).toHaveAttribute('aria-checked', 'false');
    await runCloudTask(page, DISABLED, '合同技能已经停用。');
    expect(toolResults(DISABLED)[0]).toContain(`找不到技能“${PLUGIN_SKILL}”`);
    await saveEvidence(page, 's23-plugin-disabled');
  });
});
