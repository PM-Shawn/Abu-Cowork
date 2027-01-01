import { expect, it, vi } from 'vitest';
import type { LinkStream } from '@abu/link-native';
import { TransferRegistry } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import { BrowserLogins } from './browserLogins';
import { BrowserTakeover, registerBrowserTakeoverMethods, TaskBrowserLogins } from './browserTakeover';
import type { WorkerProcess } from './workerProcess';
import * as workerProcess from './workerProcess';
import { join } from 'node:path';
import { createEventLog } from '../link/events';
import { MethodRouter, type MethodContext } from '../link/session';
import { setSetting } from '../store/settings';
import type { Store } from '../store/store';
import * as storeModule from '../store/store';
import { BrowserRelogin, registerBrowserReloginMethods, SIGN_IN_SESSION_MS } from './browserRelogin';
import { newRequestId } from '../testing/linkFixture';
import { removeAfterCommit } from './fileOps';
import { registerHandoffMethods } from './handoff';
import { inputText, openInputs } from './inputs';
import { pendingHandoff } from './moves';
import { PENDING_MIRROR_PREFIX } from './mirrors';
import { ending, queueHead, queuePositions } from './queue';
import { registerRunMethods, RunService } from './runs';
import { RunStateStore } from './runState';
import { openFileSession } from './testing/fileServer';
import { stopParams } from './testing/requests';
import { endedRun, waitForEnvironmentCleanup } from './testing/runFixture';
import { pendingItems } from './waits';
import { createTasks, registerTaskMethods } from './workspaces';
import { LocalConnectorDriver, LocalEnvDriver } from './testing/localEnvDriver';
import { createBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import { RpcErrorCode } from '@abu/protocol';
import { RpcFailure } from '../link/rpcFailure';

interface BrowserFixture {
  service: RunService;
  driver: LocalEnvDriver;
  events: ReturnType<typeof createEventLog>;
  starts: unknown[];
  onSettings?: () => Promise<void>;
  restart(): Promise<void>;
  config: ReturnType<typeof createBrowserPermissionConfig>;
  workers: { handler: workerProcess.WorkerHandler; settings: ReturnType<typeof vi.fn>; started: Promise<void>; exit(): void;
    refuseSettings: boolean; alive: boolean; conversationId?: string }[];
  enqueue(conversationId: string): string;
  enterLogin(worker: workerProcess.WorkerHandler): Promise<unknown>;
  declineLogin(): void;
  store: ReturnType<typeof testStore>['store'];
  /** The folder the fixture keeps its files in. */
  root: string;
  totalMemoryBytes: number;
}

/** A run service on a 4 GiB server whose workers start and wait until the test settles them. */
async function waitingBrowserService(test: (fixture: BrowserFixture) => Promise<void>, totalMemoryBytes = 4 * 2 ** 30) {
  vi.useFakeTimers();
  const fixture = testStore();
  vi.setSystemTime(fixture.clock());
  const { store } = fixture;
  // Each environment, the one holding a waiting page included, reports 1 GiB in use.
  const driver = new LocalEnvDriver(join(fixture.dir.path, 'env'), { memoryBytes: 2 ** 30 });
  const events = createEventLog(store);
  const config = createBrowserPermissionConfig();
  config.defaults.browse = 'ask';
  const workers: BrowserFixture['workers'] = [];
  const starts: unknown[] = [];
  const spawn = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(({ handler }) => {
    const done = Promise.withResolvers<number>();
    const started = Promise.withResolvers<void>();
    const settings = vi.fn();
    const worker: BrowserFixture['workers'][number] = { handler, settings, started: started.promise,
      exit: () => { worker.alive = false; done.resolve(0); }, refuseSettings: false, alive: true };
    workers.push(worker);
    return { exited: done.promise, kill: async () => { worker.alive = false; done.resolve(137); return 137; },
      running: () => worker.alive, stderr: () => '', notify: () => {},
      request: async (method, params) => {
        if (method === 'worker.start') {
          starts.push(params.mode);
          worker.conversationId = params.conversationId as string;
          started.resolve();
        }
        if (method === 'worker.settings') {
          if (worker.refuseSettings) throw new Error('worker.settings was refused: the worker stopped answering');
          settings(structuredClone(params));
          if (browser.onSettings) await browser.onSettings();
        }
        // A sign-in stays open until its worker is stopped.
        if (method === 'worker.browser.signIn') {
          await done.promise;
          throw new Error('The worker exited before answering worker.browser.signIn');
        }
        return { ok: true };
      } };
  });
  const start = () => RunService.start({ store, events: () => events, envDriver: driver, imageVersion: 'fixture',
    cpus: 2, totalMemoryBytes, workerPath: '', resourceDir: fixture.dir.path,
    settings: () => ({ revision: 1, settings: { language: 'en-US', browserPermissionConfigV2: structuredClone(config) } }),
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(fixture.dir.path, 'connector-env')),
    deviceTools: () => [], egress: () => { throw new Error('Unexpected network request'); } });
  let service = await start();
  const browser: BrowserFixture = {
    get service() { return service; }, config, workers, store, driver, events, starts, root: fixture.dir.path, totalMemoryBytes,
    async restart() { await service.halt(); service = await start(); },
    enqueue(conversationId) {
      store.db.prepare(`INSERT INTO conversations (id,title,location,status,permission_mode,model,created_at,updated_at)
        VALUES (?,?,'cloud','idle','standard',?,0,0)`).run(conversationId, conversationId, JSON.stringify({ providerId: 'service', modelId: 'model' }));
      return service.enqueue({ conversationId, source: 'user', message: conversationId, hidden: false });
    },
    enterLogin: worker => worker.request('wait.enter', { kind: 'login', toolUseId: 'signin',
      detail: { site: 'shop.example', origin: 'https://shop.example', targetId: 'page' } }),
    declineLogin() {
      const approval = store.db.prepare("SELECT id,revision FROM approvals WHERE state='pending'").get()!;
      service.decideApproval({ approvalId: String(approval.id), revision: Number(approval.revision), allow: false, deviceId: null });
    },
  };
  try {
    await test(browser);
  } finally {
    await service.halt();
    spawn.mockRestore();
    fixture.dispose();
    vi.useRealTimers();
  }
}

function withBrowserHandoff(test: (fixture: BrowserFixture, move: (id: string) => Promise<() => Promise<unknown>>,
  stop: (id: string) => Promise<unknown>) => Promise<void>) {
  return waitingBrowserService(async fixture => {
    const { store, events } = fixture;
    const router = new MethodRouter();
    registerRunMethods(router, () => fixture.service);
    registerHandoffMethods(router, store, () => fixture.service, events, async () => []);
    const desk = await openFileSession(store, { router, events });
    async function move(conversationId: string) {
      const ready = Promise.withResolvers<void>();
      const off = events.listen(event => {
        if (event.type === 'handoff.pendingChanged' && event.conversationId === conversationId) ready.resolve();
      });
      const requestId = newRequestId();
      try {
        await desk.client.call('handoff.toDevice.request', {
          conversationId, deviceId: desk.device.deviceId, locationRevision: 0, clientRequestId: requestId,
        });
        await ready.promise;
      } finally { off(); }
      expect(store.db.prepare('SELECT value FROM settings WHERE key=?').get('handoff:ready:' + conversationId)?.value).toBe('ready');
      return () => desk.client.call('handoff.toDevice.revoke', { conversationId, targetRequestId: requestId, clientRequestId: newRequestId() });
    }
    const stop = (conversationId: string) => desk.client.call('tasks.stop', stopParams(fixture.service, conversationId));
    try { await test(fixture, move, stop); } finally { await desk.close(); }
  });
}

