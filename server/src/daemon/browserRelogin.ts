import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { RpcErrorCode, type methods } from '@abu/protocol';
import { SIGN_IN_FAILURES, SIGN_IN_OPEN_TOOL, signInToolUseIds, WORKER_ERROR_CODES, type DaemonMethod } from '@abu/protocol/worker';
import { canonicalize } from 'json-canonicalize';
import { normalizeBrowserOrigin } from '@/core/permissions/browserToolPolicy';
import type { z } from 'zod';
import { BROWSER_LOGIN_ENVIRONMENT_PREFIX, environmentLimits, type EnvHandle } from '../env/driver';
import { takeEgressDomains } from '../env/egressProxy';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import type { MethodContext, MethodRouter } from '../link/session';
import type { TransferRegistry } from '../link/transfers';
import { fatal, type Store } from '../store/store';
import { loginSite, type BrowserLogins } from './browserLogins';
import { BrowserPipe } from './browserPipe';
import { BrowserTakeover, TaskBrowserLogins } from './browserTakeover';
import { PROBE_TIMEOUT_MS } from './connectors';
import { answerFileRequest } from './envFiles';
import type { ConnectorDriver, SelectConnectorDriver } from './runConnectors';
import type { WorkerSettings } from './runs';
import { spawnWorker, WorkerRequestFailure, type WorkerProcess } from './workerProcess';

// 「重新登录」 (PRD S19, task brief §6.12): the person signs in again to a site of the saved logins in a cloud browser
// that belongs to no task. The browser runs in an environment of its own, made from the task image and removed when
// the sign-in ends; a worker that runs no task drives it. The screen, the input checks and the saving are the ones of
// a task's takeover (`BrowserTakeover`), and only this site's entry is written. One sign-in browser is open at a
// time: it holds the memory of a running task.

/** How long the computer has to start showing the screen it asked for. */
export const SIGN_IN_CONNECT_MS = 60_000;
/** How long a sign-in browser lives at most, from the moment it was asked for. */
export const SIGN_IN_SESSION_MS = 15 * 60_000;
/** How long the browser has to close once the sign-in was saved. */
export const SIGN_IN_CLOSE_MS = 30_000;
/**
 * How long a request for the next browser waits for the environment of the last one beyond its closing. A removal
 * that takes longer goes on and keeps its place; only a removal that fails stops the daemon.
 */
export const SIGN_IN_REMOVE_MS = 60_000;

type Input = z.output<(typeof methods)['browserLogins.relogin.input']['params']>['input'];
type Snapshot = Awaited<ReturnType<BrowserTakeover['snapshot']>>;

/** A place among the sign-in browsers and the memory for one, held from the request's preparation. */
export interface SignInAdmission {
  /**
   * Hands the memory and what is left of the request's time to the browser: `expired` runs when that time is over,
   * and `release` gives the memory back once the browser's environment is gone.
   */
  take(expired: () => void): { release: () => void; lifetime: ReturnType<typeof setTimeout>; disconnected: AbortSignal };
  /** Gives the place and the memory back when no browser took them. */
  releaseUnused(): void;
}

const busy = (message: string) => new RetryableRpcFailure(RpcErrorCode.requestConflict, message);

export interface BrowserReloginOptions {
  store: Store;
  logins: BrowserLogins;
  /** The driver of the browser's environment, chosen as a connector probe chooses it. */
  select: SelectConnectorDriver;
  imageVersion: string;
  totalMemoryBytes: number;
  workerPath: string;
  resourceDir: string;
  /** What the paired desktops synced: the language and the website permissions the browser keeps to. */
  settings: () => WorkerSettings | undefined;
  /** Admits an environment beside the running tasks (`RunService.admitEnvironment`); `signal` gives the request up. */
  admit: (signal: AbortSignal) => Promise<(() => void) | undefined>;
}

