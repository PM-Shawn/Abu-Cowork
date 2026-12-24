import { RpcErrorCode, type MovedInputs, type MoveEndedBy, type MoveStage } from '@abu/protocol';
import { RetryableRpcFailure } from '../link/rpcFailure';
import { getDevice } from '../store/devices';
import type { Store } from '../store/store';
import { appendEvent, recordedCommand, type TargetRequest } from './conversationLog';
import { refusalCodeOf } from './deviceCommands';
import { removeAfterCommit } from './fileOps';
import { handoffCheckpoint, stagedLedger } from './heldRuns';
import { offerInputs, returnOffered } from './inputs';
import { PENDING_MIRROR_PREFIX } from './mirrors';

// The move of a conversation to a computer, from the request that asks for it to the one command
// that ends it. `settings` holds the open move, `conversation_heads` its place in the
// conversation's commands: `move_seq` is the request, `package_version` the `move.ready` that
// fixed the package. An end is a completed `moveBack.complete` or a `move.ended`, which name the
// request as their target, so every later question about the move has the same answer.

export const pendingKey = (id: string) => 'handoff:pending:' + id;
export const readyKey = (id: string) => 'handoff:ready:' + id;
export const reservationKey = (id: string) => PENDING_MIRROR_PREFIX + id;
export const refusalKey = (id: string, requestId: string) => 'handoff:refusal:' + JSON.stringify([id, requestId]);

/** How long a package waits for its computer. */
const COMPLETION_LIMIT_MS = 24 * 60 * 60_000;

/** The request that asked for a move, and the computer that sent it. */
export interface PendingMove { id: string; deviceId: string }
export interface MoveIdentity { conversationId: string; requestId: string; deviceId: string }

/** What ended a move that its computer did not end itself; `by`: the device whose request did. */
export interface MoveCause { endedBy: MoveEndedBy; by?: string }

export type MoveEnd =
  | { move: 'cancelled' }
  | { move: 'failed'; moveCode: RpcErrorCode }
  | { move: 'superseded' } & Partial<MoveCause>;

/** The files a move back stages in the conversation's directory. */
export function stagedFiles(requestId: string): string[] {
  const staged = stagedLedger(requestId);
  return [staged, staged + '.new', staged + '.install', handoffCheckpoint(requestId)];
}

/** The move in any state; one whose preparation failed stays until its computer has read why. */
export function pendingHandoff(store: Store, id: string): PendingMove | undefined {
  const row = store.db.prepare('SELECT value,updated_by_device_id FROM settings WHERE key=?').get(pendingKey(id));
  return row && { id: String(row.value), deviceId: String(row.updated_by_device_id) };
}

/** The move that has not ended. */
export function activeHandoff(store: Store, id: string): PendingMove | undefined {
  return store.db.prepare('SELECT 1 FROM settings WHERE key=?').get(reservationKey(id)) && pendingHandoff(store, id);
}

/** The conversation's move to a computer that has not ended: whether its package is there for the computer. */
export function unfinishedMove(store: Store, id: string): { requestId: string; deviceId: string; state: 'preparing' | 'ready' } | undefined {
  const move = activeHandoff(store, id);
  if (!move) return undefined;
  const ready = store.db.prepare('SELECT value FROM settings WHERE key=?').get(readyKey(id))?.value === 'ready';
  return { requestId: move.id, deviceId: move.deviceId, state: ready ? 'ready' : 'preparing' };
}

/** A message that would join a conversation on its way to a computer waits until the move has ended. */
export function requireNotMoving(store: Store, id: string): void {
  if (activeHandoff(store, id)) throw new RetryableRpcFailure(RpcErrorCode.conversationBusy, 'The conversation is moving to a computer');
}

interface Head { seq: number; move_seq: number | null; package_version: number | null; writing_run_id: string | null }

function headOf(store: Pick<Store, 'db'>, id: string): Head | undefined {
  return store.db.prepare('SELECT seq, move_seq, package_version, writing_run_id FROM conversation_heads WHERE conversation_id = ?')
    .get(id) as unknown as Head | undefined;
}

/** Part of the request that asks for the move: the request's own command is the last one. */
export function openMove(store: Pick<Store, 'db'>, id: string): void {
  store.db.prepare('UPDATE conversation_heads SET move_seq = seq, package_version = NULL WHERE conversation_id = ?').run(id);
}

/** The version the package has once `readyMove` fixes it. */
export function nextPackageVersion(store: Pick<Store, 'db'>, id: string): number {
  return headOf(store, id)!.seq + 1;
}

export function packageVersion(store: Pick<Store, 'db'>, id: string): number | null {
  return headOf(store, id)?.package_version ?? null;
}

/**
 * The package is there and changes no more: the messages it lists are offered to the computer.
 * Call it in the transaction that writes the package, with the version the package names.
 */
