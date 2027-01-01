import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import { SIGN_IN_FAILURES, signInToolUseIds, WORKER_ERROR_CODES } from '@abu/protocol/worker';
import { externalInputDigest } from '../worker/externalOps';
import { createBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import openRequest from '../../../protocol/fixtures/v1/browserLogins.relogin.open.request.json';
import openResponse from '../../../protocol/fixtures/v1/browserLogins.relogin.open.response.json';
import inputRequest from '../../../protocol/fixtures/v1/browserLogins.relogin.input.request.json';
import inputResponse from '../../../protocol/fixtures/v1/browserLogins.relogin.input.response.json';
import doneRequest from '../../../protocol/fixtures/v1/browserLogins.relogin.done.request.json';
import doneResponse from '../../../protocol/fixtures/v1/browserLogins.relogin.done.response.json';
import { BROWSER_LOGIN_ENVIRONMENT_PREFIX, type EnvHandle } from '../env/driver';
import { MethodRouter, type MethodContext } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import type { Device } from '../store/devices';
import { testStore } from '../testing/fixtures';
import { BrowserLogins } from './browserLogins';
import {
  BrowserRelogin, registerBrowserReloginMethods, removeLeftoverSignInBrowsers,
  SIGN_IN_CLOSE_MS, SIGN_IN_CONNECT_MS, SIGN_IN_REMOVE_MS, SIGN_IN_SESSION_MS,
} from './browserRelogin';
import { registerBrowserTakeoverMethods } from './browserTakeover';
import type { ConnectorDriver } from './runConnectors';
import type { RunService } from './runs';
import * as workerProcess from './workerProcess';
import * as storeModule from '../store/store';

function cookie(domain: string, value: string) {
  return { name: 'session', domain, value, path: '/', expires: -1, secure: true, httpOnly: true, sameSite: 'Lax' as const };
}

const site = 'example.co.uk';
const origin = 'https://app.example.co.uk';
const other = 'other.test';
const expired = { cookies: [cookie('app.example.co.uk', 'expired')], origins: [] };
const signedIn = {
  cookies: [cookie('app.example.co.uk', 'signed-in'), cookie(other, 'seen-on-the-way')],
  origins: [{ origin, localStorage: [{ name: 'token', value: 'fresh' }] }],
};
const otherState = { cookies: [cookie(other, 'kept')], origins: [] };

const A = { deviceId: 'desktop-a', type: 'desktop' };
const B = { deviceId: 'desktop-b', type: 'desktop' };
const PHONE = { deviceId: 'phone', type: 'mobile' };

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
/** Waits until the browser has gone by what the test did; it closes nothing itself. */
async function gone() {
  for (let turn = 0; turn < 50 && relogin.active; turn++) await tick();
  expect(relogin.active).toBe(false);
}

interface FakeWorker {
  handler: workerProcess.WorkerHandler;
  calls: { method: string; params: Record<string, unknown> }[];
  alive: boolean;
  kills: number;
  /** Ends `worker.browser.signIn` as a worker does once its browser closed. */
  finish(): void;
  /** The process ends by itself. */
  crash(): void;
}

let fixture: ReturnType<typeof testStore>;
let logins: BrowserLogins;
let transfers: TransferRegistry;
let router: MethodRouter;
let relogin: BrowserRelogin;
let workers: FakeWorker[];
let log: string[];
let held: number;
let memory: boolean;
let synced: boolean;
let requestIds: number;
/** While set, the environment is not made until the test resolves it. */
let creating: ReturnType<typeof Promise.withResolvers<void>> | undefined;

/** While set, a creation that is cancelled fails and leaves its environment behind, as a container Docker could not remove. */
let leavesEnvironment: boolean;
/** The environments a failed creation left. */
let leftover: Set<string>;
/** While set, the driver cannot remove an environment. */
let removalFails: boolean;
/** While set, removing the environment does not return until the test resolves it. */
let destroying: ReturnType<typeof Promise.withResolvers<void>> | undefined;
/** While set, the folders of an environment cannot be made. */
let directoriesFail: Error | undefined;
/** While set, the environment cannot be made. */
let creationFails: Error | undefined;
/** While set, the worker's reading of the signed-in page waits for the test. */
let snapshotting: ReturnType<typeof Promise.withResolvers<void>> | undefined;
/** What the worker wrote to its error output. */
let workerOutput: string;
/** The control connection of the desktop whose requests `call` sends. */
let connection: AbortController;
/** While set, stands between the daemon and the worker it started. */
let spawned: ((worker: workerProcess.WorkerProcess) => workerProcess.WorkerProcess) | undefined;
let fatal: ReturnType<typeof vi.spyOn>;

const env = {
  destroy: async () => {
    log.push('destroy');
    await destroying?.promise;
  },
  cdp: () => { throw new Error('The fixture has no browser'); },
} as unknown as EnvHandle;
const driver: ConnectorDriver = {
  async withProbeDirectories(_dataDir, id, run) {
    if (directoriesFail) throw directoriesFail;
    log.push('directories:' + id.slice(0, BROWSER_LOGIN_ENVIRONMENT_PREFIX.length));
    try { return await run(); } finally { log.push('directories-removed'); }
  },
  async removeProbeDirectory(base, id) { log.push(`remove-directory:${base.split('/').at(-1)}/${id}`); },
  async create(id, options, signal) {
    log.push(`create:${options.imageKind}:${options.workspace.kind}:${id.slice(0, BROWSER_LOGIN_ENVIRONMENT_PREFIX.length)}`);
    if (creationFails) throw creationFails;
    if (creating) {
      const aborted = Promise.withResolvers<never>();
      signal!.addEventListener('abort', () => {
        if (leavesEnvironment) leftover.add(id);
        aborted.reject(leavesEnvironment ? new AggregateError([signal!.reason, new Error('Docker could not remove the container')]) : signal!.reason);
      }, { once: true });
      await Promise.race([creating.promise, aborted.promise]);
    }
    return env;
  },
  probeDirectories: dataDir => [join(dataDir, 'workspaces')],
  listEnvironments: async (_dataDir, prefix) => [...leftover, 'browser-login-left', 'connector-left', 'conversation-1'].filter(id => id.startsWith(prefix)),
  async remove(id) {
    log.push('remove:' + (leftover.has(id) ? 'browser-login-' : id));
    if (removalFails) throw new Error('Docker could not remove the container');
    leftover.delete(id);
  },
};

async function call<M extends keyof typeof methods>(method: M, device: { deviceId: string; type: string }, params: Record<string, unknown>) {
  const args = methods[method].params.parse({ clientRequestId: `00000000-0000-4000-8000-${String(++requestIds).padStart(12, '0')}`, ...params }) as never;
  router.check(method, args, device as Device);
  const after: Array<() => void> = [];
  const context = {
    device, session: { ended: connection.signal }, afterTransaction: (work: () => void) => { after.push(work); },
  } as unknown as MethodContext;
  try {
    context.prepared = await router.preparation(method)?.(args, context);
    return await router.get(method)!(args, context);
  } finally {
    for (const work of after) work();
  }
}

const open = async (device = A, target = site) =>
  await call('browserLogins.relogin.open', device, { site: target }) as { transferId: string; kind: 'screencast'; offset: number };

/** The desktop connects the screen it was offered; `frames` are what it received. */
function connectScreen(header: { transferId: string }, deviceId = A.deviceId) {
  const frames: Buffer[] = [];
  let accepted = false;
  const stream = {
    read: async () => Buffer.from(JSON.stringify({ transferId: header.transferId, kind: 'screencast', offset: 0 }) + '\n'),
    write: async (bytes: Uint8Array) => { frames.push(Buffer.from(bytes)); },
    finish: async () => {},
  };
  const serving = transfers.serve({ acceptBi: async () => {
    if (accepted) throw new Error('Fixture bulk connection closed');
    accepted = true;
    return stream as never;
  }, close: () => {} }, deviceId, () => {});
  const ended = serving.then(() => 'finished', (error: Error) => error.message);
  return { frames, ended };
}

/** The worker's page waits for the person, as `takeover.wait` reports it. */
const enterWait = (worker: FakeWorker, kind = 'login') => worker.handler.request('wait.enter', {
  kind, toolUseId: ids().open, detail: { site, origin, targetId: 'page' },
});

/** The two tool calls of the open browser's worker. */
const ids = () => signInToolUseIds(relogin['session']!.id);
/** The approval a worker looks up for `create_tab` on a site whose pages ask first, as `authorizeCall` names it. */
const openApproval = () => ids().open + ':' + externalInputDigest({
  name: 'abu-browser__create_tab', input: { url: origin + '/' }, origin, targetOrigin: origin, origins: {}, files: [],
});

/** A sign-in on `site` the website no longer accepts, beside a valid one on another site. */
function seed() {
  const saved = logins.beginTakeover(site)(expired, [origin])!;
  logins.beginTakeover(other)(otherState, ['https://' + other]);
  fixture.clock.advance(60_000);
  logins.invalidate(site, saved.ref);
  fixture.clock.advance(60_000);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  fixture = testStore();
  logins = new BrowserLogins(fixture.store);
  transfers = new TransferRegistry(fixture.clock);
  router = new MethodRouter();
  workers = [];
  log = [];
  held = 0;
  memory = true;
  synced = true;
  requestIds = 0;
  creating = undefined;
  leavesEnvironment = false;
  leftover = new Set();
  removalFails = false;
  destroying = undefined;
  directoriesFail = undefined;
  creationFails = undefined;
  snapshotting = undefined;
  workerOutput = '';
  spawned = undefined;
  connection = new AbortController();
  vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(({ handler }) => {
    const exited = Promise.withResolvers<number>();
    // The requests a worker answers late: its sign-in and the screen it serves.
    const open = new Map<string, ReturnType<typeof Promise.withResolvers<{ ok: true }>>>();
    const exit = () => {
      worker.alive = false;
      for (const [method, reply] of open) reply.reject(new Error(`The worker exited before answering ${method}`));
      open.clear();
      exited.resolve(137);
    };
    const worker: FakeWorker = {
      handler, calls: [], alive: true, kills: 0, crash: exit,
      finish: () => open.get('worker.browser.signIn')!.resolve({ ok: true }),
    };
    workers.push(worker);
    return (spawned ?? (made => made))({
      exited: exited.promise, running: () => worker.alive, stderr: () => workerOutput, notify: () => {},
      async kill() {
        worker.kills++;
        exit();
        return 137;
      },
      async request(method, params) {
        if (!worker.alive) throw new Error(`The worker exited before ${method}`);
        worker.calls.push({ method, params: structuredClone(params) });
        if (method === 'worker.browser.signIn' || method === 'worker.browser.serve') {
          const reply = Promise.withResolvers<{ ok: true }>();
          open.set(method, reply);
          return reply.promise;
        }
        if (method === 'worker.browser.close') open.get('worker.browser.serve')!.resolve({ ok: true });
        if (method === 'worker.browser.snapshot') {
          if (snapshotting) {
            const reply = Promise.withResolvers<{ ok: true }>();
            open.set(method, reply);
            void snapshotting.promise.then(() => reply.resolve({ ok: true }));
            await reply.promise;
          }
          return { state: signedIn, visitedOrigins: [origin] };
        }
        return { ok: true };
      },
    });
  });
  relogin = new BrowserRelogin({
    store: fixture.store, logins, select: async () => driver, imageVersion: 'fixture', totalMemoryBytes: 8 * 2 ** 30,
    workerPath: '/fixture/worker.mjs', resourceDir: fixture.dir.path,
    settings: () => synced ? { revision: 7, settings: {
      language: 'zh-CN', browserPermissionConfigV2: createBrowserPermissionConfig(),
      providers: [{ id: 'model', apiKey: 'model-secret-marker' }],
    } } : undefined,
    // The places and the memory themselves are the run service's; `browserTakeover.test.ts` holds those cases.
    admit: async () => {
      if (!memory) return undefined;
      held++;
      return () => { held--; };
    },
  });
  fatal = vi.spyOn(storeModule, 'fatal').mockImplementation(() => {});
  registerBrowserReloginMethods(router, relogin, transfers);
  registerBrowserTakeoverMethods(router, () => ({ store: fixture.store }) as unknown as RunService, transfers);
  seed();
});

