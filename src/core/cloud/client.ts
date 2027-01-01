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
  events,
  methods,
  MIN_SERVER_PROTOCOL,
  PROTOCOL_VERSION,
  RpcErrorCode,
  unkeptEvents,
  type CompatibilityResult,
  type RpcMethod,
} from '@abu/protocol';
import type { z } from 'zod';
import type { Operation, SendResult } from './operations';

export type CloudState= 'disconnected' | 'connecting' | 'connected' | 'incompatible';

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
  /** Saves the record as sent and writes its request, or does neither (`operations.send`). Only the app's own link keeps records. */
  sendRecorded?(step: RecordStep, line: string): Promise<SendResult>;
  /**
   * The next lines received; once the connection closed, the code the server closed it with
   * (`CloseCode` in `server/src/link/session.ts`), or null when it ended any other way.
   */
  read(): Promise<string[] | { closeCode: number | null }>;
  close(): void;
}

/** A record (`operations.ts`) in the version its caller read. */
export interface RecordStep {
  opId: string;
  version: number;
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

/**
 * The request rests on server data the server no longer holds (a backup was restored, or this
 * computer paired anew). Nothing was carried out; the connection the caller read from is over.
 */
export class CloudDataChangedError extends CloudDisconnectedError {
  constructor() {
    super();
    this.message = 'The cloud server holds other data now';
    this.name = 'CloudDataChangedError';
  }
}

/** The caller gave up a request before its answer came (`CallOptions.signal`). */
export class CloudRequestWithdrawnError extends Error {
  constructor() {
    super('The cloud request was withdrawn');
    this.name = 'CloudRequestWithdrawnError';
  }
}

export interface CallOptions {
  /**
   * Aborting it withdraws the request: the call rejects with `CloudRequestWithdrawnError`, the
   * client keeps no record of it, and an answer that still comes is dropped. The server may have
   * carried the request out all the same.
   */
  signal?: AbortSignal;
  /** Called once the request of a record has left, before its answer is there (`callRecorded`). */
  onSent?: () => void;
}

/**
 * How long a request for the conversation list, a part of a conversation's copy or a part of a
 * conversation moving back to this computer waits for its answer. One that gets none fails by
 * itself; the connection stays, and a late answer is dropped.
 */
export const COPY_REQUEST_TIMEOUT_MS = 60_000;
const COPY_REQUESTS: ReadonlySet<RpcMethod> = new Set(['conversations.list', 'conversations.watch', 'conversations.unwatch', 'conversations.snapshot', 'handoff.pending.read', 'handoff.pending.readResult']);

export class CloudRequestTimeoutError extends Error {
  readonly method: RpcMethod;

  constructor(method: RpcMethod) {
    super(`The cloud server did not answer ${method} in time`);
    this.name = 'CloudRequestTimeoutError';
    this.method = method;
  }
}

/** A step of this computer may have run, and its result is not known. */
export class StepOutcomeUnknownError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'StepOutcomeUnknownError';
  }
}

type Params<M extends RpcMethod> = z.input<(typeof methods)[M]['params']>;
type Result<M extends RpcMethod> = z.output<(typeof methods)[M]['result']>;
/** What `callRecorded` gives: the answer or the refusal of the server, or why nothing was sent. */
export type RecordedAnswer<M extends RpcMethod> =
  | Extract<SendResult, { sent: false }>
  | ({ sent: true; record: Operation } & ({ result: Result<M> } | { refusal: CloudRpcError }));
type DeviceDenial =z.output<typeof events['localStep.denied']>;
export type HelloResult = Result<'session.hello'>;
export type DeviceRequest = 'localStep.run' | Extract<RpcMethod, `remote.${string}`>;

/** Subscribes "from now": the server answers a position past its last event with no backlog. */
const FROM_NOW = Number.MAX_SAFE_INTEGER;

export interface CloudClientOptions {
  onDiskFull?: () => string;
  onNoModelConfigured?: () => string;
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
  private readonly handlers = new Map<DeviceRequest, (params: never) => Promise<unknown>>();
  private readonly stateListeners = new Set<(state: CloudState) => void>();
  private readonly deviceRunFinished = new Set<(runId: string) => void>();
  private readonly deviceStepDenied = new Set<(denial: DeviceDenial) => void>();
  private eventListener: ((event: CloudEvent) => void) | null = null;
  private since: number | null = null;

  constructor(options: CloudClientOptions) {
    this.options = options;
  }