interface Session {
  /** The id of the browser's environment and of the worker's session. */
  id: string;
  site: string;
  transferId: string;
  takeover: BrowserTakeover;
  logins: TaskBrowserLogins;
  /** Stops the environment while it is still being made. */
  abort: AbortController;
  /** The worker, once its page waits for the person; nothing when the browser ended before that. */
  page: ReturnType<typeof Promise.withResolvers<WorkerProcess | undefined>>;
  worker?: WorkerProcess;
  pipe?: BrowserPipe;
  timers: Set<ReturnType<typeof setTimeout>>;
  /** Ends the browser unless the desktop connects the screen in time. */
  connect?: ReturnType<typeof setTimeout>;
  /** What the worker looks up before it opens the entry's address on a site whose pages ask first. */
  openApproval: string;
  /** The worker began, and finished, opening the page. */
  began: boolean;
  opened: boolean;
  /** The call under which the page waits for the person, once it does. */
  waiting?: string;
  /** `done` is writing the sign-in; the screen it closes does not end the browser as a cancellation. */
  completing: boolean;
  saved: boolean;
  ended: boolean;
  /** The environment could not be removed: its place and its memory stay taken. */
  unremoved: boolean;
  /** The site's entry was cleared while the browser was open. */
  cleared: boolean;
  /** Settles once the worker has exited and the environment is removed. */
  running: Promise<void>;
}

const closed = () => new Error('The sign-in browser was closed');

const SIGN_IN_REFUSALS = new Map<string, string>(
  Object.values(SIGN_IN_FAILURES).map(kind => [`worker.browser.signIn was refused: ${kind}`, kind]));

/** What the server log says of a failed sign-in: a kind its worker named, else the type of the error. */
function failureKind(failure: unknown): string {
  if (!(failure instanceof Error)) return typeof failure;
  return SIGN_IN_REFUSALS.get(failure.message) ?? failure.name;
}

function refuse(method: string): never {
  throw new WorkerRequestFailure(WORKER_ERROR_CODES.requestDenied, `A sign-in browser makes no ${method} request`);
}

/**
 * Removes the environments of sign-in browsers an earlier daemon left behind, and their directories. Each belongs to
 * one sign-in, and a daemon that starts has none.
 */
export async function removeLeftoverSignInBrowsers(dataDir: string, select: SelectConnectorDriver, log: (line: string) => void): Promise<void> {
  const end = performance.now() + PROBE_TIMEOUT_MS;
  const driver = await select(AbortSignal.timeout(PROBE_TIMEOUT_MS), () => Math.max(0, Math.ceil(end - performance.now())), dataDir);
  if (!driver) throw new Error('The environment driver did not answer, so leftover sign-in browsers remain');
  for (const id of await driver.listEnvironments(dataDir, BROWSER_LOGIN_ENVIRONMENT_PREFIX)) {
    await driver.remove(id);
    log(`[browser-login] removed sign-in browser ${id}, left by an earlier daemon`);
  }
  for (const base of driver.probeDirectories(dataDir)) {
    if (!existsSync(base)) continue;
    for (const name of await readdir(base)) {
      if (name.startsWith(BROWSER_LOGIN_ENVIRONMENT_PREFIX)) await driver.removeProbeDirectory(base, name);
    }
  }
}

export class BrowserRelogin {
  private readonly options: BrowserReloginOptions;
  private session?: Session;
  /** A request holds the place between its preparation and its transaction. */
  private admitting = false;
  /** The requests that have no browser yet; closing every browser ends them as well. */
  private readonly requests = new Set<AbortController>();
  /** No browser opens: the server stops, or the connection service address changes. */
  private closed = false;

  constructor(options: BrowserReloginOptions) { this.options = options; }

  /** Whether a sign-in browser is open or closing. */
  get active(): boolean { return this.session !== undefined; }

  /** Only a site the list holds is opened, at an address the server derives from its entry. */
  private target(site: string) {
    const url = this.options.logins.signInUrl(site);
    if (!url) throw new RpcFailure(RpcErrorCode.notFound, 'The saved logins hold no such site');
    const settings = this.options.settings()?.settings;
    const permissions = settings?.browserPermissionConfigV2;
    if (!settings || !permissions) throw new RpcFailure(RpcErrorCode.invalidRequest, 'No desktop has synced its website permissions to this server');
    return { url, settings: { language: settings.language, browserPermissionConfigV2: permissions } };
  }

  /**
   * Waits for the place of a browser that was closed, or that saved its sign-in and is closing: it gives the place
   * once its environment is gone. The wait has an end, and an environment that could not be removed keeps its place.
   */
  private async place(given: Promise<never>): Promise<void> {
    for (let session = this.session; session && (session.ended || session.saved); session = this.session) {
      if (session.unremoved) throw busy('The environment of the last sign-in browser is still there');
      const late = Promise.withResolvers<'late'>();
      const limit = setTimeout(() => late.resolve('late'), SIGN_IN_CLOSE_MS + SIGN_IN_REMOVE_MS);
      try {
        const waited = await Promise.race([Promise.allSettled([session.running]), late.promise, given]);
        if (waited === 'late') throw busy('The last sign-in browser is still closing');
      } finally {
        clearTimeout(limit);
      }
    }
  }

