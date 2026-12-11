import type { BrowserContext, CDPSession, Frame, Page } from 'playwright-core';
import { RuntimeCapabilityFailure } from '@/core/tools/runtimeCapabilityFailure';
import { normalizeBrowserOrigin } from '@/core/permissions/browserToolPolicy';
import { createNodeBrowserWorld, PageChangedDuringObservation } from './nodeBrowserWorld';
import { limitCommands } from './cdpLimit';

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
export function createNodeBrowserFrameObservations() {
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
/** Runs in the page on the element of an embedded frame: it is rendered larger than 1×1 and can be seen. */
function frameElementShown(element: Node): boolean {
  if (!(element instanceof Element)) return false;
  const box = element.getBoundingClientRect();
  return box.width > 1 && box.height > 1 && element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
}
/** How many times a frame scan is taken before a page that never holds still fails it. */
const SCAN_ATTEMPTS = 20;
const SHARED_SESSION ='This frame does not have a separate CDP session, it is a part of the parent frame\'s session';
export interface NodeBrowserDialogOpening {
  frameId: string;
  type: string;
  message: string;
  defaultPrompt?: string;
  session: CDPSession;
  frameSession: CDPSession;
  relation: FrameRelation;
  loaderId?: string;
  generation?: number;
  dialogSequence: number;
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
export interface NodeBrowserDialogClosed { frameId: string; result: boolean; session: CDPSession; generation?: number; dialogSequence?: number }

/** Native frame identities and isolated worlds belong to one original Page. */
export async function createNodeBrowserPage(options: {
  page: Page;
  context: BrowserContext;
  source: string;
  reserveReferences(): number;
  assertActive(): void;
  notifyFailure(error: RuntimeCapabilityFailure): void;
}) {
  const { page, context } = options;
  const openingListeners = new Set<(event: NodeBrowserDialogOpening) => void>();
  const closedListeners = new Set<(event: NodeBrowserDialogClosed) => void>();
  const unobserve = new Map<CDPSession, () => void>();
  const observations = createNodeBrowserFrameObservations();
  let dialogSequence = 0;
  const sessions = new Map<Frame, CDPSession>();
  let relations = new Map<string, FrameRelation>();
  const records = new Map<string, { nativeId: string; loaderId: string; frameId: string; referenceBase: number;
    session: CDPSession; generation: number; world: ReturnType<typeof createNodeBrowserWorld>; origin: string | null; url: string }>();
  let observationFailure: RuntimeCapabilityFailure | undefined;
  /** A dialog of the page is open; the browser answers no command that reaches the page until it closes. */
  let dialogShown = false;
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
    const attached = observeEvent((event: { frameId: string; parentFrameId: string }) => { observations.attach(owned, event.frameId, event.parentFrameId); });
    const detached = observeEvent((event: { frameId: string }) => { observations.detach(owned, event.frameId); });
    const opening = observeEvent((event: { frameId: string; type: string; message: string; defaultPrompt?: string }) => {
      if (owned !== session) return;
      dialogShown = true;
      const record = records.get(event.frameId);
      const relation = relations.get(event.frameId);
      if (!record || !relation || relation.frameSession !== record.session) {
        throw new RuntimeCapabilityFailure('Browser dialog has no confirmed Page relationship');
      }
      observations.verifyRelation(relation, owned);
      if (!Number.isSafeInteger(++dialogSequence)) throw new RuntimeCapabilityFailure('Browser dialog identities exhausted');
      const observed = observations.current(record.session, event.frameId);
      const captured = { ...event, session: owned, frameSession: record.session, relation,
        loaderId: observed?.loaderId, generation: observed?.generation, dialogSequence };
      if (!dialogs.has(event.frameId)) dialogs.set(event.frameId, captured);
      for (const listener of openingListeners) listener(captured);
    });
    const closed = observeEvent((event: { frameId: string; result: boolean }) => {
      if (owned !== session) return;
      dialogShown = false;
      const original = dialogs.get(event.frameId);
      dialogs.delete(event.frameId);
      for (const listener of closedListeners) listener({ ...event, session: owned,
        generation: original?.generation, dialogSequence: original?.dialogSequence });
    });
    owned.on('Page.frameNavigated', navigated);
    owned.on('Page.frameAttached', attached);
    owned.on('Page.frameDetached', detached);
    owned.on('Page.javascriptDialogOpening', opening);
    owned.on('Page.javascriptDialogClosed', closed);
    unobserve.set(owned, () => {
      owned.off('Page.javascriptDialogOpening', opening);
      owned.off('Page.javascriptDialogClosed', closed);
      owned.off('Page.frameNavigated', navigated); owned.off('Page.frameDetached', detached); owned.off('Page.frameAttached', attached);
      observations.close(owned); dialogs.clear();
    });
    owned.once('close', () => { unobserve.get(owned)?.(); unobserve.delete(owned); });
  }
  const session = limitCommands(await context.newCDPSession(page));
  observeSession(session);
  // The browser answers this while the page holds a dialog or a navigation of its top document is pending.
  const mainFrameId = (await session.send('Target.getTargetInfo')).targetInfo.targetId;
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
  let scanning: ReturnType<typeof scanFrames> | undefined;
  /** The frames of the last completed scan. */
  let observed: readonly FrameRow[] = [];
  /** A scan that a frame event interrupted is taken again; a page whose embedded documents keep reloading still settles. */
  async function stableScan() {
    for (let attempt = 1; ; attempt++) {
      const [scanned] = await Promise.allSettled([scanFrames()]);
      if (scanned.status === 'fulfilled') return scanned.value;
      if (!(scanned.reason instanceof PageChangedDuringObservation) || attempt >= SCAN_ATTEMPTS) throw scanned.reason;
    }
  }
  function frames() {
    if (scanning) return scanning;
    const original = stableScan();
    scanning = original;
    void original.then(() => { if (scanning === original) scanning = undefined; },
      () => { if (scanning === original) scanning = undefined; });
    return original;
  }
  async function scanFrames() {
    check();
    const revisions = new Map<CDPSession, number>([[session, observations.begin(session)]]);
    const original = (await session.send('Page.getFrameTree')).frameTree;
    // The top frame of each session: a navigation it requests holds back the commands of the whole session.
    const roots = new Map<CDPSession, string>([[session, original.frame.id]]);
    const remote = new Map<string, { tree: FrameTree; session: CDPSession; parentId: string }>();
    const actualFrames = page.frames();
    if (actualFrames.length > 64) throw new RuntimeCapabilityFailure('Browser page contains too many frames');
    for (const frame of actualFrames) {
      if (frame === page.mainFrame()) continue;
      let targetSession = sessions.get(frame);
      if (!targetSession) {
        try { targetSession = limitCommands(await context.newCDPSession(frame)); }
        catch (error) {
          check();
          if (!(error instanceof Error) || ![SHARED_SESSION, `browserContext.newCDPSession: ${SHARED_SESSION}`].includes(error.message)) throw error;
          continue;
        }
        sessions.set(frame, targetSession);
        observeSession(targetSession);
        await targetSession.send('Page.enable');
        const ownedSession = targetSession;
        targetSession.once('close', () => {
          if (sessions.get(frame) === ownedSession) sessions.delete(frame);
          unobserve.get(ownedSession)?.(); unobserve.delete(ownedSession);
        });
      }
      revisions.set(targetSession, observations.begin(targetSession));
      const tree = (await targetSession.send('Page.getFrameTree')).frameTree;
      const target = (await targetSession.send('Target.getTargetInfo')).targetInfo;
      check();
      if (frame.isDetached() || !page.frames().includes(frame) || target.type !== 'iframe'
        || target.targetId !== tree.frame.id || !target.parentFrameId) {
        throw new RuntimeCapabilityFailure('Browser embedded document identity changed');
      }
      remote.set(tree.frame.id, { tree, session: targetSession, parentId: target.parentFrameId });
      roots.set(targetSession, tree.frame.id);
    }
    const rows: FrameRow[] = [];
    const live = new Set<string>();
    const webOrigin = normalizeBrowserOrigin;
    const topOrigin = webOrigin(original.frame.securityOrigin);
    const visit = (tree: FrameTree, currentSession: CDPSession, parentFrameId?: string, depth = 0, parentNativeId?: string): void => {
      check();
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
            loaderId: native.loaderId, frameHandle: frameId, referenceBase, source: options.source, assertActive: check }) };
        records.set(native.id, record);
      }
      record.origin = webOrigin(native.securityOrigin);
      record.url = native.url;
      rows.push({ frameId: record.frameId, ...(parentFrameId ? { parentFrameId } : {}),
        origin: record.origin, url: record.url, accessible: record.origin !== null,
        sameOriginAsTop: record.origin !== null && record.origin === topOrigin,
        ...(record.origin === null ? { inaccessibleReason: 'not-a-web-page' } : {}) });
      for (const child of tree.childFrames ?? []) visit(child, currentSession, record.frameId, depth + 1, native.id);
      for (const child of remote.values()) {
        if (child.parentId === native.id && !live.has(child.tree.frame.id)) visit(child.tree, child.session, record.frameId, depth + 1, native.id);
      }
    };
    visit(original, session);
    if ([...remote.keys()].some(id => !live.has(id))) throw new RuntimeCapabilityFailure('An embedded document has no confirmed parent');
    const current = (await session.send('Page.getFrameTree')).frameTree.frame;
    check();
    if (current.id !== original.frame.id || current.loaderId !== original.frame.loaderId) {
      throw new PageChangedDuringObservation('Browser document changed during observation');
    }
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
  function dialogSource(opening: NodeBrowserDialogOpening) {
    check();
    const record = resolveNative(opening.frameId);
    observations.verifyRelation(opening.relation, opening.session);
    const current = observations.current(opening.frameSession, opening.frameId);
    if (!opening.loaderId || record.session !== opening.frameSession || record.loaderId !== opening.loaderId
      || !current || current.loaderId !== opening.loaderId || current.generation !== opening.generation || record.generation !== opening.generation) {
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
    dialogSource, shown,
    /** The address the top document is still opening, as `opening` above. */
    opening: () => opening,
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
    unobserve.clear(); openingListeners.clear(); closedListeners.clear();
  } });
}

export type NodeBrowserPage = Awaited<ReturnType<typeof createNodeBrowserPage>>;
