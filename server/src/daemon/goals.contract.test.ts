import { execFileSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { getGoal } from '@/core/goal/goalService';
import { GOAL_MAX_IDLE_ROUNDS } from '@/core/goal/goalTypes';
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
import { createPayload } from '../backup/create';
import * as backupOperations from '../backup/operations';
import { prepareRestoreDatabase } from '../backup/restore';
import { unpackPayload } from '../backup/verify';
import { DockerDriver, dockerCreateArgs } from '../env/dockerDriver';
import { environmentParameters, type EnvDriver, type EnvironmentOptions, type RuntimeEnvDriver } from '../env/driver';
import { createEventLog, type EventRecord } from '../link/events';
import { PairingService } from '../link/pairing';
import * as linkServices from '../link/services';
import { MethodRouter, SessionRegistry, type MethodContext } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import { AutomationService } from '../scheduler/timer';
import { createWebhookServer } from '../scheduler/webhooks';
import { openStore, StorageFailure } from '../store/store';
import * as storeProcess from '../store/store';
import { registerDevice } from '../store/devices';
import { createServerIdentity } from '../store/identity';
import { DATA_EPOCH_SQL, setSetting } from '../store/settings';
import { testStore } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import * as adminSocket from './adminSocket';
import { locationRevision } from './conversationNow';
import { readConversationGoal } from './goals';
import { registerHandoffMethods } from './handoff';
import { pendingHandoff } from './moves';
import { startDaemon } from './main';
import { endInputs } from './inputs';
import { createMigration } from './migration';
import { PENDING_MIRROR_PREFIX } from './mirrors';
import { needsEnvironmentCleanup, queuePositions } from './queue';
import { commandOutputDirectory, commandOutputPath } from './recovery';
import { registerRunMethods, RunService } from './runs';
import { localSpaceMeter, registerStorageMethods } from './storage';
import * as workerProcess from './workerProcess';
import { openFileSession } from './testing/fileServer';
import { LocalConnectorDriver, LocalEnvDriver } from './testing/localEnvDriver';
import { waitForEnvironmentCleanup, waitForWorkerEnd } from './testing/runFixture';
import { pendingItems } from './waits';
import { createTasks, registerTaskMethods } from './workspaces';

// The five `/goal` methods of a cloud conversation against the shared fixtures. The
// conversation has a run waiting for an answer, so no request here starts a worker.

const NOW = 1_796_860_800_000;
const ID = setRequest.params.conversationId;
const launchWorker = workerProcess.spawnWorker;

async function open(opts: { cpus?: number; blockStart?: boolean; mountWorkspace?: boolean; totalMemoryBytes?: number } = {}, database = testStore()) {
  const { store, dispose, clock } = database;
  const events = createEventLog(store);
  const published: EventRecord[] = [];
  const stopListening = events.listen((event) => { published.push(event); });
  const router = new MethodRouter();
  const dir = store.dataDir;
  const pendingEnvs: Array<(err: Error) => void> = [];
  const sync = { ready: true };
  const local = opts.mountWorkspace ? new LocalEnvDriver(join(dir, 'envs'), { dataDir: dir }) : new LocalEnvDriver(dir);
  const envDriver = opts.blockStart
    ? {
        create: () => new Promise<never>((_resolve, reject) => { pendingEnvs.push(reject); }),
        open: () => new Promise<never>((_resolve, reject) => { pendingEnvs.push(reject); }),
        status: local.status.bind(local),
        verifySkills: local.verifySkills.bind(local),
        destroy: (id: string) => local.destroy(id),
      }
    : local;
  const start = (database = store, log = events, imageVersion = 'test', totalMemoryBytes = opts.totalMemoryBytes ?? 4 * 1024 ** 3, pauseDispatch = false) => RunService.start({
    store: database, events: () => log, cpus: opts.cpus ?? 2, totalMemoryBytes,
    settings: () => sync.ready ? { revision: 1, settings: { language: 'en-US', permissionMode: 'smart', activeModel: { providerId: 'p', modelId: 'm' } } } : undefined,
    deviceTools: () => [],
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(dir, 'connector-environments')),
    envDriver, imageVersion, resourceDir: dir, workerPath: join(dir, 'worker.mjs'),
    egress: () => { throw new Error('Unexpected worker request'); } }, pauseDispatch);
  const service = await start();
  let current = service;
  const runs = () => current;
  registerRunMethods(router, runs);
  registerTaskMethods(router, createTasks(store, runs));
  const changes = vi.fn(async (): Promise<[]> => []);
  registerHandoffMethods(router, store, runs, events, changes);
  const registry = new SessionRegistry();
  const desk = await openFileSession(store, { router, events, registry });
  const dispatch = (line: string) => {
    const finish = registry.beginActivity();
    return registry.sessions()[0]['handleLine'](line, finish).finally(finish);
  };
  mkdirSync(join(dir, 'conversations', ID, 'runs'), { recursive: true });
  store.db.prepare("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES(?,'Contracts','cloud','waiting',1,2)").run(ID);
  store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at) VALUES('run',?,'user','waiting','question',1)").run(ID);
  const goalEvents = (conversationId = ID) => published
    .filter((event) => event.type === 'goal.changed' && event.conversationId === conversationId)
    .map((event) => event.payload);
  return {
    store, desk, router, service, published, goalEvents, clock, registry, sync, dispatch, local, changes, events,
    async start(...args: Parameters<typeof start>) {
      const next = await start(...args);
      if (next.store === store) current = next;
      return next;
    },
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
afterEach(async () => { await f.close(); vi.restoreAllMocks(); vi.useRealTimers(); });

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

function obstructWrite(kind: 'workspace' | 'goal' | 'start') {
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
}

async function obstructCreate(kind: 'workspace' | 'goal' | 'start') {
  const { dataDir, db } = f.store;
  obstructWrite(kind);
  const line = JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tasks.create', dataEpoch: f.desk.client.hello!.dataEpoch, params: goalParams(f) });
  const [reply] = await Promise.allSettled([f.dispatch(line)]);
  const row = db.prepare("SELECT id,conversation_id FROM runs WHERE id != 'run' AND state='queued' ORDER BY rowid DESC LIMIT 1").get()!;
  const id = String(row.conversation_id);
  const dir = join(dataDir, 'conversations', id);
  const path = join(dir, 'runs', row.id + '.json');
  if (kind === 'workspace') rmSync(join(dataDir, 'workspaces'));
  else rmSync(kind === 'goal' ? join(dir, 'goal.json.tmp') : path + '.tmp', { recursive: true });
  return { id, dir, path, reply };
}

it.each(['workspace', 'goal', 'start'] as const)('propagates a committed %s write failure out of the RPC session', async (kind) => {
  const { reply, path } = await obstructCreate(kind);
  expect(existsSync(path)).toBe(false);
  expect(reply).toMatchObject({ status: 'rejected', reason: { name: 'StorageFailure', cause: { code: kind === 'workspace' ? 'ENOTDIR' : 'EISDIR' } } });
});

async function restart(check: (service: RunService) => Promise<void>, imageVersion = 'test', totalMemoryBytes?: number) {
  await f.service.halt();
  resetGoalDriverForTest();
  const database = openStore(join(f.store.dataDir, 'abu.db'), f.clock);
  const events = createEventLog(database);
  const off = events.listen(event => { f.published.push(event); });
  let service: RunService | undefined;
  try {
    service = await f.start(database, events, imageVersion, totalMemoryBytes);
    await check(service);
  } finally {
    await service?.halt();
    off();
    database.close();
  }
}

it.each(['directory', 'missing'])('starts the task on restart from its recorded message when its start file was never written (%s)', async kind => {
  const { id, path, dir } = await obstructCreate(kind === 'directory' ? 'workspace' : 'start');
  expect(existsSync(kind === 'directory' ? dir : path)).toBe(false);
  const { spawn } = controlledWorker();
  try {
    await restart(async service => {
      await advance(60_000, service);
      expect(service.activeRun(id)).toMatchObject({ state: 'running', error: null });
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ message: 'Audit reports', hidden: false });
      expect(activation(id)).toMatchObject({ armed: 1 });
    });
  } finally { spawn.mockRestore(); }
});

it.each(['json', 'queuedInput', 'goal', 'deviceTools', 'hidden', 'message', 'unknown'])(
  'fails once and disarms the goal on restart with an invalid start file (%s)', async (kind) => {
    const { id, path } = await obstructCreate('start');
    if (kind === 'json') writeFileSync(path, '{');
    else writeFileSync(path, JSON.stringify({ message: 'Audit', hidden: false, [kind]: { id: 123 } }));
    const { spawn } = controlledWorker();
    try {
      await restart(async service => {
        await advance(60_000, service);
        expect(service.store.db.prepare('SELECT state,error FROM runs WHERE conversation_id=?').all(id))
          .toEqual([{ state: 'failed', error: expect.stringContaining('could not start') }]);
        expect(service.store.db.prepare('SELECT armed,next_retry_at FROM goal_state WHERE conversation_id=?').get(id))
          .toEqual({ armed: 0, next_retry_at: null });
        expect(f.published).toContainEqual(expect.objectContaining({ type: 'run.state', conversationId: id, payload: expect.objectContaining({ state: 'failed' }) }));
        expect(runEvents(id)).toEqual(['failed']);
        expect(spawn).not.toHaveBeenCalled();
      });
    } finally { spawn.mockRestore(); }
  },
);

it.each(['ELOOP', 'EISDIR'])('propagates %s before publishing an interrupted start', async code => {
  const { path, id } = await obstructCreate('start');
  if (code === 'ELOOP') symlinkSync(path, path);
  else mkdirSync(path);
  await expect(restart(async () => {})).rejects.toMatchObject({ name: 'StorageFailure', cause: { code } });
  expect(runEvents(id)).toEqual([]);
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
  db.exec("CREATE TEMP TRIGGER refuse_result BEFORE INSERT ON commands WHEN NEW.request_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'result write failed'); END");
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

function observeWorkers(beforeStart?: () => Promise<void>) {
  const workers: Array<{ handler: workerProcess.WorkerHandler; exit: ReturnType<typeof Promise.withResolvers<number>>; mode: unknown }> = [];
  vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(({ handler }) => {
    const exit = Promise.withResolvers<number>();
    return {
      exited: exit.promise, stderr: () => '', running: () => true,
      request: async (method, params) => {
        if (method === 'worker.settings') await beforeStart?.();
        if (method === 'worker.start') workers.push({ handler, exit, mode: params.mode });
        return { ok: true };
      },
      notify: () => {}, kill: async () => { exit.resolve(-1); return exit.promise; },
    };
  });
  return workers;
}

async function advance(ms = 0, service = f.service) {
  f.clock.advance(ms);
  await vi.advanceTimersByTimeAsync(ms);
  while (service['work'].size) await Promise.all(service['work']);
}

function stopTask(conversationId: string) {
  return f.desk.client.call('tasks.stop', { conversationId, clientRequestId: newRequestId() });
}

async function moveBack(conversationId: string) {
  const requestId = newRequestId();
  await f.desk.client.call('handoff.toDevice.request', {
    conversationId, deviceId: f.desk.device.deviceId, locationRevision: 0, clientRequestId: requestId,
  });
  return () => f.desk.client.call('handoff.cancel', { conversationId, requestId, clientRequestId: newRequestId() });
}

async function settle(worker: ReturnType<typeof observeWorkers>[number], stopReason: string) {
  await worker.handler.request('run.settled', { stopReason, roundsUsed: 1 });
  worker.exit.resolve(0);
  await worker.exit.promise;
}

function saveRetryableError(handler: workerProcess.WorkerHandler) {
  return handler.request('state.save', { expectedRevision: 0, state: {
    status: 'terminal', result: { reason: 'error', retryableLLMError: true },
  } });
}

function activation(id: string) {
  return f.store.db.prepare('SELECT armed,next_retry_at FROM goal_state WHERE conversation_id=?').get(id);
}

function runEvents(id: string) {
  return f.store.db.prepare(`SELECT json_extract(payload,'$.state') AS state FROM events
    WHERE conversation_id=? AND type='run.state' ORDER BY seq`).all(id).map(row => row.state);
}

function delayCleanup() {
  const states = f.service['runStates'];
  const discard = states.discardFile.bind(states);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(states, 'discardFile').mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    await discard(...args);
  });
  return { entered: entered.promise, release: release.resolve };
}

async function ordinaryTask() {
  const { conversationId } = await f.desk.client.call('tasks.create', { ...goalParams(f), goal: undefined });
  await advance();
  return { id: conversationId, runId: f.service.activeRun(conversationId)!.id };
}

async function revokeTask(id: string, action: 'reclaim' | 'delete') {
  const sweep = registerStorageMethods(f.router, f.store, f.service, f.local, localSpaceMeter(f.store.dataDir));
  if (action === 'reclaim') {
    f.store.db.prepare("UPDATE conversations SET location_epoch='old' WHERE id=?").run(id);
    await f.desk.client.call('handoff.reclaim', { conversationId: id, clientRequestId: newRequestId() });
  } else {
    await f.desk.client.call('conversations.delete', { id, clientRequestId: newRequestId() });
  }
  expect(f.store.db.prepare('SELECT state FROM task_environments WHERE conversation_id=?').get(id)).toEqual({ state: 'deleting' });
  return sweep;
}

it.each(['reclaim', 'delete'] as const)('revokes new worker operations on %s but accepts state and settlement', async action => {
  const workers = observeWorkers();
  const { id, runId } = await ordinaryTask();
  const { handler } = workers[0];
  const list = () => handler.request('env.file', { op: 'list', path: { root: 'workspace', path: '' } });
  expect(await list()).toMatchObject({ entries: [] });
  await revokeTask(id, action);
  const denied = { code: -32044 };
  const command = { toolUseId: 'late', cmd: ['echo', 'late'], cwd: '/workspace', env: {}, maxOutputBytes: 512, timeoutMs: 1000 };
  await expect(list()).rejects.toMatchObject(denied);
  await expect(handler.request('env.file', { op: 'write', path: { root: 'workspace', path: 'late' }, data: 'YQ==' })).rejects.toMatchObject(denied);
  await expect(handler.request('env.exec', command)).rejects.toMatchObject(denied);
  await expect(handler.request('env.job.start', { ...command, background: true })).rejects.toMatchObject(denied);
  await expect(handler.request('env.fetch', { toolUseId: 'late', method: 'GET', url: 'https://example.invalid', headers: {} })).rejects.toMatchObject(denied);
  await expect(handler.request('env.cdp', { op: 'read' })).rejects.toMatchObject(denied);
  expect(await handler.request('state.save', { expectedRevision: 0, state: { status: 'running' } })).toMatchObject({ stopRequested: true });
  await settle(workers[0], 'aborted');
  await advance();
  expect(f.service.run(runId).state).toBe('stopped');
});