async function saveBrowserStep({ enqueue, workers }: BrowserFixture) {
  const runId = enqueue('a');
  await vi.waitUntil(() => workers[0]);
  await workers[0].started;
  await workers[0].handler.request('state.save', { expectedRevision: 0, state: {
    version: 1, runId, status: 'running', loop: {
      execution: { plannedSteps: [] }, conversation: { messages: [{ id: 'step', role: 'assistant', content: '', timestamp: 1 }] },
      turn: { assistantMessageId: 'step', calls: [{ id: 'signin', name: 'abu-browser__click', input: {} }], records: { signin: { input: {} } } },
    },
  } });
  return runId;
}

it.each(['login', 'verification', 'payment'] as const)('recovers a lost %s page after the cancelled handoff commits its files', kind =>
  withBrowserHandoff(async (fixture, move) => {
    const { workers, store, events } = fixture;
    const a = await saveBrowserStep(fixture);
    const waiting = Promise.allSettled([workers[0].handler.request('wait.enter', { kind, toolUseId: 'signin',
      detail: { site: 'shop.example', origin: 'https://shop.example', targetId: 'page' } })]);
    const cancel = await move('a');
    expect(fixture.service.run(a).state).toBe('stoppedForHandoff');
    await fixture.restart();
    expect((await waiting)[0].status).toBe('rejected');
    const seq = events.currentSeq();
    const recovery: { inTransaction: boolean; files: number }[] = [];
    const open = fixture.driver.open.bind(fixture.driver);
    vi.spyOn(fixture.driver, 'open').mockImplementation(async (...args) => {
      recovery.push({ inTransaction: store.db.isTransaction,
        files: store.db.prepare("SELECT id FROM handoff_file_ops WHERE conversation_id='a'").all().length });
      return open(...args);
    });
    await cancel();
    expect(pendingItems(store, a)).toEqual([]);
    await vi.waitUntil(() => workers[1]);
    await workers[1].started;
    expect(fixture.starts).toEqual(['new', 'resume']);
    expect(recovery[0]).toEqual({ inTransaction: false, files: 0 });
    expect(store.db.prepare("SELECT state, json_extract(detail,'$.reason') AS reason FROM approvals").all())
      .toEqual([{ state: 'cancelled', reason: 'serverRestarted' }]);
    expect(events.since(seq).filter(e => e.type === 'run.state').map(e => e.payload))
      .not.toContainEqual(expect.objectContaining({ state: 'waiting' }));
    expect(fixture.service.run(a).state).toBe('running');
    expect(await workers[1].handler.request('state.load', {})).toMatchObject({ state: { loop: { turn: { records: {
      signin: { result: { error: true, result: 'The browser page closed because the server restarted.' } },
    } } } } });
  }));

it.each([false, true])('honors tasks.stop during cancelled handoff recovery with another wait=%s', anotherWait =>
  withBrowserHandoff(async (fixture, move, stop) => {
    const { workers, store, events } = fixture;
    const runId = await saveBrowserStep(fixture);
    const waiting = Promise.allSettled([fixture.enterLogin(workers[0].handler)]);
    if (anotherWait) await workers[0].handler.request('wait.enter', { kind: 'question', toolUseId: 'choice', detail: {} });
    const cancel = await move('a');
    expect(fixture.service.run(runId).state).toBe('stoppedForHandoff');
    await fixture.restart();
    expect((await waiting)[0].status).toBe('rejected');
    const opening = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // The recovery reads the saved step before it gives the closed page's call its result.
    const load = RunStateStore.prototype.load;
    using _load = vi.spyOn(RunStateStore.prototype, 'load').mockImplementationOnce(async function (this: RunStateStore, ...args) {
      opening.resolve();
      await release.promise;
      return load.apply(this, args);
    });
    try {
      await cancel();
      await opening.promise;
      expect(fixture.service.run(runId)).toMatchObject({ state: 'running', stop_at_step_boundary: 0 });
      expect(await stop('a')).toMatchObject({ ok: true, stopped: true });
      expect(fixture.service.run(runId)).toMatchObject({ state: 'stopped', stop_at_step_boundary: 1 });
    } finally { release.resolve(); }
    await vi.waitUntil(() => !ending(store, 'a'));
    // The move told the desktop of the stop when it held the run, and nothing showed the run since.
    expect(events.since(0).filter(event => event.type === 'run.state').map(event => event.payload).at(-1))
      .toEqual({ conversationId: 'a', state: 'stopped', runId });
    expect(fixture.service.run(runId)).toMatchObject({ state: 'stopped', waiting_for: null, state_revision: null });
    expect(pendingItems(store, runId)).toEqual([]);
    expect(queuePositions(store)).toEqual([]);
    expect(fixture.starts).toEqual(['new']);
    expect(workers).toHaveLength(1);
  }));

it('reads the stop saved while opening the environment before spawning a worker', () =>
  waitingBrowserService(async ({ store, driver, enqueue, service, workers, events }) => {
    const create = driver.create.bind(driver);
    vi.spyOn(driver, 'create').mockImplementationOnce(async (...args) => {
      const handle = await create(...args);
      store.db.prepare("UPDATE runs SET stop_at_step_boundary=1 WHERE conversation_id='a' AND state='running'").run();
      return handle;
    });
    const runId = enqueue('a');
    // The run shows as stopped before its state file is removed; the removal of the environment
    // starts no later than the terminal event, which only follows that file work.
    const ended = Promise.withResolvers<void>();
    const off = events.listen(event => { if (endedRun([event], 'a') === runId) ended.resolve(); });
    try { await ended.promise; } finally { off(); }
    expect(workers).toHaveLength(0);
    // The environment of a conversation with no run left is removed.
    await waitForEnvironmentCleanup(service, 'a');
    expect(service.run(runId)).toMatchObject({ state: 'stopped', env_state: 'none' });
    expect(driver.environments.has('a')).toBe(false);
  }));

it('does not send worker.start when tasks.stop arrives during worker.settings', () =>
  withBrowserHandoff(async (fixture, _move, stop) => {
    const settings = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fixture.onSettings = () => { settings.resolve(); return release.promise; };
    const runId = fixture.enqueue('a');
    try {
      await settings.promise;
      // No worker had the message, so it waits in the queue again.
      expect(await stop('a')).toMatchObject({ ok: true, stopped: true, now: { hold: 'user' } });
      expect(openInputs(fixture.store, 'a').map(row => [inputText(row), row.state])).toEqual([['a', 'queued']]);
    } finally { release.resolve(); }
    await vi.waitUntil(() => fixture.starts.length || fixture.service.run(runId).state === 'stopped');
    expect(fixture.starts).toEqual([]);
    expect(fixture.workers[0].alive).toBe(false);
    expect(fixture.service.run(runId)).toMatchObject({ state: 'stopped', env_state: 'paused' });
  }));

