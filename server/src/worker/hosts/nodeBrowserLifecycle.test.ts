import { EventEmitter } from 'node:events';
import { Duplex, Readable } from 'node:stream';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import split from 'split2';
import { expect, it, vi } from 'vitest';
import { BrowserPipe } from '../../daemon/browserPipe';
import { createDaemonChannel, type DaemonChannel, type DaemonParams } from '../daemonChannel';
import { cdpTransport, createNodeBrowserLifecycle, withBrowserWrites, workerCdpStream } from './nodeBrowserLifecycle';
import { BrowserCommandTimeout, CDP_COMMAND_TIMEOUT_MS } from './cdpLimit';
import { createNodeBrowserPage } from './nodeBrowserPage';
import { createNodeBrowserWorld, SENT_UNANSWERED } from './nodeBrowserWorld';

/** Hold one env.cdp write acknowledgement independently of the browser's replies. */
async function delayedWrite() {
  const source = new Readable({ read() {} });
  const sink = split('\0');
  const pipe = new BrowserPipe({ source, sink });
  const frame = { id: 'main', loaderId: 'first', url: 'https://shop.test/', securityOrigin: 'https://shop.test' };
  const commands: string[] = [];
  const evaluatedLengths: number[] = [];
  const sizes: number[] = [];
  const ack = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  let pages = 0;
  let hold = false;
  sink.on('data', text => {
    const { id, sessionId, method, params } = JSON.parse(text) as {
      id: number; sessionId?: string; method: string; params: { worldName: string; targetId: string; expression?: string };
    };
    commands.push(method);
    const emit = (message: object) => source.push(Buffer.from(JSON.stringify({ sessionId, ...message }) + '\0'));
    const reply = (result: object) => emit({ id, result });
    const context = (index: number, name: string) => emit({ method: 'Runtime.executionContextCreated', params: {
      context: { id: index, name, uniqueId: 'context-' + index, auxData: { frameId: frame.id, isDefault: index === 1 } },
    } });
    switch (method) {
      case 'Browser.getVersion': return reply({ product: 'Chrome/140', userAgent: 'HeadlessChrome' });
      case 'Target.createBrowserContext': return reply({ browserContextId: 'private' });
      case 'Target.createTarget': {
        const targetId = ++pages === 1 ? 'main' : 'other';
        emit({ method: 'Target.attachedToTarget', params: { sessionId: 'pw-' + targetId, waitingForDebugger: true,
          targetInfo: { type: 'page', targetId, browserContextId: 'private', url: frame.url } } });
        return reply({ targetId });
      }
      case 'Browser.getWindowForTarget': return reply({ windowId: 1 });
      case 'Target.attachToBrowserTarget': return reply({ sessionId: 'browser' });
      case 'Target.attachToTarget': return reply({ sessionId: params.targetId });
      case 'Page.getFrameTree': return reply({ frameTree: { frame: { ...frame, id: sessionId?.endsWith('other') ? 'other' : 'main' } } });
      case 'Runtime.enable': context(1, ''); return reply({});
      case 'Page.createIsolatedWorld': context(2, params.worldName); return reply({ executionContextId: 2 });
      case 'Runtime.evaluate':
        if (typeof params.expression === 'string') evaluatedLengths.push(params.expression.length);
        return reply({ result: { value: true } });
      case 'Page.getNavigationHistory': return reply({ currentIndex: 1, entries: [{ id: 41 }, { id: 42 }] });
      case 'Target.setAutoAttach': case 'Target.getTargetInfo': case 'Page.enable': case 'Target.disposeBrowserContext':
      case 'Browser.setDownloadBehavior': case 'Browser.setWindowBounds': case 'Runtime.runIfWaitingForDebugger':
      case 'Page.setLifecycleEventsEnabled': case 'Page.addScriptToEvaluateOnNewDocument': case 'Page.setFontFamilies':
      case 'Log.enable': case 'Network.enable': case 'Emulation.setFocusEmulationEnabled':
      case 'Emulation.setDeviceMetricsOverride': case 'Emulation.setEmulatedMedia':
      case 'Page.navigateToHistoryEntry': case 'Input.dispatchKeyEvent': return reply({});
      default: throw new Error('Unexpected command ' + method);
    }
  });
  const request = async (params: DaemonParams<'env.cdp'>) => {
    if (params.op === 'read') return pipe.read();
    sizes.push(Buffer.byteLength(params.data, 'base64'));
    const reply = await pipe.write(params.data);
    if (hold) {
      hold = false;
      blocked.resolve();
      await ack.promise;
    }
    return reply;
  };
  const daemon = createDaemonChannel({
    write(message) {
      const { id, params } = message as { id: string; params: DaemonParams<'env.cdp'> };
      void request(params).then(result => daemon.receive({ id, result }));
    },
    fatal(error) { throw error; },
  });
  const stream = workerCdpStream(daemon);
  const transport = cdpTransport(stream);
  const send = transport.send.bind(transport);
  transport.send = message => {
    send(message);
    const { method } = message as { method: string };
    if (method === 'Page.navigateToHistoryEntry' || method === 'Input.dispatchKeyEvent') queued.resolve();
  };
  const browser = await chromium.connectOverCDP(transport, { noDefaults: true, artifactsDir: process.cwd() });
  const context = await browser.newContext();
  const session = await context.newCDPSession(await context.newPage());
  const other = await context.newCDPSession(await context.newPage());
  vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout'] });
  return { session, commands, evaluatedLengths, sizes, blocked: blocked.promise, queued: queued.promise, release: ack.resolve,
    browser, context, other,
    hold() { hold = true; commands.length = evaluatedLengths.length = sizes.length = 0; },
    async close() {
      ack.resolve();
      vi.useRealTimers();
      await browser.close();
      pipe.close();
    },
  };
}

