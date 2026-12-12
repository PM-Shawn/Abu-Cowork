import fs, { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { getGoal } from '@/core/goal/goalService';
import { getI18n } from '@/i18n';
import setRequest from '../../../protocol/fixtures/v1/goals.set.request.json';
import pauseRequest from '../../../protocol/fixtures/v1/goals.pause.request.json';
import editRequest from '../../../protocol/fixtures/v1/goals.edit.request.json';
import editResponse from '../../../protocol/fixtures/v1/goals.edit.response.json';
import resumeRequest from '../../../protocol/fixtures/v1/goals.resume.request.json';
import resumeResponse from '../../../protocol/fixtures/v1/goals.resume.response.json';
import clearRequest from '../../../protocol/fixtures/v1/goals.clear.request.json';
import clearResponse from '../../../protocol/fixtures/v1/goals.clear.response.json';
import handoffToCloudFixture from '../../../protocol/fixtures/v1/handoff.toCloud.request.json';
import { createEventLog, type EventRecord } from '../link/events';
import { MethodRouter, SessionRegistry, type MethodContext } from '../link/session';
import { openStore } from '../store/store';
import { registerDevice } from '../store/devices';
import { testStore } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { readConversationGoal } from './goals';
import { registerHandoffMethods } from './handoff';
import { PENDING_MIRROR_PREFIX } from './mirrors';
import { registerRunMethods, RunService } from './runs';
import { RunStateStore } from './runState';
import * as workerProcess from './workerProcess';
import { openFileSession } from './testing/fileServer';
import { LocalEnvDriver } from './testing/localEnvDriver';
import { createTasks, registerTaskMethods } from './workspaces';

// The five `/goal` methods of a cloud conversation against the shared fixtures. The
// conversation has a run waiting for an answer, so no request here starts a worker.

const NOW = 1_796_860_800_000;
const ID = setRequest.params.conversationId;

async function open(opts: { cpus?: number; blockStart?: boolean } = {}) {
  const { store, dispose, clock } = testStore();
  const events = createEventLog(store);
  const published: EventRecord[] = [];
  const stopListening = events.listen((event) => { published.push(event); });
  const router = new MethodRouter();
  const dir = store.dataDir;
  const pendingEnvs: Array<(err: Error) => void> = [];
  const envDriver = opts.blockStart
    ? {
        create: () => new Promise<never>((_resolve, reject) => { pendingEnvs.push(reject); }),
        open: () => new Promise<never>((_resolve, reject) => { pendingEnvs.push(reject); }),
      }
    : new LocalEnvDriver(dir, 0, () => {});
  const start = (database = store, log = events) => RunService.start({ store: database, events: () => log, cpus: opts.cpus ?? 2, totalMemoryBytes: 4 * 1024 ** 3,
    settings: () => ({ revision: 1, settings: { language: 'en-US', activeModel: { providerId: 'p', modelId: 'm' } } }), deviceTools: () => [],
    envDriver, imageVersion: 'test', resourceDir: dir, workerPath: join(dir, 'worker.mjs'),
    egress: () => { throw new Error('Unexpected worker request'); } });
  const service = await start();
  registerRunMethods(router, () => service);
  registerTaskMethods(router, createTasks(store, () => service));
  registerHandoffMethods(router, store, () => service, events, async () => []);
  const registry = new SessionRegistry();
  const desk = await openFileSession(store, { router, events, registry });
  mkdirSync(join(dir, 'conversations', ID, 'runs'), { recursive: true });
  store.db.prepare("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES(?,'Contracts','cloud','waiting',1,2)").run(ID);
  store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at) VALUES('run',?,'user','waiting','question',1)").run(ID);
  const goalEvents = (conversationId = ID) => published
    .filter((event) => event.type === 'goal.changed' && event.conversationId === conversationId)
    .map((event) => event.payload);
  return {
    store, desk, router, service, published, goalEvents, clock, start, registry,
    call: <M extends 'goals.set' | 'goals.edit' | 'goals.pause' | 'goals.resume' | 'goals.clear' | 'goals.continue'>(method: M, params: Record<string, unknown>) =>
      desk.client.call(method, { ...params, clientRequestId: newRequestId() } as never),
    close: async () => {
      stopListening();
      for (const reject of pendingEnvs.splice(0)) reject(new Error('harness closing'));
      await desk.close();
      await service.halt();
      dispose();
    },
  };
}

let f: Awaited<ReturnType<typeof open>>;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  resetGoalDriverForTest();
  f = await open();
});
afterEach(async () => { await f.close(); vi.useRealTimers(); });

function goalParams(h: typeof f) {
  return {
    message: 'Audit reports', permissionMode: 'smart', model: { providerId: 'p', modelId: 'm' },
    workspace: { kind: 'empty' }, origin: { deviceId: h.desk.device.deviceId },
    goal: { objective: 'Audit reports' }, clientRequestId: newRequestId(),
  } as const;
}

function createGoalTask(h: typeof f) {
  return h.desk.client.call('tasks.create', goalParams(h));
}

async function obstructCreate(kind: 'workspace' | 'goal' | 'start') {
  const { dataDir, db } = f.store;
  const workspace = join(dataDir, 'workspaces');
  if (kind === 'workspace') writeFileSync(workspace, 'blocked');
  else {
    db.function('obstruct', (cid, rid) => {
      const dir = join(dataDir, 'conversations', String(cid));
      mkdirSync(kind === 'goal' ? join(dir, 'goal.json.tmp') : join(dir, 'runs', rid + '.json.tmp'), { recursive: true });
      return 1;
    });
    db.exec('CREATE TEMP TRIGGER obstruct_run AFTER INSERT ON runs BEGIN SELECT obstruct(NEW.conversation_id,NEW.id); END');
  }
  const session = f.registry.sessions()[0];
  const line = JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tasks.create', params: goalParams(f) });
  const [reply] = await Promise.allSettled([session['handleLine'](line)]);
  const row = db.prepare("SELECT id,conversation_id FROM runs WHERE id != 'run' AND state='queued'").get()!;
  const id = String(row.conversation_id);
  const dir = join(dataDir, 'conversations', id);
  const path = join(dir, 'runs', row.id + '.json');
  if (kind === 'workspace') rmSync(workspace);
  else rmSync(kind === 'goal' ? join(dir, 'goal.json.tmp') : path + '.tmp', { recursive: true });
  return { id, dir, path, reply };
}

