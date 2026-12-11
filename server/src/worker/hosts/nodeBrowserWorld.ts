import type { CDPSession } from 'playwright-core';
import { RuntimeCapabilityFailure } from '@/core/tools/runtimeCapabilityFailure';
import { normalizeBrowserOrigin } from '@/core/permissions/browserToolPolicy';

interface NativeFrameTree {
  frame: { id: string; loaderId: string; securityOrigin: string; url: string };
  childFrames?: NativeFrameTree[];
}

export class NodeBrowserActionError extends Error {}

/**
 * What an action sent to the page came to. `navigated` tells the model that the document it acted on is gone or
 * going, and where its frame went; `value` is absent when the document left before the action could answer.
 */
export interface NodeBrowserActionOutcome { value?: unknown; navigated?: string }

const NOT_SENT = 'The page changed before the action was sent; the action did not run. Take a fresh snapshot before acting.';
/** How long a navigation the action requested may take to replace the document before the action returns. */
const NAVIGATION_SETTLE_MS = 30_000;

/** Origin and path of an address; query and fragment can carry the page's secrets. */
function addressOf(url: string): string {
  if (!URL.canParse(url)) return 'an unreadable address';
  const parsed = new URL(url);
  return ['http:', 'https:'].includes(parsed.protocol) ? parsed.origin + parsed.pathname : parsed.protocol;
}

