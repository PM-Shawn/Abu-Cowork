import { EventEmitter } from 'node:events';
import type { CDPSession } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNodeBrowserWorld, NodeBrowserActionError, NOT_SENT_UNANSWERED, PageChangedDuringObservation, SENT_UNANSWERED } from './nodeBrowserWorld';
import { BrowserCommandTimeout, CDP_COMMAND_TIMEOUT_MS } from './cdpLimit';

const NAVIGATED = 'The action was sent and the page navigated to https://approved.test/next. '
  + 'Take a fresh snapshot before acting; do not replay the action.';

function boundary(options: {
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
    if (method === 'Page.getFrameTree') return { frameTree: {
      frame: { id: 'native-frame', loaderId, securityOrigin: 'https://approved.test', url },
    } };
    if (method === 'Page.enable') return {};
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
    frameHandle: options.embeddedIn ? 'f1000001' : 'f0', referenceBase: 0, source: '', assertActive() {} });
  return { world, send, navigate, request };
}

const OPENING = 'The action was sent and the page is still opening https://approved.test/next. '
  + 'Observe it again later; do not replay the action.';

afterEach(() => { vi.useRealTimers(); });

describe('native browser main world identity', () => {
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
  it('refuses an action as one that did not run when the browser leaves a command unanswered before it is sent', async () => {
    const { world, send } = boundary({ treeUnanswered: true });
    try {
      const refusal = world.start('click', {}, 1_000).result;
      await expect(refusal).rejects.toThrow(new NodeBrowserActionError(NOT_SENT_UNANSWERED));
      await expect(refusal).rejects.toHaveProperty('cause', expect.any(BrowserCommandTimeout));
      expect(send.mock.calls.some(([, params]) => String(params?.expression).includes('.handleAction('))).toBe(false);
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
});
