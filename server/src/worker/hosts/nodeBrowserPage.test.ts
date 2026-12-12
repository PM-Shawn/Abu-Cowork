import { EventEmitter } from 'node:events';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Dialog, type Frame, type Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { confirmDialogSource, createNodeBrowserFrameObservations, createNodeBrowserPage, type NodeBrowserDialogOpening } from './nodeBrowserPage';
import { createNodeBrowserHost, dismissDialogOnce } from './nodeBrowserHost';
import { createNodeBrowserOperation } from './nodeBrowserOperation';
import { createBrowserTakeover } from './browserTakeover';
import { createEnvFiles } from './envFiles';
import type { DaemonChannel } from '../daemonChannel';
import { createBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import { inspectBrowserWait } from './browserWait';
import { BrowserCommandTimeout, CDP_COMMAND_TIMEOUT_MS } from './cdpLimit';
import { PageChangedDuringObservation } from './nodeBrowserWorld';
import { RuntimeCapabilityFailure } from '@/core/tools/runtimeCapabilityFailure';

describe('top document navigation during approval', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function fixture(stage: 'opening' | 'loaded' | 'sameDocument' | 'unchanged') {
    vi.useFakeTimers({ now: 0 });
    vi.stubGlobal('__NODE_BROWSER_CONTENT_SOURCE__', '');
    const origin = 'https://shop.test';
    const frame = { id: 'top', loaderId: 'original', securityOrigin: origin, url: origin + '/doc-a' };
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => frame, frames: () => [frame], isClosed: () => false, url: () => frame.url,
    });
    const events = new EventEmitter();
    const actions: string[] = [];
    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: frame.id, type: 'page', browserContextId: 'context' } };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...frame } } };
      if (method === 'Storage.getStorageKey') return { storageKey: origin + '/' };
      if (method === 'Page.createIsolatedWorld') {
        events.emit('Runtime.executionContextCreated', { context: { id: 1, uniqueId: frame.loaderId,
          name: params?.worldName, auxData: { frameId: frame.id, isDefault: false } } });
        return { executionContextId: 1 };
      }
      if (method === 'Runtime.callFunctionOn') return { result: { objectId: 'document' } };
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 1, nodeName: '#document', localName: '' } };
      if (method === 'Runtime.evaluate') {
        if (params?.awaitPromise) actions.push(frame.loaderId);
        return { result: { value: true } };
      }
      if (['Page.enable', 'Runtime.enable', 'Runtime.releaseObject', 'Target.setDiscoverTargets',
        'Fetch.enable', 'Browser.setDownloadBehavior'].includes(method)) return {};
      throw new Error(method);
    });
    const session = Object.assign(events, { send, async detach() {} });
    const context = Object.assign(new EventEmitter(), {
      async newPage() { return page; }, pages: () => [page], async newCDPSession() { return session; }, async close() {},
    });
    const browser = Object.assign(new EventEmitter(), {
      async newContext() { return context; }, isConnected: () => true, async newBrowserCDPSession() { return session; }, async close() {},
    });
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);
    function navigate(loaded: boolean) {
      const url = origin + '/admin-settings';
      events.emit('Page.frameStartedNavigating', { frameId: frame.id, url, navigationType: 'differentDocument' });
      if (!loaded) return;
      frame.loaderId = 'replacement';
      frame.url = url;
      events.emit('Page.frameNavigated', { frame: { ...frame } });
      events.emit('Page.frameStoppedLoading', { frameId: frame.id });
    }
    const daemon = { async request(method: string, params: { toolUseId: string }) {
      if (method === 'env.file') return { ok: true };
      if (method !== 'approvals.lookup') throw new Error(method);
      if (params.toolUseId === 'tool') return null;
      if (stage === 'sameDocument') {
        frame.url += '#section';
        events.emit('Page.frameStartedNavigating', { frameId: frame.id, url: frame.url, navigationType: 'sameDocument' });
        events.emit('Page.navigatedWithinDocument', { frameId: frame.id, url: frame.url });
      } else if (stage !== 'unchanged') navigate(stage === 'loaded');
      send.mockClear();
      return { decision: 'allow' };
    } } as Pick<DaemonChannel, 'request'>;
    const signal = new AbortController().signal;
    const config = createBrowserPermissionConfig();
    config.defaults.browse = 'ask';
    const host = await createNodeBrowserHost({ environmentId: 'env', conversationId: 'conversation', runId: 'run',
      mode: 'standard', ceiling: null, signal, config: () => config, daemon, env: createEnvFiles(daemon),
      takeover: createBrowserTakeover(daemon, signal), notifyFailure(error) { throw error; } });
    async function approve(action: string) {
      const toolName = 'abu-browser__' + action;
      const locator = { css: '#field' };
      const fields = (step: string) => step === 'execute_js' ? { code: 'document.title' }
        : { locator, ...(step === 'click' ? {} : { value: 'x' }) };
      const input = action === 'batch'
        ? { tabId: 1, steps: JSON.stringify(['click', 'fill'].map(step => ({ action: step, ...fields(step) }))) }
        : { tabId: 1, frameId: 'f0', ...fields(action), ...(action === 'execute_js' ? {} : { locator: JSON.stringify(locator) }) };
      const call = await host.authorize(toolName, input, { toolCallId: 'tool' });
      if (typeof call === 'string' || !call.approved) throw new Error('Expected an approved browser call');
      const operation = createNodeBrowserOperation({ identity: call.browserOperation, toolName, reportMetadata: call.report });
      const invocation = { ...call, authorization: call.browserAuthorization, operation, signal, toolName, toolUseId: 'tool', input };
      return (step: string) => host.backend.send(step, { tabId: 1, ownerId: 'conversation', runId: 'run',
        expectedOrigin: origin, ...(action === 'batch' ? {} : { frameId: 'f0' }), ...fields(step) }, undefined, invocation);
    }
    return { host, approve, navigate, actions, send };
  }

  describe.each(['opening', 'loaded'] as const)('replacement page is %s', stage => {
    it.each(['execute_js', 'click', 'fill', 'select', 'batch'])('refuses %s before dispatch', async action => {
      const { host, approve, actions, send } = await fixture(stage);
      try {
        const dispatch = await approve(action);
        const result = await dispatch(action === 'batch' ? 'click' : action);
        expect(result).toEqual({ success: false, error: expect.stringContaining('The page changed before the action was sent; the action did not run.') });
        expect(actions).toEqual([]);
        expect(send).not.toHaveBeenCalled();
      } finally { await host.close(); }
    });
  });

  it('keeps the approval when only the fragment changes', async () => {
    const { host, approve, actions } = await fixture('sameDocument');
    try {
      const dispatch = await approve('click');
      await expect(dispatch('click')).resolves.toMatchObject({ success: true });
      expect(actions).toEqual(['original']);
    } finally { await host.close(); }
  });

  it('allows later steps of an approved batch after a same-origin navigation', async () => {
    const { host, approve, navigate, actions } = await fixture('unchanged');
    try {
      const dispatch = await approve('batch');
      await expect(dispatch('click')).resolves.toMatchObject({ success: true });
      navigate(true);
      await expect(dispatch('fill')).resolves.toMatchObject({ success: true });
      expect(actions).toEqual(['original', 'replacement']);
    } finally { await host.close(); }
  });
});

