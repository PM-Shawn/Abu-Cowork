import { RpcErrorCode } from '@abu/protocol';
import type { CDPSession, Frame, Page } from 'playwright-core';
import { Screencast, type ScreenContext, type ScreenSource } from '../../daemon/screencast';
import { RpcError } from '../../../../sidecar/src/protocol';
import type { DaemonChannel } from '../daemonChannel';
import { currentExpert } from '../expertStops';
import type { BrowserHandoffKind, WaitDetail } from '../waits';
import { captureBrowserStorage } from './browserLoginState';
import { PageChangedDuringObservation } from './nodeBrowserWorld';
import { DOWNLOAD_CLAIM_MS } from './nodeBrowserDownloads';
import { targetClosed } from './nodeBrowserPage';

type BrowserInput = Parameters<Screencast['input']>[0];

interface TransferIdentity { toolUseId: string; transferId: string }
interface Transfer {
  id: string;
  /** One session per window of the takeover, so the screen can return to a window at once. */
  sessions: Map<Window, CDPSession>;
  cast: Screencast;
  signal: AbortController;
  serving?: Promise<void>;
  closing?: Promise<void>;
}
/** Waits for `turn`, and fails as soon as `stopped` aborts. */
async function untilStopped(turn: Promise<void>, stopped: AbortSignal | undefined): Promise<void> {
  if (!stopped) return turn;
  stopped.throwIfAborted();
  const ended = Promise.withResolvers<never>();
  const abort = () => ended.reject(stopped.reason);
  stopped.addEventListener('abort', abort, { once: true });
  try {
    await Promise.race([turn, ended.promise]);
  } finally {
    stopped.removeEventListener('abort', abort);
  }
}

/**
 * The takeover's answer, once `closeWindows` has closed the windows the takeover of page `targetId` leaves behind. A
 * failure of the takeover is thrown before a failure of closing them, which is then logged.
 */
export async function closingTakeoverWindows<T>(waiting: Promise<T>, closeWindows: () => Promise<void>, targetId: string): Promise<T> {
  const [waited] = await Promise.allSettled([waiting]);
  const [closed] = await Promise.allSettled([closeWindows()]);
  if (waited.status === 'rejected') {
    if (closed.status === 'rejected') {
      console.error('[browser] Closing the windows of a takeover failed', targetId,
        closed.reason instanceof Error ? closed.reason.message : String(closed.reason));
    }
    throw waited.reason;
  }
  if (closed.status === 'rejected') throw closed.reason;
  return waited.value;
}

/** What the screen reads from a window, and whether its top document is navigating or loading. */
export interface ScreenReader { read: () => Promise<ScreenContext>; navigating: () => boolean }
/** The page that waits for the person, or a window opened from it during the takeover. */
interface Window {
  page: Page;
  opener?: Window;
  screen: ScreenReader;
  documentVersion: number;
  unwatch(): void;
}
interface Handoff {
  toolUseId: string;
  page: Page;
  origins: Set<string>;
  windows: Window[];
  shown: Window;
  transfer?: Transfer;
  opening?: Promise<void>;
  /** Settles once the person's part has ended and another page may wait. */
  released: PromiseWithResolvers<void>;
}

export class BrowserHandoffRequired extends Error {
  readonly complete: () => Promise<{ message: string; success: boolean; stepCompleted?: boolean }>;

  constructor(complete: BrowserHandoffRequired['complete']) {
    super('The browser action needs the person to continue');
    this.complete = complete;
  }
}

/**
 * What the person's inputs to one page claim: the first download the page begins from a press of a mouse button or a
 * key, or text, until `DOWNLOAD_CLAIM_MS` after the inputs since that press were applied.
 */
interface PersonClaim { claimed: boolean; open: boolean; applying: number; expiry?: ReturnType<typeof setTimeout> }