it.each(['reclaim', 'delete'] as const)('pauses the checked handle on %s even when removal fails', async action => {
  const workers = observeWorkers();
  const { id, runId } = await ordinaryTask();
  const destroy = vi.spyOn(f.local, 'destroy').mockRejectedValueOnce(new Error('Busy'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const sweep = await revokeTask(id, action);
  await settle(workers[0], 'aborted');
  await advance();
  if (action === 'delete') await sweep();
  await advance();
  expect(destroy).toHaveBeenCalledOnce();
  expect(f.service.run(runId)).toMatchObject({ state: 'stopped', env_state: 'paused' });
  expect(f.local.environments.get(id)?.state).toBe('paused');
  expect(f.store.db.prepare('SELECT state FROM task_environments WHERE conversation_id=?').get(id)).toEqual({ state: 'deleting' });
  await advance(30_000);
  if (action === 'delete') await sweep();
  await advance();
  expect(f.service.run(runId).env_state).toBe('none');
  expect(f.local.environments.has(id)).toBe(false);
});

it('pauses a revoked attempt when shutdown kills its worker before settlement', async () => {
  observeWorkers();
  const { id, runId } = await ordinaryTask();
  const open = vi.spyOn(f.local, 'open');
  await revokeTask(id, 'reclaim');
  await f.service.halt();
  expect(open).not.toHaveBeenCalled();
  expect(f.local.environments.get(id)?.state).toBe('paused');
  expect(f.service.run(runId).env_state).toBe('paused');
  expect(needsEnvironmentCleanup(f.store, id)).toBe(true);
});

it.each([['completed', 'finished'], ['error', 'failed'], ['aborted', 'stopped']])(
  'removes the environment after the worker reports %s and keeps its workspace and result', async (reason, state) => {
    const workers = observeWorkers();
    const { id, runId } = await ordinaryTask();
    const { home, workspace } = f.local.environments.get(id)!;
    writeFileSync(join(home, 'installed'), 'temporary');
    writeFileSync(join(workspace, 'report'), 'saved');
    if (reason === 'aborted') await stopTask(id);
    await settle(workers[0], reason);
    await advance();
    expect(f.service.run(runId)).toMatchObject({ state, env_state: 'none' });
    expect(runEvents(id).at(-1)).toBe(state);
    expect(f.local.environments.has(id)).toBe(false);
    expect(existsSync(home)).toBe(false);
    expect(readFileSync(join(workspace, 'report'), 'utf8')).toBe('saved');
  },
);

it('keeps the environment for a run queued while its predecessor is ending', async () => {
  const workers = observeWorkers();
  const { id } = await ordinaryTask();
  const env = f.local.environments.get(id);
  const cleanup = delayCleanup();
  await settle(workers[0], 'completed');
  await cleanup.entered;
  const next = f.service.enqueue({ conversationId: id, source: 'user', message: 'Continue', hidden: false });
  cleanup.release();
  await advance();
  expect(f.service.run(next).state).toBe('running');
  expect(f.local.environments.get(id)).toBe(env);
  await settle(workers[1], 'completed');
  await advance();
  expect(f.local.environments.has(id)).toBe(false);
});

it.each(['creating', 'legacy', 'flag-only', 'upgraded', 'resized'])('checks a %s allocation before a different run can start after restart', async mode => {
  const workers = observeWorkers();
  const { id } = await ordinaryTask();
  const original = f.service.environmentOptions(id);
  const gate = delayCleanup();
  await settle(workers[0], 'completed');
  await gate.entered;
  f.service.setUpdatePause(true);
  const next = f.service.enqueue({ conversationId: id, source: 'user', message: 'Next', hidden: false });
  gate.release();
  await advance();
  await f.service.halt();
  if (mode === 'creating') f.store.db.prepare("UPDATE task_environments SET state='creating' WHERE conversation_id=?").run(id);
  if (mode === 'legacy' || mode === 'flag-only') f.store.db.prepare('DELETE FROM task_environments WHERE conversation_id=?').run(id);
  if (mode === 'flag-only') {
    f.store.db.prepare("UPDATE runs SET env_state='none' WHERE conversation_id=?").run(id);
    f.store.db.prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,'true',1)").run('run:remove-environment:' + id);
  }
  if (mode === 'legacy' || mode === 'resized') {
    const existing = f.local.environments.get(id);
    const destroy = vi.spyOn(f.local, 'destroy');
    await restart(async service => {
      await advance(0, service);
      expect(service.run(next).state).toBe('running');
      expect(destroy).not.toHaveBeenCalled();
      expect(f.local.environments.get(id)).toBe(existing);
    }, 'test', mode === 'resized' ? 8 * 1024 ** 3 : undefined);
    return;
  }
  const removal = holdRemoval();
  const version = mode === 'upgraded' ? 'upgrade' : 'test';
  const create = vi.spyOn(f.local, 'create');
  await restart(async service => {
    try {
      expect(await removal.entered).toBe(id);
      expect(service.run(next).state).toBe('queued');
      expect(removal.destroy.mock.calls).toEqual([[id, environmentParameters(original)]]);
      expect(create).not.toHaveBeenCalled();
    } finally { removal.release(); }
    await advance(0, service);
    expect(service.run(next).state).toBe('running');
    if (mode === 'flag-only') expect(f.store.db.prepare('SELECT 1 FROM settings WHERE key=?').get('run:remove-environment:' + id)).toBeUndefined();
    const expected = { ...original, imageVersion: version };
    expect(create).toHaveBeenCalledWith(id, expected);
  }, version);
});

it('keeps the image and limits of an interrupted run across a daemon upgrade', async () => {
  const workers = observeWorkers();
  const id = await uploadedTask();
  const run = f.service.activeRun(id)!;
  const original = f.service.environmentOptions(id);
  const binding = await checkDockerBinding(id, original);
  await workers[0].handler.request('state.save', { expectedRevision: 0, state: { status: 'running' } });
  const environment = f.local.environments.get(id)!;
  await restart(async service => {
    await advance(0, service);
    expect(service.activeRun(id)?.id).toBe(run.id);
    expect(service.environmentOptions(id)).toEqual(original);
    expect(f.local.environments.get(id)).toBe(environment);
    await settle(workers[1], 'completed');
    await advance(0, service);
    expect(binding.destroy).toHaveBeenCalledWith(id, expect.objectContaining({ imageVersion: 'test' }));
  }, 'upgrade', 8 * 1024 ** 3);
});

async function pendingTask(kind: 'approval' | 'question' | 'localStep', saveState: boolean) {
  const workers = observeWorkers();
  f.local.memoryBytes = 1024 ** 3;
  const { id, runId } = await ordinaryTask();
  const original = f.service.environmentOptions(id);
  const marker = join(f.local.environments.get(id)!.home, 'installed');
  writeFileSync(marker, 'kept');
  if (saveState) await workers[0].handler.request('state.save', {
    expectedRevision: 0, state: { status: 'suspended', loop: { execution: { plannedSteps: [] } } },
  });
  const detail = kind === 'question' ? { payload: { questions: [{ header: 'Review', question: 'Continue?' }] } } : { summary: 'check' };
  await workers[0].handler.request('wait.enter', { kind, toolUseId: 'call', detail });
  return { workers, id, runId, original, marker };
}

async function waitingTask(kind: 'approval' | 'question' | 'localStep', reclaim: boolean, saveState = false) {
  const { workers, id, runId, original, marker } = await pendingTask(kind, saveState);
  await settle(workers[0], 'suspended');
  await advance();
  if (reclaim) {
    await ordinaryTask();
    await settle(workers[1], 'completed');
    await advance();
  }
  expect(f.service.run(runId)).toMatchObject({ state: 'waiting', env_state: reclaim ? 'reclaimed' : 'paused' });
  const item = pendingItems(f.store, runId)[0];
  function answer(service: RunService) {
    if (kind === 'question') service.answerQuestion({ questionId: item.id, revision: item.revision, answer: 'yes', deviceId: null });
    else service.decideApproval({ approvalId: item.id, revision: item.revision, allow: false, deviceId: null });
  }
  return { workers, id, runId, original, marker, answer };
}

function allocation(id: string) {
  return f.store.db.prepare('SELECT * FROM task_environments WHERE conversation_id=?').get(id);
}

function approve(service: RunService, runId: string) {
  const item = pendingItems(service.store, runId)[0];
  service.decideApproval({ approvalId: item.id, revision: item.revision, allow: true, deviceId: null });
}

function upgradeApproval(version: number) {
  const path = join(f.store.dataDir, 'upgrade.db');
  const db = new DatabaseSync(path);
  try {
    const migrations = readdirSync('server/migrations').filter(name => name.endsWith('.sql')).sort();
    for (const name of migrations.slice(0, version)) db.exec(readFileSync(join('server/migrations', name), 'utf8'));
    db.exec('PRAGMA user_version=' + version);
    db.prepare('ATTACH DATABASE ? AS fixture').run(join(f.store.dataDir, 'abu.db'));
    const tables = ['conversations', 'runs', 'approvals'];
    if (version >= 11) tables.push('task_environments');
    for (const table of tables) {
      const columns = db.prepare('SELECT name FROM pragma_table_info(?,?)').all(table, 'main').map(column => column.name);
      db.exec(`INSERT INTO main.${table} SELECT ${columns.join(',')} FROM fixture.${table}`);
    }
  } finally { db.close(); }
  return openStore(path, f.clock);
}

describe('writable layer retention', () => {
  it.each([
    [10, 'paused'], [10, 'running'], [10, 'unavailable'], [10, 'missing'], [10, 'foreign'], [11, 'paused'], [12, 'paused'],
  ] as const)('checks a v%s approval before resuming when the environment is %s', async (version, state) => {
    const { id, runId, original, workers, marker } = await waitingTask('approval', false, true);
    await f.service.halt();
    resetGoalDriverForTest();
    if (state === 'running') f.local.environments.get(id)!.state = 'running';
    if (state === 'missing') await f.local.destroy(id);
    const foreign = state === 'foreign' ? await checkDockerBinding(id, original, true) : undefined;
    const driver: EnvDriver = f.local;
    const status = vi.spyOn(driver, 'status');
    if (foreign) status.mockImplementation(foreign.docker.status.bind(foreign.docker));
    if (state === 'unavailable') status.mockRejectedValueOnce(new Error('Inspection unavailable'));
    const destroy = foreign?.destroy ?? vi.spyOn(driver, 'destroy');
    const store = upgradeApproval(version);
    const record = () => store.db.prepare('SELECT * FROM task_environments WHERE conversation_id=?').get(id);
    const service = await f.start(store, createEventLog(store));
    try {
      await advance(0, service);
      expect(status.mock.calls[0]).toEqual([id, { workspace: original.workspace, imageKind: original.imageKind, imageVersion: original.imageVersion }]);
      expect(destroy).not.toHaveBeenCalled();
      if (state === 'foreign' || state === 'missing') {
        expect(service.run(runId)).toMatchObject({ env_state: 'none', environment_loss: state });
        if (foreign) {
          expect(record()).toBeUndefined();
          expect(foreign.command).not.toHaveBeenCalled();
        }
        approve(service, runId);
        await advance(0, service);
        expect(service.run(runId).state).toBe('failed');
        return;
      }
      expect(record()).toMatchObject({ state: 'ready', operation: null });
      if (state !== 'unavailable') expect(record()?.last_status).toBe('paused');
      approve(service, runId);
      if (state === 'unavailable') {
        await advance(29_999, service);
        expect(status).toHaveBeenCalledOnce();
        expect(service.run(runId).state).toBe('queued');
        expect(service['attempts'].size).toBe(0);
        expect(readFileSync(marker, 'utf8')).toBe('kept');
        await advance(1, service);
      } else await advance(0, service);
      expect(service.activeRun(id)).toMatchObject({ id: runId, state: 'running', environment_loss: null });
      expect(workers[1].mode).toBe('resume');
      expect(readFileSync(marker, 'utf8')).toBe('kept');
      expect(destroy).not.toHaveBeenCalled();
    } finally {
      await service.halt();
      store.close();
    }
  });

  it.each(['inspection', 'recreation'])('retries %s every 30 seconds without repeating logs or queue events', async phase => {
    const { id, runId, workers, marker } = await waitingTask('approval', false, true);
    const inspect = phase === 'inspection';
    if (!inspect) await f.service['pausedEnvironments']()[0].reclaim();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const failure = inspect
      ? vi.spyOn(f.local, 'status').mockRejectedValue(new Error('Inspection unavailable'))
      : vi.spyOn(f.local, 'create').mockRejectedValue(new Error('Cleanup pending'));
    const eventCount = () => f.store.db.prepare('SELECT count(*) AS n FROM events').get()!.n;
    approve(f.service, runId);
    await advance();
    const before = eventCount();
    const calls = inspect ? 2 : 1;
    expect(runEvents(id).at(-1)).toBe('queued');
    try {
      const retries = inspect ? 120 : 21;
      for (let i = 0; i < retries; i++) {
        await advance(29_999);
        expect(failure).toHaveBeenCalledTimes(calls + i);
        expect(log).toHaveBeenCalledOnce();
        await advance(1);
        expect(failure).toHaveBeenCalledTimes(calls + i + 1);
        expect(f.service.run(runId).state).toBe('queued');
        expect(f.service['attempts'].size).toBe(0);
        expect(f.service['freeSlots']()).toBe(1);
      }
    } finally { failure.mockRestore(); }
    expect(log).toHaveBeenCalledTimes(inspect ? 2 : 1);
    expect(info).not.toHaveBeenCalled();
    expect(eventCount()).toBe(before);
    await advance(30_000);
    expect(f.service.run(runId).state).toBe('running');
    expect(runEvents(id).slice(-2)).toEqual(['queued', 'running']);
    expect(workers[1].mode).toBe('resume');
    expect(readFileSync(marker, 'utf8')).toBe('kept');
  });

  it.each(['shutdown', 'restart', 'status failure', 'interrupted recreation', 'lost delete reply', 'late result'])(
    'resumes the original run after %s', async phase => {
      const { id, runId, answer, workers, marker } = await waitingTask('approval', false, true);
      const original = allocation(id)!;
      const destroy = vi.spyOn(f.local, 'destroy');
      if (phase === 'lost delete reply') {
        const handle = f.service['handles'].get(id)!;
        const reclaim = handle.reclaim.bind(handle);
        vi.spyOn(handle, 'reclaim').mockImplementationOnce(async () => {
          await reclaim();
          throw new Error('runsc deleted its record before returning an error');
        });
      }
      await f.service['pausedEnvironments']()[0].reclaim();
      expect(allocation(id)?.last_status).toBe('reclaimed');
      if (phase === 'shutdown') {
        await f.service.halt();
        expect(f.service.run(runId).state).toBe('waiting');
      } else if (phase === 'restart' || phase === 'interrupted recreation') {
        f.service.setUpdatePause(true);
        answer(f.service);
        await f.service.halt();
        if (phase === 'interrupted recreation') {
          f.store.db.prepare("UPDATE task_environments SET operation='recreate' WHERE conversation_id=?").run(id);
        }
      } else {
        if (phase === 'late result') {
          const create = f.local.create.bind(f.local);
          vi.spyOn(f.local, 'create').mockImplementationOnce(async (...args) => {
            const handle = await create(...args);
            f.service.beginShutdown();
            return handle;
          });
        } else if (phase === 'lost delete reply') {
          vi.spyOn(f.local, 'create').mockRejectedValueOnce(new Error('Environment already exists'));
        } else vi.spyOn(f.local, 'status').mockRejectedValueOnce(new Error('Inspection unavailable'));
        answer(f.service);
        await advance();
        if (phase !== 'late result') {
          expect(f.service.run(runId).state).toBe('queued');
          expect(f.service['attempts'].size).toBe(0);
        }
        await f.service.halt();
      }
      expect(readFileSync(marker, 'utf8')).toBe('kept');
      expect(allocation(id)).toMatchObject({ state: 'ready', options: original.options });
      await restart(async service => {
        if (phase === 'shutdown') answer(service);
        await advance(0, service);
        expect(service.activeRun(id)).toMatchObject({ id: runId, state: 'running', environment_loss: null });
        expect(workers).toHaveLength(2);
        expect(workers[1].mode).toBe('resume');
        expect(allocation(id)).toMatchObject({ state: 'ready', operation: null, options: original.options });
        expect(readFileSync(marker, 'utf8')).toBe('kept');
        expect(destroy).not.toHaveBeenCalled();
      });
    });

  it('retains the original run when measuring another paused environment fails', async () => {
    const { id, runId, workers, marker, answer } = await waitingTask('approval', false, true);
    await f.service['pausedEnvironments']()[0].reclaim();
    const other = await ordinaryTask();
    await workers[1].handler.request('wait.enter', { kind: 'approval', toolUseId: 'other', detail: { summary: 'check' } });
    await settle(workers[1], 'suspended');
    await advance();
    vi.spyOn(f.service['handles'].get(other.id)!, 'memoryCurrent').mockRejectedValueOnce(new Error('Measurement unavailable'));
    answer(f.service);
    await advance();
    expect(f.service.run(runId).state).toBe('queued');
    expect(allocation(id)?.state).toBe('ready');
    await advance(30_000);
    expect(f.service.activeRun(id)).toMatchObject({ id: runId, state: 'running' });
    expect(workers[2].mode).toBe('resume');
    expect(readFileSync(marker, 'utf8')).toBe('kept');
  });

  it.each([true, false])('rechecks a failed recreation without occupying a slot with status available=%s', async available => {
    const { id, runId, answer, workers, marker } = await waitingTask('approval', false, true);
    await f.service['pausedEnvironments']()[0].reclaim();
    const create = vi.spyOn(f.local, 'create').mockImplementationOnce(async () => {
      if (!available) vi.spyOn(f.local, 'status').mockRejectedValueOnce(new Error('Inspection unavailable'));
      throw new Error('Cleanup pending');
    });
    answer(f.service);
    await advance();
    expect(allocation(id)).toMatchObject({ state: 'ready', operation: null, last_status: 'reclaimed' });
    expect(f.service.activeRun(id)).toMatchObject({ id: runId, state: 'queued' });
    expect(f.service['attempts'].size).toBe(0);
    await advance(29_999);
    expect(create).toHaveBeenCalledOnce();
    await advance(1);
    expect(f.service.activeRun(id)).toMatchObject({ id: runId, state: 'running' });
    expect(workers[1].mode).toBe('resume');
    expect(readFileSync(marker, 'utf8')).toBe('kept');
  });
});

it('keeps a queued approval through a handoff while recreation is pending', async () => {
  const { id, runId, answer, marker } = await waitingTask('approval', false, true);
  await f.service['pausedEnvironments']()[0].reclaim();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(f.local, 'create').mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    throw new Error('Recreation unavailable');
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  answer(f.service);
  await entered.promise;
  const queue = () => f.store.db.prepare('SELECT * FROM run_queue WHERE run_id=?').get(runId);
  const position = queue();
  const cancel = await moveBack(id);
  release.resolve();
  await advance();
  expect(f.service.run(runId).state).toBe('stoppedForHandoff');
  await cancel();
  await advance();
  expect(queue()).toEqual(position);
  await advance(30_000);
  expect(f.service.run(runId).state).toBe('running');
  expect(readFileSync(marker, 'utf8')).toBe('kept');
});

it('retires a queued run reclaimed during acquisition before accepting another cloud handoff on restart', async () => {
  const workers = observeWorkers();
  const id = await uploadedTask();
  const runId = f.service.activeRun(id)!.id;
  await workers[0].handler.request('state.save', {
    expectedRevision: 0, state: { status: 'suspended', loop: { execution: { plannedSteps: [] } } },
  });
  await workers[0].handler.request('wait.enter', { kind: 'approval', toolUseId: 'reclaim-gate', detail: { summary: 'Approve' } });
  await settle(workers[0], 'suspended');
  await advance();

  const { id: otherId, runId: firstOther } = await ordinaryTask();
  await settle(workers[1], 'completed');
  await advance();
  expect(f.service.run(firstOther).state).toBe('finished');

  f.store.db.prepare("UPDATE conversations SET location_epoch='old' WHERE id=?").run(id);

  const enteredStatus = Promise.withResolvers<void>();
  const releaseStatus = Promise.withResolvers<void>();
  const rawStatus = f.local.status.bind(f.local);
  vi.spyOn(f.local, 'status').mockImplementationOnce(async target => {
    const state = await rawStatus(target);
    enteredStatus.resolve();
    await releaseStatus.promise;
    return state;
  });

  approve(f.service, runId);
  await enteredStatus.promise;
  expect(f.service.run(runId)).toMatchObject({ state: 'queued', stop_at_step_boundary: 0 });
  expect(f.service['attempts'].has(runId)).toBe(true);

  expect(await f.desk.client.call('handoff.reclaim', { conversationId: id, clientRequestId: newRequestId() })).toEqual({ ok: true });
  expect(f.service.run(runId)).toMatchObject({
    state: 'queued',
    stop_at_step_boundary: 1,
    error: 'restoredElsewhere',
  });

  const halting = f.service.halt();
  releaseStatus.resolve();
  await halting;

  vi.spyOn(console, 'error').mockImplementation(() => {});
  const destroy = vi.spyOn(f.local, 'destroy').mockRejectedValue(new Error('Environment busy'));
  const { package: packet } = methods['handoff.toCloud'].params.parse(handoffToCloudFixture.params);

  resetGoalDriverForTest();
  const service = await f.start();
  try {
    await advance(0, service);
    expect(service.run(runId)).toMatchObject({
      state: 'stopped',
      stop_at_step_boundary: 1,
      error: 'restoredElsewhere',
    });
    expect(service.store.db.prepare('SELECT run_id FROM run_queue WHERE run_id=?').get(runId)).toBeUndefined();

    service.setUpdatePause(true);
    const otherRun = service.enqueue({ conversationId: otherId, source: 'user', message: 'Other', hidden: false });
    expect(queuePositions(service.store)).toEqual([
      { runId: otherRun, conversationId: otherId, position: 0 },
    ]);
    service.setUpdatePause(false);
    await advance(0, service);
    expect(service.run(otherRun).state).toBe('running');
    await settle(workers[2], 'completed');
    await advance(0, service);

    expect(await f.desk.client.call('handoff.toCloud', {
      conversationId: id,
      locationRevision: locationRevision(service.store, id),
      clientRequestId: newRequestId(),
      origin: { deviceId: f.desk.device.deviceId },
      package: { ...packet, goal: null, queuedInputs: [{ id: 'q-input-1', text: 'New cloud turn', timestamp: 100 }] },
    })).toEqual({ ok: true });
    await advance(0, service);

    const handedOff = service.activeRun(id);
    expect(handedOff?.id).toBeDefined();
    expect(handedOff?.id).not.toBe(runId);
    expect(service.pendingHandoffInputs(id)).toEqual([]);

    destroy.mockRestore();
    await advance(59_999, service);
    expect(service.run(handedOff!.id).state).toBe('queued');
    await advance(1, service);
    expect(service.run(handedOff!.id).state).toBe('running');
    await settle(workers[3], 'completed');
    await advance(0, service);
  } finally {
    await service.halt();
  }
});

it.each(['inspection', 'rebuild', 'mixed'])('keeps queue entries across concurrent %s retries', async phase => {
  const workers = observeWorkers();
  const runs: string[] = [];
  const ids: string[] = [];
  for (let i = 0; i < 16; i++) {
    const { id, runId } = await ordinaryTask();
    ids.push(id);
    runs.push(runId);
    await workers[i].handler.request('state.save', { expectedRevision: 0, state: { status: 'suspended', loop: { execution: { plannedSteps: [] } } } });
    await workers[i].handler.request('wait.enter', { kind: 'approval', toolUseId: 'call-' + i, detail: { summary: 'Approve' } });
    await settle(workers[i], 'suspended');
    await advance();
    await f.service['pausedEnvironments']().find(env => env.conversationId === id)!.reclaim();
  }
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const inspect = vi.spyOn(f.local, 'status').mockImplementation(async id => {
    if (phase === 'inspection' || (phase === 'mixed' && ids.indexOf(id) % 2)) throw new Error('Inspection unavailable');
    return LocalEnvDriver.prototype.status.call(f.local, id);
  });
  const rebuild = vi.spyOn(f.local, 'create').mockRejectedValue(new Error('Recreation unavailable'));
  for (const run of runs) {
    approve(f.service, run);
    await advance();
  }
  const queue = () => f.store.db.prepare('SELECT * FROM run_queue ORDER BY enqueued_seq').all();
  const before = queue();
  expect(before.map(row => row.run_id)).toEqual(runs);
  for (let round = 0; round < 3; round++) {
    const seq = f.events.currentSeq();
    inspect.mockClear();
    rebuild.mockClear();
    await advance(30_000);
    expect(f.service['inspecting'].size).toBe(16);
    expect(f.service['freeSlots']()).toBe(1);
    expect(new Set(inspect.mock.calls.map(([id]) => id))).toEqual(new Set(ids));
    expect(rebuild).toHaveBeenCalledTimes(phase === 'inspection' ? 0 : phase === 'mixed' ? 8 : 16);
    expect(f.events.since(seq)).toHaveLength(0);
    expect(queue()).toEqual(before);
  }
  inspect.mockRestore();
  rebuild.mockRestore();
  await advance(30_000);
  expect(f.service.run(runs[0]).state).toBe('running');
  expect(queue()).toEqual(before.slice(1));
});

describe('writable layer removal', () => {
  it('removes a legacy layer with its recorded image before starting a new run', async () => {
    const { id, runId, original, marker } = await waitingTask('approval', false, true);
    await f.service.halt();
    f.store.db.prepare('DELETE FROM task_environments WHERE conversation_id=?').run(id);
    const { docker, destroy, command } = await checkDockerBinding(id, original);
    const driver: EnvDriver = f.local;
    const status = vi.spyOn(driver, 'status').mockImplementation(docker.status.bind(docker));
    command.mockRejectedValueOnce(new Error('Busy'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await restart(async service => {
      await advance(0, service);
      expect(allocation(id)?.state).toBe('deleting');
      expect(JSON.parse(String(allocation(id)?.options))).toEqual(original);
      expect(service.run(runId)).toMatchObject({ environment_loss: 'changed', env_state: 'none' });
      expect(readFileSync(marker, 'utf8')).toBe('kept');
      await advance(30_000, service);
      expect(allocation(id)).toBeUndefined();
      expect(existsSync(marker)).toBe(false);
      expect(destroy).toHaveBeenLastCalledWith(id, environmentParameters(original));
      expect(command).toHaveBeenLastCalledWith(['rm', '--force', 'a'.repeat(64)]);
      approve(service, runId);
      await advance(0, service);
      expect(service.run(runId)).toMatchObject({ state: 'failed', environment_loss: 'changed', error: 'environmentLost' });
      status.mockRestore();
      destroy.mockRestore();
      const next = service.enqueue({ conversationId: id, source: 'user', message: 'Next', hidden: false });
      await advance(0, service);
      expect(service.run(next).state).toBe('running');
      expect(service.environmentOptions(id).imageVersion).toBe('upgrade');
    }, 'upgrade');
  });

  it.each(['foreign', 'changed'] as const)('preserves a committed deletion after a failed pause confirms %s', async loss => {
    const { id, original } = await waitingTask('approval', false, true);
    f.store.db.prepare("UPDATE task_environments SET state='deleting' WHERE conversation_id=?").run(id);
    const driver: EnvDriver = f.local;
    const recorded = { workspace: original.workspace, imageKind: original.imageKind, imageVersion: 'other' };
    vi.spyOn(driver, 'status').mockResolvedValueOnce('running')
      .mockResolvedValueOnce(loss === 'foreign' ? loss : { status: loss, recorded });
    vi.spyOn(f.service['handles'].get(id)!, 'pause').mockRejectedValueOnce(new Error('Environment changed during pause'));
    await f.service['quiesceEnvironment'](id);
    expect(allocation(id)).toMatchObject({ state: 'deleting', last_status: loss });
    expect(JSON.parse(String(allocation(id)?.options))).toEqual(original);
  });

  it.each(['foreign', 'changed'] as const)('finishes a %s inspection after a failed startup pause', async loss => {
    const { id, runId, original } = await waitingTask('approval', false, true);
    await f.service.halt();
    if (loss === 'foreign') await f.local.destroy(id);
    const driver: EnvDriver = f.local;
    const recorded = { workspace: original.workspace, imageKind: original.imageKind, imageVersion: 'previous' };
    const inspect = vi.spyOn(driver, 'status').mockResolvedValueOnce('running')
      .mockResolvedValueOnce(loss === 'foreign' ? loss : { status: loss, recorded });
    vi.spyOn(driver, 'open').mockRejectedValueOnce(new Error('Environment changed during pause'));
    const destroy = vi.spyOn(driver, 'destroy').mockImplementation(async target => {
      expect(allocation(target)).toMatchObject({ state: 'deleting' });
      expect(JSON.parse(String(allocation(target)?.options))).toEqual({ ...recorded, limits: original.limits });
      await LocalEnvDriver.prototype.destroy.call(f.local, target);
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await restart(async service => {
      await advance(0, service);
      approve(service, runId);
      await advance(0, service);
      expect(service.run(runId)).toMatchObject({ state: 'failed', environment_loss: loss, env_state: 'none', error: 'environmentLost' });
      expect(allocation(id)).toBeUndefined();
      if (loss === 'changed') expect(destroy).toHaveBeenCalledExactlyOnceWith(id, recorded);
      else expect(destroy).not.toHaveBeenCalled();
      inspect.mockRestore();
      destroy.mockRestore();
      const next = service.enqueue({ conversationId: id, source: 'user', message: 'Next', hidden: false });
      await advance(0, service);
      expect(service.run(next).state).toBe('running');
    });
  });
  it('reports a changed binding only when the original run fails to resume', async () => {
    const { id, runId, original } = await waitingTask('approval', false, true);
    const { docker, destroy, command } = await checkDockerBinding(id, original, true);
    const driver: EnvDriver = f.local;
    vi.spyOn(driver, 'status').mockImplementation(docker.status.bind(docker));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    approve(f.service, runId);
    await advance();
    expect(f.service.run(runId)).toMatchObject({ state: 'failed', env_state: 'none', environment_loss: 'foreign', error: 'environmentLost' });
    expect(f.published).toContainEqual(expect.objectContaining({ type: 'run.state', conversationId: id,
      payload: { conversationId: id, runId, inputId: runId, state: 'failed', reason: 'environmentLost' } }));
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(runId), id, expect.objectContaining({ message: 'Environment ownership changed' }));
    expect(allocation(id)).toBeUndefined();
    expect(destroy).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  });

  it.each(['privileged isolation', 'no isolated accounts'] as const)(
    'removes its own container with %s through the recorded parameters', async kind => {
      const { id, runId, original } = await waitingTask('approval', false, true);
      const { docker, destroy, command, inspected } = await checkDockerBinding(id, original);
      if (kind === 'privileged isolation') inspected.HostConfig.Privileged = true;
      else inspected.Config.Labels['org.abu.isolated-accounts'] = '0';
      const driver: EnvDriver = f.local;
      vi.spyOn(driver, 'status').mockImplementation(docker.status.bind(docker));
      vi.spyOn(console, 'error').mockImplementation(() => {});

      approve(f.service, runId);
      await advance();

      const recorded = { workspace: original.workspace, imageKind: original.imageKind, imageVersion: original.imageVersion };
      expect(f.service.run(runId)).toMatchObject({ state: 'failed', env_state: 'none', environment_loss: 'changed', error: 'environmentLost' });
      expect(destroy).toHaveBeenCalledExactlyOnceWith(id, recorded);
      expect(command).toHaveBeenCalledExactlyOnceWith(['rm', '--force', inspected.Id]);
      expect(allocation(id)).toBeUndefined();
    },
  );

  it.each(['malformed binding', 'mismatched mount'] as const)(
    'clears the ready registration without retrying when a container with Abu labels has %s', async kind => {
      const { id, runId, original } = await waitingTask('approval', false, true);
      const { docker, destroy, command, inspected } = await checkDockerBinding(id, original);
      if (kind === 'malformed binding') {
        inspected.Config.Labels['org.abu.binding'] = 'not-valid-json';
      } else {
        inspected.HostConfig.Memory = 0;
        inspected.HostConfig.MemorySwap = 0;
        inspected.HostConfig.Mounts[0].VolumeOptions = { Subpath: 'workspaces/foreign' };
      }
      const driver: EnvDriver = f.local;
      const status = vi.spyOn(driver, 'status').mockImplementation(docker.status.bind(docker));

      approve(f.service, runId);
      await advance();

      expect(f.service.run(runId)).toMatchObject({ state: 'failed', env_state: 'none', environment_loss: 'foreign', error: 'environmentLost' });
      expect(f.store.db.prepare('SELECT * FROM run_queue').all()).toEqual([]);
      expect(allocation(id)).toBeUndefined();
      expect(destroy).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalled();
      status.mockClear();
      await advance(30_000);
      expect(status).not.toHaveBeenCalled();
    },
  );

  it('releases the queue when an interrupted run finds a replacement Docker container after restart', async () => {
    const workers = observeWorkers();
    const { id, runId } = await ordinaryTask();
    await workers[0].handler.request('state.save', { expectedRevision: 0, state: { status: 'running' } });
    const original = f.service.environmentOptions(id);
    await f.service.halt();
    await f.local.destroy(id);
    const { docker, destroy, command } = await checkDockerBinding(id, original, true);
    const driver: EnvDriver = f.local;
    const inspected = Promise.withResolvers<void>();
    const status = vi.spyOn(driver, 'status').mockImplementation(async (...args) => {
      await inspected.promise;
      return docker.status(...args);
    });
    await restart(async service => {
      inspected.resolve();
      expect(service.run(runId).state).toBe('queued');
      await advance(0, service);
      expect(service.run(runId)).toMatchObject({ state: 'failed', env_state: 'none', environment_loss: 'foreign' });
      expect(service.store.db.prepare('SELECT * FROM run_queue').all()).toEqual([]);
      expect(allocation(id)).toBeUndefined();
      expect(destroy).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalled();
      status.mockRestore();
      destroy.mockRestore();
      const next = service.enqueue({ conversationId: id, source: 'user', message: 'Next', hidden: false });
      await advance(0, service);
      expect(service.run(next).state).toBe('running');
      expect(workers[1].mode).toBe('new');
    });
  });

  it.each(['delete', 'reclaim'] as const)('removes the revoked conversation on %s', async action => {
    const { id, marker } = await waitingTask('approval', false, true);
    const sweep = await revokeTask(id, action);
    await advance();
    await sweep();
    expect(allocation(id)).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
  });

  it.each(['completed', 'error', 'stop'])('removes the last run environment on %s', async outcome => {
    const workers = observeWorkers();
    const { id } = await ordinaryTask();
    const marker = join(f.local.environments.get(id)!.home, 'installed');
    writeFileSync(marker, 'kept');
    if (outcome === 'stop') await stopTask(id);
    await settle(workers[0], outcome === 'stop' ? 'aborted' : outcome);
    await advance();
    expect(allocation(id)).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
  });

  it('removes the registered environment on a workspace change', async () => {
    const { id, marker, original } = await waitingTask('approval', false, true);
    const destroy = vi.spyOn(f.local, 'destroy');
    f.store.db.prepare("UPDATE conversations SET workspace_id='changed' WHERE id=?").run(id);
    f.service.checkIdleEnvironment(id);
    await advance();
    expect(destroy).toHaveBeenCalledWith(id, environmentParameters(original));
    expect(allocation(id)).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
  });

  it('removes the registered environment before restoring a backup', async () => {
    const { id, marker } = await waitingTask('approval', false, true);
    await f.service.halt();
    await f.service.disposeRestoreEnvironments();
    expect(allocation(id)).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
  });
});

it('refuses a missing layer inside recreation and allows a fresh run', async () => {
  const { id, runId, answer, workers, marker } = await waitingTask('approval', false, true);
  await f.service['pausedEnvironments']()[0].reclaim();
  const create = f.local.create.bind(f.local);
  vi.spyOn(f.local, 'create').mockImplementationOnce(async (...args) => {
    expect(allocation(id)).toMatchObject({ operation: 'recreate', last_status: 'reclaimed' });
    await f.local.destroy(id);
    return create(...args);
  });
  answer(f.service);
  await advance();
  expect(existsSync(marker)).toBe(false);
  expect(f.service.run(runId)).toMatchObject({
    state: 'failed', environment_loss: 'missing', env_state: 'none', error: 'environmentLost',
  });
  expect(workers).toHaveLength(1);
  const next = f.service.enqueue({ conversationId: id, source: 'user', message: 'New task', hidden: false });
  await advance();
  expect(f.service.run(next)).toMatchObject({ state: 'running', environment_loss: null });
  expect(workers[1].mode).toBe('new');
});

it.each(['suspend', 'restart', 'reclaimed', 'measure', 'halt'] as const)(
  'fails only the original run when its writable layer disappears during %s', async phase => {
    const { id, runId, workers } = await pendingTask('approval', true);
    if (phase === 'restart') await f.service.halt();
    if (phase !== 'suspend' && phase !== 'restart') {
      await settle(workers[0], 'suspended');
      await advance();
    }
    if (phase === 'reclaimed') await f.service['pausedEnvironments']()[0].reclaim();
    const approve = (service: RunService) => {
      const item = pendingItems(service.store, runId)[0];
      service.decideApproval({ approvalId: item.id, revision: item.revision, allow: true, deviceId: null });
    };
    if (phase === 'halt') {
      const { entered, release } = holdResume(id);
      approve(f.service);
      await entered;
      await f.local.destroy(id);
      vi.spyOn(f.service['handles'].get(id)!, 'pause').mockRejectedValueOnce(new Error('gone'));
      const halting = f.service.halt();
      release();
      await halting;
    } else await f.local.destroy(id);
    if (phase === 'suspend') await settle(workers[0], 'suspended');
    if (phase === 'measure') await f.service['pausedEnvironments']()[0].memoryCurrent();
    const check = async (service: RunService) => {
      await advance(0, service);
      if (phase !== 'reclaimed') expect(service.run(runId)).toMatchObject({ env_state: 'none', environment_loss: 'missing' });
      if (service.run(runId).state === 'waiting') approve(service);
      await advance(0, service);
      expect(service.run(runId)).toMatchObject({
        state: 'failed', env_state: 'none', environment_loss: 'missing', error: 'environmentLost',
      });
      expect(workers).toHaveLength(1);
      const next = service.enqueue({ conversationId: id, source: 'user', message: 'New task', hidden: false });
      await advance(0, service);
      expect(service.run(next)).toMatchObject({ state: 'running', env_state: 'running' });
      expect(workers).toHaveLength(2);
    };
    if (phase === 'restart' || phase === 'halt') await restart(check);
    else await check(f.service);
  },
);

function holdResume(id: string, loseReply = false) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const handle = f.service['handles'].get(id)!;
  const resume = handle.resume.bind(handle);
  vi.spyOn(handle, 'resume').mockImplementationOnce(async () => {
    expect.soft(allocation(id)).toMatchObject({ operation: 'resume' });
    await resume();
    entered.resolve();
    await release.promise;
    if (loseReply) throw new Error('Resume reply lost');
  });
  return { entered: entered.promise, release: release.resolve };
}

it.each(['already running', 'lost resume reply'])('keeps the mounted skills when reconnecting (%s)', async phase => {
  const source = join(f.store.dataDir, 'home/.abu/skills/report');
  mkdirSync(source, { recursive: true });
  const manifest = join(source, 'SKILL.md');
  writeFileSync(manifest, '---\nname: report\n---\nInitial');
  const { id, answer, workers } = await waitingTask('approval', false, true);
  const environment = f.local.environments.get(id)!;
  const mounted = join(environment.skills, 'report/SKILL.md');
  if (phase === 'already running') {
    await f.service['handles'].get(id)!.resume();
  } else {
    writeFileSync(manifest, '---\nname: report\n---\nWhile paused');
  }
  const gate = phase === 'lost resume reply' ? holdResume(id, true) : undefined;
  if (gate) {
    answer(f.service);
    await gate.entered;
  }
  try {
    expect(environment.state).toBe('running');
    expect(readFileSync(mounted, 'utf8')).toContain('Initial');
    writeFileSync(manifest, '---\nname: report\n---\nWhile running');
  } finally {
    gate?.release();
  }
  if (!gate) answer(f.service);
  await advance();
  expect(workers).toHaveLength(2);
  expect(readFileSync(mounted, 'utf8')).toContain('Initial');
});

it.each(['already running', 'lost resume reply'] as const)(
  'refreshes skills once for a new run on a retained environment (%s) and resumes it',
  async phase => {
    const source = join(f.store.dataDir, 'home/.abu/skills/report');
    mkdirSync(source, { recursive: true });
    const manifest = join(source, 'SKILL.md');
    writeFileSync(manifest, '---\nname: report\n---\nInitial');
    const workers = observeWorkers();
    const { conversationId: id } = await createGoalTask(f);
    await advance();
    const environment = f.local.environments.get(id)!;
    const mounted = join(environment.skills, 'report/SKILL.md');
    expect(readFileSync(mounted, 'utf8')).toContain('Initial');

    f.service.setUpdatePause(true);
    await settle(workers[0], 'completed');
    await advance();
    await advance();
    const run2Id = f.service.activeRun(id)!.id;
    expect(f.service.run(run2Id)).toMatchObject({ state: 'queued', source: 'goal' });

    let refreshes = 0;
    const countRefreshes = (target: Awaited<ReturnType<typeof f.local.open>>) => {
      const refresh = target.refreshSkills.bind(target);
      vi.spyOn(target, 'refreshSkills').mockImplementation(async sources => {
        refreshes++;
        await refresh(sources);
      });
      return target;
    };
    const handle = countRefreshes(f.service['handles'].get(id)!);
    const openHandle = f.local.open.bind(f.local);
    vi.spyOn(f.local, 'open').mockImplementation(async envId => countRefreshes(await openHandle(envId)));
    writeFileSync(manifest, '---\nname: report\n---\nUpdated');
    if (phase === 'already running') await handle.resume();
    const gate = phase === 'lost resume reply' ? holdResume(id, true) : undefined;
    f.service.setUpdatePause(false);
    if (gate) {
      await gate.entered;
      writeFileSync(manifest, '---\nname: report\n---\nAfter lost reply');
      gate.release();
    }
    await advance();

    expect(refreshes).toBe(1);
    expect(workers).toHaveLength(2);
    expect(workers[1].mode).toBe('new');
    expect(readFileSync(mounted, 'utf8')).toContain('Updated');

    await workers[1].handler.request('state.save', {
      expectedRevision: 0, state: { status: 'suspended', loop: { execution: { plannedSteps: [] } } },
    });
    await workers[1].handler.request('wait.enter', { kind: 'approval', toolUseId: 'call-2', detail: { summary: 'check' } });
    await settle(workers[1], 'suspended');
    await advance();

    approve(f.service, run2Id);
    await advance();
    expect(f.service.run(run2Id)).toMatchObject({ state: 'running' });
    expect(workers).toHaveLength(3);
    expect(workers[2].mode).toBe('resume');
    expect(refreshes).toBe(1);
    expect(readFileSync(mounted, 'utf8')).toContain('Updated');
  },
);

it.each([
  ['question', 'reclaim'], ['question', 'restart'], ['localStep', 'reclaim'],
] as const)('keeps the skills of a saved %s across %s', async (kind, phase) => {
  const source = join(f.store.dataDir, 'home/.abu/skills/report');
  mkdirSync(source, { recursive: true });
  const manifest = join(source, 'SKILL.md');
  writeFileSync(manifest, '---\nname: report\n---\nInitial');
  const { id, answer, workers } = await waitingTask(kind, false, true);
  const mounted = join(f.local.environments.get(id)!.skills, 'report/SKILL.md');
  writeFileSync(manifest, '---\nname: report\n---\nWhile paused');
  const check = async (service: RunService) => {
    answer(service);
    await advance(0, service);
    expect(workers).toHaveLength(2);
    expect(readFileSync(mounted, 'utf8')).toContain('Initial');
  };
  if (phase === 'restart') await restart(check);
  else {
    await f.service['pausedEnvironments']()[0].reclaim();
    await check(f.service);
  }
});

it.each(['missing', 'replaced', 'missing before recreation', 'removed during recreation'])('fails before dispatch when the saved skills directory is %s', async phase => {
  const { id, runId, answer, workers } = await waitingTask('approval', false, true);
  const skills = f.local.environments.get(id)!.skills;
  if (phase.endsWith('recreation')) await f.service['pausedEnvironments']()[0].reclaim();
  if (phase === 'removed during recreation') {
    const create = f.local.create.bind(f.local);
    vi.spyOn(f.local, 'create').mockImplementationOnce((...args) => {
      fs.renameSync(skills, skills + '-original');
      return create(...args);
    });
  } else {
    fs.renameSync(skills, skills + '-original');
    if (phase === 'replaced') fs.cpSync(skills + '-original', skills, { recursive: true });
  }
  answer(f.service);
  await advance();
  expect(f.service.run(runId)).toMatchObject({ state: 'failed', error: expect.stringMatching(/skills/i) });
  expect(workers).toHaveLength(1);
});

it.each(['missing', 'replaced', 'missing before recreation', 'removed during recreation'] as const)(
  'replaces the environment for the next queued handoff input after saved skills are %s on resume',
  async phase => {
    const source = join(f.store.dataDir, 'home/.abu/skills/report');
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'SKILL.md'), '---\nname: report\n---\nReport skill');
    const workers = observeWorkers();
    const { conversationId: id, package: packet } = handoffToCloudFixture.params;
    await f.desk.client.call('handoff.toCloud', {
      conversationId: id,
      locationRevision: 0,
      clientRequestId: newRequestId(),
      origin: { deviceId: f.desk.device.deviceId },
      package: { ...packet, goal: null },
    } as never);
    await advance();
    const run1Id = f.service.activeRun(id)!.id;
    expect(workers).toHaveLength(1);
    expect(workers[0].mode).toBe('new');

    // This test resumes a saved user turn. Its worker fixture supplies the
    // suspended state and the corresponding user row in the conversation.
    const input = packet.queuedInputs[0];
    fs.appendFileSync(join(f.store.dataDir, 'conversations', id, 'messages.jsonl'),
      JSON.stringify({ id: input.id, role: 'user', content: input.text, timestamp: input.timestamp, loopId: run1Id }) + '\n');

    await workers[0].handler.request('state.save', {
      expectedRevision: 0, state: { status: 'suspended', loop: { execution: { plannedSteps: [] } } },
    });
    await workers[0].handler.request('wait.enter', { kind: 'approval', toolUseId: 'call-1', detail: { summary: 'check' } });
    await settle(workers[0], 'suspended');
    await advance();

    const firstEnvironment = f.local.environments.get(id)!;
    const skills = firstEnvironment.skills;
    if (phase.endsWith('recreation')) await f.service['pausedEnvironments']()[0].reclaim();
    if (phase === 'removed during recreation') {
      const create = f.local.create.bind(f.local);
      vi.spyOn(f.local, 'create').mockImplementationOnce((...args) => {
        fs.renameSync(skills, skills + '-original');
        return create(...args);
      });
    } else {
      fs.renameSync(skills, skills + '-original');
      if (phase === 'replaced') fs.cpSync(skills + '-original', skills, { recursive: true });
    }

    approve(f.service, run1Id);
    await advance();
    expect(f.service.run(run1Id)).toMatchObject({ state: 'failed', error: expect.stringMatching(/skills/i) });

    const run2 = f.service.activeRun(id);
    expect(run2?.id).not.toBe(run1Id);
    expect(run2).toMatchObject({ state: 'running', env_state: 'running' });
    expect(workers).toHaveLength(2);
    expect(workers[1].mode).toBe('new');
    const replacement = f.local.environments.get(id)!;
    expect(replacement).not.toBe(firstEnvironment);
    expect(readFileSync(join(replacement.skills, 'report/SKILL.md'), 'utf8')).toContain('Report skill');
  },
);

it.each(['open', 'status', 'halt'] as const)('pauses after a lost resume reply and a failed %s check', async phase => {
  const { id, runId, answer, workers } = await waitingTask('approval', false, true);
  const { entered, release } = holdResume(id, true);
  const failure = new Error('Cannot ' + phase);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const reconnect = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  vi.spyOn(f.local, 'destroy').mockRejectedValue(new Error('Busy'));
  answer(f.service);
  await entered;
  if (phase === 'status') vi.spyOn(f.local, 'status').mockRejectedValueOnce(failure);
  else vi.spyOn(f.local, 'open').mockImplementationOnce(async () => {
    reconnect.resolve();
    if (phase === 'halt') await finish.promise;
    throw failure;
  });
  release();
  if (phase === 'halt') {
    await reconnect.promise;
    const halting = f.service.halt();
    finish.resolve();
    await halting;
    expect(allocation(id)).toMatchObject({ state: 'ready' });
  } else {
    await advance();
    expect(f.service.run(runId)).toMatchObject({ state: 'queued', environment_loss: null });
  }
  expect(workers).toHaveLength(1);
  if (phase === 'halt') expect(errors).not.toHaveBeenCalled();
  else expect(errors).toHaveBeenCalledExactlyOnceWith('Runs waiting for environment inspection', id, failure);
  expect(f.service['attempts'].size).toBe(0);
  expect(f.local.environments.get(id)?.state).toBe('paused');
  expect(f.service.run(runId).env_state).toBe('paused');
  expect(allocation(id)).toMatchObject({ operation: null });
});

it.each(['create', 'recreate', 'resume'] as const)('quiesces an interrupted %s before dispatch or deletion', async operation => {
  const waiting = operation === 'create' ? undefined : await waitingTask('approval', false, true);
  if (operation === 'recreate') await f.service['pausedEnvironments']()[0].reclaim();
  const entered = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  if (operation === 'resume') {
    const gate = holdResume(waiting!.id);
    void gate.entered.then(() => entered.resolve(waiting!.id));
    void release.promise.then(gate.release);
  } else {
    const create = f.local.create.bind(f.local);
    vi.spyOn(f.local, 'create').mockImplementationOnce(async (...args) => {
      expect.soft(allocation(args[0])).toMatchObject({ operation });
      const handle = await create(...args);
      entered.resolve(args[0]);
      await release.promise;
      return handle;
    });
  }
  vi.spyOn(f.local, 'destroy').mockRejectedValue(new Error('Busy'));
  if (waiting) waiting.answer(f.service);
  else await f.desk.client.call('tasks.create', { ...goalParams(f), goal: undefined });
  const id = await entered.promise;
  const runId = f.service.activeRun(id)!.id;
  if (operation === 'resume') {
    const opening = new Set(f.service['work']);
    f.service.stopConversation(id);
    await Promise.all([...f.service['work']].filter(task => !opening.has(task)));
    expect(f.service.run(runId).state).toBe('stopped');
  }
  // The next daemon sees the committed database and the container before the reply arrives.
  const stopped = f.service.halt();
  try {
    resetGoalDriverForTest();
    const service = await f.start(f.store, f.events, 'test', undefined, true);
    try {
      await advance(0, service);
      expect(service['attempts'].size).toBe(0);
      expect(f.local.environments.get(id)?.state).toBe('paused');
      expect(allocation(id)).toMatchObject({ state: operation === 'recreate' ? 'ready' : 'deleting', operation: null, last_status: 'paused' });
    } finally { await service.halt(); }
  } finally {
    release.resolve();
    await stopped;
  }
});

it('pauses a waiting environment on deletion before the file sweep begins', async () => {
  const { id, runId, original } = await waitingTask('approval', false, true);
  await (await f.local.open(id)).resume();
  const status = vi.spyOn(f.local, 'status');
  const sweep = await revokeTask(id, 'delete');
  await advance();
  expect(status).toHaveBeenCalledWith(id, { workspace: original.workspace, imageKind: original.imageKind, imageVersion: original.imageVersion });
  expect(f.local.environments.get(id)?.state).toBe('paused');
  expect(f.service.run(runId)).toMatchObject({ state: 'stopped', env_state: 'paused' });
  await sweep();
  expect(allocation(id)).toBeUndefined();
});

it('grants the resumed run to its new attempt alone', async () => {
  const { id, workers, runId, answer } = await waitingTask('approval', false);
  answer(f.service);
  await advance();
  expect(f.service.activeRun(id)?.id).toBe(runId);
  const list = { op: 'list', path: { root: 'workspace', path: '' } };
  await expect(workers[0].handler.request('env.file', list)).rejects.toMatchObject({ code: -32603 });
  await expect(workers[0].handler.request('state.save', { expectedRevision: 0, state: { status: 'running' } }))
    .rejects.toMatchObject({ code: -32603 });
  expect(await workers[1].handler.request('env.file', list)).toEqual({ entries: [] });
  await workers[1].handler.request('run.settled', { stopReason: 'completed', roundsUsed: 1 });
  await expect(workers[1].handler.request('env.file', list)).rejects.toMatchObject({ code: -32603 });
  workers[1].exit.resolve(0);
  await advance();
});

it('does not resume a paused layer when shutdown interrupts inspection', async () => {
  const { id, workers, answer } = await waitingTask('approval', false);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const status = f.local.status.bind(f.local);
  vi.spyOn(f.local, 'status').mockImplementationOnce(async target => {
    const state = await status(target);
    entered.resolve();
    await release.promise;
    return state;
  });
  answer(f.service);
  await entered.promise;
  const halted = f.service.halt();
  release.resolve();
  await halted;
  expect(workers).toHaveLength(1);
  expect(f.local.log).not.toContain('resume:' + id);
  expect(f.local.environments.get(id)?.state).toBe('paused');
});

it.each(['halt', 'stop', 'halt with a lost reply'])('preserves a ready layer during %s while resume is returning', async action => {
  const { id, runId, workers, marker, answer } = await waitingTask('approval', false, true);
  const destroy = vi.spyOn(f.local, 'destroy');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const handle = f.service['handles'].get(id)!;
  const resume = handle.resume.bind(handle);
  vi.spyOn(handle, 'resume').mockImplementationOnce(async () => {
    await resume();
    entered.resolve();
    await release.promise;
    if (action === 'halt with a lost reply') throw new Error('Resume reply lost');
  });
  answer(f.service);
  await entered.promise;
  const halting = action === 'stop' ? undefined : f.service.halt();
  try {
    if (!halting) await stopTask(id);
    expect(f.store.db.prepare('SELECT state FROM task_environments WHERE conversation_id=?').get(id)).toEqual({ state: 'ready' });
  } finally { release.resolve(); }
  if (!halting) {
    await advance();
    expect(f.service.run(runId)).toMatchObject({ state: 'stopped', env_state: 'none' });
    expect(f.local.log.filter(entry => entry === 'pause:' + id)).toHaveLength(2);
    expect(destroy).toHaveBeenCalledOnce();
    return;
  }
  await halting;
  expect(f.local.environments.get(id)?.state).toBe('paused');
  expect(f.store.db.prepare('SELECT state FROM task_environments WHERE conversation_id=?').get(id)).toEqual({ state: 'ready' });
  await restart(async service => {
    await advance(0, service);
    expect(destroy).not.toHaveBeenCalled();
    expect(readFileSync(marker, 'utf8')).toBe('kept');
    expect(service.activeRun(id)?.id).toBe(runId);
    expect(workers).toHaveLength(2);
    expect(workers[1].mode).toBe('resume');
  });
});

it.each([
  ['approval', true, 'upgrade', 4], ['approval', true, 'test', 8], ['approval', true, 'test', 2],
  ['question', false, 'upgrade', 8], ['localStep', true, 'upgrade', 8],
] as const)('retains the waiting %s layer across restart (reclaimed=%s, image=%s, memory=%i)', async (kind, reclaim, image, memory) => {
  const { id, runId, original, marker, answer } = await waitingTask(kind, reclaim);
  const create = vi.spyOn(f.local, 'create');
  await restart(async service => {
    await advance(0, service);
    expect(f.store.db.prepare('SELECT state FROM task_environments WHERE conversation_id=?').get(id)).toEqual({ state: 'ready' });
    expect(readFileSync(marker, 'utf8')).toBe('kept');
    answer(service);
    await advance(0, service);
    expect(service.run(runId)).toMatchObject({ state: 'running', env_state: 'running' });
    const current = reclaim ? { ...original, limits: { ...original.limits, memoryBytes: Math.min(memory - 1, 4) * 1024 ** 3 } } : original;
    expect(service.environmentOptions(id)).toEqual(current);
    expect(JSON.parse(String(allocation(id)?.options))).toEqual(current);
    if (reclaim) expect(create).toHaveBeenCalledExactlyOnceWith(id, { ...current, layer: 'existing' });
    else expect(create).not.toHaveBeenCalled();
    expect(readFileSync(marker, 'utf8')).toBe('kept');
  }, image, memory * 1024 ** 3);
});

it('pauses a recreated handle returned after shutdown during approval resumption', async () => {
  const { id, runId, workers, answer, marker } = await waitingTask('approval', true, true);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const create = f.local.create.bind(f.local);
  vi.spyOn(f.local, 'create').mockImplementationOnce(async (...args) => {
    const handle = await create(...args);
    entered.resolve();
    await release.promise;
    return handle;
  });
  answer(f.service);
  await entered.promise;
  const halted = f.service.halt();
  release.resolve();
  await halted;
  expect(workers).toHaveLength(2);
  expect(allocation(id)).toMatchObject({ state: 'ready', operation: null, last_status: 'paused' });
  expect(f.local.environments.get(id)?.state).toBe('paused');
  const destroy = vi.spyOn(f.local, 'destroy');
  await restart(async service => {
    await advance(0, service);
    expect(destroy).not.toHaveBeenCalled();
    expect(service.activeRun(id)?.id).toBe(runId);
    expect(readFileSync(marker, 'utf8')).toBe('kept');
    expect(workers).toHaveLength(3);
    expect(workers[2].mode).toBe('resume');
  });
});

it('stops the background command process group when a task releases its environment', async () => {
  const workers = observeWorkers();
  const { id } = await ordinaryTask();
  const kill = vi.spyOn(process, 'kill');
  await workers[0].handler.request('env.job.start', {
    toolUseId: 'background', cmd: ['tail', '-f', '/dev/null'], cwd: '/workspace', env: {},
    maxOutputBytes: 512, timeoutMs: 60_000, background: true,
  });
  const { processes } = f.local.environments.get(id)!;
  const [child] = processes;
  await settle(workers[0], 'completed');
  await advance();
  expect(kill).toHaveBeenCalledWith(-child.pid!, 'SIGKILL');
  expect(() => process.kill(-child.pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  expect(processes.size).toBe(0);
  expect(f.local.environments.has(id)).toBe(false);
});

it('stops a background process after its shell and output streams close', async () => {
  const workers = observeWorkers();
  const { id } = await ordinaryTask();
  const { workspace } = f.local.environments.get(id)!;
  const gate = join(workspace, 'gate');
  const receipt = join(workspace, 'receipt');
  execFileSync('mkfifo', [gate, receipt]);
  const input = await openFile(gate, 'r+');
  const handle = await f.local.open(id);
  const session = handle.exec(['/bin/sh', '-c', 'cat <gate >receipt 2>/dev/null &'], { cwd: '/workspace', env: {}, stdin: false });
  const output = await openFile(receipt, 'r');
  expect(await session.exit).toBe(0);
  await settle(workers[0], 'completed');
  await advance();
  await input.writeFile('survived');
  await input.close();
  const received = await output.readFile('utf8');
  await output.close();
  expect(received).toBe('');
});

it('returns the exit code of a command that ends without reading its input', async () => {
  const workers = observeWorkers();
  await ordinaryTask();
  // More than a pipe holds, so the write is still pending when the command ends.
  const stdin = Buffer.alloc(1024 * 1024, 'x').toString('base64');
  expect(await workers[0].handler.request('env.exec', {
    toolUseId: 'unread', cmd: ['/bin/sh', '-c', 'printf ended; exit 3'], cwd: '/workspace', env: {}, stdin,
    maxOutputBytes: 512, timeoutMs: 5000,
  })).toMatchObject({ exitCode: 3, stdout: 'ended', timedOut: false });
  await settle(workers[0], 'completed');
});

it('runs the installed executable in the next goal round and removes it on completion', async () => {
  const workers = observeWorkers();
  const { conversationId: id } = await createGoalTask(f);
  await advance();
  const executable = join(f.local.environments.get(id)!.home, 'my-node');
  symlinkSync(process.execPath, executable);
  await settle(workers[0], 'completed');
  await advance();
  await advance();
  const next = workers[1].handler;
  expect(await next.request('env.exec', { toolUseId: 'version', cmd: ['/home/abu/my-node', '--version'],
    cwd: '/workspace', env: {}, maxOutputBytes: 512, timeoutMs: 5000 })).toMatchObject({ exitCode: 0, stdout: process.version + '\n' });
  await next.request('goal.manage', { input: { action: 'complete', summary: 'Done', evidence: ['Report'] } });
  await settle(workers[1], 'completed');
  await advance();
  expect(getGoal(id)?.phase).toBe('complete');
  expect(existsSync(executable)).toBe(false);
  expect(f.local.environments.has(id)).toBe(false);
});

it('keeps the environment during a goal retry delay until the person pauses the goal', async () => {
  const workers = observeWorkers();
  const { conversationId: id, goal } = await createGoalTask(f);
  await advance();
  await saveRetryableError(workers[0].handler);
  await settle(workers[0], 'error');
  await advance();
  expect(activation(id)).toEqual({ armed: 1, next_retry_at: NOW + 60_000 });
  expect(await f.local.status(id)).toBe('paused');
  await f.call('goals.pause', { conversationId: id, goalId: goal!.state.id });
  await advance();
  expect(f.local.environments.has(id)).toBe(false);
});

it.each(['retry', 'restart', 'next run', 'lost acknowledgement'])('recovers a failed environment removal on %s', async action => {
  const workers = observeWorkers();
  const { id, runId } = await ordinaryTask();
  const remove = f.local.destroy.bind(f.local);
  const destroy = vi.spyOn(f.local, 'destroy').mockImplementationOnce(async target => {
    if (action === 'lost acknowledgement') await remove(target);
    throw new Error('Busy');
  });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await settle(workers[0], 'completed');
  await advance();
  expect(runEvents(id).at(-1)).toBe('finished');
  expect(log).toHaveBeenCalledWith(expect.any(String), id, expect.objectContaining({ message: 'Busy' }));
  expect(f.service.run(runId).env_state).toBe('paused');
  if (action === 'restart') {
    await restart(async service => {
      await waitForEnvironmentCleanup(service, id);
      expect(service.run(runId).env_state).toBe('none');
      expect(f.local.environments.has(id)).toBe(false);
    });
  } else if (action === 'next run' || action === 'lost acknowledgement') {
    const next = f.service.enqueue({ conversationId: id, source: 'user', message: 'Continue', hidden: false });
    await advance();
    await advance(30_000);
    expect(f.service.run(next)).toMatchObject({ state: 'running', env_state: 'running' });
    expect(await f.local.status(id)).toBe('running');
    expect(f.local.log.filter(entry => entry === 'create:' + id)).toHaveLength(2);
    await settle(workers[1], 'completed');
    await advance();
    expect(f.local.environments.has(id)).toBe(false);
  } else {
    await advance(29_999);
    expect(destroy).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(f.local.environments.has(id)).toBe(false);
    expect(f.service.run(runId).env_state).toBe('none');
  }
});

it('backs off a repeated removal failure and logs the same error only once', async () => {
  const workers = observeWorkers();
  const { id } = await ordinaryTask();
  const failure = new Error('Busy');
  const destroy = vi.spyOn(f.local, 'destroy').mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await settle(workers[0], 'completed');
  await advance();
  await advance(30_000);
  await advance(59_999);
  expect(destroy).toHaveBeenCalledTimes(2);
  expect(log).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(f.local.environments.has(id)).toBe(false);
});

it.each(['retry', 'restart'])('keeps a queued run away from a pending deletion across %s', async mode => {
  const workers = observeWorkers();
  const { id, runId } = await ordinaryTask();
  const { home, workspace } = f.local.environments.get(id)!;
  writeFileSync(join(home, 'installed'), 'old');
  writeFileSync(join(workspace, 'report'), 'saved');
  const destroy = vi.spyOn(f.local, 'destroy').mockRejectedValueOnce(new Error('Busy')).mockRejectedValueOnce(new Error('Busy'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await settle(workers[0], 'completed');
  await advance();
  if (mode === 'restart') f.service.setUpdatePause(true);
  const next = f.service.enqueue({ conversationId: id, source: 'user', message: 'Continue', hidden: false });
  const check = async (service: RunService) => {
    await advance(0, service);
    expect(service.run(next).state).toBe('queued');
    expect(service.run(runId).env_state).toBe('paused');
    expect(destroy).toHaveBeenCalledTimes(2);
    expect(workers).toHaveLength(1);
    if (mode === 'retry') {
      const other = await ordinaryTask();
      expect(service.run(other.runId).state).toBe('running');
      await settle(workers[1], 'completed');
      await advance();
    }
    await advance(mode === 'restart' ? 29_999 : 59_999, service);
    expect(service.run(next).state).toBe('queued');
    await advance(1, service);
    expect(service.run(next).state).toBe('running');
    expect(service.run(runId).env_state).toBe('none');
    expect(f.local.log.filter(entry => entry === 'create:' + id)).toHaveLength(2);
    expect(existsSync(join(home, 'installed'))).toBe(false);
    expect(readFileSync(join(workspace, 'report'), 'utf8')).toBe('saved');
  };
  if (mode === 'restart') await restart(check);
  else await check(f.service);
});

function holdRemoval(failure?: Error) {
  const entered = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const destroy = vi.spyOn(f.local, 'destroy').mockImplementationOnce(async id => {
    entered.resolve(id);
    await release.promise;
    if (failure) throw failure;
    await LocalEnvDriver.prototype.destroy.call(f.local, id);
  });
  return { entered: entered.promise, release: release.resolve, destroy };
}

it('deletes a waiting conversation through the connected desktop after an image upgrade', async () => {
  const workers = observeWorkers();
  let current = f.service;
  const clean = registerStorageMethods(f.router, f.store, () => current, f.local, localSpaceMeter(f.store.dataDir));
  const { id, runId } = await ordinaryTask();
  await workers[0].handler.request('wait.enter', { kind: 'approval', toolUseId: 'call', detail: { summary: 'check' } });
  await settle(workers[0], 'suspended');
  await advance();
  expect(current.run(runId)).toMatchObject({ state: 'waiting', env_state: 'paused' });
  await current.halt();
  resetGoalDriverForTest();
  current = await f.start(f.store, f.events, 'upgrade');
  try {
    expect(await f.desk.client.call('conversations.delete', { id, clientRequestId: newRequestId() })).toEqual({ ok: true });
    await clean();
    expect(current.run(runId)).toMatchObject({ state: 'stopped', env_state: 'none' });
    expect(workers).toHaveLength(1);
    expect(f.local.environments.has(id)).toBe(false);
    expect(f.store.db.prepare('SELECT files_deleted_at FROM conversations WHERE id=?').get(id)?.files_deleted_at).toBe(f.store.now());
  } finally {
    await current.halt();
  }
});

it('retries a deletion that comes due while another startup deletion is pending', async () => {
  const workers = observeWorkers();
  const destroy = vi.spyOn(f.local, 'destroy');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    ids.push((await ordinaryTask()).id);
    destroy.mockRejectedValueOnce(new Error('Busy'));
    await settle(workers[i], 'completed');
    await advance();
  }
  const [first, second] = ids.sort();
  f.service.setUpdatePause(true);
  const next = f.service.enqueue({ conversationId: first, source: 'user', message: 'Continue', hidden: false });
  destroy.mockRejectedValueOnce(new Error('Busy'));
  const gate = holdRemoval();
  const restarted = restart(async service => {
    await advance(0, service);
    expect(service.run(next).state).toBe('running');
    expect(needsEnvironmentCleanup(f.store, first)).toBe(false);
    expect(destroy.mock.calls.slice(2).map(([id]) => id)).toEqual([first, second, first]);
  });
  const target = await gate.entered;
  f.clock.advance(30_000);
  await vi.advanceTimersByTimeAsync(30_000);
  gate.release();
  await restarted;
  expect(target).toBe(second);
});

it('publishes the terminal event and starts an already queued sibling while removal is pending', async () => {
  const workers = observeWorkers();
  const { id, runId } = await ordinaryTask();
  const other = await ordinaryTask();
  expect(f.service.run(other.runId).state).toBe('queued');
  const gate = holdRemoval();
  await settle(workers[0], 'completed');
  await gate.entered;
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.run(runId)).toMatchObject({ state: 'finished', env_state: 'paused' });
    expect(needsEnvironmentCleanup(f.store, id)).toBe(true);
    expect(runEvents(id).at(-1)).toBe('finished');
    expect(f.published.filter(event => event.type === 'notification' && event.conversationId === id))
      .toMatchObject([{ payload: { kind: 'done', runId } }]);
    expect(f.service.run(other.runId).state).toBe('running');
    expect(f.service['freeSlots']()).toBe(0);
    const next = f.service.enqueue({ conversationId: id, source: 'user', message: 'Continue', hidden: false });
    expect(f.service.run(next).state).toBe('queued');
  } finally {
    gate.release();
    await advance();
  }
  expect(gate.destroy).toHaveBeenCalledOnce();
  expect(f.service.run(runId).env_state).toBe('none');
});

it('keeps the error log time across a restart and logs again after one hour', async () => {
  const workers = observeWorkers();
  const { id } = await ordinaryTask();
  vi.spyOn(f.local, 'destroy').mockRejectedValue(new Error('Busy'));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await settle(workers[0], 'completed');
  await advance();
  await restart(async service => {
    await advance(3_599_999, service);
    expect(log).toHaveBeenCalledTimes(1);
    await advance(1, service);
    service.enqueue({ conversationId: id, source: 'user', message: 'Continue', hidden: false });
    await advance(0, service);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenLastCalledWith(expect.any(String), id, expect.objectContaining({ message: 'Busy' }));
  });
});

it('shares the error log time when file cleanup takes over an unfinished environment deletion', async () => {
  const workers = observeWorkers();
  const { id } = await ordinaryTask();
  const clean = registerStorageMethods(f.router, f.store, f.service, f.local, localSpaceMeter(f.store.dataDir));
  const gate = holdRemoval(new Error('Busy'));
  gate.destroy.mockRejectedValueOnce(new Error('Busy'));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await settle(workers[0], 'completed');
  await gate.entered;
  let cleaning: Promise<unknown>;
  try {
    await f.desk.client.call('conversations.delete', { id, clientRequestId: newRequestId() });
    cleaning = clean();
    await vi.advanceTimersByTimeAsync(0);
    expect(gate.destroy).toHaveBeenCalledOnce();
  } finally { gate.release(); }
  await cleaning;
  await advance(30_000);
  await clean();
  expect(gate.destroy).toHaveBeenCalledTimes(3);
  expect(needsEnvironmentCleanup(f.store, id)).toBe(false);
  expect(f.store.db.prepare('SELECT files_deleted_at FROM conversations WHERE id=?').get(id)?.files_deleted_at).toBe(f.store.now());
  expect(log).toHaveBeenCalledTimes(1);
});

it('logs alternating removal errors once per message per hour', async () => {
  const workers = observeWorkers();
  await ordinaryTask();
  const destroy = vi.spyOn(f.local, 'destroy');
  for (const message of ['busy', 'locked', 'busy']) destroy.mockRejectedValueOnce(new Error(message));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await settle(workers[0], 'completed');
  await advance();
  await advance(30_000);
  await advance(60_000);
  expect(log.mock.calls.map(call => call[2].message)).toEqual(['busy', 'locked']);
});

function seedUpload(store = f.store) {
  const id = handoffToCloudFixture.params.conversationId;
  mkdirSync(join(store.dataDir, 'workspaces', 'upload-1'), { recursive: true });
  store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,workspace_kind,workspace_id,permission_mode,model,status,created_at,updated_at)
    VALUES(?, 'Notes', 'cloud', ${DATA_EPOCH_SQL}, 'upload', 'upload-1', 'standard', ?, 'idle', 1, 1)`).run(id, JSON.stringify({ providerId: 'p', modelId: 'm' }));
  return id;
}

async function restoredUpload(undo: boolean, sameFolder = false) {
  const source = testStore();
  const { store, clock } = source;
  createServerIdentity(store);
  const id = seedUpload(store);
  if (sameFolder) {
    store.db.prepare("UPDATE conversations SET workspace_kind='empty',workspace_id=id WHERE id=?").run(id);
    mkdirSync(join(store.dataDir, 'workspaces', id));
  }
  const scratch = fs.mkdtempSync(join(store.dataDir, 'snapshot-'));
  const staged = fs.mkdtempSync(join(store.dataDir, 'verified-'));
  const file = join(scratch, 'payload.gz');
  const info = { originalSize: 0, manifestSha256: '' };
  await pipeline(createPayload(store, scratch, !undo, '1', info), createGzip(), fs.createWriteStream(file));
  await unpackPayload(fs.createReadStream(file), staged, info.originalSize, !undo);
  prepareRestoreDatabase(store, staged, undo);
  const copy = openStore(join(staged, 'abu.db'), clock);
  await f.close();
  f = await open({ mountWorkspace: true }, {
    ...source, store: copy, dispose: () => { copy.close(); source.dispose(); },
  });
  return id;
}

async function uploadedTask() {
  const id = seedUpload();
  f.service.enqueue({ conversationId: id, source: 'user', message: 'Notes', hidden: false });
  await advance();
  return id;
}

async function returnWithEmptyWorkspace(reclaim = false) {
  const { conversationId: id, package: packet } = methods['handoff.toCloud'].params.parse(handoffToCloudFixture.params);
  const deviceId = f.desk.device.deviceId;
  const requestId = newRequestId();
  if (reclaim) {
    expect(await f.desk.client.call('handoff.reclaim', { conversationId: id, clientRequestId: requestId })).toEqual({ ok: true });
  } else {
    const ready = Promise.withResolvers<void>();
    const off = f.events.listen(event => { if (event.type === 'handoff.pendingChanged') ready.resolve(); });
    try {
      await f.desk.client.call('handoff.toDevice.request', { conversationId: id, locationRevision: 0, deviceId, clientRequestId: requestId });
      await ready.promise;
    } finally { off(); }
    expect(await f.desk.client.call('handoff.toDevice.complete', { conversationId: id, requestId, clientRequestId: newRequestId() })).toEqual({ ok: true });
  }
  expect(await f.desk.client.call('handoff.toCloud', {
    conversationId: id, locationRevision: locationRevision(f.store, id), clientRequestId: newRequestId(), origin: { deviceId },
    package: { ...packet, goal: null, queuedInputs: undefined },
  })).toEqual({ ok: true });
}

it('retains the old binding when a round trip completes before the terminal file cleanup', async () => {
  const workers = observeWorkers();
  const id = await uploadedTask();
  const original = f.service.environmentOptions(id);
  const destroy = vi.spyOn(f.local, 'destroy');
  const create = vi.spyOn(f.local, 'create');
  const gate = delayCleanup();
  await settle(workers[0], 'completed');
  await gate.entered;
  try {
    await returnWithEmptyWorkspace();
  } finally { gate.release(); }
  await advance();
  expect(destroy.mock.calls).toEqual([[id, environmentParameters(original)]]);
  expect(create).toHaveBeenCalledWith(id, expect.objectContaining({ workspace: { kind: 'empty', id } }));
  expect(f.service.activeRun(id)?.state).toBe('running');
});

async function checkDockerBinding(id: string, original: EnvironmentOptions, differentTask = false) {
  const total = 4 * 1024 ** 3;
  const mount = { volume: 'data' };
  const docker = new DockerDriver('runsc', total, true, mount, 'unused', f.store.dataDir);
  const args = dockerCreateArgs(id, 'runsc', original.imageVersion, 'task', original.workspace, total, true, mount);
  const mounts = [
    { Type: 'volume' as const, Source: 'data', Target: '/workspace', VolumeOptions: { Subpath: 'workspaces/' + original.workspace.id } },
    { Type: 'volume' as const, Source: 'data', Target: '/opt/abu-skills', ReadOnly: true, VolumeOptions: { Subpath: `envs/${id}/skills` } },
    { Type: 'volume' as const, Source: 'data', Target: '/usr/local/bin/envd', ReadOnly: true, VolumeOptions: { Subpath: 'images/test/envd' } },
  ];
  const engine = docker as unknown as { readContainer: DockerDriver['readContainer']; command: DockerDriver['command'] };
  const inspected = {
    Id: 'a'.repeat(64), State: { Status: 'paused' },
    Config: { Image: 'abu-task:test', User: '0:0', WorkingDir: '/', Entrypoint: ['/usr/local/bin/envd'], Cmd: null,
      Labels: { 'org.abu.environment': differentTask ? 'other' : id, 'org.abu.isolated-accounts': '1',
        'org.abu.binding': JSON.stringify(args), 'org.abu.workspaceKind': original.workspace.kind } },
    HostConfig: {
      Runtime: 'runsc', Privileged: false, CapDrop: ['CAP_ALL'], CapAdd: ['CAP_SETUID', 'CAP_SETGID', 'CAP_KILL'], SecurityOpt: ['no-new-privileges'],
      NetworkMode: 'none', NanoCpus: 2e9, Memory: original.limits.memoryBytes, MemorySwap: original.limits.memoryBytes,
      PidsLimit: 1024, StorageOpt: { size: '20g' }, Mounts: mounts,
    },
    NetworkSettings: { Networks: { none: {} } },
    Mounts: mounts.map(m => ({ Type: 'volume', Name: 'data', Source: 'data', Destination: m.Target, RW: !m.ReadOnly })),
  };
  vi.spyOn(engine, 'readContainer').mockResolvedValue(inspected);
  const command = vi.spyOn(engine, 'command').mockResolvedValue('');
  expect(await docker.status(id, original)).toBe(differentTask ? 'foreign' : 'paused');
  const local: EnvDriver = f.local;
  const remove = local.destroy.bind(local);
  const destroy = vi.spyOn(local, 'destroy').mockImplementation(async (target, options) => {
    if (target === id) await docker.destroy(target, options);
    await remove(target);
  });
  return { docker, command, destroy, inspected };
}

it.each(['changed workspace', 'different task'] as const)('diagnoses a legacy flag with a %s once per hour across restarts', async kind => {
  const id = seedUpload();
  const { command, destroy } = await checkDockerBinding(id, f.service.environmentOptions(id), kind === 'different task');
  if (kind === 'changed workspace') f.store.db.prepare("UPDATE conversations SET workspace_kind='empty',workspace_id=id WHERE id=?").run(id);
  const key = 'run:remove-environment:' + id;
  f.store.db.prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,'true',1)").run(key);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await restart(async service => {
    service.enqueue({ conversationId: id, source: 'user', message: 'Continue', hidden: false });
    await advance(30_000, service);
    expect(service.activeRun(id)?.state).toBe('queued');
    expect(destroy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(command).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/original.*parameters.*manually.*ownership/i), id,
      expect.objectContaining({ message: kind === 'changed workspace' ? 'Environment binding changed' : 'Unexpected Docker container' }));
  });
  await restart(async service => {
    await advance(0, service);
    expect(log).toHaveBeenCalledOnce();
    await advance(3_600_000, service);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[1][0]).toEqual(log.mock.calls[0][0]);
    expect(command).not.toHaveBeenCalled();
    expect(f.store.db.prepare('SELECT state FROM task_environments WHERE conversation_id=?').get(id)).toEqual({ state: 'deleting' });
  });
});

for (const driver of ['local', 'Docker']) {
  it.each([
    ['creating', false, false], ['creating', true, false], ['completed', true, false],
    ['aborted', true, false], ['aborted', false, false], ['completed', true, true],
  ] as const)('replaces the %s allocation after a round trip (reclaim=%s, same folder=%s) with ' + driver, async (phase, reclaim, sameFolder) => {
    const id = await restoredUpload(phase === 'aborted', sameFolder);
    const workers = observeWorkers();
    const original = f.service.environmentOptions(id);
    const binding = driver === 'Docker' ? await checkDockerBinding(id, original) : undefined;
    const destroy = binding?.destroy ?? vi.spyOn(f.local, 'destroy');
    const create = f.local.create.bind(f.local);
    const creating = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const allocations = vi.spyOn(f.local, 'create');
    if (phase === 'creating') allocations.mockImplementationOnce(async (...args) => {
      const handle = await create(...args);
      creating.resolve();
      await release.promise;
      return handle;
    });
    const runId = f.service.enqueue({ conversationId: id, source: 'user', message: 'Notes', hidden: false });
    const gate = phase === 'creating' ? { entered: creating.promise, release: release.resolve } : delayCleanup();
    try {
      if (phase !== 'creating') {
        await advance();
        await settle(workers[0], phase);
      }
      await gate.entered;
      if (phase === 'creating') await stopTask(id);
      expect(f.service.run(runId).state).toBe(phase === 'completed' ? 'finished' : 'stopped');
      expect(f.local.environments.get(id)?.workspace).toBe(join(f.store.dataDir, 'workspaces', original.workspace.id));
      if (binding) {
        const local: RuntimeEnvDriver = f.local;
        vi.spyOn(local, 'status').mockImplementation(binding.docker.status.bind(binding.docker));
      }
      await returnWithEmptyWorkspace(reclaim);
      expect(allocations).toHaveBeenCalledOnce();
      expect(f.store.db.prepare('SELECT state FROM task_environments WHERE conversation_id=?').get(id)).toEqual({ state: 'deleting' });
    } finally { gate.release(); }
    await advance();
    expect(f.service.activeRun(id)?.state).toBe('running');
    expect(f.service.pendingHandoffInputs(id)).toEqual([]);
    expect(destroy.mock.calls).toEqual([[id, environmentParameters(original)]]);
    expect(allocations.mock.invocationCallOrder[1]).toBeGreaterThan(destroy.mock.invocationCallOrder[0]);
    expect(f.local.environments.get(id)?.workspace).toBe(join(f.store.dataDir, 'workspaces', id));
    if (binding) expect(binding.command).toHaveBeenCalledWith(['rm', '--force', 'a'.repeat(64)]);
  });

  it('retries a failed restore independently across two restarts with ' + driver, async () => {
    const id = await restoredUpload(false);
    const workers = observeWorkers();
    const original = f.service.environmentOptions(id);
    const binding = driver === 'Docker' ? await checkDockerBinding(id, original) : undefined;
    const create = f.local.create.bind(f.local);
    vi.spyOn(f.local, 'create').mockImplementationOnce(async (...args) => {
      await create(...args);
      throw new Error('Handshake');
    });
    const destroy = binding?.destroy ?? vi.spyOn(f.local, 'destroy');
    const failure = binding?.command ?? destroy;
    failure.mockRejectedValue(new Error('Busy'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    f.service.enqueue({ conversationId: id, source: 'user', message: 'Notes', hidden: false });
    await advance();
    expect(runEvents(id).at(-1)).toBe('failed');
    await returnWithEmptyWorkspace(true);
    await advance();
    await f.service.halt();
    await expect(f.service.disposeRestoreEnvironments()).rejects.toThrow('Busy');
    await restart(async service => {
      await advance(0, service);
      expect(service.activeRun(id)?.state).toBe('queued');
    });
    await restart(async service => {
      await advance(0, service);
      expect(service.activeRun(id)?.state).toBe('queued');
      const other = 'other-task';
      mkdirSync(join(f.store.dataDir, 'workspaces', other));
      f.store.db.prepare(`INSERT INTO conversations(id,title,location,status,permission_mode,model,created_at,updated_at)
        VALUES(?,'Other','cloud','idle','standard',?,1,1)`).run(other, JSON.stringify({ providerId: 'p', modelId: 'm' }));
      service.enqueue({ conversationId: other, source: 'user', message: 'Other', hidden: false });
      await advance(0, service);
      expect(service.activeRun(other)?.state).toBe('running');
      expect(workers).toHaveLength(1);
      if (binding) binding.command.mockResolvedValue('');
      else destroy.mockImplementation(target => LocalEnvDriver.prototype.destroy.call(f.local, target));
      await advance(30_000, service);
      expect(needsEnvironmentCleanup(f.store, id)).toBe(false);
      expect(service.activeRun(id)?.state).toBe('queued');
      await settle(workers[0], 'completed');
      await advance(0, service);
      expect(service.activeRun(id)?.state).toBe('running');
      expect(workers).toHaveLength(2);
    });
    for (const call of destroy.mock.calls.filter(([target]) => target === id)) expect(call).toEqual([id, environmentParameters(original)]);
    expect(log.mock.calls.filter(call => call[1] === id)).toHaveLength(1);
  });
}

it.each(['retry', 'restart', 'conversation deletion'])('checks the original Docker mounts after a round trip through the desktop on %s', async mode => {
  const workers = observeWorkers();
  const id = await uploadedTask();
  const original = f.service.environmentOptions(id);
  const { docker, command, destroy } = await checkDockerBinding(id, original);
  command.mockRejectedValue(new Error('Busy'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await settle(workers[0], 'completed');
  await advance();
  expect(needsEnvironmentCleanup(f.store, id)).toBe(true);
  expect(command).toHaveBeenCalledOnce();

  await returnWithEmptyWorkspace();
  await advance();
  const current = f.service.environmentOptions(id);
  expect(current.workspace).toEqual({ kind: 'empty', id });
  expect(await docker.status(id, current)).toEqual({ status: 'changed', recorded: {
    workspace: original.workspace, imageKind: original.imageKind, imageVersion: original.imageVersion,
  } });
  expect(f.service.activeRun(id)?.state).toBe('queued');
  command.mockResolvedValue('');
  if (mode === 'conversation deletion') {
    const clean = registerStorageMethods(f.router, f.store, f.service, f.local, localSpaceMeter(f.store.dataDir));
    await f.desk.client.call('conversations.delete', { id, clientRequestId: newRequestId() });
    await clean();
    expect(f.store.db.prepare('SELECT files_deleted_at FROM conversations WHERE id=?').get(id)?.files_deleted_at).toBe(f.store.now());
  } else {
    const create = vi.spyOn(f.local, 'create');
    const check = async (service: RunService) => {
      await advance(mode === 'retry' ? 60_000 : 0, service);
      expect(service.activeRun(id)?.state).toBe('running');
      expect(create).toHaveBeenCalledWith(id, current);
    };
    if (mode === 'restart') await restart(check);
    else await check(f.service);
  }
  expect(needsEnvironmentCleanup(f.store, id)).toBe(false);
  for (const call of destroy.mock.calls) expect(call).toEqual([id, environmentParameters(original)]);
  expect(command).toHaveBeenLastCalledWith(['rm', '--force', 'a'.repeat(64)]);
});

it('commits the cleanup marker before destroy and clears it atomically with the environment state', async () => {
  const workers = observeWorkers();
  const { id, runId } = await ordinaryTask();
  const remove = f.local.destroy.bind(f.local);
  const pending: boolean[] = [];
  vi.spyOn(f.local, 'destroy').mockImplementation(async target => {
    pending.push(needsEnvironmentCleanup(f.store, target));
    await remove(target);
  });
  const fatal = vi.spyOn(storeProcess, 'fatal').mockImplementation(() => {});
  f.store.db.exec(`CREATE TEMP TRIGGER hold_cleanup BEFORE DELETE ON task_environments
    BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  await settle(workers[0], 'completed');
  while (f.service['work'].size) await Promise.allSettled(f.service['work']);
  expect(fatal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'StorageFailure', cause: expect.objectContaining({ message: 'interrupted' }) }));
  expect(pending).toEqual([true]);
  expect(needsEnvironmentCleanup(f.store, id)).toBe(true);
  expect(f.service.run(runId).env_state).toBe('paused');
  f.store.db.exec('DROP TRIGGER hold_cleanup');
  await restart(async service => advance(0, service));
  expect(pending).toEqual([true, true]);
  expect(needsEnvironmentCleanup(f.store, id)).toBe(false);
  expect(f.service.run(runId).env_state).toBe('none');
});

