/**
 * S24 专家团在云端工作, in the real Electron shell against a real server
 * (tests/e2e/cloud/cloudHelpers.ts): the team picked in the composer or in a scheduled task does
 * the work on the server, and stays with the conversation when it moves.
 */
import { expect, test } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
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
import { startOpenAiMock, type MockRequest, type OpenAiMock } from '../openAiMock';
import { persistedStoreVersion } from '../storeVersions';
import {
  buildCloudServer,
  buildTaskImage,
  chooseRunLocation,
  CloudServer,
  cloudTaskFinished,
  cloudTaskModel,
  conversationOf,
  eventually,
  openAbu,
  pairAndCarry,
  patchPersistedStores,
  requireDocker,
  saveEvidence,
  sendMessage,
  type CloudStep,
} from './cloudHelpers';

const PORT = 27935;
const TASK_TIMEOUT = 90_000;
const LEADER = '产品经理';
const ANALYST = '高级开发工程师';
const WRITER = '网页设计师';
const TEAM = { id: 'team-report', name: '周报专家团' };
const STRICT = { id: 'team-strict', name: '先确认专家团' };
const LEADERLESS = { id: 'team-leaderless', name: '缺队长专家团' };
const SCHEDULE = '每日小结';

const REPORT = '准备这周的周报';
const FIGURES = '核对一遍数据';
const DRAFT = '写出正文';
const COMMAND = 'rm -f 旧数据.txt';
const HERE = '列出周报提纲';
const IN_CLOUD = '补上一段总结';
const BACK_HERE = '最后换个标题';
const DAILY = '写今天的小结';
const CHECKED = '检查完再发出去';
const SLOW = '跑一遍完整检查';

const delegate = (agent: string, task: string): CloudStep => ({ tool: 'delegate_to_agent', input: { agent_name: agent, task } });

const SCRIPTS: Record<string, CloudStep[]> = {
  [REPORT]: [
    delegate(WRITER, DRAFT),
    { tool: 'report_plan', input: { steps: [{ content: '核对数据', owner: ANALYST }, { content: '写正文', owner: WRITER }] } },
    delegate(ANALYST, FIGURES),
    delegate(WRITER, DRAFT),
    { reply: '周报准备好了。' },
  ],
  [FIGURES]: [{ tool: 'run_command', input: { command: COMMAND } }, { reply: '数据没有问题。' }],
  [DRAFT]: [{ reply: '正文写好了。' }],
  [HERE]: [{ reply: '提纲列好了。' }],
  [IN_CLOUD]: [{ reply: '总结补上了。' }],
  [BACK_HERE]: [{ reply: '标题换好了。' }],
  [DAILY]: [delegate(WRITER, DRAFT), { reply: '小结写好了。' }],
  [CHECKED]: [delegate(ANALYST, SLOW), delegate(ANALYST, FIGURES), delegate(WRITER, DRAFT), { reply: '已经发出去了。' }],
  [SLOW]: [{ tool: 'run_command', input: { command: 'sleep 150' } }, { reply: '检查跑完了。' }],
};

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let server: CloudServer | undefined;
let mock: OpenAiMock | undefined;

const team = (identity: { id: string; name: string }, extra: Record<string, unknown> = {}) => ({
  ...identity,
  leaderRoleId: `builtin:${LEADER}`,
  memberRoleIds: [LEADER, ANALYST, WRITER].map(name => `builtin:${name}`),
  createdAt: 1,
  ...extra,
});

/** Abu with the three teams, paired with a new server. */
async function pairedDesktop(): Promise<Page> {
  dataRoot = createElectronDataRoot();
  mock = await startOpenAiMock(cloudTaskModel(SCRIPTS));
  server = new CloudServer(dataRoot.rootDir, { port: PORT });
  await server.start();
  const opened = await openAbu(dataRoot);
  app = opened.app;
  const { page } = opened;
  await configureLocalMockProvider(page, mock.baseUrl, { supportsTools: true, permissionMode: 'standard' });
  await patchPersistedStores(page, { 'abu-team': {
    state: { teams: [team(TEAM), team(STRICT, { requirePlanApproval: true }), team(LEADERLESS, { leaderRoleId: 'role-gone' })] },
    created: persistedStoreVersion('abu-team'),
  } });
  await pairAndCarry(page, server);
  return page;
}

async function pickTeam(page: Page, name: string): Promise<void> {
  await page.getByTestId('composer-plus').click();
  await page.getByTestId('composer-menu-team').click();
  await page.getByRole('option', { name: new RegExp(name) }).click();
  await expect(page.getByTestId('composer-team-chip')).toContainText(name);
}

