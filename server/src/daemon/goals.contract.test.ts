import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import setRequest from '../../../protocol/fixtures/v1/goals.set.request.json';
import pauseRequest from '../../../protocol/fixtures/v1/goals.pause.request.json';
import editRequest from '../../../protocol/fixtures/v1/goals.edit.request.json';
import editResponse from '../../../protocol/fixtures/v1/goals.edit.response.json';
import resumeRequest from '../../../protocol/fixtures/v1/goals.resume.request.json';
import resumeResponse from '../../../protocol/fixtures/v1/goals.resume.response.json';
import clearRequest from '../../../protocol/fixtures/v1/goals.clear.request.json';
import clearResponse from '../../../protocol/fixtures/v1/goals.clear.response.json';
import { createEventLog, type EventRecord } from '../link/events';
import { MethodRouter, type MethodContext } from '../link/session';
import { registerDevice } from '../store/devices';
import { testStore } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { PENDING_MIRROR_PREFIX } from './mirrors';
import { registerRunMethods, RunService } from './runs';
import { openFileSession } from './testing/fileServer';
import { LocalEnvDriver } from './testing/localEnvDriver';

// The five `/goal` methods of a cloud conversation against the shared fixtures. The
// conversation has a run waiting for an answer, so no request here starts a worker.

const NOW = 1_796_860_800_000;
const ID = setRequest.params.conversationId;

async function open() {
  const { store, dispose } = testStore();
  const events = createEventLog(store);
  const published: EventRecord[] = [];
  const stopListening = events.listen((event) => { published.push(event); });
  const router = new MethodRouter();
  const dir = store.dataDir;
  const service = await RunService.start({ store, events: () => events, cpus: 2, totalMemoryBytes: 4 * 1024 ** 3,
    settings: () => ({ revision: 1, settings: { language: 'en-US', activeModel: { providerId: 'p', modelId: 'm' } } }), deviceTools: () => [],
    envDriver: new LocalEnvDriver(dir, 0, () => {}), imageVersion: 'test', resourceDir: dir, workerPath: join(dir, 'worker.mjs'),
    egress: () => { throw new Error('Unexpected worker request'); } });
  registerRunMethods(router, () => service);
  const desk = await openFileSession(store, { router, events });
  mkdirSync(join(dir, 'conversations', ID, 'runs'), { recursive: true });
  store.db.prepare("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES(?,'Contracts','cloud','waiting',1,2)").run(ID);
  store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at) VALUES('run',?,'user','waiting','question',1)").run(ID);
  const goalEvents = () => published.filter((event) => event.type === 'goal.changed' && event.conversationId === ID).map((event) => event.payload);
  return {
    store, desk, router, service, goalEvents,
    call: <M extends 'goals.set' | 'goals.edit' | 'goals.pause' | 'goals.resume' | 'goals.clear'>(method: M, params: Record<string, unknown>) =>
      desk.client.call(method, { ...params, clientRequestId: newRequestId() } as never),
    close: async () => { stopListening(); await desk.close(); await service.halt(); dispose(); },
  };
}

let f: Awaited<ReturnType<typeof open>>;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  f = await open();
});
afterEach(async () => { await f.close(); vi.useRealTimers(); });

