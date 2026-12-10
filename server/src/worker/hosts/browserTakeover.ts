import type { BrowserContext, CDPSession, Frame, Page, Request } from 'playwright-core';
import { Screencast } from '../../daemon/screencast';
import type { DaemonChannel } from '../daemonChannel';
import type { BrowserHandoffKind, WaitDetail } from '../waits';
import { captureBrowserStorage } from './browserLoginState';

type BrowserInput = Parameters<Screencast['input']>[0];
type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

interface TransferIdentity { toolUseId: string; transferId: string }
interface Transfer {
  id: string;
  session: CDPSession;
  cast: Screencast;
  signal: AbortController;
  serving?: Promise<void>;
  closing?: Promise<void>;
}
interface Handoff {
  toolUseId: string;
  page: Page;
  origins: Set<string>;
  transfer?: Transfer;
  opening?: Promise<StorageState>;
}

export class BrowserHandoffRequired extends Error {
  readonly complete: () => Promise<string>;

  constructor(complete: () => Promise<string>) {
    super('The browser action needs the person to continue');
    this.complete = complete;
  }
}

export function createBrowserTakeover(daemon: Pick<DaemonChannel, 'request'>, signal: AbortSignal) {
  let waiting: Handoff | undefined;

  function current({ toolUseId }: Pick<TransferIdentity, 'toolUseId'>): Handoff {
    signal.throwIfAborted();
    if (waiting?.toolUseId !== toolUseId || waiting.page.isClosed()) throw new Error('The browser handoff is unavailable');
    return waiting;
  }

  function transfer(handoff: Handoff, { transferId }: TransferIdentity): Transfer {
    if (handoff.transfer?.id !== transferId || handoff.transfer.closing) throw new Error('The browser transfer is unavailable');
    return handoff.transfer;
  }

  function closeTransfer(handoff: Handoff, active: Transfer): Promise<void> {
    active.closing ??= (async () => {
      active.signal.abort();
      try {
        if (active.serving) await Promise.allSettled([active.serving]);
      } finally {
        try { if (!signal.aborted && !handoff.page.isClosed()) await active.session.detach(); }
        finally { if (handoff.transfer === active) handoff.transfer = undefined; }
      }
    })();
    return active.closing;
  }

  return {
    get waiting() { return waiting !== undefined; },
    async wait(page: Page, kind: BrowserHandoffKind, toolUseId: string, detail: WaitDetail): Promise<boolean> {
      signal.throwIfAborted();
      if (waiting) throw new Error('Another browser page already needs the person');
      const browser = page.context().browser();
      if (!browser?.isConnected() || page.isClosed()) throw new Error('The browser page is unavailable for handoff');
      const handoff: Handoff = { toolUseId, page, origins: new Set() };
      const noteOrigin = (url: string) => {
        const parsed = new URL(url);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') handoff.origins.add(parsed.origin);
      };
      const navigated = (frame: Frame) => noteOrigin(frame.url());
      const requested = (request: Request) => { if (request.isNavigationRequest()) noteOrigin(request.url()); };
      for (const frame of page.frames()) if (frame.url()) navigated(frame);
      waiting = handoff;
      page.on('framenavigated', navigated);
      page.on('request', requested);
      const stopped = Promise.withResolvers<never>();
      const abort = () => stopped.reject(signal.reason);
      const pageClosed = () => stopped.reject(new Error('The browser page closed during the handoff'));
      const disconnected = () => stopped.reject(new Error('The browser disconnected during the handoff'));
      page.once('close', pageClosed);
      browser.once('disconnected', disconnected);
      signal.addEventListener('abort', abort, { once: true });
      try {
        await Promise.race([daemon.request('wait.enter', { kind, toolUseId, detail }), stopped.promise]);
        signal.throwIfAborted();
        if (handoff.transfer) throw new Error('The browser transfer must close before the task resumes');
        const decision = await daemon.request('approvals.lookup', { toolUseId });
        signal.throwIfAborted();
        if (page.isClosed() || !browser.isConnected()) throw new Error('The browser page became unavailable during the handoff');
        if (!decision) throw new Error('The browser handoff has no decision');
        return decision.decision === 'allow';
      } finally {
        signal.removeEventListener('abort', abort);
        page.off('framenavigated', navigated);
        page.off('request', requested);
        page.off('close', pageClosed);
        browser.off('disconnected', disconnected);
        try {
          if (handoff.opening) await Promise.allSettled([handoff.opening]);
          if (handoff.transfer) await closeTransfer(handoff, handoff.transfer);
        } finally { waiting = undefined; }
      }
    },
    async open(identity: TransferIdentity): Promise<{ state: StorageState }> {
      const handoff = current(identity);
      if (handoff.opening || handoff.transfer) throw new Error('The browser page already has a transfer');
      const opening = (async () => {
        const context = handoff.page.context();
        const state = await captureBrowserStorage(context);
        current(identity);
        await handoff.page.bringToFront();
        const session = await context.newCDPSession(handoff.page);
        handoff.transfer = { id: identity.transferId, session, cast: new Screencast(session), signal: new AbortController() };
        signal.throwIfAborted();
        return state;
      })();
      handoff.opening = opening;
      try { return { state: await opening }; }
      finally { handoff.opening = undefined; }
    },
    async serve(identity: TransferIdentity) {
      const active = transfer(current(identity), identity);
      if (active.serving) throw new Error('The browser transfer already has a receiver');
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