describe('sign-in inspection across renderer processes', () => {
  afterEach(() => { vi.useRealTimers(); });

  async function fixture(children: number) {
    vi.useFakeTimers({ now: 0 });
    let childRemoved = false;
    const frames = Array.from({ length: children + 1 }, (_, index) => ({ isDetached: () => index === 1 && childRemoved }));
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => frames[0], frames: () => frames.filter(frame => !frame.isDetached()), isClosed: () => false, url: () => 'https://site0.test/',
    }) as unknown as Page;
    let measuring = false;
    const inspected = new Set<string>();
    const sessions: EventEmitter[] = [];
    const sentAfterClose: string[] = [];
    const context = {
      async newCDPSession(target: unknown) {
        const index = target === page ? 0 : frames.findIndex(frame => frame === target);
        if (index) await new Promise<void>(resolve => setTimeout(resolve, 1));
        const id = String(index);
        const origin = 'https://site' + id + '.test';
        const url = origin + '/';
        const session = new EventEmitter();
        sessions[index] = session;
        return Object.assign(session, {
          async send(method: string) {
            if (frames[index].isDetached()) sentAfterClose.push(method);
            if (measuring) await new Promise<void>(resolve => setTimeout(resolve, 1));
            if (frames[index].isDetached()) throw new Error('Target page, context or browser has been closed');
            if (method === 'Target.getTargetInfo') return { targetInfo: {
              targetId: id, type: index ? 'iframe' : 'page', parentFrameId: index ? '0' : undefined, url,
            } };
            if (method === 'Page.enable' || method === 'Runtime.releaseObject') return {};
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id, loaderId: 'loader' + id, securityOrigin: origin, url } } };
            if (method === 'Storage.getStorageKey') return { storageKey: url };
            if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
            if (method === 'Runtime.callFunctionOn') return { result: { objectId: 'document' } };
            if (method === 'DOM.describeNode') {
              inspected.add(id);
              return { node: { backendNodeId: 1, nodeName: '#document', localName: '' } };
            }
            throw new Error(method);
          },
        });
      },
    } as unknown as BrowserContext;
    let reference = 0;
    const resource = await createNodeBrowserPage({ page, context, source: '', reserveReferences: () => ++reference,
      assertActive() {}, notifyFailure(error) { throw error; } });
    measuring = true;
    function removeChild() {
      childRemoved = true;
      sessions[0].emit('Page.frameDetached', { frameId: '1', reason: 'remove' });
      sessions[1].emit('close');
    }
    return { resource, inspected, sentAfterClose, removeChild };
  }

  it.each([0, 1, 4])('measures initial and reused sessions with %i cross-site frames', async children => {
    const { resource, inspected } = await fixture(children);
    try {
      async function rounds(listed = false) {
        inspected.clear();
        const start = vi.getMockedSystemTime()!.getTime();
        const pending = inspectBrowserWait(resource, listed ? resource.observed() : undefined).then(signal => ({
          signal, elapsed: vi.getMockedSystemTime()!.getTime() - start,
        }));
        await vi.advanceTimersByTimeAsync(100);
        const { signal, elapsed } = await pending;
        expect(signal).toBeNull();
        expect(inspected.size).toBe(children + 1);
        return elapsed;
      }
      const initial = await rounds();
      const reused = await rounds();
      const listed = await rounds(true);
      expect({ initial, reused, listed }).toEqual({ initial: children ? 9 : 8, reused: 8, listed: 5 });
    } finally { resource.dispose(); }
  });

  it.each([
    ['the initial frame check', 4],
    ['world creation', 5],
    ['document lookup', 6],
    ['the tree read', 7],
    ['the final frame check', 8],
  ] as const)('skips a remote document whose session closes during %s without querying it again', async (_, round) => {
    const { resource, inspected, sentAfterClose, removeChild } = await fixture(2);
    try {
      const result = Promise.allSettled([inspectBrowserWait(resource)]);
      await vi.advanceTimersByTimeAsync(round);
      removeChild();
      await vi.advanceTimersByTimeAsync(10);
      expect(await result).toEqual([{ status: 'fulfilled', value: null }]);
      expect(inspected).toEqual(new Set(round === 8 ? ['0', '1', '2'] : ['0', '2']));
      expect(sentAfterClose).toEqual([]);
    } finally { resource.dispose(); }
  });
});