afterEach(async () => {
  destroying?.resolve();
  snapshotting?.resolve();
  await relogin.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
  fixture.dispose();
});

describe('who may open a sign-in browser, and on what', () => {
  it('answers a paired desktop only', async () => {
    await expect(open(PHONE)).rejects.toMatchObject({ code: RpcErrorCode.invalidRequest });
    await expect(call('browserLogins.relogin.input', PHONE, { transferId: 'screen', input: { kind: 'frameAck', frameId: 1 } }))
      .rejects.toMatchObject({ code: RpcErrorCode.invalidRequest });
    await expect(call('browserLogins.relogin.done', PHONE, { transferId: 'screen' })).rejects.toMatchObject({ code: RpcErrorCode.invalidRequest });
    expect(relogin.active).toBe(false);
    expect(log).toEqual([]);
  });

  it('opens a site of the saved logins and no other address', async () => {
    await expect(open(A, 'attacker.test')).rejects.toMatchObject({ code: RpcErrorCode.notFound });
    // The schema takes a host name; an address with a path or a scheme is no site key.
    for (const target of ['https://attacker.test/', 'example.co.uk/steal', 'example.co.uk:8443', '']) {
      expect(methods['browserLogins.relogin.open'].params.safeParse({ ...openRequest.params, site: target }).success).toBe(false);
    }
    expect(held).toBe(0);
    expect(relogin.active).toBe(false);
    expect(log).toEqual([]);

    const header = await open();
    await tick();
    // The address comes from the entry: the origin its sign-in passed through, on the site asked for.
    expect(workers[0].calls.at(-1)).toEqual({ method: 'worker.browser.signIn', params: {
      sessionId: expect.stringMatching(/^browser-login-[0-9a-f-]{36}$/), url: origin + '/',
    } });
    expect(methods['browserLogins.relogin.open'].result.parse(header)).toMatchObject({ kind: openResponse.result.kind, offset: 0 });
  });

  it('opens nothing before a desktop synced its website permissions', async () => {
    synced = false;
    await expect(open()).rejects.toMatchObject({ code: RpcErrorCode.invalidRequest });
    expect(held).toBe(0);
    expect(log).toEqual([]);
  });

  it('gives the worker the website permissions and the language, and no model service', async () => {
    await open();
    await tick();
    expect(workers[0].calls[0]).toEqual({ method: 'worker.settings', params: { revision: 1, settings: {
      language: 'zh-CN', browserPermissionConfigV2: createBrowserPermissionConfig(), providers: [],
    } } });
    expect(JSON.stringify(workers[0].calls)).not.toContain('model-secret-marker');
  });
});