it.each(['failed', 'diskFull'])('rechecks the environment after handoff preparation reports %s', async state => {
  const workers = observeWorkers();
  const { id } = await ordinaryTask();
  const gate = Promise.withResolvers<never>();
  f.changes.mockReturnValueOnce(gate.promise);
  await moveBack(id);
  await settle(workers[0], 'completed');
  await advance();
  expect(f.changes).toHaveBeenCalledOnce();
  expect(f.local.environments.has(id)).toBe(true);
  gate.reject(Object.assign(new Error('File list unavailable'), { code: state === 'diskFull' ? 'ENOSPC' : 'EIO' }));
  await advance();
  const { items } = await f.desk.client.call('handoff.pending', {});
  expect(items[0].state).toBe(state);
  expect(f.local.environments.has(id)).toBe(false);
});

it('removes a new layer after the startup handshake fails and retries on restart', async () => {
  const create = f.local.create.bind(f.local);
  let registered: unknown;
  vi.spyOn(f.local, 'create').mockImplementationOnce(async (...args) => {
    registered = JSON.parse(String(f.store.db.prepare("SELECT options FROM task_environments WHERE conversation_id=? AND state='creating'").get(args[0])!.options));
    const handle = await create(...args);
    await handle.reclaim();
    throw new Error('Task handshake failed');
  });
  const destroy = vi.spyOn(f.local, 'destroy').mockRejectedValueOnce(new Error('Busy'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { conversationId: id } = await f.desk.client.call('tasks.create', { ...goalParams(f), goal: undefined });
  await advance();
  expect(runEvents(id).at(-1)).toBe('failed');
  expect(destroy).toHaveBeenCalledOnce();
  expect(registered).toEqual(f.service.environmentOptions(id));
  expect(f.local.environments.has(id)).toBe(true);
  await restart(async service => {
    await waitForEnvironmentCleanup(service, id);
    expect(destroy).toHaveBeenCalledTimes(2);
    expect(f.local.environments.has(id)).toBe(false);
  });
});

it('waits for the matching terminal event before reading the Docker cleanup result', async () => {
  const workers = observeWorkers();
  const { id, runId } = await ordinaryTask();
  const gate = holdRemoval();
  const result = waitForWorkerEnd(f, runId, workers[0].exit.promise);
  await settle(workers[0], 'completed');
  await gate.entered;
  const before = f.service.run(runId).env_state;
  gate.release();
  await advance();
  expect(before).toBe('paused');
  expect(await result).toMatchObject({ code: 0, run: { id: runId, conversation_id: id, state: 'finished', env_state: 'none' } });
});

it('releases an environment that finishes opening after the stop was published', async () => {
  const create = f.local.create.bind(f.local);
  vi.spyOn(f.local, 'create').mockImplementationOnce(async (...args) => {
    const handle = await create(...args);
    await stopTask(args[0]);
    return handle;
  });
  const { conversationId: id } = await createGoalTask(f);
  await advance();
  expect(runEvents(id)).toEqual(['queued', 'running', 'stopped']);
  expect(f.local.environments.has(id)).toBe(false);
});

it.each(['removed', 'reused'])('ignores late command output after writableLimit when the log directory is %s', async mode => {
  const workers = observeWorkers();
  const { id, runId } = await ordinaryTask();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exit = Promise.withResolvers<number>();
  vi.spyOn(f.service['handles'].get(id)!, 'exec').mockReturnValueOnce({
    stdout, stderr, exit: exit.promise, terminate: async () => {},
  });
  const command = {
    toolUseId: 'delayed', cmd: ['echo'], cwd: '/workspace', env: {}, maxOutputBytes: 512, timeoutMs: 5000,
  };
  const pending = workers[0].handler.request('env.exec', command);
  stdout.write('before');
  await advance(1000);
  const path = commandOutputPath(f.store.dataDir, id, 'delayed');
  expect(readFileSync(path, 'utf8')).toBe('before');
  await f.service.failForDisk(runId, 'writableLimit', false);
  await advance();
  expect(runEvents(id).at(-1)).toBe('failed');
  const directory = commandOutputDirectory(f.store.dataDir, id);
  expect(existsSync(directory)).toBe(false);
  if (mode === 'reused') {
    f.service.enqueue({ conversationId: id, source: 'user', message: 'Continue', hidden: false });
    await advance();
    await workers[1].handler.request('env.exec', { ...command, cmd: ['echo', 'new'] });
    stdout.write('late');
    await advance(1000);
    expect(readFileSync(path, 'utf8')).toBe('new\n');
  }
  stdout.end('after');
  stderr.end();
  exit.resolve(0);
  await expect(pending).resolves.toMatchObject({ exitCode: 0 });
  if (mode === 'reused') expect(readFileSync(path, 'utf8')).toBe('new\n');
  else expect(existsSync(directory)).toBe(false);
});

it('skips the handoff boundary copy if the run ended while the package was being prepared', async () => {
  const workers = observeWorkers();
  const { id, runId } = await ordinaryTask();
  const reserved = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const stop = f.service.stopForHandoff.bind(f.service);
  vi.spyOn(f.service, 'stopForHandoff').mockImplementationOnce((conversation, reserve) => stop(conversation, async () => {
    const result = await reserve();
    reserved.resolve();
    await release.promise;
    return result;
  }));
  const cancel = await moveBack(id);
  const saving = workers[0].handler.request('state.save', {
    expectedRevision: 0, state: { status: 'running', loop: { execution: { plannedSteps: [] } } },
  });
  await reserved.promise;
  const states = f.service['runStates'];
  const discard = states.discardFile.bind(states);
  const removed = Promise.withResolvers<void>();
  const publish = Promise.withResolvers<void>();
  vi.spyOn(states, 'discardFile').mockImplementationOnce(async (...args) => {
    await discard(...args);
    removed.resolve();
    await publish.promise;
  });
  await f.service.failForDisk(runId, 'writableLimit', false);
  await removed.promise;
  release.resolve();
  const [result] = await Promise.allSettled([saving]);
  publish.resolve();
  await advance();
  expect(result).toMatchObject({ status: 'fulfilled', value: { revision: 1 } });
  expect(await f.local.status(id)).toBe('paused');
  await cancel();
  await advance();
  expect(f.local.environments.has(id)).toBe(false);
});

async function queuedGoal() {
  const workers = observeWorkers();
  await createGoalTask(f);
  await advance();
  const { conversationId: id } = await createGoalTask(f);
  const runId = f.service.activeRun(id)!.id;
  const dir = join(f.store.dataDir, 'conversations', id);
  return { workers, id, runId, dir, path: join(dir, 'runs', runId + '.json') };
}

it('keeps a new message queued when a handoff is cancelled during cleanup', async () => {
  const workers = observeWorkers();
  const { conversationId: id } = await createGoalTask(f);
  await advance();
  const gate = delayCleanup();
  await settle(workers[0], 'completed');
  await gate.entered;
  try {
    await f.desk.client.call('tasks.send', { conversationId: id, message: 'Next', clientRequestId: newRequestId() });
    const next = f.service.activeRun(id)!;
    const cancel = await moveBack(id);
    await vi.advanceTimersByTimeAsync(0);
    expect((await f.desk.client.call('handoff.pending', {})).items[0].state).toBe('ready');
    await cancel();
    expect.soft(f.service.run(next.id).state).toBe('queued');
    expect.soft(f.store.db.prepare('SELECT 1 FROM run_queue WHERE run_id=?').get(next.id)).toBeDefined();
    expect.soft(f.store.db.prepare('SELECT 1 FROM settings WHERE key=?').get('run:publish:' + next.id)).toBeDefined();
  } finally { gate.release(); }
  await advance();
  await advance();
  expect(runEvents(id)).toEqual(['queued', 'running', 'finished', 'queued', 'running']);
  expect(f.service.activeRun(id)?.source).toBe('user');
});

it('delivers every committed seq to a live client and resumes from its cursor after a failed handoff', async () => {
  const { id, dir, workers } = await queuedGoal();
  const { events, client } = f.desk;
  const base = events.currentSeq();
  const live: number[] = [];
  await client.subscribe(base, e => live.push(e.seq));
  const gate = delayCleanup();
  await settle(workers[0], 'error');
  await gate.entered;
  try {
    writeFileSync(join(dir, 'checkpoint.json'), '{');
    await moveBack(id);
    await vi.advanceTimersByTimeAsync(0);
    expect((await client.call('handoff.pending', {})).items[0].state).toBe('failed');
    const cursor = live.at(-1)!;
    client.close();
    const offline = events.publishEvent('pair.mobileRegistered', null, { deviceId: 'm1', name: 'Phone', model: 'Phone' });
    await client.connect();
    const replay: number[] = [];
    await client.subscribe(cursor, e => replay.push(e.seq));
    await client.call('handoff.pending', {});
    const committed = events.since(base).map(event => event.seq);
    expect(replay).toEqual([offline]);
    expect([...live, ...replay]).toEqual(committed);
    expect(f.published.filter(event => event.seq > base).map(event => event.seq)).toEqual(committed);
  } finally { gate.release(); }
  await advance();
});

it('defers listener publications until earlier events reach every observer', () => {
  const { events } = f.desk;
  const base = events.currentSeq();
  const received: number[] = [];
  const publish = () => events.publishEvent('pair.mobileRegistered', null, { deviceId: 'm1', name: 'Phone', model: 'Phone' });
  events.listen(event => { if (event.seq === base + 1) publish(); });
  events.listen(event => received.push(event.seq));
  f.store.transaction(() => {
    publish();
    f.store.transaction(() => { publish(); throw new Error('cancel'); }, () => {});
    publish();
  });
  expect(received).toEqual([base + 1, base + 2, base + 3]);
});

it.each(['success', 'failure'])('publishes a transferred run only after its start file write (%s)', async mode => {
  const workers = observeWorkers();
  const { conversationId, package: packet } = handoffToCloudFixture.params;
  const params = {
    conversationId, locationRevision: 0, clientRequestId: newRequestId(),
    origin: { deviceId: f.desk.device.deviceId }, package: { ...packet, queuedInputs: [] },
  };
  if (mode === 'failure') {
    obstructWrite('start');
    const line = JSON.stringify({ jsonrpc: '2.0', id: 93, method: 'handoff.toCloud', dataEpoch: f.desk.client.hello!.dataEpoch, params });
    await expect(f.dispatch(line)).rejects.toMatchObject({
      name: 'StorageFailure', cause: { code: 'EISDIR' },
    });
  } else await f.desk.client.call('handoff.toCloud', params as never);
  await advance();
  expect(runEvents(conversationId)).toEqual(mode === 'failure' ? [] : ['queued', 'running']);
  expect(f.service.activeRun(conversationId)?.state).toBe(mode === 'failure' ? 'queued' : 'running');
  expect(workers).toHaveLength(mode === 'failure' ? 0 : 1);
});

it('starts the committed attempt even when onChange throws', async () => {
  const workers = observeWorkers();
  const off = f.service.onChange(() => {
    if (!f.service['attempts'].size) return;
    off();
    throw new TypeError('running listener');
  });
  await expect(createGoalTask(f)).rejects.toMatchObject({ code: RpcErrorCode.internalError });
  await advance();
  expect(workers).toHaveLength(1);
  const id = String(f.store.db.prepare("SELECT conversation_id FROM runs WHERE state='running'").get()!.conversation_id);
  const next = await createGoalTask(f);
  await stopTask(id);
  await settle(workers[0], 'aborted');
  await advance();
  expect(runEvents(id)).toEqual(['queued', 'running', 'stopped']);
  expect(f.service.activeRun(next.conversationId)?.state).toBe('running');
  expect(workers).toHaveLength(2);
});

it('starts a recovered attempt when running delivery fails after the environment check', async () => {
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance();
  await workers[0].handler.request('state.save', { expectedRevision: 0, state: { status: 'running' } });
  f.sync.ready = false;
  await restart(async service => {
    const off = service['options'].events().listen(event => {
      if (event.type !== 'run.state' || (event.payload as { state: string }).state !== 'running') return;
      off();
      throw new TypeError('running delivery');
    });
    f.sync.ready = true;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    service.settingsSynced();
    expect(service.activeRun(conversationId)?.state).toBe('queued');
    await advance(0, service);
    expect(log).toHaveBeenCalledWith('[store] Detached observer failed:', expect.objectContaining({ message: 'running delivery' }));
    expect(service.activeRun(conversationId)?.state).toBe('running');
    expect(workers).toHaveLength(2);
  });
});

it('ends a running record without an attempt before acknowledging stop', async () => {
  f.store.db.prepare("UPDATE runs SET state='running', waiting_for=NULL WHERE id='run'").run();
  expect(await stopTask(ID)).toEqual({ ok: true });
  expect(f.service.run('run').state).toBe('stopped');
  expect(f.service.activeRun(ID)).toBeUndefined();
  expect(runEvents(ID)).toEqual(['stopped']);
});

it('waits for an in-flight measurement and discards it when the conversation is deleted', async () => {
  const workers = observeWorkers();
  const driver = f.service['options'].envDriver as LocalEnvDriver;
  driver.memoryBytes = 1024;
  const { conversationId } = await createGoalTask(f);
  await advance();
  await settle(workers[0], 'max_turns');
  await advance();
  const [paused] = f.service['pausedEnvironments']();
  const handle = f.service['handles'].get(conversationId)!;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const measure = handle.memoryCurrent;
  const measurements = vi.spyOn(handle, 'memoryCurrent').mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return measure();
  });
  const usage = paused.memoryCurrent();
  await entered.promise;
  f.store.db.prepare('UPDATE conversations SET deleted_at=? WHERE id=?').run(NOW, conversationId);
  const detach = f.service.detachEnvironment(conversationId);
  await vi.advanceTimersByTimeAsync(0);
  expect.soft(f.service['handles'].has(conversationId)).toBe(true);
  release.resolve();
  await detach;
  expect(await usage).toBe(0);
  expect(await paused.memoryCurrent()).toBe(0);
  await paused.reclaim();
  expect(measurements).toHaveBeenCalledTimes(1);
  expect(await driver.status(conversationId)).toBe('paused');
  expect(f.service['handles'].has(conversationId)).toBe(false);
});