describe('sign-in inspection while an embedded document reloads', () => {
  afterEach(() => { vi.useRealTimers(); });

  async function fixture(delay: number, password = false) {
    vi.useFakeTimers({ now: 0 });
    const origin = 'https://shop.test';
    const frames = Array.from({ length: 8 }, (_, index) => ({
      id: String(index), loaderId: 'initial', url: origin + '/' + index, securityOrigin: origin, isDetached: () => false,
      ...(index ? { parentId: '0' } : {}),
    }));
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => frames[0], frames: () => frames, isClosed: () => false, url: () => frames[0].url,
    }) as unknown as Page;
    let measuring = false;
    let scans = 0;
    const inspected: string[] = [];
    const session = Object.assign(new EventEmitter(), {
      async send(method: string, params: Record<string, unknown> = {}) {
        if (measuring) await new Promise<void>(resolve => setTimeout(resolve, delay));
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: '0' } };
        if (method === 'Page.enable' || method === 'Runtime.releaseObject') return {};
        if (method === 'Page.getFrameTree') return { frameTree: {
          frame: { ...frames[0] }, childFrames: frames.slice(1).map(frame => ({ frame: { ...frame } })),
        } };
        if (method === 'Storage.getStorageKey') {
          if (params.frameId === '0') scans++;
          return { storageKey: origin + '/' };
        }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: Number(params.frameId) + 1 };
        if (method === 'DOM.resolveNode') return { object: { objectId: 'field' } };
        if (method === 'Runtime.callFunctionOn') {
          if (params.objectId === 'field') return { result: { value: { password: true, oneTimeCode: false } } };
          return { result: { objectId: String(Number(params.executionContextId) - 1) } };
        }
        if (method === 'DOM.describeNode') {
          inspected.push(String(params.objectId));
          const children = [];
          if (password && params.objectId === '0') {
            children.push({ backendNodeId: 2, nodeName: 'INPUT', localName: 'input', attributes: ['type', 'password'] });
          } else if (!password && params.objectId === '6') {
            children.push({ backendNodeId: 2, nodeName: 'SCRIPT', localName: 'script',
              attributes: ['src', 'https://challenges.cloudflare.com/turnstile/v0/api.js'] });
          }
          return { node: { backendNodeId: 1, nodeName: '#document', localName: '', children } };
        }
        throw new Error(method);
      },
    });
    const context = { async newCDPSession(target: unknown) {
      if (target === page) return session;
      throw new Error("This frame does not have a separate CDP session, it is a part of the parent frame's session");
    } } as unknown as BrowserContext;
    let reference = 0;
    const resource = await createNodeBrowserPage({ page, context, source: '', reserveReferences: () => ++reference,
      assertActive() {}, notifyFailure(error) { throw error; } });
    measuring = true;
    const reload = (index: number) => {
      frames[index].loaderId = 'loader-' + vi.getMockedSystemTime()!.getTime();
      session.emit('Page.frameNavigated', { frame: { ...frames[index] } });
    };
    return { resource, reload, inspected, scans: () => scans };
  }

  it.each([5, 20, 50])('checks every stable document in one scan with %i ms CDP replies and a reload every 60 ms', async delay => {
    const { resource, reload, inspected, scans } = await fixture(delay);
    const timer = setInterval(() => reload(7), 60);
    try {
      const result = inspectBrowserWait(resource).then(match => ({ match, elapsed: vi.getMockedSystemTime()!.getTime() }));
      await vi.advanceTimersByTimeAsync(12 * delay);
      expect(scans()).toBe(1);
      expect(inspected).toEqual(expect.arrayContaining(['0', '1', '2', '3', '4', '5', '6']));
      await expect(result).resolves.toMatchObject({ match: { kind: 'verification', target: { nativeId: '6' } }, elapsed: 8 * delay });
    } finally {
      clearInterval(timer);
      resource.dispose();
    }
  });

  it('finishes the password check in ten rounds including the scan and release of both objects', async () => {
    const { resource, scans } = await fixture(20, true);
    try {
      const result = inspectBrowserWait(resource).then(match => ({ match, elapsed: vi.getMockedSystemTime()!.getTime() }));
      await vi.advanceTimersByTimeAsync(240);
      await expect(result).resolves.toMatchObject({ match: { kind: 'login', target: { nativeId: '0' } }, elapsed: 200 });
      expect(scans()).toBe(1);
    } finally { resource.dispose(); }
  });

  it('reads the page again when the top document changes during the scan', async () => {
    const { resource, reload, scans } = await fixture(20);
    try {
      setTimeout(() => reload(0), 30);
      const result = inspectBrowserWait(resource);
      await vi.advanceTimersByTimeAsync(240);
      await expect(result).resolves.toMatchObject({ kind: 'verification', target: { nativeId: '6' } });
      expect(scans()).toBe(2);
    } finally { resource.dispose(); }
  });

  it('includes a document that has already loaded when the first frame tree arrives', async () => {
    const { resource, reload, scans } = await fixture(20);
    try {
      setTimeout(() => reload(6), 10);
      const result = inspectBrowserWait(resource);
      await vi.advanceTimersByTimeAsync(200);
      await expect(result).resolves.toMatchObject({ kind: 'verification', target: { nativeId: '6', loaderId: 'loader-10' } });
      expect(scans()).toBe(1);
    } finally { resource.dispose(); }
  });

  it('limits top document changes during frame discovery to the same twenty attempts', async () => {
    const { resource, reload, scans } = await fixture(20);
    const timer = setInterval(() => reload(0), 30);
    try {
      const result = expect(inspectBrowserWait(resource)).rejects.toBeInstanceOf(PageChangedDuringObservation);
      await vi.advanceTimersByTimeAsync(1_200);
      await result;
      expect(scans()).toBe(20);
    } finally {
      clearInterval(timer);
      resource.dispose();
    }
  });

  it('keeps a concurrent action from using an inspection that skipped a departing frame', async () => {
    const { resource, reload, scans } = await fixture(20);
    try {
      setTimeout(() => reload(7), 30);
      const inspection = resource.frames('inspection');
      const action = resource.frames();
      await vi.advanceTimersByTimeAsync(120);
      expect(await inspection).toHaveLength(7);
      expect(await action).toHaveLength(8);
      expect(scans()).toBe(2);
    } finally { resource.dispose(); }
  });

  it.each([false, true])('runs a queued full scan after the top document leaves during inspection (retry: %s)', async retry => {
    const { resource, reload, scans } = await fixture(20);
    try {
      const results = Promise.allSettled([resource.frames('inspection'), resource.frames()]);
      setTimeout(() => reload(0), 30);
      if (retry) setTimeout(() => reload(7), 90);
      await vi.advanceTimersByTimeAsync(180);
      const [inspection, action] = await results;
      expect(inspection).toMatchObject({ status: 'rejected', reason: expect.any(PageChangedDuringObservation) });
      expect(action.status).toBe('fulfilled');
      if (action.status === 'fulfilled') expect(action.value).toHaveLength(8);
      expect(scans()).toBe(retry ? 3 : 2);
      expect(resource.resolve().loaderId).toBe('loader-30');
    } finally { resource.dispose(); }
  });

  it('still requires an uninterrupted frame scan for action authorization', async () => {
    const { resource, reload, scans } = await fixture(20);
    try {
      setTimeout(() => reload(7), 30);
      const rows = resource.frames();
      await vi.advanceTimersByTimeAsync(120);
      expect(await rows).toHaveLength(8);
      expect(scans()).toBe(2);
      expect(resource.resolveNative('7').loaderId).toBe('loader-30');
    } finally { resource.dispose(); }
  });
});