it('sets, pauses and clears a cloud conversation\'s goal with the shared shapes and tells each change as goal.changed', async () => {
  const set = methods['goals.set'].result.parse(await f.call('goals.set', setRequest.params));
  expect(set).toEqual({
    ok: true,
    goal: {
      state: expect.objectContaining({ objective: setRequest.params.objective, phase: 'active', maxRounds: 50, roundsStarted: 0, revision: 1 }),
      activation: expect.objectContaining({ armed: true }),
    },
    // A run is in progress: the goal goes on after it.
    objectiveSent: false,
  });
  if (!set.ok) throw new Error('The goal was not set');
  const goalId = set.goal.state.id;
  expect(f.goalEvents().at(-1)).toEqual({ conversationId: ID, goal: set.goal });

  const paused = methods['goals.pause'].result.parse(await f.call('goals.pause', { ...pauseRequest.params, goalId }));
  expect(paused).toEqual({ ok: true, goal: { state: expect.objectContaining({ id: goalId, phase: 'paused' }), activation: expect.objectContaining({ armed: false }) } });
  // A pause stops the run in progress.
  expect(f.store.db.prepare("SELECT state FROM runs WHERE id='run'").get()).toEqual({ state: 'stopped' });
  expect(f.goalEvents().at(-1)).toEqual({ conversationId: ID, goal: paused.ok && paused.goal });

  expect(methods['goals.clear'].result.parse(await f.call('goals.clear', { ...clearRequest.params, goalId }))).toEqual(clearResponse.result);
  expect(existsSync(join(f.store.dataDir, 'conversations', ID, 'goal.json'))).toBe(false);
  expect(f.store.db.prepare('SELECT count(*) AS n FROM goal_state').get()).toEqual({ n: 0 });
  expect(f.goalEvents().at(-1)).toEqual({ conversationId: ID, goal: null });
});

it('edits a cloud conversation\'s goal with the shared shapes and tells the change as goal.changed; the run in progress goes on', async () => {
  expect(methods['goals.edit'].params.parse(editRequest.params)).toEqual(editRequest.params);
  expect(methods['goals.edit'].result.parse(editResponse.result)).toEqual(editResponse.result);
  const set = methods['goals.set'].result.parse(await f.call('goals.set', setRequest.params));
  if (!set.ok) throw new Error('The goal was not set');
  const goalId = set.goal.state.id;

  const edited = methods['goals.edit'].result.parse(await f.call('goals.edit', { ...editRequest.params, goalId }));
  expect(edited).toEqual({
    ok: true,
    goal: {
      state: expect.objectContaining({ id: goalId, objective: editRequest.params.objective, phase: 'active', revision: set.goal.state.revision + 1 }),
      activation: expect.objectContaining({ armed: true }),
    },
  });
  expect(f.goalEvents().at(-1)).toEqual({ conversationId: ID, goal: edited.ok && edited.goal });
  expect(f.store.db.prepare("SELECT state FROM runs WHERE id='run'").get()).toEqual({ state: 'waiting' });

  expect(await f.call('goals.edit', { conversationId: ID, goalId: 'goal-other', objective: 'Other' })).toEqual({ ok: false, error: 'stale-revision' });
  expect(await f.call('goals.edit', { conversationId: ID, goalId, objective: '   ' })).toEqual({ ok: false, error: 'empty-objective' });
  await f.call('goals.clear', { conversationId: ID, goalId });
  expect(await f.call('goals.edit', { conversationId: ID, goalId, objective: 'Again' })).toEqual({ ok: false, error: 'no-goal' });
});

it('answers a change the goal does not allow with the shared refusal, and a different goal as stale', async () => {
  const goal = {
    id: resumeRequest.params.goalId, revision: 5, objective: 'Finish the weekly report', phase: 'complete', maxRounds: 256, roundsStarted: 3,
    consecutiveIdleRounds: 0, completion: { summary: 'Done', evidence: ['report.md'] }, elapsedMs: 1, createdAt: 1, updatedAt: 2,
  };
  writeFileSync(join(f.store.dataDir, 'conversations', ID, 'goal.json'), JSON.stringify(goal));
  expect(await f.call('goals.resume', resumeRequest.params)).toEqual(resumeResponse.result);
  expect(await f.call('goals.pause', { conversationId: ID, goalId: 'goal-other' })).toEqual({ ok: false, error: 'stale-revision' });
  expect(await f.call('goals.clear', { conversationId: ID, goalId: 'goal-other' })).toEqual({ ok: false, error: 'stale-revision' });

  // A finished goal is replaced without being named; an unfinished one only when it is the one named.
  const first = methods['goals.set'].result.parse(await f.call('goals.set', { conversationId: ID, objective: 'First' }));
  if (!first.ok) throw new Error('The goal was not set');
  expect(await f.call('goals.set', { conversationId: ID, objective: 'Second' })).toEqual({ ok: false, error: 'invalid-transition', phase: 'active' });
  expect(await f.call('goals.set', { conversationId: ID, objective: 'Second', replacesGoalId: 'goal-other' })).toEqual({ ok: false, error: 'stale-revision' });
  const second = methods['goals.set'].result.parse(await f.call('goals.set', { conversationId: ID, objective: 'Second', replacesGoalId: first.goal.state.id }));
  expect(second).toMatchObject({ ok: true, goal: { state: { objective: 'Second', revision: 1 } } });
  expect(second.ok && second.goal.state.id).not.toBe(first.goal.state.id);
  expect(await f.call('goals.pause', { conversationId: ID, goalId: 'goal-missing' })).toEqual({ ok: false, error: 'stale-revision' });
  await f.call('goals.clear', { conversationId: ID, goalId: second.ok ? second.goal.state.id : '' });
  expect(await f.call('goals.pause', { conversationId: ID, goalId: 'goal-missing' })).toEqual({ ok: false, error: 'no-goal' });
});

