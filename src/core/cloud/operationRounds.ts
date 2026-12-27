/**
 * Takes the records of what the person asked of the server (`operations.ts`) to their end: sends
 * each request until it has an answer, applies the answer on this computer and closes the record.
 * One round belongs to one connection. The records of a conversation go one after the other, and
 * conversations do not wait for each other.
 */
import { RpcErrorCode, type BulkUploadAck, type ConversationNow, type methods, type RpcMethod } from '@abu/protocol';
import type { z } from 'zod';
import { invokeCloud, isConnectionLoss, type CloudAction } from './bridge';
import {
  CloudRequestTimeoutError, CloudRequestWithdrawnError, CloudRpcError, type CallOptions, type CloudClient, type CloudEvent, type PairedServer,
} from './client';
import type { DataLine } from './dataLine';
import {
  nextOperation, sameLine, wasSent,
  type LocalTask, type NewOperation, type Operation, type OperationChange, type OperationKind, type StepResult,
} from './operations';

/** How long a request waits for its answer before it is sent again. A later answer is dropped. */
export const ANSWER_WAIT_MS = 60_000;
/** The wait before a request goes out again; each further wait doubles, up to the limit. */
export const RETRY_MS = 2_000;
export const RETRY_LIMIT_MS = 60_000;

/** The request got no lasting answer and is sent again later. */
export class TryAgain extends Error {}
/** The connection of the round is over. The records stay for the next one. */
export class RoundEnded extends Error {}

type Result<M extends RpcMethod> = z.output<(typeof methods)[M]['result']>;
export type Reply<M extends RpcMethod> = { record: Operation; result: Result<M> } | { record: Operation; refusal: CloudRpcError };

/** A record at its end: what the server answered, and the conversation as it is now. */
export interface OperationEnd {
  /** `settle` puts the newer record here when it changed it. */
  op: Operation;
  /** The record a revoke took back. */
  target?: Operation;
  /** Absent when nothing of the target had left this computer. */
  outcome?: NonNullable<Operation['outcome']>;
  /** The answer arrived in this round, or none was needed, so it is news. */
  isNew: boolean;
  /** This computer has other server data by now, or none: the server of the record can neither be read nor told anything. */
  left?: true;
}

/** What closes together with a record. */
export interface Following {
  /** Records that follow it. */
  open?: NewOperation[];
  /** The cloud does not run the message, and it waits on this computer for the person's decision. */
  offer?: boolean;
  /** The server has the message, and this computer keeps it until its copy of the conversation does. */
  accepted?: boolean;
  /** The messages of a move to the cloud that wait here now, each as shown on this computer. */
  drafts?: MessageDraft[];
}

export interface MessageDraft {
  messageId: string;
  opId: string;
  task: Omit<LocalTask, 'record'>;
}

export interface OperationHandler {
  /**
   * One step of a record that has no answer yet. False when there is nothing to do until the
   * person or another record changes something.
   */
  step(op: Operation, round: OperationRound): Promise<boolean>;
  /** What the answer changes on this computer. The application can close in the middle, and then all of it runs again. */
  settle?(end: OperationEnd): Promise<Following | undefined>;
  /** What begins once the record is gone. It does not happen when the application closes before it. */
  closed?(end: OperationEnd, following: Following | undefined): void;
}

export type OperationHandlers = Partial<Record<OperationKind, OperationHandler>>;

export const releaseUpload: OperationHandler = {
  async step(op, round) {
    const reply = await round.ask(op, 'uploads.release');
    if ('refusal' in reply) {
      const { code } = reply.refusal;
      // The server holds nothing under the request any more.
      if (code !== RpcErrorCode.alreadyHandled && code !== RpcErrorCode.notFound) throw reply.refusal;
      await round.conclude(reply.record, { accepted: false, answer: { code } });
      return true;
    }
    if (reply.result.state === 'busy') throw new TryAgain();
    await round.conclude(reply.record, { accepted: true, answer: reply.result });
    return true;
  },
};

/** Called whenever a record, or what the round knows of it, may have changed. */
const watchers = new Set<() => void>();

export function watchOperations(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => { watchers.delete(watcher); };
}

export function operationsChanged(): void {
  for (const watcher of watchers) watcher();
}

