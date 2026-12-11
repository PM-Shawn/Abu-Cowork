import { existsSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from '../store/store';
import { conversationDirectory } from './runState';

// A handoff change commits its SQLite records first and changes the conversation's files
// afterwards. Its transaction records each file change in `handoff_file_ops`; the changes run
// once it commits, and `applyFileOps` at the next start finishes the ones a stop interrupted.
// Each change repeats safely: a rename whose source is gone and the removal of a missing file
// have already happened.

function record(store: Store, conversationId: string, kind: 'rename' | 'remove', source: string, target: string | null): void {
  store.db.prepare('INSERT INTO handoff_file_ops(conversation_id,kind,source,target) VALUES(?,?,?,?)').run(conversationId, kind, source, target);
  store.afterCommit(() => applyFileOps(store));
}

/** Renames a file of the conversation, replacing `target`, once the current transaction commits. */
export function renameAfterCommit(store: Store, conversationId: string, source: string, target: string): void {
  record(store, conversationId, 'rename', source, target);
}

/** Removes files of the conversation once the current transaction commits. */
export function removeAfterCommit(store: Store, conversationId: string, names: readonly string[]): void {
  for (const name of names) record(store, conversationId, 'remove', name, null);
}

/** Carries out the recorded file changes in order; each record goes once its change is made. */
export function applyFileOps(store: Store): void {
  const rows = store.db.prepare('SELECT id,conversation_id,kind,source,target FROM handoff_file_ops ORDER BY id').all();
  for (const row of rows) {
    const directory = conversationDirectory(store.dataDir, String(row.conversation_id));
    const source = join(directory, String(row.source));
    if (row.kind === 'remove') rmSync(source, { force: true });
    else if (existsSync(source)) renameSync(source, join(directory, String(row.target)));
    store.db.prepare('DELETE FROM handoff_file_ops WHERE id=?').run(row.id);
  }
}
