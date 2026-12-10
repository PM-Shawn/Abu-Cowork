/**
 * The desktop's session with its cloud server (tech plan §8.1): `session.hello`, the version
 * check, JSON-RPC calls and the event subscription over the `abu/1` control stream. The iroh
 * connection itself lives in the main process (`electron/cloud/linkHost.cjs`); this module
 * sees it as a line transport.
 */
import {
  checkCompatibility,
  decodeLine,
  encodeLine,
  methods,
  MIN_SERVER_PROTOCOL,
  PROTOCOL_VERSION,
  RpcErrorCode,
  type CompatibilityResult,
  type RpcMethod,
} from '@abu/protocol';
import type { z } from 'zod';

export type CloudState = 'disconnected' | 'connecting' | 'connected' | 'incompatible';

/** What the desktop keeps after pairing (`cloud/server.json` in the app data folder). */
export interface PairedServer {
  deviceId: string;
  serverId: string;
  serverName: string;
  serverEndpointId: string;
  /** The relay of a self-deployed connection service, from `pair.register`. */
  primaryRelay?: string;
  /** The address the user typed under 「使用自己的地址」; iroh dials it directly. */
  ownAddress?: string;
}

/** One open `abu/1` control stream. */
export interface CloudLink {
  send(line: string): Promise<void>;
  /**
   * The next lines received; once the connection closed, the code the server closed it with
   * (`CloseCode` in `server/src/link/session.ts`), or null when it ended any other way.
   */
  read(): Promise<string[] | { closeCode: number | null }>;
  close(): void;
}

/** Close codes the server uses for a device it no longer accepts. */
export const CLOSE_NOT_PAIRED = 4001;
export const CLOSE_REMOVED = 4002;

export interface CloudTransport {
  open(server: PairedServer): Promise<CloudLink>;
}

/** Where the event position is kept between connections. */
export interface CursorStorage {
  load(): { dataEpoch: string; since: number } | null;
  save(cursor: { dataEpoch: string; since: number }): void;
}

export interface CloudEvent {
  seq: number;
  type: string;
  conversationId?: string;
  payload: unknown;
}

export class CloudRpcError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = 'CloudRpcError';
    this.code = code;
  }
}

export class CloudDisconnectedError extends Error {
  constructor() {
    super('The cloud server connection closed');
    this.name = 'CloudDisconnectedError';
  }
}

type Params<M extends RpcMethod> = z.input<(typeof methods)[M]['params']>;
type Result<M extends RpcMethod> = z.output<(typeof methods)[M]['result']>;
export type HelloResult = Result<'session.hello'>;

/** Subscribes "from now": the server answers a position past its last event with no backlog. */
const FROM_NOW = Number.MAX_SAFE_INTEGER;