it('cancels pending read and write requests before worker output when the stream is destroyed', async () => {
  const written: unknown[] = [];
  const daemon = createDaemonChannel({
    write(message) {
      written.push(message);
    },
    fatal(error) { throw error; },
  });
  const stream = workerCdpStream(daemon);
  const transport = cdpTransport(stream);
  const controller = new AbortController();
  const reply = vi.fn();
  transport.onmessage = reply;
  try {
    await withBrowserWrites(async () => {
      stream.read(0);
      transport.send({ id: 1, sessionId: 'tab', method: 'Input.dispatchKeyEvent' });
      await Promise.resolve();
      stream.destroy();
    }, controller.signal);
    await new Promise<void>(resolve => setImmediate(resolve));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(written).toEqual([]);
    expect(reply).not.toHaveBeenCalled();
    expect(daemon.pending).toBe(0);
  } finally {
    transport.close();
    daemon.close();
  }
});
it('cancels a first chunk between channel validation and the worker output write', async () => {
  const written: string[] = [];
  const daemon = createDaemonChannel({
    write(message) {
      const { id, params } = message as { id: string; params: DaemonParams<'env.cdp'> };
      if (params.op === 'read') return;
      written.push(Buffer.from(params.data, 'base64').toString());
      daemon.receive({ id, result: { ok: true } });
    },
    fatal(error) { throw error; },
  });
  const stream = workerCdpStream(daemon);
  const transport = cdpTransport(stream);
  const controller = new AbortController();
  const reply = vi.fn();
  transport.onmessage = reply;
  try {
    await withBrowserWrites(async () => {
      transport.send({ id: 1, sessionId: 'tab', method: 'Input.dispatchKeyEvent' });
      await Promise.resolve();
      controller.abort();
    }, controller.signal);
    const next = { id: 2, method: 'Page.getFrameTree' };
    transport.send(next);
    await new Promise<void>(resolve => stream.end(resolve));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(written).toEqual([JSON.stringify(next) + '\0']);
    expect(reply).toHaveBeenCalledExactlyOnceWith({ id: 1, sessionId: 'tab', error: expect.any(Object) });
    expect(daemon.pending).toBe(1); // Only the read.
  } finally {
    transport.close();
    daemon.close();
  }
});

