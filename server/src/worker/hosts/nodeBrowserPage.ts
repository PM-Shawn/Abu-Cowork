import type { BrowserContext, CDPSession, Frame, Page, Request } from 'playwright-core';
import { RuntimeCapabilityFailure } from '@/core/tools/runtimeCapabilityFailure';
import { normalizeBrowserOrigin } from '@/core/permissions/browserToolPolicy';
import { createNodeBrowserWorld, NAVIGATION_CANCELLED, NodeBrowserActionError, PageChangedDuringObservation } from './nodeBrowserWorld';
import { BrowserCommandTimeout, CDP_COMMAND_TIMEOUT_MS, limitCommands, within } from './cdpLimit';
import { withBrowserWrites } from './nodeBrowserLifecycle';

interface FrameTree {
  frame: { id: string; loaderId: string; securityOrigin: string; url: string };
  childFrames?: FrameTree[];
}
interface FrameObservation { loaderId: string; parentId?: string; generation: number; valid: boolean; detached: boolean }
interface FrameRelation {
  pageSession: object;
  frameSession: object;
  frameId: string;
  chain: ReadonlyArray<Readonly<{ session: object; frameId: string; loaderId: string; generation: number }>>;
}

/** Native events invalidate observations before a pending query can publish them. */
export function createNodeBrowserFrameObservations(onInvalidate?: (id: string) => void) {
  const sessions = new Map<object, { revision: number; frames: Map<string, FrameObservation> }>();
  let generation = 0;
  function next() {
    if (!Number.isSafeInteger(++generation)) throw new RuntimeCapabilityFailure('Browser observation identities exhausted');
    return generation;
  }
  function state(session: object) {
    const current = sessions.get(session);
    if (!current) throw new RuntimeCapabilityFailure('The original browser session closed');
    return current;
  }
  function invalidate(frameId: string, detached: boolean) {
    const affected = new Set([frameId]);
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const entry of sessions.values()) for (const [id, frame] of entry.frames) {
        if (frame.parentId && affected.has(frame.parentId) && !affected.has(id)) { affected.add(id); expanded = true; }
      }
    }
    for (const id of affected) onInvalidate?.(id);
    for (const entry of sessions.values()) {
      let changed = false;
      for (const id of affected) {
        const previous = entry.frames.get(id);
        if (previous) {
          entry.frames.set(id, { ...previous, generation: next(), valid: false, detached: detached || id !== frameId });
          changed = true;
        }
      }
      if (changed) entry.revision++;
    }
  }
  return Object.freeze({
    register(session: object) {
      if (sessions.has(session)) throw new RuntimeCapabilityFailure('Browser session is already observed');
      sessions.set(session, { revision: next(), frames: new Map() });
    },
    begin(session: object) { return state(session).revision; },
    hasLoader(session: object, frameId: string, loaderId: string) {
      const frame = state(session).frames.get(frameId);
      return frame && !frame.detached && frame.loaderId === loaderId;
    },
    loaderId(session: object, frameId: string) {
      const frame = state(session).frames.get(frameId);
      return frame && !frame.detached && frame.loaderId ? frame.loaderId : undefined;
    },
    touch(session: object) { state(session).revision++; },
    invalidateFrame(frameId: string) { invalidate(frameId, false); },
    observe(session: object, revision: number, frameId: string, loaderId: string, parentId?: string) {
      const current = state(session);
      const previous = current.frames.get(frameId);
      if (current.revision !== revision || previous?.detached || !loaderId) {
        throw new PageChangedDuringObservation('Browser frame changed during observation');
      }
      const frame = previous?.valid && previous.loaderId === loaderId && previous.parentId === parentId ? previous
        : { loaderId, parentId, generation: next(), valid: true, detached: false };
      current.frames.set(frameId, frame);
      return frame.generation;
    },
    navigate(session: object, frameId: string, loaderId: string, parentId?: string) {
      invalidate(frameId, false);
      const current = state(session);
      current.revision++;
      current.frames.set(frameId, { loaderId, parentId, generation: next(), valid: false, detached: false });
    },
    attach(session: object, frameId: string, parentId: string) {
      invalidate(frameId, true);
      const current = state(session);
      current.revision++;
      current.frames.set(frameId, { loaderId: '', parentId, generation: next(), valid: false, detached: false });
    },
    detach(session: object, frameId: string) {
      invalidate(frameId, true);
      const current = state(session);
      current.revision++;
      const previous = current.frames.get(frameId);
      current.frames.set(frameId, { loaderId: previous?.loaderId ?? '', parentId: previous?.parentId,
        generation: next(), valid: false, detached: true });
    },
    current(session: object, frameId: string) {
      const frame = state(session).frames.get(frameId);
      return frame?.valid && !frame.detached ? { ...frame } : undefined;
    },
    relation(pageSession: object, frameSession: object, frameId: string): FrameRelation {
      const chain: Array<Readonly<{ session: object; frameId: string; loaderId: string; generation: number }>> = [];
      let owner = frameSession;
      let id = frameId;
      const visited = new Set<string>();
      while (true) {
        if (visited.has(id) || chain.length >= 9) throw new RuntimeCapabilityFailure('Browser parent relationship is invalid');
        visited.add(id);
        const frame = state(owner).frames.get(id);
        if (!frame?.valid || frame.detached) throw new RuntimeCapabilityFailure('Browser parent relationship is unavailable');
        chain.push(Object.freeze({ session: owner, frameId: id, loaderId: frame.loaderId, generation: frame.generation }));
        if (!frame.parentId) {
          if (owner !== pageSession) throw new RuntimeCapabilityFailure('Browser frame has another Page');
          break;
        }
        const parentId = frame.parentId;
        const parents = [...sessions].filter(([, entry]) => {
          const parent = entry.frames.get(parentId);
          return parent?.valid && !parent.detached;
        });
        if (parents.length !== 1) throw new RuntimeCapabilityFailure('Browser parent relationship is ambiguous');
        owner = parents[0][0];
        id = parentId;
      }
      return Object.freeze({ pageSession, frameSession, frameId, chain: Object.freeze(chain) });
    },
    isRelationCurrent(relation: FrameRelation, eventSession: object): boolean {
      if (eventSession !== relation.pageSession) throw new RuntimeCapabilityFailure('Browser dialog has another event channel');
      for (const member of relation.chain) {
        const current = sessions.get(member.session);
        const frame = current?.frames.get(member.frameId);
        if (!frame?.valid || frame.detached || frame.loaderId !== member.loaderId || frame.generation !== member.generation) {
          return false;
        }
      }
      return true;
    },
    verifyRelation(relation: FrameRelation, eventSession: object) {
      if (eventSession !== relation.pageSession) throw new RuntimeCapabilityFailure('Browser dialog has another event channel');
      for (const member of relation.chain) {
        const frame = state(member.session).frames.get(member.frameId);
        if (!frame?.valid || frame.detached || frame.loaderId !== member.loaderId || frame.generation !== member.generation) {
          throw new RuntimeCapabilityFailure('Browser dialog parent relationship changed');
        }
      }
    },
    close(session: object) {
      const current = state(session);
      for (const id of current.frames.keys()) invalidate(id, true);
      sessions.delete(session);
    },
  });
}
const HISTORY_NAVIGATION_TYPES = new Set([
  'historySameDocument',
  'historyDifferentDocument',
  'restore',
  'restoreWithPost',
]);

