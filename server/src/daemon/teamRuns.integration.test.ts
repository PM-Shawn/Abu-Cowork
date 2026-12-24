import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { RpcErrorCode, type TeamDefinition } from '@abu/protocol';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import type { ScheduledTask } from '@/types/schedule';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { MethodRouter } from '../link/session';
import { AutomationService } from '../scheduler/timer';
import { registerDevice } from '../store/devices';
import { getSetting } from '../store/settings';
import type { ModelCall } from '../worker/testing/fakeModelServer';
import { registerRunMethods } from './runs';
import { conversationTeamId, readTeam, registerTeamMethods, syncTeams } from './teams';
import { openFileSession, type FileSession } from './testing/fileServer';
import { runOf, startRunFixture, stateIs, until, type RunFixture } from './testing/runFixture';
import { createTasks, registerTaskMethods } from './workspaces';

// Cloud tasks and scheduled tasks that a team works on, with the real RunService and worker processes.

const scratch = path.join(process.cwd(), '.agent', 'team-run-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const team: TeamDefinition = {
  id: 'reports', name: 'Reports', leader: 'lead', members: ['reader', 'writer'], missingMembers: 0, requirePlanApproval: false,
};
const PLAN = { calls: [{ id: 'call-plan', name: 'report_plan', input: { steps: [
  { content: 'Read the figures', owner: 'reader' }, { content: 'Write the report', owner: 'writer' },
] } }] };
const task: ScheduledTask = {
  id: 'daily', name: 'Report', status: 'active', location: 'cloud', timezone: 'Asia/Shanghai', teamId: team.id,
  schedule: { frequency: 'daily', time: { hour: 9, minute: 0 } }, prompt: 'Report', createdAt: 1, updatedAt: 1, totalRuns: 0, runs: [],
};

let fixture: RunFixture;
let session: FileSession;
let automations: AutomationService | undefined;

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-03-05T00:59:30Z'));
  resetGoalDriverForTest();
});

afterEach(async () => {
  automations?.stop();
  automations = undefined;
  await session?.close();
  await fixture?.close();
  vi.useRealTimers();
});

const isTitle = (call: ModelCall) => JSON.stringify(call.messages).includes('<first_message>');
const taskCalls = () => fixture.model.calls.filter(call => !isTitle(call));

async function open(...answers: Array<string | typeof PLAN>) {
  let next = 0;
  fixture = await startRunFixture({ workerPath, scratch, answer: call => isTitle(call) ? 'Title' : answers[next++] });
  for (const name of ['lead', 'reader', 'writer']) {
    const directory = path.join(fixture.store.dataDir, 'home', '.abu', 'agents', name);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'AGENT.md'), `---\nname: ${name}\ndescription: Works as ${name}\n---\nBody of ${name}.`);
  }
  const router = new MethodRouter();
  registerRunMethods(router, () => fixture.service);
  registerTaskMethods(router, createTasks(fixture.store, () => fixture.service));
  registerTeamMethods(router, fixture.store);
  session = await openFileSession(fixture.store, { router, events: fixture.events });
  await sync(team);
}

const sync = (...teams: TeamDefinition[]) => session.client.call('teams.sync', { teams, clientRequestId: randomUUID() });
const send = (message: string) => session.client.call('tasks.send', { conversationId: 'a', message, clientRequestId: randomUUID() });
const configure = (teamId: string | null) => session.client.call('tasks.configure', {
  conversationId: 'a', dataEpoch: getSetting(fixture.store, 'dataEpoch')!, clientRequestId: randomUUID(), teamId,
});
const settled = () => until(fixture, stateIs(fixture, 'a', 'finished', 'failed', 'waiting'));
const settingsEvents = () => fixture.published.filter(event => event.type === 'conversation.settings').map(event => event.payload);
const published = (type: string) => fixture.published.filter(event => event.type === type).map(event => event.payload);
/** The start of the request, which tells whose turn it is. */
const system = (index: number) => JSON.stringify(taskCalls()[index].messages[0]);

function openConversation() {
  fixture.createConversation('a');
  fixture.store.db.exec("UPDATE conversations SET status = 'finished'");
}

it('starts the next message with the team the person picked, and without one once it is taken off', async () => {
  await open('Done.', 'Done again.');
  openConversation();
  await configure(team.id);
  expect(settingsEvents().at(-1)).toMatchObject({ conversationId: 'a', team: { id: 'reports', name: 'Reports' } });
  await send('Write the report');
  await settled();
  expect(runOf(fixture, 'a')).toMatchObject({ state: 'finished', error: null });
  expect(system(0)).toContain('### Team: Reports');
  expect(system(0)).toContain('Body of lead.');
  await configure(null);
  expect(settingsEvents().at(-1)).not.toHaveProperty('team');
  await send('Now you');
  await until(fixture, () => taskCalls().length === 2 && stateIs(fixture, 'a', 'finished', 'failed')());
  expect(system(1)).not.toContain('### Team');
}, 60_000);

