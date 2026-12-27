import { ALPN, checkCompatibility, decodeLine, encodeLine, methods, MIRROR_REQUEST_BYTES, ProtocolError, RpcErrorCode, unkeptEvents, type RpcMethod } from '@abu/protocol';
import { visit } from 'jsonc-parser';
import type { LinkConnection, LinkEndpoint } from '@abu/link-native';
import type { z } from 'zod';
import { deviceByPublicKey, getDevice, recordDeviceSeen, touchDevice, type Device } from '../store/devices';
import { getSetting } from '../store/settings';
import { Conclusion } from '../daemon/commandAnswers';
import { isConcluded, runCommand, type CommandTarget, type DeviceRequest } from '../daemon/deviceCommands';
import { fatal, StorageFailure, type Store } from '../store/store';
import type { ServerIdentity } from '../store/identity';
import type { EventLog, EventRecord } from './events';
import { IdempotencyCache, type RecordResult } from './idempotency';
import { WORKER_ERROR_CODES } from '@abu/protocol/worker';
import { OutputWriter, type LiveViewers } from './liveOutput';
import { LineReader, LineWriter } from './lines';
import { RetryableRpcFailure, RpcFailure } from './rpcFailure';
import { TransferRegistry } from './transfers';

/** Largest NDJSON line a session accepts (a `conversations.mirror` batch is the largest request). */
const MAX_LINE_BYTES = 16 * 1024 * 1024;
/** Connection close codes the desktop reads. */
export const CloseCode = { normal: 0, notPaired: 4001, removed: 4002, protocol: 4003, shutdown: 4004 } as const;
/** How long a session that ends itself waits for the device to read its last reply. */
const ENDING_GRACE_MS = 250;
/**
 * A computer renews its presence every 20 s; one not renewed for this long is offline. A timer counts
 * it, so a change of the server's clock moves nothing.
 */
const PRESENCE_TTL_MS = 60_000;

export interface ServerVersions {
  serverVersion: string;
  protocolVersion: number;
  minClientProtocol: number;
  capabilities: readonly string[];
}

export interface Presence {
  active: boolean;
  foregroundConversationId: string | null;
  allowRemoteControl: boolean;
}

export interface MethodContext {
  device: Device;
  session: Session;
  /** Runs once the reply to this request has been written. */
  afterReply(work: () => void): void;
  /** Runs once a prepared mutation's transaction has finished or failed. */
  afterTransaction?(work: () => void): void;
  /** What the method's preparation found (`MethodRouter.registerPrepared`). */
  prepared?: unknown;
  /** The conversation the request changes (`MethodRouter.registerCommand`). */
  command?: CommandTarget;
  /** Identifies this request while a restore waits for the other requests to finish. */
  finishActivity?: () => void;
}

type Params<M extends RpcMethod> = z.output<(typeof methods)[M]['params']>;
type Result<M extends RpcMethod> = z.input<(typeof methods)[M]['result']>;
export type MethodHandler<M extends RpcMethod> = (params: Params<M>, context: MethodContext) =>
  Params<M> extends { clientRequestId: string } ? Result<M> : Result<M> | Promise<Result<M>>;
type MethodPreparation = (params: never, context: MethodContext) => Promise<unknown>;
type DurableHandler<M extends RpcMethod> = (params: Params<M>, context: MethodContext,
  record: (target: Store, result: Result<M>, at?: number) => void) => Promise<void>;
type RegisteredDurableHandler = (params: never, context: MethodContext, record: RecordResult) => Promise<void>;

/** What a request that failed is answered all the same (`MethodRouter.onFailure`). */
export class FailureAnswer {
  readonly result: unknown;

  constructor(result: unknown) {
    this.result = result;
  }
}

/** Methods a session answers after `session.hello`; later work packages register theirs here. */
export class MethodRouter {
  /** A service can stop accepting work before the surrounding link is drained. */
  stopping?: () => boolean;
  private readonly failures = new Map<string, (params: never, device: Device, error: unknown) => unknown>();

  /** `handle` tidies up after a request that failed, and gives the error to answer, or a `FailureAnswer`. */
  onFailure<M extends RpcMethod>(method: M, handle: (params: Params<M>, device: Device, error: unknown) => unknown): void {
    this.failures.set(method, handle);
  }

  failure(method: string, params: unknown, device: Device, error: unknown): unknown {
    const handle = this.failures.get(method);
    return handle ? handle(params as never, device, error) : error;
  }

  private readonly forwards = new Map<string, (params: never, context: MethodContext) => Promise<unknown>>();

  registerForward<M extends Extract<RpcMethod, `remote.${string}`>>(method: M, handler: (params: Params<M>, context: MethodContext) => Promise<Result<M>>): void {
    this.forwards.set(method, handler);
  }

