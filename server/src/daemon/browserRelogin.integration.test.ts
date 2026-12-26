import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { duplexPair, type Duplex, type Readable, type Writable } from 'node:stream';
import { chromium } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import { createBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import type { EnvDriver, EnvHandle } from '../env/driver';
import { MethodRouter, type MethodContext } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import type { Device } from '../store/devices';
import { endChromium } from '../testing/chromium';
import { testDir, testStore, type TestDir } from '../testing/fixtures';
import { BrowserLogins } from './browserLogins';
import { BrowserRelogin, registerBrowserReloginMethods } from './browserRelogin';
import { registerBrowserTakeoverMethods } from './browserTakeover';
import type { RunService } from './runs';
import { LocalConnectorDriver } from './testing/localEnvDriver';
import * as workerProcess from './workerProcess';

// 「重新登录」 with the real worker and a real Chromium: the browser's environment is a local one whose browser pipe
// leads to a Chromium the test started, as the takeover tests of a task do.

const A = { deviceId: 'desktop-a', type: 'desktop' };
const B = { deviceId: 'desktop-b', type: 'desktop' };
const site = '127.0.0.1';

class BrowserEnvDriver extends LocalConnectorDriver {
  pipe!: Duplex;
  override async create(envId: string, opts?: Parameters<EnvDriver['create']>[1]): Promise<EnvHandle> {
    return { ...await super.create(envId, opts), cdp: () => this.pipe };
  }
}

let build: TestDir;
let workerPath: string;
beforeAll(async () => {
  build = testDir();
  workerPath = join(build.path, 'worker.mjs');
  await buildWorker({ outfile: workerPath });
}, 120_000);
afterAll(() => build.remove());

let fixture: ReturnType<typeof testStore>;
let web: Server;
let url: string;
let chrome: ChildProcess;
let pipes: [Duplex, Duplex];
let driver: BrowserEnvDriver;
let logins: BrowserLogins;
let transfers: TransferRegistry;
let router: MethodRouter;
let relogin: BrowserRelogin;
let held: number;
let requestIds: number;
/** What the website answers every request with. */
let page: string;
/** What the website answers `/child` with: a document that its response sandboxes. */
let frame: string;
/** How many requests reached the website. */
let hits: number;
/** The paths the website was asked for. */
let paths: string[];
/** The control connections of the desktops; they stay connected. */
const connected = new AbortController();
/** The worker processes the daemon started. */
let spawned: MockInstance<typeof workerProcess.spawnWorker>;
/** The website permissions the desktops synced. */
let permissions: ReturnType<typeof createBrowserPermissionConfig>;
let errors: ReturnType<typeof vi.spyOn>;

async function call(method: string, device: { deviceId: string; type: string }, params: Record<string, unknown>) {
  const args = { clientRequestId: `00000000-0000-4000-8000-${String(++requestIds).padStart(12, '0')}`, ...params } as never;
  router.check(method, args, device as Device);
  const after: Array<() => void> = [];
  const context = {
    device, session: { ended: connected.signal }, afterTransaction: (work: () => void) => { after.push(work); },
  } as unknown as MethodContext;
  try {
    context.prepared = await router.preparation(method)?.(args, context);
    return await router.get(method)!(args, context);
  } finally {
    for (const work of after) work();
  }
}

/** Desktop A connects the screen; `frame(n)` resolves once it received its n-th frame. */
function connectScreen(header: { transferId: string }) {
  const frames: Buffer[] = [];
  const arrivals: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
  const arrival = (index: number) => arrivals[index] ??= Promise.withResolvers<void>();
  let accepted = false;
  const stream = {
    read: async () => Buffer.from(JSON.stringify({ ...header, kind: 'screencast', offset: 0 }) + '\n'),
    write: async (bytes: Uint8Array) => { frames.push(Buffer.from(bytes)); arrival(frames.length - 1).resolve(); },
    finish: async () => {},
  };
  const ended = transfers.serve({ acceptBi: async () => {
    if (accepted) throw new Error('Fixture bulk connection closed');
    accepted = true;
    return stream as never;
  }, close: () => {} }, A.deviceId, () => {}).then(() => 'finished', (error: Error) => error.message);
  return { frames, ended, frame: (count: number) => arrival(count - 1).promise };
}

const savedEntry = () => logins.list().items.find(item => item.site === site)!;
const savedEntryText = () => logins['read'](site)!.state.origins[0]?.localStorage;
const leftDirectories = () => {
  const workspaces = join(fixture.store.dataDir, 'workspaces');
  return existsSync(workspaces) ? readdirSync(workspaces) : [];
};

beforeEach(async () => {
  fixture = testStore();
  held = 0;
  requestIds = 0;
  hits = 0;
  permissions = createBrowserPermissionConfig();
  paths = [];
  spawned = vi.spyOn(workerProcess, 'spawnWorker');
  web = createServer((request, response) => {
    hits++;
    paths.push(request.url!);
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (request.url !== '/child') return response.end(page);
    response.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-modals');
    response.end(frame);
  });
  frame = '';
  page = '<input type="password" autofocus oninput="localStorage.setItem(\'entry\',this.value);document.title=this.value;this.hidden=true">';
  errors = vi.spyOn(console, 'error');
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  url = 'http://127.0.0.1:' + (web.address() as AddressInfo).port;
  const profile = join(fixture.dir.path, 'profile');
  mkdirSync(profile);
  chrome = spawn(chromium.executablePath(), ['--headless', '--remote-debugging-pipe', '--no-first-run', '--disable-background-networking',
    '--user-data-dir=' + profile], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  pipes = duplexPair();
  pipes[1].pipe(chrome.stdio[3] as Writable);
  (chrome.stdio[4] as Readable).pipe(pipes[1]);
  driver = new BrowserEnvDriver(join(fixture.dir.path, 'env'));
  driver.pipe = pipes[0];

  logins = new BrowserLogins(fixture.store);
  // The sign-in the website no longer accepts, saved from this page.
  const saved = logins.beginTakeover(site)({ cookies: [], origins: [{ origin: url, localStorage: [{ name: 'entry', value: 'expired' }] }] }, [url])!;
  fixture.clock.advance(60_000);
  logins.invalidate(site, saved.ref);
  fixture.clock.advance(60_000);

  transfers = new TransferRegistry(fixture.clock);
  router = new MethodRouter();
  relogin = new BrowserRelogin({
    store: fixture.store, logins, select: async () => driver, imageVersion: 'fixture', totalMemoryBytes: driver.totalMemoryBytes,
    workerPath, resourceDir: fixture.dir.path,
    settings: () => ({ revision: 1, settings: { language: 'en-US', browserPermissionConfigV2: permissions } }),
    admit: async () => {
      held++;
      return () => { held--; };
    },
  });
  registerBrowserReloginMethods(router, relogin, transfers);
  registerBrowserTakeoverMethods(router, () => ({ store: fixture.store }) as unknown as RunService, transfers);
});

afterEach(async () => {
  await relogin.stop();
  vi.restoreAllMocks();
  await endChromium(chrome, join(fixture.dir.path, 'profile'));
  for (const pipe of pipes) pipe.destroy();
  await new Promise<void>((resolve, reject) => web.close(error => error ? reject(error) : resolve()));
  fixture.dispose();
});

it('shows the site to the desktop that asked, takes its input and saves the new sign-in to the same entry', async () => {
  const before = savedEntry();
  expect(before).toEqual({ site, updatedAt: fixture.clock() - 120_000, invalidAt: fixture.clock() - 60_000 });
  const header = await call('browserLogins.relogin.open', A, { site }) as { transferId: string };
  const { transferId } = header;
  const screen = connectScreen(header);
  await screen.frame(1);
  // The first frame is the site's own page, on the address the entry was saved from.
  expect(JSON.parse(screen.frames[0].subarray(0, screen.frames[0].indexOf(0x0a)).toString())).toMatchObject({ frameId: 1, url: url + '/' });

  const input = (device: typeof A, value: unknown) => call('browserLogins.relogin.input', device, { transferId, input: value });
  await expect(input(B, { kind: 'frameAck', frameId: 1 })).rejects.toThrow();
  await expect(call('browserLogins.relogin.done', B, { transferId })).rejects.toThrow();
  await expect(call('browserLogins.relogin.open', B, { site })).rejects.toThrow('Another sign-in browser is open');
  await input(A, { kind: 'frameAck', frameId: 1 });
  await input(A, { kind: 'mouse', frameId: 1, type: 'mouseMoved', x: 12, y: 12 });
  await input(A, { kind: 'key', frameId: 1, type: 'keyUp', key: 'Shift' });
  await input(A, { kind: 'text', frameId: 1, text: '项目记录' });
  await screen.frame(2);
  await input(A, { kind: 'frameAck', frameId: 2 });
  expect(savedEntry()).toEqual(before);

  fixture.clock.advance(5_000);
  expect(await call('browserLogins.relogin.done', A, { transferId })).toEqual({ ok: true });
  expect(savedEntry()).toEqual({ site, updatedAt: fixture.clock() });
  expect(savedEntryText()).toContainEqual({ name: 'entry', value: '项目记录' });
  expect(logins.list().items).toHaveLength(1);

  // The browser closes by itself: its worker exits and its environment is removed.
  await vi.waitFor(() => expect(relogin.active).toBe(false), { timeout: 30_000, interval: 50 });
  expect(await screen.ended).toBe('Fixture bulk connection closed');
  expect(driver.environments.size).toBe(0);
  expect(driver.created).toEqual([expect.stringMatching(/^browser-login-/)]);
  expect(leftDirectories()).toEqual([]);
  expect(held).toBe(0);
  expect(savedEntryText()).toContainEqual({ name: 'entry', value: '项目记录' });
  expect(errors).not.toHaveBeenCalled();
}, 60_000);

it('hands over a page that shows no sign-in form at first, as a site whose sign-in is behind a link', async () => {
  page = '<title>Welcome</title><a href="/login">Sign in</a><script>localStorage.setItem("entry","renewed")</script>';
  const header = await call('browserLogins.relogin.open', A, { site }) as { transferId: string };
  const { transferId } = header;
  const screen = connectScreen(header);
  await screen.frame(1);
  expect(JSON.parse(screen.frames[0].subarray(0, screen.frames[0].indexOf(0x0a)).toString())).toMatchObject({ frameId: 1, url: url + '/' });
  await call('browserLogins.relogin.input', A, { transferId, input: { kind: 'frameAck', frameId: 1 } });
  fixture.clock.advance(5_000);
  expect(await call('browserLogins.relogin.done', A, { transferId })).toEqual({ ok: true });
  expect(savedEntry()).toEqual({ site, updatedAt: fixture.clock() });
  expect(savedEntryText()).toEqual([{ name: 'entry', value: 'renewed' }]);

  await vi.waitFor(() => expect(relogin.active).toBe(false), { timeout: 30_000, interval: 50 });
  expect(driver.environments.size).toBe(0);
  expect(leftDirectories()).toEqual([]);
  expect(held).toBe(0);
  expect(errors).not.toHaveBeenCalled();
}, 60_000);

it('opens a site whose pages ask before the assistant browses them: pressing 「重新登录」 is that approval', async () => {
  permissions.sites[url] = { blocked: false, browse: 'ask', upload: 'inherit', script: 'inherit' };
  page = '<title>Welcome</title><a href="/login">Sign in</a><script>localStorage.setItem("entry","renewed")</script>';
  const header = await call('browserLogins.relogin.open', A, { site }) as { transferId: string };
  const { transferId } = header;
  const screen = connectScreen(header);
  await screen.frame(1);
  await call('browserLogins.relogin.input', A, { transferId, input: { kind: 'frameAck', frameId: 1 } });
  fixture.clock.advance(5_000);
  expect(await call('browserLogins.relogin.done', A, { transferId })).toEqual({ ok: true });
  expect(savedEntry()).toEqual({ site, updatedAt: fixture.clock() });
  await vi.waitFor(() => expect(relogin.active).toBe(false), { timeout: 30_000, interval: 50 });
  expect(errors).not.toHaveBeenCalled();
}, 60_000);

it('opens no page of a site the website permissions block, and the window is told that it failed', async () => {
  errors.mockImplementation(() => {});
  permissions.sites[url] = { blocked: true, browse: 'inherit', upload: 'inherit', script: 'inherit' };
  const before = savedEntry();
  const header = await call('browserLogins.relogin.open', A, { site }) as { transferId: string };
  const screen = connectScreen(header);
  await vi.waitFor(() => expect(relogin.active).toBe(false), { timeout: 30_000, interval: 50 });

  // The screen ends without a frame, which the window shows as 「无法继续在云端浏览器里接管。」.
  expect(await screen.ended).not.toBe('finished');
  expect(screen.frames).toEqual([]);
  expect(hits).toBe(0);
  // The server log names the kind of failure, and neither the address nor anything else of the site.
  expect(errors.mock.calls).toEqual([[expect.stringMatching(
    /^\[browser-login\] sign-in browser browser-login-[0-9a-f-]{36} failed: The website permissions do not allow opening this site$/)]]);
  const worker = spawned.mock.results[0].value as workerProcess.WorkerProcess;
  expect(worker.stderr()).toContain('[worker] sign-in failed: The website permissions do not allow opening this site');
  expect(worker.stderr()).not.toContain('127.0.0.1');
  expect(savedEntry()).toEqual(before);
  expect(driver.environments.size).toBe(0);
  expect(leftDirectories()).toEqual([]);
  expect(held).toBe(0);
  await expect(call('browserLogins.relogin.done', A, { transferId: header.transferId })).rejects.toThrow('No sign-in browser shows this screen');
}, 60_000);

it('writes nothing of the site to the worker\'s output or the server log when the browser closes a dialog of the page and the worker then stops', async () => {
  errors.mockImplementation(() => {});
  // A frame of another site, sandboxed by its own response so that it has no web origin, raises a dialog: the
  // browser cannot tell whose it is and closes it.
  const embedded = url.replace('127.0.0.1', 'localhost');
  page = `<title>Account of the person</title><iframe src="${embedded}/child" width="200" height="80"></iframe>`;
  frame = `<script>setTimeout(() => { const answer = confirm('private notice'); new Image().src = '${url}/after-dialog?' + answer; }, 500)</script>`;
  const header = await call('browserLogins.relogin.open', A, { site }) as { transferId: string };
  connectScreen(header);
  // The dialog was closed by the browser: the frame went on past it.
  await vi.waitFor(() => expect(paths).toContain('/after-dialog?false'), { timeout: 30_000, interval: 50 });
  const worker = spawned.mock.results[0].value as workerProcess.WorkerProcess;
  // The worker process ends by itself, which the server reports.
  await worker.kill();
  await vi.waitFor(() => expect(relogin.active).toBe(false), { timeout: 30_000, interval: 50 });

  const written = [worker.stderr(), ...errors.mock.calls.flat().map(String)].join('\n');
  expect(errors).toHaveBeenCalled();
  for (const secret of ['127.0.0.1', 'localhost', 'Account of the person', 'private notice']) expect(written).not.toContain(secret);
  expect(driver.environments.size).toBe(0);
  expect(held).toBe(0);
}, 60_000);

it('closes the browser and keeps the entry as it was when the person closes the window without 「完成了」', async () => {
  const before = savedEntry();
  const header = await call('browserLogins.relogin.open', A, { site }) as { transferId: string };
  const { transferId } = header;
  const screen = connectScreen(header);
  await screen.frame(1);
  await call('browserLogins.relogin.input', A, { transferId, input: { kind: 'frameAck', frameId: 1 } });
  await call('browserLogins.relogin.input', A, { transferId, input: { kind: 'text', frameId: 1, text: 'typed and abandoned' } });
  await screen.frame(2);

  await expect(call('browser.takeover.cancel', B, { transferId })).rejects.toThrow();
  expect(relogin.active).toBe(true);
  expect(await call('browser.takeover.cancel', A, { transferId })).toEqual({ ok: true });
  // The withdrawal itself ends the browser: its worker stops and its environment goes.
  await vi.waitFor(() => expect(relogin.active).toBe(false), { timeout: 30_000, interval: 50 });

  expect(await screen.ended).not.toBe('finished');
  expect(relogin.active).toBe(false);
  expect(driver.environments.size).toBe(0);
  expect(leftDirectories()).toEqual([]);
  expect(held).toBe(0);
  expect(savedEntry()).toEqual(before);
  expect(savedEntryText()).toEqual([{ name: 'entry', value: 'expired' }]);
  await expect(call('browserLogins.relogin.done', A, { transferId })).rejects.toThrow('No sign-in browser shows this screen');
}, 60_000);
