import type { CDPSession } from 'playwright-core';
import { RuntimeCapabilityFailure } from '@/core/tools/runtimeCapabilityFailure';
import { normalizeBrowserOrigin } from '@/core/permissions/browserToolPolicy';
import { BrowserCommandTimeout, CDP_COMMAND_TIMEOUT_MS, within } from './cdpLimit';

interface NativeFrameTree {
  frame: { id: string; loaderId: string; securityOrigin: string; url: string };
  childFrames?: NativeFrameTree[];
}

export class NodeBrowserActionError extends Error {}

/**
 * What an action sent to the page came to. `navigated` tells the model that the document it acted on is gone or
 * going, and where its frame went; `value` is absent when the document left before the action could answer.
 * `opening` is set while the navigation the action started has not replaced the document yet; the browser defers
 * page commands until it does.
 */
/**
 * What an action did. `stopped`: a navigation it requested ended with no document committed, as a download, a 204
 * answer or a cancelled load ends. `document`: the native frame and document a navigation the action requested
 * committed.
 */
export interface NodeBrowserActionOutcome {
  value?: unknown;
  navigated?: string;
  opening?: boolean;
  stopped?: boolean;
  document?: { frameId: string; loaderId: string; url: string; securityOrigin?: string };
}

export const NOT_SENT = 'The page changed before the action was sent; the action did not run. Take a fresh snapshot before acting.';
/** The browser left a command unanswered before the action reached the page. */
export const NOT_SENT_UNANSWERED = 'The browser did not answer before the action was sent; the action did not run. Observe the page again later.';
/** The browser left a command unanswered after the action reached the page. */
export const SENT_UNANSWERED = 'The action was sent and the browser did not answer within the time limit; its result is unknown. '
  + 'Observe the page again later; do not replay the action.';

/** The refusal the model reads for a command the browser left unanswered; any other failure as it is. */
function unanswered(error: unknown, text: string): unknown {
  return error instanceof BrowserCommandTimeout ? new NodeBrowserActionError(text, { cause: error }) : error;
}
/** How long a navigation the action requested may take to replace the document before the action returns. */
export const NAVIGATION_SETTLE_MS = 10_000;
/** How long page code an action runs may take, beyond the action's own time limit. */
const ACTION_MARGIN_MS = 5_000;
/** The page code of `execute_js` runs at most this long; the browser ends it then. */
const PAGE_CODE_TIMEOUT_MS = 60_000;

/** True when the browser refused an evaluation because its context was gone before it ran. */
function contextMissing(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Cannot find context with specified id');
}
/** True when the browser refused a command because the frame it names had left the page. */
function frameMissing(error: unknown): boolean {
  return error instanceof Error && error.message.includes('No frame for given id found');
}

/** Origin and path of an address; query and fragment can carry the page's secrets. */
export function addressOf(url: string): string {
  if (!URL.canParse(url)) return 'an unreadable address';
  const parsed = new URL(url);
  return ['http:', 'https:'].includes(parsed.protocol) ? parsed.origin + parsed.pathname : parsed.protocol;
}