export function readyMove(store: Store, id: string, inputs: MovedInputs, version: number): void {
  const move = pendingHandoff(store, id)!;
  const head = headOf(store, id)!;
  if (head.writing_run_id !== null) throw new Error(`The run ${head.writing_run_id} still writes the conversation ${id}`);
  offerInputs(store, id, inputs.positions.map(({ messageId }) => messageId));
  const { hold, positions } = inputs;
  const seq = appendEvent(store, id, 'move.ready', { requestId: move.id, hold, positions }, { deviceId: move.deviceId, requestId: move.id });
  if (seq !== version) throw new Error(`The package of ${id} names the version ${version} and became ready as ${seq}`);
  store.db.prepare('UPDATE conversation_heads SET package_version = ? WHERE conversation_id = ?').run(version, id);
}

/** Where the messages in the package stood before it was ready. Empty while there is none. */
export function offeredPlaces(store: Pick<Store, 'db'>, id: string): MovedInputs['positions'] {
  const ready = store.db.prepare(`SELECT c.outcome FROM conversation_heads h
    JOIN commands c ON c.conversation_id = h.conversation_id AND c.seq = h.package_version WHERE h.conversation_id = ?`).get(id);
  return ready ? (JSON.parse(String(ready.outcome)) as MovedInputs).positions : [];
}

/** Takes the package and the record of the open move away. */
export function clearMove(store: Pick<Store, 'db'>, id: string): void {
  store.db.prepare('DELETE FROM handoff_packages WHERE conversation_id=?').run(id);
  store.db.prepare('DELETE FROM settings WHERE key IN (?,?,?)').run(pendingKey(id), readyKey(id), reservationKey(id));
  store.db.prepare('UPDATE conversation_heads SET move_seq = NULL, package_version = NULL WHERE conversation_id = ?').run(id);
}

function endDetails(store: Store, move: PendingMove, end: MoveEnd): MoveStage {
  if (end.move !== 'superseded') return end;
  const { endedBy, by } = end;
  const device = by !== undefined && by !== move.deviceId ? getDevice(store, by) : undefined;
  return { move: 'superseded', ...(endedBy && { endedBy }), ...(device && { byDevice: device.name }) };
}

/**
 * Ends the conversation's move with nothing moved, within the caller's transaction: the messages it
 * offered and the run it held (`restore`) are back where they were. With `notice`, the reason the
 * preparation failed, the record stays for `handoff.pending`. `recorded` is false for a caller that
 * records the end together with what else it does to the conversation.
 */
export function closeMove(store: Store, id: string, end: MoveEnd, restore: () => void,
  { notice, recorded = true }: { notice?: string; recorded?: boolean } = {}): MoveIdentity | undefined {
  const move = pendingHandoff(store, id);
  if (!move) return undefined;
  const open = activeHandoff(store, id) !== undefined;
  returnOffered(store, id, offeredPlaces(store, id));
  clearMove(store, id);
  restore();
  const save = store.db.prepare(`INSERT INTO settings(key,value,updated_at,updated_by_device_id) VALUES(?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by_device_id=excluded.updated_by_device_id`);
  if (notice !== undefined) {
    save.run(pendingKey(id), move.id, store.now(), move.deviceId);
    save.run(readyKey(id), notice, store.now(), move.deviceId);
  } else save.run(refusalKey(id, move.id), end.move === 'failed' ? 'diskFull' : 'cancelled', store.now(), move.deviceId);
  if (open && recorded) appendEvent(store, id, 'move.ended', { ...endDetails(store, move, end) }, { deviceId: move.deviceId, requestId: move.id });
  removeAfterCommit(store, id, stagedFiles(move.id));
  return { conversationId: id, requestId: move.id, deviceId: move.deviceId };
}

/**
 * Where the move of the conversation is that the request asked for, or how it ended. Undefined when
 * the request never arrived, or asked for something else.
 */
export function moveStageOf(store: Store, id: string, { deviceId, requestId }: TargetRequest): MoveStage | undefined {
  const asked = recordedCommand(store, deviceId, requestId);
  if (asked?.kind !== 'moveBack.request' || asked.conversationId !== id) return undefined;
  const refusal = refusalCodeOf(asked.outcome);
  if (refusal !== undefined) return { move: 'refused', moveCode: refusal };
  const ended = store.db.prepare(`SELECT kind, outcome FROM commands WHERE target_device_id = ? AND target_request_id = ?
    AND (kind = 'move.ended' OR (kind = 'moveBack.complete' AND json_type(outcome, '$.refusal') IS NULL)) ORDER BY seq LIMIT 1`).get(deviceId, requestId);
  if (ended) return ended.kind === 'move.ended' ? JSON.parse(String(ended.outcome)) as MoveStage : { move: 'completed' };
  const head = headOf(store, id);
  if (head?.move_seq !== asked.seq) throw new Error(`The move ${requestId} of ${id} has no recorded end`);
  return head.package_version === null ? { move: 'preparing' } : { move: 'ready', packageVersion: head.package_version };
}

/** The conversations whose package no computer has taken for a day. */
export function expiredMoves(store: Pick<Store, 'db' | 'now'>): string[] {
  return store.db.prepare(`SELECT h.conversation_id AS id FROM conversation_heads h
    JOIN commands c ON c.conversation_id = h.conversation_id AND c.seq = h.package_version WHERE c.at <= ?`)
    .all(store.now() - COMPLETION_LIMIT_MS).map(row => String(row.id));
}