it.each(['workspace', 'goal', 'start'] as const)('propagates a committed %s write failure out of the RPC session', async (kind) => {
  const { reply, path } = await obstructCreate(kind);
  expect(existsSync(path)).toBe(false);
  expect(reply).toMatchObject({ status: 'rejected', reason: { name: 'StorageFailure', cause: { code: kind === 'workspace' ? 'ENOTDIR' : 'EISDIR' } } });
});

async function restart(check: (service: RunService) => Promise<void>) {
  await f.service.halt();
  resetGoalDriverForTest();
  const database = openStore(join(f.store.dataDir, 'abu.db'), f.clock);
  const events = createEventLog(database);
  const off = events.listen(event => { f.published.push(event); });
  let service: RunService | undefined;
  try {
    service = await f.start(database, events);
    await check(service);
  } finally {
    await service?.halt();
    off();
    database.close();
  }
}

it.each(['directory', 'missing', 'json', 'queuedInput', 'goal', 'deviceTools', 'hidden', 'message', 'unknown'])(
  'fails once and disarms the goal on restart with an invalid start file (%s)', async (kind) => {
    const { id, path, dir } = await obstructCreate(kind === 'directory' ? 'workspace' : 'start');
    if (kind === 'directory') expect(existsSync(dir)).toBe(false);
    else if (kind === 'json') writeFileSync(path, '{');
    else if (kind !== 'missing') writeFileSync(path, JSON.stringify({ message: 'Audit', hidden: false, [kind]: { id: 123 } }));
    const { spawn } = controlledWorker();
    try {
      await restart(async service => {
        await Promise.all(service['work']);
        f.clock.advance(60_000);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(service.store.db.prepare('SELECT state,error FROM runs WHERE conversation_id=?').all(id))
          .toEqual([{ state: 'failed', error: expect.stringContaining('could not start') }]);
        expect(service.store.db.prepare('SELECT armed,next_retry_at FROM goal_state WHERE conversation_id=?').get(id))
          .toEqual({ armed: 0, next_retry_at: null });
        expect(f.published).toContainEqual(expect.objectContaining({ type: 'run.state', conversationId: id, payload: expect.objectContaining({ state: 'failed' }) }));
        expect(spawn).not.toHaveBeenCalled();
      });
    } finally { spawn.mockRestore(); }
  },
);

it.each(['ELOOP', 'EISDIR'])('propagates %s from the start file through the pump', async code => {
  const { path } = await obstructCreate('start');
  if (code === 'ELOOP') symlinkSync(path, path);
  else mkdirSync(path);
  const fatal = Promise.withResolvers<void>();
  const track = vi.spyOn(RunService.prototype as unknown as { track(work: Promise<void>): void }, 'track')
    .mockImplementationOnce(work => fatal.resolve(work));
  try {
    await restart(async () => {
      await expect(fatal.promise).rejects.toMatchObject({ name: 'StorageFailure', cause: { code } });
    });
  } finally { track.mockRestore(); }
});

it('syncs each new directory entry before starting the worker', async () => {
  await f.close();
  f = await open({ blockStart: true });
  const opens = vi.spyOn(fs, 'openSync');
  const creates = vi.spyOn(fs, 'mkdirSync');
  const syncs = vi.spyOn(fs, 'fsyncSync');
  syncBuiltinESMExports();
  try {
    const { conversationId } = await createGoalTask(f);
    const dir = join(f.store.dataDir, 'conversations', conversationId);
    const synced = syncs.mock.calls.map(([fd], index) => {
      const i = opens.mock.results.findLastIndex((result, k) => result.value === fd && opens.mock.invocationCallOrder[k] < syncs.mock.invocationCallOrder[index]);
      return opens.mock.calls[i][0];
    });
    expect(synced).toEqual(expect.arrayContaining([f.store.dataDir, join(f.store.dataDir, 'workspaces'), join(f.store.dataDir, 'conversations'), dir, join(dir, 'runs')]));
    const created = creates.mock.calls.findIndex(([path]) => path === join(dir, 'runs'));
    expect(syncs.mock.invocationCallOrder[synced.lastIndexOf(dir)]).toBeGreaterThan(creates.mock.invocationCallOrder[created]);
  } finally {
    creates.mockRestore();
    opens.mockRestore();
    syncs.mockRestore();
    syncBuiltinESMExports();
  }
});

it('omits the position only for the task taking the free slot', async () => {
  await f.close();
  f = await open({ blockStart: true });
  const first = await createGoalTask(f);
  expect(f.service.activeRun(first.conversationId)?.state).toBe('running');
  expect.soft(first).not.toHaveProperty('queuePosition');
  expect(await createGoalTask(f)).toMatchObject({ queuePosition: 0 });
  expect(await createGoalTask(f)).toMatchObject({ queuePosition: 1 });
});

it('leaves no files, events, pending changes or worker attempt after tasks.create rolls back after enqueue', async () => {
  const { db, dataDir } = f.store;
  db.exec("CREATE TEMP TRIGGER refuse_result BEFORE INSERT ON request_results BEGIN SELECT RAISE(ABORT, 'result write failed'); END");
  const before = readdirSync(join(dataDir, 'conversations'));
  const changed = vi.fn();
  const off = f.service.onChange(changed);
  await expect(createGoalTask(f)).rejects.toMatchObject({ code: RpcErrorCode.internalError });
  off();
  expect(db.prepare('SELECT id FROM conversations').all()).toEqual([{ id: ID }]);
  expect(db.prepare('SELECT id FROM runs').all()).toEqual([{ id: 'run' }]);
  expect(db.prepare('SELECT * FROM goal_state').all()).toEqual([]);
  expect.soft(f.published).toEqual([]);
  expect.soft(changed).not.toHaveBeenCalled();
  expect.soft(f.service.goals['pendingChanged'].size).toBe(0);
  expect.soft(readdirSync(join(dataDir, 'conversations'))).toEqual(before);
  expect(existsSync(join(dataDir, 'workspaces'))).toBe(false);
});