export function createBrowserTakeover(daemon: Pick<DaemonChannel, 'request'>, signal: AbortSignal) {
  let waiting: Handoff | undefined;
  const claims = new WeakMap<Page, PersonClaim>();

  /** Records the person's inputs to `page` as they reach it. */
  function received(page: Page): ScreenSource['received'] {
    return pressed => {
      let claim = claims.get(page);
      if (pressed) {
        clearTimeout(claim?.expiry);
        claim = { claimed: false, open: true, applying: 0 };
        claims.set(page, claim);
      }
      if (!claim?.open) return () => {};
      const current = claim;
      current.applying++;
      clearTimeout(current.expiry);
      return () => {
        if (--current.applying === 0) current.expiry = setTimeout(() => { current.open = false; }, DOWNLOAD_CLAIM_MS);
      };
    };
  }

  function current({ toolUseId }: Pick<TransferIdentity, 'toolUseId'>): Handoff {
    signal.throwIfAborted();
    if (waiting?.toolUseId !== toolUseId || waiting.page.isClosed()) throw new RpcError(RpcErrorCode.invalidRequest, 'The browser handoff is unavailable');
    return waiting;
  }

  function transfer(handoff: Handoff, { transferId }: TransferIdentity): Transfer {
    if (handoff.transfer?.id !== transferId || handoff.transfer.closing) throw new RpcError(RpcErrorCode.invalidRequest, 'The browser transfer is unavailable');
    return handoff.transfer;
  }

  /** Ends a session. A window that closes meanwhile takes its session with it. */
  async function detach(session: CDPSession): Promise<void> {
    const [detached] = await Promise.allSettled([session.detach()]);
    if (detached.status === 'rejected' && !targetClosed(detached.reason)) throw detached.reason;
  }

  function closeTransfer(handoff: Handoff, active: Transfer): Promise<void> {
    active.closing ??= (async () => {
      active.signal.abort();
      try {
        if (active.serving) await Promise.allSettled([active.serving]);
      } finally {
        try {
          if (!signal.aborted) {
            for (const [window, session] of active.sessions) if (!window.page.isClosed()) await detach(session);
          }
        } finally { if (handoff.transfer === active) handoff.transfer = undefined; }
      }
    })();
    return active.closing;
  }

  function source(handoff: Handoff, active: Transfer, window: Window): ScreenSource {
    const opened = window !== handoff.windows[0];
    return { session: active.sessions.get(window)!, context: window.screen.read, documentVersion: () => window.documentVersion,
      navigating: window.screen.navigating, opened, closed: () => window.page.isClosed(),
      closedBefore: error => opened && targetClosed(error), received: received(window.page) };
  }

  /** Shows `window` on the screen of the takeover, when the screen is open. */
  function show(handoff: Handoff, window: Window): void {
    handoff.shown = window;
    const active = handoff.transfer;
    if (active && !active.closing && active.sessions.has(window)) active.cast.show(source(handoff, active, window));
  }

  /**
   * Follows the documents of a window. A new top document counts among the sites of the login when the screen shows
   * the window as it arrives, whether the person or the page's script moved it there.
   */
  function watch(handoff: Handoff, window: Window): void {
    const { page, opener } = window;
    const changed = () => { window.documentVersion++; };
    const visited = () => {
      const parsed = new URL(page.mainFrame().url());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') handoff.origins.add(parsed.origin);
    };
    const navigated = (frame: Frame) => {
      changed();
      if (handoff.transfer && frame === page.mainFrame() && handoff.shown === window) visited();
    };
    // A window opened from the screen is shown next; it may have reached its first document before it is followed.
    if (opener && handoff.transfer) visited();
    const closed = () => {
      window.unwatch();
      handoff.windows = handoff.windows.filter(candidate => candidate !== window);
      // The screen returns to the window that opened this one, or the nearest one still open above it.
      let next = window.opener;
      while (next && !handoff.windows.includes(next)) next = next.opener;
      if (handoff.shown === window && next) show(handoff, next);
    };
    window.unwatch = () => {
      page.off('framenavigated', navigated);
      page.off('frameattached', changed);
      page.off('framedetached', changed);
      if (opener) page.off('close', closed);
    };
    page.on('framenavigated', navigated);
    page.on('frameattached', changed);
    page.on('framedetached', changed);
    if (opener) page.once('close', closed);
  }

  function createWindow(page: Page, opener: Window | undefined, screen: ScreenReader): Window {
    return { page, opener, screen, documentVersion: 0, unwatch() {} };
  }

  return {
    get waiting() { return waiting !== undefined; },
    async wait(page: Page, kind: BrowserHandoffKind, toolUseId: string, detail: WaitDetail, screen: ScreenReader): Promise<boolean> {
      signal.throwIfAborted();
      // Experts working side by side can each reach a page that needs the person; the person gets one page at a time.
      const expert = currentExpert();
      while (waiting) await untilStopped(waiting.released.promise, expert?.stopped);
      signal.throwIfAborted();
      const browser = page.context().browser();
      if (!browser?.isConnected() || page.isClosed()) throw new Error('The browser page is unavailable for handoff');
      const original = createWindow(page, undefined, screen);
      const handoff: Handoff = { toolUseId, page, origins: new Set([new URL(String(detail.origin)).origin]), windows: [original], shown: original,
        released: Promise.withResolvers<void>() };
      watch(handoff, original);
      waiting = handoff;
      const stopped = Promise.withResolvers<never>();
      const abort = () => stopped.reject(signal.reason);
      const pageClosed = () => stopped.reject(new Error('The browser page closed during the handoff'));
      const disconnected = () => stopped.reject(new Error('The browser disconnected during the handoff'));
      page.once('close', pageClosed);
      browser.once('disconnected', disconnected);
      signal.addEventListener('abort', abort, { once: true });
      try {
        for (;;) {
          await Promise.race([daemon.request('wait.enter', { kind, toolUseId, detail, ...(expert && { expert: expert.name }) }), stopped.promise]);
          signal.throwIfAborted();
          if (handoff.transfer) throw new Error('The browser transfer must close before the task resumes');
          const decision = await daemon.request('approvals.lookup', { toolUseId });
          signal.throwIfAborted();
          if (page.isClosed() || !browser.isConnected()) throw new Error('The browser page became unavailable during the handoff');
          if (!decision) throw new Error('The browser handoff has no decision');
          if (decision.decision !== 'confirm') return decision.decision === 'allow';
        }
      } finally {
        signal.removeEventListener('abort', abort);
        page.off('close', pageClosed);
        browser.off('disconnected', disconnected);
        try {
          if (handoff.opening) await Promise.allSettled([handoff.opening]);
          if (handoff.transfer) await closeTransfer(handoff, handoff.transfer);
        } finally {
          waiting = undefined;
          handoff.released.resolve();
          // The step goes on in the page that waited; the windows opened during the takeover close with it.
          const windows = handoff.windows;
          handoff.windows = [];
          for (const window of windows) {
            window.unwatch();
            clearTimeout(claims.get(window.page)?.expiry);
            claims.delete(window.page);
          }
          if (!signal.aborted && browser.isConnected()) {
            for (const window of windows.slice(1)) if (!window.page.isClosed()) await window.page.close();
          }
        }
      }
    },
    /** Whether `page` is the page waiting for the person or a window opened from it during the takeover. */
    holds(page: Page): boolean {
      return waiting?.windows.some(window => window.page === page) ?? false;
    },
    /** Whether an input of the person still claims a download `page` begins; each claim is taken once. */
    claimDownload(page: Page): boolean {
      const claim = claims.get(page);
      if (!claim?.open || claim.claimed) return false;
      claim.claimed = true;
      return true;
    },
    /** A window `opener` opened during the takeover: the screen shows it until it closes. */
    async opened(page: Page, opener: Page, screen: ScreenReader) {
      const handoff = waiting;
      const parent = handoff?.windows.find(window => window.page === opener);
      if (!handoff || !parent) throw new Error('The window was opened outside the browser takeover');
      const window = createWindow(page, parent, screen);
      watch(handoff, window);
      handoff.windows.push(window);
      const active = handoff.transfer;
      if (active && !active.closing && !active.sessions.has(window)) {
        const [followed] = await Promise.allSettled([page.context().newCDPSession(page)]);
        if (followed.status === 'rejected') {
          // A window that closes as soon as it opened is never shown.
          if (page.isClosed() || targetClosed(followed.reason)) return;
          throw followed.reason;
        }
        const session = followed.value;
        if (handoff.transfer === active && !active.sessions.has(window)) active.sessions.set(window, session);
        else if (!page.isClosed()) await detach(session);
      }
      if (handoff.windows.includes(window)) show(handoff, window);
    },
    async open(identity: TransferIdentity) {
      const handoff = current(identity);
      if (handoff.opening || handoff.transfer) throw new RpcError(RpcErrorCode.alreadyHandled, 'The browser page already has a transfer');
      const opening = (async () => {
        await handoff.shown.page.bringToFront();
        const sessions = new Map<Window, CDPSession>();
        for (const window of handoff.windows) sessions.set(window, await window.page.context().newCDPSession(window.page));
        const original = handoff.windows[0];
        const active: Transfer = { id: identity.transferId, sessions,
          cast: new Screencast(sessions.get(original)!, original.screen.read, () => original.documentVersion,
            error => error instanceof PageChangedDuringObservation, original.screen.navigating, received(original.page)),
          signal: new AbortController() };
        handoff.transfer = active;
        if (handoff.shown !== original) active.cast.show(source(handoff, active, handoff.shown));
        signal.throwIfAborted();
      })();
      handoff.opening = opening;
      try { await opening; }
      finally { handoff.opening = undefined; }
      return { ok: true as const };
    },
    async serve(identity: TransferIdentity) {
      const active = transfer(current(identity), identity);
      if (active.serving) throw new RpcError(RpcErrorCode.alreadyHandled, 'The browser transfer already has a receiver');
      active.serving = active.cast.serve(async bytes => {
        await daemon.request('browser.frame', { transferId: identity.transferId, data: Buffer.from(bytes).toString('base64') });
      }, AbortSignal.any([signal, active.signal.signal]));
      await active.serving;
      return { ok: true as const };
    },
    async input(params: TransferIdentity & { input: BrowserInput }) {
      await transfer(current(params), params).cast.input(params.input);
      return { ok: true as const };
    },
    async snapshot(identity: TransferIdentity) {
      const handoff = current(identity);
      transfer(handoff, identity);
      const state = await captureBrowserStorage(handoff.page.context());
      return { state, visitedOrigins: [...handoff.origins] };
    },
    async close(identity: TransferIdentity) {
      const handoff = current(identity);
      await closeTransfer(handoff, transfer(handoff, identity));
      return { ok: true as const };
    },
  };
}

export type BrowserTakeover = ReturnType<typeof createBrowserTakeover>;