describe('limits', () => {
  it('keeps one sign-in browser at a time, in an environment made from the task image', async () => {
    const header = await open();
    await expect(open()).rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
    await expect(open(B)).rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
    await tick();
    expect(held).toBe(1);
    expect(workers).toHaveLength(1);
    expect(log).toEqual(['directories:browser-login-', 'create:task:empty:browser-login-']);
    expect(transfers.has(header.transferId)).toBe(true);
  });

  it('holds the one place while a request waits for memory', async () => {
    const waiting = Promise.withResolvers<(() => void) | undefined>();
    const slow = new BrowserRelogin({ ...relogin['options'], admit: () => waiting.promise });
    const first = slow.admit(site, connection.signal);
    await expect(slow.admit(site, connection.signal)).rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
    waiting.resolve(() => {});
    (await first).releaseUnused();
    (await slow.admit(site, connection.signal)).releaseUnused();
  });

  it('opens no browser the server has no memory for, and opens one once it has', async () => {
    memory = false;
    await expect(open()).rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
    expect(relogin.active).toBe(false);
    expect(log).toEqual([]);
    memory = true;
    await open();
    expect(held).toBe(1);
  });

  it('closes a browser whose screen the desktop never connected', async () => {
    const header = await open();
    await tick();
    vi.advanceTimersByTime(SIGN_IN_CONNECT_MS - 1);
    expect(relogin.active).toBe(true);
    vi.advanceTimersByTime(1);
    await gone();
    expect(workers[0].kills).toBeGreaterThan(0);
    expect(log).toEqual(['directories:browser-login-', 'create:task:empty:browser-login-', 'destroy', 'directories-removed']);
    expect(transfers.has(header.transferId)).toBe(false);
    expect(held).toBe(0);
  });

  it('closes a browser the person keeps open past its longest life, and saves nothing', async () => {
    const header = await open();
    await tick();
    const screen = connectScreen(header);
    const waited = enterWait(workers[0]).then(() => 'resumed', (error: Error) => error.message);
    await tick();
    await workers[0].handler.request('browser.frame', { transferId: header.transferId, data: Buffer.from('frame-1').toString('base64') });
    await call('browserLogins.relogin.input', A, { transferId: header.transferId, input: { kind: 'frameAck', frameId: 1 } });
    vi.advanceTimersByTime(SIGN_IN_SESSION_MS - 1);
    expect(relogin.active).toBe(true);
    vi.advanceTimersByTime(1);
    await gone();
    expect(await waited).toBe('Browser wait interrupted');
    expect(await screen.ended).not.toBe('finished');
    await expect(call('browserLogins.relogin.done', A, { transferId: header.transferId })).rejects.toMatchObject({ code: RpcErrorCode.notFound });
    expect(logins.list().items.find(item => item.site === site)?.invalidAt).toBeDefined();
    expect(log.slice(-2)).toEqual(['destroy', 'directories-removed']);
    expect(held).toBe(0);
  });
});