it('keeps only the outer goal change when several edits roll back to a savepoint', () => {
  f.store.transaction(() => {
    const set = f.service.goals.setGoal(ID, { objective: 'Original' });
    if (!set.ok) throw new Error(set.error);
    f.store.transaction(() => {
      for (const objective of ['One', 'Two']) f.service.goals.editGoal(ID, set.goal.id, objective);
      throw new Error('cancel edits');
    }, (error) => { expect(error).toEqual(new Error('cancel edits')); });
  });
  expect(f.goalEvents()).toEqual([expect.objectContaining({ goal: readConversationGoal(f.store, ID) })]);
  expect(getGoal(ID)?.objective).toBe('Original');
});

it.each(['goals.pause', 'tasks.stop'] as const)('rejects late manage_goal calls after %s even before worker.abort', async (method) => {
  const h = await open({ blockStart: true });
  try {
    const { conversationId, goal } = await createGoalTask(h);
    const loopId = h.service.activeRun(conversationId)!.id;
    writeFileSync(join(h.store.dataDir, 'conversations', conversationId, 'messages.jsonl'),
      JSON.stringify({ id: 'm', role: 'user', content: 'Audit reports', timestamp: NOW, loopId }) + '\n');
    if (method === 'goals.pause') await h.call(method, { conversationId, goalId: goal!.state.id });
    else await h.desk.client.call(method, { conversationId, clientRequestId: newRequestId() });
    const context = { conversationId, loopId, initiatedBy: 'user', interactionMode: 'foreground' } as const;
    const before = readConversationGoal(h.store, conversationId);
    for (const input of [{ action: 'edit', objective: 'Changed' }, { action: 'resume' }, { action: 'get' }]) {
      expect.soft(await h.service.goals.manageGoal(conversationId, input, context))
        .toEqual({ result: getI18n().toolResult.goal.replacedByPerson, goal: before!.state });
    }
    expect(readConversationGoal(h.store, conversationId)).toEqual(before);
    await h.call('goals.clear', { conversationId, goalId: goal!.state.id });
    expect(await h.service.goals.manageGoal(conversationId, { action: 'get' }, context))
      .toEqual({ result: getI18n().toolResult.goal.replacedByPerson, goal: null });
  } finally { await h.close(); }
});

function controlledWorker() {
  const exit = Promise.withResolvers<number>();
  const started = Promise.withResolvers<workerProcess.WorkerHandler>();
  const spawn = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(({ handler }) => ({
    exited: exit.promise, stderr: () => '', running: () => true,
    request: async (method) => {
      if (method === 'worker.start') started.resolve(handler);
      return { ok: true };
    },
    notify: () => {}, kill: async () => { exit.resolve(-1); return exit.promise; },
  }));
  return { spawn, started, exit };
}