interface Loop {
  /** The record being worked on. */
  current?: string;
  /** Ends the wait for an answer. */
  waiting?: AbortController;
  /** Ends the wait before the next attempt. */
  wake?: () => void;
  /** The records were read again elsewhere since this loop read them. */
  changed: boolean;
  /** Another record goes first now. */
  overtaken: boolean;
}

export class OperationRound {
  readonly line: DataLine;
  private readonly client: Pick<CloudClient, 'call' | 'callRecorded'>;
  private readonly handlers: OperationHandlers;
  /** Brings what a run on the server works with up to date there. */
  private readonly prepareRuns: () => Promise<void>;
  private readonly loops = new Map<string, Loop>();
  /** The records whose answer arrived in this round: the conversation it tells of is the current one. */
  private readonly concluded = new Set<string>();
  /** Why a record goes no further in this round. The person, or the next connection, tries it again. */
  private readonly stops = new Map<string, unknown>();
  /** The bytes of a record's files that have arrived on the server. */
  private readonly sent = new Map<string, number>();
  /** The records whose last answer was that the conversation is busy. */
  private readonly busy = new Set<string>();
  /** The subjects whose next record waits for something beside its own requests. */
  private readonly resting = new Set<string>();
  private over = false;

  constructor(client: Pick<CloudClient, 'call' | 'callRecorded'>, line: DataLine, handlers: OperationHandlers, prepareRuns = async () => {}) {
    this.client = client;
    this.line = line;
    this.handlers = handlers;
    this.prepareRuns = prepareRuns;
  }

  stopOf(opId: string): unknown {
    return this.stops.get(opId);
  }

  /** The record goes no further in this round: `reason` is what the person is shown. */
  stop({ opId }: Pick<Operation, 'opId'>, reason: unknown): void {
    this.stops.set(opId, reason);
    operationsChanged();
  }

  /** The person has the record tried again. */
  async retry(opId: string): Promise<void> {
    this.stops.delete(opId);
    operationsChanged();
    await this.refresh();
  }

  /** Whether the record waits because the conversation is busy on the server. */
  busyOf(opId: string): boolean {
    return this.busy.has(opId);
  }

  private setBusy(opId: string, busy: boolean): void {
    if (this.busy.has(opId) === busy) return;
    if (busy) this.busy.add(opId);
    else this.busy.delete(opId);
    operationsChanged();
  }

  sentBytes(opId: string): number {
    return this.sent.get(opId) ?? 0;
  }

  progress(op: Operation, bytes: number): void {
    this.sent.set(op.opId, bytes);
    operationsChanged();
  }

  /** The connection ended: nothing is sent or saved any more. */
  end(): void {
    this.over = true;
    for (const loop of this.loops.values()) {
      loop.waiting?.abort();
      loop.wake?.();
    }
  }

  /** Reads the records and goes on with each conversation. Called at the start and after records were opened or changed. */
  async refresh(): Promise<void> {
    if (this.over) return;
    const all = await invokeCloud<Operation[]>('operations.list');
    if (this.over) return;
    for (const subject of new Set(all.map(op => op.subject))) {
      const loop = this.loops.get(subject);
      if (!loop) {
        void this.drive(subject);
        continue;
      }
      loop.changed = true;
      if (nextOperation(all, subject)?.opId === loop.current) continue;
      loop.overtaken = true;
      loop.waiting?.abort();
      loop.wake?.();
    }
  }

  /** Something happened to the conversation: a request waiting to be sent again goes out now, and a record that waits looks again. */
  wake(subject: string): void {
    const loop = this.loops.get(subject);
    if (loop) loop.wake?.();
    else if (this.resting.has(subject)) void this.drive(subject);
  }

  /** The person asks for the request again that has no answer yet: it goes out at once, under its own id. */
  resend(subject: string, opId: string): void {
    if (this.stops.has(opId)) {
      void this.retry(opId);
      return;
    }
    const loop = this.loops.get(subject);
    if (!loop) return;
    loop.overtaken = true;
    loop.waiting?.abort();
    loop.wake?.();
  }