  forward(method: string) { return this.forwards.get(method); }
  private readonly handlers = new Map<string, MethodHandler<RpcMethod>>();
  private readonly preparations = new Map<string, MethodPreparation>();
  private readonly durable = new Map<string, RegisteredDurableHandler>();
  private readonly committed = new Map<string, (params: never, result: never) => Promise<void>>();

  register<M extends RpcMethod>(method: M, handler: MethodHandler<M>): void {
    if (this.handlers.has(method) || this.durable.has(method)) throw new Error(`Method ${method} is already registered`);
    this.handlers.set(method, handler as unknown as MethodHandler<RpcMethod>);
  }

  registerDurable<M extends RpcMethod>(method: M, handler: DurableHandler<M>): void {
    if (this.handlers.has(method) || this.durable.has(method)) throw new Error(`Method ${method} is already registered`);
    this.durable.set(method, handler);
  }

  durableHandler(method: string) { return this.durable.get(method); }

  private readonly targets = new Map<string, (params: never, context: MethodContext) => CommandTarget | undefined>();

  /**
   * A request about one conversation: `target` names the conversation, and the request's outcome is
   * recorded as its next command (`runCommand`), which answers a repeated request. A `Conclusion`
   * is completed with the state of the conversation each time it is answered. A request without a
   * target changes no conversation and keeps an ordinary receipt.
   */
  registerCommand<M extends RpcMethod>(
    method: M,
    target: (params: Params<M>, context: MethodContext) => CommandTarget | undefined,
    handler: (params: Params<M>, context: MethodContext) => Result<M> | Conclusion,
  ): void {
    this.register(method, handler as MethodHandler<M>);
    this.targets.set(method, target);
  }

  /**
   * A command whose change depends on asynchronous work: `prepare` runs before its transaction, as
   * for `registerPrepared`. A request with a recorded outcome, or one the device took back, prepares
   * nothing. A refusal of the preparation is the refusal of the command.
   */
  registerPreparedCommand<M extends RpcMethod, P>(
    method: M,
    target: (params: Params<M>, context: MethodContext) => CommandTarget | undefined,
    prepare: (params: Params<M>, context: MethodContext) => Promise<P>,
    handler: (params: Params<M>, context: MethodContext, prepared: P) => Result<M> | Conclusion,
  ): void {
    this.registerCommand(method, target, (params, context) => handler(params, context, context.prepared as P));
    this.preparations.set(method, prepare as MethodPreparation);
  }

  commandTarget(method: string) { return this.targets.get(method); }

  /**
   * A mutation whose change depends on asynchronous work (a connector probe, a certificate
   * order): `prepare` runs before the request's database transaction; `commit` records the
   * result inside that transaction. Requests that replay a stored answer skip preparation.
   */
  registerPrepared<M extends RpcMethod, P>(
    method: M,
    prepare: (params: Params<M>, context: MethodContext) => Promise<P>,
    commit: (params: Params<M>, context: MethodContext, prepared: P) => Result<M>,
    afterCommit?: (params: Params<M>, result: Result<M>) => Promise<void>,
  ): void {
    this.register(method, ((params: Params<M>, context: MethodContext) => commit(params, context, context.prepared as P)) as MethodHandler<M>);
    this.preparations.set(method, prepare as MethodPreparation);
    if (afterCommit) this.onCommitted(method, afterCommit);
  }

  private readonly guards = new Map<string, (params: never, device: Device) => void>();

  /**
   * A check that runs before the request's recorded answer is looked up: a refusal from it
   * also answers a repeated request.
   */
  guard<M extends RpcMethod>(method: M, check: (params: Params<M>, device: Device) => void): void {
    this.guards.set(method, check);
  }

  check(method: string, params: unknown, device: Device): void {
    this.guards.get(method)?.(params as never, device);
  }

  get(method: string): MethodHandler<RpcMethod> | undefined {
    return this.handlers.get(method);
  }

  preparation(method: string): MethodPreparation | undefined {
    return this.preparations.get(method);
  }

  onCommitted<M extends RpcMethod>(method: M, listener: (params: Params<M>, result: Result<M>) => Promise<void>): void {
    this.committed.set(method, listener);
  }

  afterCommit(method: string, params: never, result: never): Promise<void> | undefined {
    return this.committed.get(method)?.(params, result);
  }
}

/** Whether a computer takes remote control now (「允许远程控制这台电脑」), as other devices see it. */
export type ControlState = 'allowed' | 'disabled' | 'offline';