it.each([
  ['completed', 'before report'], ['completed', 'after report'], ['error', 'after report'],
  ['max_turns', 'after report'], ['no_progress', 'after report'], ['exit', 'before exit'],
  ['suspended', 'after report'], ['suspended', 'during pause'], ['completed', 'during pause'],
])('honours a stop across worker exit and restart (%s, %s)', async (reason, timing) => {
  const { spawn, started, exit } = controlledWorker();
  try {
    const { conversationId } = await createGoalTask(f);
    const worker = await started.promise;
    const stop = () => f.desk.client.call('tasks.stop', { conversationId, clientRequestId: newRequestId() });
    if (timing === 'before report') await stop();
    if (reason === 'suspended') await worker.request('wait.enter', { kind: 'question', toolUseId: 'q1', detail: { questions: [] } });
    if (reason !== 'exit') await worker.request('run.settled', { stopReason: reason, roundsUsed: 1 });
    if (timing === 'after report' || timing === 'before exit') await stop();
    if (timing === 'during pause') {
      const handle = f.service['handles'].get(conversationId)!;
      const pause = handle.pause.bind(handle);
      vi.spyOn(handle, 'pause').mockImplementationOnce(async () => {
        await stop();
        await pause();
      });
    }
    exit.resolve(reason === 'exit' ? 1 : 0);
    await exit.promise;
    await Promise.all(f.service['work']);
    await vi.advanceTimersByTimeAsync(0);
    expect.soft(f.store.db.prepare('SELECT state FROM runs WHERE conversation_id=?').all(conversationId)).toEqual([{ state: 'stopped' }]);
    expect.soft(getGoal(conversationId)?.phase).toBe('paused');
    if (reason === 'suspended') expect.soft(f.store.db.prepare('SELECT state FROM questions').all()).toEqual([{ state: 'cancelled' }]);
    await restart(async () => {
      f.clock.advance(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(spawn).toHaveBeenCalledTimes(1);
    });
  } finally { spawn.mockRestore(); }
});

it.each(['ordinary', 'handoff'] as const)('cancels a persisted retry on tasks.stop (%s)', async (kind) => {
  const { spawn, started, exit } = controlledWorker();
  try {
    const { conversationId } = await createGoalTask(f);
    const worker = await started.promise;
    await worker.request('state.save', { expectedRevision: 0, state: { status: 'terminal', result: { reason: 'error', retryableLLMError: true } } });
    await worker.request('run.settled', { stopReason: 'error', roundsUsed: 1 });
    exit.resolve(0);
    await exit.promise;
    await Promise.all(f.service['work']);
    expect(readConversationGoal(f.store, conversationId)?.activation?.retry?.attempt).toBe(1);
    if (kind === 'handoff') {
      await f.desk.client.call('handoff.toDevice.request', {
        conversationId, deviceId: f.desk.device.deviceId, locationRevision: 0, clientRequestId: newRequestId(),
      });
      f.clock.advance(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    await f.desk.client.call('tasks.stop', { conversationId, clientRequestId: newRequestId() });
    expect.soft(getGoal(conversationId)?.phase).toBe('paused');
    expect.soft(f.store.db.prepare('SELECT armed,next_retry_at FROM goal_state WHERE conversation_id=?').get(conversationId))
      .toEqual({ armed: 0, next_retry_at: null });
    await restart(async () => {
      f.clock.advance(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(spawn).toHaveBeenCalledTimes(1);
    });
  } finally { spawn.mockRestore(); }
});

it('disarms a worker failure without a retryable LLM error', async () => {
  const { spawn, started, exit } = controlledWorker();
  try {
    const { conversationId } = await createGoalTask(f);
    const worker = await started.promise;
    await worker.request('run.settled', { stopReason: 'error', roundsUsed: 1 });
    exit.resolve(0);
    await exit.promise;
    await Promise.all(f.service['work']);
    expect(f.store.db.prepare('SELECT armed,next_retry_at FROM goal_state WHERE conversation_id=?').get(conversationId))
      .toEqual({ armed: 0, next_retry_at: null });
  } finally { spawn.mockRestore(); }
});

it('counts the first cloud interval of an armed handoff goal', async () => {
  const { spawn, started } = controlledWorker();
  try {
    const { conversationId, package: packet } = handoffToCloudFixture.params;
    await f.desk.client.call('handoff.toCloud', {
      conversationId, locationRevision: 0, clientRequestId: newRequestId(),
      origin: { deviceId: f.desk.device.deviceId }, package: { ...packet, queuedInputs: [] },
    } as never);
    await started.promise;
    f.clock.advance(2500);
    await vi.advanceTimersByTimeAsync(2500);
    await f.call('goals.pause', { conversationId, goalId: packet.goal.state.id });
    expect(getGoal(conversationId)?.elapsedMs).toBe(packet.goal.state.elapsedMs + 2500);
  } finally { spawn.mockRestore(); }
});

async function settleInitialRun(reason: 'completed' | 'error') {
  await f.close();
  f = await open({ blockStart: true });
  await createGoalTask(f);
  const { conversationId, goal } = await createGoalTask(f);
  const run = f.service.activeRun(conversationId)!;
  f.store.db.prepare('DELETE FROM run_queue WHERE run_id=?').run(run.id);
  f.store.db.prepare('UPDATE runs SET state=? WHERE id=?').run(reason === 'completed' ? 'finished' : 'failed', run.id);
  const { id, revision } = goal!.state;
  f.service.goals.onRunSettled(conversationId, reason, { id, revision }, null, reason === 'error');
  await vi.advanceTimersByTimeAsync(0);
  return conversationId;
}

it('keeps a due retry intact during handoff and resumes it once after cancellation', async () => {
  const conversationId = await settleInitialRun('error');
  const before = readConversationGoal(f.store, conversationId);
  expect(before?.activation?.retry?.attempt).toBe(1);
  const requestId = newRequestId();
  await f.desk.client.call('handoff.toDevice.request', {
    conversationId, deviceId: f.desk.device.deviceId, locationRevision: 0, clientRequestId: requestId,
  });
  f.clock.advance(60_000);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(readConversationGoal(f.store, conversationId)).toEqual(before);
  expect(f.service.activeRun(conversationId)).toBeUndefined();
  await f.desk.client.call('handoff.cancel', { conversationId, requestId, clientRequestId: newRequestId() });
  await vi.advanceTimersByTimeAsync(0);
  expect(getGoal(conversationId)?.roundsStarted).toBe(1);
  expect(f.service.activeRun(conversationId)?.source).toBe('goal');
});

it('leaves the goal file and events alone when reclaim stops a queued goal round', async () => {
  const conversationId = await settleInitialRun('completed');
  expect(f.service.activeRun(conversationId)).toMatchObject({ source: 'goal', state: 'queued' });
  const path = join(f.store.dataDir, 'conversations', conversationId, 'goal.json');
  const before = readFileSync(path, 'utf8');
  f.published.length = 0;
  await f.desk.client.call('handoff.reclaim', { conversationId, clientRequestId: newRequestId() });
  expect(f.store.db.prepare('SELECT location FROM conversations WHERE id=?').get(conversationId)).toEqual({ location: 'device' });
  expect(f.service.goals.activations.get(conversationId)).toBeUndefined();
  expect.soft(readFileSync(path, 'utf8')).toBe(before);
  expect(f.goalEvents(conversationId)).toEqual([]);
});

it.each(['terminal', 'stopping'])('excludes downtime when recovering a %s goal round', async (state) => {
  const set = await f.call('goals.set', setRequest.params);
  if (!set.ok) throw new Error(set.error);
  f.clock.advance(2500);
  vi.advanceTimersByTime(2500);
  await f.call('goals.edit', { conversationId: ID, goalId: set.goal.state.id, objective: 'Finish' });
  expect(getGoal(ID)?.elapsedMs).toBe(2500);
  f.store.db.prepare(`UPDATE runs SET source='goal',state='running',goal_id=?,goal_revision=?,goal_round_tool_calls=0,
    stop_at_step_boundary=? WHERE id='run'`).run(set.goal.state.id, 2, Number(state === 'stopping'));
  if (state === 'terminal') {
    await new RunStateStore(f.store).save(ID, 'run', 0, { status: 'terminal', result: { reason: 'completed' } });
  }
  await f.service.halt();
  f.clock.advance(3_600_000);
  vi.advanceTimersByTime(3_600_000);
  const recovered = await f.start();
  try {
    expect(getGoal(ID)?.elapsedMs).toBe(2500);
    expect(getGoal(ID)?.consecutiveIdleRounds).toBe(1);
  } finally { await recovered.halt(); }
});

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

it('creates a cloud task with a goal in one transaction so Round 0 carries goal_id and pauses on Stop', async () => {
  const h = await open({ blockStart: true });
  try {
    const created = await h.desk.client.call('tasks.create', {
      message: 'FIX_ALL_BUGS',
      permissionMode: 'smart',
      model: { providerId: 'p', modelId: 'm' },
      workspace: { kind: 'empty' },
      origin: { deviceId: h.desk.device.deviceId },
      goal: { objective: 'FIX_ALL_BUGS' },
      clientRequestId: newRequestId(),
    } as never) as { conversationId: string; queuePosition?: number; goal?: { state: { id: string; revision: number; objective: string }; activation: { armed: boolean; armedRevision?: number } } };
    const convId = created.conversationId;
    expect(created.goal).toMatchObject({
      state: { objective: 'FIX_ALL_BUGS', phase: 'active', revision: 1, roundsStarted: 0 },
      activation: { armed: true, armedRevision: 1 },
    });
    const goalId = created.goal!.state.id;
    const run0 = h.store.db.prepare('SELECT id, source, state, goal_id, goal_revision FROM runs WHERE conversation_id = ?').get(convId) as {
      id: string; source: string; state: string; goal_id: string | null; goal_revision: number | null;
    };
    expect(run0).toMatchObject({ source: 'user', goal_id: goalId, goal_revision: 1 });
    expect(h.goalEvents(convId).at(-1)).toEqual({ conversationId: convId, goal: created.goal });

    // Subcase A: stopping Round 0 pauses and disarms the goal instead of starting Round 1.
    h.store.db.prepare("UPDATE runs SET state = 'stopped' WHERE id = ?").run(run0.id);
    h.service.goals.onRunSettled(convId, 'aborted', { id: goalId, revision: 1 });
    await vi.advanceTimersByTimeAsync(0);

    const goalAfterStop = readConversationGoal(h.store, convId);
    expect(goalAfterStop?.state.phase).toBe('paused');
    expect(goalAfterStop?.activation?.armed).toBe(false);
    expect(goalAfterStop?.state.roundsStarted).toBe(0);
    const runs = h.store.db.prepare('SELECT source, state FROM runs WHERE conversation_id = ? ORDER BY rowid').all(convId);
    expect(runs).toEqual([{ source: 'user', state: 'stopped' }]);

    // Subcase B: Round 0 error schedules a retry via decideAfterSettle instead of immediately starting Round 1.
    const createdErr = await h.desk.client.call('tasks.create', {
      message: 'HANDLE_ERROR',
      permissionMode: 'smart',
      model: { providerId: 'p', modelId: 'm' },
      workspace: { kind: 'empty' },
      origin: { deviceId: h.desk.device.deviceId },
      goal: { objective: 'HANDLE_ERROR' },
      clientRequestId: newRequestId(),
    }) as { conversationId: string; goal?: { state: { id: string } } };
    const errRun0 = h.store.db.prepare('SELECT id, goal_id, goal_revision FROM runs WHERE conversation_id = ?').get(createdErr.conversationId) as {
      id: string; goal_id: string; goal_revision: number;
    };
    h.store.db.prepare("UPDATE runs SET state = 'failed' WHERE id = ?").run(errRun0.id);
    h.service.goals.onRunSettled(createdErr.conversationId, 'error', { id: errRun0.goal_id, revision: errRun0.goal_revision }, null, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(readConversationGoal(h.store, createdErr.conversationId)?.activation?.retry).toMatchObject({ attempt: 1 });
    expect(h.store.db.prepare('SELECT count(*) AS n FROM runs WHERE conversation_id = ?').get(createdErr.conversationId)).toEqual({ n: 1 });

    // Subcase C: fast Round 0 completion queues Round 1 (source='goal') with no duplicate user run.
    const createdFast = await h.desk.client.call('tasks.create', {
      message: 'FAST_ROUND_0',
      permissionMode: 'smart',
      model: { providerId: 'p', modelId: 'm' },
      workspace: { kind: 'empty' },
      origin: { deviceId: h.desk.device.deviceId },
      goal: { objective: 'FAST_ROUND_0' },
      clientRequestId: newRequestId(),
    }) as { conversationId: string; goal?: { state: { id: string } } };
    const fastRun0 = h.store.db.prepare('SELECT id, goal_id, goal_revision FROM runs WHERE conversation_id = ?').get(createdFast.conversationId) as {
      id: string; goal_id: string; goal_revision: number;
    };
    h.store.db.prepare("UPDATE runs SET state = 'finished' WHERE id = ?").run(fastRun0.id);
    h.service.goals.onRunSettled(createdFast.conversationId, 'completed', { id: fastRun0.goal_id, revision: fastRun0.goal_revision });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.store.db.prepare('SELECT source, state FROM runs WHERE conversation_id = ? ORDER BY rowid').all(createdFast.conversationId)).toEqual([
      { source: 'user', state: 'finished' },
      { source: 'goal', state: 'queued' },
    ]);
  } finally {
    await h.close();
  }
});

it('notifies goals.onRunSettled when stopRun stops a queued or waiting user run', async () => {
  const h = await open({ cpus: 1, blockStart: true });
  try {
    // Occupy the single worker slot so subsequent runs stay queued.
    await h.desk.client.call('tasks.create', {
      message: 'BUSY',
      permissionMode: 'smart',
      model: { providerId: 'p', modelId: 'm' },
      workspace: { kind: 'empty' },
      origin: { deviceId: h.desk.device.deviceId },
      clientRequestId: newRequestId(),
    });

    // Subcase A: queued Round 0 (source='user', goal_id set) stopped via tasks.stop pauses and disarms the goal.
    h.store.db.prepare("INSERT INTO conversations(id,title,location,status,permission_mode,model,created_at,updated_at) VALUES('c-wait','T','cloud','idle','smart','{\"providerId\":\"p\",\"modelId\":\"m\"}',1,1)").run();
    const set = await h.desk.client.call('goals.set', {
      conversationId: 'c-wait', objective: 'OBJ_A', clientRequestId: newRequestId(),
    });
    expect(set).toMatchObject({ ok: true, objectiveSent: true });
    await h.desk.client.call('tasks.stop', { conversationId: 'c-wait', clientRequestId: newRequestId() });
    await vi.advanceTimersByTimeAsync(0);

    expect(h.store.db.prepare("SELECT state FROM runs WHERE conversation_id = 'c-wait'").get()).toEqual({ state: 'stopped' });
    const goal = readConversationGoal(h.store, 'c-wait');
    expect(goal?.state.phase).toBe('paused');
    expect(goal?.activation?.armed).toBe(false);

    // Subcase B: pre-arming waiting run (goal_id = NULL) stopped via tasks.stop kicks off the armed goal's first round.
    h.store.db.prepare("INSERT INTO conversations(id,title,location,status,permission_mode,model,created_at,updated_at) VALUES('c-pre','T','cloud','waiting','smart','{\"providerId\":\"p\",\"modelId\":\"m\"}',1,1)").run();
    h.store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at) VALUES('r-pre','c-pre','user','waiting','approval',1)").run();
    const setPre = await h.desk.client.call('goals.set', {
      conversationId: 'c-pre', objective: 'OBJ_B', clientRequestId: newRequestId(),
    });
    expect(setPre).toMatchObject({ ok: true, objectiveSent: false });

    await h.desk.client.call('tasks.stop', { conversationId: 'c-pre', clientRequestId: newRequestId() });
    await vi.advanceTimersByTimeAsync(0);

    expect(readConversationGoal(h.store, 'c-pre')).toMatchObject({ state: { phase: 'active', roundsStarted: 1 }, activation: { armed: true } });
    expect(h.service.activeRun('c-pre')).toMatchObject({ source: 'goal', state: 'queued' });
  } finally {
    await h.close();
  }
});

it('fences manage_goal from stale runs and pre-arming runs after the person replaces or sets a goal', async () => {
  const h = await open({ blockStart: true });
  try {
    // Subcase A: run started under g1 cannot complete replacement goal g2.
    h.store.db.prepare("INSERT INTO conversations(id,title,location,status,permission_mode,model,created_at,updated_at) VALUES('c-stale','T','cloud','running','smart','{\"providerId\":\"p\",\"modelId\":\"m\"}',1,1)").run();
    h.store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,started_at) VALUES('run-old','c-stale','goal','running',1)").run();
    const g1 = await h.desk.client.call('goals.set', { conversationId: 'c-stale', objective: 'Write file A', clientRequestId: newRequestId() });
    if (!g1.ok) throw new Error('expected ok');
    h.store.db.prepare("UPDATE runs SET goal_id = ?, goal_revision = ? WHERE id = 'run-old'").run(g1.goal.state.id, g1.goal.state.revision);

    await h.desk.client.call('goals.clear', { conversationId: 'c-stale', goalId: g1.goal.state.id, clientRequestId: newRequestId() });
    const g2 = await h.desk.client.call('goals.set', { conversationId: 'c-stale', objective: 'Write file B', clientRequestId: newRequestId() });
    if (!g2.ok) throw new Error('expected ok');

    const managed = await h.service.goals.manageGoal(
      'c-stale',
      { action: 'complete', summary: 'Wrote file A', evidence: ['a.txt exists'] },
      { conversationId: 'c-stale', loopId: 'run-old', interactionMode: 'background' },
    );
    expect(managed.result).toMatch(/Error:/);
    expect(managed.goal).toMatchObject({ id: g2.goal.state.id, objective: 'Write file B', phase: 'active' });
    expect(readConversationGoal(h.store, 'c-stale')?.state.phase).toBe('active');

    // Subcase B: pre-arming run (goal_id = NULL) cannot edit or complete a goal set after it started.
    h.store.db.prepare("INSERT INTO conversations(id,title,location,status,permission_mode,model,created_at,updated_at) VALUES('c-pre-mg','T','cloud','running','smart','{\"providerId\":\"p\",\"modelId\":\"m\"}',1,1)").run();
    h.store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,started_at) VALUES('run-pre','c-pre-mg','user','running',1)").run();
    const convDir = join(h.store.dataDir, 'conversations', 'c-pre-mg');
    mkdirSync(convDir, { recursive: true });
    writeFileSync(join(convDir, 'messages.jsonl'), JSON.stringify({ id: 'u1', role: 'user', content: 'Hi', timestamp: NOW, loopId: 'run-pre' }) + '\n');
    const gPre = await h.desk.client.call('goals.set', { conversationId: 'c-pre-mg', objective: 'Keep working', clientRequestId: newRequestId() });
    if (!gPre.ok) throw new Error('expected ok');

    const preEdit = await h.service.goals.manageGoal(
      'c-pre-mg',
      { action: 'edit', objective: 'Hijacked' },
      { conversationId: 'c-pre-mg', loopId: 'run-pre', initiatedBy: 'user', interactionMode: 'foreground' },
    );
    expect(preEdit.result).toMatch(/Error:/);
    expect(readConversationGoal(h.store, 'c-pre-mg')?.state.objective).toBe('Keep working');
  } finally {
    await h.close();
  }
});

it('refuses goals.set and manage_goal on scheduled-task and trigger conversations', async () => {
  const h = await open({ blockStart: true });
  try {
    h.store.db.prepare("INSERT INTO schedules(id,definition,timezone,location,paused,updated_at) VALUES('sched-1','{}','UTC','cloud',0,1)").run();
    h.store.db.prepare("INSERT INTO conversations(id,title,location,workspace_kind,permission_mode,model,status,created_at,updated_at) VALUES('conv-sched','Daily','cloud','empty','smart','{\"providerId\":\"p\",\"modelId\":\"m\"}','finished',1,1)").run();
    h.store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,started_at) VALUES('run-sched','conv-sched','schedule','finished',1)").run();
    h.store.db.prepare("INSERT INTO schedule_runs(id,schedule_id,run_id,scheduled_for,started_at,outcome,record) VALUES('sr-1','sched-1','run-sched',1,1,'completed','{\"conversationId\":\"conv-sched\"}')").run();

    h.store.db.prepare("INSERT INTO triggers(id,definition,location,updated_at) VALUES('trig-1','{}','cloud',1)").run();
    h.store.db.prepare("INSERT INTO conversations(id,title,location,workspace_kind,permission_mode,model,status,created_at,updated_at) VALUES('conv-trig','Webhook','cloud','empty','smart','{\"providerId\":\"p\",\"modelId\":\"m\"}','finished',1,1)").run();
    h.store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,started_at) VALUES('run-trig','conv-trig','trigger','finished',1)").run();
    h.store.db.prepare("INSERT INTO trigger_runs(id,trigger_id,run_id,started_at,outcome,record) VALUES('tr-1','trig-1','run-trig',1,'completed','{\"conversationId\":\"conv-trig\"}')").run();

    expect(h.service.goals.reader.getConversation('conv-sched')?.scheduledTaskId).toBe('sched-1');
    expect(h.service.goals.reader.getConversation('conv-trig')?.triggerId).toBe('trig-1');

    await expect(h.desk.client.call('goals.set', {
      conversationId: 'conv-sched', objective: 'Never allowed', clientRequestId: newRequestId(),
    })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    await expect(h.desk.client.call('goals.set', {
      conversationId: 'conv-trig', objective: 'Never allowed', clientRequestId: newRequestId(),
    })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });

    for (const convId of ['conv-sched', 'conv-trig']) {
      const convDir = join(h.store.dataDir, 'conversations', convId);
      mkdirSync(convDir, { recursive: true });
      writeFileSync(join(convDir, 'messages.jsonl'), JSON.stringify({ id: 'u1', role: 'user', content: 'Keep going', timestamp: NOW, loopId: 'run-followup' }) + '\n');
      const res = await h.service.goals.manageGoal(
        convId,
        { action: 'create', objective: 'Loop forever' },
        { conversationId: convId, loopId: 'run-followup', initiatedBy: 'user', interactionMode: 'foreground' },
      );
      expect(res.goal).toBeNull();
      expect(res.result).toMatch(/Error:/);
    }
  } finally {
    await h.close();
  }
});