/** Runs in the page on the element of an embedded frame: it is rendered larger than 1×1 and can be seen. */
function frameElementShown(element: Node): boolean {
  if (!(element instanceof Element)) return false;
  const box = element.getBoundingClientRect();
  return box.width > 1 && box.height > 1 && element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
}
/** How many times a frame scan is taken before a page that never holds still fails it. */
const SCAN_ATTEMPTS = 20;
const SHARED_SESSION ='This frame does not have a separate CDP session, it is a part of the parent frame\'s session';
/** True when the page or frame a command was sent to closed before it answered. */
export function targetClosed(error: unknown): boolean {
  return error instanceof Error && (
    error.message.includes('Target page, context or browser has been closed')
    || error.message.includes('Session closed')
    || error.message.includes('Target closed')
  );
}
export interface NodeBrowserDialogOpening {
  frameId: string;
  type: string;
  message: string;
  defaultPrompt?: string;
  session: CDPSession;
  dialogSequence: number;
}
export interface ConfirmedDialogSource {
  frameId: string;
  session: CDPSession;
  frameSession: CDPSession;
  relation: FrameRelation;
  loaderId: string;
  generation: number;
}
export type DialogSourceRead<T> =
  | { status: 'confirmed'; value: T }
  | { status: 'unconfirmed' }
  | { status: 'stale' };
/**
 * Confirms the source document of a dialog: reads once, and when the source frame is not current yet,
 * refreshes the frame list once with `refresh` and reads once more. Returns undefined when the source
 * cannot be confirmed. Any failure other than a page change during the refresh propagates immediately.
 */
export async function confirmDialogSource<T>(
  read: () => DialogSourceRead<T>,
  refresh: () => Promise<void>,
): Promise<T | undefined> {
  const first = read();
  if (first.status === 'confirmed') return first.value;
  if (first.status === 'unconfirmed') return undefined;
  const [refreshed] = await Promise.allSettled([refresh()]);
  if (refreshed.status === 'rejected') {
    if (refreshed.reason instanceof PageChangedDuringObservation) return undefined;
    throw refreshed.reason;
  }
  const second = read();
  return second.status === 'confirmed' ? second.value : undefined;
}
/** One frame of the page as a scan observed it. */
export interface FrameRow {
  frameId: string;
  parentFrameId?: string;
  origin: string | null;
  url: string;
  accessible: boolean;
  sameOriginAsTop: boolean;
  inaccessibleReason?: string;
}
export interface NodeBrowserDialogClosed { frameId: string; result: boolean; session: CDPSession; dialogSequence?: number }

/** A first scan can lose a whole branch before its parent relationships have been published. */
function inspectionChanges() {
  const parents = new Map<string, string>();
  const departed = new Set<string>();
  const urls = new Map<string, string>();
  function left(id: string): boolean {
    for (let depth = 0; depth <= 8; depth++) {
      if (departed.has(id)) return true;
      const parent = parents.get(id);
      if (!parent) return false;
      id = parent;
    }
    throw new RuntimeCapabilityFailure('Browser parent relationship is invalid');
  }
  return { parents, departed, urls, left };
}
type InspectionChanges = ReturnType<typeof inspectionChanges>;