  /** Works on the records of `subject` until none is left or the next one waits for something else. */
  async drive(subject: string): Promise<void> {
    const loop: Loop = { changed: false, overtaken: false };
    this.loops.set(subject, loop);
    this.resting.delete(subject);
    let wait = RETRY_MS;
    try {
      for (;;) {
        loop.changed = false;
        loop.overtaken = false;
        try {
          if (!await this.advance(subject, loop) && !loop.changed) {
            if (loop.current) this.resting.add(subject);
            return;
          }
          wait = RETRY_MS;
        } catch (error) {
          if (error instanceof RoundEnded) return;
          if (!(error instanceof TryAgain)) {
            // An error of the program or of the server: the person is told, and has the record tried again.
            if (loop.current !== undefined) this.stop({ opId: loop.current }, error);
            throw error;
          }
          if (loop.overtaken) {
            wait = RETRY_MS;
            continue;
          }
          await this.pause(loop, wait);
          if (this.over) return;
          wait = Math.min(wait * 2, RETRY_LIMIT_MS);
        }
      }
    } finally {
      this.loops.delete(subject);
    }
  }

  private async advance(subject: string, loop: Loop): Promise<boolean> {
    const all = await this.host<Operation[]>('operations.list');
    const op = nextOperation(all, subject);
    loop.current = op?.opId;
    if (!op || !sameLine(op.line, this.line) || this.stops.has(op.opId)) return false;
    if (!await this.host<boolean>('operations.lease', { opId: op.opId })) return false;
    const handler = this.handlers[op.kind];
    if (!handler) throw new Error(`Nothing works on a record of ${op.kind}`);
    const target = all.find(({ opId }) => opId === op.targetOpId);
    if (op.state !== 'concluded' && !(target && !wasSent(target))) return handler.step(op, this);

    const end: OperationEnd = {
      op, target, outcome: op.outcome && await this.latest(op, op.outcome),
      isNew: op.state !== 'concluded' || this.concluded.has(op.opId),
    };
    try {
      await closeRecord(end, handler, () => this.check());
    } catch (error) {
      this.check();
      // What this computer reads to apply the answer waits like a request of the record.
      if (isConnectionLoss(error) || passes(error)) throw new TryAgain();
      throw error;
    }
    // Records of other conversations may have waited for this one, or have been opened with its end.
    await this.refresh();
    return true;
  }

  /** The answer as it stands: one saved before this round is read again first, because the conversation went on since. */
  private async latest(op: Operation, outcome: NonNullable<Operation['outcome']>): Promise<NonNullable<Operation['outcome']>> {
    // The answers of these tell nothing of a conversation.
    if (this.concluded.has(op.opId) || op.kind === 'releaseUpload' || op.kind === 'backupSaved' || op.kind === 'restoreFiles') return outcome;
    const found = await this.resultOf(op);
    return { ...outcome, now: found.now, ...(found.known && found.outcome === 'accepted' && { answer: found.result }) };
  }

  /** What the server recorded for the request of `op`, and the conversation now. */
  async resultOf(op: Operation) {
    const found = await this.read(op, 'commands.result', { requestId: String(op.params.clientRequestId), conversationId: op.subject });
    if (!('now' in found)) throw new Error('The server answered without the state of the conversation');
    return found;
  }

  /** Sends a request of the record, saved as sent before it leaves. Without `method`, its own request. */
  async ask<M extends RpcMethod>(op: Operation, method: M, params: Operation['params'] = op.params): Promise<Reply<M>> {
    // What the person may still take back depends on whether the request has left.
    const onSent = op.askedAt === undefined ? operationsChanged : undefined;
    const reply = await this.within(op, options =>
      this.client.callRecorded({ opId: op.opId, version: op.version }, method, params as z.input<(typeof methods)[M]['params']>, { ...options, onSent }));
    if (!reply.sent) {
      if (reply.reason === 'otherLine') throw new RoundEnded();
      if (reply.reason !== 'changed' && reply.reason !== 'notNext' && reply.reason !== 'notRead') {
        throw new Error(`The record of ${op.kind} may not send ${method}: ${reply.reason}`);
      }
      // Another record goes first, this one moved on, or the conversation did: all is read again at once.
      this.loops.get(op.subject)!.overtaken = true;
      throw new TryAgain();
    }
    const refusal = 'refusal' in reply ? reply.refusal : undefined;
    this.setBusy(op.opId, refusal?.code === RpcErrorCode.conversationBusy);
    if (!('refusal' in reply)) return { record: reply.record, result: reply.result };
    if (passes(reply.refusal)) throw new TryAgain();
    // One request id stands for one request: this is an error of the program. A request to run the
    // conversation again is told this way as well that the conversation is another one than the person saw.
    if (reply.refusal.code === RpcErrorCode.requestConflict && method !== 'tasks.rerun') throw reply.refusal;
    return { record: reply.record, refusal: reply.refusal };
  }