it('persists goal round baselines in runs so idle rounds are still counted after a daemon restart', async () => {
  const h = await open({ blockStart: true });
  try {
    h.store.db.prepare("INSERT INTO conversations(id,title,location,status,permission_mode,model,created_at,updated_at) VALUES('c-rst','T','cloud','idle','smart','{\"providerId\":\"p\",\"modelId\":\"m\"}',1,1)").run();
    const set = await h.desk.client.call('goals.set', { conversationId: 'c-rst', objective: 'OBJ', clientRequestId: newRequestId() });
    if (!set.ok) throw new Error('expected ok');
    const run0 = h.store.db.prepare("SELECT id, goal_id, goal_revision FROM runs WHERE conversation_id = 'c-rst'").get() as { id: string; goal_id: string; goal_revision: number };
    h.store.db.prepare("UPDATE runs SET state = 'finished' WHERE id = ?").run(run0.id);
    h.service.goals.onRunSettled('c-rst', 'completed', { id: run0.goal_id, revision: run0.goal_revision });
    await vi.advanceTimersByTimeAsync(0);
    expect(readConversationGoal(h.store, 'c-rst')?.state.roundsStarted).toBe(1);

    const run1 = h.store.db.prepare("SELECT id, goal_id, goal_revision, goal_round_tool_calls FROM runs WHERE conversation_id = 'c-rst' AND source = 'goal'").get() as {
      id: string; goal_id: string; goal_revision: number; goal_round_tool_calls: number | null;
    };
    expect(run1.goal_round_tool_calls).toBe(0);

    // Simulate daemon restart mid-Round 1: process-local inFlightRounds is cleared.
    resetGoalDriverForTest();
    vi.advanceTimersByTime(5_000);

    h.store.db.prepare("UPDATE runs SET state = 'finished' WHERE id = ?").run(run1.id);
    h.service.goals.onRunSettled('c-rst', 'no_progress', { id: run1.goal_id, revision: run1.goal_revision }, {
      goalId: run1.goal_id, revision: run1.goal_revision, toolCalls: run1.goal_round_tool_calls!,
    });

    const afterIdle = readConversationGoal(h.store, 'c-rst')?.state;
    expect(afterIdle?.consecutiveIdleRounds).toBe(1);
    expect(afterIdle?.elapsedMs).toBeGreaterThanOrEqual(5_000);

    // Round 2 starts, daemon restarts again, and Round 2 finishes with a new tool call in the ledger:
    // consecutiveIdleRounds resets back to 0 using the persisted baseline.
    await vi.advanceTimersByTimeAsync(0);
    const run2 = h.store.db.prepare("SELECT id, goal_id, goal_revision, goal_round_tool_calls FROM runs WHERE conversation_id = 'c-rst' AND source = 'goal' AND state = 'queued'").get() as {
      id: string; goal_id: string; goal_revision: number; goal_round_tool_calls: number | null;
    };
    expect(run2.goal_round_tool_calls).toBe(0);
    resetGoalDriverForTest();
    const convDir = join(h.store.dataDir, 'conversations', 'c-rst');
    mkdirSync(convDir, { recursive: true });
    writeFileSync(join(convDir, 'messages.jsonl'), JSON.stringify({
      id: 'a1', role: 'assistant', content: 'Working', timestamp: NOW + 6_000,
      toolCalls: [{ id: 'tc1', name: 'read_file', input: { path: 'a.txt' }, result: 'ok' }],
    }) + '\n');
    h.store.db.prepare("UPDATE runs SET state = 'finished' WHERE id = ?").run(run2.id);
    h.service.goals.onRunSettled('c-rst', 'completed', { id: run2.goal_id, revision: run2.goal_revision }, {
      goalId: run2.goal_id, revision: run2.goal_revision, toolCalls: run2.goal_round_tool_calls!,
    });
    expect(readConversationGoal(h.store, 'c-rst')?.state.consecutiveIdleRounds).toBe(0);
  } finally {
    await h.close();
  }
});

