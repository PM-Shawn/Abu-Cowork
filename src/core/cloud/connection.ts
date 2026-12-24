/**
 * The desktop's one connection to its cloud server: reads the paired server's record at start,
 * pairs with a code, keeps the session connected (reconnecting while the server is offline),
 * and lets the settings page list, rename and remove devices. Views read it through
 * `useCloudConnection` (`src/hooks/useCloudConnection.ts`).
 */
import { channelGroup, type CompatibilityResult, type methods, type RpcMethod } from '@abu/protocol';
import type { z } from 'zod';
import { lineOf, sameLine, type DataLine } from './dataLine';
import { watchRemoteControl } from './remoteControl';
import { watchConversationMirrors } from './conversationMirror';
import type { AutomationSession } from './scheduleLocation';
import { APP_VERSION } from '@/utils/version';
import { startRound } from './operationRounds';
import { savePausedInputs } from './opRunner';
import { forgetSentToServer, localConversationId } from './handoffStore';
import { localIdForCloud, useCloudTaskStore } from '@/stores/cloudTaskStore';
import { forgetServerConversations } from './serverStartedRecord';
import { getPlatform } from '@/utils/platform';
import {
  CloudHostError,
  forgetPairedServer,
  ipcTransport,
  isConnectionLoss,
  loadPairedServer,
  localCursorStorage,
  registerServer,
  showCloudDiskFull,
  showCloudNoModelConfigured,
} from './bridge';
import {
  CLOSE_NOT_PAIRED,
  CLOSE_REMOVED,
  CloudClient,
  CloudDataChangedError,
  CloudDisconnectedError,
  type CallOptions,
  type CloudEvent,
  type CloudTransport,
  type CursorStorage,
  type PairedServer,
} from './client';
import {
  OFFICIAL_ZONES,
  parseAddress,
  parsePairingCode,
  type OfficialZones,
} from './pairing';

export type CloudStatus =
  | 'loading'
  | 'unpaired'
  | 'connecting'
  | 'failed'
  | 'connected'
  /** The server cannot be reached; the connection is tried again on a schedule. */
  | 'offline'
  /** 「云端需要更新」 */
  | 'serverTooOld'
  /** The server needs a newer desktop app. */
  | 'clientTooOld';

export interface CloudSnapshot {
  status: CloudStatus;
  /** Last hello for this pairing, retained while the connection is down. */
  dataEpoch?: string;
  reason?: string;
  server: PairedServer | null;
  /** Grows whenever lists read earlier may be out of date (a new connection, a reset). */
  revision: number;
}

export type PairOutcome =
  | { kind: 'routeUnavailable' }
  | { kind: 'failed'; reason: string }
  | { kind: 'paired' }
  | { kind: 'invalidCode' }
  | { kind: 'invalidAddress' }
  | { kind: 'expired' }
  | { kind: 'offline' }
  | { kind: 'serverTooOld' }
  | { kind: 'clientTooOld' };

export type DeviceItem = z.output<(typeof methods)['devices.list']['result']>['items'][number];
export type BrowserLoginItem = z.output<(typeof methods)['browserLogins.list']['result']>['items'][number];
export type BrowserTakeoverOffer = z.output<(typeof methods)['browser.takeover.open']['result']>;
export type BrowserTakeoverInput = z.input<(typeof methods)['browser.takeover.input']['params']>['input'];

/** Abu's own connection domains for the two gate groups; empty until the project registers them. */
export { OFFICIAL_ZONES };

/** Waits between attempts while the server is offline: 1 s, 2 s, 5 s, 10 s, then every 30 s. */
export const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;

export interface CloudConnectionDeps {
  onConnected?(client: CloudClient, server: PairedServer): () => void;
  register: typeof registerServer;
  loadServer(): Promise<PairedServer | null>;
  forgetServer(): Promise<null>;
  transport: CloudTransport;
  cursor(serverId: string): CursorStorage;
  zones: OfficialZones;
  appVersion: string;
  platform(): 'darwin' | 'win32' | 'linux';
  newRequestId(): string;
}

type Platform = ReturnType<CloudConnectionDeps['platform']>;

const compatibilityStatus: Record<Exclude<CompatibilityResult, 'ok'>, CloudStatus> = {
  serverTooOld: 'serverTooOld',
  clientTooOld: 'clientTooOld',
};

