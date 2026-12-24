import { RpcErrorCode, type CommandKind, type RpcMethod } from '@abu/protocol';
import { requestDigest } from '../link/idempotency';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import type { Store } from '../store/store';

/** What the server did to a conversation by itself. */
export type ServerEventKind =
  | 'input.added' | 'input.running' | 'input.waiting' | 'input.requeued' | 'input.ended'
  | 'move.ready' | 'move.failed' | 'location.released' | 'restore';

export type CommandOutcome = { result: unknown } | { refusal: { code: RpcErrorCode; message: string } };

/** The conversation a device's request changes. */
export interface CommandTarget {
  conversationId: string;
  kind: CommandKind;
  /** The refusal an unexpected error of the command is recorded as. Without it such an error records nothing. */
  refusalOf?: (error: unknown) => RpcFailure;
  /** Runs with the command's record, in its transaction. */
  recorded?: (accepted: boolean) => void;
}

export interface DeviceRequest {
  deviceId: string;
  method: RpcMethod;
  params: Record<string, unknown> & { clientRequestId: string };
}

export interface RecordedCommand {
  kind: CommandKind;
  conversationId: string;
  seq: number;
  digest: string;
  outcome: CommandOutcome;
}

/** The conversations whose device command is being carried out, per store. */
const carriedOut = new WeakMap<object, Set<string>>();

/** Takes the conversation's next number. The conversation's copies are read again for it. */
function nextSeq({ db }: Pick<Store, 'db'>, conversationId: string): number {
  const { seq } = db.prepare(`INSERT INTO conversation_heads (conversation_id, seq) VALUES (?, 1)
    ON CONFLICT(conversation_id) DO UPDATE SET seq = seq + 1 RETURNING seq`).get(conversationId) as { seq: number };
  db.prepare('UPDATE conversations SET content_revision = content_revision + 1 WHERE id = ?').run(conversationId);
  return seq;
}

/** The run's worker is about to write the conversation's files. */
export function registerWrite(store: Pick<Store, 'db'>, conversationId: string, runId: string): void {
  store.db.prepare(`INSERT INTO conversation_heads (conversation_id, seq, writing_run_id) VALUES (?, 0, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET writing_run_id = excluded.writing_run_id`).run(conversationId, runId);
}

/** The write is done, or its worker has gone in the middle of it: copies of the conversation are read again. */
export function finishWrite({ db }: Pick<Store, 'db'>, conversationId: string): void {
  if (!db.prepare('UPDATE conversation_heads SET writing_run_id = NULL WHERE conversation_id = ? AND writing_run_id IS NOT NULL')
    .run(conversationId).changes) return;
  db.prepare('UPDATE conversations SET content_revision = content_revision + 1 WHERE id = ?').run(conversationId);
}

/** The writes the previous daemon's workers left unfinished. */
export function finishLeftWrites(store: Store): void {
  store.transaction(() => {
    const left = store.db.prepare('SELECT conversation_id FROM conversation_heads WHERE writing_run_id IS NOT NULL').all();
    for (const row of left) finishWrite(store, String(row.conversation_id));
  });
}

/** The command the request `requestId` of `deviceId` was recorded as. */
export function recordedCommand(store: Store, deviceId: string, requestId: string): RecordedCommand | undefined {
  const row = store.db.prepare('SELECT conversation_id, seq, kind, digest, outcome FROM commands WHERE device_id = ? AND request_id = ?')
    .get(deviceId, requestId) as { conversation_id: string; seq: number; kind: CommandKind; digest: string; outcome: string } | undefined;
  return row && { kind: row.kind, conversationId: row.conversation_id, seq: row.seq, digest: row.digest, outcome: JSON.parse(row.outcome) as CommandOutcome };
}

/** The result of a recorded command, or its refusal, thrown. */
function answer(outcome: CommandOutcome): unknown {
  if ('refusal' in outcome) throw new RpcFailure(outcome.refusal.code, outcome.refusal.message);
  return outcome.result;
}

/**
 * Carries out a device's request about a conversation and records its outcome as the
 * conversation's next command, in one transaction. A request sent again gets the outcome it had,
 * however long ago that was; one with other content under the same id is a conflict. A refusal
 * is an outcome as well. A `RetryableRpcFailure` and an unexpected error record nothing, so the
 * request can be sent again. A request with no `target` changes no conversation and goes to
 * `unrecorded`. The answer waits for the cleanup the command commits (`Store.request`).
 */
export function runCommand(store: Store, request: DeviceRequest, target: () => CommandTarget | undefined,
  work: (command: CommandTarget) => unknown, unrecorded: () => unknown): unknown {
  const { deviceId, method, params } = request;
  const digest = requestDigest(store, method, params);
  const earlier = recordedCommand(store, deviceId, params.clientRequestId);
  if (earlier) {
    if (earlier.digest !== digest) {
      throw new RetryableRpcFailure(RpcErrorCode.requestConflict, 'This clientRequestId was already used for a different request');
    }
    return answer(earlier.outcome);
  }
  const command = target();
  if (!command) return unrecorded();
  const { conversationId, kind, refusalOf } = command;
  // The refusal is thrown once the transaction that records it has committed.
  return store.request(() => answer(store.transaction<CommandOutcome>(() => {
    const running = carriedOut.get(store) ?? new Set<string>();
    carriedOut.set(store, running);
    running.add(conversationId);
    // The command comes before the events it leads to.
    const seq = nextSeq(store, conversationId);
    let outcome: CommandOutcome;
    try {
      outcome = store.transaction<CommandOutcome>(() => {
        const result = work(command);
        if (result instanceof Promise) throw new Error('A command must finish inside its database transaction');
        return { result };
      }, error => {
        const refusal = error instanceof RpcFailure ? error : refusalOf?.(error);
        // A computer repeats a mirror under new ids until the server takes it, so a refused one leaves no record.
        if (!refusal || refusal instanceof RetryableRpcFailure || kind === 'mirror.first') throw error;
        return { refusal: { code: refusal.code, message: refusal.message } };
      });
    } finally { running.delete(conversationId); }
    const accepted = 'result' in outcome;
    store.db.prepare(`INSERT INTO commands (conversation_id, seq, device_id, request_id, kind, digest, outcome, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(conversationId, seq, deviceId, params.clientRequestId, kind, digest, JSON.stringify(outcome), store.now());
    if (accepted && kind !== 'create') {
      store.db.prepare('UPDATE conversation_heads SET foreign_seq = COALESCE(foreign_seq, ?) WHERE conversation_id = ?').run(seq, conversationId);
    }
    command.recorded?.(accepted);
    return outcome;
  })));
}

/**
 * Records what the server did to the conversation; call it in the transaction that does it. An
 * input a device's command brings is part of that command.
 */
export function appendEvent(store: Pick<Store, 'db' | 'now'>, conversationId: string, kind: ServerEventKind, details: Record<string, unknown> = {}): void {
  if (kind === 'input.added' && carriedOut.get(store)?.has(conversationId)) return;
  store.db.prepare('INSERT INTO commands (conversation_id, seq, kind, outcome, at) VALUES (?, ?, ?, ?, ?)')
    .run(conversationId, nextSeq(store, conversationId), kind, JSON.stringify(details), store.now());
}