  /** A request beside the record's own. It waits and is repeated as that one is. */
  read<M extends RpcMethod>(op: Operation, method: M, params: z.input<(typeof methods)[M]['params']>): Promise<Result<M>> {
    return this.within(op, options => this.client.call(method, params, options));
  }

  /**
   * Before a request that starts a run: the server has what the run works with. `prepareRuns` limits
   * the wait, and it ends at once when the person takes the record back.
   */
  prepareRun(op: Operation): Promise<void> {
    return this.within(op, ({ signal }) => new Promise<void>((resolve, reject) => {
      signal!.addEventListener('abort', () => reject(new CloudRequestWithdrawnError()), { once: true });
      this.prepareRuns().then(resolve, reject);
    }), null);
  }

  /** Sends bytes for the record, for as long as they take. */
  async transfer(action: CloudAction, request: Record<string, unknown>): Promise<void> {
    this.check();
    let ack: BulkUploadAck;
    try {
      ack = await invokeCloud<BulkUploadAck>(action, request);
    } catch (error) {
      this.check();
      if (isConnectionLoss(error)) throw new TryAgain();
      throw error;
    }
    this.check();
    if (ack.ok) return;
    // Any other reason is about this one transfer, and the next offer begins anew.
    if (ack.reason !== 'refused') throw new TryAgain();
    const refusal = new CloudRpcError(ack.error.code, ack.error.message);
    throw passes(refusal) ? new TryAgain() : refusal;
  }

  /** Saves the answer of the record. A record being taken back meanwhile goes by the answer of its revoke. */
  async conclude(op: Operation, outcome: { accepted: boolean; answer: unknown; now?: ConversationNow }): Promise<void> {
    if (await this.change(op, { event: 'conclude', outcome } as OperationChange)) this.concluded.add(op.opId);
  }

  /** One step of the record on this computer; undefined when the record is no longer the one read. */
  async change(op: Operation, change: OperationChange): Promise<Operation | undefined> {
    return this.step('operations.advance', { opId: op.opId, version: op.version, change });
  }

  /** The server named the upload the record began. */
  uploadBegun(op: Operation, uploadId: string): Promise<Operation | undefined> {
    return this.step('operations.uploadBegun', { opId: op.opId, version: op.version, uploadId });
  }

  /** Saves the package of a move to the cloud, which goes out as it is now. `params` are those of its request. */
  packed(op: Operation, params: Operation['params'], content: Operation['params']): Promise<Operation | undefined> {
    return this.step('operations.packed', { opId: op.opId, version: op.version, params, package: content });
  }

  /** Saves what the server prepared for a move to this computer. */
  received(op: Operation, content: Record<string, unknown>): Promise<Operation | undefined> {
    return this.step('operations.received', { opId: op.opId, version: op.version, package: content });
  }

  /** The files of the record go again, under a request the server has not seen, once it has released the earlier ones. */
  async newUpload(op: Operation): Promise<Operation | undefined> {
    const record = await this.step('operations.newUpload', { opId: op.opId, version: op.version });
    await this.refresh();
    return record;
  }

  private async step(action: CloudAction, request: Record<string, unknown>): Promise<Operation | undefined> {
    const { done, record } = await this.host<StepResult>(action, request);
    if (done) operationsChanged();
    return done ? record! : undefined;
  }

  private check(): void {
    if (this.over) throw new RoundEnded();
  }

  /** Asks the main process for something while the round lasts. */
  async host<T>(action: CloudAction, request: Record<string, unknown> = {}): Promise<T> {
    this.check();
    const value = await invokeCloud<T>(action, request);
    this.check();
    return value;
  }