it('queues only the conversation awaiting startup inspection until the retry succeeds', async () => {
  observeWorkers();
  const { id, runId } = await ordinaryTask();
  await f.service.halt();
  vi.spyOn(f.local, 'status').mockRejectedValueOnce(new Error('Environment service unavailable'));
  await restart(async service => {
    await advance(0, service);
    expect(service.run(runId).state).toBe('queued');
    expect(allocation(id)).toMatchObject({ state: 'ready' });
    await advance(30_000, service);
    expect(service.run(runId).state).toBe('running');
  });
});

describe('shutdown admission', () => {
  it('refuses new messages, approvals and repeated deletion requests immediately', async () => {
    const { id, runId } = await waitingTask('approval', false, true);
    const item = pendingItems(f.store, runId)[0];
    registerStorageMethods(f.router, f.store, f.service, f.local, localSpaceMeter(f.store.dataDir));
    const remove = { id, clientRequestId: newRequestId() };
    f.service.beginShutdown();
    const results = await Promise.allSettled([
      f.desk.client.call('tasks.send', { conversationId: ID, message: 'Next', clientRequestId: newRequestId() }),
      f.desk.client.call('approvals.decide', { approvalId: item.id, revision: item.revision, allow: true, clientRequestId: newRequestId() }),
      f.desk.client.call('conversations.delete', remove),
      f.desk.client.call('conversations.delete', remove),
    ]);
    for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: { code: RpcErrorCode.maintenance } });
    expect(f.service.run(runId).state).toBe('waiting');
    expect(f.store.db.prepare('SELECT deleted_at FROM conversations WHERE id=?').get(id)?.deleted_at).toBeNull();
  });

  it('acknowledges a committed deletion when shutdown precedes cleanup and resumes it on restart', async () => {
    const { id, marker } = await waitingTask('approval', false, true);
    registerStorageMethods(f.router, f.store, f.service, f.local, localSpaceMeter(f.store.dataDir));
    f.store.db.function('shutdown_after_delete', () => {
      f.store.afterCommit(() => f.service.beginShutdown());
      return 1;
    });
    f.store.db.exec('CREATE TEMP TRIGGER closing AFTER UPDATE OF deleted_at ON conversations BEGIN SELECT shutdown_after_delete(); END');
    await expect(f.desk.client.call('conversations.delete', { id, clientRequestId: newRequestId() })).resolves.toEqual({ ok: true });
    expect(allocation(id)?.state).toBe('deleting');
    await restart(async service => {
      await advance(0, service);
      const sweep = registerStorageMethods(new MethodRouter(), service.store, service, f.local, localSpaceMeter(service.store.dataDir));
      await sweep();
      expect(allocation(id)).toBeUndefined();
      expect(existsSync(marker)).toBe(false);
    });
  });

  it('releases a handoff boundary and listener and retains the request for resumeHandoffs', async () => {
    observeWorkers();
    const { id, runId } = await ordinaryTask();
    const service = f.service;
    const listeners = service['listeners'].size;
    const stopping = vi.spyOn(service, 'stopForHandoff');
    await moveBack(id);
    await advance();
    const pending = pendingHandoff(f.store, id)!;
    expect(service['handoffBoundaries'].has(id)).toBe(true);
    let done = false;
    void stopping.mock.results[0].value.then(() => { done = true; });
    service.beginShutdown();
    await f.registry.quiesce();
    await service.halt();
    expect(done).toBe(true);
    expect(service['handoffBoundaries'].has(id)).toBe(false);
    expect(service['listeners'].size).toBeLessThanOrEqual(listeners);
    expect(service.run(runId).state).toBe('running');
    expect(pendingHandoff(f.store, id)).toEqual(pending);
    await restart(async next => {
      const resume = registerHandoffMethods(new MethodRouter(), next.store, () => next, createEventLog(next.store), f.changes);
      const boundary = vi.spyOn(next, 'stopForHandoff');
      resume();
      expect(boundary).toHaveBeenCalledWith(id, expect.any(Function));
      await expect(boundary.mock.results[0].value).resolves.toBe(true);
      await advance(0, next);
      expect(pendingHandoff(next.store, id)?.id).toBe(pending.id);
      expect(next.store.db.prepare('SELECT value FROM settings WHERE key=?').get('handoff:ready:' + id)?.value).toBe('ready');
    });
  });
});

