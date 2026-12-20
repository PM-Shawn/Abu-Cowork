import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { duplexPair, type Readable, type Writable } from 'node:stream';
import { chromium } from 'playwright-core';
import type { LinkConnection, LinkEndpoint } from '@abu/link-native';
import { ALPN } from '@abu/protocol';
import { expect, it, vi } from 'vitest';
import { createBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { CloseCode, LinkServer, MethodRouter, SessionRegistry, type MethodContext } from '../link/session';
import { createEventLog } from '../link/events';
import { IdempotencyCache } from '../link/idempotency';
import { TransferRegistry } from '../link/transfers';
import { registerDevice } from '../store/devices';
import { createServerIdentity } from '../store/identity';
import { testDir, testStore } from '../testing/fixtures';
import { BrowserLogins } from './browserLogins';
import { registerBrowserTakeoverMethods } from './browserTakeover';
import { REMINDER_DELAY_MS } from './reminders';
import { pendingItems } from './waits';
import { LocalEnvDriver } from './testing/localEnvDriver';
import { runOf, startRunFixture, stateIs, toolResults, until } from './testing/runFixture';

it.each([ALPN.session, ALPN.bulk])('rejects an unpaired browser connection on %s before opening its stream', async alpn => {
  const fixture = testStore();
  const refused = Promise.withResolvers<number>();
  const stopped = Promise.withResolvers<LinkConnection>();
  const acceptBi = vi.fn();
  const connection = { remoteEndpointId: 'unregistered', alpn, acceptBi, close: refused.resolve } as unknown as LinkConnection;
  const endpoint = { accept: vi.fn().mockResolvedValueOnce(connection).mockReturnValue(stopped.promise),
    close: async () => stopped.reject(new Error('Endpoint closed')) } as unknown as LinkEndpoint;
  const server = new LinkServer({ endpoint, store: fixture.store, identity: createServerIdentity(fixture.store),
    events: createEventLog(fixture.store), idempotency: new IdempotencyCache(fixture.store),
    registry: new SessionRegistry(), router: new MethodRouter(), transfers: new TransferRegistry(fixture.clock),
    versions: { serverVersion: '1', protocolVersion: 1, minClientProtocol: 1, capabilities: ['browserTakeover'] },
    http: async () => { throw new Error('Unexpected HTTP connection'); }, gateEndpointId: () => undefined });
  server.start();
  try {
    expect(await refused.promise).toBe(CloseCode.notPaired);
    expect(acceptBi).not.toHaveBeenCalled();
  } finally {
    await server.stop();
    fixture.dispose();
  }
});

it('keeps the page across the reminder, accepts input from its paired owner and continues that tool call', async () => {
  const dir = testDir();
  const profile = join(dir.path, 'profile');
  const workerPath = join(dir.path, 'worker.mjs');
  await mkdir(profile);
  await buildWorker({ outfile: workerPath });
  const web = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<input type="password" autofocus oninput="localStorage.setItem(\'entry\',this.value);document.title=this.value;this.hidden=true">');
  });
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  const url = 'http://127.0.0.1:' + (web.address() as AddressInfo).port;
  const local = new LocalEnvDriver(join(dir.path, 'env'));
  const chrome = spawn(chromium.executablePath(), ['--headless', '--remote-debugging-pipe', '--no-first-run', '--disable-background-networking',
    '--user-data-dir=' + profile], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  const exited = once(chrome, 'exit');
  let diagnostic = '';
  chrome.stderr!.setEncoding('utf8').on('data', (chunk: string) => { diagnostic = (diagnostic + chunk).slice(-2048); });
  const [hostPipe, browserPipe] = duplexPair();
  browserPipe.pipe(chrome.stdio[3] as Writable);
  (chrome.stdio[4] as Readable).pipe(browserPipe);
  const config = createBrowserPermissionConfig();
  config.defaults.browse = 'allow';
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  const fixture = await startRunFixture({
    workerPath, scratch: dir.path, driver: { imageVersion: 'fixture', envDriver: {
      open: id => local.open(id),
      destroy: id => local.destroy(id),
      status: id => local.status(id),
      verifySkills: (id, runId) => local.verifySkills(id, runId),
      create: async id => ({ ...await local.create(id), cdp: () => hostPipe }),
    } },
    settings: base => ({ ...base, settings: { ...base.settings, browserPermissionConfigV2: structuredClone(config) } }),
    answer: (_call, index) => index === 0 ? { calls: [{ id: 'open-page', name: 'abu-browser__create_tab', input: { url } }] } : 'Finished.',
  });
  try {
    const { service, store } = fixture;
    const router = new MethodRouter();
    const transfers = new TransferRegistry(store.now);
    registerBrowserTakeoverMethods(router, () => service, transfers);
    const desktop = (name: string) => registerDevice(store, { type: 'desktop', name, publicKey: name, appVersion: '1', protocolVersion: 1 });
    const a = desktop('A');
    const b = desktop('B');
    const conversationId = 'browser-task';
    const invoke = async (method: string, device: typeof a, params: Record<string, unknown> = {}) => {
      const name = 'browser.takeover.' + method;
      const args = { conversationId, clientRequestId: crypto.randomUUID(), ...params };
      const context = { device } as MethodContext;
      context.prepared = await router.preparation(name)?.(args as never, context);
      return router.get(name)!(args as never, context);
    };
    fixture.createConversation(conversationId);
    service.enqueue({ conversationId, source: 'user', message: 'Open the page', hidden: false });
    await Promise.race([until(fixture, stateIs(fixture, conversationId, 'waiting', 'failed', 'finished')),
      exited.then(([code, signal]) => { throw new Error(`Chromium exited before the browser wait (${code ?? signal}). ${diagnostic}`); })]);
    const waiting = runOf(fixture, conversationId);
    expect(waiting, waiting.error ?? undefined).toMatchObject({ state: 'waiting', waiting_for: 'login' });
    await vi.advanceTimersByTimeAsync(REMINDER_DELAY_MS);
    expect(store.db.prepare("SELECT count(*) AS n FROM notifications WHERE kind='action'").get()?.n).toBe(2);
    const header = await invoke('open', a) as { transferId: string };
    await expect(invoke('open', b)).rejects.toThrow();
    await expect(invoke('done', b, header)).rejects.toThrow();
    const frames: Buffer[] = [];
    const first = Promise.withResolvers<void>();
    const next = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    let accepted = false;
    const stream = { read: async () => Buffer.from(JSON.stringify(header) + '\n'),
      write: async (bytes: Uint8Array) => { frames.push(Buffer.from(bytes)); (frames.length === 1 ? first : next).resolve(); },
      finish: async () => finished.resolve() };
    const serving = transfers.serve({ acceptBi: async () => {
      if (accepted) throw new Error('Fixture bulk connection closed');
      accepted = true;
      return stream as never;
    }, close: () => {} }, a.deviceId, () => {});
    const closed = expect(serving).rejects.toThrow('Fixture bulk connection closed');
    await first.promise;
    expect(frames).toHaveLength(1);
    const { transferId } = header;
    const input = (value: unknown) => invoke('input', a, { transferId, input: value });
    await expect(invoke('input', b, { transferId, input: { kind: 'frameAck', frameId: 1 } })).rejects.toThrow();
    await input({ kind: 'frameAck', frameId: 1 });
    await input({ kind: 'mouse', frameId: 1, type: 'mouseMoved', x: 12, y: 12 });
    await input({ kind: 'key', frameId: 1, type: 'keyUp', key: 'Shift' });
    await input({ kind: 'text', frameId: 1, text: '项目记录' });
    await next.promise;
    expect(frames).toHaveLength(2);
    await input({ kind: 'frameAck', frameId: 2 });
    config.defaults.browse = 'deny';
    await service.syncBrowserPermissions();
    await invoke('done', a, { transferId });
    await finished.promise;
    await closed;
    await until(fixture, stateIs(fixture, conversationId, 'finished', 'failed'));
    expect(runOf(fixture, conversationId).state).toBe('finished');
    expect(fixture.model.calls).toHaveLength(2);
    expect(JSON.stringify(fixture.model.calls[1])).toMatch(/denied|blocked/i);
    expect(new BrowserLogins(store).load('127.0.0.1')?.state.origins[0]?.localStorage)
      .toContainEqual({ name: 'entry', value: '项目记录' });
  } finally {
    await fixture.close();
    vi.useRealTimers();
    chrome.kill();
    await exited;
    browserPipe.destroy();
    hostPipe.destroy();
    await new Promise<void>((resolve, reject) => web.close(err => err ? reject(err) : resolve()));
    dir.remove();
  }
}, 60_000);

