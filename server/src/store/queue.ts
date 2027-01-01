import type { Store } from './store';

export function enqueueRun(store: Store, runId: string): number {
  return store.transaction(() => Number(store.db.prepare(
    'INSERT INTO run_queue (run_id, enqueued_at) VALUES (?, ?)',
  ).run(runId, store.now()).lastInsertRowid));
}
