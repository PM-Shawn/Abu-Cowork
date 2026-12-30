import { RpcErrorCode, type methods } from '@abu/protocol';
import type { z } from 'zod';
import type { BrowserContext } from 'playwright-core';
import { RpcFailure } from '../link/rpcFailure';
import type { MethodContext, MethodRouter } from '../link/session';
import type { TransferRegistry } from '../link/transfers';
import { BrowserLogins, loginSite } from './browserLogins';
import { requireFinishedFileOps } from './fileOps';
import type { RunService } from './runs';
import type { WorkerProcess } from './workerProcess';
import { rejectReservedConversationId } from './workspaces';

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;
type Input = z.output<(typeof methods)['browser.takeover.input']['params']>['input'];
type Snapshot = { state: StorageState; visitedOrigins: string[] };

/** Only the daemon retains the database version used by this particular browser. */
export class TaskBrowserLogins {
  private readonly applied = new Map<string, NonNullable<ReturnType<BrowserLogins['load']>>>();
  readonly records: BrowserLogins;
  constructor(records: BrowserLogins) { this.records = records; }

  load(url: string) {
    const site = loginSite(url);
    const login = this.applied.get(site) ?? this.records.load(site);
    if (login) this.applied.set(site, login);
    return login ? { site, state: login.state } : { site };
  }

  remember(site: string, login: ReturnType<BrowserLogins['load']>) {
    if (login) this.applied.set(site, login);
    else this.applied.delete(site);
  }

  invalidate(site: string) {
    const login = this.applied.get(site);
    if (login) this.records.invalidate(site, login.ref);
  }

  refresh(sites: string[], state: StorageState) {
    for (const site of sites) {
      const login = this.applied.get(site);
      if (login) this.records.refresh(site, login, state);
    }
  }
}

interface Lease {
  deviceId: string;
  transferId: string;
  transfers: TransferRegistry;
  displayed: boolean;
  inputFailed: boolean;
  inputTail: Promise<unknown>;
  completing: boolean;
  write?: (bytes: Uint8Array) => Promise<void>;
  stopped: ReturnType<typeof Promise.withResolvers<void>>;
  serving?: Promise<void>;
}

function unavailable(): never {
  throw new RpcFailure(RpcErrorCode.invalidRequest, 'The displayed browser takeover is unavailable');
}

export class BrowserTakeover {
  private lease?: Lease;
  private answered = false;
  private readonly capture: ReturnType<BrowserLogins['beginTakeover']>;
  private readonly resumed = Promise.withResolvers<void>();
  readonly continuation = this.resumed.promise;

  readonly toolUseId: string;
  readonly site: string;
  private readonly worker: Pick<WorkerProcess, 'running' | 'request'>;
  private readonly logins: TaskBrowserLogins;
  /** `bound`: the sign-in is written only over the version of the entry this takeover began on. */
  constructor(toolUseId: string, site: string, worker: Pick<WorkerProcess, 'running' | 'request'>, logins: TaskBrowserLogins, bound = false) {
    this.toolUseId = toolUseId;
    this.site = site;
    this.worker = worker;
    this.logins = logins;
    this.capture = logins.records.beginTakeover(site, bound);
  }

  open(deviceId: string, transfers: TransferRegistry) {
    if (this.answered) unavailable();
    if (this.lease && (this.lease.serving || this.lease.transfers.has(this.lease.transferId))) {
      throw new RpcFailure(RpcErrorCode.alreadyHandled, 'Another takeover is open for this page');
    }
    const transferId = transfers.offerScreencast(deviceId, async (write, signal) => {
      lease.serving = this.serve(lease, write, signal);
      await lease.serving;
    });
    const lease: Lease = { deviceId, transfers, transferId, displayed: false, inputFailed: false, inputTail: Promise.resolve(),
      completing: false, stopped: Promise.withResolvers<void>() };
    this.lease = lease;
    return { transferId, kind: 'screencast' as const, offset: 0 };
  }

  private async serve(lease: Lease, write: (bytes: Uint8Array) => Promise<void>, signal: AbortSignal) {
    const ids = { toolUseId: this.toolUseId, transferId: lease.transferId };
    const stop = () => lease.stopped.resolve();
    signal.addEventListener('abort', stop, { once: true });
    try {
      await this.worker.request('worker.browser.open', ids);
      let serving: Promise<unknown> | undefined;
      try {
        if (signal.aborted || this.lease !== lease) return;
        lease.write = write;
        serving = this.worker.request('worker.browser.serve', ids);
        await Promise.race([serving, lease.stopped.promise]);
      } finally {
        lease.write = undefined;
        lease.stopped.resolve();
        if (this.worker.running()) await this.worker.request('worker.browser.close', ids);
        await serving;
      }
    } finally {
      signal.removeEventListener('abort', stop);
      if (this.lease === lease) this.lease = undefined;
    }
  }