/** Open sessions by device, so removing a device closes its connections at once. */
export class SessionRegistry {
  private readonly byDevice = new Map<string, Set<Session>>();
  private readonly bulk = new Map<string, Set<LinkConnection>>();
  private readonly activities = new Map<() => void, Promise<void>>();
  private readonly forwarded = new Set<LinkConnection>();
  private readonly toldControl = new Map<string, Exclude<ControlState, 'offline'>>();
  private draining = false;

  private readonly trialPending?: () => boolean;

  constructor(trialPending?: () => boolean) { this.trialPending = trialPending; }

  get quiescing(): boolean { return this.draining || !!this.trialPending?.(); }

  beginActivity(): () => void {
    const done = Promise.withResolvers<void>();
    const finish = () => { this.activities.delete(finish); done.resolve(); };
    this.activities.set(finish, done.promise);
    return finish;
  }

  addForwarded(connection: LinkConnection): () => void {
    this.forwarded.add(connection);
    return () => { this.forwarded.delete(connection); };
  }

  async quiesce(context?: MethodContext): Promise<void> {
    if (this.draining && context) throw new RetryableRpcFailure(RpcErrorCode.maintenance, 'Server maintenance in progress');
    if (!this.draining) {
      this.draining = true;
      for (const connections of this.bulk.values()) {
        for (const connection of connections) connection.close(CloseCode.shutdown, 'server maintenance');
      }
      for (const connection of this.forwarded) connection.close(CloseCode.shutdown, 'server maintenance');
    }
    // Shutdown also waits for the maintenance request itself if it is still replying.
    await Promise.all([...this.activities].filter(([finish]) => finish !== context?.finishActivity).map(([, done]) => done));
  }

  addConnection(deviceId: string, connection: LinkConnection): () => void {
    const connections = this.bulk.get(deviceId) ?? new Set<LinkConnection>();
    this.bulk.set(deviceId, connections);
    connections.add(connection);
    return () => {
      connections.delete(connection);
      if (!connections.size) this.bulk.delete(deviceId);
    };
  }

  add(session: Session): void {
    const sessions = this.byDevice.get(session.device.deviceId) ?? new Set();
    sessions.add(session);
    this.byDevice.set(session.device.deviceId, sessions);
  }

  delete(session: Session): void {
    const sessions = this.byDevice.get(session.device.deviceId);
    sessions?.delete(session);
    if (sessions?.size === 0) this.byDevice.delete(session.device.deviceId);
  }

  closeDevice(deviceId: string, code: number, reason: string, except?: Session): void {
    for (const session of this.byDevice.get(deviceId) ?? []) if (session !== except) session.close(code, reason);
    for (const connection of this.bulk.get(deviceId) ?? []) connection.close(code, reason);
  }

  sessions(): Session[] {
    return [...this.byDevice.values()].flatMap((sessions) => [...sessions]);
  }

  /**
   * The newest open connection of `deviceId`: a computer that connected again speaks through it,
   * also while an earlier connection of it has not closed yet.
   */
  private newestSession(deviceId: string): Session | undefined {
    return [...this.byDevice.get(deviceId) ?? []].findLast(session => session.open);
  }

  remoteSession(deviceId: string): Session | undefined {
    const session = this.newestSession(deviceId);
    return session?.acceptsRemoteControl() ? session : undefined;
  }

  controlState(deviceId: string): ControlState {
    const session = this.newestSession(deviceId);
    if (!session?.hasCurrentPresence()) return 'offline';
    return session.acceptsRemoteControl() ? 'allowed' : 'disabled';
  }

  /**
   * The `controlState` of `deviceId` when it differs from the one last told for that device
   * (offline at first), else undefined; the state returned counts as told.
   */
  controlChange(deviceId: string): ControlState | undefined {
    const state = this.controlState(deviceId);
    if (state === (this.toldControl.get(deviceId) ?? 'offline')) return undefined;
    if (state === 'offline') this.toldControl.delete(deviceId);
    else this.toldControl.set(deviceId, state);
    return state;
  }

  connectedDeviceIds(): Set<string> {
    return new Set([...this.byDevice.keys(), ...this.bulk.keys()]);
  }
}

export interface SessionDeps {
  store: Store;
  identity: ServerIdentity;
  versions: ServerVersions;
  events: EventLog;
  router: MethodRouter;
  registry: SessionRegistry;
  idempotency: IdempotencyCache;
}

function errorReply(id: string | number | null, code: number, message: string): string {
  return encodeLine({ jsonrpc: '2.0', id, error: { code, message } });
}

// Server management events, like settings.changed, reach paired desktops only.
const desktopEvents = new Set(['update.status', 'storage.low', 'storage.changed', 'backup.autoFailed']);