describe('native browser observation lifetime', () => {
  it('keeps one stable observation until a real document event changes it', () => {
    const observations = createNodeBrowserFrameObservations();
    const session = {};
    observations.register(session);
    const revision = observations.begin(session);
    const first = observations.observe(session, revision, 'main', 'loader');
    expect(observations.observe(session, revision, 'main', 'loader')).toBe(first);
    observations.navigate(session, 'main', 'next-loader');
    expect(observations.current(session, 'main')).toBeUndefined();
    expect(() => observations.observe(session, revision, 'main', 'loader')).toThrow('changed during observation');
    const next = observations.observe(session, observations.begin(session), 'main', 'next-loader');
    expect(next).not.toBe(first);
    expect(observations.current(session, 'main')).toMatchObject({ generation: next, loaderId: 'next-loader' });
  });

  it.each(['remove', 'swap'])('prevents a stale %s tree from restoring a detached frame', () => {
    const observations = createNodeBrowserFrameObservations();
    const session = {};
    observations.register(session);
    const original = observations.begin(session);
    observations.observe(session, original, 'child', 'loader', 'parent');
    observations.detach(session, 'child');
    expect(observations.current(session, 'child')).toBeUndefined();
    expect(() => observations.observe(session, original, 'child', 'loader', 'parent')).toThrow();
    expect(() => observations.observe(session, observations.begin(session), 'child', 'loader', 'parent')).toThrow();
    observations.attach(session, 'child', 'parent');
    const restored = observations.observe(session, observations.begin(session), 'child', 'new-loader', 'parent');
    expect(observations.current(session, 'child')?.generation).toBe(restored);
  });

  it('invalidates observed descendants in other sessions when their ancestor detaches', () => {
    const observations = createNodeBrowserFrameObservations();
    const root = {};
    const remote = {};
    observations.register(root); observations.register(remote);
    observations.observe(root, observations.begin(root), 'main', 'main-loader');
    observations.observe(remote, observations.begin(remote), 'child', 'child-loader', 'main');
    observations.observe(remote, observations.begin(remote), 'nested', 'nested-loader', 'child');
    const pending = observations.begin(remote);
    observations.detach(root, 'main');
    expect(observations.current(remote, 'child')).toBeUndefined();
    expect(observations.current(remote, 'nested')).toBeUndefined();
    expect(() => observations.observe(remote, pending, 'child', 'child-loader', 'main')).toThrow();
    expect(() => observations.observe(remote, observations.begin(remote), 'nested', 'nested-loader', 'child')).toThrow();
  });

  it('requires a new observation after session replacement and never reuses old generations', () => {
    const observations = createNodeBrowserFrameObservations();
    const original = {};
    observations.register(original);
    const generation = observations.observe(original, observations.begin(original), 'main', 'loader');
    observations.close(original);
    expect(() => observations.current(original, 'main')).toThrow('session closed');
    const replacement = {};
    observations.register(replacement);
    expect(observations.current(replacement, 'main')).toBeUndefined();
    expect(observations.observe(replacement, observations.begin(replacement), 'main', 'loader')).not.toBe(generation);
  });

  it('refuses an old response after a new frame event while its query was pending', () => {
    const observations = createNodeBrowserFrameObservations();
    const session = {};
    observations.register(session);
    const pending = observations.begin(session);
    observations.attach(session, 'child', 'main');
    expect(() => observations.observe(session, pending, 'main', 'old-loader')).toThrow();
  });

  it('binds a forwarded dialog to its original Page and remote document', () => {
    const observations = createNodeBrowserFrameObservations();
    const page = {};
    const remote = {};
    observations.register(page); observations.register(remote);
    observations.observe(page, observations.begin(page), 'main', 'main-loader');
    observations.observe(remote, observations.begin(remote), 'child', 'child-loader', 'main');
    const relation = observations.relation(page, remote, 'child');
    expect(relation.frameSession).toBe(remote);
    expect(relation.chain.map(member => member.frameId)).toEqual(['child', 'main']);
    expect(() => observations.verifyRelation(relation, page)).not.toThrow();
    expect(() => observations.verifyRelation(relation, remote)).toThrow('another event channel');
    expect(() => observations.verifyRelation(relation, {})).toThrow('another event channel');
  });

  it.each(['navigate-parent', 'detach-parent', 'navigate-frame', 'close-frame', 'close-page'])(
    'invalidates the original dialog relationship after %s', action => {
      const observations = createNodeBrowserFrameObservations();
      const page = {};
      const remote = {};
      observations.register(page); observations.register(remote);
      observations.observe(page, observations.begin(page), 'main', 'main-loader');
      observations.observe(remote, observations.begin(remote), 'child', 'child-loader', 'main');
      const relation = observations.relation(page, remote, 'child');
      if (action === 'navigate-parent') observations.navigate(page, 'main', 'next-loader');
      if (action === 'detach-parent') observations.detach(page, 'main');
      if (action === 'navigate-frame') observations.navigate(remote, 'child', 'next-loader', 'main');
      if (action === 'close-frame') observations.close(remote);
      if (action === 'close-page') observations.close(page);
      expect(() => observations.verifyRelation(relation, page)).toThrow();
    });

  it('refuses a frame without its confirmed parent and a frame from another Page', () => {
    const observations = createNodeBrowserFrameObservations();
    const page = {};
    const remote = {};
    observations.register(page); observations.register(remote);
    observations.observe(remote, observations.begin(remote), 'child', 'child-loader', 'missing');
    expect(() => observations.relation(page, remote, 'child')).toThrow('ambiguous');
    observations.observe(remote, observations.begin(remote), 'other-main', 'other-loader');
    expect(() => observations.relation(page, remote, 'other-main')).toThrow('another Page');
  });
});

