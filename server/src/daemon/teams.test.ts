import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { methods, RpcErrorCode, type TeamDefinition } from '@abu/protocol';
import createRequest from '../../../protocol/fixtures/v1/tasks.create.request.json';
import { MethodRouter, type MethodContext } from '../link/session';
import { removeDevices } from '../store/devices';
import { testStore } from '../testing/fixtures';
import { addInput } from './inputs';
import type { EnqueueRequest, RunService } from './runs';
import { openFileSession, type FileSession } from './testing/fileServer';
import { newTaskIds } from './testing/requests';
import { conversationTeamId, readTeam, registerTeamMethods, saveTeamPlan } from './teams';
import { registerMirrorMethods } from './mirrors';
import { createTasks, registerTaskMethods } from './workspaces';

const reports: TeamDefinition = {
  id: 'reports', name: 'Reports', leader: 'lead', members: ['reader', 'writer'], missingMembers: 0, requirePlanApproval: false,
};
const review: TeamDefinition = { ...reports, id: 'review', name: 'Review', members: [] };
const plan = (request: string, savedAt: number) => ({ request, steps: ['Read the figures @reader'], savedAt });

describe('the teams of the computers', () => {
  let fixture: ReturnType<typeof testStore>;
  let router: MethodRouter;
  let office: FileSession;
  let laptop: FileSession;

  beforeEach(async () => {
    fixture = testStore();
    router = new MethodRouter();
    const runs = { enqueue: ({ conversationId, source, hidden, message, queuedInput, broughtBy }: EnqueueRequest) => {
      addInput(fixture.store, conversationId, { messageId: queuedInput!.id, source, hidden, content: message, timestamp: queuedInput!.timestamp, broughtBy });
      return 'run-1';
    } } as unknown as RunService;
    registerTeamMethods(router, fixture.store);
    registerTaskMethods(router, createTasks(fixture.store, () => runs));
    office = await openFileSession(fixture.store, { router });
    laptop = await openFileSession(fixture.store, { router, name: 'Laptop' });
  });

  afterEach(async () => {
    await office.close();
    await laptop.close();
    fixture.dispose();
  });

  const sync = (session: FileSession, ...teams: TeamDefinition[]) => session.client.call('teams.sync', { teams, clientRequestId: randomUUID() });
  const served = async (teamId: string) => (await office.client.call('teams.get', { teamId })).team;
  /** A task whose first run has ended. */
  async function create(teamId?: string) {
    const created = await office.client.call('tasks.create', methods['tasks.create'].params.parse({
      ...createRequest.params, workspace: { kind: 'empty' }, origin: { deviceId: office.device.deviceId }, ...newTaskIds(), teamId,
    }));
    fixture.store.db.exec("UPDATE conversations SET status = 'finished'");
    return created;
  }
  const listed = async (id: string) => (await office.client.call('conversations.list', {})).items.find(item => item.id === id)!;

  it('replaces the list of one computer and leaves the teams of the others', async () => {
    await sync(office, reports);
    await sync(laptop, review);
    expect(await sync(office, { ...reports, name: 'Weekly reports' })).toEqual({ lastPlans: [] });
    expect(await served('reports')).toEqual({ ...reports, name: 'Weekly reports' });
    await sync(office);
    expect(await served('reports')).toBeNull();
    expect(await served('review')).toEqual(review);
  });

  it.each(['office', 'laptop'] as const)('keeps a team of two computers when it leaves the %s', async (leaves) => {
    const sessions = { office, laptop };
    await sync(office, reports);
    await sync(laptop, reports);
    await sync(sessions[leaves]);
    expect(await served('reports')).toEqual(reports);
    await sync(sessions[leaves === 'office' ? 'laptop' : 'office']);
    expect(await served('reports')).toBeNull();
  });

  it('gives each computer its own version of a team, and the one changed last to the others', async () => {
    const short = { ...reports, members: ['reader'] };
    const version = (deviceId?: string) => readTeam(fixture.store, 'reports', deviceId);
    await sync(office, reports);
    fixture.clock.advance(1);
    await sync(laptop, short);
    expect(version(office.device.deviceId)).toEqual(reports);
    expect(version(laptop.device.deviceId)).toEqual(short);
    expect(version()).toEqual(short);
    expect(version('unknown')).toEqual(short);
    fixture.clock.advance(1);
    // The same list again, with a later split, changes nothing about the team.
    await sync(office, { ...reports, lastPlan: plan('Monday', 1) });
    expect(version()).toEqual(short);
    fixture.clock.advance(1);
    await sync(office, { ...reports, leaderNote: 'Be brief' });
    expect(version()).toMatchObject({ leaderNote: 'Be brief' });
  });

  it('keeps the teams of a removed computer until another one sends them', async () => {
    await sync(laptop, reports);
    removeDevices(fixture.store, [laptop.device.deviceId]);
    expect(await served('reports')).toEqual(reports);
    await sync(office, review);
    expect(await served('reports')).toEqual(reports);
    await sync(office, reports);
    await sync(office);
    expect(await served('reports')).toBeNull();
  });

  it('gives the split of a run to every computer that has the team', async () => {
    await sync(office, reports);
    await sync(laptop, { ...reports, members: ['reader'] });
    saveTeamPlan(fixture.store, 'reports', plan('Tuesday', 2));
    for (const session of [office, laptop]) {
      expect(readTeam(fixture.store, 'reports', session.device.deviceId)?.lastPlan).toEqual(plan('Tuesday', 2));
      expect(await sync(session, reports)).toEqual({ lastPlans: [{ teamId: 'reports', plan: plan('Tuesday', 2) }] });
    }
  });

  it('answers with the splits that are newer on the server and takes the newer ones of the computer', async () => {
    await sync(office, { ...reports, lastPlan: plan('Monday', 1) }, review);
    saveTeamPlan(fixture.store, 'reports', plan('Tuesday', 2));
    saveTeamPlan(fixture.store, 'gone', plan('Tuesday', 2));
    expect(await sync(office, { ...reports, lastPlan: plan('Monday', 1) }, review)).toEqual({ lastPlans: [{ teamId: 'reports', plan: plan('Tuesday', 2) }] });
    expect(readTeam(fixture.store, 'reports')?.lastPlan).toEqual(plan('Tuesday', 2));
    expect(await sync(office, { ...reports, lastPlan: plan('Wednesday', 3) }, review)).toEqual({ lastPlans: [] });
    expect(readTeam(fixture.store, 'reports')?.lastPlan).toEqual(plan('Wednesday', 3));
    expect(readTeam(fixture.store, 'gone')).toBeUndefined();
  });

  it('takes a list from computers only', () => {
    const phone = { device: { deviceId: 'phone', type: 'phone' } } as unknown as MethodContext;
    expect(() => router.get('teams.sync')!({ teams: [reports] } as never, phone)).toThrow();
    expect(readTeam(fixture.store, 'reports')).toBeUndefined();
  });

  it('creates a task with a team, lists it by name, and by its id alone once the team is gone', async () => {
    await sync(office, reports);
    const { conversationId } = await create('reports');
    expect(conversationTeamId(fixture.store, conversationId)).toBe('reports');
    expect((await listed(conversationId)).team).toEqual({ id: 'reports', name: 'Reports' });
    await sync(office);
    expect((await listed(conversationId)).team).toEqual({ id: 'reports' });
    expect(await listed((await create()).conversationId)).not.toHaveProperty('team');
  });

  it('refuses a task with a team it does not have and creates nothing', async () => {
    await expect(create('reports')).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    expect(fixture.store.db.prepare('SELECT count(*) AS count FROM conversations').get()).toEqual({ count: 0 });
  });

  it('remembers the team of a conversation a computer copies here, for a later move', async () => {
    registerMirrorMethods(router, fixture.store, office.events);
    const createdAt = fixture.clock() + 1;
    const mirror = (updatedAt: number, teamId?: string) => office.client.call('conversations.mirror', {
      id: 'notes', index: { version: 1, entries: { notes: { id: 'notes', title: 'Notes', createdAt, updatedAt, ...(teamId && { teamId }) } } },
      ledgerFromLine: 0, lines: [], checkpoint: null, clientRequestId: randomUUID(),
    });
    await mirror(createdAt, 'reports');
    expect(conversationTeamId(fixture.store, 'notes')).toBe('reports');
    expect(await listed('notes')).not.toHaveProperty('team');
    await mirror(createdAt + 1);
    expect(conversationTeamId(fixture.store, 'notes')).toBeUndefined();
  });
});
