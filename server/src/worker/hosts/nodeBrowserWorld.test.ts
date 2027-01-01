// @vitest-environment happy-dom
import { EventEmitter } from 'node:events';
import { build } from 'esbuild';
import type { CDPSession } from 'playwright-core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNodeBrowserWorld, NodeBrowserActionError, NOT_SENT, NOT_SENT_UNANSWERED, PageChangedDuringObservation, SENT_UNANSWERED } from './nodeBrowserWorld';
import { BrowserCommandTimeout, CDP_COMMAND_TIMEOUT_MS } from './cdpLimit';

const NAVIGATED = 'The action was sent and the page navigated to https://approved.test/next. '
  + 'Take a fresh snapshot before acting; do not replay the action.';

function boundary(options: {
  source?: string;
  refuseContinuation?: () => boolean;
  beforeContinuation?: () => Promise<void>;
  afterEvaluation?: () => Promise<void>;
  pageError?: string;
  clearBeforeSend?: boolean;
  main?: boolean;
  exception?: boolean;
  navigate?: boolean;
  domNavigate?: boolean;
  /** The action's context leaves with its document before the action answers. */
  destroyed?: boolean;
  /** The action requests a navigation that replaces the document this long after the action answered; never when null. */
  requestNavigation?: number | null;
  /** The browser refuses the action's evaluation because its context is gone. */
  contextMissing?: boolean;
  /** The world's frame is embedded in this top frame of the same session, which the navigation `request` makes. */
  embeddedIn?: string;
  /** The browser leaves the frame tree unanswered. */
  treeUnanswered?: boolean;
} = {}) {
  const events = new EventEmitter();
  let loaderId = 'original-loader';
  let url = 'https://approved.test/report';
  // Like Chromium, page commands sent while a requested navigation is pending are answered once it commits.
  let deferred: (() => void)[] | undefined;
  const navigate = () => {
    loaderId = 'another-loader';
    url = 'https://approved.test/next?token=secret#part';
    events.emit('Runtime.executionContextsCleared', {});
    events.emit('Page.frameNavigated', { frame: { id: 'native-frame', loaderId, url } });
    const waiting = deferred ?? [];
    deferred = undefined;
    for (const resume of waiting) resume();
  };
  /** The page requests a navigation that commits `delay` ms later, or never when null. */
  const request = (delay: number | null) => {
    events.emit('Page.frameRequestedNavigation', { frameId: options.embeddedIn ?? 'native-frame', reason: 'scriptInitiated',
      url: 'https://approved.test/next?token=secret', disposition: 'currentTab' });
    deferred = [];
    if (delay !== null) setTimeout(navigate, delay);
  };
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (deferred && method !== 'Target.getTargetInfo') {
      const queue = deferred;
      await new Promise<void>(resolve => { queue.push(resolve); });
    }
    if (method === 'Page.getFrameTree' && options.treeUnanswered) throw new BrowserCommandTimeout(`Browser command ${method} was not answered within 15000 ms`);
    if (method === 'Page.getFrameTree' && options.clearBeforeSend && send.mock.calls.some(([method]) => method === 'Runtime.evaluate')) {
      events.emit('Runtime.executionContextsCleared', {});
    }
    if (method === 'Page.getFrameTree') return { frameTree: {
      frame: { id: 'native-frame', loaderId, securityOrigin: 'https://approved.test', url },
    } };
    if (method === 'Page.enable') {
      if (options.clearBeforeSend) throw new BrowserCommandTimeout('Unanswered navigation check');
      return {};
    }
    if (method === 'Runtime.enable') {
      if (options.main !== false) events.emit('Runtime.executionContextCreated', { context: {
        id: 1, uniqueId: 'original-main-context', name: '', auxData: { frameId: 'native-frame', isDefault: true },
      } });
      return {};
    }
    if (method === 'Page.createIsolatedWorld') {
      events.emit('Runtime.executionContextCreated', { context: {
        id: 2, uniqueId: 'original-isolated-context', name: params?.worldName,
        auxData: { frameId: 'native-frame', isDefault: false },
      } });
      return { executionContextId: 2 };
    }
    if (method === 'Runtime.evaluate') {
      const action = String(params?.expression).includes('.handleAction(') || params?.uniqueContextId === 'original-main-context';
      if (action && options.pageError) return { exceptionDetails: { text: 'Uncaught', exception: { description: options.pageError } } };
      if (options.source) {
        if (String(params?.expression).includes('.continueAction(')) {
          if (options.refuseContinuation?.()) throw new Error('cdpSession.send: Protocol error (Runtime.evaluate): Cannot find context with specified id');
          await options.beforeContinuation?.();
        }
        const [reply] = await Promise.allSettled([Promise.resolve().then(() => globalThis.eval(String(params?.expression)))]);
        if (reply.status === 'rejected') return { exceptionDetails: { text: 'Uncaught', exception: { description: String(reply.reason) } } };
        if (params?.awaitPromise) await options.afterEvaluation?.();
        return { result: { value: reply.value } };
      }
      if (action && options.contextMissing) throw new Error('Protocol error (Runtime.evaluate): Cannot find context with specified id');
      if (action && options.requestNavigation !== undefined) request(options.requestNavigation);
      if (action && options.destroyed) {
        navigate();
        throw new Error('Protocol error (Runtime.evaluate): Execution context was destroyed.');
      }
      if (options.domNavigate && String(params?.expression).includes('.handleAction(')) navigate();
      if (params?.uniqueContextId === 'original-main-context') {
        if (options.navigate) navigate();
        if (options.exception) return { exceptionDetails: { text: 'Original page exception' } };
        return { result: { value: 'original page value' } };
      }
      return { result: { value: true } };
    }
    throw new Error(`Unexpected native boundary method: ${method}`);
  });
  const session = Object.assign(events, { send }) as unknown as CDPSession;
  const world = createNodeBrowserWorld({ session, frameId: 'native-frame', rootFrameId: options.embeddedIn ?? 'native-frame', loaderId,
    frameHandle: options.embeddedIn ? 'f1000001' : 'f0', referenceBase: 0, source: options.source ?? '', assertActive() {} });
  return { world, send, navigate, request };
}