it('honors a persisted stop when taking a slot and continues with the next run', () =>
  waitingBrowserService(async ({ store, service, enqueue, workers, driver }) => {
    service.setUpdatePause(true);
    const a = enqueue('a');
    const b = enqueue('b');
    store.db.prepare('UPDATE runs SET stop_at_step_boundary=1 WHERE id=?').run(a);
    service.setUpdatePause(false);
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    expect(service.run(a).state).toBe('stopped');
    expect(service.run(b).state).toBe('running');
    expect(driver.log).toEqual(['create:b']);
  }));

it.each(['suspended', 'completed', 'update', 'unexpected exit'] as const)('honors a stop while pausing the environment after %s', reason =>
  waitingBrowserService(async ({ service, workers, driver, store, enqueue }) => {
    const create = vi.spyOn(driver, 'create');
    const runId = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    const worker = workers[0];
    await worker.started;
    const handle = await create.mock.results[0].value;
    const pause = handle.pause.bind(handle);
    vi.spyOn(handle, 'pause').mockImplementationOnce(async () => {
      service.stopConversation('a');
      await pause();
    });
    if (reason === 'update') {
      service.setUpdatePause(true, true);
      await worker.handler.request('state.save', { expectedRevision: 0, state: { status: 'running', loop: {} } });
    } else {
      if (reason === 'suspended') await worker.handler.request('wait.enter', { kind: 'question', toolUseId: 'choice', detail: {} });
      if (reason !== 'unexpected exit') await worker.handler.request('run.settled', { stopReason: reason, roundsUsed: 1 });
      worker.exit();
    }
    await vi.waitUntil(() => service.run(runId).state !== 'running');
    expect(service.run(runId)).toMatchObject({ state: 'stopped', stop_at_step_boundary: 1 });
    expect(pendingItems(store, runId)).toEqual([]);
    expect(queuePositions(store)).toEqual([]);
  }));

it('keeps the live login available after cancelling a move back', () =>
  withBrowserHandoff(async ({ service, workers, enqueue, enterLogin, declineLogin }, move) => {
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    const waiting = enterLogin(workers[0].handler);
    const cancel = await move('a');
    await cancel();
    expect(service.run(a).state).toBe('waiting');
    expect(service.displayedBrowser('a')).toBeDefined();
    declineLogin();
    await waiting;
    expect(workers).toHaveLength(1);
  }));

it('rechecks the queue when the head moves back during a memory reading', () =>
  withBrowserHandoff(async ({ driver, workers, enqueue, service, enterLogin, declineLogin }, move) => {
    const first = Promise.withResolvers<number>();
    const second = Promise.withResolvers<number>();
    const create = vi.spyOn(driver, 'create');
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    const handle = await create.mock.results[0].value;
    const memory = vi.spyOn(handle, 'memoryCurrent').mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const waiting = Promise.allSettled([enterLogin(workers[0].handler)]);
    const b = enqueue('b');
    await vi.waitUntil(() => memory.mock.calls.length === 1);
    declineLogin();
    first.resolve(2 ** 30);
    await vi.waitUntil(() => memory.mock.calls.length === 2);
    await move('b');
    second.resolve(2 ** 30);
    await vi.advanceTimersByTimeAsync(0);
    expect(service.run(b).state).toBe('stoppedForHandoff');
    expect(service.run(a).state).toBe('running');
    expect((await waiting)[0].status).toBe('fulfilled');
  }));

it('resumes the resident page only after the last handoff file operation', () =>
  waitingBrowserService(async ({ store, workers, enqueue, enterLogin, declineLogin, service }) => {
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    const waiting = enterLogin(workers[0].handler);
    store.transaction(() => {
      removeAfterCommit(store, 'a', ['staged-one', 'staged-two']);
      declineLogin();
      expect(queueHead(store, undefined, [a])).toBeUndefined();
      expect(service.run(a).state).toBe('queued');
    });
    await waiting;
    expect(service.run(a).state).toBe('running');
  }));

it('reports changed queue positions when a queued browser is held and restored', () =>
  withBrowserHandoff(async ({ store, events, service, workers, enqueue, enterLogin, declineLogin }, move) => {
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    const waiting = Promise.allSettled([enterLogin(workers[0].handler)]);
    service.setUpdatePause(true);
    declineLogin();
    const b = enqueue('b');
    const before = events.currentSeq();
    const cancel = await move('a');
    expect(queueHead(store)).toBe(b);
    expect(queuePositions(store)).toEqual([{ runId: b, conversationId: 'b', position: 0 }]);
    const positions = (seq: number) => events.since(seq).filter(e => e.type === 'run.state' && e.conversationId === 'b').map(e => e.payload);
    expect(positions(before)).toEqual([{ conversationId: 'b', runId: b, activeInputId: b, state: 'queued', queuePosition: 0 }]);
    const held = events.currentSeq();
    await cancel();
    expect(queuePositions(store)).toEqual([{ runId: a, conversationId: 'a', position: 0 }, { runId: b, conversationId: 'b', position: 1 }]);
    expect(positions(held)).toEqual([{ conversationId: 'b', runId: b, activeInputId: b, state: 'queued', queuePosition: 1 }]);
    service.setUpdatePause(false);
    expect((await waiting)[0].status).toBe('fulfilled');
  }));

it('sends changed website permissions to the running worker and to the worker waiting for the person', () =>
  waitingBrowserService(async ({ service, config, workers, enqueue, enterLogin, declineLogin }) => {
    enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    config.defaults.browse = 'allow';
    await service.syncBrowserPermissions();
    expect(workers[0].settings).toHaveBeenLastCalledWith({ revision: 2, settings: { browserPermissionConfigV2: config } });
    const waiting = enterLogin(workers[0].handler);
    config.defaults.browse = 'deny';
    await service.syncBrowserPermissions();
    expect(workers[0].settings).toHaveBeenLastCalledWith({ revision: 3, settings: { browserPermissionConfigV2: config } });
    await service.syncBrowserPermissions();
    expect(workers[0].settings).toHaveBeenCalledTimes(3);
    declineLogin();
    await waiting;
  }));

it('sends a changed permission mode to the worker of its conversation once, and to no other', () =>
  waitingBrowserService(async ({ store, service, workers, enqueue }) => {
    setSetting(store, 'concurrency', '2');
    enqueue('a');
    enqueue('b');
    await vi.waitUntil(() => workers[1]);
    await Promise.all(workers.map(worker => worker.started));
    service.configure({ conversationId: 'a', permissionMode: 'autonomous' });
    await service.syncPermissionMode('a');
    await service.syncPermissionMode('a');
    // The two tasks start side by side, so either worker can be the first.
    const [a, b] = ['a', 'b'].map(id => workers.find(worker => worker.conversationId === id)!);
    expect(a.settings.mock.calls.slice(1)).toEqual([[{ revision: 2, settings: { permissionMode: 'autonomous' } }]]);
    expect(b.settings).toHaveBeenCalledTimes(1);
  }, 16 * 2 ** 30));