  async frame(transferId: string, data: string) {
    const lease = this.lease;
    if (!lease || lease.transferId !== transferId) unavailable();
    if (lease.write) await Promise.race([lease.write(Buffer.from(data, 'base64')), lease.stopped.promise]);
  }

  private owner(deviceId: string, transferId: string) {
    const lease = this.lease;
    if (!lease?.write || lease.transferId !== transferId || lease.deviceId !== deviceId || !lease.transfers.has(transferId)) unavailable();
    return lease;
  }

  async input(deviceId: string, transferId: string, input: Input) {
    const lease = this.owner(deviceId, transferId);
    if (lease.completing) unavailable();
    const delivered = lease.inputTail.then(async () => {
      this.owner(deviceId, transferId);
      await this.worker.request('worker.browser.input', { toolUseId: this.toolUseId, transferId, input });
      if (input.kind === 'frameAck') lease.displayed = true;
    });
    lease.inputTail = Promise.allSettled([delivered]).then(([result]) => {
      // Input refused because the focus moved or its frame is no longer the confirmed one never reached the page.
      const refused = result.status === 'rejected' && result.reason instanceof RpcFailure && result.reason.code === RpcErrorCode.focusChanged;
      if (lease.displayed && result.status === 'rejected' && !refused) lease.inputFailed = true;
    });
    await delivered;
  }

  async snapshot(deviceId: string, transferId: string) {
    const lease = this.owner(deviceId, transferId);
    if (!lease.displayed || lease.completing) unavailable();
    lease.completing = true;
    let ready = false;
    try {
      await lease.inputTail;
      this.owner(deviceId, transferId);
      if (lease.inputFailed) {
        lease.inputFailed = false;
        throw new RpcFailure(RpcErrorCode.inputFailed, 'inputFailed');
      }
      const snapshot = await this.worker.request('worker.browser.snapshot', { toolUseId: this.toolUseId, transferId }) as Snapshot;
      ready = true;
      return snapshot;
    } finally {
      if (!ready) lease.completing = false;
    }
  }

  /** Whether the sign-in was written: nothing is when the site's entry was cleared or replaced since the takeover began. */
  save(deviceId: string, transferId: string, snapshot: Snapshot): boolean {
    const lease = this.owner(deviceId, transferId);
    let login: ReturnType<typeof this.capture>;
    try {
      login = this.capture(snapshot.state, snapshot.visitedOrigins);
      this.logins.remember(this.site, login);
    } finally {
      lease.completing = false;
    }
    this.closeDisplay();
    return login !== undefined;
  }

  closeDisplay() {
    this.answered = true;
    this.capture();
    if (this.lease) this.lease.transfers.closeScreencast(this.lease.transferId);
  }

  resume() {
    this.closeDisplay();
    this.resumed.resolve(this.lease?.serving);
  }

  cancel() {
    this.closeDisplay();
    this.resumed.reject(new Error('Browser wait interrupted'));
  }
}

export function registerBrowserTakeoverMethods(router: MethodRouter, runs: () => RunService, transfers: TransferRegistry) {
  const requireDesktop = ({ device }: MethodContext) => {
    if (device.type !== 'desktop') throw new RpcFailure(RpcErrorCode.invalidRequest, 'Browser takeover requires a paired desktop');
  };
  const finished = (conversationId: string) => {
    rejectReservedConversationId(conversationId);
    requireFinishedFileOps(runs().store, conversationId);
  };
  router.guard('browser.takeover.open', ({ conversationId }) => finished(conversationId));
  router.guard('browser.takeover.input', ({ conversationId }) => finished(conversationId));
  router.guard('browser.takeover.done', ({ conversationId }) => finished(conversationId));
  router.register('browser.takeover.open', ({ conversationId }, context) => {
    requireDesktop(context);
    return runs().displayedBrowser(conversationId).open(context.device.deviceId, transfers);
  });
  router.registerPrepared('browser.takeover.input', async ({ conversationId, transferId, input }, context) => {
    requireDesktop(context);
    return runs().displayedBrowser(conversationId).input(context.device.deviceId, transferId, input);
  }, ({ conversationId }, context) => {
    requireDesktop(context);
    finished(conversationId);
    return { ok: true };
  });
  router.register('browser.takeover.cancel', ({ transferId }, context) => {
    requireDesktop(context);
    transfers.cancelScreencast(context.device.deviceId, transferId);
    return { ok: true };
  });
  router.registerPrepared('browser.takeover.done', async ({ conversationId, transferId }, context) => {
    requireDesktop(context);
    return runs().displayedBrowser(conversationId).snapshot(context.device.deviceId, transferId);
  }, ({ conversationId, transferId }, context, snapshot) => {
    requireDesktop(context);
    finished(conversationId);
    runs().completeBrowser(conversationId, context.device.deviceId, transferId, snapshot);
    return { ok: true };
  });
}