it.each(['timeout', 'cancellation', 'page close'])('drops a queued history traversal after %s and preserves the next request', async reason => {
  const f = await delayedWrite();
  const page = Object.assign(new EventEmitter(), { isClosed: () => false });
  const resource = await createNodeBrowserPage({
    page: page as unknown as Page, context: {} as BrowserContext, attached: { session: f.session, targetId: 'main' },
    source: '', reserveReferences: () => 1, assertActive() {}, notifyFailure(error) { throw error; },
  });
  try {
    f.hold();
    const history = await f.session.send('Page.getNavigationHistory');
    const sent = vi.fn();
    const controller = new AbortController();
    const result = resource.navigateToHistoryEntry(history.entries[0].id, controller.signal, sent);
    await f.queued;
    if (reason === 'timeout') {
      await Promise.all([expect(result).rejects.toBeInstanceOf(BrowserCommandTimeout), vi.advanceTimersByTimeAsync(CDP_COMMAND_TIMEOUT_MS)]);
    } else if (reason === 'page close') {
      page.emit('close');
      await expect(result).rejects.toThrow('Browser page is closed');
    } else {
      controller.abort();
      await expect(result).rejects.toBe(controller.signal.reason);
    }
    expect(sent).toHaveBeenCalledOnce();
    expect(page.eventNames()).toEqual([]);
    const next = f.session.send('Page.getFrameTree');
    f.release();
    await next;
    expect(f.commands).toEqual(['Page.getNavigationHistory', 'Page.getFrameTree']);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    resource.dispose();
    await f.close();
  }
});

