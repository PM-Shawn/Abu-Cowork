import type { CDPSession } from 'playwright-core';
import { RuntimeCapabilityFailure } from '@/core/tools/runtimeCapabilityFailure';
import { normalizeBrowserOrigin } from '@/core/permissions/browserToolPolicy';

interface NativeFrameTree {
  frame: { id: string; loaderId: string; securityOrigin: string; url: string };
  childFrames?: NativeFrameTree[];
}

export class NodeBrowserActionError extends Error {}

/** One native document's isolated world. Callers own both result and cancel ACK. */
export function createNodeBrowserWorld(options: {
  session: CDPSession;
  frameId: string;
  loaderId: string;
  frameHandle: string;
  referenceBase: number;
  source: string;
  assertActive(): void;
}) {
  options = Object.freeze({ ...options });
  if (!Number.isSafeInteger(options.referenceBase) || options.referenceBase < 0
    || !/^f\d+$/.test(options.frameHandle) || !options.frameId || !options.loaderId || typeof options.source !== 'string') {
    throw new RuntimeCapabilityFailure('Invalid native browser world identity');
  }
  const contexts = new Map<number, { uniqueId: string; frameId: string; name: string; isDefault: boolean }>();
  const worldName = `abu-browser-${options.referenceBase}`;
  let uniqueContextId: string | undefined;
  let initializing: Promise<void> | undefined;
  let operationSequence = 0;
  const pending = new Set<Promise<unknown>>();
  let disposed = false;

  const created = (event: { context: { id: number; uniqueId: string; name: string; auxData?: unknown } }) => {
    const auxiliary = event.context.auxData as { frameId?: unknown; isDefault?: unknown } | undefined;
    if (typeof auxiliary?.frameId === 'string') contexts.set(event.context.id, {
      uniqueId: event.context.uniqueId, frameId: auxiliary.frameId, name: event.context.name,
      isDefault: auxiliary.isDefault === true,
    });
  };
  const destroyed = (event: { executionContextId: number }) => { contexts.delete(event.executionContextId); };
  const cleared = () => { contexts.clear(); };
  options.session.on('Runtime.executionContextCreated', created);
  options.session.on('Runtime.executionContextDestroyed', destroyed);
  options.session.on('Runtime.executionContextsCleared', cleared);

  async function currentFrame() {
    options.assertActive();
    if (disposed) throw new RuntimeCapabilityFailure('Browser world is disposed');
    const result = await options.session.send('Page.getFrameTree');
    const find = (tree: NativeFrameTree): NativeFrameTree['frame'] | undefined => {
      if (tree.frame.id === options.frameId) return tree.frame;
      for (const child of tree.childFrames ?? []) {
        const frame = find(child);
        if (frame) return frame;
      }
      return undefined;
    };
    const frame = find(result.frameTree);
    if (!frame || frame.loaderId !== options.loaderId) throw new RuntimeCapabilityFailure('Browser document changed; observe it again');
    const origin = normalizeBrowserOrigin(frame.securityOrigin);
    if (!origin) throw new RuntimeCapabilityFailure('Browser frame has no authorized web origin');
    options.assertActive();
    return { ...frame, origin };
  }
  async function evaluate(expression: string): Promise<unknown> {
    if (!uniqueContextId || ![...contexts.values()].some(value => value.uniqueId === uniqueContextId)) {
      throw new RuntimeCapabilityFailure('Browser execution context changed; observe it again');
    }
    const response = await options.session.send('Runtime.evaluate', {
      expression, uniqueContextId, returnByValue: true, awaitPromise: true,
    });
    if (response.exceptionDetails) {
      throw new NodeBrowserActionError(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    }
    return response.result.value;
  }
  function initialize(): Promise<void> {
    initializing ??= (async () => {
      await currentFrame();
      await options.session.send('Runtime.enable');
      const world = await options.session.send('Page.createIsolatedWorld', {
        frameId: options.frameId, worldName, grantUniveralAccess: false,
      });
      const context = contexts.get(world.executionContextId);
      if (!context || context.frameId !== options.frameId || context.name !== worldName || !context.uniqueId) {
        throw new RuntimeCapabilityFailure('Browser isolated world identity is unavailable');
      }
      uniqueContextId = context.uniqueId;
      await currentFrame();
      await evaluate(`globalThis.__ABU_ELECTRON_BROWSER_RUNTIME__ = ${JSON.stringify({ referenceBase: options.referenceBase, nativeFrames: true })};\n${options.source}`);
      if (await evaluate('typeof globalThis.__ABU_ELECTRON_BROWSER_RUNTIME__?.handleAction === "function"') !== true) {
        throw new RuntimeCapabilityFailure('Browser content runtime did not initialize');
      }
    })();
    return initializing;
  }
  function start(action: string, payload: Record<string, unknown>) {
    if (!Number.isSafeInteger(++operationSequence)) throw new RuntimeCapabilityFailure('Browser operation identities exhausted');
    const id = String(operationSequence);
    let cancelled = false;
    let cancellationReason: unknown;
    let issued = false;
    const result = (async () => {
      await initialize();
      await currentFrame();
      if (cancelled) throw cancellationReason;
      issued = true;
      const value = await evaluate(`if (globalThis.__ABU_ELECTRON_BROWSER_RUNTIME__?.referenceBase !== ${options.referenceBase}) throw new Error('Browser document changed');\n`
        + `globalThis.__ABU_ELECTRON_BROWSER_RUNTIME__.handleAction(${JSON.stringify(action)}, ${JSON.stringify({ ...payload, __abuOperationId: id, __abuFrameId: options.frameHandle })})`);
      await currentFrame();
      return value;
    })();
    pending.add(result);
    void result.then(() => { pending.delete(result); }, () => { pending.delete(result); });
    return Object.freeze({ id, result, async cancel(reason: unknown = new Error('Browser action cancelled before dispatch')): Promise<void> {
      cancelled = true;
      cancellationReason = reason;
      if (issued) await evaluate(`if (globalThis.__ABU_ELECTRON_BROWSER_RUNTIME__?.referenceBase === ${options.referenceBase}) globalThis.__ABU_ELECTRON_BROWSER_RUNTIME__.cancelAction(${JSON.stringify(id)})`);
    } });
  }
  function evaluateMain(expression: string): Promise<unknown> {
    const original = (async () => {
      await initialize();
      await currentFrame();
      const main = [...contexts.values()].filter(context => context.frameId === options.frameId && context.isDefault);
      if (main.length !== 1 || !main[0].uniqueId) throw new RuntimeCapabilityFailure('Browser main world identity is unavailable');
      const response = await options.session.send('Runtime.evaluate', { expression, uniqueContextId: main[0].uniqueId,
        returnByValue: true, awaitPromise: true, userGesture: true, timeout: 60_000 });
      if (response.exceptionDetails) throw new NodeBrowserActionError(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
      await currentFrame();
      return response.result.value;
    })();
    pending.add(original);
    void original.then(() => { pending.delete(original); }, () => { pending.delete(original); });
    return original;
  }
  async function inspect<T>(read: () => T): Promise<T> {
    const before = await currentFrame();
    const { executionContextId } = await options.session.send('Page.createIsolatedWorld', {
      frameId: options.frameId, worldName: 'abu-browser-inspection',
    });
    const result = await options.session.send('Runtime.callFunctionOn', {
      executionContextId, functionDeclaration: read.toString(), returnByValue: true,
    });
    if (result.exceptionDetails || (await currentFrame()).url !== before.url) {
      throw new RuntimeCapabilityFailure('Browser document changed during inspection');
    }
    return result.result.value as T;
  }
  return Object.freeze({ initialize, currentFrame, start, evaluateMain, inspect, dispose(): void {
    if (pending.size) throw new RuntimeCapabilityFailure('Browser operations must finish before releasing their world');
    disposed = true;
    options.session.off('Runtime.executionContextCreated', created);
    options.session.off('Runtime.executionContextDestroyed', destroyed);
    options.session.off('Runtime.executionContextsCleared', cleared);
    contexts.clear();
  } });
}