it('stops a running worker that refuses a changed permission mode, and continues the task on a new worker', () =>
  waitingBrowserService(async ({ service, workers, enqueue }) => {
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    workers[0].refuseSettings = true;
    service.configure({ conversationId: 'a', permissionMode: 'smart' });
    await service.syncPermissionMode('a');
    expect(workers[0].alive).toBe(false);
    await vi.waitUntil(() => workers[1]);
    await workers[1].started;
    expect(service.run(a)).toMatchObject({ state: 'running', error: null });
  }));

it('keeps the saved permissions when a running worker refuses them, and continues the task on a new worker', () =>
  waitingBrowserService(async ({ service, config, workers, enqueue }) => {
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    workers[0].refuseSettings = true;
    config.defaults.browse = 'deny';
    await service.syncBrowserPermissions();
    expect(workers[0].alive).toBe(false);
    await vi.waitUntil(() => workers[1]);
    await workers[1].started;
    expect(service.run(a)).toMatchObject({ state: 'running', error: null });
    await workers[1].handler.request('run.settled', { stopReason: 'completed', roundsUsed: 1 });
    workers[1].exit();
    await vi.waitUntil(() => service.run(a).state === 'finished');
  }));

it('keeps the saved permissions when the worker holding a page for the person refuses them, and continues on a new worker', () =>
  waitingBrowserService(async ({ service, config, workers, enqueue, enterLogin, store }) => {
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    const waiting = enterLogin(workers[0].handler);
    await vi.waitUntil(() => service.run(a).state === 'waiting');
    workers[0].refuseSettings = true;
    config.defaults.browse = 'deny';
    await service.syncBrowserPermissions();
    expect(workers[0].alive).toBe(false);
    await expect(waiting).rejects.toThrow();
    await vi.waitUntil(() => workers[1]);
    await workers[1].started;
    expect(service.run(a)).toMatchObject({ state: 'running', error: null });
    expect(store.db.prepare("SELECT state, json_extract(detail,'$.reason') AS reason FROM approvals").all())
      .toEqual([{ state: 'cancelled', reason: 'pageClosed' }]);
  }));

it('answers the other experts of a run while its page waits for the person and for a slot, and nothing once the run is stopped', () =>
  withBrowserHandoff(async ({ service, workers, enqueue, enterLogin, declineLogin }, _move, stop) => {
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    const { handler } = workers[0];
    const begin = (toolUseId: string) => handler.request('ops.begin',
      { toolUseId, toolName: 'http_fetch', inputDigest: 'a'.repeat(64), userText: 'GET https://example.com' });
    const waiting = Promise.allSettled([enterLogin(handler)]);
    expect(service.run(a).state).toBe('waiting');
    expect(await begin('while-waiting')).toMatchObject({ kind: 'execute' });
    service.setUpdatePause(true);
    declineLogin();
    expect(service.run(a).state).toBe('queued');
    expect(await begin('while-queued')).toMatchObject({ kind: 'execute' });
    await stop('a');
    await expect(begin('after-stop')).rejects.toThrow('The run has stopped');
    await waiting;
  }));

it('goes on with an expert whose approval was answered while the page of another expert waited', () =>
  waitingBrowserService(async ({ store, service, workers, enqueue, enterLogin, declineLogin }) => {
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    const { handler } = workers[0];
    const page = enterLogin(handler);
    await handler.request('wait.enter', { kind: 'approval', toolUseId: 'cleanup', detail: { command: 'rm -f note.txt' } });
    const approval = store.db.prepare("SELECT id,revision FROM approvals WHERE tool_use_id='cleanup'").get()!;
    service.decideApproval({ approvalId: String(approval.id), revision: Number(approval.revision), allow: true, deviceId: null });
    expect(service.run(a).state).toBe('waiting');
    declineLogin();
    await page;
    expect(service.run(a).state).toBe('running');
    await handler.request('run.settled', { stopReason: 'suspended', roundsUsed: 1 });
    workers[0].exit();
    await vi.waitUntil(() => workers[1]);
    await workers[1].started;
    expect(service.run(a).state).toBe('running');
  }));

it('stops the expert whose page is with the person, and the run goes on with the worker', () =>
  waitingBrowserService(async ({ store, service, workers, enqueue }) => {
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    const { handler } = workers[0];
    const page = handler.request('wait.enter', { kind: 'login', toolUseId: 'signin', expert: 'batch:0',
      detail: { site: 'shop.example', origin: 'https://shop.example', targetId: 'page' } });
    expect(service.run(a).state).toBe('waiting');
    expect(service.stopExpert('a', a, 'batch:0', 'desk')).toBe(true);
    await page;
    expect(service.run(a).state).toBe('running');
    expect(await handler.request('approvals.lookup', { toolUseId: 'signin' })).toMatchObject({ decision: 'deny' });
    expect(store.db.prepare('SELECT stopped_experts FROM runs WHERE id = ?').get(a)).toEqual({ stopped_experts: '["batch:0"]' });
    expect(workers).toHaveLength(1);
  }));

it('keeps the page of one expert with the person while another one that waits is stopped', () =>
  waitingBrowserService(async ({ store, service, workers, enqueue, declineLogin }) => {
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    const { handler } = workers[0];
    const page = handler.request('wait.enter', { kind: 'login', toolUseId: 'signin', expert: 'batch:0',
      detail: { site: 'shop.example', origin: 'https://shop.example', targetId: 'page' } });
    await handler.request('wait.enter', { kind: 'approval', toolUseId: 'cleanup', expert: 'batch:1', detail: { command: 'rm -f note.txt' } });
    service.stopExpert('a', a, 'batch:1', 'desk');
    expect(service.run(a).state).toBe('waiting');
    expect(pendingItems(store, a)).toMatchObject([{ kind: 'login' }]);
    declineLogin();
    await page;
    await handler.request('run.settled', { stopReason: 'suspended', roundsUsed: 1 });
    workers[0].exit();
    await vi.waitUntil(() => workers[1]);
    await workers[1].started;
    expect(service.run(a).state).toBe('running');
  }));

it('shows no page of an expert the person has stopped', () =>
  waitingBrowserService(async ({ store, service, workers, enqueue }) => {
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    const { handler } = workers[0];
    service.stopExpert('a', a, 'batch:0', 'desk');
    await handler.request('wait.enter', { kind: 'login', toolUseId: 'signin', expert: 'batch:0',
      detail: { site: 'shop.example', origin: 'https://shop.example', targetId: 'page' } });
    expect(service.run(a).state).toBe('running');
    expect(pendingItems(store, a)).toEqual([]);
    expect(await handler.request('approvals.lookup', { toolUseId: 'signin' })).toMatchObject({ decision: 'deny' });
  }));