/** LineReader consumes the newline. Inspect only routing fields before decoding a large request. */
export function oversizedMirrorReply(line: string): string | undefined {
  if (Buffer.byteLength(line) + 1 <= MIRROR_REQUEST_BYTES) return;
  let method: unknown;
  let id: string | number | null = null;
  visit(line, {
    onObjectBegin: (_offset, _length, _line, _column, path) => path().length === 0,
    onArrayBegin: () => false,
    onLiteralValue(value: unknown, _offset, _length, _line, _column, path) {
      const [field] = path();
      if (field === 'method') method = value;
      if (field === 'id' && (typeof value === 'number' || typeof value === 'string')) id = value;
    },
  }, { disallowComments: true });
  if (method === 'conversations.mirror.chunk') return errorReply(id, RpcErrorCode.invalidParams, 'Mirror request exceeds 8 MiB');
}

function eventLine(event: EventRecord): string {
  return encodeLine({
    jsonrpc: '2.0',
    method: 'event',
    params: {
      seq: event.seq,
      type: event.type,
      ...(event.conversationId === undefined ? {} : { conversationId: event.conversationId }),
      payload: event.payload as never,
    },
  });
}

/** One `abu/1` connection of a paired device: the control stream it opens first carries NDJSON JSON-RPC. */
export class Session {
  readonly connection: LinkConnection;
  readonly device: Device;
  presence: Presence = { active: false, foregroundConversationId: null, allowRemoteControl: false };
  private readonly deps: SessionDeps;
  private writer: LineWriter | undefined;
  private greeted = false;
  private unsubscribe: (() => void) | undefined;
  private viewing?: ReturnType<LiveViewers['join']>;
  private readonly output = new OutputWriter(line => {
    const viewer = this.viewing;
    return this.write(() => viewer?.active() ? line : undefined);
  });
  private closed = false;
  private ending = false;
  /** Set while the last presence is current: until it is renewed or `PRESENCE_TTL_MS` passes. */
  private presenceExpiry: NodeJS.Timeout | undefined;
  private requestSequence = 0;
  private readonly requests = new Map<string, { resolve(value: unknown): void; reject(reason: Error): void }>();
  private readonly lateReplies = new Map<string, (value: unknown) => void>();
  private readonly over = new AbortController();

  /** Aborts when this connection is over: closed by either side, ended, or its device removed. */
  get ended(): AbortSignal { return this.over.signal; }

  /** Not closed, ended or being removed. */
  get open(): boolean {
    return !this.closed && !this.ending;
  }

  acceptsRemoteControl(): boolean {
    return this.hasCurrentPresence() && this.presence.allowRemoteControl;
  }

  hasCurrentPresence(): boolean {
    return this.device.type === 'desktop' && this.greeted && this.open && this.presenceExpiry !== undefined;
  }

  /**
   * Tells the devices connected now when this computer starts or stops taking remote control, or
   * goes offline (`device.remoteControlChanged`), so a conversation of it open on another device
   * shows whether it can be continued there. The event is not kept: a device that connects later
   * reads the state from the lists. Nothing is told while the server stops or restores a backup, or
   * has its store shut (the devices connect again after that); the next change is then told against
   * the state told last.
   */
  publishControlChange(): void {
    if (this.deps.registry.quiescing || !this.deps.store.db.isOpen) return;
    const remoteControl = this.deps.registry.controlChange(this.device.deviceId);
    if (remoteControl) this.deps.events.publishEvent('device.remoteControlChanged', null, { deviceId: this.device.deviceId, remoteControl });
  }

  async requestDevice<M extends 'localStep.run' | Extract<RpcMethod, `remote.${string}`>>(method: M, params: Params<M>,
    onLate?: (result: Result<M> | Error) => void): Promise<Result<M>> {
    if (!this.acceptsRemoteControl()) throw new RpcFailure(RpcErrorCode.invalidParams, 'This computer is unavailable');
    const id = `device-${++this.requestSequence}`;
    const response = Promise.withResolvers<unknown>();
    this.requests.set(id, response);
    const timeout = setTimeout(() => {
      if (onLate) {
        this.requests.delete(id);
        this.lateReplies.set(id, value => {
          if (value instanceof Error) return onLate(value);
          const result = methods[method].result.safeParse(value);
          onLate(result.success ? result.data as Result<M> : result.error);
        });
        response.reject(Object.assign(new Error('The result on the original computer is still unknown'), { code: WORKER_ERROR_CODES.outcomeUnknown }));
      } else if (method === 'localStep.run') response.resolve({ deferred: true });
      else response.reject(new RpcFailure(RpcErrorCode.invalidParams, 'This step needs the original computer'));
    }, 60_000);
    try {
      const line = encodeLine({ jsonrpc: '2.0', id, method, dataEpoch: this.dataEpoch(), params: methods[method].params.parse(params) as never });
      void this.write(line).then(undefined, response.reject);
      const result = await response.promise;
      return methods[method].result.parse(result) as Result<M>;
    } finally {
      clearTimeout(timeout);
      this.requests.delete(id);
    }
  }

