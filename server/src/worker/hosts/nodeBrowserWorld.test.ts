import { EventEmitter } from 'node:events';
import type { CDPSession } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNodeBrowserWorld, NodeBrowserActionError } from './nodeBrowserWorld';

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
} = {}) {
  const events = new EventEmitter();
  let loaderId = 'original-loader';
  let url = 'https://approved.test/report';
  const navigate = () => {
    loaderId = 'another-loader';
    url = 'https://approved.test/next?token=secret#part';
    events.emit('Runtime.executionContextsCleared', {});
    events.emit('Page.frameNavigated', { frame: { id: 'native-frame', loaderId, url } });
  };
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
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
      if (action && options.requestNavigation !== undefined) {
        events.emit('Page.frameRequestedNavigation', { frameId: 'native-frame', reason: 'scriptInitiated',
          url: 'https://approved.test/next?token=secret', disposition: 'currentTab' });
        const delay = options.requestNavigation;
        if (delay !== null) setTimeout(navigate, delay);
      }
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
  const world = createNodeBrowserWorld({ session, frameId: 'native-frame', loaderId,
    frameHandle: 'f0', referenceBase: 0, source: '', assertActive() {} });
  return { world, send, navigate };
}

afterEach(() => { vi.useRealTimers(); });

describe('native browser main world identity', () => {
  it('dispatches page code into the exact original default context', async () => {
    const { world, send } = boundary();
    try {
      await expect(world.evaluateMain('document.title')).resolves.toEqual({ value: 'original page value' });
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
      await expect(world.evaluateMain('document.title')).rejects.toThrow('main world identity');
      expect(send.mock.calls.some(([, params]) => params?.expression === 'document.title')).toBe(false);
    } finally { world.dispose(); }
  });
  it('keeps the native page exception as an action failure', async () => {
    const { world } = boundary({ exception: true });
    try { await expect(world.evaluateMain('document.title')).rejects.toBeInstanceOf(NodeBrowserActionError); }
    finally { world.dispose(); }
  });
  it('keeps the page exception as the failure when the document changed meanwhile', async () => {
    const { world } = boundary({ exception: true, navigate: true });
    try { await expect(world.evaluateMain('document.title')).rejects.toThrow('Original page exception'); }
    finally { world.dispose(); }
  });
  it('returns the result with the new address when the original loader changes', async () => {
    const { world } = boundary({ navigate: true });
    try { await expect(world.evaluateMain('document.title')).resolves.toEqual({ value: 'original page value', navigated: NAVIGATED }); }
    finally { world.dispose(); }
  });
  it('checks the original document again after a DOM action completes', async () => {
    const { world, send } = boundary();
    try {
      await expect(world.start('click', {}).result).resolves.toEqual({ value: true });
      expect(send).toHaveBeenLastCalledWith('Page.getFrameTree');
    } finally { world.dispose(); }
  });
  it('returns the DOM result with the new address after navigation during the original action', async () => {
    const { world } = boundary({ domNavigate: true });
    try { await expect(world.start('click', {}).result).resolves.toEqual({ value: true, navigated: NAVIGATED }); }
    finally { world.dispose(); }
  });
  it('reports a sent action whose document left before it answered as a navigation', async () => {
    const { world } = boundary({ destroyed: true });
    try { await expect(world.start('click', {}).result).resolves.toEqual({ navigated: NAVIGATED }); }
    finally { world.dispose(); }
  });
  it('refuses an action whose document changed before it was sent, and sends nothing', async () => {
    const { world, send, navigate } = boundary();
    try {
      await world.initialize();
      navigate();
      const refusal = world.start('click', {}).result;
      await expect(refusal).rejects.toBeInstanceOf(NodeBrowserActionError);
      await expect(refusal).rejects.toThrow('the action did not run');
      expect(send.mock.calls.some(([, params]) => String(params?.expression).includes('.handleAction('))).toBe(false);
    } finally { world.dispose(); }
  });
  it('waits for a navigation the action requested to replace the document', async () => {
    vi.useFakeTimers();
    const { world } = boundary({ requestNavigation: 1_000 });
    try {
      const result = world.start('click', {}).result;
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(result).resolves.toEqual({ value: true, navigated: NAVIGATED });
    } finally { world.dispose(); }
  });
  it('reports a requested navigation that has not replaced the document after the wait', async () => {
    vi.useFakeTimers();
    const { world } = boundary({ requestNavigation: null });
    try {
      const result = world.start('click', {}).result;
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(result).resolves.toEqual({ value: true, navigated: 'The action was sent and the page started navigating to '
        + 'https://approved.test/next. Take a fresh snapshot before acting; do not replay the action.' });
    } finally { world.dispose(); }
  });
  it('acknowledges a cancellation once the document the action went to left the page', async () => {
    vi.useFakeTimers();
    const { world, navigate } = boundary({ requestNavigation: null });
    try {
      const operation = world.start('click', {});
      await vi.advanceTimersByTimeAsync(0);
      navigate();
      await expect(operation.cancel(new Error('stopped'))).resolves.toBeUndefined();
      await expect(operation.result).resolves.toEqual({ value: true, navigated: NAVIGATED });
    } finally { world.dispose(); }
  });
});
