import { existsSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { RpcErrorCode } from '@abu/protocol';
import { RpcFailure } from '../link/rpcFailure';
import { storageOperation, type Store } from '../store/store';
import { conversationDirectory } from './runState';

// A handoff change commits its SQLite records first and changes the conversation's files
// afterwards. Its transaction records each file change in `handoff_file_ops`; the changes run
// once it commits, and `applyFileOps` at the next start finishes the ones a stop or a failure
// left. A failed change stays recorded, and the conversation takes no handoff or run request
// and starts no run until the next start has made it. Each change repeats safely: a rename
// whose source is gone and the removal of a missing file have already happened.

/** The suffix of a transferred file until its transfer commits. */
export const INCOMING = '.incoming';

interface FileOp { id: number; conversationId: string; kind: 'rename' | 'remove'; source: string; target: string | null }

const finishedListeners = new WeakMap<Store, Set<(conversationId: string) => void>>();

/** Calls `listener` each time the last recorded file change of a conversation is made; returns the unsubscribe. */
export function onFileOpsFinished(store: Store, listener: (conversationId: string) => void): () => void {
  const listeners = finishedListeners.get(store) ?? new Set();
  finishedListeners.set(store, listeners);
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function record(store: Store, conversationId: string, kind: FileOp['kind'], source: string, target: string | null): void {
  const { lastInsertRowid } = store.db.prepare('INSERT INTO handoff_file_ops(conversation_id,kind,source,target) VALUES(?,?,?,?)')
    .run(conversationId, kind, source, target);
  const op: FileOp = { id: Number(lastInsertRowid), conversationId, kind, source, target };
  store.afterCommit(() => {
    // A change recorded before this one is still unfinished: both wait for the next start, in order.
    if (store.db.prepare('SELECT 1 FROM handoff_file_ops WHERE conversation_id=? AND id<?').get(conversationId, op.id)) throw unfinishedFailure();
    apply(store, op);
    if (store.db.prepare('SELECT 1 FROM handoff_file_ops WHERE conversation_id=?').get(conversationId)) return;
    for (const listener of finishedListeners.get(store) ?? []) listener(conversationId);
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
  if (op.kind === 'remove') storageOperation('Remove handoff file', () => rmSync(source, { force: true }));
  else if (existsSync(source)) storageOperation('Replace handoff file', () => renameSync(source, join(directory, op.target!)));
  store.db.prepare('DELETE FROM handoff_file_ops WHERE id=?').run(op.id);
}

/**
 * At start: carries out every recorded file change in order, each record going once its change
 * is made, then removes the transferred files no record names: a transfer that stopped before
 * its commit left them.
 */
export function applyFileOps(store: Store): void {
  const rows = store.db.prepare('SELECT id,conversation_id,kind,source,target FROM handoff_file_ops ORDER BY id').all();
  for (const row of rows) {
    apply(store, { id: Number(row.id), conversationId: String(row.conversation_id), kind: row.kind as FileOp['kind'],
      source: String(row.source), target: row.target === null ? null : String(row.target) });
  }
  const conversations = join(store.dataDir, 'conversations');
  if (!existsSync(conversations)) return;
  const named = store.db.prepare('SELECT 1 FROM handoff_file_ops WHERE conversation_id=? AND source=?');
  for (const entry of storageOperation('List conversations', () => readdirSync(conversations, { withFileTypes: true }))) {
    if (!entry.isDirectory()) continue;
    const conversationId = entry.name;
    const directory = conversationDirectory(store.dataDir, conversationId);
    for (const name of storageOperation('List handoff files', () => readdirSync(directory))) {
      if (!name.endsWith(INCOMING) && !name.endsWith(INCOMING + '.new')) continue;
      if (!named.get(conversationId, name)) storageOperation('Remove temporary handoff file', () => rmSync(join(directory, name), { force: true }));
    }
  }
}

function unfinishedFailure(): RpcFailure {
  return new RpcFailure(RpcErrorCode.fileChangesUnfinished, 'The conversation has file changes that did not finish; they finish when the server restarts');
}

/** Refuses a request of a conversation whose file changes wait for the next start: those here, or files that go back to what they held (`recoverRestores`). */
export function requireFinishedFileOps(store: Store, conversationId: string): void {
  if (store.db.prepare(`SELECT 1 FROM handoff_file_ops WHERE conversation_id=?
    UNION ALL SELECT 1 FROM rerun_restores WHERE conversation_id=? AND state='restoring' LIMIT 1`).get(conversationId, conversationId)) throw unfinishedFailure();
}