it('works with the team as the computer that sent the message has it', async () => {
  await open('Done.');
  const { deviceId } = registerDevice(fixture.store, { publicKey: 'laptop', name: 'Laptop', type: 'desktop', appVersion: '1.0.0', protocolVersion: 1 });
  syncTeams(fixture.store, deviceId, [{ ...team, name: 'Short reports', members: [] }]);
  openConversation();
  await configure(team.id);
  await send('Write the report');
  await settled();
  expect(system(0)).toContain('### Team: Reports');
}, 60_000);

it('refuses a team it does not have and keeps the one of the conversation', async () => {
  await open();
  openConversation();
  await configure(team.id);
  await expect(configure('gone')).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  expect(conversationTeamId(fixture.store, 'a')).toBe('reports');
  expect(settingsEvents()).toHaveLength(1);
});

it('keeps the split of a run for the next request of the team', async () => {
  await open(PLAN, 'Done.', 'Done again.');
  openConversation();
  await configure(team.id);
  await send('Write the weekly report');
  await settled();
  expect(runOf(fixture, 'a')).toMatchObject({ state: 'finished', error: null });
  await until(fixture, () => readTeam(fixture.store, team.id)?.lastPlan !== undefined);
  const plan = { request: 'Write the weekly report', steps: ['Read the figures @reader', 'Write the report @writer'], savedAt: expect.any(Number) };
  expect(readTeam(fixture.store, team.id)?.lastPlan).toEqual(plan);
  expect(await sync(team)).toEqual({ lastPlans: [{ teamId: 'reports', plan }] });
  await send('Again');
  await until(fixture, () => taskCalls().length === 3 && stateIs(fixture, 'a', 'finished', 'failed')());
  expect(system(2)).toContain('Read the figures @reader');
}, 60_000);

it('fails a message whose team is gone, says so, and asks no model', async () => {
  await open();
  openConversation();
  await configure(team.id);
  await sync();
  await send('Write the report');
  await settled();
  expect(runOf(fixture, 'a')).toMatchObject({ state: 'failed', error: 'teamUnavailable' });
  expect(taskCalls()).toEqual([]);
}, 60_000);

it('fails a message whose leader is no expert of the library', async () => {
  await open();
  await sync({ ...team, leader: 'gone' });
  openConversation();
  await configure(team.id);
  await send('Write the report');
  await settled();
  expect(runOf(fixture, 'a')).toMatchObject({ state: 'failed', error: 'teamUnavailable' });
  expect(taskCalls()).toEqual([]);
}, 60_000);

it('runs a schedule with its team, and says that a team which confirms its split first was not asked', async () => {
  await open('Report written.');
  await sync({ ...team, requirePlanApproval: true });
  automations = new AutomationService(fixture.store, fixture.service, () => fixture.events);
  automations.schedules.upsert(task);
  automations.start();
  await vi.advanceTimersByTimeAsync(30_000);
  await until(fixture, () => ['completed', 'error'].includes(automations!.schedules.require(task.id).runs[0]?.status ?? 'running'));
  const [run] = automations.schedules.require(task.id).runs;
  expect(run.status).toBe('completed');
  expect(conversationTeamId(fixture.store, run.conversationId)).toBe('reports');
  expect(system(0)).toContain('### Team: Reports');
  await until(fixture, () => published('notification').length > 0);
  expect(published('notification')).toEqual([expect.objectContaining({ kind: 'scheduleDone', text: expect.stringMatching(/Report.*Reports/) })]);
}, 60_000);

it('records the occurrences of a schedule whose team is gone, and pauses it with the second', async () => {
  await open();
  await sync();
  automations = new AutomationService(fixture.store, fixture.service, () => fixture.events);
  automations.schedules.upsert(task);
  automations.start();
  await vi.advanceTimersByTimeAsync(30_000);
  vi.setSystemTime(new Date('2026-03-06T00:59:45Z'));
  await vi.advanceTimersByTimeAsync(30_000);
  const failure = { kind: 'schedule', automationId: 'daily', name: 'Report', reason: 'teamUnavailable' };
  expect(published('automation.failed')).toEqual([failure, { ...failure, paused: true }]);
  const stored = automations.schedules.require(task.id);
  expect(stored).toMatchObject({ status: 'paused', teamId: 'reports' });
  expect(stored.runs).toEqual([expect.objectContaining({ status: 'error', error: 'teamUnavailable', conversationId: '' }),
    expect.objectContaining({ status: 'error', error: 'teamUnavailable', conversationId: '' })]);
  expect(fixture.store.db.prepare('SELECT count(*) AS count FROM conversations').get()).toEqual({ count: 0 });
}, 60_000);