const RUN_STARTS: ReadonlySet<string> = new Set(['tasks.create', 'tasks.send', 'goals.set', 'goals.resume', 'schedules.upsert', 'schedules.adopt']);

/** The request can start a run, or names the team later runs work with. */
function preparesRun(method: string, params: unknown): boolean {
  if (method === 'tasks.configure') return !!(params as z.input<(typeof methods)['tasks.configure']['params']>).teamId;
  if (method !== 'tasks.queue') return RUN_STARTS.has(method);
  const { action } = (params as z.input<(typeof methods)['tasks.queue']['params']>).change;
  return action === 'resume' || action === 'restore';
}

export class CloudConnection {
  private snapshot: CloudSnapshot = { status: 'loading', server: null, revision: 0 };
  private readonly deps: CloudConnectionDeps;
  private readonly listeners = new Set<() => void>();
  private readonly eventListeners = new Set<(event: CloudEvent) => void>();
  private readonly outputListeners = new Set<(event: CloudEvent) => void>();
  private client: CloudClient | null = null;
  private automations: (AutomationSession & { capabilities: readonly string[] }) | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The latest call of `open`, from its start until the connection is subscribed. */
  private attempt: Promise<void> = Promise.resolve();
  private attempts = 0;
  private started = false;

  constructor(deps: CloudConnectionDeps) {
    this.deps = deps;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): CloudSnapshot => this.snapshot;

  get retrying(): boolean {
    return this.snapshot.status === 'offline' || (this.snapshot.status === 'connecting' && this.attempts > 0);
  }