describe('the ways a sign-in browser closes', () => {
  /** A browser whose screen desktop A watches and has confirmed. */
  async function shown() {
    const header = await open();
    await tick();
    const screen = connectScreen(header);
    const waited = enterWait(workers[0]).then(() => 'resumed', (error: Error) => error.message);
    await tick();
    await workers[0].handler.request('browser.frame', { transferId: header.transferId, data: Buffer.from('frame-1').toString('base64') });
    await call('browserLogins.relogin.input', A, { transferId: header.transferId, input: { kind: 'frameAck', frameId: 1 } });
    return { header, screen, waited };
  }

  async function expectClosedUnsaved(header: { transferId: string }, waited: Promise<string>) {
    await gone();
    expect(await waited).toBe('Browser wait interrupted');
    expect(workers[0].kills).toBeGreaterThan(0);
    expect(workers[0].alive).toBe(false);
    expect(log.slice(-2)).toEqual(['destroy', 'directories-removed']);
    expect(transfers.has(header.transferId)).toBe(false);
    expect(held).toBe(0);
    expect(relogin.active).toBe(false);
    const entry = logins.list().items.find(item => item.site === site)!;
    expect(entry.invalidAt).toBeDefined();
    expect(workers[0].calls.some(({ method }) => method === 'worker.browser.snapshot')).toBe(false);
  }

  it('closes without saving when the desktop withdraws the screen, and can be opened again at once', async () => {
    const { header, waited } = await shown();
    await expect(call('browser.takeover.cancel', B, { transferId: header.transferId })).rejects.toMatchObject({ code: RpcErrorCode.invalidRequest });
    expect(relogin.active).toBe(true);
    expect(await call('browser.takeover.cancel', A, { transferId: header.transferId })).toEqual({ ok: true });
    // The next request waits until the environment of the one that is closing is gone.
    const reopened = await open();
    expect(await waited).toBe('Browser wait interrupted');
    expect(reopened.transferId).not.toBe(header.transferId);
    expect(transfers.has(header.transferId)).toBe(false);
    expect(workers[0].alive).toBe(false);
    await tick();
    expect(log).toEqual([
      'directories:browser-login-', 'create:task:empty:browser-login-', 'destroy', 'directories-removed',
      'directories:browser-login-', 'create:task:empty:browser-login-',
    ]);
    expect(workers).toHaveLength(2);
    expect(held).toBe(1);
    expect(logins.list().items.find(item => item.site === site)?.invalidAt).toBeDefined();
  });

  it('closes without saving when the screen is withdrawn', async () => {
    const { header, waited } = await shown();
    await call('browser.takeover.cancel', A, { transferId: header.transferId });
    await expectClosedUnsaved(header, waited);
  });

  it('closes when the desktop that watches it is removed', async () => {
    const { header, waited } = await shown();
    transfers.revoke(A.deviceId);
    await expectClosedUnsaved(header, waited);
  });

  it('closes when the desktop loses its connection', async () => {
    const closed = Promise.withResolvers<{ code: number; reason: string } | null>();
    const header = await open();
    await tick();
    const stream = {
      read: async () => Buffer.from(JSON.stringify({ transferId: header.transferId, kind: 'screencast', offset: 0 }) + '\n'),
      write: async () => {}, finish: async () => {},
    };
    let accepted = false;
    const serving = transfers.serve({ acceptBi: async () => {
      if (accepted) throw new Error('Fixture bulk connection closed');
      accepted = true;
      return stream as never;
    }, close: () => {}, closed: () => closed.promise }, A.deviceId, () => {});
    const ended = serving.then(() => 'finished', (error: Error) => error.message);
    const waited = enterWait(workers[0]).then(() => 'resumed', (error: Error) => error.message);
    await tick();
    closed.resolve({ code: 0, reason: 'closed' });
    await tick();
    await expectClosedUnsaved(header, waited);
    expect(await ended).not.toBe('finished');
  });

  it('closes when the server stops, and opens no other', async () => {
    const { header, waited } = await shown();
    await relogin.stop();
    await expectClosedUnsaved(header, waited);
    await expect(open()).rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
  });

  it('closes when the site is cleared from the list, and brings no entry back', async () => {
    const { header, waited } = await shown();
    logins.delete(site);
    relogin.siteCleared(site);
    await gone();
    expect(await waited).toBe('Browser wait interrupted');
    expect(transfers.has(header.transferId)).toBe(false);
    expect(logins.list().items.map(item => item.site)).toEqual([other]);
    expect(held).toBe(0);
  });

  it('writes nothing when the site was cleared while the person pressed 「完成了」', async () => {
    const { header, waited } = await shown();
    // The entry left the list and the browser has not heard of it yet.
    logins.delete(site);
    await expect(call('browserLogins.relogin.done', A, { transferId: header.transferId })).rejects.toMatchObject({ code: RpcErrorCode.notFound });
    expect(logins.list().items.map(item => item.site)).toEqual([other]);
    await gone();
    expect(await waited).toBe('Browser wait interrupted');
    expect(log.slice(-2)).toEqual(['destroy', 'directories-removed']);
    expect(held).toBe(0);
  });

  it('stops making the environment when the browser is closed meanwhile', async () => {
    creating = Promise.withResolvers<void>();
    const header = await open();
    await tick();
    expect(log).toEqual(['directories:browser-login-', 'create:task:empty:browser-login-']);
    await call('browser.takeover.cancel', A, { transferId: header.transferId });
    await gone();
    expect(workers).toHaveLength(0);
    expect(log).toEqual(['directories:browser-login-', 'create:task:empty:browser-login-', 'directories-removed']);
    expect(held).toBe(0);
  });

  it('removes the environment a cancelled creation left behind, and gives its place back', async () => {
    creating = Promise.withResolvers<void>();
    leavesEnvironment = true;
    const header = await open();
    await tick();
    await call('browser.takeover.cancel', A, { transferId: header.transferId });
    await gone();
    expect(log).toEqual(['directories:browser-login-', 'create:task:empty:browser-login-', 'remove:browser-login-', 'directories-removed']);
    expect(leftover.size).toBe(0);
    expect(held).toBe(0);
    expect(fatal).not.toHaveBeenCalled();
  });

  it('keeps the place and stops the daemon when the environment a cancelled creation left cannot be removed', async () => {
    creating = Promise.withResolvers<void>();
    leavesEnvironment = true;
    removalFails = true;
    const header = await open();
    await tick();
    await call('browser.takeover.cancel', A, { transferId: header.transferId });
    for (let turn = 0; turn < 50 && !fatal.mock.calls.length; turn++) await tick();
    expect(fatal).toHaveBeenCalledTimes(1);
    expect(fatal.mock.calls[0][0]).toMatchObject({ message: 'Docker could not remove the container' });
    expect(log).toEqual(['directories:browser-login-', 'create:task:empty:browser-login-', 'remove:browser-login-', 'directories-removed']);
    // The environment is still there: its memory is not given to a task or to another sign-in.
    expect(leftover.size).toBe(1);
    expect(held).toBe(1);
    await expect(open()).rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
    expect(held).toBe(1);
  });

  it('closes a browser whose worker stops by itself, and writes nothing of what the worker wrote', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { header, waited } = await shown();
    workerOutput = `[browser] Closed a window that no action of the task opened ${origin}\nError: net::ERR_ABORTED at ${origin}/login?next=inbox\n`;
    workers[0].crash();
    await tick();
    await expectClosedUnsaved(header, waited);
    expect(error.mock.calls).toEqual([
      [expect.stringMatching(/^\[browser-login\] the worker of sign-in browser browser-login-[0-9a-f-]{36} exited by itself \(137\)$/)],
      [expect.stringMatching(/^\[browser-login\] sign-in browser browser-login-[0-9a-f-]{36} failed: Error$/)],
    ]);
  });

  it('ends the browser whose folders cannot be made, gives its place back and goes on serving', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    directoriesFail = Object.assign(new Error(`ENOSPC: no space left on device, mkdir '${fixture.store.dataDir}/workspaces'`), { code: 'ENOSPC' });
    const header = await open();
    await gone();
    // No environment was made, so none could be left: the daemon goes on.
    expect(fatal).not.toHaveBeenCalled();
    expect(log).toEqual([]);
    expect(workers).toHaveLength(0);
    expect(transfers.has(header.transferId)).toBe(false);
    expect(held).toBe(0);
    expect(error.mock.calls).toEqual([[expect.stringMatching(/^\[browser-login\] sign-in browser browser-login-[0-9a-f-]{36} failed: Error$/)]]);
    directoriesFail = undefined;
    await open();
    expect(held).toBe(1);
  });

  it('writes the type of a failure that is no kind of sign-in failure, and nothing the failure says', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    creationFails = new TypeError(`The image of ${origin}/login could not be started`);
    await open();
    await gone();
    expect(error.mock.calls).toEqual([[expect.stringMatching(/^\[browser-login\] sign-in browser browser-login-[0-9a-f-]{36} failed: TypeError$/)]]);
    expect(held).toBe(0);
    expect(fatal).not.toHaveBeenCalled();
  });

  it('writes the kind of sign-in failure its worker names, and nothing else the worker wrote', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    spawned = worker => ({
      ...worker,
      request: async (method, params) => {
        if (method !== 'worker.browser.signIn') return worker.request(method, params);
        workerOutput = `[browser] Dismissed a dialog whose source frame could not be confirmed ${origin}\n`;
        throw new Error(`worker.browser.signIn was refused: ${SIGN_IN_FAILURES.notOpened}`);
      },
    });
    await open();
    await gone();
    expect(error.mock.calls).toEqual([
      [expect.stringMatching(/^\[browser-login\] sign-in browser browser-login-[0-9a-f-]{36} failed: The sign-in page did not open$/)],
    ]);
    expect(held).toBe(0);
  });

  it('closes a browser whose desktop lost its connection before it connected the screen', async () => {
    const header = await open();
    await tick();
    expect(workers[0].alive).toBe(true);
    connection.abort();
    await gone();
    expect(workers[0].alive).toBe(false);
    expect(log).toEqual(['directories:browser-login-', 'create:task:empty:browser-login-', 'destroy', 'directories-removed']);
    expect(transfers.has(header.transferId)).toBe(false);
    expect(held).toBe(0);
  });

  /** A browser that was closed and whose environment is not gone yet, and a request that waits for its place. */
  async function waitingForPlace() {
    destroying = Promise.withResolvers<void>();
    const first = await open();
    await tick();
    await call('browser.takeover.cancel', A, { transferId: first.transferId });
    for (let turn = 0; turn < 50 && log.at(-1) !== 'destroy'; turn++) await tick();
    expect(log.at(-1)).toBe('destroy');
    const next = open().then(header => header.transferId, (error: { code: number }) => error.code);
    await tick();
    return { next };
  }

  it('answers the request that waits for the place of a closing browser at once when the server stops', async () => {
    const { next } = await waitingForPlace();
    const stopping = relogin.stop();
    expect(await next).toBe(RpcErrorCode.requestConflict);
    destroying!.resolve();
    await stopping;
    expect(workers).toHaveLength(1);
    expect(held).toBe(0);
  });

  it('opens no browser for a request whose desktop lost its connection while it waited for the place', async () => {
    const { next } = await waitingForPlace();
    connection.abort();
    expect(await next).toBe(RpcErrorCode.requestConflict);
    destroying!.resolve();
    await gone();
    expect(workers).toHaveLength(1);
    expect(held).toBe(0);
  });
});