it.each(['completed', 'retry'] as const)(
  'after a restart during the sign-in a click opened, hands the model one closed-page result and asks the person about the click (%s)', async choice => {
    const dir = testDir();
    const profile = join(dir.path, 'profile');
    const workerPath = join(dir.path, 'worker.mjs');
    await mkdir(profile);
    await buildWorker({ outfile: workerPath });
    // The click takes the tab to the sign-in page, so the takeover starts after the click took effect.
    let clicks = 0;
    const web = createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.url === '/login') {
        clicks++;
        res.end('<title>Sign in</title><input type="password" id="p">');
        return;
      }
      res.end('<button id="go" onclick="location.href=\'/login\'">Sign in</button>');
    });
    web.listen(0, '127.0.0.1');
    await once(web, 'listening');
    const url = 'http://127.0.0.1:' + (web.address() as AddressInfo).port + '/';
    const local = new LocalEnvDriver(join(dir.path, 'env'));
    const chrome = spawn(chromium.executablePath(), ['--headless', '--remote-debugging-pipe', '--no-first-run', '--disable-background-networking',
      '--user-data-dir=' + profile], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
    const exited = once(chrome, 'exit');
    const [hostPipe, browserPipe] = duplexPair();
    browserPipe.pipe(chrome.stdio[3] as Writable);
    (chrome.stdio[4] as Readable).pipe(browserPipe);
    const config = createBrowserPermissionConfig();
    config.defaults.browse = 'allow';
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    const fixture = await startRunFixture({
      workerPath, scratch: dir.path, driver: { imageVersion: 'fixture', envDriver: {
        open: id => local.open(id),
        destroy: id => local.destroy(id),
      status: id => local.status(id),
      verifySkills: (id, runId) => local.verifySkills(id, runId),
        create: async id => ({ ...await local.create(id), cdp: () => hostPipe }),
      } },
      settings: base => ({ ...base, settings: { ...base.settings, browserPermissionConfigV2: structuredClone(config) } }),
      answer: (call, index) => {
        if (index === 0) return { calls: [{ id: 'open-page', name: 'abu-browser__create_tab', input: { url } }] };
        if (index === 1) {
          const { tabId } = JSON.parse(toolResults(call)['abu-browser__create_tab']) as { tabId: number };
          return { calls: [{ id: 'sign-in', name: 'abu-browser__click', input: { tabId, locator: '{"css":"#go"}' } }] };
        }
        return 'Finished.';
      },
    });
    try {
      const conversationId = 'click-then-sign-in';
      fixture.createConversation(conversationId);
      fixture.service.enqueue({ conversationId, source: 'user', message: 'Sign in', hidden: false });
      await until(fixture, stateIs(fixture, conversationId, 'waiting', 'failed', 'finished'));
      expect(runOf(fixture, conversationId), runOf(fixture, conversationId).error ?? undefined).toMatchObject({ state: 'waiting', waiting_for: 'login' });
      expect(fixture.store.db.prepare(`SELECT o.state FROM external_ops o JOIN approvals a USING (run_id, tool_use_id)
        WHERE o.run_id = ? AND a.state = 'pending'`).all(runOf(fixture, conversationId).id)).toEqual([{ state: 'started' }]);
      await fixture.restart();
      await until(fixture, stateIs(fixture, conversationId, 'waiting', 'failed', 'finished'));
      const runId = runOf(fixture, conversationId).id;
      expect(fixture.store.db.prepare("SELECT state, json_extract(detail,'$.reason') AS reason FROM approvals WHERE run_id = ?").all(runId))
        .toEqual([{ state: 'cancelled', reason: 'serverRestarted' }]);
      const [item, ...rest] = pendingItems(fixture.store, runId);
      expect(rest).toEqual([]);
      expect(item).toMatchObject({ kind: 'outcome' });
      expect(item.summary).toContain('abu-browser__click');
      fixture.service.resolveOutcome({ opId: item.id, revision: item.revision, choice });
      await until(fixture, stateIs(fixture, conversationId, 'finished', 'failed'));
      expect(runOf(fixture, conversationId), runOf(fixture, conversationId).error ?? undefined).toMatchObject({ state: 'finished' });
      expect(fixture.model.calls).toHaveLength(3);
      const { messages } = fixture.model.calls[2];
      const click = messages.flatMap(message => message.tool_calls ?? []).find(call => call.function.name === 'abu-browser__click')!;
      expect(messages.filter(message => message.role === 'tool' && message.tool_call_id === click.id).map(message => message.content))
        .toEqual(['Error: The browser page closed because the server restarted.']);
      expect(clicks).toBe(1);
    } finally {
      await fixture.close();
      vi.useRealTimers();
      chrome.kill();
      await exited;
      browserPipe.destroy();
      hostPipe.destroy();
      await new Promise<void>((resolve, reject) => web.close(err => err ? reject(err) : resolve()));
      dir.remove();
    }
  }, 90_000);