  /**
   * Takes the one place among the sign-in browsers and the memory for a browser on `site`. The longest life of the
   * browser counts from here, the waiting included: a request that is not answered within it is given up. So is a
   * request whose desktop lost its connection (`disconnected`), and every request when the server closes its sign-in
   * browsers. A request that is given up is answered at once and holds nothing.
   */
  async admit(site: string, disconnected: AbortSignal): Promise<SignInAdmission> {
    if (this.closed) throw busy('The server is closing its sign-in browsers');
    const request = new AbortController();
    const given = Promise.withResolvers<never>();
    // A request that ended otherwise leaves this rejection unread.
    given.promise.then(undefined, () => {});
    request.signal.addEventListener('abort', () => given.reject(request.signal.reason), { once: true });
    let expired = () => request.abort(busy('The server did not answer in time whether it has room for a sign-in browser'));
    const lifetime = setTimeout(() => expired(), SIGN_IN_SESSION_MS);
    const disconnect = () => request.abort(busy('The computer that asked for the sign-in browser lost its connection'));
    disconnected.addEventListener('abort', disconnect, { once: true });
    if (disconnected.aborted) disconnect();
    this.requests.add(request);
    let admitted = false;
    try {
      request.signal.throwIfAborted();
      await this.place(given.promise);
      request.signal.throwIfAborted();
      if (this.session || this.admitting) throw new RetryableRpcFailure(RpcErrorCode.alreadyHandled, 'Another sign-in browser is open');
      this.target(site);
      this.admitting = true;
      let release: (() => void) | undefined;
      try {
        const granted = await this.options.admit(request.signal);
        if (granted && request.signal.aborted) {
          granted();
          throw request.signal.reason;
        }
        release = granted;
      } finally {
        if (!release) this.admitting = false;
      }
      if (!release) throw busy('The server has no memory for a sign-in browser now');
      const held = release;
      let taken = false;
      const settle = () => {
        taken = true;
        this.admitting = false;
        this.requests.delete(request);
        disconnected.removeEventListener('abort', disconnect);
      };
      // Given up between the preparation and the transaction: the place goes back.
      request.signal.addEventListener('abort', () => {
        if (taken) return;
        settle();
        clearTimeout(lifetime);
        held();
      }, { once: true });
      admitted = true;
      return {
        take: (onExpired) => {
          if (taken) throw request.signal.aborted ? request.signal.reason : new Error('The sign-in admission was already used');
          settle();
          expired = onExpired;
          return { release: held, lifetime, disconnected };
        },
        releaseUnused: () => {
          if (taken) return;
          settle();
          clearTimeout(lifetime);
          held();
        },
      };
    } finally {
      if (!admitted) {
        clearTimeout(lifetime);
        this.requests.delete(request);
        disconnected.removeEventListener('abort', disconnect);
      }
    }
  }