describe('dialog source observation when frames detach before opening', () => {
  function dialogPageFixture(opaqueRemote = false) {
    let includeChildInMain = true;
    let remoteAttached = false;
    const topSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main', title: 'Shop' } };
        if (method === 'Page.enable') return {};
        if (method === 'Storage.getStorageKey') return { storageKey: 'https://shop.example/' };
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'main', loaderId: 'main-loader', securityOrigin: 'https://shop.example', url: 'https://shop.example/' },
              childFrames: includeChildInMain ? [{
                frame: { id: 'child', loaderId: 'child-loader-1', securityOrigin: 'https://shop.example', url: 'https://shop.example/child' },
              }] : [],
            },
          };
        }
        throw new Error('Unexpected top CDP method: ' + method);
      }),
    });
    const remoteSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Page.enable') return {};
        if (method === 'Storage.getStorageKey') {
          if (opaqueRemote) {
            throw new Error('cdpSession.send: Protocol error (Storage.getStorageKey): Frame corresponds to an opaque origin and its storage key cannot be serialized');
          }
          return { storageKey: 'https://www.paypal.com/' };
        }
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'child', loaderId: 'child-loader-2', securityOrigin: 'https://www.paypal.com', url: 'https://www.paypal.com/smart/buttons' },
            },
          };
        }
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: 'child', type: 'iframe', parentFrameId: 'main', url: 'https://www.paypal.com/smart/buttons' } };
        }
        throw new Error('Unexpected remote CDP method: ' + method);
      }),
    });
    const mainFrame = { isDetached: () => false } as unknown as Frame;
    const childFrame = { isDetached: () => !remoteAttached } as unknown as Frame;
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => mainFrame,
      frames: () => remoteAttached ? [mainFrame, childFrame] : [mainFrame],
      isClosed: () => false,
      url: () => 'https://shop.example/',
    }) as unknown as Page;
    const context = {
      newCDPSession: vi.fn(async (target: unknown) => {
        if (target === page) return topSession as unknown as CDPSession;
        if (target === childFrame && remoteAttached) return remoteSession as unknown as CDPSession;
        throw new Error('This frame does not have a separate CDP session, it is a part of the parent frame\'s session');
      }),
    } as unknown as BrowserContext;
    const failures: unknown[] = [];
    let references = 0;
    return {
      topSession, remoteSession, page, context, failures,
      setIncludeChildInMain: (value: boolean) => { includeChildInMain = value; },
      setRemoteAttached: (value: boolean) => { remoteAttached = value; },
      create: () => createNodeBrowserPage({
        page, context, source: '',
        reserveReferences: () => { const base = references; references += 1_000_000; return base; },
        assertActive: () => {},
        notifyFailure: error => { failures.push(error); },
      }),
    };
  }

  it.each(['Page.getFrameTree', 'Storage.getStorageKey'])('skips the remote document that left during %s', async command => {
    const fixture = dialogPageFixture();
    fixture.setIncludeChildInMain(false);
    fixture.setRemoteAttached(true);
    const page = await fixture.create();
    const send = fixture.remoteSession.send.getMockImplementation()!;
    fixture.remoteSession.send.mockImplementation(async method => {
      if (method !== command) return send(method);
      fixture.topSession.emit('Page.frameDetached', { frameId: 'child' });
      fixture.remoteSession.emit('close');
      throw new Error('The document left');
    });
    try {
      await expect(page.frames('inspection')).resolves.toEqual([expect.objectContaining({ frameId: 'f0' })]);
      expect(fixture.failures).toEqual([]);
    } finally { page.dispose(); }
  });

  it('propagates a remote CDP refusal when a different document left', async () => {
    const fixture = dialogPageFixture();
    fixture.setIncludeChildInMain(false);
    fixture.setRemoteAttached(true);
    const page = await fixture.create();
    const send = fixture.remoteSession.send.getMockImplementation()!;
    const refusal = new Error('Storage key refused');
    fixture.remoteSession.send.mockImplementation(async method => {
      if (method !== 'Storage.getStorageKey') return send(method);
      fixture.topSession.emit('Page.frameDetached', { frameId: 'other' });
      throw refusal;
    });
    try {
      await expect(page.frames('inspection')).rejects.toBe(refusal);
    } finally { page.dispose(); }
  });

  it('skips a newly discovered remote descendant of a document that left during the first scan', async () => {
    const fixture = dialogPageFixture();
    fixture.setRemoteAttached(true);
    const top = fixture.topSession.send.getMockImplementation()!;
    const remote = fixture.remoteSession.send.getMockImplementation()!;
    fixture.topSession.send.mockImplementation(async method => {
      const reply = await top(method);
      if (reply.frameTree) {
        const child = reply.frameTree.childFrames[0];
        Object.assign(child, { childFrames: [{ frame: { ...child.frame, id: 'inner' } }] });
      }
      if (method === 'Storage.getStorageKey') fixture.topSession.emit('Page.frameDetached', { frameId: 'child' });
      return reply;
    });
    fixture.remoteSession.send.mockImplementation(async method => {
      const reply = await remote(method);
      if (reply.targetInfo) Object.assign(reply.targetInfo, { targetId: 'nested', parentFrameId: 'inner' });
      if (reply.frameTree) reply.frameTree.frame.id = 'nested';
      return reply;
    });
    const page = await fixture.create();
    try {
      await expect(page.frames('inspection')).resolves.toEqual([expect.objectContaining({ frameId: 'f0' })]);
    } finally { page.dispose(); }
  });

  it('keeps observation alive without failing when a frame detaches and is removed before its dialog opens', async () => {
    const fixture = dialogPageFixture();
    const browserPage = await fixture.create();
    try {
      await browserPage.frames();
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      // The child frame is removed before the dialog event arrives.
      fixture.setIncludeChildInMain(false);
      fixture.topSession.emit('Page.frameDetached', { frameId: 'child' });
      fixture.topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'Removed frame dialog' });
      expect(fixture.failures).toEqual([]);
      expect(openings).toHaveLength(1);
      expect(browserPage.lookupDialogSource(openings[0])).toEqual({ status: 'stale' });
      expect(await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); })).toBeUndefined();
    } finally {
      browserPage.dispose();
    }
  });

  it('refreshes the source of a cross-site dialog that interrupts sign-in inspection', async () => {
    const fixture = dialogPageFixture();
    fixture.setIncludeChildInMain(false);
    fixture.setRemoteAttached(true);
    const page = await fixture.create();
    const arrival = Promise.withResolvers<NodeBrowserDialogOpening>();
    const unlisten = page.observeDialogs(event => arrival.resolve(event), () => {});
    try {
      const inspection = expect(page.frames('inspection')).rejects.toBeInstanceOf(PageChangedDuringObservation);
      fixture.topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'Ready' });
      const opening = await arrival.promise;
      const refresh = vi.fn(async () => { await page.frames(); });
      const source = await confirmDialogSource(() => page.lookupDialogSource(opening), refresh);
      await inspection;
      expect(refresh).toHaveBeenCalledOnce();
      expect(source?.record.nativeId).toBe('child');
      expect(source?.record.origin).toBe('https://www.paypal.com');
    } finally {
      unlisten();
      page.dispose();
    }
  });

  it('confirms a cross-site iframe dialog source after refreshing frames once', async () => {
    const fixture = dialogPageFixture();
    const browserPage = await fixture.create();
    try {
      await browserPage.frames();
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      // Cross-site navigation swaps the frame out of the top session into a remote OOPIF session.
      fixture.setIncludeChildInMain(false);
      fixture.setRemoteAttached(true);
      fixture.topSession.emit('Page.frameDetached', { frameId: 'child' });
      fixture.topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'Payment dialog' });
      expect(fixture.failures).toEqual([]);
      expect(openings).toHaveLength(1);
      expect(browserPage.lookupDialogSource(openings[0])).toEqual({ status: 'stale' });
      const confirmed = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); });
      expect(confirmed?.record.url).toBe('https://www.paypal.com/smart/buttons');
      expect(confirmed?.record.origin).toBe('https://www.paypal.com');
    } finally {
      browserPage.dispose();
    }
  });

  it('treats a sandboxed cross-site iframe dialog as unconfirmed after refreshing frames', async () => {
    const fixture = dialogPageFixture(true);
    const browserPage = await fixture.create();
    try {
      await browserPage.frames();
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      fixture.setIncludeChildInMain(false);
      fixture.setRemoteAttached(true);
      fixture.topSession.emit('Page.frameDetached', { frameId: 'child' });
      fixture.topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'Sandboxed dialog' });
      expect(fixture.failures).toEqual([]);
      expect(openings).toHaveLength(1);
      expect(await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); })).toBeUndefined();
    } finally {
      browserPage.dispose();
    }
  });

  it('refreshes once before treating a dialog source as unconfirmed, and keeps other failures fast-fail', async () => {
    const refreshOk = vi.fn(async () => {});
    const readTwice = vi.fn<() => { status: 'confirmed'; value: string } | { status: 'unconfirmed' } | { status: 'stale' }>()
      .mockReturnValueOnce({ status: 'stale' })
      .mockReturnValueOnce({ status: 'confirmed', value: 'confirmed' });
    expect(await confirmDialogSource(readTwice, refreshOk)).toBe('confirmed');
    expect(refreshOk).toHaveBeenCalledTimes(1);
    expect(readTwice).toHaveBeenCalledTimes(2);

    const refreshSkipped = vi.fn(async () => {});
    expect(await confirmDialogSource(() => ({ status: 'unconfirmed' }), refreshSkipped)).toBeUndefined();
    expect(refreshSkipped).not.toHaveBeenCalled();

    const refreshChanged = vi.fn(async () => { throw new PageChangedDuringObservation('changed'); });
    expect(await confirmDialogSource(() => ({ status: 'stale' }), refreshChanged)).toBeUndefined();
    expect(refreshChanged).toHaveBeenCalledTimes(1);

    const failure = new RuntimeCapabilityFailure('Browser page is closed');
    const refreshFailed = vi.fn(async () => { throw failure; });
    await expect(confirmDialogSource(() => ({ status: 'stale' }), refreshFailed)).rejects.toBe(failure);

    const observations = createNodeBrowserFrameObservations();
    const page = {};
    const remote = {};
    observations.register(page);
    observations.register(remote);
    observations.observe(page, observations.begin(page), 'main', 'main-loader');
    observations.observe(remote, observations.begin(remote), 'child', 'child-loader', 'main');
    const relation = observations.relation(page, remote, 'child');
    expect(() => observations.isRelationCurrent(relation, remote)).toThrow('another event channel');
  });

  it('enables Page domain on a dialog-paused cross-site frame so a later navigation to a payment page is observed', async () => {
    let remotePageEnabled = false;
    let remoteUrl = 'http://localhost:9999/start';
    let remoteLoaderId = 'remote-loader-1';
    const topSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main', title: 'Shop' } };
        if (method === 'Page.enable') return {};
        if (method === 'Storage.getStorageKey') return { storageKey: 'http://127.0.0.1:9999/' };
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'main', loaderId: 'main-loader', securityOrigin: 'http://127.0.0.1:9999', url: 'http://127.0.0.1:9999/shop' },
              childFrames: [],
            },
          };
        }
        throw new Error('Unexpected top CDP method: ' + method);
      }),
    });
    const remoteSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Page.enable') { remotePageEnabled = true; return {}; }
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: 'child', type: 'iframe', parentFrameId: 'main', url: remoteUrl } };
        }
        if (method === 'Storage.getStorageKey') {
          return { storageKey: new URL(remoteUrl).origin + '/' };
        }
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'child', loaderId: remoteLoaderId, securityOrigin: new URL(remoteUrl).origin, url: remoteUrl },
            },
          };
        }
        throw new Error('Unexpected remote CDP method: ' + method);
      }),
    });
    const mainFrame = { isDetached: () => false } as unknown as Frame;
    const childFrame = { isDetached: () => false } as unknown as Frame;
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => mainFrame,
      frames: () => [mainFrame, childFrame],
      isClosed: () => false,
      url: () => 'http://127.0.0.1:9999/shop',
    }) as unknown as Page;
    const context = {
      newCDPSession: vi.fn(async (target: unknown) => {
        if (target === page) return topSession as unknown as CDPSession;
        if (target === childFrame) return remoteSession as unknown as CDPSession;
        throw new Error('This frame does not have a separate CDP session, it is a part of the parent frame\'s session');
      }),
    } as unknown as BrowserContext;
    let references = 0;
    const browserPage = await createNodeBrowserPage({
      page, context, source: '',
      reserveReferences: () => { const base = references; references += 1_000_000; return base; },
      assertActive: () => {},
      notifyFailure: error => { throw error; },
    });
    try {
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'Step 1' });
      const first = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); });
      expect(first?.record.url).toBe('http://localhost:9999/start');
      expect(remotePageEnabled).toBe(true);

      topSession.emit('Page.javascriptDialogClosed', { frameId: 'child', result: true });
      remoteUrl = 'http://localhost:9999/checkout';
      remoteLoaderId = 'remote-loader-2';
      remoteSession.emit('Page.frameNavigated', {
        frame: { id: 'child', loaderId: remoteLoaderId, securityOrigin: 'http://localhost:9999', url: remoteUrl, parentId: 'main' },
      });

      topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'confirm', message: 'Pay?' });
      const refreshSpy = vi.fn(async () => { await browserPage.frames(); });
      const second = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[1]), refreshSpy);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(second?.record.url).toBe('http://localhost:9999/checkout');
    } finally {
      browserPage.dispose();
    }
  });

  it('uses Storage.getStorageKey to reject opaque-origin dialog frames even when no HTML sandbox attribute is present', async () => {
    const topSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main', title: 'Shop' } };
        if (method === 'Page.enable') return {};
        if (method === 'Storage.getStorageKey') return { storageKey: 'http://127.0.0.1:9999/' };
        if (method === 'DOM.getFrameOwner' || method === 'DOM.describeNode') {
          throw new Error('Should not inspect DOM sandbox attribute');
        }
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'main', loaderId: 'main-loader', securityOrigin: 'http://127.0.0.1:9999', url: 'http://127.0.0.1:9999/shop' },
              childFrames: [],
            },
          };
        }
        throw new Error('Unexpected top CDP method: ' + method);
      }),
    });
    const remoteSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Page.enable') return {};
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: 'child', type: 'iframe', parentFrameId: 'main', url: 'http://localhost:9999/csp-sandbox' } };
        }
        if (method === 'Storage.getStorageKey') {
          throw new Error('cdpSession.send: Protocol error (Storage.getStorageKey): Frame corresponds to an opaque origin and its storage key cannot be serialized');
        }
        throw new Error('Unexpected remote CDP method: ' + method);
      }),
    });
    const mainFrame = { isDetached: () => false } as unknown as Frame;
    const childFrame = { isDetached: () => false } as unknown as Frame;
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => mainFrame,
      frames: () => [mainFrame, childFrame],
      isClosed: () => false,
      url: () => 'http://127.0.0.1:9999/shop',
    }) as unknown as Page;
    const context = {
      newCDPSession: vi.fn(async (target: unknown) => {
        if (target === page) return topSession as unknown as CDPSession;
        if (target === childFrame) return remoteSession as unknown as CDPSession;
        throw new Error('This frame does not have a separate CDP session, it is a part of the parent frame\'s session');
      }),
    } as unknown as BrowserContext;
    let references = 0;
    const browserPage = await createNodeBrowserPage({
      page, context, source: '',
      reserveReferences: () => { const base = references; references += 1_000_000; return base; },
      assertActive: () => {},
      notifyFailure: error => { throw error; },
    });
    try {
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'confirm', message: 'Sandboxed' });
      const confirmed = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); });
      expect(confirmed).toBeUndefined();
    } finally {
      browserPage.dispose();
    }
  });

  it('updates frame record and observed URLs on Page.navigatedWithinDocument', async () => {
    const fixture = dialogPageFixture();
    fixture.setIncludeChildInMain(false);
    fixture.setRemoteAttached(true);
    const browserPage = await fixture.create();
    try {
      await browserPage.frames();
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      fixture.remoteSession.emit('Page.navigatedWithinDocument', {
        frameId: 'child',
        url: 'https://www.paypal.com/checkout#confirm',
        navigationType: 'historyApi',
      });
      expect(browserPage.findNative('child')?.url).toBe('https://www.paypal.com/checkout#confirm');
      expect(browserPage.observed().find(row => row.frameId === browserPage.findNative('child')?.frameId)?.url)
        .toBe('https://www.paypal.com/checkout#confirm');
      fixture.topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'confirm', message: 'SPA pay' });
      const confirmed = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); });
      expect(confirmed?.record.url).toBe('https://www.paypal.com/checkout#confirm');
    } finally {
      browserPage.dispose();
    }
  });

  it('retries frame scans when a frame event interrupts observation while a cross-site OOPIF holds an open dialog', async () => {
    let getFrameTreeCalls = 0;
    const topSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main', title: 'Shop' } };
        if (method === 'Page.enable') return {};
        if (method === 'Storage.getStorageKey') return { storageKey: 'http://127.0.0.1:9999/' };
        if (method === 'Page.getFrameTree') {
          getFrameTreeCalls++;
          if (getFrameTreeCalls === 1) {
            topSession.emit('Page.frameAttached', { frameId: 'other', parentFrameId: 'main' });
          }
          return {
            frameTree: {
              frame: { id: 'main', loaderId: 'main-loader', securityOrigin: 'http://127.0.0.1:9999', url: 'http://127.0.0.1:9999/shop' },
              childFrames: [],
            },
          };
        }
        throw new Error('Unexpected top CDP method: ' + method);
      }),
    });
    const remoteSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Page.enable') return new Promise(() => {});
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: 'child', type: 'iframe', parentFrameId: 'main', url: 'http://localhost:9999/start' } };
        }
        if (method === 'Storage.getStorageKey') return { storageKey: 'http://localhost:9999/' };
        throw new Error('Unexpected remote CDP method: ' + method);
      }),
    });
    const mainFrame = { isDetached: () => false } as unknown as Frame;
    const childFrame = { isDetached: () => false } as unknown as Frame;
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => mainFrame,
      frames: () => [mainFrame, childFrame],
      isClosed: () => false,
      url: () => 'http://127.0.0.1:9999/shop',
    }) as unknown as Page;
    const context = {
      newCDPSession: vi.fn(async (target: unknown) => {
        if (target === page) return topSession as unknown as CDPSession;
        if (target === childFrame) return remoteSession as unknown as CDPSession;
        throw new Error('This frame does not have a separate CDP session, it is a part of the parent frame\'s session');
      }),
    } as unknown as BrowserContext;
    let references = 0;
    const browserPage = await createNodeBrowserPage({
      page, context, source: '',
      reserveReferences: () => { const base = references; references += 1_000_000; return base; },
      assertActive: () => {},
      notifyFailure: error => { throw error; },
    });
    try {
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'step1' });
      const confirmed = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); });
      expect(confirmed?.record.url).toBe('http://localhost:9999/start');
      expect(confirmed?.record.origin).toBe('http://localhost:9999');
    } finally {
      browserPage.dispose();
    }
  });

  it.each(['Page.enable', 'Page.getFrameTree'] as const)(
    'interrupts an in-flight OOPIF %s when that frame opens a dialog and confirms its source without timing out',
    async blockedCommand => {
      vi.useFakeTimers();
      let remoteUrl = 'http://localhost:9999/start';
      let remoteLoaderId = 'remote-loader-1';
      const unblockEnable = Promise.withResolvers<Record<string, never>>();
      const unblockTree = Promise.withResolvers<{ frameTree: { frame: { id: string; loaderId: string; securityOrigin: string; url: string } } }>();
      const commandStarted = Promise.withResolvers<void>();
      let firstTreeCall = true;
      const topSession = Object.assign(new EventEmitter(), {
        send: vi.fn(async (method: string) => {
          if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main', title: 'Shop' } };
          if (method === 'Page.enable') return {};
          if (method === 'Storage.getStorageKey') return { storageKey: 'http://127.0.0.1:9999/' };
          if (method === 'Page.getFrameTree') {
            return {
              frameTree: {
                frame: { id: 'main', loaderId: 'main-loader', securityOrigin: 'http://127.0.0.1:9999', url: 'http://127.0.0.1:9999/shop' },
                childFrames: [],
              },
            };
          }
          throw new Error('Unexpected top CDP method: ' + method);
        }),
      });
      const remoteSession = Object.assign(new EventEmitter(), {
        send: vi.fn(async (method: string) => {
          if (method === 'Target.getTargetInfo') {
            return { targetInfo: { targetId: 'child', type: 'iframe', parentFrameId: 'main', url: remoteUrl } };
          }
          if (method === 'Storage.getStorageKey') return { storageKey: new URL(remoteUrl).origin + '/' };
          if (method === 'Page.enable') {
            if (blockedCommand === 'Page.enable') {
              commandStarted.resolve();
              return unblockEnable.promise;
            }
            return {};
          }
          if (method === 'Page.getFrameTree') {
            if (blockedCommand === 'Page.getFrameTree' && firstTreeCall) {
              firstTreeCall = false;
              commandStarted.resolve();
              return unblockTree.promise;
            }
            return {
              frameTree: {
                frame: { id: 'child', loaderId: remoteLoaderId, securityOrigin: new URL(remoteUrl).origin, url: remoteUrl },
              },
            };
          }
          throw new Error('Unexpected remote CDP method: ' + method);
        }),
      });
      const mainFrame = { isDetached: () => false } as unknown as Frame;
      const childFrame = { isDetached: () => false } as unknown as Frame;
      const page = Object.assign(new EventEmitter(), {
        mainFrame: () => mainFrame,
        frames: () => [mainFrame, childFrame],
        isClosed: () => false,
        url: () => 'http://127.0.0.1:9999/shop',
      }) as unknown as Page;
      const context = {
        newCDPSession: vi.fn(async (target: unknown) => {
          if (target === page) return topSession as unknown as CDPSession;
          if (target === childFrame) return remoteSession as unknown as CDPSession;
          throw new Error('This frame does not have a separate CDP session, it is a part of the parent frame\'s session');
        }),
      } as unknown as BrowserContext;
      let references = 0;
      const browserPage = await createNodeBrowserPage({
        page, context, source: '',
        reserveReferences: () => { const base = references; references += 1_000_000; return base; },
        assertActive: () => {},
        notifyFailure: error => { throw error; },
      });
      try {
        const openings: NodeBrowserDialogOpening[] = [];
        browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
        const inFlightScan = browserPage.frames();
        await commandStarted.promise;
        topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'step1' });
        await expect(inFlightScan).resolves.toEqual(expect.arrayContaining([
          expect.objectContaining({ url: 'http://localhost:9999/start', origin: 'http://localhost:9999' }),
        ]));
        const first = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); });
        expect(first?.record.url).toBe('http://localhost:9999/start');

        // After the dialog closes, queued Page.enable finishes and a subsequent navigation to /checkout is observed.
        topSession.emit('Page.javascriptDialogClosed', { frameId: 'child', result: true });
        unblockEnable.resolve({});
        unblockTree.resolve({ frameTree: { frame: { id: 'child', loaderId: remoteLoaderId, securityOrigin: 'http://localhost:9999', url: remoteUrl } } });
        remoteUrl = 'http://localhost:9999/checkout';
        remoteLoaderId = 'remote-loader-2';
        remoteSession.emit('Page.frameNavigated', {
          frame: { id: 'child', loaderId: remoteLoaderId, securityOrigin: 'http://localhost:9999', url: remoteUrl, parentId: 'main' },
        });
        topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'confirm', message: 'Pay?' });
        const second = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[1]), async () => { await browserPage.frames(); });
        expect(second?.record.url).toBe('http://localhost:9999/checkout');
      } finally {
        browserPage.dispose();
        vi.useRealTimers();
      }
    },
  );

  it('refreshes and confirms a dialog source when the frame was previously observed as an initial empty frame with no origin', async () => {
    let remoteAttached = false;
    const topSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main', title: 'Shop' } };
        if (method === 'Page.enable') return {};
        if (method === 'Storage.getStorageKey') return { storageKey: 'http://127.0.0.1:9999/' };
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'main', loaderId: 'main-loader', securityOrigin: 'http://127.0.0.1:9999', url: 'http://127.0.0.1:9999/shop' },
              childFrames: remoteAttached ? [] : [{
                frame: { id: 'child', loaderId: 'initial-blank', securityOrigin: '://', url: '' },
              }],
            },
          };
        }
        throw new Error('Unexpected top CDP method: ' + method);
      }),
    });
    const remoteSession = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Page.enable') return new Promise(() => {});
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: 'child', type: 'iframe', parentFrameId: 'main', url: 'http://localhost:9999/start' } };
        }
        if (method === 'Storage.getStorageKey') return { storageKey: 'http://localhost:9999/' };
        throw new Error('Unexpected remote CDP method: ' + method);
      }),
    });
    const mainFrame = { isDetached: () => false } as unknown as Frame;
    const childFrame = { isDetached: () => !remoteAttached } as unknown as Frame;
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => mainFrame,
      frames: () => remoteAttached ? [mainFrame, childFrame] : [mainFrame],
      isClosed: () => false,
      url: () => 'http://127.0.0.1:9999/shop',
    }) as unknown as Page;
    const context = {
      newCDPSession: vi.fn(async (target: unknown) => {
        if (target === page) return topSession as unknown as CDPSession;
        if (target === childFrame && remoteAttached) return remoteSession as unknown as CDPSession;
        throw new Error('This frame does not have a separate CDP session, it is a part of the parent frame\'s session');
      }),
    } as unknown as BrowserContext;
    let references = 0;
    const browserPage = await createNodeBrowserPage({
      page, context, source: '',
      reserveReferences: () => { const base = references; references += 1_000_000; return base; },
      assertActive: () => {},
      notifyFailure: error => { throw error; },
    });
    try {
      await browserPage.frames();
      const openings: NodeBrowserDialogOpening[] = [];
      browserPage.observeDialogs(opening => { openings.push(opening); }, () => {});
      // The initial empty frame swaps into an OOPIF and opens a dialog without emitting Page.frameDetached on topSession.
      remoteAttached = true;
      topSession.emit('Page.javascriptDialogOpening', { frameId: 'child', type: 'alert', message: 'step1' });
      expect(browserPage.lookupDialogSource(openings[0])).toEqual({ status: 'stale' });
      const confirmed = await confirmDialogSource(() => browserPage.lookupDialogSource(openings[0]), async () => { await browserPage.frames(); });
      expect(confirmed?.record.url).toBe('http://localhost:9999/start');
      expect(confirmed?.record.origin).toBe('http://localhost:9999');
    } finally {
      browserPage.dispose();
    }
  });
});