it.each(['daemon shutdown', 'backup restore'])('stops startup retries before %s waits for a storage deletion', async phase => {
  const workers = observeWorkers();
  const { id, runId } = await ordinaryTask();
  await f.service.halt();
  resetGoalDriverForTest();
  const { dataDir, db } = f.store;
  const { deviceId } = f.desk.device;
  const migrate = createMigration(f.store, async () => { throw new Error('Unexpected connector probe'); });
  await migrate(deviceId, {
    clientRequestId: newRequestId(), preferences: { hlc: { time: f.clock(), counter: 0, deviceId }, values: { language: 'en-US' } },
  });
  db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES('other','Other','cloud','waiting',1,2)");
  const options = f.service.environmentOptions('other');
  await f.local.create('other', options);
  db.prepare("INSERT INTO task_environments(env_id,conversation_id,options,state) VALUES('other','other',?,'ready')").run(JSON.stringify(options));
  db.exec("UPDATE conversations SET deleted_at=3 WHERE id='other'");
  const removal = holdRemoval();
  let unavailable = true;
  const inspections = vi.spyOn(f.local, 'status').mockImplementation(async target => {
    if (target === id && unavailable) {
      unavailable = false;
      throw new Error('Environment service unavailable');
    }
    return LocalEnvDriver.prototype.status.call(f.local, target);
  });
  vi.spyOn(linkServices, 'startLinkServices').mockImplementation(async ({ store, identity }) => ({
    endpointId: identity.endpointId, router: new MethodRouter(), registry: new SessionRegistry(),
    events: createEventLog(store), transfers: new TransferRegistry(store.now), stop: async () => {},
  }));
  vi.spyOn(PairingService.prototype, 'startEntry').mockResolvedValue({ port: 0, close: async () => {} });
  vi.spyOn(adminSocket, 'prepareAdminDirectory').mockReturnValue(1);
  vi.spyOn(adminSocket, 'startAdminSocket').mockResolvedValue({ close: async () => {} });
  const backups = vi.spyOn(backupOperations, 'registerBackupOperations');
  const daemon = await startDaemon({
    dataDir, adminSocket: join(dataDir, 'admin.sock'), port: 0, versions: linkServices.defaultVersions('0.63.0'),
    restart: vi.fn(),
    runs: {
      envDriver: () => f.local, connectorDriver: async () => new LocalConnectorDriver(join(dataDir, 'connectors')),
      imageVersion: 'test', workerPath: join(dataDir, 'worker.mjs'), resourceDir: dataDir,
    },
  });
  const service = daemon.services().runs!;
  await removal.entered;
  const { link, store } = daemon.services();
  const desk = await openFileSession(store, { ...link, name: 'shutdown' });
  const finish = link.registry.beginActivity();
  const stopping = phase === 'daemon shutdown' ? daemon.stop() : backups.mock.calls[0][3]({
    device: f.desk.device, session: f.registry.sessions()[0], afterReply: vi.fn(),
  }).stopRuns();
  try {
    expect(link.registry.quiescing).toBe(true);
    await expect(desk.client.call('conversations.delete', { id, clientRequestId: newRequestId() })).rejects.toMatchObject({ code: RpcErrorCode.maintenance });
    expect(service['freeSlots']()).toBe(0);
    await advance(30_000, service);
    expect(service.run(runId).state).toBe('queued');
    expect(service['attempts'].size).toBe(0);
    expect(workers).toHaveLength(1);
    expect(inspections.mock.calls.filter(([target]) => target === id)).toHaveLength(1);
    removal.release();
    await advance(0, service);
    expect(service['halting']).toBeUndefined();
  } finally {
    await desk.close();
    finish();
    removal.release();
    await stopping;
    if (phase === 'backup restore') await daemon.stop();
  }
  expect(allocation('other')).toBeUndefined();
  if (phase === 'backup restore') expect(allocation(id)).toBeUndefined();
  else expect(allocation(id)).toMatchObject({ state: 'ready' });
});