const OPENING = 'The action was sent and the page is still opening https://approved.test/next. '
  + 'Observe it again later; do not replay the action.';

afterEach(() => { vi.useRealTimers(); });

describe('cloud content input', () => {
  let source: string;
  beforeAll(async () => {
    const bundle = await build({ entryPoints: ['abu-chrome-extension/src/content/index.ts'], bundle: true,
      format: 'iife', write: false, target: 'chrome120' });
    source = bundle.outputFiles[0].text;
  });
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    vi.stubGlobal('__ABU_ELECTRON_BROWSER_RUNTIME__', undefined);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 20));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  const cases = [
    ['click', '<button id="target">Submit</button>', 'mousedown', ['mousedown', 'pointerup', 'mouseup', 'click']],
    ['fill', '<input id="target">', 'input', ['input', 'change', 'blur']],
    ['upload_file', '<input type="file" id="target">', 'input', ['input', 'change']],
    ['select', '<select id="target"><option>Value</option></select>', 'focus', ['focus', 'input', 'change']],
    ['select', '<div id="target" role="combobox" aria-controls="list"></div><div id="list"></div>', 'click', ['click', 'option']],
  ] as const;

  it('does not execute a queued input when the renderer processes it after expiry', async () => {
    document.body.innerHTML = '<input id="target">';
    const blocked = Promise.withResolvers<void>();
    const beforeContinuation = vi.fn(() => blocked.promise);
    const { world } = boundary({ source, beforeContinuation });
    const operation = world.start('fill', { locator: { css: '#target' }, value: 'late' }, 30_000);
    try {
      const failure = expect(operation.result).rejects.toThrow(SENT_UNANSWERED);
      await vi.advanceTimersByTimeAsync(35_001);
      await failure;
      expect(beforeContinuation).toHaveBeenCalledOnce();
      blocked.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('input')!.value).toBe('');
    } finally {
      blocked.resolve();
      world.dispose();
    }
  });

  it('reports the page exception when the missing option label resembles a CDP refusal', async () => {
    document.body.innerHTML = '<button id="target" role="combobox" aria-controls="list">Choose</button><div id="list"></div>';
    const opened = vi.fn(() => { document.getElementById('list')!.innerHTML = '<div role="option">Other</div>'; });
    document.getElementById('target')!.addEventListener('click', opened);
    const { world } = boundary({ source });
    try {
      const value = 'Cannot find context with specified id';
      const result = world.start('select', { locator: { css: '#target' }, value }, 30_000).result;
      const failure = expect(result).rejects.toThrow('The action was sent');
      await vi.advanceTimersByTimeAsync(2_000);
      await failure;
      await expect(result).rejects.toThrow(`Option "${value}" not found`);
      expect(opened).toHaveBeenCalledOnce();
    } finally { world.dispose(); }
  });

  it('keeps a partial action sent when the browser refuses the next input', async () => {
    document.body.innerHTML = '<input id="target">';
    const target = document.querySelector('input')!;
    const changed = vi.fn();
    target.addEventListener('change', changed);
    const { world } = boundary({ source, refuseContinuation: () => target.value === 'written' });
    try {
      await expect(world.start('fill', { locator: { css: '#target' }, value: 'written' }, 30_000).result)
        .rejects.toThrow('The action was sent');
      expect(target.value).toBe('written');
      expect(changed).not.toHaveBeenCalled();
    } finally { world.dispose(); }
  });

  describe.each(cases)('%s on %s', (action, html, blockOn, expected) => {
    it.each(['timeout', 'cancel', 'complete'] as const)('respects the host decision to %s between inputs', async mode => {
      document.body.innerHTML = html;
      const target = document.getElementById('target')!;
      const seen: string[] = [];
      for (const event of expected) target.addEventListener(event, () => seen.push(event));
      if (document.getElementById('list')) target.addEventListener('click', () => {
        const list = document.getElementById('list')!;
        list.innerHTML = '<div role="option">Value</div>';
        list.firstElementChild!.addEventListener('click', () => seen.push('option'));
      });
      const blocked = Promise.withResolvers<void>();
      const { world, send } = boundary({ source, async afterEvaluation() {
        if (mode !== 'complete' && seen.includes(blockOn)) await blocked.promise;
      } });
      const operation = world.start(action, { locator: { css: '#target' }, value: 'Value',
        files: [{ name: 'data.txt', base64: 'eA==', size: 1 }] }, 30_000);
      const settled = Promise.allSettled([operation.result]);
      try {
        await vi.advanceTimersByTimeAsync(0);
        if (mode === 'cancel') await operation.cancel();
        if (mode === 'timeout') await vi.advanceTimersByTimeAsync(35_001);
        const continuations = () => send.mock.calls.filter(([, params]) => String(params?.expression).includes('.continueAction(')).length;
        const issued = continuations();
        blocked.resolve();
        await vi.advanceTimersByTimeAsync(0);
        const [result] = await settled;
        expect(continuations()).toBe(issued);
        expect(seen).toEqual(mode === 'complete' ? expected : [blockOn]);
        if (mode === 'cancel') expect(result).toMatchObject({ status: 'rejected' });
        if (mode === 'timeout') expect(result).toMatchObject({ status: 'rejected', reason: new NodeBrowserActionError(SENT_UNANSWERED) });
        if (mode === 'complete') expect(result).toMatchObject({ status: 'fulfilled', value: { value: { success: true } } });
      } finally {
        blocked.resolve();
        world.dispose();
      }
    });
  });
});