  beginRemoval(): void {
    this.ending = true;
    this.over.abort();
    this.unsubscribe?.();
    const deadline = setTimeout(() => this.connection.close(CloseCode.removed, 'device removed'), 900);
    deadline.unref();
  }

  constructor(connection: LinkConnection, device: Device, deps: SessionDeps) {
    this.connection = connection;
    this.device = device;
    this.deps = deps;
    this.ended.addEventListener('abort', () => this.unwatch(), { once: true });
  }

  async watch(id: string) {
    if (!this.open) return { output: null };
    const next = this.deps.events.viewers.join(id);
    this.viewing?.leave();
    this.viewing = next;
    const output = await next.snapshot;
    return { output: next.active() ? output : null };
  }

  unwatch() {
    this.viewing?.leave();
    this.viewing = undefined;
  }

  async run(): Promise<void> {
    const stream = await this.connection.acceptBi();
    const reader = new LineReader(stream, MAX_LINE_BYTES);
    this.writer = new LineWriter(stream);
    for (;;) {
      const line = await reader.next();
      if (line === null || this.closed) return;
      const finish = this.deps.registry.beginActivity();
      this.handleLine(line, finish).finally(finish).then(undefined, fatal);
    }
  }

  close(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.over.abort();
    this.unsubscribe?.();
    this.connection.close(code, reason);
  }

  /**
   * Ends the session after the replies already queued reach the device: the control stream is
   * finished, the device closes its side when it reads the end, and the server closes the
   * connection itself after `ENDING_GRACE_MS` in any case.
   */
  end(code: number, reason: string): void {
    if (this.closed) return;
    const writer = this.writer;
    this.closed = true;
    this.over.abort();
    this.unsubscribe?.();
    const timer = setTimeout(() => this.connection.close(code, reason), ENDING_GRACE_MS);
    timer.unref();
    void writer?.finish().catch(() => this.connection.close(code, reason));
  }

  dispose(): void {
    this.lateReplies.clear();
    for (const request of this.requests.values()) request.reject(Object.assign(new Error('Computer disconnected before answering'), { code: WORKER_ERROR_CODES.outcomeUnknown }));
    if (this.greeted && !this.deps.registry.quiescing && this.deps.store.db.isOpen) touchDevice(this.deps.store, this.device.deviceId, true);
    this.unsubscribe?.();
    clearTimeout(this.presenceExpiry);
    this.presenceExpiry = undefined;
    this.closed = true;
    this.over.abort();
    // A closed session takes no remote control: the computer may now be offline.
    this.publishControlChange();
  }

  /**
   * A failed write means this device's connection is gone (it dropped while a reply or an event
   * was on its way): the session closes and the daemon keeps serving every other session.
   */
  private write(line: Parameters<LineWriter['write']>[0]): Promise<void> {
    if (!this.writer || this.closed) return Promise.resolve();
    return this.writer.write(line).catch((error: unknown) => {
      if (this.closed) return;
      console.warn(`[session] writing to device ${this.device.deviceId} failed, closing its session:`, error instanceof Error ? error.message : error);
      this.close(CloseCode.normal, 'write failed');
    });
  }