  onStateChange(listener: (state: CloudState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  onDeviceRunFinished(listener: (runId: string) => void): () => void {
    this.deviceRunFinished.add(listener);
    return () => this.deviceRunFinished.delete(listener);
  }

  onDeviceStepDenied(listener: (denial: DeviceDenial) => void): () => void {
    this.deviceStepDenied.add(listener);
    return () => this.deviceStepDenied.delete(listener);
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
    const versions = checkCompatibility(
      { protocolVersion: PROTOCOL_VERSION, minServerProtocol: MIN_SERVER_PROTOCOL },
      { protocolVersion: hello.protocolVersion, minClientProtocol: hello.minClientProtocol },
    );
    // Every conversation in the cloud is read and changed with the messages the server keeps as records.
    const compatibility = versions === 'ok' && !hello.capabilities.includes('inputs') ? 'serverTooOld' : versions;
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

  call<M extends RpcMethod>(method: M, params: Params<M>, options?: CallOptions): Promise<Result<M>> {
    if (this.state !== 'connected') return Promise.reject(new CloudDisconnectedError());
    return this.request(method, params, options?.signal);
  }

  prepareCall<M extends RpcMethod>(method: M, params: Params<M>) {
    if (!this.link || this.state !== 'connected') throw new CloudDisconnectedError();
    return this.prepareRequest(this.link, method, params);
  }

  /**
   * Sends a request of a record. The answer comes with the record as it was saved; without one,
   * nothing was sent and the result says why. A refusal of the server is an answer as well.
   */
  async callRecorded<M extends RpcMethod>(step: RecordStep, method: M, params: Params<M>, { signal, onSent }: CallOptions = {}): Promise<RecordedAnswer<M>> {
    const link = this.link;
    if (!link || this.state !== 'connected') throw new CloudDisconnectedError();
    if (!link.sendRecorded) throw new Error('This link keeps no records');
    if (signal?.aborted) throw new CloudRequestWithdrawnError();
    const { id, line } = this.encodeRequest(method, params);
    let withdraw = (): void => {};
    let unsent = (): void => {};
    const answer = new Promise<{ result: Result<M> } | { refusal: CloudRpcError } | null>((resolve, reject) => {
      unsent = () => resolve(null);
      this.pending.set(id, {
        resolve: value => resolve({ result: methods[method].result.parse(value) as Result<M> }),
        reject: error => { if (error instanceof CloudRpcError) resolve({ refusal: error }); else reject(error); },
      });
      withdraw = () => { if (this.pending.delete(id)) reject(new CloudRequestWithdrawnError()); };
      signal?.addEventListener('abort', withdraw, { once: true });
    });
    try {
      // The answer can arrive before the main process has reported the write.
      const [saved, answered] = await Promise.all([
        link.sendRecorded(step, line).then(result => {
          if (result.sent) onSent?.();
          else unsent();
          return result;
        }), answer,
      ]);
      return saved.sent ? { ...saved, ...answered! } : saved;
    } finally {
      this.pending.delete(id);
      signal?.removeEventListener('abort', withdraw);
    }
  }

  private encodeRequest<M extends RpcMethod>(method: M, params: Params<M>): { id: number; line: string } {
    const id = this.nextId++;
    const checked = methods[method].params.parse(params) as Record<string, never>;
    return { id, line: encodeLine({ jsonrpc: '2.0', id, method, ...(method !== 'session.hello' && { dataEpoch: this.hello!.dataEpoch }), params: checked }) };
  }

  private prepareRequest<M extends RpcMethod>(link: CloudLink, method: M, params: Params<M>, signal?: AbortSignal) {
    const { id, line } = this.encodeRequest(method, params);
    let sent = false;
    return { line, send: () => {
      if (this.link !== link) throw new CloudDisconnectedError();
      if (sent) throw new Error('Cloud request already sent');
      sent = true;
      return this.sendRequest(link, id, method, line, signal);
    } };
  }

  onDeviceRequest<M extends DeviceRequest>(method: M, handler: (params: Params<M>) => Promise<Result<M>>): () => void {
    this.handlers.set(method, handler);
    return () => { if (this.handlers.get(method) === handler) this.handlers.delete(method); };
  }

  async sendPresence(allowRemoteControl: boolean, computerTool?: Params<'session.presence'>['computerTool']): Promise<void> {
    if (!this.link || this.state !== 'connected') throw new CloudDisconnectedError();
    await this.link.send(encodeLine({ jsonrpc: '2.0', method: 'session.presence', params: { active: true, allowRemoteControl, ...(computerTool && { computerTool }) } }));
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

  private request<M extends RpcMethod>(method: M, params: Params<M>, signal?: AbortSignal): Promise<Result<M>> {
    const link = this.link;
    if (!link) return Promise.reject(new CloudDisconnectedError());
    return this.prepareRequest(link, method, params, signal).send();
  }

  private sendRequest<M extends RpcMethod>(link: CloudLink, id: number, method: M, line: string, signal?: AbortSignal): Promise<Result<M>> {
    // A request withdrawn before it leaves is not sent.
    if (signal?.aborted) return Promise.reject(new CloudRequestWithdrawnError());
    let withdraw: (() => void) | undefined;
    let unanswered: ReturnType<typeof setTimeout> | undefined;
    return new Promise<Result<M>>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => {
          if (method === 'conversations.watch' && !methods[method].result.safeParse(value).success) {
            reject(new Error('Invalid live output'));
            return;
          }
          resolve(methods[method].result.parse(value) as Result<M>);
        },
        reject,
      });
      // An answer finds no record of a withdrawn request and is dropped (`handle`).
      withdraw = () => { if (this.pending.delete(id)) reject(new CloudRequestWithdrawnError()); };
      signal?.addEventListener('abort', withdraw, { once: true });
      if (COPY_REQUESTS.has(method)) {
        unanswered = setTimeout(() => {
          if (this.pending.delete(id)) reject(new CloudRequestTimeoutError(method));
        }, COPY_REQUEST_TIMEOUT_MS);
      }
      link.send(line).catch((error: Error) => {
        this.pending.delete(id);
        reject(error);
      });
    }).finally(() => {
      if (withdraw) signal?.removeEventListener('abort', withdraw);
      clearTimeout(unanswered);
    });
  }

