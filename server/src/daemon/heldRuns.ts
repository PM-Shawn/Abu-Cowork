import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordWork, type Store } from '../store/store';
import { renameAfterCommit } from './fileOps';
import { enqueue, publishPrefix } from './queue';
import { conversationDirectory, RUN_STATE_FILENAME } from './runState';

// A run that stopped for a move back to a computer is held, its state recorded under
// `handoff:held-run:<conversation>`, until the move completes or is cancelled. A cancelled
// move returns it to the state it had; one held at a running step boundary continues from
// the state file saved there (`handoff-<request>.boundary`).

export const heldRunKey = (id: string) => 'handoff:held-run:' + id;
/** The run's state file at the step boundary where the move back stopped it. */
export const handoffCheckpoint = (requestId: string) => 'handoff-' + requestId + '.boundary';
/** The ledger staged for a move back. */
export const stagedLedger = (requestId: string) => 'handoff-' + requestId + '.jsonl';

export interface HeldRun {
  runId: string;
  requestId: string;
  state: 'queued' | 'running' | 'waiting';
  approvals: string[];
  questions: string[];
}

export function holdRun(store: Store, held: HeldRun, conversationId: string): void {
  store.db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)').run(heldRunKey(conversationId), JSON.stringify(held), store.now());
}

export function heldRun({ db }: Pick<Store, 'db'>, id: string): HeldRun | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(heldRunKey(id));
  return row && JSON.parse(String(row.value)) as HeldRun;
}

/**
 * Returns the conversation's held run to the state it had before the move back, within the
 * caller's transaction; the state file of a running step boundary is moved back once it commits.
 */
export function restoreHeldRun(store: Store, id: string): HeldRun | undefined {
  const row = store.db.prepare('DELETE FROM settings WHERE key=? RETURNING value').get(heldRunKey(id));
  if (!row) return;
  const held = JSON.parse(String(row.value)) as HeldRun;
  const { db } = store;
  const state = held.state === 'running' ? 'queued' : held.state;
  if (held.state === 'running') {
    const checkpoint = join(conversationDirectory(store.dataDir, id), handoffCheckpoint(held.requestId));
    const { revision } = JSON.parse(readFileSync(checkpoint, 'utf8')) as { revision: number };
    renameAfterCommit(store, id, handoffCheckpoint(held.requestId), RUN_STATE_FILENAME);
    db.prepare('UPDATE runs SET state_revision=? WHERE id=?').run(revision, held.runId);
    enqueue(store, held.runId);
  }
  for (const table of ['approvals', 'questions'] as const) {
    const reopen = db.prepare(`UPDATE ${table} SET state='pending',revision=revision-1 WHERE id=? AND run_id=? AND state='cancelled'`);
    for (const item of held[table]) reopen.run(item, held.runId);
  }
  db.prepare('UPDATE runs SET state=? WHERE id=?').run(state, held.runId);
  db.prepare('UPDATE conversations SET status = ?, updated_at = ? WHERE id = ?').run(state, store.now(), id);
  // Backup restoration runs without a live service. Its next startup publishes this state.
  recordWork(store, publishPrefix + held.runId, true);
  return held;
}