it('takes the goal requests of a phone as of a computer', async () => {
  const phone = registerDevice(f.store, { publicKey: 'phone-key', name: 'Phone', type: 'mobile', appVersion: '1', protocolVersion: 1 });
  const context = { device: phone, session: {} as MethodContext['session'], afterReply: (work: () => void) => work() } as MethodContext;
  const set = f.router.get('goals.set')!({ conversationId: ID, objective: 'From the phone', clientRequestId: newRequestId() } as never, context) as { ok: true; goal: { state: { id: string } } };
  expect(set).toMatchObject({ ok: true, goal: { state: { objective: 'From the phone' } } });
  expect(f.router.get('goals.pause')!({ conversationId: ID, goalId: set.goal.state.id, clientRequestId: newRequestId() } as never, context))
    .toMatchObject({ ok: true, goal: { state: { phase: 'paused' } } });
});

it('refuses the goal requests of a conversation on a computer, deleted or moving, as the run requests are', async () => {
  const requests: Array<['goals.set' | 'goals.edit' | 'goals.pause' | 'goals.resume' | 'goals.clear', Record<string, unknown>]> = [
    ['goals.set', { conversationId: ID, objective: 'Go on' }],
    ['goals.edit', { conversationId: ID, goalId: 'goal-1', objective: 'Go on' }],
    ['goals.pause', { conversationId: ID, goalId: 'goal-1' }],
    ['goals.resume', { conversationId: ID, goalId: 'goal-1' }],
    ['goals.clear', { conversationId: ID, goalId: 'goal-1' }],
  ];
  f.store.db.prepare("UPDATE conversations SET location='device', device_id=? WHERE id=?").run(f.desk.device.deviceId, ID);
  for (const [method, params] of requests) {
    await expect(f.call(method, params)).rejects.toMatchObject({ code: RpcErrorCode.notFound, message: 'Conversation not found' });
  }
  f.store.db.prepare("UPDATE conversations SET location='cloud', device_id=NULL, deleted_at=3 WHERE id=?").run(ID);
  for (const [method, params] of requests) {
    await expect(f.call(method, params)).rejects.toMatchObject({ code: RpcErrorCode.notFound, message: 'Conversation not found' });
  }
  f.store.db.prepare('UPDATE conversations SET deleted_at=NULL WHERE id=?').run(ID);
  // A move back to the computer was requested and its package is being reserved.
  const setting = f.store.db.prepare("INSERT INTO settings(key,value,updated_at,updated_by_device_id) VALUES(?,'request-1',1,?)");
  setting.run(`handoff:pending:${ID}`, f.desk.device.deviceId);
  setting.run(PENDING_MIRROR_PREFIX + ID, f.desk.device.deviceId);
  for (const [method, params] of requests) {
    await expect(f.call(method, params)).rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled, message: 'This conversation is moving' });
  }
  expect(existsSync(join(f.store.dataDir, 'conversations', ID, 'goal.json'))).toBe(false);
  expect(f.goalEvents()).toEqual([]);
});