  private async handleLine(line: string, finishActivity: () => void): Promise<void> {
    if (this.ending) return;
    let message;
    try {
      const refusal = oversizedMirrorReply(line);
      if (refusal) { await this.write(refusal); return; }
      message = decodeLine(line);
    } catch (error) {
      // A peer that breaks the wire format gets the reason and loses the connection.
      await this.write(errorReply(null, RpcErrorCode.invalidRequest, error instanceof ProtocolError ? error.message : 'Invalid message'));
      this.close(CloseCode.protocol, 'protocol violation');
      return;
    }
    if (!('method' in message)) {
      if (typeof message.id === 'string' && this.lateReplies.has(message.id)) {
        const late = this.lateReplies.get(message.id)!;
        late('result' in message ? message.result : new Error(message.error.message));
        this.lateReplies.delete(message.id);
        return;
      }
      const pending = typeof message.id === 'string' ? this.requests.get(message.id) : undefined;
      if (pending && 'error' in message) pending.reject(new RpcFailure(
        message.error.code === RpcErrorCode.outcomeUnknown ? RpcErrorCode.outcomeUnknown : RpcErrorCode.invalidParams, message.error.message));
      else if (pending && 'result' in message) pending.resolve(message.result);
      return;
    }
    if (this.deps.registry.quiescing || this.deps.router.stopping?.()) {
      if ('id' in message) await this.write(errorReply(message.id, RpcErrorCode.maintenance, 'Server maintenance in progress'));
      return;
    }
    if (this.greeted) touchDevice(this.deps.store, this.device.deviceId);
    if (message.method === 'session.presence' && !('id' in message)) {
      if (!this.greeted) return;
      const params = methods['session.presence'].params.parse(message.params);
      if (this.device.type === 'desktop' && params.computerTool) {
        this.deps.store.db.prepare(`INSERT INTO settings(key,value,updated_by_device_id,updated_at) VALUES(?,?,?,?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
          .run('computer-tool:' + this.device.deviceId, JSON.stringify(params.computerTool), this.device.deviceId, this.deps.store.now());
      }
      this.presence = {
        active: params.active,
        foregroundConversationId: params.foregroundConversationId ?? null,
        allowRemoteControl: params.allowRemoteControl ?? false,
      };
      // A presence that is not renewed ends: the computer is then offline to the other devices.
      clearTimeout(this.presenceExpiry);
      this.presenceExpiry = setTimeout(() => {
        this.presenceExpiry = undefined;
        this.publishControlChange();
      }, PRESENCE_TTL_MS);
      this.presenceExpiry.unref();
      this.publishControlChange();
      return;
    }
    if (!('id' in message) || message.method === 'event') return;
    const { id, method } = message;
    const deferred: Array<() => void> = [];
    try {
      const pending = this.dispatch(method, message.dataEpoch, message.params ?? {}, deferred, finishActivity);
      // A watch joins synchronously, before its snapshot or the writer can wait.
      const viewer = method === 'conversations.watch' ? this.viewing : undefined;
      const result = await pending;
      const reply = encodeLine({ jsonrpc: '2.0', id, result: result as never });
      await this.write(viewer ? () => viewer.active() ? reply : encodeLine({ jsonrpc: '2.0', id, result: { output: null } }) : reply);
    } catch (cause) {
      if (cause instanceof StorageFailure) throw cause;
      // A restore that stopped writers must restart after either reply, even after recovery.
      if (method !== 'backup.restore' && method !== 'backup.undoRestore') deferred.length = 0;
      const error = this.deps.router.failure(method, message.params, this.device, cause);
      if (error instanceof RpcFailure) {
        await this.write(errorReply(id, error.code, error.message));
      } else if (error instanceof FailureAnswer) {
        await this.write(encodeLine({ jsonrpc: '2.0', id, result: methods[method as RpcMethod].result.parse(error.result) as never }));
      } else {
        // The daemon keeps serving other requests; the device learns the request failed.
        console.error(`[session] ${method} failed:`, error);
        await this.write(errorReply(id, RpcErrorCode.internalError, `${method} failed on the server`));
      }
    }
    for (const work of deferred) work();
  }

  /** The data this server holds now; a restored backup gives it another one. */
  private dataEpoch(): string {
    const dataEpoch = getSetting(this.deps.store, 'dataEpoch');
    if (dataEpoch === undefined) throw new Error('Server identity has no dataEpoch');
    return dataEpoch;
  }

  /** Refuses a request about other data than the server holds. No receipt keeps the refusal. */
  private requireDataEpoch(requested: string): void {
    if (requested !== this.dataEpoch()) throw new RetryableRpcFailure(RpcErrorCode.dataEpochChanged, 'The server holds other data now');
  }

  private async dispatch(method: string, dataEpoch: string | undefined, rawParams: Record<string, unknown>, deferred: Array<() => void>,
    finishActivity: () => void): Promise<unknown> {
    if (method === 'session.hello') return this.hello(rawParams);
    if (!this.greeted) throw new RpcFailure(RpcErrorCode.helloRequired, 'Send session.hello first');
    if (dataEpoch === undefined) throw new RpcFailure(RpcErrorCode.invalidRequest, 'The request names no dataEpoch');
    this.requireDataEpoch(dataEpoch);
    if (method === 'events.subscribe') return this.subscribe(rawParams, deferred);
    const handler = this.deps.router.get(method);
    const durable = this.deps.router.durableHandler(method);
    const forward = this.deps.router.forward(method);
    if (!handler && !durable && !forward) throw new RpcFailure(RpcErrorCode.methodNotFound, `${method} is not available on this server`);
    const schemas = methods[method as RpcMethod];
    const params = schemas.params.parse(rawParams) as Record<string, unknown>;
    /** The device, while it is paired and the server holds the data of the request. */
    const currentDevice = () => {
      const device = getDevice(this.deps.store, this.device.deviceId);
      if (!device) {
        this.close(CloseCode.removed, 'device removed');
        throw new RpcFailure(RpcErrorCode.invalidRequest, 'This device was removed');
      }
      this.requireDataEpoch(dataEpoch);
      return device;
    };
    const finishPrepared: Array<() => void> = [];
    const context: MethodContext = {
      device: currentDevice(),
      session: this,
      afterReply: (work) => deferred.push(work),
      afterTransaction: (work) => finishPrepared.push(work),
      finishActivity,
    };
    this.deps.router.check(method, params, context.device);
    if (forward) return this.deps.idempotency.forward(context.device.deviceId, method, params, () => forward(params as never, context));
    if (durable) {
      return this.deps.idempotency.runDurable(context.device.deviceId, method, params, async (record: RecordResult) => {
        await durable(params as never, context, (target, result, at) => {
          currentDevice();
          record(target, schemas.result.parse(result), at);
        });
      }, finishActivity);
    }
    const invoke = () => {
      const result: unknown = handler!(params as never, context);
      if (result instanceof Conclusion) return result;
      return result instanceof Promise ? result.then(value => schemas.result.parse(value)) : schemas.result.parse(result);
    };
    const prepare = this.deps.router.preparation(method);
    const target = this.deps.router.commandTarget(method);
    let result: unknown;
    try {
      if (target) {
        const { deviceId } = context.device;
        const request = { deviceId, method: method as RpcMethod, params: params as DeviceRequest['params'] };
        const carryOut = (work: () => unknown) => runCommand(this.deps.store, request, () => target(params as never, context), (command) => {
          context.command = command;
          return work();
        }, () => this.deps.idempotency.run(deviceId, method, params, work));
        const prepareAndCarryOut = async () => {
          if (isConcluded(this.deps.store, request)) return carryOut(invoke);
          const work = await prepare!(params as never, context).then((prepared) => {
            context.prepared = prepared;
            return invoke;
          }, (error: unknown) => () => { throw error; });
          // The device can be removed and the data replaced while the preparation waits.
          context.device = currentDevice();
          return carryOut(work);
        };
        result = schemas.result.parse(await (prepare
          ? this.deps.idempotency.whilePreparing(deviceId, method, params, prepareAndCarryOut) : carryOut(invoke)));
      } else result = prepare ? await this.deps.idempotency.runPrepared(context.device.deviceId, method, params, async () => {
        context.prepared = await prepare(params as never, context);
        // The device can be removed and the data replaced while the preparation waits.
        context.device = currentDevice();
      }, invoke) : await this.deps.idempotency.run(context.device.deviceId, method, params, invoke);
    } finally {
      for (const work of finishPrepared) work();
    }
    await this.deps.router.afterCommit(method, params as never, result as never);
    return result;
  }

  private hello(rawParams: Record<string, unknown>): unknown {
    const params = methods['session.hello'].params.parse(rawParams);
    if (params.deviceId !== this.device.deviceId) {
      throw new RpcFailure(RpcErrorCode.invalidParams, 'deviceId does not belong to this connection');
    }
    this.greeted = checkCompatibility(params, this.deps.versions) === 'ok';
    if (this.greeted) recordDeviceSeen(this.deps.store, this.device.deviceId, params.platform, params.appVersion, params.protocolVersion);
    return methods['session.hello'].result.parse({
      serverId: this.deps.identity.serverId,
      serverVersion: this.deps.versions.serverVersion,
      protocolVersion: this.deps.versions.protocolVersion,
      minClientProtocol: this.deps.versions.minClientProtocol,
      capabilities: [...this.deps.versions.capabilities],
      serverTime: this.deps.store.now(),
      dataEpoch: this.dataEpoch(),
    });
  }

  /**
   * Replies with the current sequence number, then sends every kept event after `since` and
   * keeps sending new ones. Events published while the backlog is read are queued, so none is
   * lost or sent twice.
   */
  private subscribe(rawParams: Record<string, unknown>, deferred: Array<() => void>): unknown {
    const requested = methods['events.subscribe'].params.parse(rawParams).since;
    // A position past the last event means "from now" (a client with no position, or one
    // whose lists were just read again).
    const since = Math.min(requested, this.deps.events.currentSeq());
    this.unsubscribe?.();
    const queued: EventRecord[] = [];
    let live = false;
    let lastSent = since;
    const send = (event: EventRecord) => {
      if (event.type === 'conversation.output') {
        if (this.viewing?.active() && this.viewing.id === event.conversationId) this.output.send(eventLine(event));
        return;
      }
      if ((event.type === 'library.changed' || event.type === 'settings.changed') && this.device.type !== 'desktop') return;
      if (unkeptEvents.has(event.type)) {
        void this.write(eventLine(event));
        return;
      }
      if (event.seq <= lastSent) return;
      lastSent = event.seq;
      if (desktopEvents.has(event.type) && this.device.type !== 'desktop') return;
      if ((event.type === 'localStep.denied' || event.type === 'handoff.pendingChanged') &&
          (event.payload as { deviceId: string }).deviceId !== this.device.deviceId) return;
      void this.write(eventLine(event));
    };
    const stop = this.deps.events.listen((event) => (live || event.type === 'conversation.output' ? send(event) : queued.push(event)));
    let backlog: EventRecord[];
    try {
      backlog = this.deps.events.since(since);
    } catch (error) {
      stop();
      throw error;
    }
    this.unsubscribe = stop;
    deferred.push(() => {
      for (const event of backlog) send(event);
      for (const event of queued) send(event);
      live = true;
    });
    return { currentSeq: this.deps.events.currentSeq() };
  }
}

export type HttpConnectionHandler = (connection: LinkConnection) => Promise<void>;

export interface LinkServerDeps extends SessionDeps {
  endpoint: LinkEndpoint;
  transfers: TransferRegistry;
  /** abu-gate's identity on `abu-http/1`, set when the server's subdomain was registered. */
  gateEndpointId: () => string | undefined;
  http: HttpConnectionHandler;
}

/** Accepts iroh connections and routes them by ALPN. */
export class LinkServer {
  private readonly deps: LinkServerDeps;
  private readonly work = new Set<Promise<void>>();
  private stopping = false;
  private loop: Promise<void> | undefined;

  constructor(deps: LinkServerDeps) {
    this.deps = deps;
  }

  start(): void {
    this.loop = this.acceptLoop();
  }

  private async acceptLoop(): Promise<void> {
    for (;;) {
      let connection: LinkConnection;
      try {
        connection = await this.deps.endpoint.accept();
      } catch (error) {
        if (this.stopping) return;
        throw error;
      }
      this.track(connection, this.route(connection));
    }
  }

  /** A connection's failure ends that connection; the server keeps accepting others. */
  private track(connection: LinkConnection, work: Promise<void>): void {
    const isolated = work.catch((error: unknown) => {
      if (error instanceof StorageFailure) return fatal(error);
      if (!this.stopping) console.warn(`[link] ${connection.alpn} connection ended:`, error instanceof Error ? error.message : error);
      connection.close(CloseCode.normal, 'closed');
    });
    this.work.add(isolated);
    void isolated.finally(() => this.work.delete(isolated));
  }

  private async route(connection: LinkConnection): Promise<void> {
    if (this.deps.registry.quiescing) {
      connection.close(CloseCode.shutdown, 'server maintenance');
      return;
    }
    const remote = connection.remoteEndpointId;
    const gate = this.deps.gateEndpointId();
    if (connection.alpn === ALPN.http) {
      if (gate === undefined || remote !== gate) {
        connection.close(CloseCode.notPaired, 'not the connection service');
        return;
      }
      const finish = this.deps.registry.beginActivity();
      const remove = this.deps.registry.addForwarded(connection);
      try { await this.deps.http(connection); } finally { remove(); finish(); }
      return;
    }
    if (remote === gate) {
      connection.close(CloseCode.notPaired, 'the connection service cannot open sessions');
      return;
    }
    const device = deviceByPublicKey(this.deps.store, remote);
    if (!device) {
      connection.close(CloseCode.notPaired, 'not paired');
      return;
    }
    if (connection.alpn === ALPN.bulk) {
      const finish = this.deps.registry.beginActivity();
      const unregister = this.deps.registry.addConnection(device.deviceId, connection);
      try {
        await this.deps.transfers.serve(connection, device.deviceId, () => touchDevice(this.deps.store, device.deviceId));
      } finally {
        unregister();
        finish();
        if (!this.deps.registry.quiescing) touchDevice(this.deps.store, device.deviceId, true);
      }
      return;
    }
    if (connection.alpn !== ALPN.session) {
      connection.close(CloseCode.protocol, 'unsupported ALPN');
      return;
    }
    const session = new Session(connection, device, this.deps);
    this.deps.registry.add(session);
    try {
      await session.run();
    } finally {
      session.dispose();
      this.deps.registry.delete(session);
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.deps.transfers.stopRestoreUploads();
    for (const session of this.deps.registry.sessions()) session.close(CloseCode.shutdown, 'server stopping');
    await this.deps.endpoint.close();
    await this.loop;
    await Promise.allSettled([...this.work]);
  }
}