  /** Offers the screen of a new browser on `site` to the desktop that asked; the browser starts behind the offer. */
  open(deviceId: string, site: string, transfers: TransferRegistry, admission: SignInAdmission) {
    if (this.session) throw new RetryableRpcFailure(RpcErrorCode.alreadyHandled, 'Another sign-in browser is open');
    const { url, settings } = this.target(site);
    const { release, lifetime, disconnected } = admission.take(() => this.end(session));
    const id = BROWSER_LOGIN_ENVIRONMENT_PREFIX + randomUUID();
    const page = Promise.withResolvers<WorkerProcess | undefined>();
    const logins = new TaskBrowserLogins(this.options.logins);
    const timers = new Set<ReturnType<typeof setTimeout>>([lifetime]);
    // Bound to the entry as it is now: the sign-in is written only over the version this browser was opened for.
    const ids = signInToolUseIds(id);
    const takeover = new BrowserTakeover(ids.open, site, {
      running: () => session.worker?.running() === true,
      request: async (method, params) => {
        // The first request comes when the desktop has connected the screen.
        clearTimeout(session.connect);
        const worker = await page.promise;
        if (!worker) throw closed();
        // The page waits under the call that handed it over.
        return worker.request(method, { ...params, toolUseId: session.waiting });
      },
    }, logins, true);
    const header = takeover.open(deviceId, transfers);
    const opened = normalizeBrowserOrigin(url);
    const session: Session = {
      id, site, transferId: header.transferId, takeover, logins, abort: new AbortController(), page, timers,
      // The approval `authorizeCall` looks up for opening exactly this address, on a site whose pages ask first.
      openApproval: ids.open + ':' + createHash('sha256').update(canonicalize({
        name: SIGN_IN_OPEN_TOOL, input: { url }, origin: opened, targetOrigin: opened, origins: {}, files: [],
      })).digest('hex'),
      began: false, opened: false, completing: false, saved: false, ended: false, unremoved: false, cleared: false,
      running: Promise.resolve(),
    };
    this.session = session;
    session.connect = setTimeout(() => this.end(session), SIGN_IN_CONNECT_MS);
    timers.add(session.connect);
    // The desktop's control connection ended, whether or not it had connected the screen.
    const disconnect = () => this.end(session);
    disconnected.addEventListener('abort', disconnect, { once: true });
    if (disconnected.aborted) disconnect();
    // The screen ends when the desktop closes it, loses its connection or is removed, and when the offer is withdrawn.
    transfers.screencastEnded(header.transferId).addEventListener('abort', () => {
      if (!session.completing && !session.saved) this.end(session);
    }, { once: true });
    // The environment is made after the request's transaction.
    session.running = Promise.resolve().then(() => this.run(session, url, settings)).then(() => {
      // The environment is gone, however long that took: its place and its memory are free.
      disconnected.removeEventListener('abort', disconnect);
      takeEgressDomains(session.id);
      release();
      if (this.session === session) this.session = undefined;
    }, (error: unknown) => {
      // The environment could not be removed. It still holds its memory, so its place is kept.
      session.unremoved = true;
      throw error;
    });
    // An environment that could not be removed is a fatal error of the daemon; the next start removes what it left.
    session.running.then(undefined, fatal);
    return header;
  }

  private owned(transferId: string): Session {
    const session = this.session;
    if (!session || session.transferId !== transferId || session.ended) {
      throw new RpcFailure(RpcErrorCode.notFound, 'No sign-in browser shows this screen');
    }
    return session;
  }

  input(deviceId: string, transferId: string, input: Input): Promise<void> {
    return this.owned(transferId).takeover.input(deviceId, transferId, input);
  }

  /** Reads the signed-in page. A browser that ended meanwhile, as one whose site was cleared, has no screen to finish. */
  async snapshot(deviceId: string, transferId: string): Promise<Snapshot> {
    const session = this.owned(transferId);
    try {
      return await session.takeover.snapshot(deviceId, transferId);
    } catch (error) {
      if (session.cleared) throw new RpcFailure(RpcErrorCode.notFound, 'The saved logins no longer hold this site');
      if (session.ended) throw new RpcFailure(RpcErrorCode.notFound, 'No sign-in browser shows this screen');
      throw error;
    }
  }

  /** Writes the sign-in to the site's entry and lets the browser close. Runs in the request's transaction. */
  complete(deviceId: string, transferId: string, snapshot: Snapshot): void {
    const session = this.owned(transferId);
    session.completing = true;
    try {
      session.saved = session.takeover.save(deviceId, transferId, snapshot);
    } finally {
      session.completing = false;
    }
    if (!session.saved) {
      // The entry left the list while the person signed in: there is nothing to write the sign-in back to.
      this.end(session);
      throw new RpcFailure(RpcErrorCode.notFound, 'The saved logins no longer hold this site');
    }
    session.takeover.resume();
    session.timers.add(setTimeout(() => this.end(session), SIGN_IN_CLOSE_MS));
  }

  /** The site left the list: a browser that signs in to it closes without saving. */
  siteCleared(site: string): void {
    const session = this.session;
    if (session?.site !== site) return;
    session.cleared = true;
    this.end(session);
  }

  /**
   * Closes the open browser and answers every request that has none yet, at once; from here on no browser opens
   * until `resume`. The returned promise waits until the environment of the closed browser is gone.
   */
  suspend(): Promise<void> {
    this.closed = true;
    for (const request of [...this.requests]) request.abort(busy('The server is closing its sign-in browsers'));
    const session = this.session;
    if (!session) return Promise.resolve();
    this.end(session);
    return Promise.allSettled([session.running]).then(() => {});
  }

  /** Browsers open again, after `suspend`. */
  resume(): void {
    this.closed = false;
  }

