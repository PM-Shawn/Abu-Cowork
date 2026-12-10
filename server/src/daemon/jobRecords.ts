import type { EnvJobRecord } from '../env/backgroundJobs';
import type { Store } from '../store/store';

// The record store behind `EnvBackgroundJobs` (`env.job.*`). Reads come from memory;
// writes reach the `background_jobs` table at most once a second while a command
// prints, and at once when it ends or its record goes. After a restart a command that
// had not ended reads as interrupted with the output written before the restart.

const FLUSH_DELAY_MS = 1_000;

export class JobRecords {
  private readonly store: Store;
  private readonly rows = new Map<string, EnvJobRecord>();
  private readonly dirty = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(store: Store) {
    this.store = store;
    const saved = store.db.prepare('SELECT record FROM background_jobs').all() as Array<{ record: string }>;
    for (const { record } of saved) {
      const row = JSON.parse(record) as EnvJobRecord;
      this.rows.set(row.jobId, row);
    }
  }

  get(id: string): EnvJobRecord | undefined {
    return this.rows.get(id);
  }

  values(): IterableIterator<EnvJobRecord> {
    return this.rows.values();
  }

  set(id: string, row: EnvJobRecord): void {
    this.rows.set(id, row);
    this.dirty.add(id);
    if (row.done) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), FLUSH_DELAY_MS);
  }

  delete(id: string): void {
    this.rows.delete(id);
    this.dirty.add(id);
    this.flush();
  }

  /** Writes every changed record now. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.dirty.size) return;
    this.store.transaction(() => {
      for (const id of this.dirty) {
        const row = this.rows.get(id);
        if (row) {
          this.store.db.prepare('INSERT OR REPLACE INTO background_jobs (job_id, conversation_id, record) VALUES (?, ?, ?)')
            .run(id, row.scope, JSON.stringify(row));
        } else {
          this.store.db.prepare('DELETE FROM background_jobs WHERE job_id = ?').run(id);
        }
      }
    });
    this.dirty.clear();
  }
}
