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
}
interface NativeLease {
  record: TargetRecord;
  loaderId: string;
  invocation: NodeBrowserInvocation;
}

/** Root Fetch observes every redirect before dispatch; original popup policy owns permission. */
export async function createNodeBrowserNetwork(options: {
  browser: Browser;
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
  const pending = new Set<Promise<unknown>>();
  const shutdownErrors: unknown[] = [];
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
      if (closing && closed) { shutdownErrors.push(cause); return; }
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
    if (takeoverWindow(target)) return register(target);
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
  const paused = (event: { requestId: string; frameId: string; resourceType: string; request: { url: string } }) => {
    const original = (async () => {
      if (closing) { await session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }); return; }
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
      if (allowed) await session.send('Fetch.continueRequest', { requestId: event.requestId });
      else await session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' });
    })();
    observe(original);
  };
  session.on('Fetch.requestPaused', paused);
  session.on('Target.targetDestroyed', event => {
    const record = targets.get(event.targetId);
    if (record) { record.destroyed = true; record.contents.emit('destroyed'); }
    for (const [id, value] of frameOwners) if (value === record || id === event.targetId) frameOwners.delete(id);
    targets.delete(event.targetId);
  });
  session.once('close', () => { closed = true; });
  await session.send('Target.setDiscoverTargets', { discover: true });
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  return Object.freeze({ session,
    async bind(page: NodeBrowserPage, created = false) {
      const info = (await page.session.send('Target.getTargetInfo')).targetInfo;
      const tree = await page.nativeTree();
      if (info.type !== 'page' || info.targetId !== tree.frame.id) throw new RuntimeCapabilityFailure('Browser page target identity differs');
      if (!created && !targets.has(info.targetId) && !takeoverWindow(info)) {
        throw new RuntimeCapabilityFailure('This popup has no admitted original operation');
      }
      const record = register(info);
      if (record.page && record.page !== page) throw new RuntimeCapabilityFailure('Browser target already belongs to another Page');
      record.page = page;
      page.session.on('Page.frameNavigated', event => {
        if (event.frame.id === record.nativeId) { record.url = event.frame.url; policy.documentChanged(record.contents); }
      });
      page.session.on('Page.frameDetached', event => { frameOwners.delete(event.frameId); });
      return Object.freeze({
        nativeId: record.nativeId,
        openerId: info.openerId,
        approvedNavigation(url: string): void { policy.approvedNavigation(record.contents, url); },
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
    beginClosing(): void { closing = true; },
    async close(): Promise<void> {
      closing = true;
      await Promise.allSettled([...pending]);
      session.off('Fetch.requestPaused', paused);
      if (failure) throw failure;
      return;
    },
    shutdownErrors,
  });
}

export type NodeBrowserNetwork = Awaited<ReturnType<typeof createNodeBrowserNetwork>>;