  /** The server stops: as `suspend`, for good. */
  stop(): Promise<void> {
    return this.suspend();
  }

  /** Ends the browser: its screen is withdrawn, nothing more is saved, the worker is stopped. */
  private end(session: Session): void {
    if (session.ended) return;
    session.ended = true;
    for (const timer of session.timers) clearTimeout(timer);
    session.timers.clear();
    session.abort.abort(closed());
    // A page that waits hears that its wait ended; before that only the screen is withdrawn.
    if (session.waiting !== undefined) session.takeover.cancel();
    else session.takeover.closeDisplay();
    session.page.resolve(undefined);
    void session.worker?.kill();
  }

  /**
   * The browser could not be opened or kept: the kind of failure goes to the server log, and the browser ends. The
   * log gets one of the kinds a worker names, else the type of the error. What an error says and what the worker
   * wrote can quote an address or a page, so neither is written.
   */
  private fail(session: Session, failure: unknown): void {
    if (!session.ended) console.error(`[browser-login] sign-in browser ${session.id} failed: ${failureKind(failure)}`);
    this.end(session);
  }

  /**
   * Makes the environment, runs the sign-in in it and removes it. It rejects only when the environment, or what a
   * failed creation left of it, could not be removed.
   */
  private async run(session: Session, url: string, settings: Record<string, unknown>): Promise<void> {
    const { signal } = session.abort;
    const { dataDir } = this.options.store;
    const deadline = performance.now() + PROBE_TIMEOUT_MS;
    const [selected] = await Promise.allSettled([
      this.options.select(signal, () => Math.max(0, Math.ceil(deadline - performance.now())), dataDir),
    ]);
    if (selected.status === 'rejected') return this.fail(session, selected.reason);
    const driver: ConnectorDriver | null | undefined = selected.value;
    if (!driver) return this.fail(session, new Error('This server runs no task environments'));
    if (signal.aborted) return;
    let entered = false;
    const [kept] = await Promise.allSettled([driver.withProbeDirectories(dataDir, session.id, async () => {
      entered = true;
      const [created] = await Promise.allSettled([driver.create(session.id, {
        workspace: { kind: 'empty', id: session.id }, imageVersion: this.options.imageVersion, imageKind: 'task',
        limits: environmentLimits(this.options.totalMemoryBytes),
      }, signal)]);
      if (created.status === 'rejected') {
        this.fail(session, created.reason);
        // A creation that failed can leave its environment behind, as a container whose removal failed as well.
        if ((await driver.listEnvironments(dataDir, session.id)).includes(session.id)) await driver.remove(session.id);
        return;
      }
      const [signedIn] = await Promise.allSettled([this.signIn(session, created.value, url, settings)]);
      if (signedIn.status === 'rejected') this.fail(session, signedIn.reason);
      else this.end(session);
      await created.value.destroy();
    })]);
    if (kept.status === 'fulfilled') return;
    // The folders could not be made (a full disk): no environment was made, so none is left to remove.
    if (!entered) return this.fail(session, kept.reason);
    throw kept.reason;
  }

  private async signIn(session: Session, env: EnvHandle, url: string, settings: Record<string, unknown>): Promise<void> {
    session.abort.signal.throwIfAborted();
    const worker = spawnWorker({
      workerPath: this.options.workerPath, dataDir: this.options.store.dataDir, resourceDir: this.options.resourceDir,
      handler: {
        request: (method, params) => this.answer(session, env, method, params),
        notify: () => this.end(session),
      },
    });
    session.worker = worker;
    let stopping = false;
    void worker.exited.then(code => {
      if (stopping || session.ended) return;
      console.error(`[browser-login] the worker of sign-in browser ${session.id} exited by itself (${code})`);
    }, (error: unknown) => {
      // The daemon could not answer the worker and stopped it; `kill` below reports the same failure to `run`.
      console.error(`[browser-login] the worker of sign-in browser ${session.id} was stopped: ${failureKind(error)}`);
    });
    try {
      if (session.ended) throw closed();
      // The worker gets no model service: it runs no model.
      await worker.request('worker.settings', { revision: 1, settings: { ...settings, providers: [] } });
      await worker.request('worker.browser.signIn', { sessionId: session.id, url });
    } finally {
      stopping = true;
      session.pipe?.close();
      await worker.kill();
    }
  }