/** Native frame identities and isolated worlds belong to one original Page. */
export async function createNodeBrowserPage(options: {
  page: Page;
  context: BrowserContext;
  /** The initial page already has a session from identifying the private browser context. */
  attached?: { session: CDPSession; targetId: string };
  source: string;
  reserveReferences(): number;
  assertActive(): void;
  notifyFailure(error: RuntimeCapabilityFailure): void;
}) {
  const { page, context } = options;
  const openingListeners = new Set<(event: NodeBrowserDialogOpening) => void>();
  const closedListeners = new Set<(event: NodeBrowserDialogClosed) => void>();
  const unobserve = new Map<CDPSession, () => void>();
  let scanning: { inspection?: InspectionChanges; result: Promise<FrameRow[]>; finished: Promise<void> } | undefined;
  const observations = createNodeBrowserFrameObservations(id => {
    scanning?.inspection?.departed.add(id);
    scanning?.inspection?.urls.delete(id);
  });
  let dialogSequence = 0;
  const sessions = new Map<Frame, CDPSession>();
  const enablingSessions = new WeakMap<CDPSession, Promise<unknown>>();
  const rawSends = new WeakMap<CDPSession, CDPSession['send']>();
  let relations = new Map<string, FrameRelation>();
  const records = new Map<string, { nativeId: string; loaderId: string; frameId: string; referenceBase: number;
    session: CDPSession; generation: number; world: ReturnType<typeof createNodeBrowserWorld>; origin: string | null; url: string }>();
  let observationFailure: RuntimeCapabilityFailure | undefined;
  /** A dialog of the page is open; the browser answers no command that reaches the paused renderer until it closes. */
  let dialogShown = false;
  let openDialogFrameId: string | undefined;
  let topRendererDialogPaused = false;
  const dialogOpeningWaiters = new Set<(frameId: string) => void>();
  function observeEvent<Event>(observe: (event: Event) => void): (event: Event) => void {
    return event => {
      if (observationFailure) return;
      try { observe(event); }
      catch (cause) {
        observationFailure = cause instanceof RuntimeCapabilityFailure ? cause
          : new RuntimeCapabilityFailure('Browser observation failed', { cause });
        options.notifyFailure(observationFailure);
      }
    };
  }
  function observeSession(owned: CDPSession): void {
    observations.register(owned);
    const dialogs = new Map<string, NodeBrowserDialogOpening>();
    const navigated = observeEvent((event: { frame: FrameTree['frame'] & { parentId?: string } }) => {
      observations.navigate(owned, event.frame.id, event.frame.loaderId, event.frame.parentId);
    });
    const navigatedWithinDocument = observeEvent((event: { frameId: string; url: string }) => {
      observations.touch(owned);
      scanning?.inspection?.urls.set(event.frameId, event.url);
      const record = records.get(event.frameId);
      if (!record || record.session !== owned) return;
      record.url = event.url;
      observed = observed.map(row => row.frameId === record.frameId ? { ...row, url: event.url } : row);
    });
    const attached = observeEvent((event: { frameId: string; parentFrameId: string }) => { observations.attach(owned, event.frameId, event.parentFrameId); });
    const detached = observeEvent((event: { frameId: string }) => { observations.detach(owned, event.frameId); });
    const opening = observeEvent((event: { frameId: string; type: string; message: string; defaultPrompt?: string }) => {
      if (owned !== session) return;
      dialogShown = true;
      openDialogFrameId = event.frameId;
      for (const notify of dialogOpeningWaiters) notify(event.frameId);
      if (!Number.isSafeInteger(++dialogSequence)) throw new RuntimeCapabilityFailure('Browser dialog identities exhausted');
      const captured: NodeBrowserDialogOpening = { ...event, session: owned, dialogSequence };
      if (!dialogs.has(event.frameId)) dialogs.set(event.frameId, captured);
      for (const listener of openingListeners) listener(captured);
    });
    const closed = observeEvent((event: { frameId: string; result: boolean }) => {
      if (owned !== session) return;
      dialogShown = false;
      openDialogFrameId = undefined;
      if (records.get(event.frameId)?.loaderId.startsWith('dialog:')) {
        observations.invalidateFrame(event.frameId);
      }
      const original = dialogs.get(event.frameId);
      dialogs.delete(event.frameId);
      for (const listener of closedListeners) listener({ ...event, session: owned, dialogSequence: original?.dialogSequence });
    });
    owned.on('Page.frameNavigated', navigated);
    owned.on('Page.navigatedWithinDocument', navigatedWithinDocument);
    owned.on('Page.frameAttached', attached);
    owned.on('Page.frameDetached', detached);
    owned.on('Page.javascriptDialogOpening', opening);
    owned.on('Page.javascriptDialogClosed', closed);
    unobserve.set(owned, () => {
      owned.off('Page.javascriptDialogOpening', opening);
      owned.off('Page.javascriptDialogClosed', closed);
      owned.off('Page.frameNavigated', navigated);
      owned.off('Page.navigatedWithinDocument', navigatedWithinDocument);
      owned.off('Page.frameDetached', detached); owned.off('Page.frameAttached', attached);
      observations.close(owned); dialogs.clear();
    });
    owned.once('close', () => { unobserve.get(owned)?.(); unobserve.delete(owned); });
  }
  const rawMainSession = options.attached ? options.attached.session : await context.newCDPSession(page);
  const rawMainSend = rawMainSession.send.bind(rawMainSession);
  const session = limitCommands(rawMainSession);
  rawSends.set(session, rawMainSend);
  observeSession(session);
  // The browser answers this while the page holds a dialog or a navigation of its top document is pending.
  const mainFrameId = options.attached ? options.attached.targetId : (await session.send('Target.getTargetInfo')).targetInfo.targetId;
  /**
   * Where the top document is going, from the browser starting a navigation to another document until that
   * navigation commits or stops. Meanwhile the browser answers no command that reaches the page.
   */
  let opening: string | undefined;
  /** The top document is navigating or loading, until its load ends. */
  let loading = false;
  const startedNavigating = (event: { frameId: string; url: string; navigationType: string }) => {
    if (event.frameId !== mainFrameId || event.navigationType === 'sameDocument' || event.navigationType === 'historySameDocument') return;
    opening = event.url;
    loading = true;
  };
  const startedLoading = (event: { frameId: string }) => { if (event.frameId === mainFrameId) loading = true; };
  const committed = (event: { frame: { id: string } }) => { if (event.frame.id === mainFrameId) opening = undefined; };
  const stoppedLoading = (event: { frameId: string }) => {
    if (event.frameId !== mainFrameId) return;
    opening = undefined;
    loading = false;
  };
  const loaded = () => { loading = false; };
  session.on('Page.frameStartedNavigating', startedNavigating);
  session.on('Page.frameStartedLoading', startedLoading);
  session.on('Page.frameNavigated', committed);
  session.on('Page.frameStoppedLoading', stoppedLoading);
  session.on('Page.loadEventFired', loaded);
  await session.send('Page.enable');
  let released = false;
  function check(): void {
    if (observationFailure) throw observationFailure;
    options.assertActive();
    if (released || page.isClosed()) throw new RuntimeCapabilityFailure('Browser page is closed');
  }
  /** Playwright updates page.url() at commit. Only a freshly loaded document needs a new DOMContentLoaded. */
  async function navigateToHistoryEntry(
    entryId: number,
    signal: AbortSignal,
    markSent: () => void,
  ): Promise<{ redirected: boolean; url: string }> {
    check();
    signal.throwIfAborted();
    const ready = Promise.withResolvers<{ redirected: boolean; url: string }>();
    const interrupted = Promise.withResolvers<never>();
    // Both the CDP answer limit and the write owner must end on a page failure or cancellation.
    function command<T>(method: string, send: () => Promise<T>) {
      return withBrowserWrites(() => within(Promise.race([send(), interrupted.promise]),
        CDP_COMMAND_TIMEOUT_MS, `Browser command ${method}`), signal);
    }
    let revision = 0;
    let historyDispatched = false;
    let acknowledged = false;
    let checking = false;
    let finished = false;
    let pageCommitted = false;
    let loadingDocument = false;
    let documentReady = false;
    let pendingHistoryCrossDoc = false;
    let pendingHistorySameDoc = false;
    let targetCommitted = false;
    const navigationRequests = new WeakSet<Request>();
    const beforeUnloadFrames = new Set<string>();
    // CDP and Playwright can report commits in either order. A URL alone cannot identify a history entry.
    const verify = () => {
      const observed = ++revision;
      if (checking || !acknowledged || !pageCommitted || !documentReady || finished) return;
      checking = true;
      void command('Page.getNavigationHistory', () => rawMainSend('Page.getNavigationHistory')).then(({ entries, currentIndex }) => {
        checking = false;
        if (finished) return;
        if (observed !== revision) return verify();
        const current = entries[currentIndex];
        if (!current || current.url !== page.url()) return;
        if (current.id === entryId) {
          ready.resolve({ redirected: false, url: current.url });
        } else if (targetCommitted && !loadingDocument && opening === undefined) {
          ready.resolve({ redirected: true, url: current.url });
        }
      }, interrupted.reject);
    };
    const started = (event: { frameId: string; navigationType: string }) => {
      if (event.frameId !== mainFrameId || !historyDispatched) return;
      if (HISTORY_NAVIGATION_TYPES.has(event.navigationType)) {
        pendingHistorySameDoc = event.navigationType === 'historySameDocument';
        pendingHistoryCrossDoc = !pendingHistorySameDoc;
      } else {
        pendingHistorySameDoc = false;
        pendingHistoryCrossDoc = false;
      }
    };
    const stopped = (event: { frameId: string }) => {
      if (event.frameId === mainFrameId) verify();
    };
    const committedInPage = (frame: Frame) => {
      if (frame !== page.mainFrame()) return;
      pageCommitted = true;
      verify();
    };
    const navigated = (event: { frame: { id: string }; type: 'Navigation' | 'BackForwardCacheRestore' }) => {
      if (event.frame.id !== mainFrameId) return;
      if (pendingHistoryCrossDoc || event.type === 'BackForwardCacheRestore') {
        targetCommitted = true;
        pendingHistoryCrossDoc = false;
      }
      loadingDocument = event.type !== 'BackForwardCacheRestore';
      documentReady = !loadingDocument;
      verify();
    };
    const sameDocument = (event: { frameId: string }) => {
      if (event.frameId !== mainFrameId || loadingDocument || opening !== undefined) return;
      if (pendingHistorySameDoc) {
        targetCommitted = true;
        pendingHistorySameDoc = false;
      }
      documentReady = true;
      verify();
    };
    // Chromium sends this event only for the root frame of this session.
    const domReady = () => {
      if (!loadingDocument) return;
      loadingDocument = false;
      documentReady = true;
      verify();
    };
    const dialogOpening = (event: { frameId: string; type: string }) => {
      if (historyDispatched && !targetCommitted && event.type === 'beforeunload') {
        beforeUnloadFrames.add(event.frameId);
      }
    };
    const dialogClosed = (event: { frameId: string; result: boolean }) => {
      if (beforeUnloadFrames.delete(event.frameId) && !event.result && !targetCommitted) {
        interrupted.reject(new NodeBrowserActionError(NAVIGATION_CANCELLED));
      }
    };
    const abort = () => interrupted.reject(signal.reason);
    const closed = () => interrupted.reject(new RuntimeCapabilityFailure('Browser page is closed'));
    const detached = (frame: Frame) => { if (frame === page.mainFrame()) closed(); };
    const onRequest = (request: Request) => {
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
      const previous = typeof request.redirectedFrom === 'function' ? request.redirectedFrom() : null;
      if (previous) {
        if (navigationRequests.has(previous)) navigationRequests.add(request);
      } else if (pendingHistoryCrossDoc) {
        // Only the request of the history navigation itself; Chromium reports its start before its request.
        navigationRequests.add(request);
      }
    };
    const failed = (request: Request) => {
      const failure = request.failure();
      if (failure && navigationRequests.has(request)) {
        interrupted.reject(new Error(failure.errorText));
      }
    };
    page.on('framenavigated', committedInPage);
    page.on('framedetached', detached);
    page.on('request', onRequest);
    page.on('requestfailed', failed);
    page.on('close', closed);
    page.on('crash', closed);
    session.on('Page.frameStartedNavigating', started);
    session.on('Page.frameStoppedLoading', stopped);
    session.on('Page.frameNavigated', navigated);
    session.on('Page.navigatedWithinDocument', sameDocument);
    session.on('Page.domContentEventFired', domReady);
    session.on('Page.javascriptDialogOpening', dialogOpening);
    session.on('Page.javascriptDialogClosed', dialogClosed);
    session.on('close', closed);
    signal.addEventListener('abort', abort);
    const timer = setTimeout(() => interrupted.reject(new BrowserCommandTimeout('History navigation was not answered within 30000 ms')), 30_000);
    try {
      markSent();
      await command('Page.navigateToHistoryEntry', () => {
        historyDispatched = true;
        return rawMainSend('Page.navigateToHistoryEntry', { entryId });
      });
      acknowledged = true;
      verify();
      return await Promise.race([ready.promise, interrupted.promise]);
    } finally {
      finished = true;
      clearTimeout(timer);
      page.off('framenavigated', committedInPage);
      page.off('framedetached', detached);
      page.off('request', onRequest);
      page.off('requestfailed', failed);
      page.off('close', closed);
      page.off('crash', closed);
      signal.removeEventListener('abort', abort);
      session.off('close', closed);
      session.off('Page.javascriptDialogClosed', dialogClosed);
      session.off('Page.javascriptDialogOpening', dialogOpening);
      session.off('Page.domContentEventFired', domReady);
      session.off('Page.navigatedWithinDocument', sameDocument);
      session.off('Page.frameNavigated', navigated);
      session.off('Page.frameStoppedLoading', stopped);
      session.off('Page.frameStartedNavigating', started);
    }
  }
  function remoteSessionClosed(owned: CDPSession): boolean {
    return owned !== session && !unobserve.has(owned);
  }
  /** The frames of the last completed scan. */
  let observed: readonly FrameRow[] = [];
  /** Queues Page.enable without a command timeout so a dialog-paused renderer completes it once the dialog closes. */
  function ensurePageEnabled(ownedSession: CDPSession): Promise<unknown> {
    let enabling = enablingSessions.get(ownedSession);
    if (!enabling) {
      enabling = rawSends.get(ownedSession)!('Page.enable');
      enablingSessions.set(ownedSession, enabling);
      void enabling.then(undefined, cause => {
        if (released || page.isClosed() || !unobserve.has(ownedSession)) return;
        observationFailure ??= cause instanceof RuntimeCapabilityFailure ? cause
          : new RuntimeCapabilityFailure('Browser observation failed', { cause });
        options.notifyFailure(observationFailure);
      });
    }
    return enabling;
  }
  /** Waits for a renderer-thread CDP command until it answers, times out, or a matching dialog pauses that renderer. */
  function awaitUntilDialog<T>(
    ownedSession: CDPSession,
    work: Promise<T>,
    limitWhat: string,
    pausedBy: (frameId: string) => boolean,
  ): Promise<{ paused: true } | { paused: false; value: T }> {
    let detached = false;
    void work.then(undefined, cause => {
      if (!detached || released || page.isClosed() || !unobserve.has(ownedSession)) return;
      observationFailure ??= cause instanceof RuntimeCapabilityFailure ? cause
        : new RuntimeCapabilityFailure('Browser observation failed', { cause });
      options.notifyFailure(observationFailure);
    });
    if (openDialogFrameId !== undefined && pausedBy(openDialogFrameId)) {
      detached = true;
      return Promise.resolve({ paused: true });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onDialog!: (frameId: string) => void;
    const dialogPaused = new Promise<{ paused: true }>(resolve => {
      onDialog = frameId => {
        if (!pausedBy(frameId)) return;
        detached = true;
        resolve({ paused: true });
      };
      dialogOpeningWaiters.add(onDialog);
    });
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        detached = true;
        reject(new BrowserCommandTimeout(`${limitWhat} was not answered within ${CDP_COMMAND_TIMEOUT_MS} ms`));
      }, CDP_COMMAND_TIMEOUT_MS);
    });
    const done = work.then((value): { paused: false; value: T } => ({ paused: false, value }));
    return Promise.race([done, dialogPaused, expired]).finally(() => {
      clearTimeout(timer);
      dialogOpeningWaiters.delete(onDialog);
    });
  }
  /** Actions and dialogs require one uninterrupted observation of the whole page. */
  async function stableScan() {
    for (let attempt = 1; ; attempt++) {
      const [scanned] = await Promise.allSettled([scanFrames()]);
      if (scanned.status === 'fulfilled') return scanned.value;
      if (!(scanned.reason instanceof PageChangedDuringObservation) || topRendererDialogPaused || attempt >= SCAN_ATTEMPTS) throw scanned.reason;
    }
  }
  function frames(purpose: 'action' | 'inspection' = 'action'): Promise<FrameRow[]> {
    if (scanning) {
      if (Boolean(scanning.inspection) === (purpose === 'inspection')) return scanning.result;
      // Different purposes share only the wait. Each scan owns its result and retries.
      return scanning.finished.then(() => frames(purpose));
    }
    const inspection = purpose === 'inspection' ? inspectionChanges() : undefined;
    const finished = Promise.withResolvers<void>();
    const result = (inspection ? scanFrames(inspection) : stableScan()).finally(() => {
      scanning = undefined;
      finished.resolve();
    });
    scanning = { inspection, result, finished: finished.promise };
    return result;
  }
  /** The document's actual security origin from the browser process; opaque origins report 'null'. */
  async function frameSecurityOrigin(targetSession: CDPSession, nativeFrameId: string): Promise<string> {
    const [result] = await Promise.allSettled([
      targetSession.send('Storage.getStorageKey', { frameId: nativeFrameId }),
    ]);
    if (result.status === 'rejected') {
      if (result.reason instanceof Error && result.reason.message.includes('opaque origin')) return 'null';
      throw result.reason;
    }
    const originPart = result.value.storageKey.split('^')[0];
    return normalizeBrowserOrigin(originPart) ?? 'null';
  }
  /** Verifies every claimed web origin in `tree` against Chromium's actual storage key, catching sandboxed opaque documents. */
  async function verifyTreeOrigins(currentSession: CDPSession, tree: FrameTree, inspection?: InspectionChanges): Promise<void> {
    const nodes: FrameTree[] = [];
    const collect = (node: FrameTree) => {
      // An early navigation can already be reflected in this renderer's first reply.
      if (inspection?.departed.has(node.frame.id) && observations.hasLoader(currentSession, node.frame.id, node.frame.loaderId)) {
        inspection.departed.delete(node.frame.id);
      }
      if (normalizeBrowserOrigin(node.frame.securityOrigin) !== null) nodes.push(node);
      for (const child of node.childFrames ?? []) {
        inspection?.parents.set(child.frame.id, node.frame.id);
        collect(child);
      }
    };
    collect(tree);
    const results = await Promise.allSettled(nodes.map(node => frameSecurityOrigin(currentSession, node.frame.id)));
    for (const [index, result] of results.entries()) {
      const { frame } = nodes[index];
      if (inspection?.left(frame.id)) continue;
      if (result.status === 'rejected') throw result.reason;
      frame.securityOrigin = result.value;
    }
  }
  async function scanFrames(inspection?: InspectionChanges) {
    check();
    topRendererDialogPaused = false;
    const revisions = new Map<CDPSession, number>([[session, observations.begin(session)]]);
    const remote = new Map<string, { tree: FrameTree; session: CDPSession; parentId: string }>();
    const roots = new Map<CDPSession, string>();
    const actualFrames = page.frames();
    if (actualFrames.length > 64) throw new RuntimeCapabilityFailure('Browser page contains too many frames');
    const remoteIds = new Map<Frame, string>();
    async function readEmbedded(frame: Frame) {
      let targetSession = sessions.get(frame);
      if (!targetSession) {
        let rawSession: CDPSession;
        try { rawSession = await context.newCDPSession(frame); }
        catch (error) {
          check();
          if (!(error instanceof Error) || ![SHARED_SESSION, `browserContext.newCDPSession: ${SHARED_SESSION}`].includes(error.message)) throw error;
          return;
        }
        const rawSend = rawSession.send.bind(rawSession);
        targetSession = limitCommands(rawSession);
        rawSends.set(targetSession, rawSend);
        sessions.set(frame, targetSession);
        observeSession(targetSession);
        const ownedSession = targetSession;
        targetSession.once('close', () => {
          if (sessions.get(frame) === ownedSession) sessions.delete(frame);
          unobserve.get(ownedSession)?.(); unobserve.delete(ownedSession);
        });
      }
      revisions.set(targetSession, observations.begin(targetSession));
      const enabling = ensurePageEnabled(targetSession);
      const target = (await targetSession.send('Target.getTargetInfo')).targetInfo;
      check();
      if (frame.isDetached() || !page.frames().includes(frame) || target.type !== 'iframe' || !target.parentFrameId) {
        throw new RuntimeCapabilityFailure('Browser embedded document identity changed');
      }
      remoteIds.set(frame, target.targetId);
      inspection?.parents.set(target.targetId, target.parentFrameId);
      let tree: FrameTree | undefined;
      const enabled = await awaitUntilDialog(targetSession, enabling, 'Browser command Page.enable', id => id === target.targetId);
      if (!enabled.paused) {
        const fetched = await awaitUntilDialog<{ frameTree: FrameTree }>(
          targetSession,
          rawSends.get(targetSession)!('Page.getFrameTree') as Promise<{ frameTree: FrameTree }>,
          'Browser command Page.getFrameTree',
          id => id === target.targetId,
        );
        if (!fetched.paused) tree = fetched.value.frameTree;
      }
      if (!tree) {
        const pausedTarget = (await targetSession.send('Target.getTargetInfo')).targetInfo;
        const securityOrigin = await frameSecurityOrigin(targetSession, pausedTarget.targetId);
        check();
        if (frame.isDetached() || !page.frames().includes(frame) || pausedTarget.type !== 'iframe' || !pausedTarget.parentFrameId) {
          throw new RuntimeCapabilityFailure('Browser embedded document identity changed');
        }
        const pausedTree: FrameTree = {
          frame: { id: pausedTarget.targetId, loaderId: `dialog:${dialogSequence}`, securityOrigin, url: pausedTarget.url },
        };
        return { tree: pausedTree, session: targetSession, parentId: pausedTarget.parentFrameId };
      }
      await verifyTreeOrigins(targetSession, tree, inspection);
      check();
      if (frame.isDetached() || !page.frames().includes(frame) || target.targetId !== tree.frame.id) {
        throw new RuntimeCapabilityFailure('Browser embedded document identity changed');
      }
      return { tree, session: targetSession, parentId: target.parentFrameId };
    }
    async function readTop() {
      const fetchTree = () => awaitUntilDialog<{ frameTree: FrameTree }>(
        session,
        rawSends.get(session)!('Page.getFrameTree') as Promise<{ frameTree: FrameTree }>,
        'Browser command Page.getFrameTree',
        id => ![...remoteIds.values()].includes(id),
      );
      const first = await fetchTree();
      if (first.paused) return;
      const tree = first.value.frameTree;
      await verifyTreeOrigins(session, tree, inspection);
      const last = await fetchTree();
      if (last.paused) return;
      const current = last.value.frameTree.frame;
      if (current.id !== tree.frame.id || current.loaderId !== tree.frame.loaderId) {
        throw new PageChangedDuringObservation('Browser document changed during observation');
      }
      return tree;
    }
    // Each renderer reads concurrently. Publish in frame order and drain every session before a scan can retry.
    const deferTop = openDialogFrameId !== undefined;
    const children = actualFrames.filter(frame => frame !== page.mainFrame());
    const [top, ...embedded] = await Promise.allSettled([
      deferTop ? undefined : readTop(),
      ...children.map(readEmbedded),
    ] as const);
    for (const [index, result] of embedded.entries()) {
      if (inspection) {
        const id = remoteIds.get(children[index]);
        if (children[index].isDetached() || (id && inspection.left(id))) continue;
      }
      if (result.status === 'rejected') throw result.reason;
      if (!result.value) continue;
      const child = result.value;
      remote.set(child.tree.frame.id, child);
      roots.set(child.session, child.tree.frame.id);
    }
    if (top.status === 'rejected') throw top.reason;
    // A dialog can arrive before its remote session identifies itself. Only a paused top renderer blocks retries.
    const paused = () => openDialogFrameId !== undefined && !remote.has(openDialogFrameId);
    const original = deferTop && !paused() ? await readTop() : top.value;
    if (!original || paused()) {
      topRendererDialogPaused = paused() && observations.begin(session) === revisions.get(session);
      throw new PageChangedDuringObservation('Browser page holds a dialog while its frames are read');
    }
    check();
    // From here to publication there is no await. Keep the unaffected siblings even if they share a renderer.
    if (inspection) {
      if (inspection.departed.has(original.frame.id)) throw new PageChangedDuringObservation('Browser document changed during observation');
      for (const owned of revisions.keys()) {
        if (!unobserve.has(owned)) revisions.delete(owned);
        else revisions.set(owned, observations.begin(owned));
      }
    }
    // The top frame of each session: a navigation it requests holds back the commands of the whole session.
    roots.set(session, original.frame.id);
    const rows: FrameRow[] = [];
    const live = new Set<string>();
    const webOrigin = normalizeBrowserOrigin;
    const topOrigin = webOrigin(original.frame.securityOrigin);
    const visit = (tree: FrameTree, currentSession: CDPSession, parentFrameId?: string, depth = 0, parentNativeId?: string, parentOrigin: string | null = topOrigin): void => {
      check();
      if (inspection?.left(tree.frame.id)) return;
      if (depth > 8 || rows.length >= 64) throw new RuntimeCapabilityFailure('Browser frame tree exceeds its limit');
      if (live.has(tree.frame.id)) throw new RuntimeCapabilityFailure('Browser frame identity is duplicated');
      const alternate = remote.get(tree.frame.id);
      if (alternate && alternate.parentId !== parentNativeId) throw new RuntimeCapabilityFailure('Embedded document parent identity changed');
      if (alternate) { tree = alternate.tree; currentSession = alternate.session; }
      const native = tree.frame;
      const generation = observations.observe(currentSession, revisions.get(currentSession)!, native.id, native.loaderId, parentNativeId);
      live.add(native.id);
      let record = records.get(native.id);
      if (!record || record.loaderId !== native.loaderId || record.session !== currentSession || record.generation !== generation) {
        record?.world.dispose();
        const referenceBase = options.reserveReferences();
        const frameId = parentFrameId ? `f${referenceBase + 1}` : 'f0';
        record = { nativeId: native.id, loaderId: native.loaderId, frameId, referenceBase, generation,
          session: currentSession, origin: null, url: native.url,
          world: createNodeBrowserWorld({ session: currentSession, frameId: native.id, rootFrameId: roots.get(currentSession)!,
            loaderId: native.loaderId, frameHandle: frameId, referenceBase, source: options.source, assertActive: check, remoteSessionClosed }) };
        records.set(native.id, record);
      }
      record.origin = parentFrameId && parentOrigin === null ? null : webOrigin(native.securityOrigin);
      record.url = inspection?.urls.get(native.id) ?? native.url;
      rows.push({ frameId: record.frameId, ...(parentFrameId ? { parentFrameId } : {}),
        origin: record.origin, url: record.url, accessible: record.origin !== null,
        sameOriginAsTop: record.origin !== null && record.origin === topOrigin,
        ...(record.origin === null ? { inaccessibleReason: 'not-a-web-page' } : {}) });
      for (const child of tree.childFrames ?? []) visit(child, currentSession, record.frameId, depth + 1, native.id, record.origin);
      for (const child of remote.values()) {
        if (child.parentId === native.id && !live.has(child.tree.frame.id)) visit(child.tree, child.session, record.frameId, depth + 1, native.id, record.origin);
      }
    };
    visit(original, session);
    if ([...remote.keys()].some(id => !live.has(id))) throw new RuntimeCapabilityFailure('An embedded document has no confirmed parent');
    for (const [owned, revision] of revisions) {
      if (observations.begin(owned) !== revision) throw new PageChangedDuringObservation('Browser events changed during observation');
    }
    for (const [id, record] of records) {
      if (!live.has(id)) { record.world.dispose(); records.delete(id); }
    }
    const confirmed = new Map<string, FrameRelation>();
    for (const [id, record] of records) confirmed.set(id, observations.relation(session, record.session, id));
    relations = confirmed;
    observed = rows;
    return rows;
  }
  function resolve(frameId = 'f0', webOnly = true) {
    check();
    const record = [...records.values()].find(value => value.frameId === frameId);
    if (!record || (webOnly && !record.origin)) throw new RuntimeCapabilityFailure('Browser document must be observed before this action');
    return record;
  }
  function resolveNative(nativeId: string) {
    check();
    const record = records.get(nativeId);
    if (!record?.origin) throw new RuntimeCapabilityFailure('Focused browser document is unavailable');
    return record;
  }
  function lookupDialogSource(opening: NodeBrowserDialogOpening): DialogSourceRead<{ record: ReturnType<typeof resolve>; confirmed: ConfirmedDialogSource }> {
    check();
    if (opening.session !== session) throw new RuntimeCapabilityFailure('Browser dialog has another event channel');
    const record = records.get(opening.frameId);
    const relation = relations.get(opening.frameId);
    if (!record || !relation || relation.frameSession !== record.session) return { status: 'stale' };
    if (!observations.isRelationCurrent(relation, opening.session)) return { status: 'stale' };
    const observed = observations.current(record.session, opening.frameId);
    if (!observed || observed.loaderId !== record.loaderId || observed.generation !== record.generation) {
      return { status: 'stale' };
    }
    if (!record.origin) {
      return record.url === '' || record.url === 'about:blank' ? { status: 'stale' } : { status: 'unconfirmed' };
    }
    const confirmed: ConfirmedDialogSource = {
      frameId: opening.frameId, session: opening.session, frameSession: record.session, relation,
      loaderId: observed.loaderId, generation: observed.generation,
    };
    return { status: 'confirmed', value: { record, confirmed } };
  }
  function dialogSource(confirmed: ConfirmedDialogSource) {
    check();
    const record = resolveNative(confirmed.frameId);
    observations.verifyRelation(confirmed.relation, confirmed.session);
    const current = observations.current(confirmed.frameSession, confirmed.frameId);
    if (!confirmed.loaderId || record.session !== confirmed.frameSession || record.loaderId !== confirmed.loaderId
      || !current || current.loaderId !== confirmed.loaderId || current.generation !== confirmed.generation || record.generation !== confirmed.generation) {
      throw new RuntimeCapabilityFailure('The original dialog document identity changed');
    }
    return record;
  }
  /**
   * The element of the frame and the element of each frame above it are rendered larger than 1×1 and neither hidden
   * nor fully transparent. An element that left the page meanwhile counts as shown.
   */
  async function shown(frameId: string): Promise<boolean> {
    const rowOf = (id: string) => {
      const row = observed.find(candidate => candidate.frameId === id);
      if (!row) throw new RuntimeCapabilityFailure('Browser document must be observed before this action');
      return row;
    };
    for (let row = rowOf(frameId); row.parentFrameId !== undefined; row = rowOf(row.parentFrameId)) {
      const child = resolve(row.frameId, false);
      const parent = resolve(row.parentFrameId, false);
      const { backendNodeId } = await parent.session.send('DOM.getFrameOwner', { frameId: child.nativeId });
      const element = await parent.world.callOnNode(backendNodeId, frameElementShown, null);
      if (element && !element.value) return false;
    }
    return true;
  }
  return Object.freeze({ page, session, frames, resolve, resolveNative, findNative: (nativeId: string) => records.get(nativeId),
    lookupDialogSource, dialogSource, shown, navigateToHistoryEntry,
    /** The address the top document is still opening, as `opening` above. */
    opening: () => opening,
    currentTopLoaderId: () => opening === undefined ? observations.loaderId(session, mainFrameId) : undefined,
    // Before commit the old loader is still visible. After commit the navigation event carries the new loader.
    hasTopDocument: (loaderId: string) => opening === undefined && observations.hasLoader(session, mainFrameId, loaderId) === true,
    hasFrameDocument: (nativeId: string, loaderId: string) => {
      const record = records.get(nativeId);
      return Boolean(record && unobserve.has(record.session) && observations.hasLoader(record.session, nativeId, loaderId));
    },
    /** The top document is navigating or loading. */
    navigating: () => opening !== undefined || loading,
    dialogOpen: () => dialogShown,
    /** The frames of the last completed scan; read while the page answers no command. */
    observed: () => observed,
    /** The title of the top document; the browser gives it while the page answers no command. */
    async title(): Promise<string> { check(); return (await session.send('Target.getTargetInfo')).targetInfo.title; },
    async nativeTree(): Promise<FrameTree> { check(); return (await session.send('Page.getFrameTree')).frameTree; },
    observeDialogs(opening: (event: NodeBrowserDialogOpening) => void, closed: (event: NodeBrowserDialogClosed) => void) {
      openingListeners.add(opening); closedListeners.add(closed);
      return () => { openingListeners.delete(opening); closedListeners.delete(closed); };
    },
    /**
     * Stops new scripts in every document of the page; each command has the browser command limit. A document whose
     * page or frame closed before the command answered runs no script.
     */
    async disableScripts(): Promise<void> {
      if (released || page.isClosed()) return;
      const settled = await Promise.allSettled([session, ...sessions.values()]
        .map(target => target.send('Emulation.setScriptExecutionDisabled', { value: true })));
      const errors = settled.flatMap(result => result.status === 'rejected' && !targetClosed(result.reason) ? [result.reason] : []);
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'Browser scripts could not be disabled');
    },
    dispose(): void {
    released = true;
    session.off('Page.frameStartedNavigating', startedNavigating);
    session.off('Page.frameStartedLoading', startedLoading);
    session.off('Page.frameNavigated', committed);
    session.off('Page.frameStoppedLoading', stoppedLoading);
    session.off('Page.loadEventFired', loaded);
    for (const record of records.values()) record.world.dispose();
    records.clear();
    for (const release of unobserve.values()) release();
    unobserve.clear(); openingListeners.clear(); closedListeners.clear(); dialogOpeningWaiters.clear();
  } });
}

export type NodeBrowserPage = Awaited<ReturnType<typeof createNodeBrowserPage>>;