it('writes goal.json and emits goal.changed only after the SQLite transaction commits', async () => {
  const h = await open({ blockStart: true });
  try {
    h.store.db.prepare("INSERT INTO conversations(id,title,location,status,permission_mode,model,created_at,updated_at) VALUES('c-rb','T','cloud','idle','smart','{\"providerId\":\"p\",\"modelId\":\"m\"}',1,1)").run();
    h.store.db.exec("CREATE TEMP TRIGGER fail_runs_insert BEFORE INSERT ON runs BEGIN SELECT RAISE(ABORT, 'simulated run insert failure'); END");

    await expect(h.desk.client.call('goals.set', {
      conversationId: 'c-rb', objective: 'SHOULD_ROLL_BACK', clientRequestId: newRequestId(),
    })).rejects.toMatchObject({ code: RpcErrorCode.internalError });

    expect(h.store.db.prepare("SELECT count(*) AS n FROM goal_state WHERE conversation_id = 'c-rb'").get()).toEqual({ n: 0 });
    expect(existsSync(join(h.store.dataDir, 'conversations', 'c-rb', 'goal.json'))).toBe(false);
    expect(h.goalEvents('c-rb')).toEqual([]);
  } finally {
    await h.close();
  }
});

it('records goal_id and goal_revision on the first handoff run when transferring a conversation with a goal', async () => {
  const h = await open({ blockStart: true });
  try {
    const { conversationId, package: packet } = handoffToCloudFixture.params;
    expect(packet.goal).toMatchObject({ state: { id: 'goal-1', revision: 1 }, armed: true });
    await h.desk.client.call('handoff.toCloud', {
      conversationId,
      locationRevision: 0,
      clientRequestId: newRequestId(),
      origin: { deviceId: h.desk.device.deviceId },
      package: { ...packet, queuedInputs: [] },
    } as never);

    expect(getGoal(conversationId)?.id).toBe('goal-1');
    expect(JSON.parse(readFileSync(join(h.store.dataDir, 'conversations', conversationId, 'goal.json'), 'utf8')).id).toBe('goal-1');
    const run = h.store.db.prepare('SELECT source, goal_id, goal_revision FROM runs WHERE conversation_id = ?').get(conversationId);
    expect(run).toEqual({ source: 'handoff', goal_id: 'goal-1', goal_revision: 1 });
  } finally {
    await h.close();
  }
});

