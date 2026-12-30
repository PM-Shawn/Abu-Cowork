import { randomUUID } from 'node:crypto';
import { INPUT_CHUNK_BYTES, RpcErrorCode, type ConversationSnapshot } from '@abu/protocol';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import type { MethodRouter, Session } from '../link/session';
import type { Store } from '../store/store';
import { conversationNow } from './conversationNow';
import { requireFinishedFileOps } from './fileOps';
import { readConversationGoal } from './goals';
import { conversationBundle } from './handoff';
import { positionOf, preparationOf, recordOf } from './inputRecords';
import type { InputRow } from './inputs';
import { unfinishedMove } from './moves';
import { startedRunService, type RunService } from './runs';
import { rejectReservedConversationId } from './workspaces';

const IDLE_MS = 5 * 60_000;
const OPEN_LIMIT = 20;

/**
 * The conversation at this moment. It is read without a pause, and a worker writes the files only
 * after the daemon has recorded that it will: while none is recorded, the files and the database
 * belong together.
 */
export function conversationSnapshotOf(store: Store, runs: RunService, deviceId: string, conversationId: string): ConversationSnapshot {
  if (store.db.prepare('SELECT 1 FROM conversation_heads WHERE conversation_id = ? AND writing_run_id IS NOT NULL').get(conversationId)) {
    throw new RetryableRpcFailure(RpcErrorCode.conversationBusy, 'A run is writing the conversation');
  }
  const { files } = conversationBundle(store, runs, conversationId, 'saved');
  const now = conversationNow(store, deviceId, conversationId);
  const move = unfinishedMove(store, conversationId);
  const run = runs.currentRun(conversationId)?.input_id;
  const goal = readConversationGoal(store, conversationId)?.state;
  const rows = store.db.prepare('SELECT * FROM inputs WHERE conversation_id = ? ORDER BY position').all(conversationId) as unknown as InputRow[];
  return {
    version: { seq: now.seq, contentRevision: now.contentRevision },
    now,
    ...(move && { move: { requestId: move.requestId, state: move.state, mine: move.deviceId === deviceId } }),
    ...(run && { run }),
    ...(goal && { goal: { goalId: goal.id, phase: goal.phase } }),
    preparation: preparationOf(store, conversationId),
    hold: now.hold,
    files,
    records: rows.map(row => recordOf(store, row)),
    positions: rows.map(row => positionOf(store, row, deviceId)),
  };
}

interface OpenSnapshot { conversationId: string; data: Buffer; nextOffset: number; timer: NodeJS.Timeout }

export function registerSnapshotMethod(router: MethodRouter, store: Store, get: () => RunService | undefined): void {
  const runs = startedRunService(get);
  router.guard('conversations.snapshot', ({ conversationId }) => {
    rejectReservedConversationId(conversationId);
    requireFinishedFileOps(store, conversationId);
  });
  const opened = new WeakMap<Session, Map<string, OpenSnapshot>>();
  router.register('conversations.snapshot', (params, { device: { deviceId }, session }) => {
    const { conversationId, offset } = params;
    if (!store.db.prepare('SELECT 1 FROM conversations WHERE id = ? AND deleted_at IS NULL').get(conversationId)) {
      throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
    }
    const open = opened.get(session) ?? new Map<string, OpenSnapshot>();
    opened.set(session, open);
    const snapshotId = 'snapshotId' in params ? params.snapshotId : randomUUID();
    if (!('snapshotId' in params)) {
      if (open.size >= OPEN_LIMIT) throw new RpcFailure(RpcErrorCode.invalidRequest, 'Too many open conversation snapshots');
      open.set(snapshotId, {
        conversationId, data: Buffer.from(JSON.stringify(conversationSnapshotOf(store, runs(), deviceId, conversationId))), nextOffset: 0,
        timer: setTimeout(() => open.delete(snapshotId), IDLE_MS).unref(),
      });
    }
    const snapshot = open.get(snapshotId);
    if (snapshot?.conversationId !== conversationId) throw new RpcFailure(RpcErrorCode.snapshotExpired, 'The conversation snapshot has expired');
    if (snapshot.nextOffset !== offset) throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid snapshot offset');
    const part = snapshot.data.subarray(offset, offset + INPUT_CHUNK_BYTES);
    snapshot.nextOffset += part.length;
    const nextOffset = snapshot.nextOffset < snapshot.data.length ? snapshot.nextOffset : null;
    if (nextOffset === null) {
      clearTimeout(snapshot.timer);
      open.delete(snapshotId);
    } else snapshot.timer.refresh();
    return { snapshotId, data: part.toString('base64'), nextOffset, now: conversationNow(store, deviceId, conversationId) };
  });
}