describe('native browser main world identity', () => {
  it.each(['select', 'execute_js'])('treats a context error in a %s exception as page text', async action => {
    const pageError = 'Protocol error (Runtime.evaluate): Cannot find context with specified id';
    const { world } = boundary({ pageError });
    try {
      const result = action === 'select' ? world.start(action, { value: pageError }, 1_000).result
        : world.evaluateMain('document.title = "changed"; throw Error(' + JSON.stringify(pageError) + ')').result;
      await expect(result).rejects.toThrow(pageError);
      await expect(result).rejects.not.toThrow(NOT_SENT);
    } finally { world.dispose(); }
  });

  it('keeps an unsent refusal when the isolated context vanished and the page cannot answer more commands', async () => {
    const { world, send } = boundary({ clearBeforeSend: true });
    try {
      await expect(world.start('click', {}, 1_000).result).rejects.toThrow(NOT_SENT);
      expect(send).not.toHaveBeenCalledWith('Page.enable');
    } finally { world.dispose(); }
  });
  it('dispatches page code into the exact original default context', async () => {
    const { world, send } = boundary();
    try {
      await expect(world.evaluateMain('document.title').result).resolves.toEqual({ value: 'original page value' });
      expect(send).toHaveBeenLastCalledWith('Page.getFrameTree');
      expect(send).toHaveBeenCalledWith('Runtime.evaluate', expect.objectContaining({
        expression: 'document.title', uniqueContextId: 'original-main-context', awaitPromise: true,
      }));
      expect(send.mock.calls.filter(([method, params]) => method === 'Runtime.evaluate'
        && params?.expression === 'document.title')).toHaveLength(1);
    } finally { world.dispose(); }
  });
  it('refuses a missing default context before dispatching page code', async () => {
    const { world, send } = boundary({ main: false });
    try {
      await expect(world.evaluateMain('document.title').result).rejects.toThrow('main world identity');
      expect(send.mock.calls.some(([, params]) => params?.expression === 'document.title')).toBe(false);
    } finally { world.dispose(); }
  });
  it('keeps the native page exception as an action failure', async () => {
    const { world } = boundary({ exception: true });
    try { await expect(world.evaluateMain('document.title').result).rejects.toBeInstanceOf(NodeBrowserActionError); }
    finally { world.dispose(); }
  });
  it('keeps the page exception as the failure when the document changed meanwhile', async () => {
    const { world } = boundary({ exception: true, navigate: true });
    try { await expect(world.evaluateMain('document.title').result).rejects.toThrow('Original page exception'); }
    finally { world.dispose(); }
  });
  it('returns the result with the new address when the original loader changes', async () => {
    const { world } = boundary({ navigate: true });
    try { await expect(world.evaluateMain('document.title').result).resolves.toEqual({ value: 'original page value', navigated: NAVIGATED }); }
    finally { world.dispose(); }
  });
  it('refuses evaluateMain as not sent when a same-origin navigation replaces the default context right after prepare', async () => {
    const events = new EventEmitter();
    let loaderId = 'original-loader';
    let url = 'https://approved.test/doc-a';
    let getFrameTreeCalls = 0;
    let navigateAfterUnsent = false;
    const evaluatedContexts: string[] = [];
    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Page.getFrameTree') {
        getFrameTreeCalls++;
        const reply = {
          frameTree: { frame: { id: 'native-frame', loaderId, securityOrigin: 'https://approved.test', url } },
        };
        if (navigateAfterUnsent) {
          navigateAfterUnsent = false;
          queueMicrotask(() => {
            loaderId = 'replacement-loader';
            url = 'https://approved.test/admin-settings';
            events.emit('Runtime.executionContextsCleared', {});
            events.emit('Page.frameNavigated', { frame: { id: 'native-frame', loaderId, url } });
            events.emit('Runtime.executionContextCreated', {
              context: {
                id: 9,
                uniqueId: 'replacement-main-context',
                name: '',
                auxData: { frameId: 'native-frame', isDefault: true },
              },
            });
          });
        }
        return reply;
      }
      if (method === 'Page.enable') return {};
      if (method === 'Runtime.enable') {
        events.emit('Runtime.executionContextCreated', {
          context: { id: 1, uniqueId: 'original-main-context', name: '', auxData: { frameId: 'native-frame', isDefault: true } },
        });
        return {};
      }
      if (method === 'Page.createIsolatedWorld') {
        events.emit('Runtime.executionContextCreated', {
          context: { id: 2, uniqueId: 'original-isolated-context', name: params?.worldName, auxData: { frameId: 'native-frame', isDefault: false } },
        });
        return { executionContextId: 2 };
      }
      if (method === 'Runtime.evaluate') {
        const ctx = String(params?.uniqueContextId ?? '');
        if (String(params?.expression).includes('admin-token')) {
          evaluatedContexts.push(ctx);
          if (ctx === 'replacement-main-context') return { result: { value: '/admin-settings:admin-token-123' } };
          throw new Error('Protocol error (Runtime.evaluate): Cannot find context with specified id');
        }
        return { result: { value: true } };
      }
      throw new Error(`Unexpected native boundary method: ${method}`);
    });
    const session = Object.assign(events, { send }) as unknown as CDPSession;
    const world = createNodeBrowserWorld({
      session, frameId: 'native-frame', rootFrameId: 'native-frame', loaderId: 'original-loader',
      frameHandle: 'f0', referenceBase: 0, source: '', assertActive() {},
    });
    try {
      await world.initialize();
      expect(getFrameTreeCalls).toBe(2);
      navigateAfterUnsent = true;
      const attempt = world.evaluateMain('location.pathname + ":admin-token-123"').result;
      await expect(attempt).rejects.toBeInstanceOf(NodeBrowserActionError);
      await expect(attempt).rejects.toThrow('The page changed before the action was sent; the action did not run.');
      expect(evaluatedContexts).not.toContain('replacement-main-context');
    } finally { world.dispose(); }
  });
  it('reuses one inspection world across repeated focusTarget and callOnNode reads until cleared, and returns null for detached nodes', async () => {
    const events = new EventEmitter();
    let loaderId = 'L1';
    let isolatedWorlds = 0;
    let connected = true;
    let missingNode = false;
    const send = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main', loaderId, securityOrigin: 'https://approved.test', url: 'https://approved.test/' } } };
      }
      if (method === 'Page.createIsolatedWorld') {
        return { executionContextId: ++isolatedWorlds };
      }
      if (method === 'DOM.describeNode') {
        return { node: { nodeName: 'INPUT', localName: 'input', backendNodeId: 42 } };
      }
      if (method === 'DOM.resolveNode') {
        if (missingNode) throw new Error('Protocol error (DOM.resolveNode): No node with given id found');
        return { object: { objectId: `node-${String(params.backendNodeId)}-ctx-${String(params.executionContextId)}` } };
      }
      if (method === 'Runtime.callFunctionOn') {
        const decl = String(params.functionDeclaration ?? '');
        if (decl.includes('document.hasFocus()')) return { result: { objectId: 'active-el' } };
        const fn = new Function('return (' + decl + ');')() as (this: { isConnected: boolean; value: string }, arg: string) => unknown;
        const arg = (params.arguments as Array<{ value: string }> | undefined)?.[0]?.value ?? '';
        return { result: { value: fn.call({ isConnected: connected, value: 'ok' }, arg) } };
      }
      if (method === 'Runtime.releaseObject') return {};
      throw new Error('Unexpected CDP method: ' + method);
    });
    const session = Object.assign(events, { send }) as unknown as CDPSession;
    const world = createNodeBrowserWorld({
      session, frameId: 'main', rootFrameId: 'main', loaderId: 'L1', frameHandle: 'f0', referenceBase: 0, source: '', assertActive() {},
    });
    try {
      await expect(world.focusedNode()).resolves.toBe(42);
      await expect(world.focusedNode()).resolves.toBe(42);
      send.mockClear();
      await expect(world.focusTarget(node => 'value' in node)).resolves.toEqual({ node: 42, text: true });
      expect(send.mock.calls.map(([method]) => method)).toEqual([
        'Page.getFrameTree', 'Runtime.callFunctionOn', 'DOM.describeNode', 'Runtime.callFunctionOn',
        'Page.getFrameTree', 'Runtime.releaseObject',
      ]);
      expect(send.mock.calls[3][1]).toMatchObject({ objectId: 'active-el' });
      expect(send.mock.calls[5][1]).toEqual({ objectId: 'active-el' });
      await expect(world.callOnNode(42, (node, suffix: string) => (node as unknown as { value: string }).value + suffix, '-1')).resolves.toEqual({ value: 'ok-1' });
      await expect(world.callOnNode(42, function readValue(node, suffix: string) {
        return (node as unknown as { value: string }).value + suffix;
      }, '-2')).resolves.toEqual({ value: 'ok-2' });
      expect(isolatedWorlds).toBe(1);

      connected = false;
      await expect(world.focusTarget(node => 'value' in node)).resolves.toBeNull();
      await expect(world.callOnNode(42, () => 'should-not-run', '')).resolves.toBeNull();
      connected = true;

      missingNode = true;
      await expect(world.callOnNode(42, () => 'should-not-run', '')).resolves.toBeNull();
      missingNode = false;

      events.emit('Runtime.executionContextDestroyed', { executionContextId: 1 });
      await expect(world.callOnNode(42, (_node, s: string) => 'after-' + s, 'destroy')).resolves.toEqual({ value: 'after-destroy' });
      expect(isolatedWorlds).toBe(2);

      loaderId = 'L2';
      events.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'L2', url: 'https://approved.test/next' } });
      await expect(world.callOnNode(42, () => 'after-nav', '')).resolves.toBeNull();
    } finally { world.dispose(); }
  });
  it('gives the user activation a window needs only to a click the popup policy admits, asked as the click is sent', async () => {
    const { world, send } = boundary();
    const gestures = () => send.mock.calls.filter(([method, params]) => method === 'Runtime.evaluate'
      && String(params?.expression).includes('.handleAction(')).map(([, params]) => params?.userGesture);
    try {
      const admits = vi.fn(() => true);
      await world.start('click', {}, 1_000, admits).result;
      await world.start('type', {}, 1_000, admits).result;
      await world.start('click', {}, 1_000, () => false).result;
      await world.start('click', {}, 1_000).result;
      expect(gestures()).toEqual([true, false, false, false]);
      expect(admits).toHaveBeenCalledTimes(1);
    } finally { world.dispose(); }
  });
  it('checks the original document again after a DOM action completes', async () => {
    const { world, send } = boundary();
    try {
      await expect(world.start('click', {}, 1_000).result).resolves.toEqual({ value: true });
      expect(send).toHaveBeenLastCalledWith('Page.getFrameTree');
    } finally { world.dispose(); }
  });
  it('returns the DOM result with the new address after navigation during the original action', async () => {
    const { world } = boundary({ domNavigate: true });
    try { await expect(world.start('click', {}, 1_000).result).resolves.toEqual({ value: true, navigated: NAVIGATED }); }
    finally { world.dispose(); }
  });
  it('reports a sent action whose document left before it answered as a navigation', async () => {
    const { world } = boundary({ destroyed: true });
    try { await expect(world.start('click', {}, 1_000).result).resolves.toEqual({ navigated: NAVIGATED }); }
    finally { world.dispose(); }
  });
  it('refuses an action whose document changed before it was sent, and sends nothing', async () => {
    const { world, send, navigate } = boundary();
    try {
      await world.initialize();
      navigate();
      const refusal = world.start('click', {}, 1_000).result;
      await expect(refusal).rejects.toBeInstanceOf(NodeBrowserActionError);
      await expect(refusal).rejects.toThrow('the action did not run');
      expect(send.mock.calls.some(([, params]) => String(params?.expression).includes('.handleAction('))).toBe(false);
    } finally { world.dispose(); }
  });
  it('waits for a navigation the action requested to replace the document', async () => {
    vi.useFakeTimers();
    const { world } = boundary({ requestNavigation: 1_000 });
    try {
      const result = world.start('click', {}, 1_000).result;
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(result).resolves.toEqual({
        value: true, navigated: NAVIGATED, document: { frameId: 'native-frame', loaderId: 'another-loader', url: 'https://approved.test/next?token=secret#part' },
      });
    } finally { world.dispose(); }
  });
  it('reports the address a requested navigation is still opening after the wait, asking the frame nothing more', async () => {
    vi.useFakeTimers();
    const { world, send } = boundary({ requestNavigation: null });
    try {
      const result = world.start('click', {}, 1_000).result;
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(result).resolves.toEqual({ value: true, navigated: OPENING, opening: true });
      expect(send.mock.calls.at(-1)?.[0]).toBe('Page.enable');
    } finally { world.dispose(); }
  });
  it('ends the navigation wait of a DOM action, page code and input at once when stopped', async () => {
    vi.useFakeTimers();
    const dom = boundary({ requestNavigation: null });
    const main = boundary({ requestNavigation: null });
    const input = boundary();
    try {
      const clicked = dom.world.start('click', {}, 1_000);
      const evaluated = main.world.evaluateMain('document.title');
      const pressed = input.world.input(async () => { input.request(null); });
      await vi.advanceTimersByTimeAsync(0);
      await clicked.cancel(new Error('stopped'));
      evaluated.cancel();
      pressed.cancel();
      await expect(clicked.result).resolves.toEqual({ value: true, navigated: OPENING, opening: true });
      await expect(evaluated.result).resolves.toEqual({ value: 'original page value', navigated: OPENING, opening: true });
      await expect(pressed.result).resolves.toEqual({ navigated: OPENING, opening: true });
    } finally { dom.world.dispose(); main.world.dispose(); input.world.dispose(); }
  });
  it('refuses an action the browser found no context for as one that did not run', async () => {
    const { world } = boundary({ contextMissing: true });
    try {
      const refusal = world.start('click', {}, 1_000).result;
      await expect(refusal).rejects.toBeInstanceOf(NodeBrowserActionError);
      await expect(refusal).rejects.toThrow('the action did not run');
    } finally { world.dispose(); }
  });
  it('refuses an action the page does not answer within its time limit as sent with an unknown result', async () => {
    vi.useFakeTimers();
    const { world } = boundary();
    try {
      const pressed = world.input(() => new Promise(() => {}));
      const failure = expect(pressed.result).rejects.toThrow(new NodeBrowserActionError(SENT_UNANSWERED));
      await vi.advanceTimersByTimeAsync(CDP_COMMAND_TIMEOUT_MS);
      await failure;
    } finally { world.dispose(); }
  });
  it('does not dispatch abandoned input after world initialization', async () => {
    const { world } = boundary();
    try {
      const send = vi.fn(async () => {});
      const pressed = world.input(send);
      pressed.cancel();
      const [result] = await Promise.allSettled([pressed.result]);
      expect(send).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: 'rejected', reason: new NodeBrowserActionError('Browser action cancelled.') });
    } finally { world.dispose(); }
  });
  it.each(['click', 'fill', 'type', 'scroll', 'select', 'upload_file'])('reports %s as unsent if preparation times out', async action => {
    const { world, send } = boundary({ treeUnanswered: true });
    try {
      const markSent = vi.fn();
      const refusal = world.start(action, {}, 1_000, undefined, markSent).result;
      await expect(refusal).rejects.toThrow(new NodeBrowserActionError(NOT_SENT_UNANSWERED));
      await expect(refusal).rejects.toHaveProperty('cause', expect.any(BrowserCommandTimeout));
      expect(markSent).not.toHaveBeenCalled();
      expect(send.mock.calls.some(([, params]) => String(params?.expression).includes('.handleAction('))).toBe(false);
    } finally { world.dispose(); }
  });
  it('marks a DOM action as sent when the command is issued, before waiting for its reply', async () => {
    const { world, send } = boundary();
    try {
      const markSent = vi.fn();
      await world.start('click', {}, 1_000, undefined, markSent).result;
      const index = send.mock.calls.findIndex(([, params]) => String(params?.expression).includes('.handleAction('));
      expect(index).toBeGreaterThan(0);
      expect(markSent).toHaveBeenCalledOnce();
      expect(markSent.mock.invocationCallOrder[0]).toBeGreaterThan(send.mock.invocationCallOrder[index - 1]);
      expect(markSent.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[index]);
    } finally { world.dispose(); }
  });
  it('reports the page still opening when an action in an embedded frame sends the top document to an address that never answers', async () => {
    vi.useFakeTimers();
    const { world, send } = boundary({ requestNavigation: null, embeddedIn: 'top-frame' });
    try {
      const result = world.start('click', {}, 1_000).result;
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(result).resolves.toEqual({ value: true, navigated: OPENING, opening: true });
      expect(send.mock.calls.at(-1)?.[0]).toBe('Page.enable');
    } finally { world.dispose(); }
  });
  it('acknowledges a cancellation once the document the action went to left the page', async () => {
    vi.useFakeTimers();
    const { world, navigate } = boundary({ requestNavigation: null });
    try {
      const operation = world.start('click', {}, 1_000);
      await vi.advanceTimersByTimeAsync(0);
      navigate();
      await expect(operation.cancel(new Error('stopped'))).resolves.toBeUndefined();
      await expect(operation.result).resolves.toEqual({
        value: true, navigated: NAVIGATED, document: { frameId: 'native-frame', loaderId: 'another-loader', url: 'https://approved.test/next?token=secret#part' },
      });
    } finally { world.dispose(); }
  });
  it.each(['OBJECT', 'EMBED'] as const)('follows keyboard focus into an %s element that owns a nested document', async nodeName => {
    const session = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { id: 'main', loaderId: 'L1', securityOrigin: 'https://approved.test', url: 'https://approved.test/' } } };
        }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
        if (method === 'Runtime.callFunctionOn') return { result: { objectId: 'obj-1' } };
        if (method === 'DOM.describeNode') {
          return { node: { nodeName, frameId: 'nested-frame', backendNodeId: 42 } };
        }
        if (method === 'Runtime.releaseObject') return {};
        throw new Error('Unexpected CDP method: ' + method);
      }),
    }) as unknown as CDPSession;
    const world = createNodeBrowserWorld({
      session, frameId: 'main', rootFrameId: 'main', loaderId: 'L1', frameHandle: 'f0', referenceBase: 0, source: '', assertActive() {},
    });
    try {
      await expect(world.focusTarget()).resolves.toEqual({ frame: 'nested-frame' });
      await expect(world.focusedNode()).resolves.toBeNull();
    } finally { world.dispose(); }
  });
  /** A document whose tree the browser describes as `tree`; `failing` refuses one command, after the document left when `leaves`. */
  function treeBoundary(tree: Record<string, unknown>, failing?: { method: string; message: string; leaves: boolean }) {
    let loaderId = 'L1';
    const refusal = failing && new Error(`Protocol error (${failing.method}): ${failing.message}`);
    const send = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === failing?.method) {
        if (failing.leaves) loaderId = 'L2';
        throw refusal;
      }
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main', loaderId, securityOrigin: 'https://approved.test', url: 'https://approved.test/' } } };
      }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Runtime.callFunctionOn') {
        return params.objectId ? { result: { value: 'read ' + String(params.objectId) } } : { result: { objectId: 'document' } };
      }
      if (method === 'DOM.describeNode') return { node: tree };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'node-' + String(params.backendNodeId) } };
      if (method === 'Runtime.releaseObject') return {};
      throw new Error('Unexpected CDP method: ' + method);
    });
    const session = Object.assign(new EventEmitter(), { send }) as unknown as CDPSession;
    const world = createNodeBrowserWorld({
      session, frameId: 'main', rootFrameId: 'main', loaderId: 'L1', frameHandle: 'f0', referenceBase: 0, source: '', assertActive() {},
    });
    return { world, send, refusal };
  }
  it('reads the elements it picks from the whole tree of the document and releases every object it held', async () => {
    const tree = { backendNodeId: 1, nodeName: '#document', localName: '', children: [
      { backendNodeId: 7, nodeName: 'INPUT', localName: 'input' }, { backendNodeId: 9, nodeName: 'INPUT', localName: 'input' }] };
    const { world, send } = treeBoundary(tree);
    try {
      await expect(world.inspectTree(() => [7, 9], element => element.nodeName)).resolves.toEqual({ document: tree, read: ['read node-7', 'read node-9'] });
      expect(send).toHaveBeenCalledWith('DOM.describeNode', { objectId: 'document', depth: -1, pierce: true });
      expect(send.mock.calls.filter(([method]) => method === 'Runtime.releaseObject').map(([, params]) => params))
        .toEqual([{ objectId: 'document' }, { objectId: 'node-7' }, { objectId: 'node-9' }]);
    } finally { world.dispose(); }
  });
  it('waits for the opening loader check before reading the document in an already created world', async () => {
    const { world, send } = treeBoundary({});
    const tree = Promise.withResolvers<void>();
    const read = send.getMockImplementation()!;
    send.mockImplementation(async (method, params) => {
      if (method !== 'Page.getFrameTree') return read(method, params);
      await tree.promise;
      return { frameTree: { frame: { id: 'main', loaderId: 'L2', securityOrigin: 'https://approved.test', url: 'https://approved.test/' } } };
    });
    try {
      const pending = expect(world.inspectTree(() => [], () => false)).rejects.toBeInstanceOf(PageChangedDuringObservation);
      const opening = send.mock.calls.map(([method]) => method);
      tree.resolve();
      await pending;
      expect(opening).toEqual(['Page.getFrameTree', 'Page.createIsolatedWorld']);
      expect(send.mock.calls.some(([method]) => method === 'Runtime.callFunctionOn')).toBe(false);
    } finally { world.dispose(); }
  });
  it.each([
    ['the frame left the page before its reading world was made', 'Page.createIsolatedWorld', 'No frame for given id found', false, true],
    ['the document left before it was read', 'Runtime.callFunctionOn', 'Cannot find context with specified id', false, true],
    ['the document left while its tree was described', 'DOM.describeNode', 'Could not find object with given id', true, true],
    ['the document left while an element was resolved', 'DOM.resolveNode', 'No node with given id found', true, true],
    ['the document left while the objects of a finished read were released', 'Runtime.releaseObject', 'Could not find object with given id', true, true],
    ['the browser refused to release an object of a document that is still there', 'Runtime.releaseObject', 'Internal error', false, false],
    ['the browser refused to make the reading world for another reason', 'Page.createIsolatedWorld', 'Could not create isolated world', false, false],
    ['the browser refused the read for another reason', 'Runtime.callFunctionOn', 'Internal error', false, false],
    ['the browser refused to describe a document that is still there', 'DOM.describeNode', 'Internal error', false, false],
  ] as const)('reads a document whose read failed because %s', async (_label, method, message, leaves, changed) => {
    const { world, refusal } = treeBoundary({ backendNodeId: 1, nodeName: '#document', localName: '' }, { method, message, leaves });
    try {
      const failure = await world.inspectTree(() => [7], element => element.nodeName).then(() => undefined, (error: unknown) => error);
      // A change of the page is observed again; any other refusal is the read's failure as the browser gave it.
      expect([failure instanceof PageChangedDuringObservation, failure === refusal]).toEqual([changed, !changed]);
    } finally { world.dispose(); }
  });

  it('refuses focusTarget when the document leaves while Runtime.releaseObject is in flight', async () => {
    let loaderId = 'L1';
    const events = new EventEmitter();
    const send = vi.fn(async (method: string) => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main', loaderId, securityOrigin: 'https://approved.test', url: 'https://approved.test/' } } };
      }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Runtime.callFunctionOn') return { result: { objectId: 'focused-1' } };
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 12, nodeName: 'INPUT', localName: 'input' } };
      if (method === 'Runtime.releaseObject') {
        await Promise.resolve();
        loaderId = 'L2';
        events.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'L2', url: 'https://evil.test/' } });
        return {};
      }
      throw new Error('Unexpected CDP method: ' + method);
    });
    const session = Object.assign(events, { send }) as unknown as CDPSession;
    const world = createNodeBrowserWorld({
      session, frameId: 'main', rootFrameId: 'main', loaderId: 'L1', frameHandle: 'f0', referenceBase: 0, source: '', assertActive() {},
    });
    try {
      await expect(world.focusTarget()).rejects.toBeInstanceOf(PageChangedDuringObservation);
    } finally {
      world.dispose();
    }
  });

  it('returns null from callOnNode when the document leaves while Runtime.releaseObject is in flight', async () => {
    let loaderId = 'L1';
    const events = new EventEmitter();
    const send = vi.fn(async (method: string) => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main', loaderId, securityOrigin: 'https://approved.test', url: 'https://approved.test/' } } };
      }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'node-77' } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: { present: true, value: { insert: 'secret' } } } };
      if (method === 'Runtime.releaseObject') {
        await Promise.resolve();
        loaderId = 'L2';
        events.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'L2', url: 'https://evil.test/' } });
        return {};
      }
      throw new Error('Unexpected CDP method: ' + method);
    });
    const session = Object.assign(events, { send }) as unknown as CDPSession;
    const world = createNodeBrowserWorld({
      session, frameId: 'main', rootFrameId: 'main', loaderId: 'L1', frameHandle: 'f0', referenceBase: 0, source: '', assertActive() {},
    });
    try {
      await expect(world.callOnNode(77, () => ({ insert: 'secret' }), null)).resolves.toBeNull();
    } finally {
      world.dispose();
    }
  });

  it('sends Input.insertText only while the original document remains in the frame', async () => {
    let loaderId = 'L1';
    const events = new EventEmitter();
    const inserted: string[] = [];
    const send = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main', loaderId, securityOrigin: 'https://approved.test', url: 'https://approved.test/' } } };
      }
      if (method === 'Input.insertText') {
        inserted.push(String(params.text));
        return {};
      }
      throw new Error('Unexpected CDP method: ' + method);
    });
    const session = Object.assign(events, { send }) as unknown as CDPSession;
    const world = createNodeBrowserWorld({
      session, frameId: 'main', rootFrameId: 'main', loaderId: 'L1', frameHandle: 'f0', referenceBase: 0, source: '', assertActive() {},
    });
    try {
      await expect(world.insertText('first')).resolves.toBe(true);
      loaderId = 'L2';
      events.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'L2', url: 'https://evil.test/' } });
      await expect(world.insertText('second')).resolves.toBe(false);
      expect(inserted).toEqual(['first']);
    } finally {
      world.dispose();
    }
  });
});