it('waits for a run state write before killing its worker during shutdown', async () => {
  const worker = controlledWorker();
  const { runId } = await ordinaryTask();
  const handler = await worker.started.promise;
  const states = f.service['runStates'];
  const save = states.save.bind(states);
  const release = Promise.withResolvers<void>();
  vi.spyOn(states, 'save').mockImplementationOnce(async (...args) => {
    await release.promise;
    return save(...args);
  });
  const saving = saveRetryableError(handler);
  const kill = vi.spyOn(f.service['attempts'].get(runId)!.worker!, 'kill');
  const stopping = f.service.halt();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(kill).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await Promise.all([saving, stopping]);
  }
  expect(kill).toHaveBeenCalledOnce();
  expect(states.revision(runId)).toBe(1);
});

it('keeps an unanswered startup inspection out of the slot count and resumes other conversations', async () => {
  const workers = observeWorkers();
  const first = await ordinaryTask();
  const { conversationId } = await f.desk.client.call('tasks.create', { ...goalParams(f), goal: undefined });
  expect(f.service.activeRun(conversationId)?.state).toBe('queued');
  await f.service.halt();
  resetGoalDriverForTest();
  const release = Promise.withResolvers<void>();
  const status = f.local.status.bind(f.local);
  vi.spyOn(f.local, 'status').mockImplementationOnce(async id => {
    await release.promise;
    return status(id);
  });
  const starting = f.start();
  try {
    await vi.waitFor(() => expect(workers).toHaveLength(2));
    const service = await starting;
    expect(service.run(first.runId).state).toBe('queued');
    expect(service.activeRun(conversationId)?.state).toBe('running');
    expect(service['attempts'].size).toBe(1);
    expect(service['pausedEnvironments']()).toEqual([]);
    await settle(workers[1], 'completed');
    await vi.waitFor(() => expect(service.activeRun(conversationId)).toBeUndefined());
    expect(service.run(first.runId).state).toBe('queued');
    release.resolve();
    await advance(0, service);
    expect(service.run(first.runId).state).toBe('running');
  } finally {
    release.resolve();
    await (await starting).halt();
  }
});

it('reports a startup inspection storage failure without scheduling a driver retry', async () => {
  observeWorkers();
  const { runId } = await ordinaryTask();
  await f.service.halt();
  const fatal = vi.spyOn(storeProcess, 'fatal').mockImplementation(() => {});
  const failure = new StorageFailure('read failed', new Error('disk'));
  const inspect = vi.spyOn(f.local, 'status').mockRejectedValueOnce(failure);
  await restart(async service => {
    await advance(30_000, service);
    expect(fatal).toHaveBeenCalledExactlyOnceWith(failure);
    expect(inspect).toHaveBeenCalledOnce();
    expect(service.run(runId).state).toBe('queued');
  });
});

it('keeps the startup inspection retry when a queued run stops during a driver outage', async () => {
  observeWorkers();
  const { id, runId } = await ordinaryTask();
  await f.service.halt();
  const fatal = vi.spyOn(storeProcess, 'fatal').mockImplementation(() => {});
  const status = vi.spyOn(f.local, 'status').mockRejectedValue(new Error('Driver unavailable'));
  await restart(async service => {
    await advance(0, service);
    service.stopConversation(id);
    while (service['work'].size) await Promise.allSettled(service['work']);
    status.mockRestore();
    expect(fatal).not.toHaveBeenCalled();
    expect(service.run(runId).state).toBe('stopped');
    expect(allocation(id)).toBeDefined();
    await advance(30_000, service);
    expect(allocation(id)).toBeUndefined();
  });
});

it.each(['error', 'pending'])('continues other startup deletions while one inspection is %s', async phase => {
  const workers = observeWorkers();
  const destroy = vi.spyOn(f.local, 'destroy').mockRejectedValue(new Error('Busy'));
  const ids: string[] = [];
  for (const index of [0, 1]) {
    const { id } = await ordinaryTask();
    ids.push(id);
    await settle(workers[index], 'completed');
    await advance();
    expect(allocation(id)?.state).toBe('deleting');
  }
  await f.service.halt();
  resetGoalDriverForTest();
  destroy.mockRestore();
  const release = Promise.withResolvers<void>();
  const status = f.local.status.bind(f.local);
  let blocked = true;
  vi.spyOn(f.local, 'status').mockImplementation(async id => {
    if (id === ids[0] && blocked) {
      if (phase === 'error') throw new Error('Inspection unavailable');
      await release.promise;
    }
    return status(id);
  });
  const service = await f.start();
  try {
    await vi.waitFor(() => expect(ids.map(id => allocation(id)?.state)).toEqual(['deleting', undefined]));
    blocked = false;
    release.resolve();
    await advance(30_000, service);
    expect(allocation(ids[0])).toBeUndefined();
  } finally {
    release.resolve();
    await service.halt();
  }
});

it('quiesces after connector close fails on worker exit', async () => {
  const workers = observeWorkers();
  const { id, runId } = await ordinaryTask();
  const failure = new Error('connector close failed');
  const fatal = vi.spyOn(storeProcess, 'fatal').mockImplementation(() => {});
  vi.spyOn(f.service['attempts'].get(runId)!.connectors!, 'close').mockRejectedValueOnce(failure);
  await settle(workers[0], 'completed');
  await Promise.allSettled(f.service['work']);
  expect(fatal).toHaveBeenCalledExactlyOnceWith(failure);
  expect(allocation(id)?.last_status).toBe('paused');
});

it('quiesces after a storage failure between acquisition and worker startup', async () => {
  const fatal = vi.spyOn(storeProcess, 'fatal').mockImplementation(() => {});
  const failure = new StorageFailure('read run', new Error('disk'));
  const create = f.local.create.bind(f.local);
  vi.spyOn(f.local, 'create').mockImplementationOnce(async (...args) => {
    const handle = await create(...args);
    vi.spyOn(f.service, 'run').mockImplementationOnce(() => { throw failure; });
    return handle;
  });
  const { conversationId } = await createGoalTask(f);
  await vi.advanceTimersByTimeAsync(0);
  await Promise.allSettled(f.service['work']);
  expect(fatal).toHaveBeenCalledExactlyOnceWith(failure);
  expect(allocation(conversationId)?.last_status).toBe('paused');
});

it.each(['stop', 'refusal'])('quiesces after worker and connector cleanup failures during startup %s', async phase => {
  const fatal = vi.spyOn(storeProcess, 'fatal').mockImplementation(() => {});
  const worker = new Error('kill failed');
  const connector = new Error('close failed');
  const storage = new StorageFailure('read failed', new Error('disk'));
  observeWorkers(async () => {
    const [attempt] = f.service['attempts'].values();
    const kill = attempt.worker!.kill.bind(attempt.worker);
    vi.spyOn(attempt.worker!, 'kill').mockImplementationOnce(async () => { await kill(); throw worker; });
    vi.spyOn(attempt.connectors!, 'close').mockRejectedValueOnce(connector);
    if (phase === 'stop') f.service.stopConversation(attempt.conversationId);
    else throw storage;
  });
  const { conversationId } = await createGoalTask(f);
  await vi.advanceTimersByTimeAsync(0);
  while (f.service['work'].size) await Promise.allSettled(f.service['work']);
  const errors = phase === 'stop' ? [worker, connector] : [worker, connector, storage];
  expect(fatal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errors: expect.arrayContaining(errors) }));
  if (phase === 'refusal') expect(fatal.mock.calls[0][0]).toBeInstanceOf(StorageFailure);
  expect(await f.local.status(conversationId)).not.toBe('running');
});

it('preserves a SQLite removal failure during halt', async () => {
  const workers = observeWorkers();
  const { id } = await ordinaryTask();
  await f.service.halt();
  resetGoalDriverForTest();
  const service = await f.start();
  await advance(0, service);
  f.store.db.exec("CREATE TRIGGER refuse_delete BEFORE DELETE ON task_environments BEGIN SELECT RAISE(ABORT, 'cannot delete'); END;");
  const removal = holdRemoval();
  await settle(workers[1], 'completed');
  await removal.entered;
  const halting = service.halt();
  removal.release();
  await expect(halting).rejects.toMatchObject({ name: 'StorageFailure', cause: { message: 'cannot delete' } });
  expect(allocation(id)).toMatchObject({ state: 'deleting', last_status: 'missing' });
});

it('preserves the first failed halt result on subsequent calls', async () => {
  observeWorkers();
  const { id } = await ordinaryTask();
  await f.service.halt();
  resetGoalDriverForTest();
  const service = await f.start();
  await advance(0, service);
  const failure = new Error('pause unavailable');
  vi.spyOn(service['handles'].get(id)!, 'pause').mockRejectedValueOnce(failure);
  await expect(service.halt()).rejects.toBe(failure);
  await expect(service.halt()).rejects.toBe(failure);
});

it('clears a foreign binding confirmed after a failed pause', async () => {
  const { workers, id, runId } = await pendingTask('approval', true);
  const fatal = vi.spyOn(storeProcess, 'fatal').mockImplementation(() => {});
  const failure = new Error('binding changed');
  const driver: EnvDriver = f.local;
  const inspect = vi.spyOn(driver, 'status');
  vi.spyOn(f.service['handles'].get(id)!, 'pause').mockImplementationOnce(async () => {
    inspect.mockResolvedValueOnce('foreign');
    throw failure;
  });
  await settle(workers[0], 'suspended');
  await Promise.allSettled(f.service['work']);
  expect(fatal).not.toHaveBeenCalled();
  expect(allocation(id)).toBeUndefined();
  expect(f.service.run(runId)).toMatchObject({ environment_loss: 'foreign', env_state: 'none' });
});

it('cleans other deleted conversations while one removal is pending', async () => {
  const sweep = registerStorageMethods(f.router, f.store, f.service, f.local, localSpaceMeter(f.store.dataDir));
  for (const id of ['first', 'second']) {
    f.store.db.prepare("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES(?,'','cloud','idle',1,1)").run(id);
    const options = f.service.environmentOptions(id);
    await f.local.create(id, options);
    f.store.db.prepare("INSERT INTO task_environments(env_id,conversation_id,options,state) VALUES(?,?,?,'ready')").run(id, id, JSON.stringify(options));
    await f.desk.client.call('conversations.delete', { id, clientRequestId: newRequestId() });
  }
  await advance();
  const removal = holdRemoval();
  const cleaning = sweep();
  await removal.entered;
  const other = sweep();
  try {
    await vi.waitFor(() => expect(f.store.db.prepare('SELECT id FROM conversations WHERE files_deleted_at IS NOT NULL').all())
      .toEqual([{ id: 'second' }]));
  } finally {
    removal.release();
    await Promise.all([cleaning, other]);
  }
  expect(removal.destroy.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);
});

it('reports a failed pause of a live environment to the fatal error handler', async () => {
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance();
  const failure = new Error('Pause refused');
  const fatal = vi.spyOn(storeProcess, 'fatal').mockImplementation(() => {});
  vi.spyOn(f.service['handles'].get(conversationId)!, 'pause').mockRejectedValueOnce(failure);
  await settle(workers[0], 'completed');
  await Promise.allSettled(f.service['work']);
  expect(fatal).toHaveBeenCalledWith(failure);
  expect(f.service.activeRun(conversationId)).toMatchObject({ state: 'running', env_state: 'running' });
});

it('finishes once when the environment exits between inspection and pause', async () => {
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance();
  const handle = f.service['handles'].get(conversationId)!;
  const pause = handle.pause;
  vi.spyOn(handle, 'pause').mockImplementationOnce(async () => {
    await handle.reclaim();
    await pause();
  });
  const run = f.service.activeRun(conversationId)!;
  await settle(workers[0], 'max_turns');
  await advance();
  expect(f.service.run(run.id)).toMatchObject({ state: 'finished', env_state: 'reclaimed' });
  expect(runEvents(conversationId).filter(state => state === 'finished')).toHaveLength(1);
});

it('recovers a saved result and a stop after both environments exited', async () => {
  // Two tasks at their memory limits run side by side on a 16 GiB server.
  await f.close();
  f = await open({ totalMemoryBytes: 16 * 1024 ** 3 });
  f.store.db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('concurrency','2',1)").run();
  const workers = observeWorkers();
  const first = await createGoalTask(f);
  await advance();
  const second = await createGoalTask(f);
  await advance();
  const result = f.service.activeRun(first.conversationId)!;
  const stopped = f.service.activeRun(second.conversationId)!;
  await workers[0].handler.request('state.save', { expectedRevision: 0, state: {
    status: 'terminal', result: { reason: 'max_turns' },
  } });
  await stopTask(second.conversationId);
  for (const id of [first.conversationId, second.conversationId]) await f.service['handles'].get(id)!.reclaim();
  await restart(async service => {
    await waitForEnvironmentCleanup(service, second.conversationId);
    expect(service.run(result.id)).toMatchObject({ state: 'finished', env_state: 'reclaimed' });
    expect(service.run(stopped.id)).toMatchObject({ state: 'stopped', env_state: 'none' });
    expect(workers).toHaveLength(2);
  });
});

it('records an exited environment while a recovered run waits for settings', async () => {
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance();
  await workers[0].handler.request('state.save', { expectedRevision: 0, state: { status: 'running' } });
  await f.service['handles'].get(conversationId)!.reclaim();
  f.sync.ready = false;
  await restart(async service => {
    expect(service.activeRun(conversationId)).toMatchObject({ state: 'queued', env_state: 'reclaimed' });
    f.sync.ready = true;
    service.settingsSynced();
    await advance(0, service);
    expect(workers).toHaveLength(2);
    expect(service.activeRun(conversationId)).toMatchObject({ state: 'running', env_state: 'running' });
  });
});

it('keeps a missing layer distinct from a reclaimed one when another run checks memory during recovery', async () => {
  const workers = observeWorkers();
  const { id, runId } = await ordinaryTask();
  await workers[0].handler.request('state.save', { expectedRevision: 0, state: { status: 'running' } });
  f.sync.ready = false;
  await restart(async service => {
    expect(service.run(runId)).toMatchObject({ state: 'queued', env_state: 'paused' });
    const [paused] = service['pausedEnvironments']();
    await f.local.destroy(id);
    const driver: EnvDriver = f.local;
    vi.spyOn(driver, 'status').mockResolvedValue('missing');
    const create = vi.spyOn(driver, 'create');
    expect(await paused.memoryCurrent()).toBe(0);
    f.sync.ready = true;
    service.settingsSynced();
    await advance(0, service);
    expect(service.run(runId)).toMatchObject({ state: 'failed', environment_loss: 'missing', error: 'environmentLost' });
    expect(create).not.toHaveBeenCalled();
    expect(workers).toHaveLength(1);
  });
});

it('pauses before requeueing a recovered run while dispatch is frozen', async () => {
  observeWorkers();
  const { id, runId } = await ordinaryTask();
  await f.service.halt();
  expect(f.local.environments.get(id)?.state).toBe('paused');
  expect(f.service.run(runId).env_state).toBe('paused');
  expect(f.service['attempts'].size).toBe(0);
  const destroy = vi.spyOn(f.local, 'destroy').mockRejectedValueOnce(new Error('Busy'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  resetGoalDriverForTest();
  const service = await f.start(f.store, f.events, 'test', undefined, true);
  try {
    expect(service.run(runId)).toMatchObject({ state: 'queued', env_state: 'paused' });
    expect(f.local.environments.get(id)?.state).toBe('paused');
    const router = new MethodRouter();
    registerHandoffMethods(router, f.store, () => service, f.events, f.changes);
    const desk = await openFileSession(f.store, { router, events: f.events });
    try {
      f.store.db.prepare("UPDATE conversations SET location_epoch='old' WHERE id=?").run(id);
      await desk.client.call('handoff.reclaim', { conversationId: id, clientRequestId: newRequestId() });
    } finally { await desk.close(); }
    await advance(0, service);
    expect(service.run(runId)).toMatchObject({ state: 'stopped', env_state: 'paused' });
    expect(destroy).toHaveBeenCalledOnce();
    expect(needsEnvironmentCleanup(f.store, id)).toBe(true);
    expect(f.local.environments.get(id)?.state).toBe('paused');
  } finally { await service.halt(); }
});

it('rejects a driver without inspection before recovering a revoked environment', async () => {
  observeWorkers();
  const { id } = await ordinaryTask();
  await f.service.halt();
  f.store.db.prepare("UPDATE task_environments SET state='deleting' WHERE conversation_id=?").run(id);
  Object.defineProperty(f.local, 'status', { value: undefined, configurable: true });
  resetGoalDriverForTest();
  await expect(f.start(f.store, f.events, 'test', undefined, true)).rejects.toThrow(/status/);
});

it.each(['reclaim', 'delete'])('pauses the registered environment after a crash during %s despite a busy removal', async action => {
  observeWorkers();
  const { id, runId } = await ordinaryTask();
  const original = f.service.environmentOptions(id);
  await f.service.halt();
  // The daemon exited after the ownership transaction committed, before the worker stopped.
  await (await f.local.open(id)).resume();
  f.store.transaction(() => {
    f.store.db.prepare("UPDATE runs SET env_state='running' WHERE id=?").run(runId);
    if (action === 'reclaim') {
      f.store.db.prepare("UPDATE conversations SET location='device',device_id=? WHERE id=?").run(f.desk.device.deviceId, id);
      f.store.db.prepare("UPDATE runs SET error='restoredElsewhere' WHERE id=?").run(runId);
    } else f.store.db.prepare('UPDATE conversations SET deleted_at=? WHERE id=?').run(NOW, id);
    f.store.db.prepare('UPDATE runs SET stop_at_step_boundary=1 WHERE id=?').run(runId);
  });
  expect(needsEnvironmentCleanup(f.store, id)).toBe(true);
  expect(f.local.environments.get(id)?.state).toBe('running');
  const status = vi.spyOn(f.local, 'status');
  const destroy = vi.spyOn(f.local, 'destroy').mockRejectedValueOnce(new Error('Busy'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await restart(async service => {
    await advance(0, service);
    if (action === 'delete') {
      const sweep = registerStorageMethods(new MethodRouter(), service.store, service, f.local, localSpaceMeter(f.store.dataDir));
      await sweep();
    }
    expect(status).toHaveBeenCalledWith(id, { workspace: original.workspace, imageKind: original.imageKind, imageVersion: original.imageVersion });
    expect(service.run(runId)).toMatchObject({ state: 'stopped', env_state: 'paused' });
    expect(destroy).toHaveBeenCalledExactlyOnceWith(id, environmentParameters(original));
    expect(needsEnvironmentCleanup(service.store, id)).toBe(true);
    expect(f.local.environments.get(id)?.state).toBe('paused');
  }, 'upgrade', 8 * 1024 ** 3);
});

it.each(['stop', 'reclaim'])('finishes %s when a discarded creation has already exited', async action => {
  const fatal = vi.spyOn(storeProcess, 'fatal').mockImplementation(() => {});
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const create = f.local.create.bind(f.local);
  vi.spyOn(f.local, 'create').mockImplementationOnce(async (...args) => {
    const handle = await create(...args);
    entered.resolve();
    await release.promise;
    await handle.reclaim();
    return handle;
  });
  const { conversationId: id } = await f.desk.client.call('tasks.create', { ...goalParams(f), goal: undefined });
  await entered.promise;
  const runId = f.service.activeRun(id)!.id;
  try {
    if (action === 'stop') await stopTask(id);
    else await revokeTask(id, 'reclaim');
  } finally { release.resolve(); }
  while (f.service['work'].size) await Promise.allSettled(f.service['work']);
  expect(fatal).not.toHaveBeenCalled();
  expect(f.service['attempts'].has(runId)).toBe(false);
  expect(f.service.run(runId)).toMatchObject({ state: 'stopped', env_state: 'none' });
  expect(f.store.db.prepare('SELECT state FROM task_environments WHERE conversation_id=?').get(id)).toBeUndefined();
});

it.each(['paused', 'reclaimed', 'missing', 'running', 'storage'])('finishes reclaim after a discarded handle fails to pause (%s)', async state => {
  const fatal = vi.spyOn(storeProcess, 'fatal').mockImplementation(() => {});
  const failure = state === 'storage' ? new StorageFailure('Pause failed', new Error('IO')) : new Error('Pause failed');
  const create = f.local.create.bind(f.local);
  const driver: EnvDriver = f.local;
  const status = vi.spyOn(driver, 'status');
  vi.spyOn(f.local, 'create').mockImplementationOnce(async (...args) => {
    const handle = await create(...args);
    const pause = handle.pause.bind(handle);
    vi.spyOn(handle, 'pause').mockImplementationOnce(async () => {
      if (state === 'paused' || state === 'storage') await pause();
      if (state === 'reclaimed') await handle.reclaim();
      if (state === 'missing') {
        await f.local.destroy(args[0]);
        status.mockResolvedValueOnce('missing');
      }
      throw failure;
    });
    await revokeTask(args[0], 'reclaim');
    return handle;
  });
  const { conversationId } = await f.desk.client.call('tasks.create', { ...goalParams(f), goal: undefined });
  while (f.service['work'].size) await Promise.allSettled(f.service['work']);
  if (state === 'running' || state === 'storage') expect(fatal).toHaveBeenCalledExactlyOnceWith(failure);
  else expect(fatal).not.toHaveBeenCalled();
  expect(f.service['attempts'].size).toBe(0);
  expect(runEvents(conversationId)).toEqual(['queued', 'running', 'stopped']);
  expect(f.store.db.prepare('SELECT state FROM task_environments WHERE conversation_id=?').get(conversationId)).toBeUndefined();
});

it('releases a revoked attempt even when its discarded resume cannot pause the running container', async () => {
  const { id, runId, answer } = await waitingTask('approval', false);
  const fatal = vi.spyOn(storeProcess, 'fatal').mockImplementation(() => {});
  const failure = new Error('Pause refused');
  const handle = f.service['handles'].get(id)!;
  const resume = handle.resume.bind(handle);
  vi.spyOn(handle, 'resume').mockImplementationOnce(async () => {
    await resume();
    await revokeTask(id, 'reclaim');
  });
  const pause = vi.spyOn(handle, 'pause').mockRejectedValue(failure);
  answer(f.service);
  while (f.service['work'].size) await Promise.allSettled(f.service['work']);
  expect(f.service['attempts'].has(runId)).toBe(false);
  expect(f.service.run(runId)).toMatchObject({ state: 'stopped', env_state: 'none' });
  expect(pause).toHaveBeenCalledOnce();
  expect(fatal).toHaveBeenCalledExactlyOnceWith(failure);
});

it('reports a failed pause when a stop overtakes environment creation', async () => {
  const failure = new Error('Pause refused');
  const fatal = vi.spyOn(storeProcess, 'fatal').mockImplementation(() => {});
  const create = LocalEnvDriver.prototype.create;
  vi.spyOn(LocalEnvDriver.prototype, 'create').mockImplementationOnce(async function (this: LocalEnvDriver, ...args) {
    const handle = await create.apply(this, args);
    vi.spyOn(handle, 'pause').mockRejectedValueOnce(failure);
    await stopTask(args[0]);
    return handle;
  });
  const { conversationId } = await createGoalTask(f);
  await Promise.allSettled(f.service['work']);
  expect(fatal).toHaveBeenCalledWith(failure);
  expect(runEvents(conversationId)).toEqual(['queued', 'running', 'stopped']);
});

it('releases the slot on stop while environment creation is pending', async () => {
  await f.close();
  f = await open({ blockStart: true });
  const first = await createGoalTask(f);
  const next = await createGoalTask(f);
  await stopTask(first.conversationId);
  expect(runEvents(first.conversationId)).toEqual(['queued', 'running', 'stopped']);
  expect(f.service.activeRun(next.conversationId)?.state).toBe('running');
  expect(f.service['attempts'].size).toBe(1);
});

it('serializes the next environment start after stopping an unfinished creation', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const create = LocalEnvDriver.prototype.create;
  vi.spyOn(LocalEnvDriver.prototype, 'create').mockImplementationOnce(async function (this: LocalEnvDriver, ...args) {
    const handle = await create.apply(this, args);
    entered.resolve();
    await release.promise;
    return handle;
  });
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await entered.promise;
  try {
    await stopTask(conversationId);
    await f.desk.client.call('tasks.send', { conversationId, message: 'New', clientRequestId: newRequestId() });
  } finally { release.resolve(); }
  await advance();
  expect(workers).toHaveLength(1);
  expect(f.service.activeRun(conversationId)).toMatchObject({ state: 'running', env_state: 'running' });
});

it('reports a timer observer failure without interrupting the next goal worker', async () => {
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance();
  const off = f.desk.events.listen(event => {
    if (event.type === 'run.state' && (event.payload as { state: string }).state === 'running') {
      off();
      throw new TypeError('timer observer');
    }
  });
  const report = vi.spyOn(console, 'error');
  await settle(workers[0], 'completed');
  await advance();
  await advance();
  expect(report).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message: 'timer observer' }));
  expect(workers).toHaveLength(2);
  expect(f.service.activeRun(conversationId)?.state).toBe('running');
});

