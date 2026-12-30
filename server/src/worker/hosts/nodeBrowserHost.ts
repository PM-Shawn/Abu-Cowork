import type { Dialog } from 'playwright-core';
import { randomUUID } from 'node:crypto';
import type { ToolExecutionContext } from '@/types';
import type { RunPermissionCeiling } from '@/core/permissions/runPermissionCeiling';
import type { PermissionMode } from '@/core/permissions/permissionMode';
import { normalizeBrowserOrigin } from '@/core/permissions/browserToolPolicy';
import { resolveBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import { RuntimeCapabilityFailure } from '@/core/tools/runtimeCapabilityFailure';
import { keyEventFor } from '../../../../abu-browser-shared/browserKeyboard.cjs';
import { JS_DIALOG_AUTO_DISMISS_MS, JS_DIALOG_UNTRUSTED_NOTICE } from '../../../../abu-browser-bridge/src/types';
import { parseBatchSteps } from '../../../../abu-browser-bridge/src/batch';
import { createNodeBrowserLifecycle, withBrowserWrites } from './nodeBrowserLifecycle';
import { createNodeBrowserTemporary } from './nodeBrowserTemporary';
import { ENV_WORKSPACE, type EnvFiles } from './envFiles';
import type { DaemonChannel } from '../daemonChannel';
import { externalInputDigest } from '../externalOps';
import { decideApproval, enterWait, type BrowserHandoffKind } from '../waits';
import { browserWaitChecks, inspectBrowserWait, screenContext } from './browserWait';
import { createBrowserLoginHistory, createBrowserLoginState } from './browserLoginState';
import { BrowserHandoffRequired, closingTakeoverWindows, type BrowserTakeover } from './browserTakeover';
import type { ExpertWork } from './expertWork';
import { actsOnPage, evaluateCloudBrowserAction } from './browserPolicy';
import { confirmDialogSource, createNodeBrowserPage, targetClosed, type ConfirmedDialogSource, type FrameRow, type NodeBrowserPage, type NodeBrowserDialogOpening } from './nodeBrowserPage';
import { isHighRiskUrl } from '../../../../abu-browser-shared/highRiskSites.mjs';
import { BrowserCommandTimeout, CDP_COMMAND_TIMEOUT_MS, within } from './cdpLimit';
import type { RuntimeBrowserDialogReceipt } from '@/core/browser/runtimeBrowserOperation';
import { createNodeBrowserNetwork } from './nodeBrowserNetwork';
import { createNodeBrowserDownloads, DOWNLOAD_CLAIM_MS } from './nodeBrowserDownloads';
import type { AuthorizedBrowserCall, NodeBrowserInvocation } from './nodeBrowserCatalog';
import { addressOf, NodeBrowserActionError, NOT_SENT, NOT_SENT_UNANSWERED, PageChangedDuringObservation, SENT_UNANSWERED,
  type NodeBrowserActionOutcome } from './nodeBrowserWorld';
import { KEY_FOCUS_UNKNOWN, keyTarget } from './browserKeyFocus';
import { prepareBrowserUpload } from './nodeBrowserFiles';

declare const __NODE_BROWSER_CONTENT_SOURCE__: string;

interface DocumentTree { frame: { id: string; loaderId: string }; childFrames?: DocumentTree[] }
/** How a step handed to the person ended, in the words the model reads. */
interface BrowserStepAnswer { success: boolean; message: string }
/** The document native frame `frameId` of `tree` shows, or undefined when the tree holds no such frame. */
function frameDocument(tree: DocumentTree, frameId: string): string | undefined {
  if (tree.frame.id === frameId) return tree.frame.loaderId;
  for (const child of tree.childFrames ?? []) {
    const found = frameDocument(child, frameId);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The frame an action targets and each frame above it up to the top document, as the permission gate judges them. */
function frameAncestry<T extends { frameId: string; parentFrameId?: string }>(frames: readonly T[], frameId: string): T[] {
  const chain: T[] = [];
  for (let id: string | undefined = frameId; id !== undefined;) {
    const frame = frames.find(candidate => candidate.frameId === id);
    if (!frame || chain.includes(frame)) throw new RuntimeCapabilityFailure('Browser frame ancestry is unavailable');
    chain.push(frame);
    id = frame.parentFrameId;
  }
  return chain;
}

/** The page holds a dialog; the browser answers no command that reaches it until the dialog is answered. */
const DIALOG_OPEN = 'A dialog of the page is open, and the page answers nothing else until it is answered. '
  + 'Read it with get_dialog and answer it with handle_dialog first.';
/** The top document is still opening `url`; the browser answers no command that reaches the page until it does. */
function stillOpening(url: string): string {
  return `The page is still opening ${addressOf(url)}. Observe it again later; do not replay the action that opened it.`;
}
/** Tools that read or answer the dialog itself. */
const DIALOG_TOOLS = ['abu-browser__get_dialog', 'abu-browser__handle_dialog'];
/** Tools that replace or close the page without reading it. */
const LEAVING_TOOLS = ['abu-browser__navigate', 'abu-browser__close_tab'];
const KEY_FOCUS_MOVED = 'The keyboard focus is in another frame than the one the key was checked for; the key was not pressed. '
  + 'Take a fresh snapshot before acting.';
const PAYMENT_DIALOG_CLOSED = 'The payment page opened a dialog, which was closed. The person handles the payment themselves.';
const UNOWNED_DIALOG_CLOSED = 'The page opened this dialog while no browser action of the task was running, so it was '
  + 'closed without an answer. If the task needs it, repeat the step that opens it.';
const UNCONFIRMED_DIALOG_CLOSED ='The page opened a dialog whose source could not be confirmed, so it was closed. '
  + 'If this step needs that dialog, ask the person to handle it on their computer.';
const AUTO_DISMISSED_DIALOG = 'The page dialog was dismissed automatically.';
const DIALOG_CHANGED = 'The dialog this answer was meant for is no longer open, so nothing was answered. '
  + 'Read the current dialog with abu-browser__get_dialog before answering.';
const MAX_DIALOG_DISMISS_ROUNDS = 10;
const DIALOG_DISMISS_SETTLE_MS = 50;

/** Dismisses `handle` at most once with the standard CDP timeout; returns undefined if it was already dismissed. */
export function dismissDialogOnce(dismissed: WeakSet<Dialog>, handle: Dialog): Promise<unknown> | undefined {
  if (dismissed.has(handle)) return undefined;
  dismissed.add(handle);
  return within(handle.dismiss(), CDP_COMMAND_TIMEOUT_MS, 'Browser dialog dismiss');
}

/** An action's data for the model; after a navigation it carries where the document went. */
function actionData(outcome: NodeBrowserActionOutcome): unknown {
  if (outcome.navigated === undefined) return outcome.value;
  if (outcome.value === undefined) return { success: true, navigation: outcome.navigated };
  return outcome.value !== null && typeof outcome.value === 'object' && !Array.isArray(outcome.value)
    ? { ...outcome.value, navigation: outcome.navigated } : { value: outcome.value, navigation: outcome.navigated };
}

type NetworkBinding = NonNullable<Awaited<ReturnType<Awaited<ReturnType<typeof createNodeBrowserNetwork>>['bind']>>>;
interface Tab {
  id: number;
  resource: NodeBrowserPage;
  network: NetworkBinding;
  busy: boolean;
  loginHistory: ReturnType<typeof createBrowserLoginHistory>;
  readers?: { invocation: NodeBrowserInvocation; count: number };
  activeOperation?: { action: string; invocation: NodeBrowserInvocation; endActivation(): void; closePrevented?(): void; noteUnconfirmedDialog?(): void };
  nativeOpening?: NodeBrowserDialogOpening;
  answeredOpening?: NodeBrowserDialogOpening;
  dialogHandle?: Dialog;
  pairing?: Promise<void>;
  dialog?: { native: Dialog; opening: NodeBrowserDialogOpening; confirmed: ConfirmedDialogSource; info: { type: string; message: string; defaultPrompt: string; url: string; openedAt: number };
    timer: ReturnType<typeof setTimeout>; receipt?: RuntimeBrowserDialogReceipt; responding: boolean;
    disposition?: string; operation?: NodeBrowserInvocation['operation']; ownerSignal?: AbortSignal };
  dialogWaiters: Set<() => void>;
  lastDialog?: Record<string, unknown>;
}

/** One configured Node host owns its real Chromium tools and all original operations. */
export async function createNodeBrowserHost(options: {
  environmentId: string;
  runId: string;
  conversationId: string;
  env: EnvFiles;
  daemon: Pick<DaemonChannel, 'request'>;
  takeover: BrowserTakeover;
  /** A worker that only signs a site in runs no experts. */
  expertWork?: ExpertWork;
  config(): unknown;
  /** Read for every action, as `config` is. */
  mode(): PermissionMode;
  ceiling: RunPermissionCeiling | null;
  signal: AbortSignal;
  stopped?(): boolean;
  notifyFailure(error: RuntimeCapabilityFailure): void;
}) {
  let failure: RuntimeCapabilityFailure | undefined;
  const failed = (error: RuntimeCapabilityFailure) => { failure ??= error; options.notifyFailure(error); };
  const isStopped = () => options.signal.aborted || options.stopped?.() === true;
  const directory = await createNodeBrowserTemporary(options.env);
  const lifecycle = await createNodeBrowserLifecycle({ ...options, artifactsDir: directory });
  const logins = createBrowserLoginState(lifecycle.context, options.daemon, isStopped);
  const resources = new Set<NodeBrowserPage>();
  async function releaseResources(): Promise<void> {
    const results = await Promise.allSettled([...resources].map(async resource => {
      resource.dispose();
      resources.delete(resource);
    }));
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Browser page resources could not be released');
  }
  try {
  const network = await createNodeBrowserNetwork({ browser: lifecycle.browser, browserContextId: lifecycle.browserContextId, runId: options.runId,
    conversationId: options.conversationId, notifyFailure: failed,
    permitsDocument(url, parent, invocation) {
      const origin = normalizeBrowserOrigin(url);
      const embeddedIn = parent === null ? null : normalizeBrowserOrigin(parent);
      if (!origin || (parent !== null && !embeddedIn)) return false;
      const rule = resolveBrowserPermissionConfig(options.config(), 'browse', [{ origin, embeddedIn }]);
      if (rule.decision !== 'ask') return rule.decision === 'allow';
      const permission = invocation?.authorization;
      return !!permission && (embeddedIn ? embeddedIn === permission.expectedOrigin
        && Object.values(permission.expectedFrameOrigins ?? {}).includes(origin) : origin === permission.expectedOrigin);
    },
    takeoverOpens: openerId => [...tabs.values()].some(tab => tab.network.nativeId === openerId && options.takeover.holds(tab.resource.page)),
  });
  const tabs = new Map<number, Tab>();
  let tabSequence = 0;
  let references = 0;
  let currentTab: number | undefined;
  let closing: Promise<void> | undefined;
  const closingController = new AbortController();
  const activeSends = new Set<Promise<unknown>>();
  const dismissedHandles = new WeakSet<Dialog>();
  const autoDismissedDialogs = new Set<string>();
  const owned = new Set<Promise<unknown>>();
  function own<T>(original: Promise<T>): Promise<T> {
    owned.add(original);
    void original.then(() => { owned.delete(original); }, cause => {
      owned.delete(original);
      failed(cause instanceof RuntimeCapabilityFailure ? cause : new RuntimeCapabilityFailure('Browser operation failed', { cause }));
    });
    return original;
  }
  const downloads = await createNodeBrowserDownloads({ session: network.session, directory,
    browserContextId: lifecycle.browserContextId,
    workspace: ENV_WORKSPACE, maxBytes: 64 * 1024 * 1024, env: options.env,
    async sameDocument(frameId, loaderId) {
      for (const tab of tabs.values()) {
        const record = tab.resource.findNative(frameId);
        if (!record) continue;
        // The frame tree shows the frame's document now, also one no observation recorded yet.
        return frameDocument((await record.session.send('Page.getFrameTree')).frameTree, frameId) === loaderId;
      }
      return false;
    },
    personDownload(frameId) {
      // The top frame of a page carries the page's target id.
      const tab = [...tabs.values()].find(candidate => candidate.network.nativeId === frameId || candidate.resource.findNative(frameId));
      if (!tab || !options.takeover.holds(tab.resource.page)) return undefined;
      return options.takeover.claimDownload(tab.resource.page) ? options.signal : null;
    }, notifyFailure: failed });
  lifecycle.context.once('close', () => { network.beginClosing(); downloads.browserClosed(); });
  options.signal.addEventListener('abort', () => { network.beginClosing(); }, { once: true });

  async function answerDialog(tab: Tab, accept: boolean, promptText?: string, automatic = false, invocation?: NodeBrowserInvocation) {
    const entry = tab.dialog;
    if (!entry || entry.responding) throw new RuntimeCapabilityFailure('The original dialog is unavailable or already answered');
    if (!automatic) {
      const reply = invocation?.operation.identity.replyTo;
      if (!invocation || !entry.receipt || !entry.operation || entry.operation.terminal || !entry.ownerSignal || entry.ownerSignal.aborted
        || !reply || reply.actionId !== entry.receipt.actionId || reply.dialogId !== entry.receipt.dialogId
        || invocation?.operation.identity.environmentId !== entry.receipt.environmentId) {
        throw new RuntimeCapabilityFailure('The reply does not identify the current original dialog');
      }
      invocation.operation.setTarget(entry.receipt.target);
    }
    const source = tab.resource.dialogSource(entry.confirmed);
    if (tab.nativeOpening !== entry.opening || tab.dialogHandle !== entry.native || entry.native.page() !== tab.resource.page) {
      throw new RuntimeCapabilityFailure('The original dialog handle changed');
    }
    if (entry.receipt) {
      if (source.loaderId !== entry.receipt.target.loaderId || source.frameId !== entry.receipt.target.frameId
        || source.nativeId !== entry.receipt.target.nativeFrameId || source.origin !== entry.receipt.sourceOrigin) {
        throw new RuntimeCapabilityFailure('The original dialog observation changed');
      }
    }
    if (!automatic) {
      const expected = source.frameId === 'f0' ? invocation?.authorization.expectedOrigin
        : invocation?.authorization.expectedFrameOrigins?.[source.frameId];
      invocation?.signal.throwIfAborted();
      entry.ownerSignal?.throwIfAborted();
      if (!expected || source.origin !== expected || tab.dialog !== entry) {
        throw new RuntimeCapabilityFailure('Dialog source changed after its reply was authorized');
      }
    }
    // Dismissal belongs to the dialog and can outlive the action that opened it.
    entry.responding = true;
    tab.answeredOpening = entry.opening;
    clearTimeout(entry.timer);
    entry.disposition = automatic ? 'auto-dismissed' : accept ? 'accepted' : 'dismissed';
    if (automatic && entry.receipt) autoDismissedDialogs.add(entry.receipt.dialogId);
    if (automatic && entry.operation && !entry.operation.terminal) entry.operation.markUnknown('dialog_expired');
    if (automatic) await dismissDialogOnce(dismissedHandles, entry.native);
    else {
      dismissedHandles.add(entry.native);
      await withBrowserWrites(() => accept ? entry.native.accept(promptText) : entry.native.dismiss(), invocation?.signal);
    }
    if (tab.dialog === entry) tab.dialog = undefined;
    tab.lastDialog = { ...entry.info, disposition: entry.disposition };
    return { tabId: tab.id, handled: true, action: accept ? 'accept' : 'dismiss', dialog: entry.info,
      untrustedContentNotice: JS_DIALOG_UNTRUSTED_NOTICE, message: 'The original dialog was answered.' };
  }
  function hasUnpairedDialogEvent(tab: Tab): boolean {
    if (tab.dialog) return false;
    if (tab.answeredOpening && tab.nativeOpening === tab.answeredOpening) return false;
    return Boolean(tab.nativeOpening || tab.dialogHandle);
  }
  function dialogAutoDismissed(tab: Tab, dialogId?: string): boolean {
    if (dialogId !== undefined && autoDismissedDialogs.has(dialogId)) return true;
    if (tab.dialog) return tab.dialog.responding && tab.dialog.disposition === 'auto-dismissed';
    return tab.lastDialog?.disposition === 'auto-dismissed';
  }
  function pairDialog(tab: Tab): Promise<void> {
    if (tab.pairing) return tab.pairing;
    if (!tab.nativeOpening || !tab.dialogHandle || tab.nativeOpening === tab.answeredOpening) return Promise.resolve();
    const original = (async () => {
      const opening = tab.nativeOpening;
      const native = tab.dialogHandle;
      if (!opening || !native || typeof opening.frameId !== 'string' || native.page() !== tab.resource.page
        || native.type() !== opening.type || native.message() !== opening.message
        || native.defaultValue() !== (opening.defaultPrompt ?? '')) {
        throw new RuntimeCapabilityFailure('The native dialog source could not be paired with its original handle');
      }
      const found = await confirmDialogSource(() => tab.resource.lookupDialogSource(opening), () => refreshFrames(tab));
      if (closing || (!tab.nativeOpening && !tab.dialogHandle && !tab.dialog)) {
        return;
      }
      if (tab.nativeOpening !== opening || tab.dialogHandle !== native || tab.dialog) {
        throw new RuntimeCapabilityFailure('The native dialog changed while its source was being verified');
      }
      if (!found) {
        console.info('[browser] Dismissed a dialog whose source frame could not be confirmed',
          normalizeBrowserOrigin(tab.resource.page.url()) ?? 'without a website');
        tab.answeredOpening = opening;
        tab.lastDialog = { type: opening.type, openedAt: Date.now(), disposition: 'unconfirmed-dismissed' };
        tab.activeOperation?.noteUnconfirmedDialog?.();
        await dismissDialogOnce(dismissedHandles, native);
        for (const wake of tab.dialogWaiters) wake();
        tab.dialogWaiters.clear();
        return;
      }
      const { record: source, confirmed } = found;
      const active = tab.activeOperation;
      const target = Object.freeze({ tabId: tab.id, frameId: source.frameId, nativeFrameId: source.nativeId, loaderId: source.loaderId });
      const receipt: RuntimeBrowserDialogReceipt | undefined = active ? Object.freeze({ actionId: active.invocation.operation.identity.actionId,
        environmentId: options.environmentId, dialogId: randomUUID(), target, sourceOrigin: source.origin! }) : undefined;
      const info = { type: opening.type, message: opening.message.slice(0, 8000), defaultPrompt: (opening.defaultPrompt ?? '').slice(0, 8000),
        url: source.url, openedAt: Date.now() };
      const timer = setTimeout(() => { own(answerDialog(tab, false, undefined, true)); }, JS_DIALOG_AUTO_DISMISS_MS);
      tab.dialog = { native, opening, confirmed, info, timer, receipt, responding: false, operation: active?.invocation.operation, ownerSignal: active?.invocation.signal };
      if (active && receipt) {
        active.endActivation();
        active.invocation.signal.throwIfAborted();
        await active.invocation.operation.waitForDialog(receipt, info);
      }
      for (const wake of tab.dialogWaiters) wake();
      tab.dialogWaiters.clear();
    })();
    tab.pairing = original;
    void original.then(() => {
      if (tab.pairing === original) tab.pairing = undefined;
      if (!closing && !options.signal.aborted && hasUnpairedDialogEvent(tab) && tab.nativeOpening && tab.dialogHandle) own(pairDialog(tab));
    },
      () => {
        if (tab.pairing === original) tab.pairing = undefined;
        for (const wake of tab.dialogWaiters) wake();
        tab.dialogWaiters.clear();
      });
    return original;
  }
  /** Waits for an opening dialog on `tab` to finish pairing when either half of its browser events has arrived. */
  async function waitForDialogReady(tab: Tab, signal?: AbortSignal, untilAnsweredClosed = false): Promise<void> {
    if (tab.pairing) await tab.pairing;
    // An answered dialog still covers the page until Chromium reports it closed; page tools wait for that.
    const answeredOpen = () => untilAnsweredClosed && !tab.dialog && !!tab.answeredOpening
      && tab.nativeOpening === tab.answeredOpening;
    while (!closing && !failure && (hasUnpairedDialogEvent(tab) || answeredOpen())) {
      if (tab.pairing) {
        await tab.pairing;
        continue;
      }
      let wake!: () => void;
      const ready = new Promise<void>(resolve => {
        wake = () => resolve();
        tab.dialogWaiters.add(wake);
        closingController.signal.addEventListener('abort', wake, { once: true });
        signal?.addEventListener('abort', wake, { once: true });
      });
      try {
        await within(ready, CDP_COMMAND_TIMEOUT_MS, 'Browser dialog pairing');
      } finally {
        tab.dialogWaiters.delete(wake);
        closingController.signal.removeEventListener('abort', wake);
        signal?.removeEventListener('abort', wake);
      }
      signal?.throwIfAborted();
      if (tab.pairing) await tab.pairing;
    }
  }
  const earlyDialogHandles = new Map<Parameters<typeof createNodeBrowserPage>[0]['page'], Dialog>();
  lifecycle.context.on('dialog', native => {
    const page = native.page();
    const tab = page && [...tabs.values()].find(candidate => candidate.resource.page === page);
    if (!page) { failed(new RuntimeCapabilityFailure('Native dialog has no owned Page')); return; }
    if (!tab) { earlyDialogHandles.set(page, native); return; }
    if (tab.dialogHandle) {
      if (closing) { tab.dialogHandle = native; return; }
      failed(new RuntimeCapabilityFailure('A second native dialog handle arrived before the original closed')); return;
    }
    tab.dialogHandle = native;
    if (!closing) own(pairDialog(tab));
  });
  /** The tab of a page; undefined when the page was a window the task keeps none for, which is closed. */
  async function register(resource: NodeBrowserPage, created: boolean): Promise<Tab | undefined> {
    lifecycle.assertActive();
    if (tabs.size >= 16) throw new RuntimeCapabilityFailure('This browser has reached its tab limit');
    const bound = await network.bind(resource, created);
    if (!bound) {
      resource.dispose();
      resources.delete(resource);
      return undefined;
    }
    const tab: Tab = { id: ++tabSequence, resource, network: bound, busy: false, dialogWaiters: new Set(),
      loginHistory: createBrowserLoginHistory(() => resource.session.send('Page.getNavigationHistory')) };
    tabs.set(tab.id, tab);
    currentTab ??= tab.id;
    resource.observeDialogs(opening => {
      if (tab.nativeOpening) {
        if (closing) { tab.nativeOpening = opening; return; }
        failed(new RuntimeCapabilityFailure('Native dialog opening identity is ambiguous')); return;
      }
      tab.nativeOpening = opening;
      if (!closing) own(pairDialog(tab));
    }, closed => {
      const opening = tab.nativeOpening;
      if (!opening || opening.frameId !== closed.frameId || opening.session !== closed.session
        || opening.dialogSequence !== closed.dialogSequence) {
        if (closing) {
          tab.dialog = undefined; tab.dialogHandle = undefined; tab.nativeOpening = undefined; tab.answeredOpening = undefined;
          return;
        }
        failed(new RuntimeCapabilityFailure('Native dialog close has another source')); return;
      }
      const entry = tab.dialog;
      if (entry) {
        clearTimeout(entry.timer);
        tab.lastDialog = { ...entry.info, disposition: entry.disposition ?? 'closed' };
        if (entry.info.type === 'beforeunload' && !closed.result) tab.activeOperation?.closePrevented?.();
      }
      tab.dialog = undefined; tab.dialogHandle = undefined; tab.nativeOpening = undefined; tab.answeredOpening = undefined;
      for (const wake of tab.dialogWaiters) wake();
      tab.dialogWaiters.clear();
    });
    const early = earlyDialogHandles.get(resource.page);
    if (early) { earlyDialogHandles.delete(resource.page); tab.dialogHandle = early; own(pairDialog(tab)); }
    resource.page.once('close', () => {
      if (tab.dialog) clearTimeout(tab.dialog.timer);
      for (const wake of tab.dialogWaiters) wake();
      tab.dialogWaiters.clear();
      if (tab.activeOperation?.action !== 'close_tab') tab.activeOperation?.invocation.operation.markUnknown('page_closed');
      tabs.delete(tab.id);
      if (currentTab === tab.id) currentTab = undefined;
    });
    return tab;
  }
  const makeResource = async (page: Parameters<typeof createNodeBrowserPage>[0]['page']) => {
    const resource = await createNodeBrowserPage({ page,
    attached: page === lifecycle.initial.page ? lifecycle.initial : undefined,
    context: lifecycle.context, source: __NODE_BROWSER_CONTENT_SOURCE__, assertActive: lifecycle.assertActive,
    notifyFailure: failed,
    reserveReferences() {
      const base = references;
      references += 1_000_000;
      if (!Number.isSafeInteger(references)) throw new RuntimeCapabilityFailure('Browser document identities exhausted');
      return base;
    } });
    resources.add(resource);
    return resource;
  };
  const explicitPages = new WeakSet<Parameters<typeof makeResource>[0]>();
  const creating = new Set<Promise<Parameters<typeof makeResource>[0]>>();
  /** The tab of a page the task created; such a page is never closed by its binding. */
  async function registerCreated(page: Parameters<typeof makeResource>[0]): Promise<Tab> {
    const tab = await register(await makeResource(page), true);
    if (!tab) throw new RuntimeCapabilityFailure('The network closed a page the task created');
    return tab;
  }
  // The page created to identify the private context can serve the first create_tab until another call uses it.
  let initialBlank: Tab | undefined;
  for (const page of lifecycle.context.pages()) {
    explicitPages.add(page);
    const tab = await registerCreated(page);
    if (page === lifecycle.initial.page && page.url() === 'about:blank') initialBlank = tab;
  }
  lifecycle.context.on('page', page => {
    const original = (async () => {
      await Promise.allSettled([...creating]);
      if (explicitPages.has(page)) return;
      const [made] = await Promise.allSettled([(async () => {
        const resource = await makeResource(page);
        return { resource, tab: await register(resource, false) };
      })()]);
      // A window that closed before it was followed, as one closed at the end of a takeover, leaves nothing to follow.
      if (made.status === 'rejected') {
        if (page.isClosed()) return;
        throw made.reason;
      }
      const { resource, tab } = made.value;
      if (!tab) return;
      // A window the person opened during a takeover becomes what the screen shows.
      const opener = [...tabs.values()].find(candidate => candidate.network.nativeId === tab.network.openerId);
      if (opener && options.takeover.holds(opener.resource.page)) {
        await options.takeover.opened(page, opener.resource.page, { read: () => screenContext(resource), navigating: () => resource.navigating() });
      } else if (tab.network.takeover) {
        // The takeover that opened the window ended while the window was followed.
        await page.close();
        console.info('[browser] Closed a window that no action of the task opened', normalizeBrowserOrigin(page.url()) ?? 'without a website');
      }
    })();
    own(original);
  });
  async function createTab() {
    const blank = initialBlank;
    initialBlank = undefined;
    if (blank && tabs.size === 1 && tabs.get(blank.id) === blank && !blank.resource.page.isClosed()
      && blank.resource.page.url() === 'about:blank' && !unanswering(blank)) return blank;
    const original = lifecycle.context.newPage();
    creating.add(original);
    try {
      const page = await original;
      explicitPages.add(page);
      const existing = [...tabs.values()].find(tab => tab.resource.page === page);
      return existing ?? await registerCreated(page);
    } finally { creating.delete(original); }
  }
  function tabFor(payload: Record<string, unknown>): Tab {
    initialBlank = undefined;
    const id = payload.tabId === undefined ? currentTab : payload.tabId;
    const tab = typeof id === 'number' ? tabs.get(id) : undefined;
    if (!tab || tab.resource.page.isClosed()) throw new RuntimeCapabilityFailure('This tab is unavailable to the execution');
    return tab;
  }
  function visible(url: string, parent?: string) {
    return url === 'about:blank' || resolveBrowserPermissionConfig(options.config(), 'browse',
      [{ origin: normalizeBrowserOrigin(url), embeddedIn: parent ? normalizeBrowserOrigin(parent) : null }]).decision === 'allow';
  }
  /** The download `armed` claims within `DOWNLOAD_CLAIM_MS`, or none. */
  async function claimWithin(armed: ReturnType<typeof downloads.arm>, invocation: NodeBrowserInvocation) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop!: () => void;
    const ended = new Promise<undefined>(resolve => {
      stop = () => resolve(undefined);
      timer = setTimeout(stop, DOWNLOAD_CLAIM_MS);
      invocation.signal.addEventListener('abort', stop, { once: true });
      if (invocation.signal.aborted) stop();
    });
    try {
      const claimed = await Promise.race([armed.arrived, ended]);
      invocation.signal.throwIfAborted();
      return claimed;
    } finally {
      clearTimeout(timer);
      invocation.signal.removeEventListener('abort', stop);
    }
  }
  /** A dialog of the tab is open, as its events reported it. */
  function dialogOpen(tab: Tab): boolean {
    return !!(tab.dialog || tab.nativeOpening || tab.dialogHandle) || tab.resource.dialogOpen();
  }
  /** The page answers no command now: a dialog is open or its top document is still opening another. */
  function unanswering(tab: Tab): boolean {
    return dialogOpen(tab) || tab.resource.opening() !== undefined;
  }
  /**
   * The frames whose payment website pauses an action on `frameId`: that frame with each frame above it,
   * all high-risk frames of the same origin when `includeSameOriginHidden` is set, and when the page can be
   * read, each payment frame the page shows.
   */
  async function paymentFramesOf(tab: Tab, frames: readonly FrameRow[], frameId: string, readPage: boolean,
    includeSameOriginHidden = false): Promise<FrameRow[]> {
    const chain = frameAncestry(frames, frameId);
    const targetOrigin = chain[0].origin;
    const extra: FrameRow[] = [];
    for (const frame of frames) {
      if (frame.parentFrameId === undefined || chain.includes(frame) || !isHighRiskUrl(frame.url)) continue;
      const sameOrigin = includeSameOriginHidden && targetOrigin !== null && frame.origin === targetOrigin;
      if (sameOrigin || (readPage && await tab.resource.shown(frame.frameId))) {
        extra.push(frame);
      }
    }
    return [...chain, ...extra];
  }
  /** Where the person pays: the first payment frame among `frames`, else the top document. */
  function paymentTarget(tab: Tab, frames: readonly FrameRow[]) {
    const payment = frames.find(frame => isHighRiskUrl(frame.url));
    return tab.resource.resolve(payment?.frameId ?? 'f0');
  }
  async function handoff(tab: Tab, kind: BrowserHandoffKind, toolUseId: string, target: ReturnType<NodeBrowserPage['resolve']>,
    name: string, input: Record<string, unknown>) {
    const topUrl = tab.resource.page.url();
    const url = target.url;
    const origin = target.origin!;
    // A top document keeps the login it was opened with; an embedded document names its own website.
    const site = (target.frameId === 'f0' ? await tab.loginHistory.site(topUrl) : undefined)
      ?? (await options.daemon.request('browser.login.load', { url: origin })).site;
    const gate = (top: string, frames: { url: string; origin?: string | null }[]) => evaluateCloudBrowserAction({ config: options.config(),
      mode: options.mode(), ceiling: options.ceiling, name, input, topUrl: top, frames, paymentFrames: [] });
    const original = [{ url, origin }];
    const initial = gate(topUrl, original);
    if (initial.outcome === 'deny') return { success: false, message: 'Error: ' + initial.denialReason };
    if (kind === 'login') await logins.invalidate(site);
    if ((await target.world.currentFrame()).url !== url || tab.resource.page.url() !== topUrl) {
      throw new RuntimeCapabilityFailure('The browser navigation changed');
    }
    const wait = () => options.takeover.wait(tab.resource.page, kind, toolUseId,
      { site, origin, targetId: target.nativeId }, { read: () => screenContext(tab.resource), navigating: () => tab.resource.navigating() });
    // Windows the takeover opened that have no tab yet close with it, as the ones it shows do.
    const allowed = await closingTakeoverWindows(options.expertWork ? options.expertWork.withPerson(wait) : wait(), async () => {
      if (!options.signal.aborted && !tab.resource.page.isClosed()) await network.closeTakeoverWindows(tab.network.nativeId);
    }, tab.network.nativeId);
    if (!allowed) return { success: false, message: 'The person declined the browser step.' };
    logins.completed(site);
    const frames = await tab.resource.frames();
    for (const decision of [gate(topUrl, original), gate(tab.resource.page.url(), frames)]) {
      if (decision.outcome === 'deny') return { success: false, message: 'Error: ' + decision.denialReason };
      if (decision.ask && !initial.ask) return { success: false, message: 'Error: The website now requires approval for this action.' };
    }
    return { success: true, message: 'The person completed the browser step.' };
  }
  /**
   * The text of a call answered without the page, with its status stated to the run: a refusal (a string) is a failure,
   * and a step handed to the person is a success once the person completed it.
   */
  function answered(answer: string | BrowserStepAnswer, context: ToolExecutionContext | undefined): string {
    const failed = typeof answer === 'string' || !answer.success;
    context?.reportMetadata?.({ resultIsError: failed });
    return typeof answer === 'string' ? answer : answer.message;
  }
  /**
   * `authorizeCall`; a command the browser leaves unanswered refuses the call, which has sent nothing to the page. A batch
   * whose page was handed to the person before its first step ran none of its steps, however the person answered.
   */
  async function authorize(name: string, input: Record<string, unknown>, context: ToolExecutionContext,
    given: Readonly<Record<string, unknown>>): Promise<AuthorizedBrowserCall | string> {
    const call = await authorizeCall(name, input, context, given).then(undefined, (error: unknown) => {
      if (error instanceof BrowserCommandTimeout) return 'Error: ' + NOT_SENT_UNANSWERED;
      throw error;
    });
    if (typeof call === 'string') return answered(call, context);
    if (!('message' in call)) return call;
    return answered(name === 'abu-browser__batch' ? { success: false, message: JSON.stringify({ tabId: input.tabId,
      stopped: 'handoff', message: call.message, completedSteps: [], remainingSteps: parseBatchSteps(input.steps).length }) } : call, context);
  }
  /** `given` is the call as the model wrote it: an approval is asked and found under its digest. */
  async function authorizeCall(name: string, input: Record<string, unknown>, context: ToolExecutionContext,
    given: Readonly<Record<string, unknown>>): Promise<AuthorizedBrowserCall | BrowserStepAnswer | string> {
    if (options.takeover.waiting) return 'The browser is with the person.';
    const toolUseId = context.toolCallId!;
    const navigation = name === 'abu-browser__create_tab' || (name === 'abu-browser__navigate' && (input.action ?? 'goto') === 'goto');
    const history = name === 'abu-browser__navigate' && !navigation;
    const listing = ['abu-browser__get_tabs', 'abu-browser__list_tabs', 'abu-browser__get_downloads', 'abu-browser__connection_status'].includes(name);
    const tab = listing || name === 'abu-browser__create_tab' ? undefined : tabFor(input);
    if (tab) await waitForDialogReady(tab, context.abortSignal, !DIALOG_TOOLS.includes(name));
    // While a dialog is open only the dialog tools run, and while the top document is still opening only the tools that
    // replace or close the page; they judge the frames the last scan observed.
    if (tab && dialogOpen(tab) && !DIALOG_TOOLS.includes(name)) return 'Error: ' + DIALOG_OPEN;
    const opening = tab?.resource.opening();
    if (opening !== undefined && !LEAVING_TOOLS.includes(name)) return stillOpening(opening);
    const readPage = !!tab && !unanswering(tab);
    const guardTopDocument = !!tab && readPage && !navigation && !DIALOG_TOOLS.includes(name);
    const initialTopLoaderId = guardTopDocument ? tab.resource.currentTopLoaderId() : undefined;
    const frames = navigation || !tab ? [] : readPage ? await tab.resource.frames() : tab.resource.observed();
    // History commands can leave a loading page. Its last scanned frame still identifies the committed document.
    const loadingHistory = tab && !readPage && history;
    if (loadingHistory && !frames.length) return 'Error: ' + NOT_SENT;
    const topRecord = guardTopDocument ? tab.resource.resolve('f0', false) : undefined;
    const topLoaderId = topRecord?.loaderId;
    const topUrl = navigation ? String(input.url) : (topRecord?.url ?? tab?.resource.page.url() ?? '');
    const explicit = typeof input.frameId === 'string' ? input.frameId : undefined;
    if (explicit && !frames.some(frame => frame.frameId === explicit)) return 'Error: Unknown browser frame';
    const explicitRecord = guardTopDocument && explicit && explicit !== 'f0' ? tab.resource.resolve(explicit, false) : undefined;
    if (name === 'abu-browser__handle_dialog' && tab) {
      if (dialogAutoDismissed(tab)) return 'Error: ' + AUTO_DISMISSED_DIALOG;
      if (!tab.dialog && tab.lastDialog?.disposition === 'unconfirmed-dismissed') {
        return 'Error: ' + UNCONFIRMED_DIALOG_CLOSED;
      }
    }
    // A dialog tool acts on the document that opened the dialog (or the top document when none is open),
    // and a key sent to no frame on the focused document, which is the only document the key reaches.
    const source = DIALOG_TOOLS.includes(name) && tab?.dialog && !tab.dialog.responding
      ? tab.resource.dialogSource(tab.dialog.confirmed) : undefined;
    // An answer is approved for the dialog open now; the reply names it, and no later dialog takes its place.
    const answered = name === 'abu-browser__handle_dialog' ? tab?.dialog : undefined;
    const focused = !explicit && name === 'abu-browser__keyboard' && tab && readPage ? await focusedRecord(tab) : undefined;
    if (focused && 'refused' in focused) return 'Error: ' + focused.refused;
    if (focused && !frames.some(frame => frame.frameId === focused.frameId)) return 'Error: ' + KEY_FOCUS_UNKNOWN;
    const targetRecord = loadingHistory ? tab.resource.resolve('f0', false)
      : explicitRecord ?? (guardTopDocument && focused && focused.frameId !== 'f0' ? focused : undefined);
    const reached = explicit ?? source?.frameId ?? (name === 'abu-browser__get_dialog' && frames.length ? 'f0' : undefined) ?? focused?.frameId;
    const relevant = reached ? frameAncestry(frames, reached) : frames;
    const origins = Object.fromEntries(relevant.flatMap(frame => frame.origin ? [[frame.frameId, frame.origin]] : []));
    const acted = explicit ?? source?.frameId ?? focused?.frameId ?? 'f0';
    const paymentFrames = tab && !navigation && actsOnPage(name, input)
      ? await paymentFramesOf(tab, frames, acted, readPage, name === 'abu-browser__execute_js') : [];
    const approvedConfig = options.config();
    const gate = listing ? undefined : evaluateCloudBrowserAction({ config: approvedConfig, mode: options.mode(),
      ceiling: options.ceiling, name, input, topUrl, frames: relevant, paymentFrames });
    if (gate?.outcome === 'deny') return 'Error: ' + gate.denialReason;
    const handled = await options.daemon.request('approvals.lookup', { toolUseId });
    if (handled?.decision === 'confirm') return enterWait(options.daemon, 'approval', toolUseId, {
      toolName: name, inputDigest: externalInputDigest(given), site: normalizeBrowserOrigin(topUrl),
    });
    if (handled) {
      return handled.decision === 'allow' ? { success: true, message: 'The person completed the browser step.' }
        : { success: false, message: 'The person declined the browser step.' };
    }
    if (tab && gate?.outcome === 'pauseForPayment') {
      if (!readPage) {
        // A dialog of a payment website, on the page or in the ancestor chain of the frame that opened it, keeps the
        // page from answering until it closes; the person pays there.
        if (source && tab.dialog && !tab.dialog.responding
          && (isHighRiskUrl(tab.resource.page.url()) || paymentFrames.some(frame => isHighRiskUrl(frame.url)))) {
          await answerDialog(tab, false, undefined, true);
          return 'Error: ' + PAYMENT_DIALOG_CLOSED;
        }
        return 'Error: The dialog belongs to a payment page; the task does not answer it.';
      }
      return handoff(tab, 'payment', toolUseId, paymentTarget(tab, paymentFrames), name, input);
    }
    if (tab && !navigation && readPage) {
      // A sign-in anywhere on the page is the person's, whichever frame the action names.
      const wait = await inspectBrowserWait(tab.resource, frames);
      if (wait) return handoff(tab, wait.kind, toolUseId, wait.target, name, input);
    }
    const scannedTopLoaderId = initialTopLoaderId ?? topLoaderId;
    const tracksDocument = Boolean(gate?.ask || history || name === 'abu-browser__execute_js');
    const expectedTopLoaderId = tracksDocument ? scannedTopLoaderId : undefined;
    const expectedTargetFrame = tracksDocument && targetRecord
      ? { nativeId: targetRecord.nativeId, loaderId: targetRecord.loaderId } : undefined;
    const files = name === 'abu-browser__upload_file' ? await prepareBrowserUpload(options.env, input.files, toolUseId) : [];
    if (tab && (
      (scannedTopLoaderId !== undefined && (topLoaderId !== scannedTopLoaderId || !tab.resource.hasTopDocument(scannedTopLoaderId)))
      || (targetRecord !== undefined && !tab.resource.hasFrameDocument(targetRecord.nativeId, targetRecord.loaderId))
    )) {
      return 'Error: ' + NOT_SENT;
    }
    const origin = normalizeBrowserOrigin(topUrl);
    const targetOrigin = name === 'abu-browser__execute_js' && explicit
      ? frames.find(frame => frame.frameId === explicit)?.origin ?? null
      : origin;
    let approved = false;
    if (gate?.ask) {
      const digest = externalInputDigest({ name, input: given, origin, targetOrigin, origins, files: files.map(file => file.digest) });
      const approval = await decideApproval(options.daemon, toolUseId + ':' + digest, {
        toolName: name, inputDigest: digest,
        site: targetOrigin,
        ...(name === 'abu-browser__execute_js' && explicit ? { frameId: explicit } : {}),
        ...(targetOrigin && origin && targetOrigin !== origin ? { topSite: origin } : {}),
        files: files.map(file => file.approved.path),
      });
      if (approval.decision !== 'allow') return 'The person declined the browser action.';
      approved = true;
    }
    if (name === 'abu-browser__handle_dialog' && tab && tab.dialog !== answered) {
      return 'Error: ' + (answered && dialogAutoDismissed(tab, answered.receipt?.dialogId) ? AUTO_DISMISSED_DIALOG : DIALOG_CHANGED);
    }
    const reply = answered?.receipt;
    return {
      approvedConfig,
      approved,
      ...(expectedTopLoaderId ? { expectedTopLoaderId } : {}),
      ...(expectedTargetFrame ? { expectedTargetFrame } : {}),
      browserAuthorization: { unattended: true, expectedOrigin: origin ?? undefined, popupOrigin: origin ?? undefined,
        expectedFrameOrigins: origins, ...(files.length ? { approvedUploadFiles: files.map(file => file.approved) } : {}) },
      browserOperation: { actionId: randomUUID(), environmentId: options.environmentId,
        ...(reply ? { replyTo: { actionId: reply.actionId, dialogId: reply.dialogId } } : {}) },
      uploadBytes: new Map(files.map(file => [file.approved.path, file.bytes])),
      report(metadata) { if (metadata.browserOutcome?.success) context.reportBrowserAllow?.(); },
    };
  }
  async function requestVerification(input: Record<string, unknown>, context?: ToolExecutionContext): Promise<string> {
    return answered(await verification(input, context), context);
  }
  async function verification(input: Record<string, unknown>, context?: ToolExecutionContext): Promise<BrowserStepAnswer | string> {
    if (options.takeover.waiting) return 'The browser is with the person.';
    if (!context?.toolCallId || (input.reason !== 'login' && input.reason !== 'verification')) throw new Error('Invalid browser verification request');
    const tab = tabFor(input);
    await waitForDialogReady(tab, context.abortSignal, true);
    if (dialogOpen(tab)) return 'Error: ' + DIALOG_OPEN;
    const opening = tab.resource.opening();
    if (opening !== undefined) return stillOpening(opening);
    const url = new URL(tab.resource.page.url());
    if (input.site !== url.hostname && input.site !== url.origin) return 'Error: The requested site differs from the current page';
    const name = 'abu-browser__request_user_verification';
    const gate = evaluateCloudBrowserAction({ config: options.config(), mode: options.mode(), ceiling: options.ceiling,
      name, input, topUrl: url.href, frames: [], paymentFrames: [] });
    if (gate.outcome === 'deny') return 'Error: ' + gate.denialReason;
    if (gate.ask) {
      const digest = externalInputDigest({ name, input, origin: url.origin });
      const approval = await decideApproval(options.daemon, context.toolCallId + ':' + digest, { toolName: name, inputDigest: digest, site: url.origin });
      if (approval.decision === 'deny') return 'The person declined the browser step.';
    }
    if (tab.resource.page.url() !== url.href) return 'Error: The displayed page changed';
    await tab.resource.frames();
    return handoff(tab, gate.outcome === 'pauseForPayment' ? 'payment' : input.reason, context.toolCallId, tab.resource.resolve(), name, input);
  }
  async function dom(tab: Tab, action: string, payload: Record<string, unknown>, invocation: NodeBrowserInvocation,
    limitMs: number, markSent: () => void, limit?: { afterMs: number; reason: NodeBrowserActionError }): Promise<NodeBrowserActionOutcome> {
    const record = tab.resource.resolve(typeof payload.frameId === 'string' ? payload.frameId : 'f0');
    if (typeof payload.expectedOrigin !== 'string' || payload.expectedOrigin !== record.origin) {
      throw new RuntimeCapabilityFailure('The document differs from this invocation\'s approved origin');
    }
    invocation.signal.throwIfAborted();
    const operation = record.world.start(action, payload, limitMs, () => tab.network.canActivate(), markSent);
    const acknowledgements: Promise<PromiseSettledResult<void>>[] = [];
    const end = (cause: unknown) => {
      const original = operation.cancel(cause);
      acknowledgements.push(original.then(value => ({ status: 'fulfilled' as const, value }),
        reason => ({ status: 'rejected' as const, reason })));
    };
    const abort = () => end(invocation.signal.reason);
    invocation.signal.addEventListener('abort', abort, { once: true });
    if (invocation.signal.aborted) abort();
    // The caller's own time limit ends the action as a stop does: an action the page has answered stops waiting
    // for the navigation it started, and one it has not answered fails with the limit's reason at the limit, while
    // page code that still runs keeps the browser's answers to the action and to its cancellation waiting.
    const expired = Promise.withResolvers<{ state: 'expired' }>();
    const expiry = limit && setTimeout(() => {
      end(limit.reason);
      if (!operation.answered()) expired.resolve({ state: 'expired' });
    }, limit.afterMs);
    const settled = operation.result.then(value => ({ state: 'done' as const, value }),
      error => ({ state: 'failed' as const, error }));
    const outcome = await Promise.race([settled, expired.promise]);
    clearTimeout(expiry);
    invocation.signal.removeEventListener('abort', abort);
    if (outcome.state === 'expired') {
      // The host owns what is left: a browser that answers the action, or its cancellation, with anything but an
      // action's own failure fails the browser, as it would have failed the call.
      own(Promise.all([settled, ...acknowledgements]).then(([late, ...acknowledged]) => {
        if (closingController.signal.aborted) return;
        const errors = acknowledged.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
        if (late.state === 'failed' && !(late.error instanceof NodeBrowserActionError || late.error instanceof BrowserCommandTimeout)) {
          errors.unshift(late.error);
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, 'Browser action ended after its time limit failed');
      }));
      throw limit!.reason;
    }
    const errors = (await Promise.all(acknowledgements)).flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (outcome.state === 'failed') {
      if (errors.length) throw new AggregateError([outcome.error, ...errors], 'Original browser action and cancellation failed', { cause: outcome.error });
      throw outcome.error;
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Browser cancellation acknowledgements failed');
    return outcome.value;
  }
  /** The outcome of `operation`; a stop ends its wait for the navigation it started. */
  async function untilStopped(operation: { result: Promise<NodeBrowserActionOutcome>; cancel(): void | Promise<void> }, invocation: NodeBrowserInvocation) {
    const stop = () => {
      const cancelled = operation.cancel();
      if (cancelled) own(cancelled);
    };
    invocation.signal.addEventListener('abort', stop, { once: true });
    if (invocation.signal.aborted) stop();
    try { return await operation.result; } finally { invocation.signal.removeEventListener('abort', stop); }
  }
  /** Refreshes the observed frame list of `tab`; shared by keyboard focus and dialog source checks. */
  async function refreshFrames(tab: Tab): Promise<void> {
    await tab.resource.frames();
  }
  /** The document that receives a key pressed on the page (`keyTarget`), or why no key may be pressed. */
  async function focusedRecord(tab: Tab) {
    await tab.resource.page.bringToFront();
    return keyTarget(() => tab.resource.resolve(), record => record.world.focusTarget(), nativeId => tab.resource.findNative(nativeId),
      () => refreshFrames(tab));
  }
  /**
   * Whether the document of `record` still receives the keys of the page: it has the focus, on an element. The check
   * and the key are two browser commands, so a page that moves its focus in between receives that key elsewhere.
   */
  async function keepsFocus(record: ReturnType<NodeBrowserPage['resolve']>): Promise<boolean> {
    const [target] = await Promise.allSettled([record.world.focusTarget()]);
    if (target.status === 'rejected') {
      if (target.reason instanceof PageChangedDuringObservation) return false;
      throw target.reason;
    }
    return !!target.value && 'node' in target.value;
  }
  /** Presses a key in the focused document, which has to be the frame `judged` the payment check judged. */
  async function keyboard(tab: Tab, payload: Record<string, unknown>, invocation: NodeBrowserInvocation, judged: string,
    markSent: () => void): Promise<NodeBrowserActionOutcome> {
    const topLoaderId = tab.resource.resolve('f0', false).loaderId;
    const laterStep = invocation.toolName === 'abu-browser__batch' && invocation.operation.hasTarget;
    const { expectedTopLoaderId, expectedTargetFrame } = invocation;
    const approvedDocumentUnchanged = () => laterStep || (
      (expectedTopLoaderId === undefined || tab.resource.hasTopDocument(expectedTopLoaderId))
      && (expectedTargetFrame === undefined || tab.resource.hasFrameDocument(expectedTargetFrame.nativeId, expectedTargetFrame.loaderId))
    );
    const sameTargetDocument = (current: ReturnType<NodeBrowserPage['resolve']>) =>
      approvedDocumentUnchanged()
      && tab.resource.hasTopDocument(topLoaderId)
      && tab.resource.hasFrameDocument(current.nativeId, current.loaderId);
    const record = await focusedRecord(tab);
    if (!approvedDocumentUnchanged() || !tab.resource.hasTopDocument(topLoaderId)) throw new NodeBrowserActionError(NOT_SENT);
    if ('refused' in record) throw new NodeBrowserActionError(record.refused);
    if (record.frameId !== judged) throw new NodeBrowserActionError(KEY_FOCUS_MOVED);
    const expected = record.frameId === 'f0' ? invocation.authorization.expectedOrigin
      : invocation.authorization.expectedFrameOrigins?.[record.frameId];
    if (!expected || record.origin !== expected) throw new RuntimeCapabilityFailure('The focused document has no matching origin approval');
    if (!sameTargetDocument(record)) throw new NodeBrowserActionError(NOT_SENT);
    invocation.signal.throwIfAborted();
    const event = keyEventFor({ key: String(payload.key), modifiers: payload.modifiers as string[] | undefined });
    const message = `Key press: ${String(payload.key)}`;
    const checkFocus = async () => {
      const focused = await keepsFocus(record);
      if (!sameTargetDocument(record)) throw new NodeBrowserActionError(NOT_SENT);
      if (!focused) throw new NodeBrowserActionError(KEY_FOCUS_MOVED);
    };
    const pressed = await untilStopped(record.world.input(() => {
      invocation.signal.throwIfAborted();
      if (!sameTargetDocument(record)) throw new NodeBrowserActionError(NOT_SENT);
      markSent();
      return tab.resource.session.send('Input.dispatchKeyEvent', { ...event, type: event.text ? 'keyDown' : 'rawKeyDown', unmodifiedText: event.text });
    }, checkFocus), invocation);
    // The key's release belongs to the document that received the press.
    if (pressed.navigated !== undefined) return { ...pressed, value: { success: true, message } };
    invocation.signal.throwIfAborted();
    const releaseFocused = await keepsFocus(record);
    invocation.signal.throwIfAborted();
    if (!releaseFocused || !tab.resource.hasTopDocument(topLoaderId) || !tab.resource.hasFrameDocument(record.nativeId, record.loaderId)) {
      return { value: { success: true, message: `${message}. The keyboard focus moved to another frame while the key was down; its release was not sent.` } };
    }
    await withBrowserWrites(() => tab.resource.session.send('Input.dispatchKeyEvent', { key: event.key, code: event.code,
      windowsVirtualKeyCode: event.windowsVirtualKeyCode, modifiers: event.modifiers, type: 'keyUp' }), invocation.signal);
    return { value: { success: true, message } };
  }
  const backend = {
    isConnected: () => lifecycle.browser.isConnected() && !closing,
    getConnectionError: () => 'The owned Chromium instance is unavailable.',
    send(action: string, payload: Record<string, unknown>, timeoutMs: number | undefined, rawInvocation: NodeBrowserInvocation) {
      if (closing) return Promise.resolve({ success: false, error: 'Browser is closed.' });
      const invocation: NodeBrowserInvocation = {
        ...rawInvocation,
        signal: AbortSignal.any([rawInvocation.signal, closingController.signal]),
      };
      const running = lifecycle.run(async () => {
        if (closingController.signal.aborted) return { success: false, error: 'Browser is closed.' };
        invocation.signal.throwIfAborted();
        if (payload.ownerId !== options.conversationId || payload.runId !== options.runId) throw new RuntimeCapabilityFailure('Browser action has another owner');
        if (options.takeover.waiting) return { success: false, error: 'The browser is with the person.' };
        if (action === 'get_tabs') {
          initialBlank = undefined;
          if (!tabs.size && payload.createIfEmpty !== false) await createTab();
          const rows = await Promise.all([...tabs.values()].filter(tab => visible(tab.resource.page.url())).map(async tab => ({ tabId: tab.id, title: await tab.resource.title(),
            url: tab.resource.page.url(), active: currentTab === tab.id, isCurrentTab: currentTab === tab.id,
            ...(payload.framesForTabId === tab.id ? { frames: (unanswering(tab) ? tab.resource.observed() : await tab.resource.frames())
              .filter(frame => visible(frame.url, tab.resource.page.url())) } : {}) })));
          return { success: true, data: { summary: { totalWindows: 1, totalTabs: rows.length, currentWindowId: 1,
            currentTabId: currentTab ?? null, currentTabUrl: rows.find(tab => tab.tabId === currentTab)?.url ?? '',
            currentTabTitle: rows.find(tab => tab.tabId === currentTab)?.title ?? '', detectionStrategy: 'node-owned-chromium' },
            windows: [{ windowId: 1, isCurrentWindow: true, tabs: rows }] } };
        }
        if (action === 'create_tab') {
          const created = await createTab();
          payload = { ...payload, tabId: created.id, action: 'goto' };
          action = 'navigate';
        }
        // A `blob:` address names the site that made the file as its origin.
        if (action === 'get_downloads') {
          return { success: true, data: downloads.list().filter(file => {
            const url = file.url.startsWith('blob:') && URL.canParse(file.url) ? new URL(file.url).origin : file.url;
            return visible(url);
          }) };
        }
        const tab = tabFor(payload);
        if (action === 'get_dialog') {
          await waitForDialogReady(tab, invocation.signal);
          const activeDialog = tab.dialog && !tab.dialog.responding ? tab.dialog : undefined;
          const unconfirmedClosed = !activeDialog && tab.lastDialog?.disposition === 'unconfirmed-dismissed';
          const autoDismissed = !activeDialog && dialogAutoDismissed(tab);
          const lastDialog = tab.lastDialog ?? (tab.dialog?.responding && tab.dialog.disposition
            ? { ...tab.dialog.info, disposition: tab.dialog.disposition } : undefined);
          return { success: true, ...(activeDialog?.receipt && activeDialog.operation && !activeDialog.operation.terminal
            && activeDialog.ownerSignal && !activeDialog.ownerSignal.aborted ? { dialogReceipt: activeDialog.receipt } : {}), data: { tabId: tab.id, pending: !!activeDialog,
            ...(activeDialog ? { dialog: activeDialog.info, waitingMs: Date.now() - activeDialog.info.openedAt,
              autoDismissAfterMs: JS_DIALOG_AUTO_DISMISS_MS, untrustedContentNotice: JS_DIALOG_UNTRUSTED_NOTICE } : {}),
            ...(lastDialog ? { last: lastDialog } : {}),
            message: activeDialog ? 'A page-authored dialog is pending.'
              : unconfirmedClosed ? UNCONFIRMED_DIALOG_CLOSED
              : autoDismissed ? AUTO_DISMISSED_DIALOG : 'No dialog is open.' } };
        }
        if (action === 'handle_dialog') {
          await waitForDialogReady(tab, invocation.signal);
          if (dialogAutoDismissed(tab, invocation.operation.identity.replyTo?.dialogId)) {
            return {
              success: false,
              error: AUTO_DISMISSED_DIALOG,
              data: { tabId: tab.id, handled: false, disposition: 'auto-dismissed' },
            };
          }
          if (!tab.dialog && tab.lastDialog?.disposition === 'unconfirmed-dismissed') {
            return { success: false, error: UNCONFIRMED_DIALOG_CLOSED };
          }
          if (tab.dialog && tab.dialog.receipt?.dialogId !== invocation.operation.identity.replyTo?.dialogId) {
            return { success: false, error: DIALOG_CHANGED };
          }
          const source = tab.dialog && tab.resource.dialogSource(tab.dialog.confirmed);
          if (!source) return { success: false, error: 'The browser dialog is unavailable.' };
          const chain = frameAncestry(tab.resource.observed(), source.frameId);
          const facts = { mode: options.mode(), ceiling: options.ceiling, name: invocation.toolName, input: invocation.input,
            topUrl: tab.resource.page.url(), frames: chain, paymentFrames: chain };
          const gate = evaluateCloudBrowserAction({ ...facts, config: options.config() });
          if (gate.outcome === 'pauseForPayment' && tab.dialog && !tab.dialog.responding) {
            await answerDialog(tab, false, undefined, true);
            return { success: false, error: PAYMENT_DIALOG_CLOSED };
          }
          if (gate.outcome !== 'allow' || (gate.ask && !invocation.approved)) {
            return { success: false, error: 'The website permissions do not allow this dialog response.' };
          }
          // A reply is bound to the action that was running when the dialog opened; a dialog with no such action is closed.
          const owned = tab.dialog?.receipt && tab.dialog.operation && !tab.dialog.operation.terminal
            && tab.dialog.ownerSignal && !tab.dialog.ownerSignal.aborted;
          if (tab.dialog && !tab.dialog.responding && !owned) {
            await answerDialog(tab, false, undefined, true);
            return { success: false, error: UNOWNED_DIALOG_CLOSED };
          }
          return { success: true, data: await answerDialog(tab, payload.action === 'accept', typeof payload.promptText === 'string' ? payload.promptText : undefined, false, invocation) };
        }
        await waitForDialogReady(tab, invocation.signal, true);
        // A later batch step can follow a navigation started by an earlier step.
        const laterStep = invocation.toolName === 'abu-browser__batch' && invocation.operation.hasTarget;
        const { expectedTopLoaderId, expectedTargetFrame } = invocation;
        const documentChanged = () => !laterStep && (
          (expectedTopLoaderId !== undefined && !tab.resource.hasTopDocument(expectedTopLoaderId))
          || (expectedTargetFrame !== undefined && !tab.resource.hasFrameDocument(expectedTargetFrame.nativeId, expectedTargetFrame.loaderId))
        );
        if (documentChanged()) return { success: false, error: NOT_SENT };
        if (tab.dialog) return { success: false, error: `${DIALOG_OPEN}\n${JS_DIALOG_UNTRUSTED_NOTICE}\n${tab.dialog.info.message}` };
        if (dialogOpen(tab)) return { success: false, error: DIALOG_OPEN };
        const openingAddress = tab.resource.opening();
        if (openingAddress !== undefined && action !== 'navigate' && action !== 'close_tab') return { success: false, error: stillOpening(openingAddress) };
        const readOnly = action === 'find' || action === 'extract_text';
        if (tab.busy || (tab.readers && (!readOnly || tab.readers.invocation.operation !== invocation.operation))) {
          throw new RuntimeCapabilityFailure('This tab has an unfinished browser action');
        }
        const readers = readOnly ? (tab.readers ??= { invocation, count: 0 }) : undefined;
        if (readers) readers.count++;
        else tab.busy = true;
        let lease: ReturnType<NetworkBinding['begin']> | undefined;
        const abortPending = () => {
          invocation.operation.markUnknown('cancelled');
          // Closing the browser aborts this signal before `closing` is set; the shutdown dismisses the dialog itself.
          const shuttingDown = closingController.signal.aborted;
          if (!shuttingDown && tab.dialog?.operation === invocation.operation) {
            clearTimeout(tab.dialog.timer);
            tab.dialog.responding = true; tab.dialog.disposition = 'interrupted';
          }
          if (!shuttingDown && !options.signal.aborted && !tab.resource.page.isClosed()
            && (tab.dialog || tab.nativeOpening || tab.dialogHandle || action === 'execute_js' || action === 'close_tab')) {
            own(tab.resource.page.close({ runBeforeUnload: false }));
          }
        };
        invocation.signal.addEventListener('abort', abortPending, { once: true });
        let acted = false;
        const markSent = () => { acted = true; };
        let unconfirmedDialogClosed = false;
        try {
          if (!readOnly) tab.activeOperation = { action, invocation, endActivation: () => { lease?.end(); },
            noteUnconfirmedDialog: () => { unconfirmedDialogClosed = true; } };
          const readPage = !unanswering(tab);
          const frames = readPage ? await tab.resource.frames() : tab.resource.observed();
          if (documentChanged()) return { success: false, error: NOT_SENT };
          const main = tab.resource.resolve('f0', action !== 'navigate');
          const target = typeof payload.frameId === 'string' ? tab.resource.resolve(payload.frameId) : main;
          const navigating = action === 'navigate' && (payload.action ?? 'goto') === 'goto';
          const topUrl = navigating ? String(payload.url) : tab.resource.page.url();
          // A key the model sends to no frame goes to the document that holds the focus, and reaches no other.
          const focused = typeof payload.frameId !== 'string' && action === 'keyboard' && readPage ? await focusedRecord(tab) : undefined;
          if (documentChanged()) return { success: false, error: NOT_SENT };
          if (focused && 'refused' in focused) throw new NodeBrowserActionError(focused.refused);
          if (focused && !frames.some(frame => frame.frameId === focused.frameId)) throw new NodeBrowserActionError(KEY_FOCUS_UNKNOWN);
          const observedTarget = typeof payload.frameId === 'string' && payload.frameId !== 'f0'
            ? target
            : (focused && focused.frameId !== 'f0' ? focused : undefined);
          const reached = typeof payload.frameId === 'string' ? payload.frameId : focused?.frameId;
          const relevant = navigating ? [] : reached ? frameAncestry(frames, reached) : frames;
          const actedFrame = reached ?? 'f0';
          const paymentFrames = !navigating && actsOnPage(invocation.toolName, invocation.input)
            ? await paymentFramesOf(tab, frames, actedFrame, readPage, invocation.toolName === 'abu-browser__execute_js') : [];
          const facts = { mode: options.mode(), ceiling: options.ceiling, name: invocation.toolName, input: invocation.input,
            topUrl, frames: relevant, paymentFrames };
          const latestConfig = options.config();
          const decision = evaluateCloudBrowserAction({ ...facts, config: latestConfig });
          if (decision.outcome === 'deny') return { success: false, error: String(decision.denialReason) };
          if (decision.ask && !invocation.approved) {
            return { success: false, error: 'The website now requires approval for this action.' };
          }
          if (decision.outcome === 'pauseForPayment' && action !== 'navigate') {
            throw new BrowserHandoffRequired(() => handoff(tab, 'payment', invocation.toolUseId,
              paymentTarget(tab, paymentFrames), invocation.toolName, invocation.input));
          }
          // A sign-in the page shows by now, as one a step before revealed, is the person's before any input reaches it.
          const checks = browserWaitChecks(action, payload, invocation.toolName);
          if (readPage && checks.before) {
            const wait = await inspectBrowserWait(tab.resource, frames);
            if (wait) {
              throw new BrowserHandoffRequired(() => handoff(tab, wait.kind, invocation.toolUseId, wait.target,
                invocation.toolName, invocation.input));
            }
          }
          if (documentChanged() || (!navigating && readPage && (
            !tab.resource.hasTopDocument(main.loaderId)
            || (observedTarget !== undefined && !tab.resource.hasFrameDocument(observedTarget.nativeId, observedTarget.loaderId))
          ))) {
            return { success: false, error: NOT_SENT };
          }
          invocation.operation.setTarget({ tabId: tab.id, frameId: target.frameId, nativeFrameId: target.nativeId, loaderId: target.loaderId });
          invocation.signal.throwIfAborted();
          if (!readOnly) lease = tab.network.begin(main.loaderId, invocation, ['click', 'keyboard'].includes(action) && !payload.frameId);
          currentTab = tab.id;
          let data: unknown;
          // Set while a navigation the action started is still opening; the browser answers no page command until it ends.
          let opening = false;
          const outcomeData = (outcome: NodeBrowserActionOutcome) => { opening = outcome.opening === true; return actionData(outcome); };
          const limitMs = Math.min(timeoutMs ?? 30_000, 120_000);
          if (action === 'navigate') {
            const mode = payload.action ?? 'goto';
            const page = tab.resource.page;
            const stop = () => { if (acted) own(tab.resource.session.send('Page.stopLoading')); };
            invocation.signal.addEventListener('abort', stop, { once: true });
            try {
              invocation.signal.throwIfAborted();
              let loginSite: string | undefined;
              let historyOutcome: { redirected: boolean; url: string } | undefined;
              if (mode === 'goto') {
                const url = new URL(String(payload.url));
                if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new RuntimeCapabilityFailure('Navigation requires an HTTP(S) URL without credentials');
                if (url.origin !== invocation.authorization.expectedOrigin) throw new RuntimeCapabilityFailure('Navigation destination changed after approval');
                loginSite = await logins.restore(url.href);
                invocation.signal.throwIfAborted();
                tab.network.approvedNavigation(url.href);
                markSent();
                await withBrowserWrites(() => page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: limitMs }), invocation.signal);
              } else {
                const currentOrigin = (readPage ? main.origin : normalizeBrowserOrigin(page.url())) ?? undefined;
                if (currentOrigin !== invocation.authorization.expectedOrigin) {
                  return { success: false, error: NOT_SENT };
                }
                const offset = mode === 'back' ? -1 : mode === 'forward' ? 1 : 0;
                const destination = await tab.loginHistory.destination(page.url(), offset, new NodeBrowserActionError(NOT_SENT));
                invocation.signal.throwIfAborted();
                const latestOrigin = normalizeBrowserOrigin(page.url()) ?? undefined;
                const sameDocument = readPage ? tab.resource.hasTopDocument(main.loaderId)
                  : tab.resource.hasFrameDocument(main.nativeId, main.loaderId);
                if (latestOrigin !== invocation.authorization.expectedOrigin || documentChanged() || !sameDocument) {
                  return { success: false, error: NOT_SENT };
                }
                if (mode === 'back' || mode === 'forward') {
                  if (destination) historyOutcome = await tab.resource.navigateToHistoryEntry(destination.entryId, invocation.signal, markSent);
                } else if (mode === 'reload') {
                  markSent();
                  await withBrowserWrites(() => page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }), invocation.signal);
                } else throw new RuntimeCapabilityFailure('Unknown browser navigation mode');
                if (destination) {
                  const landedOrigin = normalizeBrowserOrigin(page.url());
                  if (landedOrigin) {
                    loginSite = landedOrigin === normalizeBrowserOrigin(destination.url) && destination.site
                      ? destination.site
                      : (await options.daemon.request('browser.login.load', { url: landedOrigin })).site;
                  }
                }
              }
              const landed = normalizeBrowserOrigin(page.url());
              if (!visible(page.url()) && landed !== invocation.authorization.expectedOrigin) throw new RuntimeCapabilityFailure('Navigation ended on an unapproved website');
              const url = page.url();
              const [title] = await Promise.all([
                tab.resource.title(),
                loginSite && tab.loginHistory.remember(url, loginSite),
              ]);
              data = {
                tabId: tab.id,
                url,
                title,
                ...(historyOutcome?.redirected
                  ? { navigation: `The history entry committed and the page navigated to ${addressOf(url)}.` }
                  : {}),
              };
            } finally { invocation.signal.removeEventListener('abort', stop); }
          } else if (action === 'close_tab') {
            if ((main.origin ?? undefined) !== invocation.authorization.expectedOrigin) {
              return { success: false, error: NOT_SENT };
            }
            let close!: () => void;
            let prevent!: () => void;
            const closed = new Promise<'closed'>(resolve => { close = () => resolve('closed'); });
            const prevented = new Promise<'prevented'>(resolve => { prevent = () => resolve('prevented'); });
            tab.resource.page.once('close', close);
            if (tab.activeOperation) tab.activeOperation.closePrevented = prevent;
            try {
              markSent();
              await withBrowserWrites(() => tab.resource.page.close({ runBeforeUnload: true }), invocation.signal);
              const result = await Promise.race([closed, prevented]);
              data = result === 'closed' ? { tabId: tab.id, closed: true }
                : { tabId: tab.id, closed: false, requires_user_action: true, success: false,
                  message: 'The page prevented closing. Leave this tab open; do not force-close or repeat the action.' };
            } finally {
              tab.resource.page.off('close', close);
              if (tab.activeOperation) tab.activeOperation.closePrevented = undefined;
            }
          } else if (action === 'screenshot' || action === 'screenshot_full_page') {
            if (invocation.authorization.expectedOrigin !== main.origin) throw new RuntimeCapabilityFailure('Screenshot origin changed after approval');
            markSent();
            data = (await tab.resource.page.screenshot({ type: 'png', fullPage: action === 'screenshot_full_page', timeout: 30_000 })).toString('base64');
            await main.world.currentFrame();
          } else if (action === 'execute_js') {
            const expected = target.frameId === 'f0' ? invocation.authorization.expectedOrigin
              : invocation.authorization.expectedFrameOrigins?.[target.frameId];
            if (invocation.authorization.expectedOrigin !== main.origin || !expected || target.origin !== expected) {
              throw new RuntimeCapabilityFailure('Script origin changed after approval');
            }
            invocation.signal.throwIfAborted();
            data = outcomeData(await untilStopped(target.world.evaluateMain(String(payload.code), markSent), invocation));
          } else if (action === 'keyboard') data = outcomeData(await keyboard(tab, payload, invocation, actedFrame, markSent));
          else if (action === 'download') {
            const frame = tab.resource.resolve(typeof payload.frameId === 'string' ? payload.frameId : 'f0');
            if (payload.expectedOrigin !== frame.origin) throw new RuntimeCapabilityFailure('Download origin changed after approval');
            const waitMs = typeof payload.timeoutMs === 'number' ? payload.timeoutMs : 30_000;
            // One time limit for the whole call, counted from here: the click, the wait for a download to begin and the wait for its file.
            const deadline = performance.now() + waitMs;
            const remainingMs = () => Math.max(0, deadline - performance.now());
            if (payload.action === 'wait') data = await downloads.wait(String(payload.downloadId), waitMs, invocation.signal);
            else {
              const armed = downloads.arm(frame.nativeId, frame.loaderId, invocation);
              let timer: ReturnType<typeof setTimeout> | undefined;
              let abortWait!: () => void;
              const stopped = new Promise<undefined>(resolve => {
                abortWait = () => resolve(undefined);
                invocation.signal.addEventListener('abort', abortWait, { once: true });
                if (invocation.signal.aborted) abortWait();
              });
              try {
                // Follow the navigation only when it stays on expectedOrigin and avoids payment pages.
                const outcome = await dom(tab, 'click', payload, invocation, limitMs, markSent, { afterMs: remainingMs(),
                  reason: new NodeBrowserActionError('The click did not finish within the time this call asked for. Nothing was saved; look at the page before pressing again.') });
                opening = outcome.opening === true;
                const reached = outcome.document;
                const followable = reached && (reached.frameId === frame.nativeId || reached.frameId === tab.network.nativeId);
                const reachedOrigin = followable
                  ? (reached.securityOrigin !== undefined ? normalizeBrowserOrigin(reached.securityOrigin) : normalizeBrowserOrigin(reached.url))
                  : null;
                const paymentNav = followable && isHighRiskUrl(reached.url);
                const crossOriginNav = followable && reachedOrigin !== payload.expectedOrigin;
                if (paymentNav || crossOriginNav) {
                  armed.settle(undefined);
                  data = {
                    started: false,
                    message: paymentNav
                      ? 'The click navigated to a payment page; the download did not start. Nothing was saved.'
                      : 'The click navigated to another website; the download did not start. Nothing was saved.',
                  };
                } else {
                  armed.settle(followable ? reached : undefined);
                  const claimed = await Promise.race([armed.arrived, stopped, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), remainingMs()); })]);
                  invocation.signal.throwIfAborted();
                  data = claimed ? await downloads.wait(claimed.id, remainingMs(), invocation.signal)
                    : { started: false, message: 'That click produced no download. Nothing was saved.' };
                }
              } finally {
                if (timer) clearTimeout(timer);
                invocation.signal.removeEventListener('abort', abortWait);
                armed.dispose();
              }
            }
          } else {
            let forwarded = payload;
            if (action === 'upload_file') {
              const approved = invocation.authorization.approvedUploadFiles;
              if (!approved) throw new RuntimeCapabilityFailure('The upload has no approved files');
              const files = [];
              for (const file of approved) {
                const bytes = invocation.uploadBytes.get(file.path);
                if (!bytes || bytes.length !== file.size) throw new Error('Approved upload data is unavailable');
                files.push({ name: file.name, size: file.size, base64: Buffer.from(bytes).toString('base64') });
              }
              forwarded = { ...payload, files };
            }
            // A click on a download link saves the file as the download tool does.
            const armed = action === 'click' ? downloads.arm(target.nativeId, target.loaderId, invocation) : undefined;
            try {
              const outcome = await dom(tab, action, forwarded, invocation, limitMs, markSent);
              // A click's downloads are those of the document it acted on.
              armed?.settle();
              data = outcomeData(outcome);
              // A navigation that ended with no document is a download Chromium reports just after it ends.
              const claimed = armed && !armed.claimed && outcome.stopped ? await claimWithin(armed, invocation) : armed?.claimed;
              if (claimed) {
                const download = await downloads.wait(claimed.id, limitMs, invocation.signal);
                data = data !== null && typeof data === 'object' && !Array.isArray(data) ? { ...data, download } : { value: data, download };
              }
            } finally { armed?.dispose(); }
            if (action === 'snapshot' && (!payload.frameId || payload.frameId === 'f0') && data && typeof data === 'object') data = { ...data, frames };
          }
          if (lease?.blocked) return { success: false, error: lease.message };
          if (action !== 'execute_js' && data && typeof data === 'object' && 'success' in data && data.success === false) {
            return { success: false, data, error: 'message' in data ? String(data.message) : 'The browser action did not complete' };
          }
          if (checks.after && !opening && !tab.resource.page.isClosed() && !unanswering(tab)) {
            const wait = await inspectBrowserWait(tab.resource);
            if (wait) {
              invocation.operation.recordAction(action, true);
              throw new BrowserHandoffRequired(async () => {
                const result = await handoff(tab, wait.kind, invocation.toolUseId, wait.target, invocation.toolName, invocation.input);
                if (invocation.toolName === 'abu-browser__batch') return { ...result, stepCompleted: true };
                return { success: result.success, message: JSON.stringify({ tabId: tab.id, message: result.message }) };
              });
            }
          }
          if (unconfirmedDialogClosed) {
            data = data !== null && typeof data === 'object' && !Array.isArray(data)
              ? { ...data, dialogNotice: UNCONFIRMED_DIALOG_CLOSED }
              : { value: data, dialogNotice: UNCONFIRMED_DIALOG_CLOSED };
          }
          return { success: true, data };
        } catch (cause) {
          if (cause instanceof BrowserHandoffRequired) throw cause;
          if (closingController.signal.aborted) return { success: false, error: 'Browser is closed.' };
          if (invocation.signal.aborted && cause === invocation.signal.reason) return { success: false, error: 'Browser action cancelled.' };
          if (cause instanceof NodeBrowserActionError) return { success: false, error: cause.message };
          if (cause instanceof BrowserCommandTimeout) return { success: false, error: acted ? SENT_UNANSWERED : NOT_SENT_UNANSWERED };
          throw cause instanceof RuntimeCapabilityFailure ? cause : new RuntimeCapabilityFailure('Native browser action failed', { cause });
        } finally {
          lease?.end();
          invocation.signal.removeEventListener('abort', abortPending);
          if (tab.activeOperation?.invocation === invocation) tab.activeOperation = undefined;
          if (readers) {
            readers.count--;
            if (!readers.count && tab.readers === readers) tab.readers = undefined;
          } else tab.busy = false;
        }
      });
      activeSends.add(running);
      void running.then(() => { activeSends.delete(running); }, () => { activeSends.delete(running); });
      return running;
    },
  };
  function dialogAlreadyClosed(error: unknown): boolean {
    return targetClosed(error) || (error instanceof Error && (
      /(?:^|: )(?:No dialog is showing|Cannot dismiss dialog which is already handled!)$/.test(error.message)
    ));
  }
  async function dismissOpenDialogsOnce(): Promise<number> {
    if (options.signal.aborted || !lifecycle.browser.isConnected()) return 0;
    const pairings = [...tabs.values()].flatMap(tab => tab.pairing ? [tab.pairing] : []);
    if (pairings.length) await within(Promise.allSettled(pairings), CDP_COMMAND_TIMEOUT_MS, 'Browser dialog pairing');
    const pending: Array<{ page: Parameters<typeof createNodeBrowserPage>[0]['page']; promise: Promise<unknown> }> = [];
    for (const tab of tabs.values()) {
      const { page } = tab.resource;
      if (page.isClosed()) continue;
      if (tab.dialog) {
        clearTimeout(tab.dialog.timer);
        if (!tab.dialog.responding) {
          tab.dialog.responding = true;
          tab.answeredOpening = tab.dialog.opening;
          tab.dialog.disposition = 'auto-dismissed';
          if (tab.dialog.receipt) autoDismissedDialogs.add(tab.dialog.receipt.dialogId);
          if (tab.dialog.operation && !tab.dialog.operation.terminal) tab.dialog.operation.markUnknown('dialog_expired');
          const dismissed = dismissDialogOnce(dismissedHandles, tab.dialog.native);
          if (dismissed) pending.push({ page, promise: dismissed });
        }
      } else if (tab.dialogHandle) {
        const handle = tab.dialogHandle;
        tab.dialogHandle = undefined;
        const dismissed = dismissDialogOnce(dismissedHandles, handle);
        if (dismissed) pending.push({ page, promise: dismissed });
      }
    }
    for (const [page, handle] of earlyDialogHandles) {
      earlyDialogHandles.delete(page);
      if (!page.isClosed()) {
        const dismissed = dismissDialogOnce(dismissedHandles, handle);
        if (dismissed) pending.push({ page, promise: dismissed });
      }
    }
    if (!pending.length) return 0;
    const settled = await Promise.allSettled(pending.map(entry => entry.promise));
    const errors = settled.flatMap((result, index) =>
      result.status === 'rejected' && !pending[index].page.isClosed() && !dialogAlreadyClosed(result.reason)
        ? [result.reason] : []);
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Open browser dialogs could not be dismissed');
    return pending.length;
  }
  /**
   * Dismisses the open dialogs in rounds; the results of the commands that disable scripts are collected from the moment
   * they are sent and read after the rounds end.
   */
  async function dismissAllDialogs(): Promise<void> {
    if (options.signal.aborted || !lifecycle.browser.isConnected()) return;
    const disabling: Promise<PromiseSettledResult<void>[]>[] = [];
    const results = await Promise.allSettled([dismissInRounds(disabling)]);
    for (const settled of await Promise.all(disabling)) results.push(...settled);
    // Keep individual CDP errors visible in the worker log when several frames on one page refuse the command.
    const errors = results.flatMap(result => {
      if (result.status === 'fulfilled') return [];
      const error: unknown = result.reason;
      return error instanceof AggregateError && error.errors.length ? error.errors : [error];
    });
    if (errors.length) throw new AggregateError(errors, 'Open browser dialogs could not be closed');
  }
  /**
   * A page that keeps opening dialogs has its scripts disabled, which `disabling` collects. A page whose command has
   * not answered is still running the script that opens them, since the page takes the command only once that script
   * ends; the rounds go on for it, and a page that still holds a dialog or such a command after the last round is closed.
   */
  async function dismissInRounds(disabling: Promise<PromiseSettledResult<void>[]>[]): Promise<void> {
    let scriptsDisabled = false;
    const unanswered = new Set<Parameters<typeof createNodeBrowserPage>[0]['page']>();
    for (let round = 0; round < MAX_DIALOG_DISMISS_ROUNDS; round++) {
      const count = await dismissOpenDialogsOnce();
      const stillOpen = earlyDialogHandles.size > 0 || [...tabs.values()].some(tab => !tab.resource.page.isClosed() && dialogOpen(tab));
      if (count === 0 && !stillOpen && !unanswered.size) return;
      // Scripts are disabled once a dismissed page keeps opening dialogs; a dialog another path is answering is left to it.
      if (count > 0 && !scriptsDisabled) {
        scriptsDisabled = true;
        disabling.push(Promise.allSettled([...tabs.values()].map(tab => {
          const { page } = tab.resource;
          unanswered.add(page);
          return tab.resource.disableScripts().finally(() => { unanswered.delete(page); });
        })));
      }
      await new Promise(resolve => setTimeout(resolve, DIALOG_DISMISS_SETTLE_MS));
    }
    const stubbornPages = new Set<Parameters<typeof createNodeBrowserPage>[0]['page']>();
    for (const tab of tabs.values()) {
      if (!tab.resource.page.isClosed() && dialogOpen(tab)) stubbornPages.add(tab.resource.page);
    }
    for (const page of unanswered) {
      if (!page.isClosed()) stubbornPages.add(page);
    }
    for (const page of earlyDialogHandles.keys()) {
      if (!page.isClosed()) stubbornPages.add(page);
    }
    if (!stubbornPages.size) return;
    const pages = [...stubbornPages];
    const closed = await Promise.allSettled(pages.map(page =>
      within(page.close({ runBeforeUnload: false }), CDP_COMMAND_TIMEOUT_MS, 'Browser page close')));
    const errors = closed.flatMap((result, index) =>
      result.status === 'rejected' && !pages[index].isClosed() && !dialogAlreadyClosed(result.reason)
        ? [result.reason] : []);
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Stubborn browser pages could not be closed');
  }
  const host = Object.freeze({ backend, authorize, requestVerification, close(): Promise<void> {
    closing ??= (async () => {
      const results: PromiseSettledResult<unknown>[] = [];
      for (const tab of tabs.values()) if (tab.dialog) clearTimeout(tab.dialog.timer);
      closingController.abort(new Error('Browser is closed.'));
      if (!options.signal.aborted && lifecycle.browser.isConnected()) {
        results.push(...await Promise.allSettled([dismissAllDialogs()]));
        await Promise.allSettled([...activeSends]);
        if (!isStopped() && lifecycle.browser.isConnected()) {
          results.push(...await Promise.allSettled([logins.refresh()]));
        }
        if (!options.signal.aborted && lifecycle.browser.isConnected()) {
          results.push(...await Promise.allSettled([dismissAllDialogs()]));
        }
      }
      network.beginClosing();
      results.push(...await Promise.allSettled([lifecycle.close()]));
      downloads.browserClosed();
      for (const tab of tabs.values()) if (tab.dialog) clearTimeout(tab.dialog.timer);
      await Promise.allSettled([...activeSends]);
      results.push(...await Promise.allSettled([...owned]));
      results.push(...await Promise.allSettled([downloads.join(), network.close()]));
      results.push(...await Promise.allSettled([releaseResources()]));
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (failure && !errors.includes(failure)) errors.push(failure);
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'Owned browser shutdown failed');
    })();
    return closing;
  } });
  return host;
  } catch (cause) {
    const results = await Promise.allSettled([lifecycle.close()]);
    results.push(...await Promise.allSettled([releaseResources()]));
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length) throw new AggregateError([cause, ...errors], 'Browser initialization and cleanup failed', { cause });
    throw cause;
  }
}

export type NodeBrowserHost = Awaited<ReturnType<typeof createNodeBrowserHost>>;