it('discards queued keyboard input on cancellation while other calls still use the pipe', async () => {
  const f = await delayedWrite();
  const world = createNodeBrowserWorld({ session: f.session, frameId: 'main', rootFrameId: 'main', loaderId: 'first',
    frameHandle: 'f0', referenceBase: 1, source: '', assertActive() {} });
  try {
    await world.initialize();
    f.hold();
    const key = world.input(() => f.session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a' }));
    await f.queued;
    key.cancel();
    f.release();
    const [result] = await Promise.allSettled([key.result]);
    expect(f.commands).not.toContain('Input.dispatchKeyEvent');
    expect(result.status).toBe('rejected');
    await f.session.send('Page.getFrameTree');
  } finally {
    world.dispose();
    await f.close();
  }
});

it.each(['before', 'after'])('checks the first write acknowledgement %s the fragmented execute_js deadline', async timing => {
  const f = await delayedWrite();
  const world = createNodeBrowserWorld({ session: f.session, frameId: 'main', rootFrameId: 'main', loaderId: 'first',
    frameHandle: 'f0', referenceBase: 1, source: '', assertActive() {} });
  try {
    await world.initialize();
    const result = world.evaluateMain(JSON.stringify('x'.repeat(145_000)), f.hold).result;
    await f.blocked;
    expect(f.sizes).toEqual([64 * 1024]);
    if (timing === 'before') {
      f.release();
      await expect(result).resolves.toMatchObject({ value: true });
      expect(f.commands).toEqual(['Runtime.evaluate', 'Page.enable', 'Page.getFrameTree']);
      expect(f.sizes.every(size => size <= 64 * 1024)).toBe(true);
      return;
    }
    const controller = new AbortController();
    const queued = withBrowserWrites(() => f.session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a' }), controller.signal);
    await f.queued;
    const other = f.other.send('Page.getFrameTree');
    await Promise.all([expect(result).rejects.toThrow(SENT_UNANSWERED), vi.advanceTimersByTimeAsync(65_000)]);
    controller.abort();
    const disconnected = Promise.withResolvers<void>();
    f.browser.once('disconnected', () => disconnected.resolve());
    const settled = Promise.allSettled([queued, other]);
    f.release();
    await Promise.race([settled, disconnected.promise]);
    expect(f.browser.isConnected()).toBe(true);
    const [cancelled, observed] = await settled;
    expect(f.commands).toEqual(['Runtime.evaluate', 'Page.getFrameTree']);
    expect(f.evaluatedLengths).toEqual([145_002]);
    expect(f.sizes).toEqual([64 * 1024, 64 * 1024, expect.any(Number), expect.any(Number)]);
    expect(cancelled).toMatchObject({ status: 'rejected', reason: expect.objectContaining({
      message: expect.stringContaining('cancelled before transmission'),
    }) });
    expect(observed).toMatchObject({ status: 'fulfilled', value: { frameTree: { frame: { id: 'other' } } } });
    expect(SENT_UNANSWERED).toContain('may have been sent');
    expect(f.context.pages()).toHaveLength(2);
    await expect(f.session.send('Page.getFrameTree')).resolves.toMatchObject({ frameTree: { frame: { id: 'main' } } });
    await expect(world.evaluateMain('"ok"').result).resolves.toMatchObject({ value: true });
  } finally {
    world.dispose();
    await f.close();
  }
});

it.each([0, 70_000])('drains concurrent CDP writes in bounded packets in order (payload %i)', async size => {
  vi.useFakeTimers({ now: 0 });
  const writes: Buffer[] = [];
  const request = async (_method: string, params: DaemonParams<'env.cdp'>) => {
    if (params.op !== 'write') throw new Error('Unexpected read');
    writes.push(Buffer.from(params.data, 'base64'));
    await new Promise<void>(resolve => setTimeout(resolve, 20));
    return { ok: true };
  };
  const pipe = workerCdpStream({ request: request as DaemonChannel['request'] });
  try {
    const commands = Array.from({ length: 8 }, (_, id) => JSON.stringify({
      id, method: 'Page.createIsolatedWorld', params: { frameId: String(id), worldName: '文'.repeat(id === 4 ? size : 1) },
    }) + '\0');
    for (const command of commands) pipe.write(command);
    const finished = new Promise<void>(resolve => pipe.end(resolve)).then(() => vi.getMockedSystemTime()!.getTime());
    await vi.advanceTimersByTimeAsync(300);
    expect(Buffer.concat(writes).toString()).toBe(commands.join(''));
    expect(writes.every(bytes => bytes.length <= 64 * 1024)).toBe(true);
    const packets = 1 + Math.ceil(Buffer.byteLength(commands.slice(1).join('')) / (64 * 1024));
    expect({ writes: writes.length, elapsed: await finished }).toEqual({ writes: packets, elapsed: packets * 20 });
  } finally {
    pipe.destroy();
    vi.useRealTimers();
  }
});

it('passes complete CDP messages over a fragmented UTF-8 pipe and observes closure', async () => {
  const writes: Buffer[] = [];
  const pipe = new Duplex({ read() {}, write(data, _encoding, done) { writes.push(data); done(); } });
  const transport = cdpTransport(pipe);
  const received = Promise.withResolvers<object>();
  const closed = Promise.withResolvers<void>();
  transport.onmessage = received.resolve;
  transport.onclose = () => closed.resolve();
  transport.send({ id: 2, method: 'Browser.getVersion' });
  const message = { id: 1, result: { title: '中文' } };
  const encoded = Buffer.from(JSON.stringify(message) + '\0');
  const boundary = encoded.indexOf(Buffer.from('中')) + 1;
  pipe.push(encoded.subarray(0, boundary));
  pipe.push(encoded.subarray(boundary));
  expect(await received.promise).toEqual(message);
  expect(Buffer.concat(writes).toString()).toBe('{"id":2,"method":"Browser.getVersion"}\0');
  pipe.destroy();
  await closed.promise;
});

it('settles what one CDP message starts before it delivers the next message of the same read', async () => {
  // Playwright attaches its event listeners in the continuation of a reply, as its own transports allow.
  const pipe = new Duplex({ read() {}, write(_data, _encoding, done) { done(); } });
  const transport = cdpTransport(pipe);
  const delivered: string[] = [];
  const closed = Promise.withResolvers<void>();
  transport.onmessage = message => {
    const { id } = message as { id: number };
    delivered.push(`message ${id}`);
    void Promise.resolve().then(() => delivered.push(`continued ${id}`));
  };
  transport.onclose = () => closed.resolve();
  transport.open();
  pipe.push(Buffer.from('{"id":1,"result":{}}\0{"id":2,"result":{}}\0'));
  pipe.push(null);
  await closed.promise;
  expect(delivered).toEqual(['message 1', 'continued 1', 'message 2', 'continued 2']);
});

it('delivers the entire final read before close when the underlying duplex finishes under backpressure', async () => {
  const source = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
  const transport = cdpTransport(source);
  const received: object[] = [];
  const closed = Promise.withResolvers<void>();
  transport.onmessage = message => received.push(message);
  transport.onclose = () => closed.resolve();
  transport.open();
  const messages = Array.from({ length: 129 }, (_, id) => ({ id, result: { title: '中文' } }));
  source.end();
  source.push(Buffer.from(messages.map(message => JSON.stringify(message) + '\0').join('')));
  source.push(null);
  await closed.promise;
  expect(received).toEqual(messages);
});

it('closes the private page on the disposal reply while the default service worker never replies', async () => {
  const source = new Readable({ read() {} });
  const sink = split('\0');
  const pipe = new BrowserPipe({ source, sink });
  const pending: string[] = [];
  const resumed: string[] = [];
  const disposal = Promise.withResolvers<{ reply: () => void; contextId?: string; sessionId?: string }>();
  const page = { type: 'page', targetId: 'tab', browserContextId: 'private', url: 'about:blank' };
  const emit = (message: object) => source.push(Buffer.from(JSON.stringify(message) + '\0'));
  const attach = (sessionId: string, targetInfo: object) => emit({
    method: 'Target.attachedToTarget', params: { sessionId, targetInfo, waitingForDebugger: true },
  });
  sink.on('data', text => {
    const { id, sessionId, method, params } = JSON.parse(text) as {
      id: number; sessionId?: string; method: string; params?: { browserContextId?: string; waitForDebuggerOnStart?: boolean };
    };
    const reply = (result: object) => emit({ id, sessionId, result });
    if (sessionId === 'background') {
      pending.push(method);
      return;
    }
    switch (method) {
      case 'Browser.getVersion': return reply({ product: 'Chrome/149', userAgent: 'HeadlessChrome' });
      case 'Target.setAutoAttach':
        if (!sessionId && params?.waitForDebuggerOnStart) attach('background', {
          type: 'service_worker', targetId: 'worker', browserContextId: 'default', url: 'https://example.org/sw.js',
        });
        return reply({});
      case 'Target.createBrowserContext': return reply({ browserContextId: 'private' });
      case 'Target.createTarget':
        attach('foreground', page);
        return reply({ targetId: page.targetId });
      case 'Browser.getWindowForTarget': return reply({ windowId: 1 });
      case 'Page.getFrameTree': return reply({ frameTree: { frame: { id: page.targetId, url: page.url, loaderId: 'first' } } });
      case 'Runtime.runIfWaitingForDebugger':
        if (sessionId) resumed.push(sessionId);
        return reply({});
      case 'Target.attachToBrowserTarget': return reply({ sessionId: 'browser' });
      case 'Target.attachToTarget': return reply({ sessionId: 'manual' });
      case 'Target.getTargetInfo': return reply({ targetInfo: page });
      case 'Target.disposeBrowserContext':
        disposal.resolve({ sessionId, contextId: params?.browserContextId, reply: () => reply({}) });
        return;
      case 'Browser.setDownloadBehavior': case 'Browser.setWindowBounds':
      case 'Page.enable': case 'Page.setLifecycleEventsEnabled': case 'Page.addScriptToEvaluateOnNewDocument':
      case 'Page.createIsolatedWorld': case 'Page.setFontFamilies': case 'Log.enable': case 'Runtime.enable':
      case 'Network.enable': case 'Emulation.setFocusEmulationEnabled': case 'Emulation.setDeviceMetricsOverride':
      case 'Emulation.setEmulatedMedia': return reply({});
      default: throw new Error('Unexpected command ' + method);
    }
  });
  const request = async (_method: string, params: DaemonParams<'env.cdp'>) =>
    params.op === 'write' ? pipe.write(params.data) : pipe.read();
  try {
    const lifecycle = await createNodeBrowserLifecycle({
      daemon: { request: request as DaemonChannel['request'] }, signal: new AbortController().signal, artifactsDir: process.cwd(),
    });
    expect(lifecycle.initial.targetId).toBe('tab');
    expect(resumed).toEqual(['foreground']);
    expect(pending).toEqual(['Emulation.setUserAgentOverride', 'Network.enable', 'Runtime.enable', 'Runtime.runIfWaitingForDebugger']);
    const closing = lifecycle.close();
    const command = await disposal.promise;
    expect(command.contextId).toBe('private');
    expect(command.sessionId).toBeUndefined();
    expect(lifecycle.browser.isConnected()).toBe(true);
    command.reply();
    await closing;
    expect(lifecycle.browser.isConnected()).toBe(false);
  } finally {
    pipe.close();
  }
});

it('lets Playwright act on a reply before draining a backlog of later frame events', async () => {
  const count = 9_000;
  const events: string[] = [];
  const drained = Promise.withResolvers<void>();
  const source = new Readable({ read() {} });
  const sink = split('\0');
  const browserPipe = new BrowserPipe({ source, sink });
  const sessionId = 'page';
  const urls = Array.from({ length: count }, (_, index) => 'https://example.org/' + 'a'.repeat(140) + '/' + index);
  const messages = urls.map(url => JSON.stringify({
    sessionId, method: 'Page.frameRequestedNavigation', params: { frameId: 'ad', reason: 'scriptInitiated', url },
  }) + '\0');
  let ahead: number | undefined;
  let buffered: number | undefined;
  sink.on('data', text => {
    const command = JSON.parse(text) as { id: number; sessionId?: string; method: string };
    const reply = (result: object) => source.push(Buffer.from(JSON.stringify({ id: command.id, sessionId: command.sessionId, result }) + '\0'));
    switch (command.method) {
      case 'Browser.getVersion': return reply({ product: 'Chrome/140', userAgent: 'HeadlessChrome' });
      case 'Target.setAutoAttach':
      case 'Target.getTargetInfo': return reply({});
      case 'Target.attachToBrowserTarget': return reply({ sessionId });
      case 'Page.getNavigationHistory':
        reply({ currentIndex: 0, entries: [] });
        // The daemon was delayed. The reply and later events are now queued on the same pipe.
        source.push(Buffer.from(messages.join('')));
        return;
      case 'Page.getFrameTree':
        ahead = events.length;
        buffered = source.readableLength;
        return reply({ frameTree: { frame: { id: 'top' } } });
      default: throw new Error('Unexpected command ' + command.method);
    }
  });
  const request = async (_method: string, params: DaemonParams<'env.cdp'>) => {
    if (params.op === 'write') return browserPipe.write(params.data);
    return browserPipe.read();
  };
  const transport = cdpTransport(workerCdpStream({ request: request as DaemonChannel['request'] }));
  const browser = await chromium.connectOverCDP(transport, { noDefaults: true, artifactsDir: process.cwd() });
  try {
    const session = await browser.newBrowserCDPSession();
    session.on('Page.frameRequestedNavigation', event => {
      events.push(event.url);
      if (events.length === count) drained.resolve();
    });
    await session.send('Page.getNavigationHistory');
    await session.send('Page.getFrameTree');
    await drained.promise;
    expect(ahead).toBeLessThan(32);
    expect(buffered).toBeGreaterThan(0);
    expect(events).toEqual(urls);
  } finally {
    await browser.close();
    browserPipe.close();
  }
});