  private async receive(link: CloudLink): Promise<void> {
    for (;;) {
      const lines = await link.read();
      if (!Array.isArray(lines)) {
        if (this.link === link) this.closeCode = lines.closeCode;
        break;
      }
      for (const line of lines) await this.handle(link, line);
    }
    if (this.link === link) {
      this.link = null;
      this.failPending();
      if (this.state !== 'incompatible') this.setState('disconnected');
    }
  }

  private async handle(link: CloudLink, line: string): Promise<void> {
    if (link !== this.link) return;
    const message = decodeLine(line, true);
    if ('method' in message) {
      if ('id' in message) {
        const method = message.method as DeviceRequest;
        const handler = this.handlers.get(method);
        if (!handler || this.state !== 'connected') {
          await link.send(encodeLine({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Device method unavailable' } }));
          return;
        }
        if (message.dataEpoch !== this.hello!.dataEpoch) {
          await link.send(encodeLine({ jsonrpc: '2.0', id: message.id, error: { code: RpcErrorCode.dataEpochChanged, message: 'The request belongs to other server data' } }));
          return;
        }
        // A device operation can call back into this same session (for example, a handoff).
        // Its reply must remain readable while the device operation is in progress.
        const answer = Promise.resolve().then(() => handler(methods[method].params.parse(message.params) as never))
          .then(value => methods[method].result.parse(value))
          .then(value => ({ jsonrpc: '2.0' as const, id: message.id, result: value as never }),
            (error: Error) => ({ jsonrpc: '2.0' as const, id: message.id, error: {
              code: error instanceof StepOutcomeUnknownError ? RpcErrorCode.outcomeUnknown : RpcErrorCode.invalidParams, message: error.message } }));
        void answer.then(reply => { if (this.link === link) return link.send(encodeLine(reply)); });
        return;
      }
      if (message.method !== 'event') return;
      const event = message.params as CloudEvent;
      if (unkeptEvents.has(event.type)) {
        this.eventListener?.(event);
        return;
      }
      if (this.since !== null && event.seq <= this.since) return;
      this.since = event.seq;
      this.saveCursor();
      if (event.type === 'localStep.denied') {
        const denied = events['localStep.denied'].parse(event.payload);
        if (denied.deviceId === this.options.server.deviceId) {
          for (const listener of this.deviceStepDenied) listener(denied);
        }
      }
      if (event.type === 'run.state') {
        const { runId, state } = events['run.state'].parse(event.payload);
        if (runId && (state === 'finished' || state === 'failed' || state === 'stopped')) {
          for (const listener of this.deviceRunFinished) listener(runId);
        }
      }
      this.eventListener?.(event);
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    if ('error' in message) {
      const detail = message.error.code === RpcErrorCode.diskFull ? this.options.onDiskFull?.()
        : message.error.code === RpcErrorCode.noModelConfigured ? this.options.onNoModelConfigured?.()
        : undefined;
      pending.reject(message.error.code === RpcErrorCode.dataEpochChanged ? new CloudDataChangedError()
        : new CloudRpcError(message.error.code, detail ?? message.error.message));
    }
    else pending.resolve(message.result);
    this.pending.delete(message.id);
  }

  private failPending(error: Error = new CloudDisconnectedError()): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}
