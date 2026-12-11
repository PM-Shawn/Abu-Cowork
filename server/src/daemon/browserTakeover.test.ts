import { expect, it, vi } from 'vitest';
import type { LinkStream } from '@abu/link-native';
import { TransferRegistry } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import { BrowserLogins } from './browserLogins';
import { BrowserTakeover, TaskBrowserLogins } from './browserTakeover';
import type { WorkerProcess } from './workerProcess';
import * as workerProcess from './workerProcess';
import { join } from 'node:path';
import { createEventLog } from '../link/events';
import { RunService } from './runs';
import { LocalEnvDriver } from './testing/localEnvDriver';
import { createBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';

/** A run service on a 4 GiB server whose workers start and wait until the test settles them. */
async function waitingBrowserService(test: (fixture: {
  service: RunService;
  config: ReturnType<typeof createBrowserPermissionConfig>;
  workers: { handler: workerProcess.WorkerHandler; settings: ReturnType<typeof vi.fn>; started: Promise<void>; exit(): void }[];
  enqueue(conversationId: string): string;
  enterLogin(worker: workerProcess.WorkerHandler): Promise<unknown>;
  declineLogin(): void;
}) => Promise<void>) {
  vi.useFakeTimers();
  const fixture = testStore();
  const { store } = fixture;
  // Each environment, the one holding a waiting page included, reports 1 GiB in use.
  const driver = new LocalEnvDriver(join(fixture.dir.path, 'env'), 2 ** 30);
  const events = createEventLog(store);
  const config = createBrowserPermissionConfig();
  config.defaults.browse = 'ask';
  const workers: Parameters<typeof test>[0]['workers'] = [];
  const spawn = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(({ handler }) => {
    const done = Promise.withResolvers<number>();
    const started = Promise.withResolvers<void>();
    const settings = vi.fn();
    const exit = () => done.resolve(0);
    workers.push({ handler, settings, started: started.promise, exit });
    return { exited: done.promise, kill: async () => { exit(); return 0; }, running: () => true, stderr: () => '',
      request: async (method, params) => {
        if (method === 'worker.start') started.resolve();
        if (method === 'worker.settings') settings(structuredClone(params));
        return { ok: true };
      } };
  });
  const service = await RunService.start({ store, events: () => events, envDriver: driver, imageVersion: 'fixture',
    cpus: 2, totalMemoryBytes: 4 * 2 ** 30, workerPath: '', resourceDir: fixture.dir.path,
    settings: () => ({ revision: 1, settings: { language: 'en-US', browserPermissionConfigV2: structuredClone(config) } }),
    deviceTools: () => [], egress: () => { throw new Error('Unexpected network request'); } });
  try {
    await test({
      service, config, workers,
      enqueue(conversationId) {
        store.db.prepare(`INSERT INTO conversations (id,title,location,status,permission_mode,model,created_at,updated_at)
          VALUES (?,?,'cloud','idle','standard','{}',0,0)`).run(conversationId, conversationId);
        return service.enqueue({ conversationId, source: 'user', message: conversationId, hidden: false });
      },
      enterLogin: worker => worker.request('wait.enter', { kind: 'login', toolUseId: 'signin',
        detail: { site: 'shop.example', origin: 'https://shop.example', targetId: 'page' } }),
      declineLogin() {
        const approval = store.db.prepare("SELECT id,revision FROM approvals WHERE state='pending'").get()!;
        service.decideApproval({ approvalId: String(approval.id), revision: Number(approval.revision), allow: false, deviceId: null });
      },
    });
  } finally {
    await service.halt();
    spawn.mockRestore();
    fixture.dispose();
    vi.useRealTimers();
  }
}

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
