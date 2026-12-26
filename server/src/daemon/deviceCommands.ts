import { RpcErrorCode, type CommandKind, type RpcMethod } from '@abu/protocol';
import { requestDigest } from '../link/idempotency';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import type { Store } from '../store/store';
import { answerOf, Conclusion, UnrecordedAnswer } from './commandAnswers';
import { isRevokedRequest, recordedCommand, withCommandSeq, type CommandOutcome, type RecordedCommand } from './conversationLog';

/** The conversation a device's request changes. */
export interface CommandTarget {
  conversationId: string;
  kind: CommandKind;
  /** The request of the same device that this one ends or takes back. */
  targetRequestId?: string;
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

/** The commands after which the request that made the conversation can still be taken back together with it. */
const OF_ITS_MAKER: ReadonlySet<CommandKind> = new Set<CommandKind>(['create', 'input.revoke', 'delete']);

/** A conclusion that answers a refusal in its own words. */
function isRefusal(outcome: CommandOutcome): boolean {
  return 'live' in outcome && (outcome.result as Record<string, unknown>).outcome === 'refused';
}

/** The code of a recorded refusal, whichever way it was answered; undefined for an accepted command. */
export function refusalCodeOf(outcome: CommandOutcome): RpcErrorCode | undefined {
  if ('refusal' in outcome) return outcome.refusal.code;
  if (!isRefusal(outcome)) return undefined;
  return (outcome.result as { refusalCode?: RpcErrorCode }).refusalCode ?? RpcErrorCode.invalidParams;
}

type Answered = Pick<RecordedCommand, 'kind' | 'conversationId'> & { outcome: Exclude<CommandOutcome, { refusal: unknown }> };

/** What an accepted command answers now. */
export function commandAnswer(store: Store, deviceId: string, { kind, conversationId, outcome }: Answered, replayed: boolean): unknown {
  return outcome.live ? answerOf(store, deviceId, { kind, conversationId, result: outcome.result as Record<string, unknown> }, replayed) : outcome.result;
}

/** The answer of a recorded command, or its refusal, thrown. */
function answer(store: Store, deviceId: string, { outcome, ...command }: Pick<RecordedCommand, 'kind' | 'conversationId' | 'outcome'>,
  replayed: boolean): unknown {
  if ('refusal' in outcome) throw new RpcFailure(outcome.refusal.code, outcome.refusal.message);
  return commandAnswer(store, deviceId, { ...command, outcome }, replayed);
}

/** The request was carried out or refused already, or the device took it back: nothing of it is left to do. */
export function isConcluded(store: Store, { deviceId, params: { clientRequestId } }: DeviceRequest): boolean {
  return recordedCommand(store, deviceId, clientRequestId) !== undefined || isRevokedRequest(store, deviceId, clientRequestId);
}

/**
 * Carries out a device's request about a conversation and records its outcome as the
 * conversation's next command, in one transaction. A request sent again gets the outcome it had,
 * however long ago that was; one with other content under the same id is a conflict. A refusal
 * is an outcome as well. A `RetryableRpcFailure` and an unexpected error record nothing, so the
 * request can be sent again; so does an `UnrecordedAnswer`, which is the answer. A request the
 * device took back is refused. A request with no `target` changes no conversation and goes to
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
    return answer(store, deviceId, earlier, true);
  }
  if (isRevokedRequest(store, deviceId, params.clientRequestId)) {
    throw new RpcFailure(RpcErrorCode.createAbandoned, 'The device took this request back');
  }
  const command = target();
  if (!command) return unrecorded();
  const { conversationId, kind, targetRequestId, refusalOf } = command;
  const carryOut = (): CommandOutcome => {
    const { seq, result: outcome } = withCommandSeq(store, conversationId, () => store.transaction<CommandOutcome>(() => {
      const result = work(command);
      if (result instanceof Promise) throw new Error('A command must finish inside its database transaction');
      return result instanceof Conclusion ? { result: result.result, live: true } : { result };
    }, error => {
      if (error instanceof UnrecordedAnswer) throw error;
      const refusal = error instanceof RpcFailure ? error : refusalOf?.(error);
      // A computer repeats a mirror under new ids until the server takes it, so a refused one leaves no record.
      if (!refusal || refusal instanceof RetryableRpcFailure || kind === 'mirror.first') throw error;
      return { refusal: { code: refusal.code, message: refusal.message } };
    }));
    const accepted = 'result' in outcome;
    store.db.prepare(`INSERT INTO commands (conversation_id, seq, device_id, request_id, kind, digest, target_device_id, target_request_id, outcome, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(conversationId, seq, deviceId, params.clientRequestId, kind, digest,
      targetRequestId === undefined ? null : deviceId, targetRequestId ?? null, JSON.stringify(outcome), store.now());
    if (accepted && !OF_ITS_MAKER.has(kind) && !isRefusal(outcome)) {
      store.db.prepare('UPDATE conversation_heads SET foreign_seq = COALESCE(foreign_seq, ?) WHERE conversation_id = ?').run(seq, conversationId);
    }
    command.recorded?.(accepted);
    return outcome;
  };
  return store.request(() => {
    const done = store.transaction<{ outcome: CommandOutcome } | { undone: UnrecordedAnswer }>(() => ({ outcome: carryOut() }), error => {
      if (error instanceof UnrecordedAnswer) return { undone: error };
      throw error;
    });
    // The state is read, and a refusal thrown, once the transaction has ended.
    return 'undone' in done ? done.undone.answer() : answer(store, deviceId, { kind, conversationId, outcome: done.outcome }, false);
  });
}