it('moves a conversation whose page waits for the person once the other experts are at rest', () =>
  withBrowserHandoff(async ({ store, service, workers, enqueue, enterLogin }, move) => {
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    const { handler } = workers[0];
    handler.notify('run.experts', { working: true });
    const waiting = Promise.allSettled([enterLogin(handler)]);
    const moved = move('a');
    await vi.waitUntil(() => pendingHandoff(store, 'a'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(service.run(a).state).toBe('waiting');
    expect(await handler.request('ops.begin', { toolUseId: 'while-moving', toolName: 'http_fetch', inputDigest: 'a'.repeat(64),
      userText: 'GET https://example.com' })).toMatchObject({ kind: 'execute' });
    handler.notify('run.experts', { working: false });
    const cancel = await moved;
    expect(service.run(a).state).toBe('stoppedForHandoff');
    await cancel();
    expect(service.run(a).state).toBe('waiting');
    await service.halt();
    await waiting;
  }));

it('keeps a 3 GiB environment queued while a page waiting for the person holds 1 GiB, then starts the queue in order', () =>
  waitingBrowserService(async ({ service, workers, enqueue, enterLogin, declineLogin }) => {
    enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    const waiting = enterLogin(workers[0].handler);
    const b = enqueue('b');
    const c = enqueue('c');
    declineLogin();
    // The waiting page resumes in place; the queue head does not fit beside it.
    await waiting;
    expect(workers).toHaveLength(1);
    expect([service.run(b).state, service.run(c).state]).toEqual(['queued', 'queued']);
    await workers[0].handler.request('run.settled', { stopReason: 'completed', roundsUsed: 1 });
    workers[0].exit();
    await vi.waitUntil(() => workers[1]);
    await workers[1].started;
    expect([service.run(b).state, service.run(c).state]).toEqual(['running', 'queued']);
    await workers[1].handler.request('run.settled', { stopReason: 'completed', roundsUsed: 1 });
    workers[1].exit();
    await vi.waitUntil(() => workers[2]);
    await workers[2].started;
    expect(service.run(c).state).toBe('running');
  }));

it('measures the waiting pages again when another task starts waiting while an environment outside the queue is admitted', () =>
  waitingBrowserService(async ({ store, service, driver, workers, enqueue, enterLogin }) => {
    store.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('concurrency', '2', 0)").run();
    // 4 GiB: an environment of 3 GiB fits beside one waiting page of 0.3 GiB, and not beside two.
    driver.memoryBytes = Math.floor(0.3 * 2 ** 30);
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    void enterLogin(workers[0].handler).then(undefined, () => {});
    enqueue('b');
    await vi.waitUntil(() => workers[1]);
    await workers[1].started;

    // The reading of the first page is still out when the second task hands its page to the person.
    const reading = Promise.withResolvers<void>();
    const handle = service['attempts'].get(a)!.environment!.handle;
    const read = handle.memoryCurrent.bind(handle);
    handle.memoryCurrent = async () => { await reading.promise; return read(); };
    const admitted = service.admitEnvironment(new AbortController().signal);
    void enterLogin(workers[1].handler).then(undefined, () => {});
    await vi.waitUntil(() => service['waitingPages']().length === 2);
    reading.resolve();
    expect(await admitted).toBeUndefined();
    expect(service['extraEnvironments']).toBe(0);
  }));

const GIB = 2 ** 30;
const signInSite = 'shop.example';

/** Task `id` hands its page to the person; `memory` answers each reading of what that page holds from then on. */
async function waitingPage(fixture: BrowserFixture, id: string, memory: () => Promise<number>) {
  const index = fixture.workers.length;
  const run = fixture.enqueue(id);
  await vi.waitUntil(() => fixture.workers[index]);
  await fixture.workers[index].started;
  const waiting = fixture.enterLogin(fixture.workers[index].handler);
  await vi.waitUntil(() => fixture.service['waitingPages']().some(page => page.runId === run));
  fixture.service['attempts'].get(run)!.environment!.handle.memoryCurrent = memory;
  return { run, waiting };
}

/** 「重新登录」 beside the run service of `fixture`, wired as the daemon wires the two. */
function signInBrowsers({ service, store, config, root, totalMemoryBytes }: BrowserFixture) {
  const logins = new BrowserLogins(store);
  logins.invalidate(signInSite, logins.beginTakeover(signInSite)({ cookies: [], origins: [] }, ['https://' + signInSite])!.ref);
  const router = new MethodRouter();
  const environments = new LocalConnectorDriver(join(root, 'sign-in-env'));
  const relogin = new BrowserRelogin({
    store, logins, select: async () => environments, imageVersion: 'fixture', totalMemoryBytes, workerPath: '', resourceDir: root,
    settings: () => ({ revision: 1, settings: { language: 'en-US', browserPermissionConfigV2: structuredClone(config) } }),
    admit: signal => service.admitEnvironment(signal),
  });
  registerBrowserReloginMethods(router, relogin, new TransferRegistry(store.now));
  let requests = 0;
  /** `browserLogins.relogin.open` as a session runs it; the answer is `opened` or the code of the refusal. */
  const open = async (): Promise<number | 'opened' | Error> => {
    const params = { site: signInSite, clientRequestId: `00000000-0000-4000-8000-${String(++requests).padStart(12, '0')}` } as never;
    const after: Array<() => void> = [];
    const context = {
      device: { deviceId: 'desktop', type: 'desktop' }, session: { ended: new AbortController().signal },
      afterTransaction: (work: () => void) => { after.push(work); },
    } as unknown as MethodContext;
    try {
      context.prepared = await router.preparation('browserLogins.relogin.open')!(params, context);
      await router.get('browserLogins.relogin.open')!(params, context);
      return 'opened';
    } catch (error) {
      return error instanceof RpcFailure ? error.code : error as Error;
    } finally {
      for (const work of after) work();
    }
  };
  return { relogin, open };
}

it('keeps a waiting page where it is while an environment outside the queue is measured, and counts what the pages hold at one moment', () =>
  waitingBrowserService(async fixture => {
    const { service, store, driver } = fixture;
    store.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('concurrency', '2', 0)").run();
    // 9 GiB: an environment of 4 GiB fits beside pages that hold 4.5 GiB together, and beside no more.
    driver.memoryBytes = GIB / 4;
    let held = GIB / 4;
    const a = await waitingPage(fixture, 'a', async () => held);
    const slow = Promise.withResolvers<number>();
    const readings = vi.fn<() => Promise<number>>().mockReturnValueOnce(slow.promise).mockResolvedValue(2 * GIB);
    const b = await waitingPage(fixture, 'b', readings);
    void b.waiting.then(undefined, () => {});

    const admitted = service.admitEnvironment(new AbortController().signal);
    await vi.waitUntil(() => readings.mock.calls.length === 1);
    // The person finishes on the first page while the reading of the second is out. That page held 0.25 GiB when it
    // was read; its task would go on, come back to wait and hold 3 GiB.
    const approval = store.db.prepare("SELECT id, revision FROM approvals WHERE state = 'pending' AND run_id = ?").get(a.run)!;
    service.decideApproval({ approvalId: String(approval.id), revision: Number(approval.revision), allow: false, deviceId: null });
    held = 3 * GIB;
    await vi.advanceTimersByTimeAsync(0);
    expect(service['waitingPages']().map(page => page.runId)).toEqual([a.run, b.run]);

    slow.resolve(2 * GIB);
    // 4 + 3 + 2 GiB is more than the 8.5 GiB there are.
    expect(await admitted).toBeUndefined();
    expect(service['extraEnvironments']).toBe(0);
    // The first task goes on once the measuring is over.
    await a.waiting;
    expect(service.run(a.run).state).toBe('running');
  }, 9 * GIB));

it('holds no place for a sign-in browser while a waiting page is read, and none once its request has run out of time', () =>
  waitingBrowserService(async fixture => {
    const { service, driver } = fixture;
    const fatal = vi.spyOn(storeModule, 'fatal').mockImplementation(() => {});
    driver.memoryBytes = GIB / 4;
    let reading = Promise.withResolvers<number>();
    const page = await waitingPage(fixture, 'a', () => reading.promise);
    void page.waiting.then(undefined, () => {});
    const { relogin, open } = signInBrowsers(fixture);
    try {
      const opening = open();
      await vi.advanceTimersByTimeAsync(SIGN_IN_SESSION_MS - 1);
      // The reading has not come back: the request waits, and a task could still take the one place.
      expect(service['extraEnvironments']).toBe(0);
      expect(service['freeSlots']()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await opening).toBe(RpcErrorCode.requestConflict);
      expect(service['extraEnvironments']).toBe(0);
      expect(service['freeSlots']()).toBe(1);

      // The reading fails after the request was answered: the daemon goes on, and nothing is held for the request.
      reading.reject(new Error('Docker did not answer'));
      await vi.advanceTimersByTimeAsync(0);
      expect(fatal).not.toHaveBeenCalled();
      expect(service['extraEnvironments']).toBe(0);

      // The next request gets a reading of its own, and its browser the place.
      reading = Promise.withResolvers<number>();
      reading.resolve(GIB / 4);
      expect(await open()).toBe('opened');
      expect(service['extraEnvironments']).toBe(1);
      expect(service['freeSlots']()).toBe(0);
    } finally {
      await relogin.stop();
      fatal.mockRestore();
    }
    expect(service['extraEnvironments']).toBe(0);
  }));

it('fails the sign-in request whose reading of a waiting page fails, and goes on serving', () =>
  waitingBrowserService(async fixture => {
    const { service, driver } = fixture;
    const fatal = vi.spyOn(storeModule, 'fatal').mockImplementation(() => {});
    driver.memoryBytes = GIB / 4;
    let reading = Promise.withResolvers<number>();
    const page = await waitingPage(fixture, 'a', () => reading.promise);
    void page.waiting.then(undefined, () => {});
    const { relogin, open } = signInBrowsers(fixture);
    try {
      const opening = open();
      await vi.advanceTimersByTimeAsync(0);
      reading.reject(new Error('Docker did not answer'));
      expect(await opening).toMatchObject({ message: 'Docker did not answer' });
      expect(fatal).not.toHaveBeenCalled();
      expect(service['extraEnvironments']).toBe(0);
      reading = Promise.withResolvers<number>();
      reading.resolve(GIB / 4);
      expect(await open()).toBe('opened');
    } finally {
      await relogin.stop();
      fatal.mockRestore();
    }
  }));

it('answers a sign-in request that waits for a reading at once when the server stops, and stops without the reading', () =>
  waitingBrowserService(async fixture => {
    const { service, driver } = fixture;
    driver.memoryBytes = GIB / 4;
    // The reading of the waiting page never comes back.
    const page = await waitingPage(fixture, 'a', () => new Promise<number>(() => {}));
    void page.waiting.then(undefined, () => {});
    const { relogin, open } = signInBrowsers(fixture);
    const opening = open();
    await vi.advanceTimersByTimeAsync(0);
    await relogin.stop();
    expect(await opening).toBe(RpcErrorCode.requestConflict);
    expect(service['extraEnvironments']).toBe(0);
    expect(await open()).toBe(RpcErrorCode.requestConflict);
    // The run service stops as well, with the reading still out.
    await service.halt();
  }));

it('answers the waiting sign-in requests at once while the connection service address changes, and opens none until the change is over', () =>
  waitingBrowserService(async fixture => {
    const { service, driver } = fixture;
    driver.memoryBytes = GIB / 4;
    const reading = Promise.withResolvers<number>();
    const page = await waitingPage(fixture, 'a', () => reading.promise);
    void page.waiting.then(undefined, () => {});
    const { relogin, open } = signInBrowsers(fixture);
    try {
      const opening = open();
      await vi.advanceTimersByTimeAsync(0);
      const suspended = relogin.suspend();
      expect(await opening).toBe(RpcErrorCode.requestConflict);
      await suspended;
      expect(service['extraEnvironments']).toBe(0);
      // A request of the old connection that arrives during the change opens nothing, with the memory there to be read.
      reading.resolve(GIB / 4);
      expect(await open()).toBe(RpcErrorCode.requestConflict);
      expect(service['extraEnvironments']).toBe(0);
      relogin.resume();
      expect(await open()).toBe('opened');
      expect(service['extraEnvironments']).toBe(1);
    } finally {
      await relogin.stop();
    }
  }));

function reserveHandoff(store: Store, id: string) {
  const pending = 'handoff:pending:' + id;
  const reservation = PENDING_MIRROR_PREFIX + id;
  const insert = store.db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)');
  insert.run(pending, 'move', store.now());
  insert.run(reservation, '0', store.now());
  return () => store.db.prepare('DELETE FROM settings WHERE key IN (?, ?)').run(pending, reservation);
}

it('keeps the waiting worker reserved for a move back while the queue head cannot fit', () =>
  waitingBrowserService(async ({ store, service, workers, enqueue, enterLogin, declineLogin }) => {
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    const waiting = enterLogin(workers[0].handler);
    const b = enqueue('b');
    const release = reserveHandoff(store, 'a');
    declineLogin();
    await vi.advanceTimersByTimeAsync(0);
    const states = [service.run(a).state, service.run(b).state];
    release();
    service.cancelHandoff('a');
    await waiting;
    expect(states).toEqual(['queued', 'queued']);
    expect(service.run(a).state).toBe('running');
  }));

it('ends the waiting browser worker when its move to a computer completes', () =>
  waitingBrowserService(async ({ store, service, workers, enqueue, enterLogin }) => {
    const a = enqueue('a');
    await vi.waitUntil(() => workers[0]);
    await workers[0].started;
    const waiting = expect(enterLogin(workers[0].handler)).rejects.toThrow('Browser wait interrupted');
    const release = reserveHandoff(store, 'a');
    expect(await service.stopForHandoff('a', async () => true)).toBe(true);
    expect(service.run(a).state).toBe('stoppedForHandoff');
    const committed: Array<() => void> = [];
    service.completeHandoffRun('a', work => committed.push(work));
    release();
    expect(workers[0].alive).toBe(true);
    for (const work of committed) work();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(workers[0].alive).toBe(false);
    await waiting;
  }));

it('records the final login after the last accepted input and closes the display before resuming', async () => {
  const fixture = testStore();
  const transfers = new TransferRegistry(fixture.clock);
  const records = new BrowserLogins(fixture.store);
  const app = 'shop.example.test';
  const site = 'example.test';
  const state = { cookies: [app, 'auth.identity.test'].map(domain => ({
    domain, path: '/', name: 'session', value: 'sample', expires: -1, secure: true, httpOnly: true, sameSite: 'Lax' as const,
  })), origins: [] };
  const displayed = Promise.withResolvers<void>();
  const inputStarted = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const detached = Promise.withResolvers<void>();
  const readSnapshot = vi.fn(() => ({ state, visitedOrigins: ['https://' + app, 'https://auth.identity.test'] }));
  const worker: Pick<WorkerProcess, 'running' | 'request'> = {
    running: () => true,
    async request(method, params) {
      switch (method) {
        case 'worker.browser.open': break;
        case 'worker.browser.serve': displayed.resolve(); await stopped.promise; break;
        case 'worker.browser.snapshot': return readSnapshot();
        case 'worker.browser.input':
          if ((params.input as { text?: string }).text === 'failed') throw new Error('delivery failed');
          if ((params.input as { kind: string }).kind === 'text') { inputStarted.resolve(); await delivered.promise; }
          break;
        case 'worker.browser.close': stopped.resolve(); await detached.promise; break;
        default: throw new Error('Unexpected worker request');
      }
      return { ok: true };
    },
  };
  const wait = new BrowserTakeover('original-tool', site, worker, new TaskBrowserLogins(records));
  try {
    const offer = wait.open('owner', transfers);
    expect(() => wait.open('second', transfers)).toThrow();
    const end = new Error('Connection closed');
    const stream = { read: async () => Buffer.from(JSON.stringify(offer) + '\n'), write: async () => {}, finish: async () => {} } as LinkStream;
    const acceptBi = vi.fn().mockResolvedValueOnce(stream).mockRejectedValue(end);
    const serving = expect(transfers.serve({ acceptBi, close: () => {} }, 'owner', () => {})).rejects.toThrow(end.message);
    await displayed.promise;
    const id = offer.transferId;
    await expect(wait.snapshot('owner', id)).rejects.toThrow();
    await expect(wait.input('other', id, { kind: 'frameAck', frameId: 1 })).rejects.toThrow();
    await wait.input('owner', id, { kind: 'frameAck', frameId: 1 });
    await expect(wait.input('owner', id, { frameId: 1, kind: 'text', text: 'failed' })).rejects.toThrow('delivery failed');
    await expect(wait.snapshot('owner', id)).rejects.toThrow('inputFailed');
    expect(readSnapshot).not.toHaveBeenCalled();
    const input = wait.input('owner', id, { frameId: 1, kind: 'text', text: '项目记录' });
    await inputStarted.promise;
    const snapshot = wait.snapshot('owner', id);
    expect(readSnapshot).not.toHaveBeenCalled();
    delivered.resolve();
    await input;
    const firstSnapshot = await snapshot;
    fixture.store.db.exec("CREATE TRIGGER reject_login BEFORE INSERT ON browser_logins BEGIN SELECT RAISE(ABORT, 'login write refused'); END");
    expect(() => wait.save('owner', id, firstSnapshot)).toThrow('login write refused');
    fixture.store.db.exec('DROP TRIGGER reject_login');
    await wait.input('owner', id, { kind: 'frameAck', frameId: 2 });
    wait.save('owner', id, await wait.snapshot('owner', id));
    wait.resume();
    let resumed = false;
    void wait.continuation.then(() => { resumed = true; });
    await stopped.promise;
    expect(resumed).toBe(false);
    detached.resolve();
    await wait.continuation;
    await serving;
    expect(records.load(site)?.state).toEqual(state);
  } finally {
    delivered.resolve();
    detached.resolve();
    fixture.dispose();
  }
});

it('finishes after input refused for a moved focus or an expired frame, and fails done only after accepted input failed', async () => {
  const fixture = testStore();
  const transfers = new TransferRegistry(fixture.clock);
  const displayed = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const state = { cookies: [], origins: [] };
  const worker: Pick<WorkerProcess, 'running' | 'request'> = {
    running: () => true,
    async request(method, params) {
      const input = params.input as { kind: string; frameId: number; text?: string } | undefined;
      switch (method) {
        case 'worker.browser.open': break;
        case 'worker.browser.serve': displayed.resolve(); await stopped.promise; break;
        case 'worker.browser.snapshot': return { state, visitedOrigins: ['https://shop.example'] };
        case 'worker.browser.input':
          // Frame 1 expired when frame 2 was confirmed; the focused field of frame 2 left the page for 'moved'.
          if (input!.kind !== 'frameAck' && (input!.frameId !== 2 || input!.text === 'moved')) throw new RpcFailure(RpcErrorCode.focusChanged, 'focusChanged');
          if (input!.text === 'broken') throw new Error('The page stopped answering');
          break;
        case 'worker.browser.close': stopped.resolve(); break;
        default: throw new Error('Unexpected worker request');
      }
      return { ok: true };
    },
  };
  const wait = new BrowserTakeover('original-tool', 'shop.example', worker, new TaskBrowserLogins(new BrowserLogins(fixture.store)));
  try {
    const offer = wait.open('owner', transfers);
    const stream = { read: async () => Buffer.from(JSON.stringify(offer) + '\n'), write: async () => {}, finish: async () => {} } as LinkStream;
    const acceptBi = vi.fn().mockResolvedValueOnce(stream).mockRejectedValue(new Error('Connection closed'));
    const serving = expect(transfers.serve({ acceptBi, close: () => {} }, 'owner', () => {})).rejects.toThrow('Connection closed');
    await displayed.promise;
    const id = offer.transferId;
    await wait.input('owner', id, { kind: 'frameAck', frameId: 1 });
    await wait.input('owner', id, { kind: 'frameAck', frameId: 2 });
    await expect(wait.input('owner', id, { kind: 'text', frameId: 2, text: 'broken' })).rejects.toThrow('The page stopped answering');
    await expect(wait.snapshot('owner', id)).rejects.toMatchObject({ code: RpcErrorCode.inputFailed });
    await expect(wait.input('owner', id, { kind: 'text', frameId: 1, text: 'expired' })).rejects.toMatchObject({ code: RpcErrorCode.focusChanged });
    await expect(wait.input('owner', id, { kind: 'text', frameId: 2, text: 'moved' })).rejects.toMatchObject({ code: RpcErrorCode.focusChanged });
    await wait.input('owner', id, { kind: 'text', frameId: 2, text: 'typed' });
    const snapshot = await wait.snapshot('owner', id);
    expect(snapshot).toEqual({ state, visitedOrigins: ['https://shop.example'] });
    wait.save('owner', id, snapshot);
    wait.resume();
    await wait.continuation;
    await serving;
  } finally {
    stopped.resolve();
    fixture.dispose();
  }
});

it('synchronizes conversations.status with runs.state while interruptBrowserRun pauses the environment', () =>
  waitingBrowserService(async (fixture) => {
    const { store, events, driver, workers, enterLogin } = fixture;
    const router = new MethodRouter();
    registerRunMethods(router, () => fixture.service);
    registerHandoffMethods(router, store, () => fixture.service, events, async () => []);
    registerTaskMethods(router, createTasks(store, () => fixture.service));
    const desk = await openFileSession(store, { router, events });
    try {
      const runA = await saveBrowserStep(fixture);
      const waitingA = Promise.allSettled([enterLogin(workers[0].handler)]);
      await vi.waitUntil(() => fixture.service.run(runA).state === 'waiting');

      const ready = Promise.withResolvers<void>();
      const off = events.listen((event) => {
        if (event.type === 'handoff.pendingChanged' && event.conversationId === 'a') ready.resolve();
      });
      const requestId = newRequestId();
      try {
        await desk.client.call('handoff.toDevice.request', {
          conversationId: 'a', deviceId: desk.device.deviceId, locationRevision: 0, clientRequestId: requestId,
        });
        await ready.promise;
      } finally { off(); }

      await fixture.restart();
      await waitingA;

      const opening = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const open = driver.open.bind(driver);
      vi.spyOn(driver, 'open').mockImplementationOnce(async (id) => {
        opening.resolve();
        await release.promise;
        return open(id);
      });
      const releaseB = Promise.withResolvers<void>();
      try {
        await desk.client.call('handoff.toDevice.revoke', { conversationId: 'a', targetRequestId: requestId, clientRequestId: newRequestId() });
        await opening.promise;

        // The run keeps its place in the queue until its environment is open again.
        expect(store.db.prepare("SELECT status FROM conversations WHERE id='a'").get()).toEqual({ status: 'queued' });
        expect(store.db.prepare('SELECT state, waiting_for FROM runs WHERE id=?').get(runA)).toEqual({
          state: 'queued', waiting_for: null,
        });
        const listed = await desk.client.call('conversations.list', {});
        expect(listed.items.find((item) => item.id === 'a')).toMatchObject({ id: 'a', status: 'queued' });

        release.resolve();
        await vi.waitUntil(() => workers[1]);
        await workers[1].started;

        // Also verify when a live parked browser worker exits while waiting.
        const createB = vi.spyOn(driver, 'create');
        const runB = fixture.enqueue('b');
        await workers[1].handler.request('run.settled', { stopReason: 'completed', roundsUsed: 1 });
        workers[1].exit();
        await vi.waitUntil(() => workers[2]);
        await workers[2].started;
        const handleB = await createB.mock.results[0].value;
        const waitingB = Promise.allSettled([enterLogin(workers[2].handler)]);
        await vi.waitUntil(() => fixture.service.run(runB).state === 'waiting');

        const pausingB = Promise.withResolvers<void>();
        const pauseB = handleB.pause.bind(handleB);
        vi.spyOn(handleB, 'pause').mockImplementationOnce(async () => {
          pausingB.resolve();
          await releaseB.promise;
          return pauseB();
        });

        workers[2].exit();
        await waitingB;
        await pausingB.promise;

        expect(store.db.prepare("SELECT status FROM conversations WHERE id='b'").get()).toEqual({ status: 'running' });
        const listedB = await desk.client.call('conversations.list', {});
        expect(listedB.items.find((item) => item.id === 'b')).toMatchObject({ id: 'b', status: 'running' });

        releaseB.resolve();
        await vi.waitUntil(() => workers[3]);
        await workers[3].started;
      } finally {
        release.resolve();
        releaseB.resolve();
      }
    } finally {
      await desk.close();
    }
  }));

it('guards browser.takeover methods against unfinished file changes, reserved conversation ids, and non-desktop devices', () =>
  waitingBrowserService(async ({ store, events, service, enqueue, workers, enterLogin, declineLogin }) => {
    const router = new MethodRouter();
    const transfers = new TransferRegistry(() => store.now());
    registerRunMethods(router, () => service);
    registerBrowserTakeoverMethods(router, () => service, transfers);
    const desk = await openFileSession(store, { router, events, name: 'desk' });
    const phone = await openFileSession(store, { router, events, name: 'phone' });
    store.db.prepare("UPDATE devices SET type='mobile' WHERE id=?").run(phone.device.deviceId);
    try {
      const runId = enqueue('c');
      await vi.waitUntil(() => workers[0]);
      await workers[0].started;
      const waiting = Promise.allSettled([enterLogin(workers[0].handler)]);
      await vi.waitUntil(() => service.run(runId).state === 'waiting');

      // Every browser.takeover.* method requires a paired desktop device.
      await expect(phone.client.call('browser.takeover.open', {
        conversationId: 'c', clientRequestId: newRequestId(),
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidRequest });
      await expect(phone.client.call('browser.takeover.input', {
        conversationId: 'c', transferId: 't-1', input: { kind: 'frameAck', frameId: 1 }, clientRequestId: newRequestId(),
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidRequest });
      await expect(phone.client.call('browser.takeover.done', {
        conversationId: 'c', transferId: 't-1', clientRequestId: newRequestId(),
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidRequest });
      await expect(phone.client.call('browser.takeover.cancel', {
        transferId: 't-1', clientRequestId: newRequestId(),
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidRequest });

      // Reserved connector conversation ids are rejected on open, input and done.
      await expect(desk.client.call('browser.takeover.open', {
        conversationId: 'connector-probe', clientRequestId: newRequestId(),
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
      await expect(desk.client.call('browser.takeover.input', {
        conversationId: 'connector-probe', transferId: 't-1', input: { kind: 'frameAck', frameId: 1 }, clientRequestId: newRequestId(),
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
      await expect(desk.client.call('browser.takeover.done', {
        conversationId: 'connector-probe', transferId: 't-1', clientRequestId: newRequestId(),
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });

      // Unfinished handoff_file_ops block open, input and done before idempotency lookup.
      store.db.exec("INSERT INTO handoff_file_ops(conversation_id,kind,source) VALUES('c','remove','leftover.jsonl')");
      await expect(desk.client.call('browser.takeover.open', {
        conversationId: 'c', clientRequestId: newRequestId(),
      })).rejects.toMatchObject({ code: RpcErrorCode.fileChangesUnfinished });
      store.db.exec("DELETE FROM handoff_file_ops WHERE conversation_id='c'");

      const openReqId = newRequestId();
      const offer = await desk.client.call('browser.takeover.open', {
        conversationId: 'c', clientRequestId: openReqId,
      });
      store.db.exec("INSERT INTO handoff_file_ops(conversation_id,kind,source) VALUES('c','remove','leftover.jsonl')");
      // Replaying open with the same clientRequestId is still blocked by router.guard.
      await expect(desk.client.call('browser.takeover.open', {
        conversationId: 'c', clientRequestId: openReqId,
      })).rejects.toMatchObject({ code: RpcErrorCode.fileChangesUnfinished });
      await expect(desk.client.call('browser.takeover.input', {
        conversationId: 'c', transferId: offer.transferId, input: { kind: 'frameAck', frameId: 1 }, clientRequestId: newRequestId(),
      })).rejects.toMatchObject({ code: RpcErrorCode.fileChangesUnfinished });
      await expect(desk.client.call('browser.takeover.done', {
        conversationId: 'c', transferId: offer.transferId, clientRequestId: newRequestId(),
      })).rejects.toMatchObject({ code: RpcErrorCode.fileChangesUnfinished });

      store.db.exec("DELETE FROM handoff_file_ops WHERE conversation_id='c'");
      await desk.client.call('browser.takeover.cancel', {
        transferId: offer.transferId, clientRequestId: newRequestId(),
      });
      declineLogin();
      await waiting;
    } finally {
      await phone.close();
      await desk.close();
    }
  }));