/** The page navigated or its frames changed while they were being read; reading again later can succeed. */
export class PageChangedDuringObservation extends RuntimeCapabilityFailure {
  constructor(message: string) {
    super(message);
    this.name = 'PageChangedDuringObservation';
  }
}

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

  /** This world's frame as the frame tree shows it now, whichever document it holds; undefined once it left the page. */
  async function nativeFrame() {
    const result = await options.session.send('Page.getFrameTree');
    const find = (tree: NativeFrameTree): NativeFrameTree['frame'] | undefined => {
      if (tree.frame.id === options.frameId) return tree.frame;
      for (const child of tree.childFrames ?? []) {
        const frame = find(child);
        if (frame) return frame;
      }
      return undefined;
    };
    return find(result.frameTree);
  }
  /** This world's document as the frame tree shows it now, or undefined once the frame holds another document. */
  async function liveFrame() {
    const frame = await nativeFrame();
    return frame?.loaderId === options.loaderId ? frame : undefined;
  }
  async function currentFrame(changed: Error = new PageChangedDuringObservation('Browser document changed; observe it again')) {
    options.assertActive();
    if (disposed) throw new RuntimeCapabilityFailure('Browser world is disposed');
    const frame = await liveFrame();
    if (!frame) throw changed;
    const origin = normalizeBrowserOrigin(frame.securityOrigin);
    if (!origin) throw new RuntimeCapabilityFailure('Browser frame has no authorized web origin');
    options.assertActive();
    return { ...frame, origin };
  }
  /** This world's execution context, checked before anything is sent into it. */
  function worldContext(changed: Error = new RuntimeCapabilityFailure('Browser execution context changed; observe it again')): string {
    if (!uniqueContextId || ![...contexts.values()].some(value => value.uniqueId === uniqueContextId)) throw changed;
    return uniqueContextId;
  }
  async function evaluate(expression: string, context = worldContext()): Promise<unknown> {
    const response = await options.session.send('Runtime.evaluate', {
      expression, uniqueContextId: context, returnByValue: true, awaitPromise: true,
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
  /** This world's document before an action is sent; once it changed, a refusal the model reads. */
  function unsent() {
    return currentFrame(new NodeBrowserActionError(NOT_SENT));
  }
  /** Initializes this world for an action, with the refusal of `unsent` once its document changed. */
  async function prepare(): Promise<void> {
    const [ready] = await Promise.allSettled([initialize()]);
    await unsent();
    if (ready.status === 'rejected') throw ready.reason;
  }
  /**
   * Sends an action and reports what it came to. A navigation of this frame that the page requests meanwhile is
   * waited for until it replaces the document, stops or ends with `abandoned`. Once the frame holds another document
   * the action's own failure is that document leaving, and the outcome names where the frame went; an exception the
   * page raised is still the action's failure.
   */
  async function issue(send: () => Promise<unknown>, abandoned?: Promise<void>): Promise<NodeBrowserActionOutcome> {
    let requested: string | undefined;
    const settled = Promise.withResolvers<void>();
    const onRequested = (event: { frameId: string; url: string; disposition: string }) => {
      if (event.frameId === options.frameId && event.disposition === 'currentTab') requested = event.url;
    };
    const onEnded = (event: { frameId?: string; frame?: { id: string } }) => {
      if (requested !== undefined && (event.frameId ?? event.frame?.id) === options.frameId) settled.resolve();
    };
    const ending = ['Page.frameNavigated', 'Page.navigatedWithinDocument', 'Page.frameStoppedLoading', 'Page.frameDetached'] as const;
    options.session.on('Page.frameRequestedNavigation', onRequested);
    for (const event of ending) options.session.on(event, onEnded);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const [sent] = await Promise.allSettled([send()]);
      // A command answered after the action carries the navigation requests the action made before its answer.
      await options.session.send('Page.enable');
      let pendingNavigation = false;
      if (requested !== undefined) {
        const expired = new Promise<'expired'>(resolve => { timer = setTimeout(() => resolve('expired'), NAVIGATION_SETTLE_MS); });
        pendingNavigation = await Promise.race([settled.promise, expired, ...(abandoned ? [abandoned] : [])]) === 'expired';
      }
      options.assertActive();
      if (disposed) throw new RuntimeCapabilityFailure('Browser world is disposed');
      const frame = await nativeFrame();
      options.assertActive();
      const target = options.frameHandle === 'f0' ? 'the page' : 'the embedded region';
      const notice = (change: string) => `The action was sent and ${target} ${change}. Take a fresh snapshot before acting; do not replay the action.`;
      if (frame?.loaderId === options.loaderId) {
        if (sent.status === 'rejected') throw sent.reason;
        if (!normalizeBrowserOrigin(frame.securityOrigin)) throw new RuntimeCapabilityFailure('Browser frame has no authorized web origin');
        return pendingNavigation ? { value: sent.value, navigated: notice(`started navigating to ${addressOf(requested!)}`) } : { value: sent.value };
      }
      if (sent.status === 'rejected' && sent.reason instanceof NodeBrowserActionError) throw sent.reason;
      return { ...(sent.status === 'fulfilled' ? { value: sent.value } : {}),
        navigated: notice(frame ? `navigated to ${addressOf(frame.url)}` : 'left the page') };
    } finally {
      clearTimeout(timer);
      options.session.off('Page.frameRequestedNavigation', onRequested);
      for (const event of ending) options.session.off(event, onEnded);
    }
  }
  function start(action: string, payload: Record<string, unknown>) {
    if (!Number.isSafeInteger(++operationSequence)) throw new RuntimeCapabilityFailure('Browser operation identities exhausted');
    const id = String(operationSequence);
    let cancelled = false;
    let cancellationReason: unknown;
    let issued = false;
    const abandoned = Promise.withResolvers<void>();
    const result = (async () => {
      await prepare();
      if (cancelled) throw cancellationReason;
      const context = worldContext(new NodeBrowserActionError(NOT_SENT));
      issued = true;
      return issue(() => evaluate(`if (globalThis.__ABU_ELECTRON_BROWSER_RUNTIME__?.referenceBase !== ${options.referenceBase}) throw new Error(${JSON.stringify(NOT_SENT)});\n`
        + `globalThis.__ABU_ELECTRON_BROWSER_RUNTIME__.handleAction(${JSON.stringify(action)}, ${JSON.stringify({ ...payload, __abuOperationId: id, __abuFrameId: options.frameHandle })})`, context),
      abandoned.promise);
    })();
    pending.add(result);
    void result.then(() => { pending.delete(result); }, () => { pending.delete(result); });
    return Object.freeze({ id, result, async cancel(reason: unknown = new Error('Browser action cancelled before dispatch')): Promise<void> {
      cancelled = true;
      cancellationReason = reason;
      abandoned.resolve();
      if (!issued) return;
      const [sent] = await Promise.allSettled([evaluate(`if (globalThis.__ABU_ELECTRON_BROWSER_RUNTIME__?.referenceBase === ${options.referenceBase}) globalThis.__ABU_ELECTRON_BROWSER_RUNTIME__.cancelAction(${JSON.stringify(id)})`)]);
      // A document that left the page took the action with it; there is nothing left to cancel.
      if (sent.status === 'rejected' && await liveFrame()) throw sent.reason;
    } });
  }
  function evaluateMain(expression: string): Promise<NodeBrowserActionOutcome> {
    const original = (async () => {
      await prepare();
      const main = [...contexts.values()].filter(context => context.frameId === options.frameId && context.isDefault);
      if (main.length !== 1 || !main[0].uniqueId) throw new RuntimeCapabilityFailure('Browser main world identity is unavailable');
      return issue(async () => {
        const response = await options.session.send('Runtime.evaluate', { expression, uniqueContextId: main[0].uniqueId,
          returnByValue: true, awaitPromise: true, userGesture: true, timeout: 60_000 });
        if (response.exceptionDetails) throw new NodeBrowserActionError(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
        return response.result.value;
      });
    })();
    pending.add(original);
    void original.then(() => { pending.delete(original); }, () => { pending.delete(original); });
    return original;
  }
  async function inspectionWorld(): Promise<number> {
    return (await options.session.send('Page.createIsolatedWorld', { frameId: options.frameId, worldName: 'abu-browser-inspection' }))
      .executionContextId;
  }
  async function inspect<T>(read: () => T): Promise<T> {
    const before = await currentFrame();
    const result = await options.session.send('Runtime.callFunctionOn', {
      executionContextId: await inspectionWorld(), functionDeclaration: read.toString(), returnByValue: true,
    });
    if (result.exceptionDetails || (await currentFrame()).url !== before.url) {
      throw new PageChangedDuringObservation('Browser document changed during inspection');
    }
    return result.result.value as T;
  }
  /** The backend identity of the node `find` returns in this document, or null when it returns null. */
  async function inspectNode(find: () => Node | null): Promise<number | null> {
    const before = await currentFrame();
    const result = await options.session.send('Runtime.callFunctionOn', {
      executionContextId: await inspectionWorld(), functionDeclaration: find.toString(), returnByValue: false,
    });
    if (result.exceptionDetails) throw new PageChangedDuringObservation('Browser document changed during inspection');
    const objectId = result.result.objectId;
    const backendNodeId = objectId ? (await options.session.send('DOM.describeNode', { objectId })).node.backendNodeId : null;
    if (objectId) await options.session.send('Runtime.releaseObject', { objectId });
    if ((await currentFrame()).url !== before.url) throw new PageChangedDuringObservation('Browser document changed during inspection');
    return backendNodeId;
  }
  /**
   * Calls `call` with the node itself in this document's inspection world. Null when the document or the node is no
   * longer on the page.
   */
  async function callOnNode<A, R>(backendNodeId: number, call: (node: Node, argument: A) => R, argument: A): Promise<{ value: R } | null> {
    const present = async () => {
      options.assertActive();
      if (disposed || !await liveFrame()) return false;
      await options.session.send('DOM.getDocument', { depth: 0 });
      const [nodeId] = (await options.session.send('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [backendNodeId] })).nodeIds;
      return nodeId !== 0;
    };
    if (!await present()) return null;
    const [called] = await Promise.allSettled([(async () => {
      const { object } = await options.session.send('DOM.resolveNode', { backendNodeId, executionContextId: await inspectionWorld() });
      if (!object.objectId) throw new RuntimeCapabilityFailure('Browser node has no object in its document');
      const result = await options.session.send('Runtime.callFunctionOn', {
        objectId: object.objectId, functionDeclaration: call.toString(), arguments: [{ objectId: object.objectId }, { value: argument }],
        returnByValue: true,
      });
      // The call can make the document leave, as a field that submits its form does; its objects leave with it.
      const [released] = await Promise.allSettled([options.session.send('Runtime.releaseObject', { objectId: object.objectId })]);
      if (released.status === 'rejected' && await present()) throw released.reason;
      return result;
    })()]);
    if (called.status === 'rejected') {
      // The document or the node can leave the page between the check and the call; only then is the call refused.
      if (await present()) throw called.reason;
      return null;
    }
    const result = called.value;
    if (result.exceptionDetails) {
      throw new RuntimeCapabilityFailure('Browser node call failed: ' + (result.exceptionDetails.exception?.description ?? result.exceptionDetails.text));
    }
    return { value: result.result.value as R };
  }
  return Object.freeze({ initialize, currentFrame, unsent, issue, start, evaluateMain, inspect, inspectNode, callOnNode, dispose(): void {
    if (pending.size) throw new RuntimeCapabilityFailure('Browser operations must finish before releasing their world');
    disposed = true;
    options.session.off('Runtime.executionContextCreated', created);
    options.session.off('Runtime.executionContextDestroyed', destroyed);
    options.session.off('Runtime.executionContextsCleared', cleared);
    contexts.clear();
  } });
}