describe('「完成了」', () => {
  it('saves the sign-in to the same entry and no other, then closes the browser', async () => {
    const before = logins.list().items;
    expect(before).toEqual([
      { site, updatedAt: fixture.clock() - 120_000, invalidAt: fixture.clock() - 60_000 },
      { site: other, updatedAt: fixture.clock() - 120_000 },
    ]);
    const header = await open();
    await tick();
    const screen = connectScreen(header);
    const waited = enterWait(workers[0]);
    await tick();
    const waitingCall = ids().open;
    expect(workers[0].calls.slice(-2).map(({ method, params }) => [method, params])).toEqual([
      ['worker.browser.open', { toolUseId: waitingCall, transferId: header.transferId }],
      ['worker.browser.serve', { toolUseId: waitingCall, transferId: header.transferId }],
    ]);

    await workers[0].handler.request('browser.frame', { transferId: header.transferId, data: Buffer.from('frame-1').toString('base64') });
    expect(screen.frames.map(String)).toEqual(['frame-1']);

    // Before the screen is confirmed nothing can be saved; another desktop reaches neither the page nor the entry.
    await expect(call('browserLogins.relogin.done', A, { transferId: header.transferId })).rejects.toMatchObject({ code: RpcErrorCode.invalidRequest });
    const frameAck = { kind: 'frameAck', frameId: 1 };
    await expect(call('browserLogins.relogin.input', B, { transferId: header.transferId, input: frameAck })).rejects.toMatchObject({ code: RpcErrorCode.invalidRequest });
    await expect(call('browserLogins.relogin.input', A, { transferId: 'another-screen', input: frameAck })).rejects.toMatchObject({ code: RpcErrorCode.notFound });
    expect(await call('browserLogins.relogin.input', A, { transferId: header.transferId, input: frameAck })).toEqual(inputResponse.result);
    const typed = { ...inputRequest.params.input };
    expect(await call('browserLogins.relogin.input', A, { transferId: header.transferId, input: typed })).toEqual(inputResponse.result);
    expect(workers[0].calls.at(-1)).toEqual({ method: 'worker.browser.input', params: {
      toolUseId: waitingCall, transferId: header.transferId, input: typed,
    } });
    await expect(call('browserLogins.relogin.done', B, { transferId: header.transferId })).rejects.toMatchObject({ code: RpcErrorCode.invalidRequest });
    expect(logins.list().items).toEqual(before);

    fixture.clock.advance(5_000);
    expect(methods['browserLogins.relogin.done'].params.safeParse({ ...doneRequest.params, transferId: header.transferId }).success).toBe(true);
    expect(await call('browserLogins.relogin.done', A, { transferId: header.transferId })).toEqual(doneResponse.result);
    expect(logins.list().items).toEqual([{ site, updatedAt: fixture.clock() }, before[1]]);
    // Only what the site's own pages hold is kept; the cookie of the other site seen on the way is left out.
    expect(logins.load(site)?.state).toEqual({ cookies: [signedIn.cookies[0]], origins: signedIn.origins });
    expect(logins.load(other)?.state).toEqual(otherState);

    expect(await waited).toEqual({ ok: true });
    expect(await screen.ended).toBe('Fixture bulk connection closed');
    expect(await workers[0].handler.request('approvals.lookup', { toolUseId: waitingCall })).toEqual({ decision: 'allow' });
    expect(await workers[0].handler.request('approvals.lookup', { toolUseId: ids().page })).toBeNull();
    // The closing browser renews the entry it wrote, and that one alone.
    const renewed = { cookies: [cookie('app.example.co.uk', 'renewed'), cookie(other, 'changed')], origins: signedIn.origins };
    await workers[0].handler.request('browser.login.refresh', { sites: [site, other], state: renewed });
    expect(logins.load(site)?.state.cookies).toEqual([renewed.cookies[0]]);
    expect(logins.load(other)?.state).toEqual(otherState);

    workers[0].finish();
    await gone();
    expect(log).toEqual(['directories:browser-login-', 'create:task:empty:browser-login-', 'destroy', 'directories-removed']);
    expect(workers[0].alive).toBe(false);
    expect(held).toBe(0);
    expect(relogin.active).toBe(false);
  });

  it('closes a browser that does not close by itself after the sign-in was saved', async () => {
    const header = await open();
    await tick();
    connectScreen(header);
    void enterWait(workers[0]);
    await tick();
    await workers[0].handler.request('browser.frame', { transferId: header.transferId, data: Buffer.from('frame-1').toString('base64') });
    await call('browserLogins.relogin.input', A, { transferId: header.transferId, input: { kind: 'frameAck', frameId: 1 } });
    await call('browserLogins.relogin.done', A, { transferId: header.transferId });
    await tick();
    expect(relogin.active).toBe(true);
    vi.advanceTimersByTime(SIGN_IN_CLOSE_MS);
    await gone();
    expect(workers[0].kills).toBeGreaterThan(0);
    expect(log.slice(-2)).toEqual(['destroy', 'directories-removed']);
    expect(logins.list().items.find(item => item.site === site)?.invalidAt).toBeUndefined();
    expect(held).toBe(0);
  });

  /** A browser whose sign-in was just saved; its worker has not finished closing it. */
  async function saved() {
    const header = await open();
    await tick();
    connectScreen(header);
    void enterWait(workers[0]);
    await tick();
    await workers[0].handler.request('browser.frame', { transferId: header.transferId, data: Buffer.from('frame-1').toString('base64') });
    await call('browserLogins.relogin.input', A, { transferId: header.transferId, input: { kind: 'frameAck', frameId: 1 } });
    await call('browserLogins.relogin.done', A, { transferId: header.transferId });
    await tick();
    return header;
  }

  it('counts a browser\'s longest life from its request, the wait for the place included', async () => {
    await saved();
    const next = open();
    await tick();
    vi.advanceTimersByTime(25_000);
    workers[0].finish();
    const header = await next;
    await tick();
    connectScreen(header);
    await tick();
    expect(workers).toHaveLength(2);
    vi.advanceTimersByTime(SIGN_IN_SESSION_MS - 25_000 - 1);
    await tick();
    expect(relogin.active).toBe(true);
    expect(workers[1].alive).toBe(true);
    vi.advanceTimersByTime(1);
    await gone();
    expect(workers[1].alive).toBe(false);
    expect(held).toBe(0);
  });

  it('keeps the place of a browser whose environment is slow to go, answers the request that waits too long, and frees the place when the environment has gone', async () => {
    destroying = Promise.withResolvers<void>();
    await saved();
    workers[0].finish();
    await tick();
    expect(log.at(-1)).toBe('destroy');
    const next = open().then(header => header.transferId, (error: { code: number }) => error.code);
    await tick();
    // The request that waits for the place is answered when its own wait is over.
    vi.advanceTimersByTime(SIGN_IN_CLOSE_MS + SIGN_IN_REMOVE_MS - 1);
    await tick();
    expect(held).toBe(1);
    vi.advanceTimersByTime(1);
    expect(await next).toBe(RpcErrorCode.requestConflict);
    // A removal that is slow is no failed removal: the daemon goes on, and the place stays taken meanwhile.
    vi.advanceTimersByTime(10 * 60_000);
    await tick();
    expect(fatal).not.toHaveBeenCalled();
    expect(relogin.active).toBe(true);
    expect(held).toBe(1);

    // The environment goes at last: its place is free, and the request that was waiting for it opens its browser.
    const later = open();
    await tick();
    expect(workers).toHaveLength(1);
    destroying.resolve();
    destroying = undefined;
    const header = await later;
    await tick();
    expect(log).toEqual([
      'directories:browser-login-', 'create:task:empty:browser-login-', 'destroy', 'directories-removed',
      'directories:browser-login-', 'create:task:empty:browser-login-',
    ]);
    expect(workers).toHaveLength(2);
    expect(held).toBe(1);
    expect(transfers.has(header.transferId)).toBe(true);
    expect(fatal).not.toHaveBeenCalled();
  });

  it('writes nothing over a sign-in another takeover saved to the entry meanwhile', async () => {
    const header = await open();
    await tick();
    connectScreen(header);
    const waited = enterWait(workers[0]).then(() => 'resumed', (error: Error) => error.message);
    await tick();
    await workers[0].handler.request('browser.frame', { transferId: header.transferId, data: Buffer.from('frame-1').toString('base64') });
    await call('browserLogins.relogin.input', A, { transferId: header.transferId, input: { kind: 'frameAck', frameId: 1 } });
    // A task waiting on the same site was signed in by its own takeover.
    const byTask = { cookies: [cookie('app.example.co.uk', 'signed-in-by-the-task')], origins: [] };
    fixture.clock.advance(1_000);
    logins.beginTakeover(site)(byTask, [origin]);
    const entry = logins.list().items.find(item => item.site === site);

    await expect(call('browserLogins.relogin.done', A, { transferId: header.transferId })).rejects.toMatchObject({ code: RpcErrorCode.notFound });
    expect(logins.load(site)?.state).toEqual(byTask);
    expect(logins.list().items.find(item => item.site === site)).toEqual(entry);
    await gone();
    expect(await waited).toBe('Browser wait interrupted');
    expect(held).toBe(0);
  });

  it('answers 「完成了」 with not found when the site is cleared while the signed-in page is being read', async () => {
    // As the daemon wires the two: an entry that was removed closes the browser signing in to it.
    logins.onDeleted = cleared => relogin.siteCleared(cleared);
    const header = await open();
    await tick();
    connectScreen(header);
    const waited = enterWait(workers[0]).then(() => 'resumed', (error: Error) => error.message);
    await tick();
    await workers[0].handler.request('browser.frame', { transferId: header.transferId, data: Buffer.from('frame-1').toString('base64') });
    await call('browserLogins.relogin.input', A, { transferId: header.transferId, input: { kind: 'frameAck', frameId: 1 } });
    snapshotting = Promise.withResolvers<void>();
    const done = call('browserLogins.relogin.done', A, { transferId: header.transferId })
      .then(() => 'saved', (error: { code?: number }) => error.code);
    for (let turn = 0; turn < 50 && workers[0].calls.at(-1)?.method !== 'worker.browser.snapshot'; turn++) await tick();
    expect(workers[0].calls.at(-1)?.method).toBe('worker.browser.snapshot');
    // Another desktop clears the site while the worker reads the page.
    logins.delete(site);
    expect(await done).toBe(RpcErrorCode.notFound);
    expect(logins.list().items.map(item => item.site)).toEqual([other]);
    await gone();
    expect(await waited).toBe('Browser wait interrupted');
    expect(held).toBe(0);
  });

  it('opens the next browser once the one that saved its sign-in is gone', async () => {
    const header = await open();
    await tick();
    connectScreen(header);
    void enterWait(workers[0]);
    await tick();
    await workers[0].handler.request('browser.frame', { transferId: header.transferId, data: Buffer.from('frame-1').toString('base64') });
    await call('browserLogins.relogin.input', A, { transferId: header.transferId, input: { kind: 'frameAck', frameId: 1 } });
    await call('browserLogins.relogin.done', A, { transferId: header.transferId });
    await tick();

    // The saved browser is still closing: the next request waits for its environment and is not refused.
    const next = open().then(reopened => reopened.transferId, (error: { code: number }) => error.code);
    await tick();
    expect(workers).toHaveLength(1);
    expect(log).toEqual(['directories:browser-login-', 'create:task:empty:browser-login-']);
    workers[0].finish();
    expect(await next).toEqual(expect.any(String));
    expect(await next).not.toBe(header.transferId);
    await tick();
    expect(log).toEqual([
      'directories:browser-login-', 'create:task:empty:browser-login-', 'destroy', 'directories-removed',
      'directories:browser-login-', 'create:task:empty:browser-login-',
    ]);
    expect(held).toBe(1);
  });
});