it('refuses goals.continue for conversations on a device, deleted, or moving', async () => {
  const h = await open({ blockStart: true });
  try {
    const id = 'c-moved';
    h.store.db.prepare("INSERT INTO conversations(id,title,location,device_id,status,created_at,updated_at) VALUES(?,'Moved','device','dev-1','stopped',1,1)").run(id);
    const dir = join(h.store.dataDir, 'conversations', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'goal.json'), JSON.stringify({
      id: 'goal-1', revision: 4, objective: 'Old goal', phase: 'blocked',
      blockedReason: { code: 'round-limit', message: 'limit' },
      maxRounds: 5, roundsStarted: 5, consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 2,
    }));

    await expect(h.call('goals.continue', { conversationId: id }))
      .rejects.toMatchObject({ code: RpcErrorCode.notFound, message: 'Conversation not found' });
    expect(h.store.db.prepare('SELECT count(*) AS n FROM goal_state WHERE conversation_id = ?').get(id)).toEqual({ n: 0 });

    h.store.db.prepare("UPDATE conversations SET location='cloud', device_id=NULL, deleted_at=3 WHERE id=?").run(id);
    await expect(h.call('goals.continue', { conversationId: id }))
      .rejects.toMatchObject({ code: RpcErrorCode.notFound, message: 'Conversation not found' });

    h.store.db.prepare('UPDATE conversations SET deleted_at=NULL WHERE id=?').run(id);
    const setting = h.store.db.prepare("INSERT INTO settings(key,value,updated_at,updated_by_device_id) VALUES(?,'request-1',1,?)");
    setting.run(`handoff:pending:${id}`, h.desk.device.deviceId);
    setting.run(PENDING_MIRROR_PREFIX + id, h.desk.device.deviceId);
    await expect(h.call('goals.continue', { conversationId: id }))
      .rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled, message: 'This conversation is moving' });
  } finally {
    await h.close();
  }
});

