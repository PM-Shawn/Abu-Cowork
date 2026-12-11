import { existsSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { RpcErrorCode } from '@abu/protocol';
import { RpcFailure } from '../link/rpcFailure';
import type { Store } from '../store/store';
import { conversationDirectory } from './runState';

// A handoff change commits its SQLite records first and changes the conversation's files
// afterwards. Its transaction records each file change in `handoff_file_ops`; the changes run
// once it commits, and `applyFileOps` at the next start finishes the ones a stop or a failure
// left. A failed change stays recorded, and the conversation takes no handoff request until
// the next start has made it. Each change repeats safely: a rename whose source is gone and
// the removal of a missing file have already happened.

interface FileOp { id: number; conversationId: string; kind: 'rename' | 'remove'; source: string; target: string | null }

function record(store: Store, conversationId: string, kind: FileOp['kind'], source: string, target: string | null): void {
  const { lastInsertRowid } = store.db.prepare('INSERT INTO handoff_file_ops(conversation_id,kind,source,target) VALUES(?,?,?,?)')
    .run(conversationId, kind, source, target);
  const op: FileOp = { id: Number(lastInsertRowid), conversationId, kind, source, target };
  store.afterCommit(() => {
    // A change recorded before this one is still unfinished: both wait for the next start, in order.
    if (store.db.prepare('SELECT 1 FROM handoff_file_ops WHERE conversation_id=? AND id<?').get(conversationId, op.id)) throw unfinishedFailure();
    apply(store, op);
  });
}

/** Renames a file of the conversation, replacing `target`, once the current transaction commits. */
export function renameAfterCommit(store: Store, conversationId: string, source: string, target: string): void {
  record(store, conversationId, 'rename', source, target);
}

/** Removes files of the conversation once the current transaction commits. */
export function removeAfterCommit(store: Store, conversationId: string, names: readonly string[]): void {
  for (const name of names) record(store, conversationId, 'remove', name, null);
}

function apply(store: Store, op: FileOp): void {
  const directory = conversationDirectory(store.dataDir, op.conversationId);
  const source = join(directory, op.source);
  if (op.kind === 'remove') rmSync(source, { force: true });
  else if (existsSync(source)) renameSync(source, join(directory, op.target!));
  store.db.prepare('DELETE FROM handoff_file_ops WHERE id=?').run(op.id);
}

/** At start: carries out every recorded file change in order; each record goes once its change is made. */
export function applyFileOps(store: Store): void {
  const rows = store.db.prepare('SELECT id,conversation_id,kind,source,target FROM handoff_file_ops ORDER BY id').all();
  for (const row of rows) {
    apply(store, { id: Number(row.id), conversationId: String(row.conversation_id), kind: row.kind as FileOp['kind'],
      source: String(row.source), target: row.target === null ? null : String(row.target) });
  }
}

function unfinishedFailure(): RpcFailure {
  return new RpcFailure(RpcErrorCode.internalError, 'The conversation has file changes that did not finish; they finish when the server restarts');
}

/** Refuses a handoff request of a conversation whose file changes wait for the next start. */
export function requireFinishedFileOps(store: Store, conversationId: string): void {
  if (store.db.prepare('SELECT 1 FROM handoff_file_ops WHERE conversation_id=? LIMIT 1').get(conversationId)) throw unfinishedFailure();
}
