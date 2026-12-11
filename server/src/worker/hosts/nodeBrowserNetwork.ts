import { EventEmitter } from 'node:events';
import type { Browser } from 'playwright-core';
import { createBrowserPopupPolicy, type PopupContents } from '../../../../abu-browser-shared/browserPopupPolicy.cjs';
import { RuntimeCapabilityFailure } from '@/core/tools/runtimeCapabilityFailure';
import { normalizeBrowserOrigin } from '@/core/permissions/browserToolPolicy';
import type { NodeBrowserPage } from './nodeBrowserPage';
import type { NodeBrowserInvocation } from './nodeBrowserCatalog';

interface NativeTarget {
  targetId: string;
  type: string;
  url: string;
  browserContextId?: string;
  openerId?: string;
  openerFrameId?: string;
  parentFrameId?: string;
}
interface TargetRecord {
  nativeId: string;
  contextId?: string;
  contents: PopupContents;
  page?: NodeBrowserPage;
  destroyed: boolean;
  url: string;
  /** The page whose action opened this window before the window requested its first document. */
  openedBy?: TargetRecord;
}
interface NativeLease {
  record: TargetRecord;
  loaderId: string;
  invocation: NodeBrowserInvocation;
}

/** Root Fetch observes every redirect before dispatch; original popup policy owns permission. */
export async function createNodeBrowserNetwork(options: {
  browser: Browser;
  /** The browser context that holds the run's pages; requests of other contexts are refused. */
  browserContextId: string;
  conversationId: string;
  runId: string;
  permitsDocument(url: string, parent: string | null, invocation?: NodeBrowserInvocation): boolean;
  /**
   * Whether a window the page `openerId` opens belongs to the person's takeover of that page. Such a window is a tab
   * of the takeover; its documents are checked by `permitsDocument` like every other document.
   */
  takeoverOpens(openerId: string): boolean;
  notifyFailure(error: RuntimeCapabilityFailure): void;
}) {
  const session = await options.browser.newBrowserCDPSession();
  const targets = new Map<string, TargetRecord>();
  const frameOwners = new Map<string, TargetRecord>();
  const preparing = new Map<string, Promise<TargetRecord | undefined>>();
  const leases = new Map<string, NativeLease>();
  /** Windows the person's takeover opened, by the page that opened them. */
  const takeoverTargets = new Map<string, string>();
  const pending = new Set<Promise<unknown>>();
  const shutdownErrors: unknown[] = [];
  /** Answers that failed while the network closed. */
  const closingErrors: unknown[] = [];
  let closed = false;
  let closing = false;
  let failure: RuntimeCapabilityFailure | undefined;
  let sequence = 0;
  const originOf = normalizeBrowserOrigin;
  const policy = createBrowserPopupPolicy({ originOf });
  const owner = Object.freeze({ key: `${options.conversationId}\0${options.runId}`,
    conversationId: options.conversationId, runKey: options.runId });
  function observe(original: Promise<unknown>): void {
    pending.add(original);
    void original.then(() => { pending.delete(original); }, (cause: unknown) => {
      pending.delete(original);
      // Chromium may report the end of the session after an answer has failed; close() decides once it knows.
      if (closing) { closingErrors.push(cause); return; }
      failure ??= new RuntimeCapabilityFailure('Browser request control failed', { cause });
      options.notifyFailure(failure);
    });
  }
  function register(info: NativeTarget): TargetRecord {
    let record = targets.get(info.targetId);
    if (record) return record;
    const events = new EventEmitter();
    record = { nativeId: info.targetId, contextId: info.browserContextId, destroyed: false, url: info.url,
      contents: Object.assign(events, { id: ++sequence,
        getURL: () => record!.page?.page.url() ?? record!.url, isDestroyed: () => record!.destroyed }) };
    targets.set(info.targetId, record);
    frameOwners.set(info.targetId, record);
    return record;
  }
  function takeoverWindow(info: NativeTarget): boolean {
    const opener = info.openerId === undefined ? undefined : targets.get(info.openerId);
    return info.type === 'page' && !!opener && !opener.destroyed && opener.contextId === info.browserContextId
      && options.takeoverOpens(opener.nativeId);
  }
  async function resolveFrame(frameId: string, infos: NativeTarget[], request?: { frameId: string; url: string; document: boolean }): Promise<TargetRecord | undefined> {
    const existing = frameOwners.get(frameId);
    if (existing && !existing.destroyed) return existing;
    const target = infos.find(info => info.targetId === frameId);
    // A document of another browser context (the browser's own pages) belongs to no page of the run.
    if (target && target.browserContextId !== options.browserContextId) return undefined;
    if (target?.type === 'iframe' && target.parentFrameId) {
      const parent = await resolveFrame(target.parentFrameId, infos, request);
      if (parent && parent.contextId === target.browserContextId) { frameOwners.set(frameId, parent); return parent; }
      return undefined;
    }
    for (const record of targets.values()) {
      if (!record.page || record.destroyed) continue;
      const tree = await record.page.nativeTree();
      const visit = (node: typeof tree, depth: number): void => {
        if (depth > 8) throw new RuntimeCapabilityFailure('Browser frame tree exceeds its limit');
        frameOwners.set(node.frame.id, record);
        for (const child of node.childFrames ?? []) visit(child, depth + 1);
      };
      visit(tree, 0);
      if (frameOwners.get(frameId) === record) return record;
    }
    if (!target || target.type !== 'page' || !target.openerId || !request?.document || request.frameId !== frameId) return undefined;
    if (takeoverWindow(target)) {
      takeoverTargets.set(target.targetId, target.openerId);
      return register(target);
    }
    const source = targets.get(target.openerId);
    const lease = source && leases.get(source.nativeId);
    if (!source?.page || !lease || source.destroyed || source.contextId !== target.browserContextId
      || (target.openerFrameId !== undefined && target.openerFrameId !== source.nativeId)) return undefined;
    const actual = (await source.page.nativeTree()).frame;
    if (actual.id !== source.nativeId || actual.loaderId !== lease.loaderId || leases.get(source.nativeId) !== lease) return undefined;
    const ticket = policy.request(source.contents, request.url);
    if (!ticket) return undefined;
    const child = register(target);
    policy.attach(child.contents, ticket);
    return child;
  }
  /** Answers a paused request. A request the page dropped meanwhile, as a frame that loads another document does, needs none. */
  async function answer(method: 'Fetch.continueRequest' | 'Fetch.failRequest', requestId: string): Promise<void> {
    const [sent] = await Promise.allSettled([method === 'Fetch.continueRequest' ? session.send(method, { requestId })
      : session.send(method, { requestId, errorReason: 'BlockedByClient' })]);
    if (sent.status === 'rejected' && !(sent.reason instanceof Error && sent.reason.message.includes('Invalid InterceptionId'))) throw sent.reason;
  }
  const paused = (event: { requestId: string; frameId: string; resourceType: string; request: { url: string } }) => {
    const original = (async () => {
      if (closing) { await answer('Fetch.failRequest', event.requestId); return; }
      let record = frameOwners.get(event.frameId);
      if (!record) {
        let ready = preparing.get(event.frameId);
        if (!ready) {
          ready = session.send('Target.getTargets').then(result => resolveFrame(event.frameId, result.targetInfos,
            { frameId: event.frameId, url: event.request.url, document: event.resourceType === 'Document' }));
          preparing.set(event.frameId, ready);
        }
        try { record = await ready; }
        finally { if (preparing.get(event.frameId) === ready) preparing.delete(event.frameId); }
      }
      const resourceType = record?.nativeId === event.frameId && event.resourceType === 'Document' ? 'mainFrame' : 'subFrame';
      const allowed = !closing && record && !record.destroyed
        && (event.resourceType !== 'Document' || options.permitsDocument(event.request.url,
          resourceType === 'mainFrame' ? null : record.contents.getURL(), leases.get(record.nativeId)?.invocation))
        && policy.permitsRequest(record.contents.id, event.request.url, resourceType);
      const opener = resourceType === 'mainFrame' ? record?.openedBy : undefined;
      if (record && opener) record.openedBy = undefined;
      await answer(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', event.requestId);
      // A window an action opened whose first document is refused is the action's blocked popup.
      if (!allowed && record && opener && !record.destroyed && !closing) {
        policy.deny(opener.contents);
        await closeWindow(record.nativeId, event.request.url);
      }
    })();
    observe(original);
  };
  session.on('Fetch.requestPaused', paused);
  /** Closes a window the task keeps no tab for, and goes on with the task. A window that has already gone needs nothing. */
  async function closeWindow(targetId: string, url: string): Promise<void> {
    const [closed] = await Promise.allSettled([session.send('Target.closeTarget', { targetId })]);
    if (closed.status === 'rejected') {
      if (closed.reason instanceof Error && closed.reason.message.includes('No target found for targetId')) return;
      throw closed.reason;
    }
    console.info('[browser] Closed a window that no action of the task opened', originOf(url) ?? 'without a website');
  }
  /**
   * A window an action of the task opens is the action's from the moment Chromium creates it: one opened empty
   * requests its first document only when the page sends it to an address, often after the action has ended. Its
   * documents must keep the origin the action may open.
   */
  session.on('Target.targetCreated', ({ targetInfo: info }: { targetInfo: NativeTarget }) => {
    if (closing || info.type !== 'page' || info.openerId === undefined || targets.has(info.targetId)
      || info.browserContextId !== options.browserContextId || takeoverWindow(info)) return;
    const source = targets.get(info.openerId);
    if (!source?.page || source.destroyed || !leases.has(source.nativeId)
      || (info.openerFrameId !== undefined && info.openerFrameId !== source.nativeId)) return;
    const ticket = policy.request(source.contents, source.contents.getURL());
    if (!ticket) return;
    const child = register(info);
    policy.attach(child.contents, ticket);
    child.openedBy = source;
  });
  session.on('Target.targetDestroyed', event => {
    takeoverTargets.delete(event.targetId);
    const record = targets.get(event.targetId);
    if (record) { record.destroyed = true; record.contents.emit('destroyed'); }
    for (const [id, value] of frameOwners) if (value === record || id === event.targetId) frameOwners.delete(id);
    targets.delete(event.targetId);
  });
  session.once('close', () => { closed = true; });
  await session.send('Target.setDiscoverTargets', { discover: true });
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  return Object.freeze({ session,
    /**
     * Binds a page to its target. A window that neither the task created, an action of the task opened nor a takeover
     * still running opened is closed, and the result is null.
     */
    async bind(page: NodeBrowserPage, created = false) {
      const info = (await page.session.send('Target.getTargetInfo')).targetInfo;
      const tree = await page.nativeTree();
      if (info.type !== 'page' || info.targetId !== tree.frame.id) throw new RuntimeCapabilityFailure('Browser page target identity differs');
      const takeoverOpener = takeoverTargets.get(info.targetId) ?? (takeoverWindow(info) ? info.openerId : undefined);
      const operation = created || (targets.has(info.targetId) && !takeoverTargets.has(info.targetId));
      if (!operation && (takeoverOpener === undefined || !options.takeoverOpens(takeoverOpener))) {
        await closeWindow(info.targetId, info.url);
        return null;
      }
      if (!operation) takeoverTargets.set(info.targetId, takeoverOpener!);
      const record = register(info);
      if (record.page && record.page !== page) throw new RuntimeCapabilityFailure('Browser target already belongs to another Page');
      record.page = page;
      page.session.on('Page.frameNavigated', event => {
        if (event.frame.id === record.nativeId) { record.url = event.frame.url; policy.documentChanged(record.contents); }
      });
      // A frame belongs to its page from the moment it attaches, before its first request.
      page.session.on('Page.frameAttached', event => { if (!record.destroyed) frameOwners.set(event.frameId, record); });
      page.session.on('Page.frameDetached', event => { frameOwners.delete(event.frameId); });
      return Object.freeze({
        nativeId: record.nativeId,
        openerId: info.openerId,
        /** The window belongs to the person's takeover of its opener. */
        takeover: !operation,
        approvedNavigation(url: string): void { policy.approvedNavigation(record.contents, url); },
        /** The running action of this page may open one window: it gets the user activation that window needs. */
        canActivate: () => policy.canActivate(record.contents),
        begin(loaderId: string, invocation: NodeBrowserInvocation, popupEligible: boolean) {
          if (closing || leases.has(record.nativeId)) throw new RuntimeCapabilityFailure('This page already has an active browser operation');
          const lease: NativeLease = { record, loaderId, invocation };
          leases.set(record.nativeId, lease);
          const action = policy.beginAction(record.contents, { owner,
            origin: popupEligible && invocation.authorization.popupOrigin === invocation.authorization.expectedOrigin
              ? invocation.authorization.popupOrigin ?? null : null,
            signal: invocation.signal, isCurrent: () => leases.get(record.nativeId) === lease && !record.destroyed });
          return Object.freeze({ get blocked() { return action.blocked; }, get message() { return action.message; },
            end(): void { action.end(); if (leases.get(record.nativeId) === lease) leases.delete(record.nativeId); } });
        },
      });
    },
    /** Closes the windows the takeover of `openerId` opened that have no page yet; the takeover has ended. */
    async closeTakeoverWindows(openerId: string): Promise<void> {
      for (const [targetId, opener] of [...takeoverTargets]) {
        const record = targets.get(targetId);
        if (opener !== openerId || record?.page) continue;
        takeoverTargets.delete(targetId);
        await closeWindow(targetId, record?.url ?? '');
      }
    },
    beginClosing(): void { closing = true; },
    async close(): Promise<void> {
      closing = true;
      // A closed browser answers no command still in flight, so its requests need no answer.
      const gone = Promise.withResolvers<void>();
      const disconnected = () => gone.resolve();
      options.browser.once('disconnected', disconnected);
      session.once('close', disconnected);
      if (closed || !options.browser.isConnected()) disconnected();
      try { await Promise.race([Promise.allSettled([...pending]), gone.promise]); }
      finally { options.browser.off('disconnected', disconnected); session.off('close', disconnected); }
      session.off('Fetch.requestPaused', paused);
      // An answer the browser could not take because it closed needs none; any other failure stands.
      for (const cause of closingErrors.splice(0)) {
        if (closed || !options.browser.isConnected()) shutdownErrors.push(cause);
        else failure ??= new RuntimeCapabilityFailure('Browser request control failed', { cause });
      }
      if (failure) throw failure;
      return;
    },
    shutdownErrors,
  });
}

export type NodeBrowserNetwork = Awaited<ReturnType<typeof createNodeBrowserNetwork>>;
