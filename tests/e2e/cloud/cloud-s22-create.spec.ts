/**
 * S22 在云端对话里创建技能、专家、专家团和定时任务, in the real Electron shell against a real server
 * (tests/e2e/cloud/cloudHelpers.ts): each one asks the person first, shows on its page of this
 * computer, and is there for the same task or the next message.
 */
import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import type { ElectronApplication, Page } from 'playwright';
import {
  closeAbuElectron,
  configureLocalMockProvider,
  createElectronDataRoot,
  pressWhenSettled,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from '../electronHelpers';
import { startOpenAiMock, type OpenAiMock } from '../openAiMock';
import {
  buildCloudServer,
  buildTaskImage,
  chooseRunLocation,
  closeSettings,
  CloudServer,
  cloudTaskModel,
  conversationOf,
  desktopLibraryDir,
  eventually,
  openAbu,
  openCloudSettings,
  pairAndCarry,
  requireDocker,
  saveEvidence,
  sendMessage,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27933;
const TASK_TIMEOUT = 90_000;
const SKILL = 'weekly-report';
const EXPERT = '周报专家';
const TEAM = '周报小队';
const SCHEDULE = '每周五写周报';
const CREATE = '建一套周报流程';
const USE = '照新技能写周报';
const DELEGATED = '试写本周的一段周报';

const SCRIPTS: Record<string, CloudStep[]> = {
  [CREATE]: [
    { tool: 'skill_manage', input: {
      action: 'create', name: SKILL, frontmatter: { description: '写每周周报' }, content: '周报分三段：完成、问题、计划。\n',
    } },
    { tool: 'save_agent', input: {
      name: EXPERT, content: `---\nname: ${EXPERT}\ndescription: 写每周周报\n---\n你负责写周报。\n`,
    } },
    { tool: 'manage_scheduled_task', input: {
      action: 'create', name: SCHEDULE, prompt: '写本周周报', frequency: 'weekly', day_of_week: 5, time_hour: 17, time_minute: 30,
    } },
    { tool: 'delegate_to_agent', input: { agent_name: EXPERT, task: DELEGATED } },
    { tool: 'save_team', input: { name: TEAM, leader: EXPERT, members: [EXPERT], description: '写周报' } },
    { reply: '周报流程建好了。' },
  ],
  [DELEGATED]: [{ reply: '本周完成了三件事。' }],
  [USE]: [
    { tool: 'use_skill', input: { skill_name: SKILL } },
    { reply: '周报按三段写好了。' },
  ],
};

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;
let mock: OpenAiMock | undefined;

/** The results of the tools the model received in the request that followed them. */
function toolResults(): string[] {
  return mock!.requests.flatMap((request) => {
    const last = conversationOf(request).at(-1);
    return last?.role === 'tool' ? [typeof last.content === 'string' ? last.content : JSON.stringify(last.content)] : [];
  });
}

/** Allows the step that names `subject`, which is not carried out before. */
async function allow(page: Page, subject: string): Promise<void> {
  const card = page.getByRole('group', { name: '等你确认' }).filter({ has: page.getByRole('button', { name: '拒绝', exact: true }) });
  await expect(card).toContainText(subject, { timeout: TASK_TIMEOUT });
  await saveEvidence(page, `s22-approve-${subject}`);
  await pressWhenSettled(card.getByRole('button', { name: '允许这一次', exact: true }));
}

async function showSidebar(page: Page): Promise<void> {
  const show = page.getByRole('button', { name: /^显示侧栏/ });
  if (await show.isVisible()) await show.click();
}

test.describe('S22 在云端对话里创建技能、专家、专家团和定时任务', () => {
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

  test('S22 Given a cloud conversation, When Abu makes a skill, an expert, a scheduled task and a team in it, Then each asks first, works at once and shows on its page of this computer', async () => {
    dataRoot = createElectronDataRoot();
    mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
    server = new CloudServer(dataRoot.rootDir, { port: PORT });
    await server.start();
    const opened = await openAbu(dataRoot);
    app = opened.app;
    const { page } = opened;
    await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });
    await pairAndCarry(page, server);
    // A team is saved on this computer, which takes the step while remote control is on.
    await openCloudSettings(page);
    const control = page.getByRole('switch', { name: '允许远程控制这台电脑' });
    if (await control.getAttribute('aria-checked') !== 'true') await control.click();
    await expect(control).toHaveAttribute('aria-checked', 'true');
    await closeSettings(page);

    const library = desktopLibraryDir(dataRoot);
    const skillFile = path.join(library, 'skills', SKILL, 'SKILL.md');
    const serverLibrary = path.join(server.dataDir, 'home', '.abu');
    await chooseRunLocation(page, '云端');
    await sendMessage(page, CREATE);

    await expect(page.getByRole('group', { name: '等你确认' }).first()).toBeVisible({ timeout: TASK_TIMEOUT });
    expect(fs.existsSync(path.join(serverLibrary, 'skills', SKILL))).toBe(false);
    await allow(page, SKILL);
    await allow(page, EXPERT);
    expect(server.query('SELECT id FROM schedules')).toEqual([]);
    await allow(page, 'manage_scheduled_task');
    await allow(page, TEAM);
    const transcript = page.locator('[data-chat-scroll-content]');
    await expect(transcript.getByText('周报流程建好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    expect(toolResults().some(result => result.includes('本周完成了三件事。'))).toBe(true);
    await eventually(() => fs.existsSync(skillFile), 'the new skill reaches this computer');
    expect(fs.readFileSync(skillFile, 'utf8')).toContain('周报分三段');
    expect(server.query("SELECT location, json_extract(definition, '$.name') AS name FROM schedules")).toEqual([{ location: 'cloud', name: SCHEDULE }]);
    await saveEvidence(page, 's22-created');

    await sendMessage(page, USE);
    await expect(transcript.getByText('周报按三段写好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    expect(toolResults().at(-1)).toContain('周报分三段');

    await showSidebar(page);
    const navigation = page.getByRole('navigation', { name: /^(Main navigation|主导航)$/ });
    await navigation.getByRole('button', { name: '自动化', exact: true }).click();
    await page.getByRole('button', { name: '定时任务', exact: true }).click();
    await expect(page.getByRole('main').getByText(SCHEDULE).first()).toBeVisible();
    await saveEvidence(page, 's22-schedules');

    await navigation.getByRole('button', { name: '扩展', exact: true }).click();
    await page.getByRole('button', { name: '技能', exact: true }).click();
    await page.getByTestId('extensions-source-mine').click();
    await expect(page.getByRole('button', { name: new RegExp(`^${SKILL} `) }).getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    await saveEvidence(page, 's22-skills');

    await page.getByTestId('sidebar-team').click();
    const tabs = page.getByTestId('top-tab-nav');
    await tabs.getByRole('button', { name: '专家', exact: true }).click();
    await page.getByTestId('team-source-mine').click();
    await expect(page.getByRole('main').getByText(EXPERT, { exact: true }).first()).toBeVisible();
    await saveEvidence(page, 's22-experts');
    await tabs.getByRole('button', { name: '专家团', exact: true }).click();
    await page.getByTestId('team-source-mine').click();
    await expect(page.getByTestId(`team-row-${TEAM}`)).toBeVisible();
    await saveEvidence(page, 's22-teams');
  });
});