it('schedules the next task before a waiting observer fails', async () => {
  const { workers, id } = await queuedGoal();
  const off = f.desk.events.listen(event => {
    if (event.type === 'run.state' && (event.payload as { state: string }).state === 'waiting') {
      off();
      throw new TypeError('waiting observer');
    }
  });
  await workers[0].handler.request('wait.enter', { kind: 'question', toolUseId: 'q1', detail: { questions: [] } });
  await settle(workers[0], 'suspended');
  await advance();
  expect(f.service.activeRun(id)?.state).toBe('running');
  expect(workers).toHaveLength(2);
});

it('returns stopped listener failures to the RPC and completes pending scheduling', async () => {
  const { id } = await queuedGoal();
  const off = f.desk.events.listen(event => {
    if (event.type !== 'run.state' || (event.payload as { state: string }).state !== 'stopped') return;
    off();
    throw new TypeError('stopped delivery');
  });
  await expect(stopTask(id)).rejects.toMatchObject({ code: RpcErrorCode.internalError });
  await advance();
  expect(runEvents(id)).toEqual(['queued', 'stopped']);
  expect(f.store.db.prepare("SELECT key FROM settings WHERE key LIKE 'run:%'").all()).toEqual([]);
  await expect(createGoalTask(f)).resolves.toHaveProperty('conversationId');
});

it('releases a slot before a pending worker.settings reply', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const workers = observeWorkers(async () => {
    entered.resolve();
    await release.promise;
  });
  const first = await createGoalTask(f);
  await entered.promise;
  const next = await createGoalTask(f);
  try {
    await stopTask(first.conversationId);
    expect(runEvents(first.conversationId)).toEqual(['queued', 'running', 'stopped']);
    expect(f.service.activeRun(next.conversationId)?.state).toBe('running');
  } finally { release.resolve(); }
  await advance();
  expect(workers).toHaveLength(1);
});

it('returns a second stopped listener failure only to the second request', async () => {
  const gate = delayCleanup();
  const first = stopTask(ID);
  await gate.entered;
  const next = f.service.enqueue({ conversationId: ID, source: 'user', message: 'Start over', hidden: false });
  const off = f.desk.events.listen(event => {
    if (event.type === 'run.state' && (event.payload as { runId?: string }).runId === next) {
      throw new TypeError('second delivery');
    }
  });
  const stops = Promise.allSettled([first, stopTask(ID)]);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.run(next).state).toBe('stopped');
  } finally { gate.release(); }
  expect(await stops).toMatchObject([
    { status: 'fulfilled' },
    { status: 'rejected', reason: { code: RpcErrorCode.internalError } },
  ]);
  off();
});

it('classifies a failed descriptor write at the start file operation', async () => {
  const path = join(f.store.dataDir, 'abu.db');
  const fd = fs.openSync(path, 'r');
  const write = fs.writeFileSync;
  const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
    if (String(file).includes('/runs/')) fs.writeSync(fd, 'invalid');
    else write(file, data, options);
  });
  syncBuiltinESMExports();
  try {
    const line = JSON.stringify({ jsonrpc: '2.0', id: 92, method: 'tasks.create', dataEpoch: f.desk.client.hello!.dataEpoch, params: goalParams(f) });
    await expect(f.dispatch(line)).rejects.toMatchObject({
      name: 'StorageFailure', cause: { code: 'EBADF', syscall: 'write' },
    });
  } finally {
    fs.closeSync(fd);
    spy.mockRestore();
    syncBuiltinESMExports();
  }
});

it('propagates an ordinary observer aggregate unchanged after a goal edit', async () => {
  observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance();
  const failure = new AggregateError([new Error('listener')], 'observer failed');
  const off = f.desk.events.listen(() => { throw failure; });
  const [result] = await Promise.allSettled([Promise.resolve().then(() =>
    f.service.editGoal(conversationId, getGoal(conversationId)!.id, 'Updated'))]);
  off();
  expect(result.status === 'rejected' && result.reason).toBe(failure);
});

it('keeps the session subscribed and usable when another observer fails', async () => {
  observeWorkers();
  const { conversationId, goal } = await createGoalTask(f);
  await advance();
  const { events, client } = f.desk;
  const base = events.currentSeq();
  const received: number[] = [];
  const off = events.listen(() => { throw new TypeError('observer failed'); });
  await client.subscribe(base, event => received.push(event.seq));
  await expect(f.call('goals.edit', { conversationId, goalId: goal!.state.id, objective: 'Updated' }))
    .rejects.toMatchObject({ code: RpcErrorCode.internalError });
  off();
  await f.call('goals.edit', { conversationId, goalId: goal!.state.id, objective: 'Final' });
  await client.call('handoff.pending', {});
  expect(received).toEqual(events.since(base).map(event => event.seq));
});

it.each(['complete', 'stop'])('publishes stopped just once for a held run (%s)', async action => {
  const { id, path } = await queuedGoal();
  await moveBack(id);
  await advance();
  const { items } = await f.desk.client.call('handoff.pending', {});
  expect(runEvents(id)).toEqual(['queued', 'stopped']);
  if (action === 'stop') await stopTask(id);
  else await f.desk.client.call('handoff.toDevice.complete', {
    conversationId: id, requestId: items[0].requestId, clientRequestId: newRequestId(),
  });
  await advance();
  expect(runEvents(id)).toEqual(['queued', 'stopped']);
  expect(existsSync(path)).toBe(false);
});

it('reports a failed start even when a held run already published stopped', async () => {
  const { id, path, workers } = await queuedGoal();
  const cancel = await moveBack(id);
  await advance();
  writeFileSync(path, '{');
  await cancel();
  await settle(workers[0], 'error');
  await advance();
  expect(runEvents(id)).toEqual(['queued', 'stopped', 'queued', 'failed']);
});

it('finishes an end once when another drain visits the same conversation', async () => {
  const workers = observeWorkers();
  const { conversationId: id } = await createGoalTask(f);
  await advance();
  const gate = delayCleanup();
  await settle(workers[0], 'completed');
  await gate.entered;
  try { await f.service['finishPendingEnds'](); } finally { gate.release(); }
  await advance();
  await advance();
  expect(runEvents(id)).toEqual(['queued', 'running', 'finished', 'queued', 'running']);
  expect(f.store.db.prepare('SELECT kind FROM notifications').all()).toEqual([{ kind: 'done' }]);
});

it.each(['completed', 'error'])('rolls back the entire automatic enqueue after %s', async reason => {
  const workers = observeWorkers();
  const { conversationId: id } = await createGoalTask(f);
  await advance();
  if (reason === 'error') await saveRetryableError(workers[0].handler);
  f.store.db.exec("CREATE TEMP TRIGGER broken BEFORE INSERT ON run_queue BEGIN SELECT RAISE(ABORT,'failed to queue'); END");
  await settle(workers[0], reason);
  while (f.service['work'].size) await Promise.all(f.service['work']);
  await expect(advance(reason === 'error' ? 60_000 : 0)).rejects.toThrow('failed to queue');
  expect(f.service.activeRun(id)).toBeUndefined();
  expect(getGoal(id)?.roundsStarted).toBe(0);
  expect(activation(id)).toEqual({ armed: 1, next_retry_at: reason === 'error' ? NOW + 60_000 : null });
  expect(f.store.db.prepare('SELECT * FROM run_queue').all()).toEqual([]);
  f.store.db.exec('DROP TRIGGER broken');
  await restart(async service => {
    await advance(0, service);
    expect(workers).toHaveLength(2);
    expect(service.activeRun(id)).toMatchObject({ state: 'running', source: 'goal' });
    expect(getGoal(id)?.roundsStarted).toBe(1);
  });
});

it.each(['goal.changed', 'goal.json'])('replays a committed stop exactly once after failure of %s', async fault => {
  const { id, path, dir } = await queuedGoal();
  const params = { conversationId: id, clientRequestId: newRequestId() };
  const tmp = join(dir, 'goal.json.tmp');
  if (fault === 'goal.json') mkdirSync(tmp);
  else f.store.db.exec(`CREATE TEMP TRIGGER fail_event BEFORE INSERT ON events WHEN NEW.type='goal.changed'
    BEGIN SELECT RAISE(ABORT,'event insert failed'); END`);
  const line = JSON.stringify({ jsonrpc: '2.0', id: 53, method: 'tasks.stop', dataEpoch: f.desk.client.hello!.dataEpoch, params });
  await expect(f.dispatch(line)).rejects.toBeInstanceOf(StorageFailure);
  if (fault === 'goal.json') rmSync(tmp, { recursive: true });
  else f.store.db.exec('DROP TRIGGER fail_event');
  expect(activation(id)).toEqual({ armed: 0, next_retry_at: null });
  await restart(async service => {
    await advance(0, service);
    expect(existsSync(path)).toBe(false);
    expect(runEvents(id)).toEqual(['queued', 'stopped']);
    expect(f.goalEvents(id).at(-1)).toMatchObject({ goal: { state: { phase: 'paused' } } });
    expect(JSON.parse(readFileSync(join(dir, 'goal.json'), 'utf8')).phase).toBe('paused');
  });
  await restart(async service => {
    await advance(0, service);
    expect(runEvents(id)).toEqual(['queued', 'stopped']);
  });
});

it('keeps the original retry when recovery publication fails after settlement', async () => {
  const workers = observeWorkers();
  const { conversationId: id } = await createGoalTask(f);
  await advance();
  await saveRetryableError(workers[0].handler);
  f.store.db.exec(`CREATE TABLE review_trace(state TEXT);
    CREATE TRIGGER record_failure AFTER UPDATE OF state ON runs WHEN NEW.state='failed'
    BEGIN INSERT INTO review_trace VALUES(NEW.state); END;
    CREATE TRIGGER fail_publication BEFORE INSERT ON events WHEN NEW.type='goal.changed'
      AND (SELECT count(*) FROM review_trace)=1 BEGIN SELECT RAISE(ABORT,'publication failed'); END`);
  await expect(restart(async () => {})).rejects.toBeInstanceOf(StorageFailure);
  f.store.db.exec('DROP TRIGGER fail_publication');
  await restart(async service => {
    expect(f.store.db.prepare('SELECT * FROM review_trace').all()).toEqual([{ state: 'failed' }]);
    expect(f.store.db.prepare('SELECT error FROM runs WHERE conversation_id=?').get(id)).toEqual({ error: null });
    expect(activation(id)).toEqual({ armed: 1, next_retry_at: NOW + 60_000 });
    expect(runEvents(id)).toEqual(['queued', 'running', 'failed']);
    await advance(60_000, service);
    expect(workers).toHaveLength(2);
  });
});

it.each(['completed', 'error'])('preserves the saved %s outcome when end registration fails', async reason => {
  const workers = observeWorkers();
  const { conversationId: id } = await createGoalTask(f);
  await advance();
  const runId = f.service.activeRun(id)!.id;
  await workers[0].handler.request('state.save', { expectedRevision: 0, state: {
    status: 'terminal', result: { reason, retryableLLMError: reason === 'error' },
  } });
  f.store.db.exec(`CREATE TRIGGER fail_registration BEFORE INSERT ON settings
    WHEN NEW.key LIKE 'run:end:%' AND (EXISTS(SELECT 1 FROM runs WHERE state='finished')
      OR EXISTS(SELECT 1 FROM goal_state WHERE next_retry_at IS NOT NULL))
    BEGIN SELECT RAISE(ABORT,'end registration failed'); END`);
  await expect(restart(async () => {})).rejects.toMatchObject({
    name: 'StorageFailure', cause: { message: 'end registration failed' },
  });
  expect(f.service.run(runId)).toMatchObject({ state: 'running', state_revision: 1, error: null });
  expect(runEvents(id)).toEqual(['queued', 'running']);
  f.store.db.exec('DROP TRIGGER fail_registration');
  await restart(async service => {
    expect(service.run(runId)).toMatchObject({ state: reason === 'error' ? 'failed' : 'finished', error: null });
    expect(activation(id)).toEqual({ armed: 1, next_retry_at: reason === 'error' ? NOW + 60_000 : null });
    await advance(reason === 'error' ? 60_000 : 0, service);
    expect(workers).toHaveLength(2);
    expect(service.activeRun(id)).toMatchObject({ source: 'goal', state: 'running' });
  });
});

const call = { id: 'tool', name: 'read_file', input: {} };
const turn = { calls: [call], records: {} };
it.each([
  ['json', {}],
  ['terminal', { status: 'terminal', result: { reason: 'unknown' } }],
  ['status', { status: 'unknown' }],
  ['calls', { status: 'running', loop: { turn: { ...turn, calls: {} } } }],
  ['dispatchCalls', { status: 'running', loop: { turn: { ...turn, dispatchCalls: [null] } } }],
  ['records', { status: 'running', loop: { turn: { ...turn, records: [] } } }],
  ['input', { status: 'running', loop: { turn: { ...turn, records: { tool: { input: true } } } } }],
  ['result', { status: 'running', loop: { turn: { ...turn, records: { tool: { result: {} } } } } }],
  ['tool', { status: 'running', loop: { turn: { ...turn, calls: [{ ...call, name: 7 }] } } }],
] as const)('settles corrupt %s state once and lets the queue run across restarts', async (kind, state) => {
  const workers = observeWorkers();
  const { conversationId: id } = await createGoalTask(f);
  await advance();
  const next = await createGoalTask(f);
  const runId = f.service.activeRun(id)!.id;
  await workers[0].handler.request('state.save', {
    expectedRevision: 0, state,
  });
  const path = join(f.store.dataDir, 'conversations', id, 'run-state.json');
  if (kind === 'json') writeFileSync(path, '{');
  for (let i = 0; i < 2; i++) {
    await restart(async service => {
      await advance(0, service);
      expect(service.run(runId)).toMatchObject({ state: 'failed', state_revision: null, error: expect.stringContaining('recover') });
      expect(existsSync(path)).toBe(false);
      expect(runEvents(id)).toEqual(['queued', 'running', 'failed']);
      expect(service.activeRun(next.conversationId)?.state).toBe('running');
    });
  }
});

it('keeps the saved revision when the state file cannot be read', async () => {
  const workers = observeWorkers();
  const { conversationId: id } = await createGoalTask(f);
  await advance();
  const runId = f.service.activeRun(id)!.id;
  await saveRetryableError(workers[0].handler);
  const path = join(f.store.dataDir, 'conversations', id, 'run-state.json');
  rmSync(path);
  symlinkSync(path, path);
  await expect(restart(async () => {})).rejects.toMatchObject({ name: 'StorageFailure', cause: { code: 'ELOOP' } });
  expect(f.service.run(runId)).toMatchObject({ state: 'running', state_revision: 1 });
});

it('propagates worker RPC storage failure with the completed goal already disarmed', async () => {
  const workers = observeWorkers();
  const { conversationId: id } = await createGoalTask(f);
  await advance();
  const tmp = join(f.store.dataDir, 'conversations', id, 'goal.json.tmp');
  mkdirSync(tmp);
  const rpc = launchWorker({ workerPath: join(import.meta.dirname, 'testing', 'goalRequest.mjs'),
    dataDir: f.store.dataDir, resourceDir: f.store.dataDir, handler: workers[0].handler });
  await expect(rpc.exited).rejects.toBeInstanceOf(StorageFailure);
  expect(rpc.stderr()).toBe('');
  expect(activation(id)).toEqual({ armed: 0, next_retry_at: null });
  rmSync(tmp, { recursive: true });
  await restart(async service => {
    await advance(0, service);
    expect(getGoal(id)?.phase).toBe('complete');
    expect(activation(id)?.armed).toBe(0);
  });
});

it('rolls back a model goal when the run cannot record its identity', async () => {
  const workers = observeWorkers();
  const { conversationId: id } = await f.desk.client.call('tasks.create', { ...goalParams(f), goal: undefined });
  await advance();
  const loopId = f.service.activeRun(id)!.id;
  writeFileSync(join(f.store.dataDir, 'conversations', id, 'messages.jsonl'),
    JSON.stringify({ id: 'm', role: 'user', content: 'Audit reports', timestamp: NOW, loopId }) + '\n');
  f.store.db.exec(`CREATE TEMP TRIGGER fail_binding BEFORE UPDATE OF goal_id ON runs
    BEGIN SELECT RAISE(ABORT,'binding failed'); END`);
  await expect(workers[0].handler.request('goal.manage', { input: { action: 'create', objective: 'Reports' } }))
    .rejects.toMatchObject({ name: 'StorageFailure', cause: { message: 'binding failed' } });
  expect(getGoal(id)).toBeUndefined();
  expect(activation(id)).toBeUndefined();
  expect(f.goalEvents(id)).toEqual([]);
});

it('keeps an already queued retry through a restart without settings', async () => {
  const workers = observeWorkers();
  const { conversationId: id } = await createGoalTask(f);
  await advance();
  await saveRetryableError(workers[0].handler);
  await settle(workers[0], 'error');
  await advance();
  await createGoalTask(f);
  await advance();
  await advance(60_000);
  const retry = f.service.activeRun(id)!;
  expect(retry).toMatchObject({ source: 'goal', state: 'queued' });
  f.sync.ready = false;
  await restart(async service => {
    await advance(0, service);
    expect(service.run(retry.id)).toMatchObject({ state: 'queued', error: null });
    expect(activation(id)).toEqual({ armed: 1, next_retry_at: null });
    f.sync.ready = true;
    service.settingsSynced();
    await advance(0, service);
    expect(service.run(retry.id).state).toBe('running');
    expect(workers).toHaveLength(3);
    expect(getGoal(id)?.roundsStarted).toBe(1);
  });
});

it.each(['pump', 'stop'])('disarms a vanished conversation during %s', async action => {
  const { id, dir, workers } = await queuedGoal();
  rmSync(dir, { recursive: true });
  if (action === 'pump') await settle(workers[0], 'error');
  if (action === 'stop') await stopTask(id);
  await advance();
  expect(runEvents(id)).toEqual(['queued', action === 'pump' ? 'failed' : 'stopped']);
  expect(activation(id)).toEqual({ armed: 0, next_retry_at: null });
});

it('retains terminal cleanup through repeated publication failures on restart', async () => {
  const { id, dir, path } = await queuedGoal();
  const tmp = join(dir, 'goal.json.tmp');
  mkdirSync(tmp);
  expect(() => f.service.stopConversation(id)).toThrow(StorageFailure);
  rmSync(tmp, { recursive: true });
  f.store.db.exec(`CREATE TRIGGER fail_terminal BEFORE INSERT ON events WHEN NEW.type='run.state'
    AND json_extract(NEW.payload,'$.state')='stopped' BEGIN SELECT RAISE(ABORT,'event failed'); END`);
  await expect(restart(async () => {})).rejects.toBeInstanceOf(StorageFailure);
  f.store.db.exec('DROP TRIGGER fail_terminal');
  await restart(async service => {
    await advance(0, service);
    expect(runEvents(id)).toEqual(['queued', 'stopped']);
    expect(existsSync(path)).toBe(false);
  });
});