  /** The requests of a sign-in worker: its browser, its page's screen and the one wait for the person. */
  private async answer(session: Session, env: EnvHandle, method: DaemonMethod | string, params: Record<string, unknown>): Promise<unknown> {
    if (session.ended) refuse(method);
    const ids = signInToolUseIds(session.id);
    switch (method) {
      case 'env.cdp': {
        const pipe = session.pipe ??= new BrowserPipe(env.cdp());
        return params.op === 'read' ? pipe.read() : pipe.write(params.data as string);
      }
      case 'env.file':
        return answerFileRequest(env, params);
      case 'browser.login.load':
        // The person signs in anew: no saved sign-in, of this site or another, enters this browser.
        return { site: loginSite(params.url as string) };
      case 'browser.login.refresh':
        // The browser closes with the sign-in it just saved; no other site's entry is touched.
        if (session.saved) {
          session.logins.refresh((params.sites as string[]).filter(site => site === session.site),
            params.state as Parameters<TaskBrowserLogins['refresh']>[1]);
        }
        return { ok: true };
      case 'browser.frame':
        await session.takeover.frame(params.transferId as string, params.data as string);
        return { ok: true };
      case 'approvals.lookup': {
        const id = params.toolUseId as string;
        if (params.device) refuse(method);
        // The call the page waited under is answered once the person's sign-in was saved.
        if (id === ids.open || id === ids.page) return session.saved && session.waiting === id ? { decision: 'allow' } : null;
        // Pressing 「重新登录」 approves this sign-in's two calls and nothing else: opening the entry's address, and,
        // once that page is open and has not been handed over, handing it to the person.
        if (id === session.openApproval && !session.opened) return { decision: 'allow' };
        if (session.opened && session.waiting === undefined && id.startsWith(ids.page + ':')
          && /^[0-9a-f]{64}$/.test(id.slice(ids.page.length + 1))) return { decision: 'allow' };
        return refuse(method);
      }
      case 'ops.lookup':
        // The entry's address is opened once, by this worker.
        if (params.toolUseId !== ids.open || params.toolName !== SIGN_IN_OPEN_TOOL) refuse(method);
        return null;
      case 'ops.begin':
        if (params.toolUseId !== ids.open || params.toolName !== SIGN_IN_OPEN_TOOL || session.began) refuse(method);
        session.began = true;
        return { kind: 'execute', opId: session.id };
      case 'ops.complete':
        if (params.opId !== session.id || !session.began) refuse(method);
        session.opened = true;
        return { ok: true };
      case 'wait.enter': {
        const browser = params.kind === 'login' || params.kind === 'verification' || params.kind === 'payment';
        // The page is handed over once: while it opens, or by the second call after it opened.
        if (!browser || session.waiting !== undefined || params.toolUseId !== (session.opened ? ids.page : ids.open)) refuse(method);
        session.waiting = params.toolUseId as string;
        session.page.resolve(session.worker!);
        await session.takeover.continuation;
        return { ok: true };
      }
      default:
        return refuse(method);
    }
  }
}

/** The session methods of 「重新登录」. `browser.takeover.cancel` withdraws its screen, which closes the browser. */
export function registerBrowserReloginMethods(router: MethodRouter, relogin: BrowserRelogin, transfers: TransferRegistry): void {
  const requireDesktop = ({ device }: MethodContext) => {
    if (device.type !== 'desktop') throw new RpcFailure(RpcErrorCode.invalidRequest, 'Signing in again requires a paired desktop');
    return device.deviceId;
  };
  router.registerPrepared('browserLogins.relogin.open', async ({ site }, context) => {
    requireDesktop(context);
    const admission = await relogin.admit(site, context.session.ended);
    if (!context.afterTransaction) {
      admission.releaseUnused();
      throw new Error('A sign-in browser is admitted within a request');
    }
    context.afterTransaction(() => admission.releaseUnused());
    return admission;
  }, ({ site }, context, admission) => relogin.open(requireDesktop(context), site, transfers, admission));
  router.registerPrepared('browserLogins.relogin.input', async ({ transferId, input }, context) => {
    await relogin.input(requireDesktop(context), transferId, input);
  }, (_params, context) => {
    requireDesktop(context);
    return { ok: true as const };
  });
  router.registerPrepared('browserLogins.relogin.done', async ({ transferId }, context) =>
    relogin.snapshot(requireDesktop(context), transferId),
  ({ transferId }, context, snapshot) => {
    relogin.complete(requireDesktop(context), transferId, snapshot);
    return { ok: true as const };
  });
}