  private async within<T>(op: Operation, send: (options: CallOptions) => Promise<T>, limit: number | null = ANSWER_WAIT_MS): Promise<T> {
    this.check();
    const loop = this.loops.get(op.subject)!;
    // The person took the record back between two requests of it.
    if (loop.overtaken) throw new TryAgain();
    const waiting = new AbortController();
    loop.waiting = waiting;
    const timer = limit === null ? undefined : setTimeout(() => waiting.abort(), limit);
    try {
      const value = await send({ signal: waiting.signal });
      this.check();
      return value;
    } catch (error) {
      this.check();
      if (error instanceof CloudRequestWithdrawnError || error instanceof CloudRequestTimeoutError || passes(error)) throw new TryAgain();
      if (isConnectionLoss(error)) throw new RoundEnded();
      throw error;
    } finally {
      clearTimeout(timer);
      loop.waiting = undefined;
    }
  }

  private pause(loop: Loop, wait: number): Promise<void> {
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        loop.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, wait);
      loop.wake = done;
    });
  }
}

/** Applies the end of a record on this computer and closes the record. */
async function closeRecord(end: OperationEnd, handler: OperationHandler, check = () => {}): Promise<void> {
  const following = await handler.settle?.(end);
  check();
  const { op } = end;
  const { done } = await invokeCloud<StepResult>('operations.finish', { opId: op.opId, version: op.version, ...following });
  if (!done) throw new Error(`The record of ${op.kind} changed while its answer was applied`);
  operationsChanged();
  handler.closed?.(end, following);
}

/** Closes a revoke whose record never left this computer, which needs no connection. */
export async function closeUnsent(opId: string, handlers: OperationHandlers): Promise<boolean> {
  const all = await invokeCloud<Operation[]>('operations.list');
  const op = all.find(record => record.opId === opId);
  const target = all.find(record => record.opId === op?.targetOpId);
  if (!op || !target || wasSent(target)) return false;
  await closeRecord({ op, target, isNew: true }, handlers[op.kind]!);
  return true;
}

/**
 * Closes a record of other server data than this computer has now: with its answer when it has one,
 * else without. The record stays when it changed meanwhile.
 */
export async function closeLeft(op: Operation, handlers: OperationHandlers): Promise<void> {
  let record = op;
  if (op.outcome === undefined) {
    const left = await invokeCloud<StepResult>('operations.advance', { opId: op.opId, version: op.version, change: { event: 'lineLeft' } });
    if (!left.done) return;
    record = left.record!;
  }
  const all = await invokeCloud<Operation[]>('operations.list');
  const target = all.find(({ opId }) => opId === op.targetOpId);
  await closeRecord({ op: record, target, outcome: record.outcome, isNew: false, left: true }, handlers[op.kind]!);
}

/** The server takes the same request later. */
function passes(error: unknown): boolean {
  return error instanceof CloudRpcError && (error.code === RpcErrorCode.maintenance || error.code === RpcErrorCode.conversationBusy);
}

/** The events after which the server may take a request it was too busy for. */
const FREED: ReadonlySet<string> = new Set(['run.state', 'handoff.pendingChanged']);

let current: OperationRound | undefined;

/** The round of the connection there is now. */
export const currentRound = (): OperationRound | undefined => current;

/** Records were opened or changed outside the round: it goes on with them, and whoever shows them reads them again. */
export async function refreshOperations(): Promise<void> {
  operationsChanged();
  await current?.refresh();
}

/** Starts the round of a connection; returns what ends it. */
export function startRound(client: CloudClient, server: PairedServer, { onEvent, handlers, prepareRuns }: {
  onEvent: (listener: (event: CloudEvent) => void) => () => void;
  handlers: OperationHandlers;
  prepareRuns: () => Promise<void>;
}): () => void {
  const line = { serverId: server.serverId, deviceId: server.deviceId, dataEpoch: client.hello!.dataEpoch };
  const round = new OperationRound(client, line, handlers, prepareRuns);
  current = round;
  const stopEvents = onEvent(event => { if (FREED.has(event.type) && event.conversationId !== undefined) round.wake(event.conversationId); });
  void round.refresh();
  operationsChanged();
  return () => {
    stopEvents();
    round.end();
    if (current === round) current = undefined;
    operationsChanged();
  };
}