describe('what a sign-in worker may ask the daemon', () => {
  it('refuses every request that belongs to a task', async () => {
    await open();
    await tick();
    const { handler } = workers[0];
    for (const method of ['env.exec', 'env.fetch', 'env.job.start', 'env.job.read', 'env.job.stop', 'state.load', 'state.save',
      'questions.lookup', 'localStep.invoke', 'connector.call', 'goal.manage', 'run.settled', 'browser.login.invalidate'] as const) {
      await expect(handler.request(method, {}), method).rejects.toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
    }
    await expect(handler.request('approvals.lookup', { toolUseId: 'another-call' })).rejects.toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
    await expect(handler.request('approvals.lookup', { toolUseId: ids().open, device: { deviceId: 'd', tool: 't', argsSha256: 'a' } }))
      .rejects.toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
    await expect(handler.request('ops.begin', { toolUseId: 'another-call', toolName: 'abu-browser__create_tab' })).rejects.toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
    await expect(handler.request('ops.lookup', { toolUseId: 'another-call', toolName: 'abu-browser__create_tab' })).rejects.toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
    await expect(handler.request('ops.complete', { opId: 'another-op' })).rejects.toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
    await expect(handler.request('wait.enter', { kind: 'approval', toolUseId: ids().open, detail: {} }))
      .rejects.toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
    await expect(handler.request('wait.enter', { kind: 'login', toolUseId: 'another-call', detail: {} }))
      .rejects.toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
    expect(relogin.active).toBe(true);
  });

  it('hands the page to the person once', async () => {
    await open();
    await tick();
    void enterWait(workers[0]).then(undefined, () => {});
    await tick();
    await expect(enterWait(workers[0], 'verification')).rejects.toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
  });

  it('lets no saved sign-in into the browser and writes none before 「完成了」', async () => {
    await open();
    await tick();
    const { handler } = workers[0];
    expect(await handler.request('browser.login.load', { url: 'https://' + other })).toEqual({ site: other });
    expect(await handler.request('browser.login.load', { url: origin })).toEqual({ site });
    await handler.request('browser.login.refresh', { sites: [site, other], state: signedIn });
    expect(logins.load(other)?.state).toEqual(otherState);
    expect(logins.list().items.find(item => item.site === site)?.invalidAt).toBeDefined();
    expect(await handler.request('approvals.lookup', { toolUseId: ids().open })).toBeNull();
    expect(await handler.request('approvals.lookup', { toolUseId: ids().page })).toBeNull();
  });

  it('approves the two calls of this sign-in and no other: opening the entry\'s address, then handing that page over', async () => {
    await open();
    await tick();
    const { handler } = workers[0];
    const denied = { code: WORKER_ERROR_CODES.requestDenied };
    const digest = 'a'.repeat(64);
    const lookup = (toolUseId: string) => handler.request('approvals.lookup', { toolUseId });
    const begin = (toolUseId: string, toolName: string) => handler.request('ops.begin', { toolUseId, toolName, inputDigest: digest, userText: toolName });

    // Pressing 「重新登录」 approves opening this address with `create_tab`; a call with other arguments is not that call.
    expect(await lookup(openApproval())).toEqual({ decision: 'allow' });
    for (const other of [`${ids().open}:${digest}`, 'sign-in:' + digest, `${signInToolUseIds('browser-login-other').open}:${openApproval().split(':')[1]}`,
      openApproval() + 'a', `${ids().open}/x:${digest}`]) {
      await expect(lookup(other), other).rejects.toMatchObject(denied);
    }
    // The page is handed over only after it was opened.
    await expect(lookup(`${ids().page}:${digest}`)).rejects.toMatchObject(denied);
    await expect(handler.request('wait.enter', { kind: 'login', toolUseId: ids().page, detail: {} })).rejects.toMatchObject(denied);

    for (const [toolUseId, toolName] of [[ids().open, 'abu-browser__execute_js'], [ids().open, 'run_command'],
      [ids().page, 'abu-browser__create_tab'], ['sign-in', 'abu-browser__create_tab']]) {
      await expect(begin(toolUseId, toolName), toolName).rejects.toMatchObject(denied);
    }
    const opening = await begin(ids().open, 'abu-browser__create_tab') as { kind: string; opId: string };
    expect(opening.kind).toBe('execute');
    await expect(begin(ids().open, 'abu-browser__create_tab')).rejects.toMatchObject(denied);
    await handler.request('ops.complete', { opId: opening.opId, result: '{}' });

    expect(await lookup(`${ids().page}:${digest}`)).toEqual({ decision: 'allow' });
    await expect(lookup(`${ids().page}:not-a-digest`)).rejects.toMatchObject(denied);
    await expect(lookup(`${ids().open}:${digest}`)).rejects.toMatchObject(denied);
    // The approval of opening the address is spent once the page is open.
    await expect(lookup(openApproval())).rejects.toMatchObject(denied);
    // Once opened, the page waits under the second call alone.
    await expect(handler.request('wait.enter', { kind: 'login', toolUseId: ids().open, detail: {} })).rejects.toMatchObject(denied);
    void handler.request('wait.enter', { kind: 'login', toolUseId: ids().page, detail: {} }).then(undefined, () => {});
    await tick();
    await expect(lookup(`${ids().page}:${digest}`)).rejects.toMatchObject(denied);
  });

  it('approves nothing once the browser has ended', async () => {
    const header = await open();
    await tick();
    const { handler } = workers[0];
    const [calls, approval] = [ids(), openApproval()];
    await call('browser.takeover.cancel', A, { transferId: header.transferId });
    for (const toolUseId of [approval, calls.open, calls.page, `${calls.page}:${'a'.repeat(64)}`]) {
      await expect(handler.request('approvals.lookup', { toolUseId }), toolUseId).rejects.toMatchObject({ code: WORKER_ERROR_CODES.requestDenied });
    }
    await gone();
  });
});

describe('what an earlier daemon left behind', () => {
  it('removes the environments and directories of sign-in browsers, and nothing else', async () => {
    const workspaces = join(fixture.store.dataDir, 'workspaces');
    for (const name of ['browser-login-left', 'connector-left', 'conversation-1']) mkdirSync(join(workspaces, name), { recursive: true });
    const lines: string[] = [];
    await removeLeftoverSignInBrowsers(fixture.store.dataDir, async () => driver, line => lines.push(line));
    expect(log).toEqual(['remove:browser-login-left', 'remove-directory:workspaces/browser-login-left']);
    expect(lines).toEqual(['[browser-login] removed sign-in browser browser-login-left, left by an earlier daemon']);
  });

  it('keeps a conversation from taking an id of the sign-in browsers', async () => {
    const { rejectReservedConversationId } = await import('./workspaces');
    expect(() => rejectReservedConversationId('browser-login-11111111-1111-4111-8111-111111111111')).toThrow('Invalid conversation id');
    expect(() => rejectReservedConversationId('Browser-Login-x')).toThrow('Invalid conversation id');
    expect(() => rejectReservedConversationId('11111111-1111-4111-8111-111111111111')).not.toThrow();
  });
});