describe('dialog dismiss deduplication and timeout', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('dismisses a dialog handle at most once and enforces the CDP timeout', async () => {
    vi.useFakeTimers();
    const dismissed = new WeakSet<Dialog>();
    const dismiss = vi.fn(async () => {});
    const handle = { dismiss } as unknown as Dialog;
    await expect(dismissDialogOnce(dismissed, handle)).resolves.toBeUndefined();
    expect(dismissDialogOnce(dismissed, handle)).toBeUndefined();
    expect(dismiss).toHaveBeenCalledTimes(1);

    const hanging = { dismiss: vi.fn(() => new Promise<void>(() => {})) } as unknown as Dialog;
    const pending = dismissDialogOnce(dismissed, hanging)!;
    const rejected = expect(pending).rejects.toBeInstanceOf(BrowserCommandTimeout);
    await vi.advanceTimersByTimeAsync(CDP_COMMAND_TIMEOUT_MS);
    await rejected;
  });
});

describe('disabling the scripts of a page at shutdown', () => {
  afterEach(() => { vi.useRealTimers(); });

  function scriptPageFixture(disable: () => Promise<unknown>) {
    const send = vi.fn(async (method: string) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'main', title: 'Shop' } };
      if (method === 'Page.enable') return {};
      if (method === 'Emulation.setScriptExecutionDisabled') return disable();
      throw new Error('Unexpected CDP method: ' + method);
    });
    const session = Object.assign(new EventEmitter(), { send });
    const notifyFailure = vi.fn();
    const create = () => createNodeBrowserPage({
      page: { isClosed: () => false } as unknown as Page,
      context: { newCDPSession: async () => session } as unknown as BrowserContext,
      source: '', reserveReferences: () => 0, assertActive: () => {}, notifyFailure,
    });
    return { create, send, notifyFailure };
  }

  it('hands a rejected command to the caller', async () => {
    const rejected = new Error('Emulation command rejected');
    const { create, send, notifyFailure } = scriptPageFixture(async () => { throw rejected; });
    const browserPage = await create();
    try {
      await expect(browserPage.disableScripts()).rejects.toBe(rejected);
      expect(send).toHaveBeenCalledWith('Emulation.setScriptExecutionDisabled', { value: true });
      expect(notifyFailure).not.toHaveBeenCalled();
    } finally {
      browserPage.dispose();
    }
  });

  it('ends without a failure when the page closed before the command answered, since its documents run no script', async () => {
    const { create, send } = scriptPageFixture(async () => {
      throw new Error('cdpSession.send: Target page, context or browser has been closed');
    });
    const browserPage = await create();
    try {
      await expect(browserPage.disableScripts()).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledWith('Emulation.setScriptExecutionDisabled', { value: true });
    } finally {
      browserPage.dispose();
    }
  });

  it('fails a command the browser leaves unanswered once the browser command limit passes', async () => {
    vi.useFakeTimers();
    const { create } = scriptPageFixture(() => new Promise(() => {}));
    const browserPage = await create();
    try {
      const rejected = expect(browserPage.disableScripts()).rejects.toBeInstanceOf(BrowserCommandTimeout);
      await vi.advanceTimersByTimeAsync(CDP_COMMAND_TIMEOUT_MS);
      await rejected;
    } finally {
      browserPage.dispose();
    }
  });
});