export interface CloudClientOptions {
  transport: CloudTransport;
  server: PairedServer;
  appVersion: string;
  platform: Params<'session.hello'>['platform'];
  capabilities?: string[];
  cursor: CursorStorage;
  /**
   * The events this client missed can no longer be replayed (the server's data was replaced, or
   * the gap is older than 7 days): lists shown from earlier reads must be read again.
   */
  onReset: () => void;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class CloudClient {
  state: CloudState = 'disconnected';
  incompatibility: Exclude<CompatibilityResult, 'ok'> | null = null;
  hello: HelloResult | null = null;
  clockCorrection = 0;
  /** The code the server closed the last connection with; null while connected or for any other end. */
  closeCode: number | null = null;
  private readonly options: CloudClientOptions;
  private link: CloudLink | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly stateListeners = new Set<(state: CloudState) => void>();
  private eventListener: ((event: CloudEvent) => void) | null = null;
  private since: number | null = null;

  constructor(options: CloudClientOptions) {
    this.options = options;
  }

  onStateChange(listener: (state: CloudState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  private setState(state: CloudState): void {
    this.state = state;
    for (const listener of this.stateListeners) listener(state);
  }

  /** Opens the connection and says hello; resolves with the state it reached. */
  async connect(): Promise<CloudState> {
    if (this.state === 'connecting' || this.state === 'connected') throw new Error('Cloud client is already connected');
    this.setState('connecting');
    this.incompatibility = null;
    this.closeCode = null;
    let link: CloudLink;
    try {
      link = await this.options.transport.open(this.options.server);
    } catch (error) {
      this.setState('disconnected');
      throw error;
    }
    this.link = link;
    const receiving = this.receive(link).then(undefined, (error: Error) => {
      if (this.link !== link) return;
      this.failPending(error);
      this.close();
    });
    let hello: HelloResult;
    try {
      hello = await this.request('session.hello', {
        deviceId: this.options.server.deviceId,
        appVersion: this.options.appVersion,
        protocolVersion: PROTOCOL_VERSION,
        minServerProtocol: MIN_SERVER_PROTOCOL,
        platform: this.options.platform,
        capabilities: this.options.capabilities ?? [],
      });
    } catch (error) {
      // Without an answer the connection itself failed (a server that no longer knows this
      // computer closes it at once): wait until the read side reports the close code.
      if (!(error instanceof CloudRpcError)) await receiving;
      this.close();
      throw error;
    }
    this.hello = hello;
    this.clockCorrection = hello.serverTime - Date.now();
    const compatibility = checkCompatibility(
      { protocolVersion: PROTOCOL_VERSION, minServerProtocol: MIN_SERVER_PROTOCOL },
      { protocolVersion: hello.protocolVersion, minClientProtocol: hello.minClientProtocol },
    );
    if (compatibility !== 'ok') {
      this.incompatibility = compatibility;
      this.link = null;
      link.close();
      this.setState('incompatible');
      return this.state;
    }
    const stored = this.options.cursor.load();
    if (stored && stored.dataEpoch === hello.dataEpoch) {
      this.since = stored.since;
    } else {
      this.since = null;
      if (stored) this.options.onReset();
    }
    this.setState('connected');
    return this.state;
  }

  call<M extends RpcMethod>(method: M, params: Params<M>): Promise<Result<M>> {
    if (this.state !== 'connected') return Promise.reject(new CloudDisconnectedError());
    return this.request(method, params);
  }

  /**
   * Receives every event after `since` and then new ones. Without a position, or when the
   * position is too old, it starts from now and calls `onReset` so lists are read again.
   */
  async subscribe(since: number | null, onEvent: (event: CloudEvent) => void): Promise<void> {
    if (this.state !== 'connected' || !this.hello) throw new CloudDisconnectedError();
    this.eventListener = onEvent;
    const from = since ?? this.since;
    if (from === null) {
      await this.subscribeFromNow();
      return;
    }
    // Backlog events are handled before this call resumes, so the position is set first.
    this.since = from;
    try {
      await this.call('events.subscribe', { since: from });
    } catch (error) {
      if (!(error instanceof CloudRpcError) || error.code !== RpcErrorCode.eventsExpired) throw error;
      await this.subscribeFromNow();
      this.options.onReset();
    }
  }

  private async subscribeFromNow(): Promise<void> {
    this.since = null;
    const { currentSeq } = await this.call('events.subscribe', { since: FROM_NOW });
    this.since = Math.max(this.since ?? 0, currentSeq);
    this.saveCursor();
  }

  private saveCursor(): void {
    if (this.hello && this.since !== null) this.options.cursor.save({ dataEpoch: this.hello.dataEpoch, since: this.since });
  }

  close(): void {
    const link = this.link;
    this.link = null;
    link?.close();
    this.failPending();
    if (this.state !== 'incompatible') this.setState('disconnected');
  }

  private request<M extends RpcMethod>(method: M, params: Params<M>): Promise<Result<M>> {
    const link = this.link;
    if (!link) return Promise.reject(new CloudDisconnectedError());
    const id = this.nextId++;
    const checked = methods[method].params.parse(params) as Record<string, never>;
    return new Promise<Result<M>>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(methods[method].result.parse(value) as Result<M>),
        reject,
      });
      link.send(encodeLine({ jsonrpc: '2.0', id, method, params: checked })).catch((error: Error) => {
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  private async receive(link: CloudLink): Promise<void> {
    for (;;) {
      const lines = await link.read();
      if (!Array.isArray(lines)) {
        if (this.link === link) this.closeCode = lines.closeCode;
        break;
      }
      for (const line of lines) this.handle(line);
    }
    if (this.link === link) {
      this.link = null;
      this.failPending();
      if (this.state !== 'incompatible') this.setState('disconnected');
    }
  }

  private handle(line: string): void {
    const message = decodeLine(line);
    if ('method' in message) {
      if (message.method !== 'event') return;
      const event = message.params as CloudEvent;
      if (event.type === 'library.changed' || event.type === 'settings.changed') {
        this.eventListener?.(event);
        return;
      }
      if (this.since !== null && event.seq <= this.since) return;
      this.since = event.seq;
      this.saveCursor();
      this.eventListener?.(event);
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if ('error' in message) pending.reject(new CloudRpcError(message.error.code, message.error.message));
    else pending.resolve(message.result);
  }

  private failPending(error: Error = new CloudDisconnectedError()): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}
