import { execFileSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
import { DockerDriver, dockerCreateArgs } from '../env/dockerDriver';
import type { EnvDriver } from '../env/driver';
import { createEventLog, type EventRecord } from '../link/events';
import { MethodRouter, SessionRegistry, type MethodContext } from '../link/session';
import { AutomationService } from '../scheduler/timer';
import { createWebhookServer } from '../scheduler/webhooks';
import { openStore, StorageFailure } from '../store/store';
import * as storeProcess from '../store/store';
import { registerDevice } from '../store/devices';
import { setSetting } from '../store/settings';
import { testStore } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { readConversationGoal } from './goals';
import { locationRevision, registerHandoffMethods } from './handoff';
import { PENDING_MIRROR_PREFIX } from './mirrors';
import { environmentCleanupPrefix, needsEnvironmentCleanup } from './queue';
import { commandOutputDirectory, commandOutputPath } from './recovery';
import { registerRunMethods, RunService } from './runs';
import { localSpaceMeter, registerStorageMethods } from './storage';
import * as workerProcess from './workerProcess';
import { openFileSession } from './testing/fileServer';
import { LocalConnectorDriver, LocalEnvDriver } from './testing/localEnvDriver';
import { waitForEnvironmentCleanup, waitForWorkerEnd } from './testing/runFixture';
import { createTasks, registerTaskMethods } from './workspaces';

// The five `/goal` methods of a cloud conversation against the shared fixtures. The
// conversation has a run waiting for an answer, so no request here starts a worker.

const NOW = 1_796_860_800_000;
const ID = setRequest.params.conversationId;
const launchWorker = workerProcess.spawnWorker;

async function open(opts: { cpus?: number; blockStart?: boolean } = {}) {
  const { store, dispose, clock } = testStore();
  const events = createEventLog(store);
  const published: EventRecord[] = [];
  const stopListening = events.listen((event) => { published.push(event); });
  const router = new MethodRouter();
  const dir = store.dataDir;
  const pendingEnvs: Array<(err: Error) => void> = [];
  const sync = { ready: true };
  const local = new LocalEnvDriver(dir);
  const envDriver = opts.blockStart
    ? {
        create: () => new Promise<never>((_resolve, reject) => { pendingEnvs.push(reject); }),
        open: () => new Promise<never>((_resolve, reject) => { pendingEnvs.push(reject); }),
        destroy: (id: string) => local.destroy(id),
      }
    : local;
  const start = (database = store, log = events, imageVersion = 'test') => RunService.start({ store: database, events: () => log, cpus: opts.cpus ?? 2, totalMemoryBytes: 4 * 1024 ** 3,
    settings: () => sync.ready ? { revision: 1, settings: { language: 'en-US', permissionMode: 'smart', activeModel: { providerId: 'p', modelId: 'm' } } } : undefined,
    deviceTools: () => [],
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(dir, 'connector-environments')),
    envDriver, imageVersion, resourceDir: dir, workerPath: join(dir, 'worker.mjs'),
    egress: () => { throw new Error('Unexpected worker request'); } });
  const service = await start();
  registerRunMethods(router, () => service);
  registerTaskMethods(router, createTasks(store, () => service));
  const changes = vi.fn(async (): Promise<[]> => []);
  registerHandoffMethods(router, store, () => service, events, changes);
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
    store, desk, router, service, published, goalEvents, clock, start, registry, sync, dispatch, local, changes, events,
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
  const line = JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tasks.create', params: goalParams(f) });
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

function observeWorkers(beforeStart?: () => Promise<void>) {
  const workers: Array<{ handler: workerProcess.WorkerHandler; exit: ReturnType<typeof Promise.withResolvers<number>> }> = [];
  vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(({ handler }) => {
    const exit = Promise.withResolvers<number>();
    return {
      exited: exit.promise, stderr: () => '', running: () => true,
      request: async method => {
        if (method === 'worker.settings') await beforeStart?.();
        if (method === 'worker.start') workers.push({ handler, exit });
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
  let cleaning: Promise<void>;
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

async function uploadedTask() {
  const id = handoffToCloudFixture.params.conversationId;
  f.store.db.prepare(`INSERT INTO conversations(id,title,location,workspace_kind,workspace_id,permission_mode,model,status,created_at,updated_at)
    VALUES(?, 'Notes', 'cloud', 'upload', 'upload-1', 'standard', ?, 'idle', 1, 1)`).run(id, JSON.stringify({ providerId: 'p', modelId: 'm' }));
  f.service.enqueue({ conversationId: id, source: 'user', message: 'Notes', hidden: false });
  await advance();
  return id;
}

async function returnWithEmptyWorkspace() {
  const { conversationId: id, package: packet } = methods['handoff.toCloud'].params.parse(handoffToCloudFixture.params);
  const deviceId = f.desk.device.deviceId;
  const requestId = newRequestId();
  const ready = Promise.withResolvers<void>();
  const off = f.events.listen(event => { if (event.type === 'handoff.pendingChanged') ready.resolve(); });
  try {
    await f.desk.client.call('handoff.toDevice.request', { conversationId: id, locationRevision: 0, deviceId, clientRequestId: requestId });
    await ready.promise;
  } finally { off(); }
  expect(await f.desk.client.call('handoff.toDevice.complete', { conversationId: id, requestId, clientRequestId: newRequestId() })).toEqual({ ok: true });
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
  expect(destroy.mock.calls).toEqual([[id, original]]);
  expect(create).toHaveBeenCalledWith(id, expect.objectContaining({ workspace: { kind: 'empty', id } }));
  expect(f.service.activeRun(id)?.state).toBe('running');
});

it.each(['retry', 'restart', 'conversation deletion'])('checks the original Docker mounts after a round trip through the desktop on %s', async mode => {
  const workers = observeWorkers();
  const id = await uploadedTask();
  const original = f.service.environmentOptions(id);
  const total = 4 * 1024 ** 3;
  const mount = { volume: 'data' };
  const docker = new DockerDriver('runsc', total, true, mount, 'unused', f.store.dataDir);
  const args = dockerCreateArgs(id, 'runsc', original.imageVersion, 'task', original.workspace, total, true, mount);
  const mounts = [
    { Type: 'volume' as const, Source: 'data', Target: '/workspace', VolumeOptions: { Subpath: 'workspaces/upload-1' } },
    { Type: 'volume' as const, Source: 'data', Target: '/opt/abu-skills', ReadOnly: true, VolumeOptions: { Subpath: `envs/${id}/skills` } },
    { Type: 'volume' as const, Source: 'data', Target: '/usr/local/bin/envd', ReadOnly: true, VolumeOptions: { Subpath: 'images/test/envd' } },
  ];
  const engine = docker as unknown as { readContainer: DockerDriver['readContainer']; command: DockerDriver['command'] };
  vi.spyOn(engine, 'readContainer').mockResolvedValue({
    Id: 'a'.repeat(64), State: { Status: 'paused' },
    Config: { Image: 'abu-task:test', Labels: { 'org.abu.environment': id, 'org.abu.binding': JSON.stringify(args) } },
    HostConfig: {
      Runtime: 'runsc', Privileged: false, CapDrop: ['CAP_ALL'], CapAdd: null, SecurityOpt: ['no-new-privileges'],
      NetworkMode: 'none', NanoCpus: 2e9, Memory: original.limits.memoryBytes, MemorySwap: original.limits.memoryBytes,
      PidsLimit: 1024, StorageOpt: { size: '20g' }, Mounts: mounts,
    },
    NetworkSettings: { Networks: { none: {} } },
    Mounts: mounts.map(m => ({ Type: 'volume', Name: 'data', Source: 'data', Destination: m.Target, RW: !m.ReadOnly })),
  });
  const command = vi.spyOn(engine, 'command').mockRejectedValue(new Error('Busy'));
  expect(await docker.status(id, original)).toBe('paused');
  const local: EnvDriver = f.local;
  const remove = local.destroy.bind(local);
  const destroy = vi.spyOn(local, 'destroy').mockImplementation(async (target, options) => {
    await docker.destroy(target, options);
    await remove(target);
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await settle(workers[0], 'completed');
  await advance();
  expect(needsEnvironmentCleanup(f.store, id)).toBe(true);
  expect(command).toHaveBeenCalledOnce();

  await returnWithEmptyWorkspace();
  await advance();
  const current = f.service.environmentOptions(id);
  expect(current.workspace).toEqual({ kind: 'empty', id });
  expect(await docker.status(id, current)).toBe('foreign');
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
  for (const call of destroy.mock.calls) expect(call).toEqual([id, original]);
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
  vi.spyOn(console, 'error').mockImplementation(() => {});
  f.store.db.exec(`CREATE TEMP TRIGGER hold_cleanup BEFORE DELETE ON settings
    WHEN OLD.key LIKE '${environmentCleanupPrefix}%' BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  await settle(workers[0], 'completed');
  await advance();
  expect(pending).toEqual([true]);
  expect(needsEnvironmentCleanup(f.store, id)).toBe(true);
  expect(f.service.run(runId).env_state).toBe('paused');
  f.store.db.exec('DROP TRIGGER hold_cleanup');
  await advance(30_000);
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
    registered = JSON.parse(String(f.store.db.prepare('SELECT value FROM settings WHERE key=?').get(environmentCleanupPrefix + args[0])!.value));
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
    const line = JSON.stringify({ jsonrpc: '2.0', id: 93, method: 'handoff.toCloud', params });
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

it('starts a recovered attempt when running delivery fails during settings sync', async () => {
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
    expect(() => service.settingsSynced()).toThrow(AggregateError);
    await advance(0, service);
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

it('propagates an environment service outage during restart', async () => {
  observeWorkers();
  await createGoalTask(f);
  await advance();
  const failure = new Error('Environment service unavailable');
  vi.spyOn(LocalEnvDriver.prototype, 'status').mockRejectedValueOnce(failure);
  await expect(restart(async () => {})).rejects.toBe(failure);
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
    const line = JSON.stringify({ jsonrpc: '2.0', id: 92, method: 'tasks.create', params: goalParams(f) });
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
  const { id, path } = await queuedGoal();
  await moveBack(id);
  await advance();
  rmSync(path);
  await stopTask(id);
  await advance();
  expect(runEvents(id)).toEqual(['queued', 'stopped', 'failed']);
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
  const line = JSON.stringify({ jsonrpc: '2.0', id: 53, method: 'tasks.stop', params });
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

it.each(['pump', 'stop', 'move'])('disarms a vanished conversation during %s', async action => {
  const { id, dir, workers } = await queuedGoal();
  rmSync(dir, { recursive: true });
  if (action === 'pump') await settle(workers[0], 'error');
  if (action === 'stop') await stopTask(id);
  if (action === 'move') await moveBack(id);
  await advance();
  expect(runEvents(id)).toEqual(['queued', 'failed']);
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

it.each(['aborted', 'error'])('settles %s during handoff and stays idle on cancellation', async reason => {
  const workers = observeWorkers();
  const { conversationId } = await createGoalTask(f);
  await advance();
  if (reason === 'aborted') await stopTask(conversationId);
  const cancel = await moveBack(conversationId);
  await settle(workers[0], reason);
  await advance();
  expect.soft(activation(conversationId)).toEqual({ armed: 0, next_retry_at: null });
  if (reason === 'aborted') expect.soft(getGoal(conversationId)?.phase).toBe('paused');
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
  const line = JSON.stringify({ jsonrpc: '2.0', id: 43, method: 'goals.set', params });
  await expect(f.dispatch(line)).rejects.toMatchObject({ name: 'StorageFailure' });
  rmSync(path, { recursive: true });
  const id = f.service.goals.activations.get(conversationId)!.goalId;
  expect(id).not.toBe(goal!.state.id);
  await restart(async service => {
    await advance(0, service);
    expect.soft(getGoal(conversationId)).toMatchObject({ id, objective: 'Other' });
    expect.soft(activation(conversationId)).toEqual({ armed: 0, next_retry_at: null });
    expect(service.store.db.prepare('SELECT goal_id,state FROM runs WHERE goal_id=?').all(id)).toEqual([{ goal_id: id, state: 'failed' }]);
    expect(workers).toHaveLength(1);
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
  f.store.db.exec("CREATE TEMP TRIGGER interrupt_reply BEFORE INSERT ON request_results BEGIN SELECT RAISE(ABORT,'stopped before commit'); END");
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

it.each(['missing', 'json', 'fields', 'ELOOP'])('classifies a queued start file on tasks.stop (%s)', async kind => {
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
    const line = JSON.stringify({ jsonrpc: '2.0', id: 44, method: 'tasks.stop', params });
    await expect(f.dispatch(line)).rejects.toMatchObject({ name: 'StorageFailure', cause: { code: kind } });
    expect(f.service.run(run.id).state).toBe('queued');
    return;
  }
  expect(await stopTask(conversationId)).toEqual({ ok: true });
  await advance();
  expect(f.service.run(run.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('could not start') });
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

it('recovers a committed start failure alongside interrupted and queued tasks', async () => {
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
      .toEqual([{ state: 'running' }, { state: 'stopped' }, { state: 'failed' }]);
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

it('fails a queued automatic round with a missing start file on tasks.stop', async () => {
  const conversationId = await settleInitialRun('completed');
  const run = f.service.activeRun(conversationId)!;
  expect(run).toMatchObject({ source: 'goal', state: 'queued' });
  rmSync(join(f.store.dataDir, 'conversations', conversationId, 'runs', run.id + '.json'));
  await stopTask(conversationId);
  expect(f.service.run(run.id).state).toBe('failed');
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