it.each(['edit', 'pause'] as const)('bounds a goal %s during environment pause at worker exit', async action => {
  const workers = observeWorkers();
  const { conversationId: id, goal } = await createGoalTask(f);
  await advance();
  await advance(2500);
  const handle = f.service['handles'].get(id)!;
  const pause = handle.pause.bind(handle);
  vi.spyOn(handle, 'pause').mockImplementationOnce(async () => {
    f.clock.advance(8000);
    vi.advanceTimersByTime(8000);
    const params = { conversationId: id, goalId: goal!.state.id };
    const reply = action === 'edit' ? await f.call('goals.edit', { ...params, objective: 'Updated' }) : await f.call('goals.pause', params);
    expect.soft(reply).toMatchObject({ ok: true, goal: { state: { elapsedMs: 2500 } } });
    await pause();
  });
  await settle(workers[0], 'error');
  await advance();
  expect(getGoal(id)?.elapsedMs).toBe(2500);
  expect(f.store.db.prepare('SELECT elapsed_ms FROM goal_state WHERE conversation_id=?').get(id)).toEqual({ elapsed_ms: 2500 });
});

it('publishes the settled goal clock in the ready handoff package', async () => {
  const workers = observeWorkers();
  const { conversationId: id } = await createGoalTask(f);
  await advance();
  await advance(2500);
  await moveBack(id);
  await workers[0].handler.request('state.save', { expectedRevision: 0, state: { status: 'running', loop: { execution: { plannedSteps: [] } } } });
  await settle(workers[0], 'stoppedForHandoff');
  await advance();
  expect(f.store.db.prepare('SELECT value FROM settings WHERE key=?').get('handoff:ready:' + id)?.value).toBe('ready');
  const chunks = f.store.db.prepare('SELECT data FROM handoff_packages WHERE conversation_id=? ORDER BY offset').all(id);
  const packet = JSON.parse(Buffer.concat(chunks.map(row => row.data as Uint8Array)).toString('utf8')).package;
  expect(getGoal(id)?.elapsedMs).toBe(2500);
  expect(packet.goal).toEqual({ state: getGoal(id), armed: true });
  expect(packet.files['index.json'].entries[id].goal).toEqual(getGoal(id));
});

it('propagates a committed webhook start file failure to the daemon', async () => {
  const automation = new AutomationService(f.store, f.service, () => createEventLog(f.store));
  automation.triggers.upsert({
    id: 'web', name: 'Alert', status: 'active', location: 'cloud', timezone: 'UTC', source: { type: 'http' },
    action: { prompt: 'Read $EVENT_DATA', capability: 'read_tools' }, filter: { type: 'always' },
    debounce: { enabled: false, windowSeconds: 0 }, createdAt: 1, updatedAt: 1, runs: [], totalRuns: 0,
  });
  const url = new URL(automation.triggers.webhookUrl('web', 'https://example.invalid')).pathname;
  const server = createWebhookServer({
    tokenHash: id => automation.triggers.tokenHash(id), dispatch: async (id, data) => automation.dispatch(id, data), now: f.clock,
  });
  f.store.db.function('obstruct', (cid, rid) => {
    mkdirSync(join(f.store.dataDir, 'conversations', String(cid), 'runs', rid + '.json.tmp'), { recursive: true });
    return 1;
  });
  f.store.db.exec('CREATE TEMP TRIGGER obstruct_run AFTER INSERT ON runs BEGIN SELECT obstruct(NEW.conversation_id,NEW.id); END');
  const request = Object.assign(Readable.from([Buffer.from('{}')]), { method: 'POST', url, headers: {}, socket: {} });
  const response = { writeHead: vi.fn(), end: vi.fn() };
  try {
    const handling = Reflect.apply(server.listeners('request')[0], server, [request, response]);
    await expect(handling).rejects.toMatchObject({ name: 'StorageFailure', cause: { code: 'EISDIR' } });
    expect(response.writeHead).not.toHaveBeenCalled();
    expect(f.store.db.prepare("SELECT state FROM runs WHERE source='trigger'").all()).toEqual([{ state: 'queued' }]);
  } finally { automation.stop(); }
});

it.each(['stop', 'restart'])('commits the error and retry decision together before cleanup (%s)', async action => {
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance();
  const signal = Promise.withResolvers<void>();
  f.store.db.function('signal', () => { signal.resolve(); return 1; });
  f.store.db.exec("CREATE TEMP TRIGGER failed AFTER UPDATE OF state ON runs WHEN NEW.state='failed' BEGIN SELECT signal(); END");
  if (action === 'stop') await saveRetryableError(workers[0].handler);
  await settle(workers[0], 'error');
  await signal.promise;
  if (action === 'stop') {
    expect.soft(activation(conversationId)).toEqual({ armed: 1, next_retry_at: NOW + 60_000 });
    expect(await stopTask(conversationId)).toMatchObject({ ok: true });
    await advance();
    await advance(60_000);
    expect.soft(getGoal(conversationId)?.phase).toBe('paused');
  } else {
    expect.soft(activation(conversationId)).toEqual({ armed: 0, next_retry_at: null });
    await restart(service => advance(0, service));
  }
  expect(activation(conversationId)).toEqual({ armed: 0, next_retry_at: null });
  expect(workers).toHaveLength(1);
});

it('settles a failed run during handoff and stays idle on cancellation', async () => {
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance();
  const cancel = await moveBack(conversationId);
  await settle(workers[0], 'error');
  await advance();
  expect.soft(activation(conversationId)).toEqual({ armed: 0, next_retry_at: null });
  await cancel();
  await advance();
  expect(workers).toHaveLength(1);
});

it('moves a stopped conversation once its run has ended, and stays idle on cancellation', async () => {
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance();
  await stopTask(conversationId);
  await expect(moveBack(conversationId)).rejects.toMatchObject({ code: RpcErrorCode.conversationBusy });
  expect(pendingHandoff(f.store, conversationId)).toBeUndefined();
  await settle(workers[0], 'aborted');
  await advance();
  const cancel = await moveBack(conversationId);
  expect.soft(activation(conversationId)).toEqual({ armed: 0, next_retry_at: null });
  expect.soft(getGoal(conversationId)?.phase).toBe('paused');
  await cancel();
  await advance();
  expect(workers).toHaveLength(1);
});

it('honours a stop while restoring the handoff boundary', async () => {
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance();
  const cancel = await moveBack(conversationId);
  await workers[0].handler.request('state.save', { expectedRevision: 0, state: { status: 'running', loop: { execution: { plannedSteps: [] } } } });
  await cancel();
  const states = f.service['runStates'];
  const replace = states.replace.bind(states);
  const restoring = vi.spyOn(states, 'replace').mockImplementationOnce(async (...args) => {
    const pending = replace(...args);
    await stopTask(conversationId);
    return pending;
  });
  await settle(workers[0], 'stoppedForHandoff');
  await advance();
  expect(restoring).toHaveBeenCalledOnce();
  expect.soft(f.store.db.prepare('SELECT state FROM runs WHERE conversation_id=?').all(conversationId)).toEqual([{ state: 'stopped' }]);
  expect.soft(getGoal(conversationId)?.phase).toBe('paused');
  expect(workers).toHaveLength(1);
});

it('replays a committed replacement after goal.json could not be written', async () => {
  const workers = observeWorkers();
  const { conversationId, goal } = await createGoalTask(f);
  await advance();
  await stopTask(conversationId);
  await settle(workers[0], 'aborted');
  await advance();
  const path = join(f.store.dataDir, 'conversations', conversationId, 'goal.json.tmp');
  mkdirSync(path);
  const params = { conversationId, objective: 'Other', replacesGoalId: goal!.state.id, clientRequestId: newRequestId() };
  const line = JSON.stringify({ jsonrpc: '2.0', id: 43, method: 'goals.set', dataEpoch: f.desk.client.hello!.dataEpoch, params });
  await expect(f.dispatch(line)).rejects.toMatchObject({ name: 'StorageFailure' });
  rmSync(path, { recursive: true });
  const id = f.service.goals.activations.get(conversationId)!.goalId;
  expect(id).not.toBe(goal!.state.id);
  await restart(async service => {
    await advance(0, service);
    expect.soft(getGoal(conversationId)).toMatchObject({ id, objective: 'Other' });
    expect.soft(activation(conversationId)).toEqual({ armed: 1, next_retry_at: null });
    expect(service.store.db.prepare('SELECT goal_id,state FROM runs WHERE goal_id=?').all(id)).toEqual([{ goal_id: id, state: 'running' }]);
    expect(workers).toHaveLength(2);
  });
});

it('keeps a queued start file and publishes nothing when the stop reply rolls back', async () => {
  const workers = observeWorkers();
  await createGoalTask(f);
  await advance();
  const { conversationId } = await createGoalTask(f);
  const run = f.service.activeRun(conversationId)!;
  const path = join(f.store.dataDir, 'conversations', conversationId, 'runs', run.id + '.json');
  const start = readFileSync(path, 'utf8');
  f.published.length = 0;
  f.store.db.exec("CREATE TEMP TRIGGER interrupt_reply BEFORE INSERT ON commands WHEN NEW.request_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'stopped before commit'); END");
  await expect(stopTask(conversationId)).rejects.toMatchObject({ code: RpcErrorCode.internalError });
  f.store.db.exec('DROP TRIGGER interrupt_reply');
  await advance();
  expect.soft(f.published).toEqual([]);
  expect.soft(existsSync(path) && readFileSync(path, 'utf8')).toBe(start);
  expect(f.service.run(run.id).state).toBe('queued');
  expect(activation(conversationId)?.armed).toBe(1);
  await settle(workers[0], 'error');
  await advance();
  expect(f.service.run(run.id).state).toBe('running');
  expect(workers).toHaveLength(2);
});

it.each([true, false])('retains the retry deadline across unsynced recovery (stop=%s)', async stop => {
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance();
  await saveRetryableError(workers[0].handler);
  f.sync.ready = false;
  await restart(async service => {
    await advance(0, service);
    expect.soft(activation(conversationId)).toEqual({ armed: 1, next_retry_at: NOW + 60_000 });
    await advance(20_000, service);
    if (stop) service.stopConversation(conversationId);
    f.sync.ready = true;
    service.settingsSynced();
    await advance(39_999, service);
    expect.soft(workers).toHaveLength(1);
    await advance(1, service);
    expect(workers).toHaveLength(stop ? 1 : 2);
    expect(activation(conversationId)).toEqual({ armed: stop ? 0 : 1, next_retry_at: null });
  });
});

it.each(['missing', 'json', 'fields', 'ELOOP'])('gives a queued message back on tasks.stop whatever became of its start file (%s)', async kind => {
  const workers = observeWorkers();
  await createGoalTask(f);
  await advance();
  const { conversationId } = await createGoalTask(f);
  const run = f.service.activeRun(conversationId)!;
  const path = join(f.store.dataDir, 'conversations', conversationId, 'runs', run.id + '.json');
  if (kind === 'missing' || kind === 'ELOOP') rmSync(path);
  else writeFileSync(path, kind === 'json' ? '{' : '{}');
  if (kind === 'ELOOP') {
    symlinkSync(path, path);
    const params = { conversationId, clientRequestId: newRequestId() };
    const line = JSON.stringify({ jsonrpc: '2.0', id: 44, method: 'tasks.stop', dataEpoch: f.desk.client.hello!.dataEpoch, params });
    await expect(f.dispatch(line)).rejects.toMatchObject({ name: 'StorageFailure', cause: { code: kind } });
    expect(f.service.run(run.id).state).toBe('stopped');
    return;
  }
  expect(await stopTask(conversationId)).toMatchObject({ ok: true, queuedInputs: [{ id: run.id, text: 'Audit reports' }] });
  await advance();
  expect(f.service.run(run.id)).toMatchObject({ state: 'stopped', error: null });
  expect(activation(conversationId)).toEqual({ armed: 0, next_retry_at: null });
  await settle(workers[0], 'error');
  await advance();
  expect(workers).toHaveLength(1);
});

it('recomputes queue positions when a handoff holds and restores a queued run', async () => {
  observeWorkers();
  await createGoalTask(f);
  await advance();
  const ahead = await createGoalTask(f);
  const held = await createGoalTask(f);
  const behind = await createGoalTask(f);
  const states = (id: string) => f.published.filter(event => event.type === 'run.state' && event.conversationId === id)
    .map(event => event.payload);
  const cancel = await moveBack(held.conversationId);
  await advance();
  expect.soft(states(behind.conversationId).at(-1)).toMatchObject({ state: 'queued', queuePosition: 1 });
  expect.soft((await createGoalTask(f)).queuePosition).toBe(2);
  await stopTask(ahead.conversationId);
  await advance();
  expect.soft(states(held.conversationId).at(-1)).toMatchObject({ state: 'stopped' });
  expect.soft(states(behind.conversationId).at(-1)).toMatchObject({ state: 'queued', queuePosition: 0 });
  await cancel();
  await advance();
  expect(states(held.conversationId).at(-1)).toMatchObject({ state: 'queued', queuePosition: 0 });
  expect(states(behind.conversationId).at(-1)).toMatchObject({ state: 'queued', queuePosition: 1 });
});

it('counts only worker time after an armed handoff waits in the queue', async () => {
  const workers = observeWorkers();
  await createGoalTask(f);
  await advance();
  const { conversationId, package: packet } = handoffToCloudFixture.params;
  await f.desk.client.call('handoff.toCloud', {
    conversationId, locationRevision: 0, clientRequestId: newRequestId(),
    origin: { deviceId: f.desk.device.deviceId }, package: { ...packet, queuedInputs: [] },
  } as never);
  await advance(50_000);
  expect(workers).toHaveLength(1);
  await settle(workers[0], 'error');
  await advance();
  expect(workers).toHaveLength(2);
  await advance(2500);
  await f.call('goals.pause', { conversationId, goalId: packet.goal.state.id });
  expect(getGoal(conversationId)?.elapsedMs).toBe(7500);
});

it('recovers a committed start alongside interrupted and queued tasks, the interrupted one after those that waited', async () => {
  const workers = observeWorkers();
  await createGoalTask(f);
  await advance();
  const queued = await createGoalTask(f);
  const { reply } = await obstructCreate('start');
  expect(reply).toMatchObject({ status: 'rejected', reason: { name: 'StorageFailure' } });
  await restart(async service => {
    await advance(0, service);
    service.stopConversation(queued.conversationId);
    await settle(workers.at(-1)!, 'aborted');
    await advance(0, service);
    expect(service.store.db.prepare("SELECT state FROM runs WHERE id!='run' ORDER BY rowid").all())
      .toEqual([{ state: 'queued' }, { state: 'stopped' }, { state: 'running' }]);
  });
});

it('rejects an obsolete activation when the goal file belongs to another goal on restart', async () => {
  const workers = observeWorkers();
  const { conversationId, goal } = await createGoalTask(f);
  await advance();
  await saveRetryableError(workers[0].handler);
  await settle(workers[0], 'error');
  await advance();
  writeFileSync(join(f.store.dataDir, 'conversations', conversationId, 'goal.json'), JSON.stringify({ ...goal!.state, id: 'other' }));
  await restart(async service => {
    await advance(60_000, service);
    expect(activation(conversationId)).toEqual({ armed: 0, next_retry_at: null });
    expect(workers).toHaveLength(1);
  });
});

it('checks the persisted stop again when a retry becomes due', async () => {
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance();
  await saveRetryableError(workers[0].handler);
  await settle(workers[0], 'error');
  await advance();
  f.store.db.prepare('UPDATE runs SET stop_at_step_boundary=1 WHERE conversation_id=?').run(conversationId);
  await advance(60_000);
  expect(workers).toHaveLength(1);
  expect(getGoal(conversationId)?.phase).toBe('paused');
  expect(activation(conversationId)).toEqual({ armed: 0, next_retry_at: null });
});

it.each(['environment', 'settings'])('checks stop again after awaiting worker %s', async stage => {
  const stop = async () => {
    const row = f.store.db.prepare("SELECT conversation_id FROM runs WHERE state='running'").get()!;
    await stopTask(String(row.conversation_id));
  };
  const workers = observeWorkers(stage === 'settings' ? stop : undefined);
  if (stage === 'environment') {
    const create = LocalEnvDriver.prototype.create;
    vi.spyOn(LocalEnvDriver.prototype, 'create').mockImplementationOnce(async function (this: LocalEnvDriver, ...args) {
      const handle = await create.apply(this, args);
      await stop();
      return handle;
    });
  }
  const { conversationId } = await createGoalTask(f);
  await advance();
  expect(workers).toHaveLength(0);
  if (stage === 'environment') expect(workerProcess.spawnWorker).not.toHaveBeenCalled();
  expect(f.service.activeRun(conversationId)).toBeUndefined();
  expect(getGoal(conversationId)?.phase).toBe('paused');
});

it('fails a queued automatic round whose conversation directory disappeared before the slot opened', async () => {
  const workers = observeWorkers();
  const { conversationId: id } = await createGoalTask(f);
  await advance();
  await createGoalTask(f);
  await settle(workers[0], 'completed');
  await advance();
  await advance();
  const run = f.service.activeRun(id)!;
  expect(run).toMatchObject({ source: 'goal', state: 'queued' });
  rmSync(join(f.store.dataDir, 'conversations', id), { recursive: true });
  await settle(workers[1], 'error');
  await advance();
  expect(f.service.run(run.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('ENOENT') });
  expect(activation(id)).toEqual({ armed: 0, next_retry_at: null });
  expect(workers).toHaveLength(2);
});

it('stops a queued automatic round whose start file is missing', async () => {
  const conversationId = await settleInitialRun('completed');
  const run = f.service.activeRun(conversationId)!;
  expect(run).toMatchObject({ source: 'goal', state: 'queued' });
  rmSync(join(f.store.dataDir, 'conversations', conversationId, 'runs', run.id + '.json'));
  await stopTask(conversationId);
  expect(f.service.run(run.id).state).toBe('stopped');
  expect(activation(conversationId)).toEqual({ armed: 0, next_retry_at: null });
});

it('keeps the blocked objective for a notice delivered after sync and goal removal', async () => {
  const workers = observeWorkers();
  const { conversationId, goal } = await createGoalTask(f);
  await advance();
  await f.call('goals.edit', { conversationId, goalId: goal!.state.id, objective: 'Check the revised reports' });
  await settle(workers[0], 'completed');
  for (let round = 1; round <= GOAL_MAX_IDLE_ROUNDS; round++) {
    await advance();
    await advance();
    if (round === GOAL_MAX_IDLE_ROUNDS) f.sync.ready = false;
    await settle(workers[round], 'no_progress');
  }
  await advance();
  expect(getGoal(conversationId)?.phase).toBe('blocked');
  const notices = () => f.published.filter(event => event.type === 'notification'
    && event.conversationId === conversationId && (event.payload as { kind: string }).kind === 'goalStopped');
  expect(notices()).toHaveLength(0);
  await f.call('goals.clear', { conversationId, goalId: goal!.state.id });
  f.sync.ready = true;
  f.service.settingsSynced();
  f.service.settingsSynced();
  expect(notices()).toMatchObject([{ payload: { text: expect.stringContaining('Check the revised reports') } }]);
});

it.each(['automatic', 'cancel', 'settings'])('publishes the completed run before the next round during slow cleanup (%s)', async source => {
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance();
  const cancel = source === 'cancel' ? await moveBack(conversationId) : undefined;
  if (source === 'settings') f.sync.ready = false;
  const gate = delayCleanup();
  await settle(workers[0], 'completed');
  await gate.entered;
  try {
    await cancel?.();
    if (source === 'settings') {
      f.sync.ready = true;
      f.service.settingsSynced();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect.soft(f.service.activeRun(conversationId)).toBeUndefined();
  } finally { gate.release(); }
  await advance();
  await advance();
  const events = f.published.filter(e => e.type === 'run.state' && e.conversationId === conversationId);
  expect(events.map(event => event.payload)).toMatchObject([
    { state: 'queued' }, { state: 'running' }, { state: 'finished' }, { state: 'queued' }, { state: 'running' },
  ]);
});

it('preserves both terminal events when a new user run is queued and stopped during cleanup', async () => {
  const gate = delayCleanup();
  const first = stopTask(ID);
  await gate.entered;
  let next: string;
  let second: ReturnType<typeof stopTask>;
  try {
    next = f.service.enqueue({ conversationId: ID, source: 'user', message: 'Start over', hidden: false });
    second = stopTask(ID);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.run(next).state).toBe('stopped');
  } finally { gate.release(); }
  await Promise.all([first, second]);
  await advance();
  const events = f.published.filter(e => e.type === 'run.state' && e.conversationId === ID);
  expect(events.map(e => e.payload)).toMatchObject([{ state: 'stopped', runId: 'run' }, { state: 'stopped', runId: next }]);
});

it('excludes environment pause time from a stopped worker interval', async () => {
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance(0);
  await advance(2500);
  await stopTask(conversationId);
  const handle = f.service['handles'].get(conversationId)!;
  const pause = handle.pause.bind(handle);
  vi.spyOn(handle, 'pause').mockImplementationOnce(async () => {
    f.clock.advance(8000);
    vi.advanceTimersByTime(8000);
    await pause();
  });
  await settle(workers[0], 'aborted');
  await advance();
  expect(getGoal(conversationId)?.elapsedMs).toBe(2500);
});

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
  endInputs(f.store, conversationId);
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
  setSetting(f.store, 'dataEpoch', newRequestId());
  await f.desk.reconnect();
  await f.desk.client.call('handoff.reclaim', { conversationId, clientRequestId: newRequestId() });
  expect(f.store.db.prepare('SELECT location FROM conversations WHERE id=?').get(conversationId)).toEqual({ location: 'device' });
  expect(f.service.goals.activations.get(conversationId)).toBeUndefined();
  expect.soft(readFileSync(path, 'utf8')).toBe(before);
  expect(f.goalEvents(conversationId)).toEqual([]);
});

it.each(['terminal', 'stopping'])('excludes downtime when recovering a %s goal round', async (state) => {
  const workers = observeWorkers();
  const { conversationId, goal } = await createGoalTask(f);
  await advance();
  await settle(workers[0], 'completed');
  await advance();
  await advance();
  await advance(2500);
  await f.call('goals.edit', { conversationId, goalId: goal!.state.id, objective: 'Finish' });
  expect(getGoal(conversationId)?.elapsedMs).toBe(2500);
  if (state === 'stopping') await stopTask(conversationId);
  else await workers[1].handler.request('state.save', { expectedRevision: 0, state: { status: 'terminal', result: { reason: 'completed' } } });
  await f.service.halt();
  resetGoalDriverForTest();
  f.clock.advance(3_600_000);
  vi.advanceTimersByTime(3_600_000);
  const recovered = await f.start();
  try {
    expect(getGoal(conversationId)?.elapsedMs).toBe(2500);
    expect(getGoal(conversationId)?.consecutiveIdleRounds).toBe(1);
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
    endInputs(h.store, createdFast.conversationId);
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
  observeWorkers();
  const h = await open({ cpus: 1 });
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
    await advance(0, h.service);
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
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance();
  await settle(workers[0], 'completed');
  await advance();
  await advance();
  expect(getGoal(conversationId)?.roundsStarted).toBe(1);
  expect(f.service.activeRun(conversationId)).toMatchObject({ source: 'goal', goal_round_tool_calls: 0 });
  resetGoalDriverForTest();
  await advance(5000);
  await settle(workers[1], 'no_progress');
  await advance();
  expect(getGoal(conversationId)).toMatchObject({ consecutiveIdleRounds: 1, elapsedMs: 5000 });
  await advance();
  expect(f.service.activeRun(conversationId)).toMatchObject({ source: 'goal', goal_round_tool_calls: 0 });
  writeFileSync(join(f.store.dataDir, 'conversations', conversationId, 'messages.jsonl'), JSON.stringify({
    id: 'a1', role: 'assistant', content: 'Working', timestamp: NOW + 6_000,
    toolCalls: [{ id: 'tc1', name: 'read_file', input: { path: 'a.txt' }, result: 'ok' }],
  }) + '\n');
  await workers[2].handler.request('state.save', { expectedRevision: 0, state: { status: 'terminal', result: { reason: 'completed' } } });
  await restart(async () => {
    expect(getGoal(conversationId)?.consecutiveIdleRounds).toBe(0);
  });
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