it('opens a page whose host name has an underscore', async () => {
  const dir = testDir();
  const profile = join(dir.path, 'profile');
  const workerPath = join(dir.path, 'worker.mjs');
  await mkdir(profile);
  await buildWorker({ outfile: workerPath });
  const web = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<title>Build dashboard</title>');
  });
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  const url = 'http://ci.build_server.internal:' + (web.address() as AddressInfo).port + '/';
  const local = new LocalEnvDriver(join(dir.path, 'env'));
  const chrome = spawn(chromium.executablePath(), ['--headless', '--remote-debugging-pipe', '--no-first-run', '--disable-background-networking',
    '--host-resolver-rules=MAP ci.build_server.internal 127.0.0.1', '--user-data-dir=' + profile], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  const exited = once(chrome, 'exit');
  const [hostPipe, browserPipe] = duplexPair();
  browserPipe.pipe(chrome.stdio[3] as Writable);
  (chrome.stdio[4] as Readable).pipe(browserPipe);
  const config = createBrowserPermissionConfig();
  config.defaults.browse = 'allow';
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  const fixture = await startRunFixture({
    workerPath, scratch: dir.path, driver: { imageVersion: 'fixture', envDriver: {
      open: id => local.open(id),
      destroy: id => local.destroy(id),
      status: id => local.status(id),
      verifySkills: (id, runId) => local.verifySkills(id, runId),
      create: async id => ({ ...await local.create(id), cdp: () => hostPipe }),
    } },
    settings: base => ({ ...base, settings: { ...base.settings, browserPermissionConfigV2: structuredClone(config) } }),
    answer: (_call, index) => index === 0 ? { calls: [{ id: 'open-page', name: 'abu-browser__create_tab', input: { url } }] } : 'Finished.',
  });
  try {
    const conversationId = 'underscore-host';
    fixture.createConversation(conversationId);
    fixture.service.enqueue({ conversationId, source: 'user', message: 'Open the dashboard', hidden: false });
    await until(fixture, stateIs(fixture, conversationId, 'waiting', 'failed', 'finished'));
    expect(runOf(fixture, conversationId), runOf(fixture, conversationId).error ?? undefined).toMatchObject({ state: 'finished' });
    expect(Object.values(toolResults(fixture.model.calls[1]))).toContainEqual(expect.stringContaining('Build dashboard'));
  } finally {
    await fixture.close();
    vi.useRealTimers();
    chrome.kill();
    await exited;
    browserPipe.destroy();
    hostPipe.destroy();
    await new Promise<void>((resolve, reject) => web.close(err => err ? reject(err) : resolve()));
    dir.remove();
  }
}, 60_000);