/** A node of a document as `DOM.describeNode` with `pierce` gives it. */
export interface DescribedNode {
  backendNodeId: number;
  nodeName: string;
  localName: string;
  isSVG?: boolean;
  attributes?: string[];
  baseURL?: string;
  children?: DescribedNode[];
  shadowRoots?: DescribedNode[];
  shadowRootType?: string;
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
  /** The top frame of `session`; while a navigation it requested is pending, the session answers no command. */
  rootFrameId: string;
  loaderId: string;
  frameHandle: string;
  referenceBase: number;
  source: string;
  assertActive(): void;
  remoteSessionClosed?(session: CDPSession): boolean;
}) {
  options = Object.freeze({ ...options });
  if (!Number.isSafeInteger(options.referenceBase) || options.referenceBase < 0 || !options.rootFrameId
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
  /** Runs `expression` in this world; `awaitPromise` marks an action, whose caller bounds how long it runs. */
  async function evaluate(expression: string, context = worldContext(), awaitPromise = false, userGesture = false): Promise<unknown> {
    const response = await options.session.send('Runtime.evaluate', {
      expression, uniqueContextId: context, returnByValue: true, awaitPromise, userGesture,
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
   * Sends an action and reports what it came to. A navigation of this frame, or of the top frame of its session,
   * that the page requests meanwhile is waited for until it replaces the document, stops or ends with `abandoned`.
   * Once the frame holds another document the action's own failure is that document leaving, and the outcome names
   * where the navigating frame went; an exception the page raised is still the action's failure.
   */
  async function issue(send: () => Promise<unknown>, limitMs: number, abandoned: Promise<void>): Promise<NodeBrowserActionOutcome> {
    let requested: string | undefined;
    // The frame whose navigation was requested: this one, or the top frame of the session.
    let navigating: string | undefined;
    let committed: string | undefined;
    // The document the requested navigation committed.
    let reached: { frameId: string; loaderId: string; url: string; securityOrigin?: string } | undefined;
    let left = false;
    const seen = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<'settled'>();
    const mine = (frameId: string | undefined) => frameId === options.frameId;
    const onRequested = (event: { frameId: string; url: string; disposition: string }) => {
      if ((mine(event.frameId) || event.frameId === options.rootFrameId) && event.disposition === 'currentTab') {
        requested = event.url;
        navigating = event.frameId;
        seen.resolve();
      }
    };
    const onNavigated = (event: { frame: { id: string; loaderId: string; url: string; securityOrigin?: string } }) => {
      if (mine(event.frame.id)) {
        if (event.frame.loaderId !== options.loaderId) committed = event.frame.url;
      } else if (navigating !== undefined && event.frame.id === navigating) {
        committed = event.frame.url;
      } else return;
      if (committed !== undefined && navigating === event.frame.id) {
        reached = {
          frameId: event.frame.id,
          loaderId: event.frame.loaderId,
          url: event.frame.url,
          ...(event.frame.securityOrigin !== undefined ? { securityOrigin: event.frame.securityOrigin } : {}),
        };
      }
      settled.resolve('settled');
    };
    const onDetached = (event: { frameId: string }) => { if (mine(event.frameId)) { left = true; settled.resolve('settled'); } };
    let stopped = false;
    const onEnded = (event: { frameId: string }) => {
      if (requested !== undefined && (mine(event.frameId) || event.frameId === navigating)) settled.resolve('settled');
    };
    const onStopped = (event: { frameId: string }) => {
      if (requested !== undefined && committed === undefined && (mine(event.frameId) || event.frameId === navigating)) {
        stopped = true;
        settled.resolve('settled');
      }
    };
    options.session.on('Page.frameRequestedNavigation', onRequested);
    options.session.on('Page.frameNavigated', onNavigated);
    options.session.on('Page.frameDetached', onDetached);
    options.session.on('Page.navigatedWithinDocument', onEnded);
    options.session.on('Page.frameStoppedLoading', onStopped);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const [sent] = await Promise.allSettled([within(send(), limitMs, 'Browser action')]);
      if (sent.status === 'rejected' && sent.reason instanceof BrowserCommandTimeout) throw sent.reason;
      // The browser refused to run the action: its document had already left.
      if (sent.status === 'rejected' && contextMissing(sent.reason)) throw new NodeBrowserActionError(NOT_SENT);
      // A command the page answers after the action carries the navigation requests the action made before its
      // answer. Once one is seen the browser defers that command until the navigation ends, so it is not awaited.
      const [roundtrip] = await Promise.race([Promise.allSettled([options.session.send('Page.enable')]), seen.promise.then(() => [undefined])]);
      if (roundtrip?.status === 'rejected') throw roundtrip.reason;
      let opening = false;
      if (requested !== undefined && committed === undefined && !left) {
        const expired = new Promise<'expired'>(resolve => { timer = setTimeout(() => resolve('expired'), NAVIGATION_SETTLE_MS); });
        opening = await Promise.race([settled.promise, expired, abandoned.then(() => 'abandoned' as const)]) !== 'settled';
      }
      options.assertActive();
      if (disposed) throw new RuntimeCapabilityFailure('Browser world is disposed');
      const target = options.frameHandle === 'f0' || (navigating !== undefined && !mine(navigating)) ? 'the page' : 'the embedded region';
      const notice = (change: string) => `The action was sent and ${target} ${change}. Take a fresh snapshot before acting; do not replay the action.`;
      const outcome = (navigated: string, more: Partial<NodeBrowserActionOutcome> = {}): NodeBrowserActionOutcome => {
        if (sent.status === 'rejected' && sent.reason instanceof NodeBrowserActionError) throw sent.reason;
        return { ...(sent.status === 'fulfilled' ? { value: sent.value } : {}), navigated, ...more };
      };
      // The top document that navigated takes this frame with it.
      if (committed !== undefined) return outcome(notice(`navigated to ${addressOf(committed)}`), reached ? { document: reached } : {});
      if (left) return outcome(notice('left the page'));
      if (opening) {
        return outcome(`The action was sent and ${target} is still opening ${addressOf(requested!)}. Observe it again later; do not replay the action.`,
          { opening: true });
      }
      const frame = await nativeFrame();
      options.assertActive();
      if (frame?.loaderId === options.loaderId) {
        if (sent.status === 'rejected') throw sent.reason;
        if (!normalizeBrowserOrigin(frame.securityOrigin)) throw new RuntimeCapabilityFailure('Browser frame has no authorized web origin');
        return { value: sent.value, ...(stopped ? { stopped: true } : {}) };
      }
      return outcome(notice(frame ? `navigated to ${addressOf(frame.url)}` : 'left the page'));
    } finally {
      clearTimeout(timer);
      options.session.off('Page.frameRequestedNavigation', onRequested);
      options.session.off('Page.frameNavigated', onNavigated);
      options.session.off('Page.frameDetached', onDetached);
      options.session.off('Page.navigatedWithinDocument', onEnded);
      options.session.off('Page.frameStoppedLoading', onStopped);
    }
  }
  /** An action sent with `send`; `cancel` stops waiting for the navigation it started. */
  function dispatch(send: (sent: () => void) => Promise<unknown>, limitMs: number) {
    const abandoned = Promise.withResolvers<void>();
    let answered = false;
    const result = (async () => {
      const [ready] = await Promise.allSettled([prepare()]);
      if (ready.status === 'rejected') throw unanswered(ready.reason, NOT_SENT_UNANSWERED);
      const [issued] = await Promise.allSettled([issue(() => send(() => { answered = true; }), limitMs, abandoned.promise)]);
      if (issued.status === 'rejected') throw unanswered(issued.reason, SENT_UNANSWERED);
      return issued.value;
    })();
    pending.add(result);
    void result.then(() => { pending.delete(result); }, () => { pending.delete(result); });
    return { result, abandon(): boolean { abandoned.resolve(); return answered; } };
  }
  /** `limitMs`: how long the action itself may run in the page. */
  /**
   * Starts `action` in the automation world. `activates`, asked as the action is sent, gives the action the user
   * activation a window it opens needs: only a click whose window the popup policy would admit gets it.
   */
  function start(action: string, payload: Record<string, unknown>, limitMs: number, activates: () => boolean = () => false) {
    if (!Number.isSafeInteger(++operationSequence)) throw new RuntimeCapabilityFailure('Browser operation identities exhausted');
    const id = String(operationSequence);
    let cancelled = false;
    let cancellationReason: unknown;
    let issued = false;
    const operation = dispatch(async answered => {
      if (cancelled) throw cancellationReason;
      const context = worldContext(new NodeBrowserActionError(NOT_SENT));
      issued = true;
      return evaluate(`if (globalThis.__ABU_ELECTRON_BROWSER_RUNTIME__?.referenceBase !== ${options.referenceBase}) throw new Error(${JSON.stringify(NOT_SENT)});\n`
        + `globalThis.__ABU_ELECTRON_BROWSER_RUNTIME__.handleAction(${JSON.stringify(action)}, ${JSON.stringify({ ...payload, __abuOperationId: id, __abuFrameId: options.frameHandle })})`,
      context, true, action === 'click' && activates()).finally(answered);
    }, limitMs + ACTION_MARGIN_MS);
    return Object.freeze({ id, result: operation.result, async cancel(reason: unknown = new Error('Browser action cancelled before dispatch')): Promise<void> {
      cancelled = true;
      cancellationReason = reason;
      // An action the page already answered has nothing left to cancel; only its navigation wait ends.
      if (operation.abandon() || !issued) return;
      const [sent] = await Promise.allSettled([evaluate(`if (globalThis.__ABU_ELECTRON_BROWSER_RUNTIME__?.referenceBase === ${options.referenceBase}) globalThis.__ABU_ELECTRON_BROWSER_RUNTIME__.cancelAction(${JSON.stringify(id)})`)]);
      // A document that left the page took the action with it; there is nothing left to cancel.
      if (sent.status === 'rejected' && await liveFrame()) throw sent.reason;
    } });
  }
  /** Sends input with `send`; `cancel` stops waiting for the navigation it started. */
  function input(send: () => Promise<unknown>) {
    const operation = dispatch(answered => send().finally(answered), CDP_COMMAND_TIMEOUT_MS);
    return Object.freeze({ result: operation.result, cancel(): void { operation.abandon(); } });
  }
  function evaluateMain(expression: string) {
    const operation = dispatch(async answered => {
      const main = [...contexts.values()].filter(context => context.frameId === options.frameId && context.isDefault);
      if (main.length !== 1 || !main[0].uniqueId) throw new RuntimeCapabilityFailure('Browser main world identity is unavailable');
      const response = await options.session.send('Runtime.evaluate', { expression, uniqueContextId: main[0].uniqueId,
        returnByValue: true, awaitPromise: true, userGesture: true, timeout: PAGE_CODE_TIMEOUT_MS }).finally(answered);
      if (response.exceptionDetails) throw new NodeBrowserActionError(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
      return response.result.value;
    }, PAGE_CODE_TIMEOUT_MS + ACTION_MARGIN_MS);
    return Object.freeze({ result: operation.result, async cancel(): Promise<void> {
      // Page code that already answered has nothing left to end; only its navigation wait ends.
      if (!operation.abandon()) await options.session.send('Runtime.terminateExecution');
    } });
  }
  async function inspectionWorld(): Promise<number> {
    return (await options.session.send('Page.createIsolatedWorld', { frameId: options.frameId, worldName: 'abu-browser-inspection' }))
      .executionContextId;
  }
  /**
   * Reads this world's document through the browser's own view of it, open and closed shadow roots included:
   * `DOM.describeNode` with `pierce` gives its whole tree (the documents of its frames are left to their own worlds),
   * `pick` chooses elements of that tree, and `read` runs on each of them in a world of its own. The frame leaving the
   * page before that world is made, or the document leaving before it is read, is a change of the page the caller
   * observes again.
   */
  async function inspectTree<T>(pick: (document: DescribedNode) => number[], read: (element: Node) => T): Promise<{ document: DescribedNode; read: T[] }> {
    function checkSession() {
      if (options.remoteSessionClosed?.(options.session)) {
        options.assertActive();
        throw new PageChangedDuringObservation('Browser frame left the page during inspection');
      }
    }
    checkSession();
    const before = await currentFrame().finally(checkSession);
    const [created] = await Promise.allSettled([inspectionWorld()]);
    checkSession();
    if (created.status === 'rejected' && frameMissing(created.reason)) {
      throw new PageChangedDuringObservation('Browser frame left the page during inspection');
    }
    if (created.status === 'rejected') throw created.reason;
    const context = created.value;
    const held: string[] = [];
    const object = async (send: () => Promise<{ object: { objectId?: string } } | { result: { objectId?: string }; exceptionDetails?: unknown }>) => {
      const answer = await send();
      if ('exceptionDetails' in answer && answer.exceptionDetails) throw new PageChangedDuringObservation('Browser document changed during inspection');
      const objectId = 'object' in answer ? answer.object.objectId : answer.result.objectId;
      if (!objectId) throw new RuntimeCapabilityFailure('Browser node has no object in its document');
      held.push(objectId);
      return objectId;
    };
    const walk = async () => {
      const documentObject = await object(() => options.session.send('Runtime.callFunctionOn', {
        executionContextId: context, functionDeclaration: '() => document', returnByValue: false,
      }));
      const { node } = await options.session.send('DOM.describeNode', { objectId: documentObject, depth: -1, pierce: true });
      const values: T[] = [];
      for (const backendNodeId of pick(node)) {
        const element = await object(() => options.session.send('DOM.resolveNode', { backendNodeId, executionContextId: context }));
        const result = await options.session.send('Runtime.callFunctionOn', {
          objectId: element, functionDeclaration: read.toString(), arguments: [{ objectId: element }], returnByValue: true,
        });
        if (result.exceptionDetails) throw new PageChangedDuringObservation('Browser document changed during inspection');
        values.push(result.result.value as T);
      }
      return { document: node, read: values };
    };
    const [tree] = await Promise.allSettled([walk()]);
    // Closing a remote session releases its objects and removes the frame tree used to verify the read.
    checkSession();
    // The final frame check uses no remote objects. Release them in the same round, including on a failed read.
    const verify = async () => {
      if (tree.status === 'rejected') throw tree.reason;
      if ((await currentFrame()).url !== before.url) throw new PageChangedDuringObservation('Browser document changed during inspection');
      return tree.value;
    };
    const [walked, ...released] = await Promise.allSettled([
      verify(), ...held.map(objectId => options.session.send('Runtime.releaseObject', { objectId })),
    ] as const);
    checkSession();
    if (walked.status === 'rejected') {
      // A command refused because the document left, with its world and objects, is that change of the page.
      if (!(walked.reason instanceof PageChangedDuringObservation) && (contextMissing(walked.reason) || !await liveFrame().finally(checkSession))) {
        throw new PageChangedDuringObservation('Browser document changed during inspection');
      }
      throw walked.reason;
    }
    const refused = released.find(result => result.status === 'rejected');
    // Objects of a document that left the page left with it, and what was read there is of that change.
    if (refused) {
      if (await liveFrame().finally(checkSession)) throw refused.reason;
      throw new PageChangedDuringObservation('Browser document changed during inspection');
    }
    return walked.value;
  }
  /**
   * The backend identity of the element focused in this document, through open and closed shadow roots alike; null
   * when the document has no focus or a frame inside it holds the focus. The body stands for a document whose
   * focus is on no element.
   */
  async function focusedNode(): Promise<number | null> {
    const target = await focusTarget();
    return target && 'node' in target ? target.node : null;
  }
  /**
   * Where the focus of this document is: on an element (`node`, as `focusedNode` names it), on a frame element, whose
   * native frame (`frame`, absent while the element holds no frame) then holds the focus, or nowhere (null) when the
   * document has no focus.
   */
  async function focusTarget(): Promise<{ node: number } | { frame: string | undefined } | null> {
    const before = await currentFrame();
    const context = await inspectionWorld();
    const held: string[] = [];
    const call = async (target: { executionContextId: number } | { objectId: string }, functionDeclaration: string) => {
      const result = await options.session.send('Runtime.callFunctionOn', { ...target, functionDeclaration, returnByValue: false });
      if (result.exceptionDetails) throw new PageChangedDuringObservation('Browser document changed during inspection');
      if (result.result.objectId) held.push(result.result.objectId);
      return result.result.objectId;
    };
    const find = async (): Promise<{ node: number } | { frame: string | undefined } | null> => {
      let objectId = await call({ executionContextId: context }, '() => document.hasFocus() ? document.activeElement : null');
      for (let depth = 0; objectId; depth++) {
        if (depth > 32) throw new RuntimeCapabilityFailure('Focused element exceeds the shadow root limit');
        const { node } = await options.session.send('DOM.describeNode', { objectId, depth: 1, pierce: true });
        if (node.nodeName === 'IFRAME' || node.nodeName === 'FRAME' || node.frameId !== undefined || node.contentDocument !== undefined) {
          return { frame: node.frameId };
        }
        // The browser's own shadow root of a control (the parts of a date field) belongs to that control.
        const shadow = node.shadowRoots?.find(root => root.shadowRootType !== 'user-agent');
        // A shadow host whose own tree holds the focus passes it on to the element focused there.
        const inner = shadow && await (async () => {
          const { object } = await options.session.send('DOM.resolveNode', { backendNodeId: shadow.backendNodeId, executionContextId: context });
          if (!object.objectId) throw new RuntimeCapabilityFailure('Browser shadow root has no object in its document');
          held.push(object.objectId);
          return call({ objectId: object.objectId }, 'function () { return this.activeElement; }');
        })();
        if (!inner) {
          if ((await currentFrame()).url !== before.url) throw new PageChangedDuringObservation('Browser document changed during inspection');
          return { node: node.backendNodeId };
        }
        objectId = inner;
      }
      if ((await currentFrame()).url !== before.url) throw new PageChangedDuringObservation('Browser document changed during inspection');
      return null;
    };
    const [found] = await Promise.allSettled([find()]);
    const released = await Promise.allSettled(held.map(objectId => options.session.send('Runtime.releaseObject', { objectId })));
    if (found.status === 'rejected') throw found.reason;
    const refused = released.find(result => result.status === 'rejected');
    // Objects of a document that left the page left with it.
    if (refused && await liveFrame()) throw refused.reason;
    return found.value;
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
  /** Inserts `text` as typed input into the element focused in this document's widget. */
  async function insertText(text: string): Promise<void> {
    options.assertActive();
    if (disposed) throw new RuntimeCapabilityFailure('Browser world is disposed');
    await options.session.send('Input.insertText', { text });
  }
  return Object.freeze({ initialize, currentFrame, unsent, input, start, evaluateMain, inspectTree, focusedNode, focusTarget, callOnNode, insertText, dispose(): void {
    if (pending.size) throw new RuntimeCapabilityFailure('Browser operations must finish before releasing their world');
    disposed = true;
    options.session.off('Runtime.executionContextCreated', created);
    options.session.off('Runtime.executionContextDestroyed', destroyed);
    options.session.off('Runtime.executionContextsCleared', cleared);
    contexts.clear();
  } });
}