/** The requests of the runs that answer the message `text`. */
function requestsFor(text: string): MockRequest[] {
  return mock!.requests.filter((request) => {
    const asked = conversationOf(request).filter(message => message.role === 'user').at(-1);
    return request.purpose === 'task' && JSON.stringify(asked?.content ?? '').includes(text)
      && !!(request.body as { tools?: unknown[] }).tools?.length;
  });
}

/** Every request for `text` was made by the leader of `name`, and there is one. */
function expectLedBy(text: string, name: string): void {
  const requests = requestsFor(text);
  expect(requests.length).toBeGreaterThan(0);
  for (const { body } of requests) expect(JSON.stringify(body)).toContain(`### Team: ${name}`);
}

function transcript(page: Page) {
  return page.locator('[data-chat-scroll-content]');
}

test.describe('S24 专家团在云端工作', () => {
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

  test('S24 Given a team that confirms its split first, When it gets a cloud task, Then no member starts before the answer, and a command of a member waits for its approval', async () => {
    const page = await pairedDesktop();
    await chooseRunLocation(page, '云端');
    await pickTeam(page, STRICT.name);
    await sendMessage(page, REPORT);

    const split = page.getByRole('group', { name: /批准后开始派活/ });
    await expect(split).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(split).toContainText('核对数据');
    expect(requestsFor(DRAFT)).toEqual([]);
    expect(requestsFor(FIGURES)).toEqual([]);
    await saveEvidence(page, 's24-split');
    await pressWhenSettled(split.getByRole('button', { name: /批准，开始派活/ }).first());
    await pressWhenSettled(split.getByRole('button', { name: /^(提交|确认执行)$/ }));

    const approval = page.locator('[data-approval-card]');
    await expect(approval).toContainText(COMMAND, { timeout: TASK_TIMEOUT });
    expect(requestsFor(DRAFT)).toEqual([]);
    await saveEvidence(page, 's24-member-approval');
    await pressWhenSettled(approval.getByRole('button', { name: '允许这一次', exact: true }));

    await expect(transcript(page).getByText('周报准备好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await cloudTaskFinished(server!, REPORT);
    expectLedBy(REPORT, STRICT.name);
    expect(requestsFor(FIGURES)).toHaveLength(2);
    expect(requestsFor(DRAFT)).toHaveLength(1);
    expect(server!.query('SELECT state FROM approvals')).toEqual([{ state: 'allowed' }]);

    const bar = page.getByTestId('team-member-bar');
    for (const member of [ANALYST, WRITER]) {
      await expect(bar.getByRole('button', { name: member })).toHaveAttribute('data-status', 'completed');
    }
    await bar.getByRole('button', { name: LEADER }).click();
    const row = page.getByTestId('team-tab').getByTestId('team-member-row').filter({ hasText: ANALYST });
    await expect(row).toContainText('派活 1 次');
    await saveEvidence(page, 's24-team-done');
  });

  test('S24 Given a member at work in the cloud, When only that member is stopped, while it works or waits for an approval, Then the task goes on with the others', async () => {
    const page = await pairedDesktop();
    await chooseRunLocation(page, '云端');
    await pickTeam(page, TEAM.name);
    await sendMessage(page, CHECKED);

    const bar = page.getByTestId('team-member-bar');
    await expect(bar.getByRole('button', { name: ANALYST, exact: true })).toHaveAttribute('data-status', 'running', { timeout: TASK_TIMEOUT });
    await bar.getByRole('button', { name: LEADER }).click();
    const stop = page.getByTestId('team-tab').getByRole('button', { name: `停止 ${ANALYST} 这次的活`, exact: true });
    await expect(stop).toHaveCount(1);
    await eventually(() => requestsFor(SLOW).length === 1, 'the member asks for its first step', TASK_TIMEOUT);
    await saveEvidence(page, 's24-member-stop');
    await stop.click();

    // The leader goes on, and its next hand-off waits for an approval.
    const approval = page.locator('[data-approval-card]');
    await expect(approval).toContainText(COMMAND, { timeout: TASK_TIMEOUT });
    expect(requestsFor(SLOW)).toHaveLength(1);
    await expect(stop).toHaveCount(1);
    await stop.click();
    await expect(approval).toHaveCount(0, { timeout: TASK_TIMEOUT });

    await expect(transcript(page).getByText('已经发出去了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await cloudTaskFinished(server!, CHECKED);
    await expect(stop).toHaveCount(0);
    expect(requestsFor(FIGURES)).toHaveLength(1);
    expect(requestsFor(DRAFT)).toHaveLength(1);
    expect(server!.query('SELECT state FROM approvals')).toEqual([{ state: 'denied' }]);
    await expect(bar.getByRole('button', { name: WRITER })).toHaveAttribute('data-status', 'completed');
  });

  test('S24 Given a team conversation of this computer, When it goes to the cloud and comes back, Then the same team answers each message', async () => {
    const page = await pairedDesktop();
    await chooseRunLocation(page, '这台电脑');
    await pickTeam(page, TEAM.name);
    await sendMessage(page, HERE);
    await expect(transcript(page).getByText('提纲列好了。')).toBeVisible({ timeout: TASK_TIMEOUT });

    const badge = page.getByTestId('conversation-location-badge');
    await page.getByRole('button', { name: '这台电脑', exact: true }).click();
    await page.getByRole('menuitem', { name: '交给云端继续' }).click();
    await expect(badge).toHaveText('云端', { timeout: TASK_TIMEOUT });
    expect(server!.query('SELECT id FROM runs')).toEqual([]);
    expect(server!.query('SELECT team_id FROM conversations')).toEqual([{ team_id: TEAM.id }]);
    await sendMessage(page, IN_CLOUD);
    await expect(transcript(page).getByText('总结补上了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    await expect(page.getByTestId('composer-team-chip')).toContainText(TEAM.name);
    await eventually(() => server!.query("SELECT id FROM runs WHERE state = 'finished'").length === 1, 'the message finishes on the server', TASK_TIMEOUT);
    await saveEvidence(page, 's24-in-cloud');

    await page.getByRole('button', { name: '云端', exact: true }).click();
    await page.getByRole('menuitem', { name: '移回这台电脑' }).click();
    await expect(badge).toHaveText('这台电脑', { timeout: TASK_TIMEOUT });
    await sendMessage(page, BACK_HERE);
    await expect(transcript(page).getByText('标题换好了。')).toBeVisible({ timeout: TASK_TIMEOUT });
    expect(server!.query('SELECT id FROM runs')).toHaveLength(1);
    for (const text of [HERE, IN_CLOUD, BACK_HERE]) expectLedBy(text, TEAM.name);
    await saveEvidence(page, 's24-back-here');
  });

  test('S24 Given a scheduled task for a team, When its time comes in the cloud, Then that team does it', async () => {
    const page = await pairedDesktop();
    await page.getByRole('navigation', { name: /^(Main navigation|主导航)$/ }).getByRole('button', { name: '自动化', exact: true }).click();
    await page.getByRole('button', { name: '定时任务', exact: true }).click();
    await page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }).click();
    const editor = page.getByRole('dialog', { name: '新建任务' });
    await expect(editor.getByRole('combobox', { name: '在哪里运行' })).toHaveText('云端');
    await editor.getByLabel('任务名称', { exact: true }).fill(SCHEDULE);
    await editor.getByLabel('任务指令', { exact: true }).fill(DAILY);
    await editor.getByTestId('schedule-team-select').getByRole('combobox').click();
    await page.getByRole('option', { name: new RegExp(TEAM.name) }).click();
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(editor).toBeHidden();
    await eventually(() => server!.query('SELECT id FROM schedules').length === 1, 'the server has the scheduled task');

    const db = new DatabaseSync(path.join(server!.dataDir, 'abu.db'));
    try {
      const { due } = db.prepare("SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) - 1000 AS due").get() as { due: number };
      db.prepare("UPDATE schedules SET next_run_at = ?, definition = json_set(definition, '$.nextRunAt', ?)").run(due, due);
    } finally {
      db.close();
    }
    await eventually(() => server!.query<{ outcome: string }>('SELECT outcome FROM schedule_runs')[0]?.outcome === 'completed',
      'the scheduled task finishes on the server', TASK_TIMEOUT);
    expect(server!.query('SELECT team_id FROM conversations')).toEqual([{ team_id: TEAM.id }]);
    expectLedBy(DAILY, TEAM.name);
    expect(requestsFor(DRAFT)).toHaveLength(1);
  });

  test('S24 Given a team that cannot work in the cloud, When a message is sent to it there, Then the reason shows and the message stays in the composer', async () => {
    const page = await pairedDesktop();
    await chooseRunLocation(page, '云端');
    await pickTeam(page, LEADERLESS.name);
    await sendMessage(page, REPORT);

    await expect(page.getByRole('region', { name: '通知' })).toContainText('找不到这个专家团的队长');
    await expect(page.locator('[data-chat-composer]')).toHaveValue(REPORT);
    await expect(page.getByTestId('composer-team-chip')).toContainText(LEADERLESS.name);
    expect(server!.query('SELECT id FROM conversations')).toEqual([]);
    await saveEvidence(page, 's24-refused');
  });
});