it('pushes worker.goal notifications to a running worker on goal changes and passes goalState to Round 0 worker.start', async () => {
  const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  const startCalls: Array<Record<string, unknown>> = [];
  const exits: Array<() => void> = [];
  const spawnSpy = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(() => {
    let running = true;
    const exit = Promise.withResolvers<number>();
    exits.push(() => {
      if (!running) return;
      running = false;
      exit.resolve(0);
    });
    return {
      exited: exit.promise,
      stderr: () => '',
      running: () => running,
      request: async (method, params) => {
        if (method === 'worker.start') startCalls.push(params);
        return { ok: true };
      },
      notify: (method, params) => { notifications.push({ method, params }); },
      kill: async () => {
        if (running) { running = false; exit.resolve(-1); }
        return exit.promise;
      },
    };
  });

  const h = await open();
  try {
    const created = await h.desk.client.call('tasks.create', {
      message: 'INITIAL_GOAL',
      permissionMode: 'smart',
      model: { providerId: 'p', modelId: 'm' },
      workspace: { kind: 'empty' },
      origin: { deviceId: h.desk.device.deviceId },
      goal: { objective: 'INITIAL_GOAL' },
      clientRequestId: newRequestId(),
    }) as { conversationId: string; queuePosition?: number; goal?: { state: { id: string } } };
    const convId = created.conversationId;
    const goalId = created.goal!.state.id;

    await vi.waitFor(() => expect(startCalls).toHaveLength(1));
    expect(startCalls[0]).toMatchObject({
      conversationId: convId,
      goalState: expect.objectContaining({ id: goalId, objective: 'INITIAL_GOAL', phase: 'active', revision: 1 }),
    });

    await h.call('goals.edit', { conversationId: convId, goalId, objective: 'UPDATED_GOAL' });
    await h.call('goals.clear', { conversationId: convId, goalId });
    await h.call('goals.set', { conversationId: convId, objective: 'REPLACED_GOAL' });

    expect(notifications).toEqual([
      { method: 'worker.goal', params: { runId: startCalls[0].runId, goalState: expect.objectContaining({ id: goalId, objective: 'UPDATED_GOAL', revision: 2 }) } },
      { method: 'worker.goal', params: { runId: startCalls[0].runId, goalState: null } },
      { method: 'worker.goal', params: { runId: startCalls[0].runId, goalState: expect.objectContaining({ objective: 'REPLACED_GOAL', phase: 'active', revision: 1 }) } },
    ]);
  } finally {
    spawnSpy.mockRestore();
    for (const end of exits) end();
    await h.close();
  }
});