  /** Receives the server's events while connected (W8 and later read conversations from them). */
  onEvent(listener: (event: CloudEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onOutput(listener: (event: CloudEvent) => void): () => void {
    this.outputListeners.add(listener);
    return () => this.outputListeners.delete(listener);
  }

  private update(patch: Partial<CloudSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  private bumpRevision(): void {
    this.update({ revision: this.snapshot.revision + 1 });
  }

  /** Reads the paired server once and connects to it. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const server = await this.deps.loadServer();
    if (!server) {
      this.update({ status: 'unpaired', server: null });
      return;
    }
    this.update({ server });
    const completed = this.deps.onConnected && import('./handoff').then(module => module.resumeCompletedHandoffs());
    await Promise.all([completed, this.connect()]);
  }

  /** Connects now; while offline this also cuts the wait before the next attempt. */
  connect(): Promise<void> {
    if (this.client && (this.client.state === 'connecting' || this.client.state === 'connected')) return Promise.resolve();
    this.attempt = this.open();
    return this.attempt;
  }

  /**
   * For an action the user started: resolves once the attempt to connect that is under way has
   * connected or failed, at once when none is. The server counts this computer as online before the
   * attempt has finished greeting it, so an action started then waits for the greeting. A fault of
   * the attempt rejects.
   */
  async whenAttemptEnds(): Promise<void> {
    let stop = (): void => {};
    const ended = new Promise<void>(resolve => {
      const check = () => { if (this.snapshot.status !== 'connecting') resolve(); };
      stop = this.subscribe(check);
      check();
    });
    try {
      await Promise.race([ended, this.attempt.then(() => ended)]);
    } finally {
      stop();
    }
  }

  private async open(): Promise<void> {
    const server = this.snapshot.server;
    if (!server) throw new Error('No paired cloud server');
    this.clearRetry();
    const client = new CloudClient({
      transport: this.deps.transport,
      server,
      appVersion: this.deps.appVersion,
      platform: this.deps.platform(),
      cursor: this.deps.cursor(server.serverId),
      onReset: () => this.bumpRevision(),
      onDiskFull: showCloudDiskFull,
      onNoModelConfigured: showCloudNoModelConfigured,
    });
    this.client = client;
    this.update({ status: 'connecting', reason: undefined });
    let state;
    try {
      state = await client.connect();
    } catch (error) {
      if (error instanceof CloudHostError && !isConnectionLoss(error) && error.code !== 'invalid') {
        console.error('[cloud] connecting to the server failed:', error);
        if (this.client === client) this.update({ status: 'failed', reason: error.message });
        return;
      }
      if (!isConnectionLoss(error)) throw error;
      if (this.client === client) this.ended(client);
      return;
    }
    if (this.client !== client) return;
    if (state === 'incompatible') {
      this.update({ status: compatibilityStatus[client.incompatibility!] });
      return;
    }
    this.attempts = 0;
    const stopDevice = this.deps.onConnected?.(client, server);
    client.onStateChange((next) => {
      if (next === 'disconnected') stopDevice?.();
      if (next === 'disconnected' && this.client === client) this.ended(client);
    });
    if (client.hello) {
      const call: CloudClient['call'] = async (method, params, options) => {
        if (preparesRun(method, params)) await this.prepareRuns();
        return client.call(method, params, options);
      };
      this.automations = { serverId: server.serverId, call, capabilities: client.hello.capabilities };
    }
    this.update({ status: 'connected', revision: this.snapshot.revision + 1, dataEpoch: client.hello!.dataEpoch });
    try {
      await client.subscribe(null, (event) => {
        if (this.client !== client) return;
        if (event.type === 'conversation.output') {
          for (const listener of this.outputListeners) listener(event);
          return;
        }
        if (event.type === 'handoff.ready' && this.deps.onConnected) {
          void import('./handoff').then(({ receiveHandoffReady }) => receiveHandoffReady(event.payload));
        }
        if (event.type === 'handoff.pendingChanged' && this.deps.onConnected &&
            (event.payload as { deviceId: string }).deviceId === server.deviceId) {
          void import('./handoff').then(({ resumePendingHandoffs }) => resumePendingHandoffs());
        }
        if ((event.type === 'conversation.lines' || event.type === 'conversation.mirrorChanged') && this.deps.onConnected) {
          void import('./handoff').then(({ followConversationLines }) => followConversationLines(server.serverId, event));
        }
        for (const listener of this.eventListeners) listener(event);
      });
      if (this.deps.onConnected) await (await import('./handoff')).resumePendingHandoffs();
    } catch (error) {
      // The state listener above already handles a connection that ended meanwhile.
      if (!isConnectionLoss(error)) throw error;
    }
  }

  /** The connection ended without being asked to. */
  private ended(client: CloudClient): void {
    if (client.closeCode === CLOSE_REMOVED || client.closeCode === CLOSE_NOT_PAIRED) {
      // This computer was removed: it can only connect again after pairing again.
      void this.forgetLocally();
      return;
    }
    this.update({ status: 'offline' });
    const delay = RECONNECT_DELAYS_MS[Math.min(this.attempts, RECONNECT_DELAYS_MS.length - 1)];
    this.attempts += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private async forgetLocally(): Promise<void> {
    this.clearRetry();
    const client = this.client;
    const serverId = this.snapshot.server?.serverId;
    this.client = null;
    client?.close();
    await this.deps.forgetServer();
    // An unpaired computer takes nothing back from that server, and its conversations are no longer cloud tasks here.
    if (serverId !== undefined) forgetSentToServer(serverId);
    forgetServerConversations();
    this.attempts = 0;
    this.update({ status: 'unpaired', server: null, dataEpoch: undefined });
  }

  /** Pairs with the code shown on the server; `ownAddress` is the 「使用自己的地址」 field. */
  async pair(codeText: string, ownAddress: string | null): Promise<PairOutcome> {
    const code = parsePairingCode(codeText);
    if (!code) return { kind: 'invalidCode' };
    if (ownAddress !== null && !parseAddress(ownAddress)) return { kind: 'invalidAddress' };
    if (ownAddress === null && !this.deps.zones[channelGroup(code.channel)]) {
      return { kind: 'routeUnavailable' };
    }
    const result = await this.deps.register(codeText, ownAddress);
    if (result.kind !== 'paired') return { kind: result.kind };
    const { server } = result;
    this.clearRetry();
    this.client?.close();
    this.client = null;
    this.attempts = 0;
    this.update({ server, dataEpoch: undefined });
    if (result.compatibility !== 'ok') {
      this.update({ status: compatibilityStatus[result.compatibility] });
      return { kind: result.compatibility };
    }
    await this.connect();
    const { status } = this.snapshot;
    if (status === 'failed') return { kind: 'failed', reason: this.snapshot.reason! };
    if (status === 'connected') return { kind: 'paired' };
    if (status === 'clientTooOld' || status === 'serverTooOld') return { kind: status };
    return { kind: 'offline' };
  }

  private connected(): CloudClient {
    const client = this.client;
    if (!client || client.state !== 'connected') throw new CloudDisconnectedError();
    return client;
  }

  private readonly restoredStops = new Set<string>();
  private readonly runPreparations = new Set<() => Promise<void>>();

  /**
   * `prepare` runs before each request of this computer that can start a run or names a team, so
   * the server has what this computer sent for it.
   */
  beforeRuns(prepare: () => Promise<void>): () => void {
    this.runPreparations.add(prepare);
    return () => { this.runPreparations.delete(prepare); };
  }

  async prepareRuns(): Promise<void> {
    await Promise.all([...this.runPreparations].map(prepare => prepare()));
  }

  /** The server data this computer reads from now. Take it where the data is read, and keep it with that data. */
  currentLine(): DataLine {
    const line = lineOf(this.snapshot);
    if (!line) throw new CloudDisconnectedError();
    return line;
  }

  /** The connection while it serves the data of `line`; a request about other data does not leave this computer. */
  private connectedTo(line: DataLine): CloudClient {
    const client = this.connected();
    const { serverId, deviceId } = this.snapshot.server!;
    if (!sameLine(line, { serverId, deviceId, dataEpoch: client.hello!.dataEpoch })) throw new CloudDataChangedError();
    return client;
  }

  /** Requests about the server data of `line`, the one the caller read what it asks for from. */
  on(line: DataLine): Pick<CloudClient, 'call' | 'prepareCall'> {
    return {
      call: (method, params, options) => this.request(line, method, params, options),
      prepareCall: (method, params) => this.connectedTo(line).prepareCall(method, params),
    };
  }

  private async request<M extends RpcMethod>(line: DataLine, method: M, params: z.input<(typeof methods)[M]['params']>,
    options?: CallOptions): Promise<z.output<(typeof methods)[M]['result']>> {
    const client = this.connectedTo(line);
    if (this.runPreparations.size && preparesRun(method, params)) {
      await this.prepareRuns();
      // The caller checked what it asks for against the connection of that moment.
      if (this.connectedTo(line) !== client) throw new CloudDisconnectedError();
    }
    const origin = (method === 'tasks.stop' || method === 'goals.pause') && params && 'conversationId' in params && typeof params.conversationId === 'string'
      ? { serverId: line.serverId, deviceId: line.deviceId, dataEpoch: line.dataEpoch, conversationId: params.conversationId }
      : undefined;
    const localId = origin
      ? localIdForCloud(useCloudTaskStore.getState().links, origin.conversationId, line.serverId) ?? localConversationId(origin.conversationId, line.serverId)
      : undefined;
    const stopKey = localId && params && 'clientRequestId' in params
      ? JSON.stringify([origin, localId, params.clientRequestId]) : undefined;
    const result = await client.call(method, params, options);
    if (origin && localId && stopKey && !this.restoredStops.has(stopKey) && 'queuedInputs' in result && Array.isArray(result.queuedInputs)) {
      await savePausedInputs(localId, origin, result.queuedInputs, stopKey);
      this.restoredStops.add(stopKey);
    }
    return result;
  }

  stopViewedTask(line: DataLine, conversationId: string, clientRequestId = this.deps.newRequestId()) {
    return this.on(line).call('tasks.stop', { conversationId, clientRequestId });
  }

  connectionClock() {
    const client = this.client;
    return client?.state === 'connected' && client.hello
      ? { hello: client.hello, correction: client.clockCorrection } : null;
  }

  automationSession = (): (AutomationSession & { capabilities: readonly string[] }) | null =>
    this.snapshot.status === 'connected' && this.client?.state === 'connected' ? this.automations : null;

  async listDevices(line: DataLine): Promise<DeviceItem[]> {
    return (await this.connectedTo(line).call('devices.list', {})).items;
  }

  async renameDevice(line: DataLine, deviceId: string, name: string): Promise<void> {
    await this.connectedTo(line).call('devices.rename', { deviceId, name, clientRequestId: this.deps.newRequestId() });
  }

  /** Removes a device; removing this computer also forgets the server here. */
  async removeDevice(line: DataLine, deviceId: string): Promise<void> {
    const client = this.connectedTo(line);
    const self = deviceId === this.snapshot.server?.deviceId;
    let stop: (() => void) | undefined;
    const forgotten = self && new Promise<void>((resolve) => {
      stop = this.subscribe(() => {
        if (this.snapshot.status === 'unpaired' || this.snapshot.status === 'offline') resolve();
      });
    });
    try {
      await client.call('devices.remove', { deviceId, clientRequestId: this.deps.newRequestId() });
      if (forgotten) {
        await forgotten;
        if (this.snapshot.status === 'offline') await this.forgetLocally();
      }
    } finally { stop?.(); }
  }

  /** Removes every device except this computer. */
  async removeOtherDevices(line: DataLine): Promise<void> {
    await this.connectedTo(line).call('devices.removeOthers', { clientRequestId: this.deps.newRequestId() });
  }

  async listBrowserLogins(line: DataLine): Promise<BrowserLoginItem[]> {
    return (await this.connectedTo(line).call('browserLogins.list', {})).items;
  }

  async deleteBrowserLogin(line: DataLine, site: string): Promise<void> {
    await this.connectedTo(line).call('browserLogins.delete', { site, clientRequestId: this.deps.newRequestId() });
  }

  /** 「重新登录」: the server opens a cloud browser on a site of the saved logins and offers its screen. */
  async openBrowserRelogin(line: DataLine, site: string): Promise<BrowserTakeoverOffer> {
    return this.connectedTo(line).call('browserLogins.relogin.open', { site, clientRequestId: this.deps.newRequestId() });
  }

  async sendBrowserReloginInput(line: DataLine, transferId: string, input: BrowserTakeoverInput): Promise<void> {
    await this.connectedTo(line).call('browserLogins.relogin.input', { transferId, input, clientRequestId: this.deps.newRequestId() });
  }

  /** 「完成了」 of a 「重新登录」 browser: the sign-in is saved to the site's entry and the browser closes. */
  async completeBrowserRelogin(line: DataLine, transferId: string): Promise<void> {
    await this.connectedTo(line).call('browserLogins.relogin.done', { transferId, clientRequestId: this.deps.newRequestId() });
  }

  async openBrowserTakeover(line: DataLine, conversationId: string): Promise<BrowserTakeoverOffer> {
    return this.connectedTo(line).call('browser.takeover.open', {
      conversationId,
      clientRequestId: this.deps.newRequestId(),
    });
  }

  async sendBrowserTakeoverInput(
    line: DataLine,
    conversationId: string,
    transferId: string,
    input: BrowserTakeoverInput,
  ): Promise<void> {
    await this.connectedTo(line).call('browser.takeover.input', {
      conversationId,
      transferId,
      input,
      clientRequestId: this.deps.newRequestId(),
    });
  }

  /**
   * Withdraws a takeover whose screen this computer closed without 「完成了」, so the page can be opened again at once.
   * For a 「重新登录」 browser this closes the browser.
   */
  async cancelBrowserTakeover(line: DataLine, transferId: string): Promise<void> {
    await this.connectedTo(line).call('browser.takeover.cancel', {
      transferId,
      clientRequestId: this.deps.newRequestId(),
    });
  }

  async completeBrowserTakeover(line: DataLine, conversationId: string, transferId: string): Promise<void> {
    await this.connectedTo(line).call('browser.takeover.done', {
      conversationId,
      transferId,
      clientRequestId: this.deps.newRequestId(),
    });
  }

  /** Closes the connection (the app is quitting, or a test ends). */
  stop(): void {
    this.clearRetry();
    const client = this.client;
    this.client = null;
    client?.close();
  }
}

function hostPlatform(): Platform {
  const platform = getPlatform();
  if (platform === 'macos') return 'darwin';
  if (platform === 'windows') return 'win32';
  if (platform === 'linux') return 'linux';
  throw new Error(`Unsupported platform for the cloud: ${platform}`);
}

export const cloudConnection = new CloudConnection({
  onConnected: (client, server) => {
    const stopRemote = watchRemoteControl(client, server.deviceId, server.serverId);
    const controller = new AbortController();
    void watchConversationMirrors(client, server, controller.signal);
    let endRound = () => {};
    // Loaded here because the handlers use this module.
    void import('./operationHandlers').then(({ operationHandlers }) => {
      if (controller.signal.aborted) return;
      endRound = startRound(client, server, {
        onEvent: listener => cloudConnection.onEvent(listener), handlers: operationHandlers, prepareRuns: () => cloudConnection.prepareRuns(),
      });
    });
    return () => { controller.abort(); endRound(); stopRemote(); };
  },
  register: registerServer,
  loadServer: loadPairedServer,
  forgetServer: forgetPairedServer,
  transport: ipcTransport,
  cursor: localCursorStorage,
  zones: OFFICIAL_ZONES,
  appVersion: APP_VERSION,
  platform: hostPlatform,
  newRequestId: () => crypto.randomUUID(),
});
