import { EventEmitter } from 'node:events';
import type { CDPSession } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { createNodeBrowserWorld, NodeBrowserActionError } from './nodeBrowserWorld';

function boundary(options: { main?: boolean; exception?: boolean; navigate?: boolean; domNavigate?: boolean } = {}) {
  const events = new EventEmitter();
  let loaderId = 'original-loader';
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === 'Page.getFrameTree') return { frameTree: {
      frame: { id: 'native-frame', loaderId, securityOrigin: 'https://approved.test', url: 'https://approved.test/report' },
    } };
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
      if (options.domNavigate && String(params?.expression).includes('.handleAction(')) loaderId = 'another-loader';
      if (params?.uniqueContextId === 'original-main-context') {
        if (options.navigate) loaderId = 'another-loader';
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
  return { world, send };
}

describe('native browser main world identity', () => {
  it('dispatches page code into the exact original default context', async () => {
    const { world, send } = boundary();
    try {
      await expect(world.evaluateMain('document.title')).resolves.toBe('original page value');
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
  it('refuses a result after the original loader changes', async () => {
    const { world } = boundary({ navigate: true });
    try { await expect(world.evaluateMain('document.title')).rejects.toThrow('document changed'); }
    finally { world.dispose(); }
  });
  it('checks the original document again after a DOM action completes', async () => {
    const { world, send } = boundary();
    try {
      await expect(world.start('click', {}).result).resolves.toBe(true);
      expect(send).toHaveBeenLastCalledWith('Page.getFrameTree');
    } finally { world.dispose(); }
  });
  it('refuses a DOM result after navigation during the original action', async () => {
    const { world } = boundary({ domNavigate: true });
    try { await expect(world.start('click', {}).result).rejects.toThrow('document changed'); }
    finally { world.dispose(); }
  });
});
