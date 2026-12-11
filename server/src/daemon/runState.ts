import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { WORKER_ERROR_CODES } from '@abu/protocol/worker';
import type { Store } from '../store/store';
import { WorkerRequestFailure } from './workerProcess';

// The continuation state of a run (tech plan §3.2): `conversations/<id>/run-state.json`,
// replaced atomically, with `runs.state_revision` raised in the SQLite transaction that
// moves the new file into place. A missing revision counts as 0, and a run has no
// state until its worker saves revision 1.

export const RUN_STATE_FILENAME = 'run-state.json';

interface RunStateFile {
  revision: number;
  runId: string;
  state: Record<string, unknown>;
}

export interface SavedRunState {
  revision: number;
  state: Record<string, unknown>;
}

export function conversationDirectory(dataDir: string, conversationId: string): string {
  return join(dataDir, 'conversations', conversationId);
}

export function syncDirectory(directory: string): void {
  const fd = openSync(directory, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Creates `directory` and its missing parents, and syncs the parent of each directory it created. */
export function makeDirectory(directory: string, mode?: number): void {
  const target = resolve(directory);
  const first = mkdirSync(target, { recursive: true, mode });
  if (first === undefined) return;
  for (let created = target; ; created = dirname(created)) {
    if (!created.startsWith(first)) throw new Error(`Created ${first} outside ${target}`);
    syncDirectory(dirname(created));
    if (created === first) return;
  }
}

export class RunStateStore {
  private readonly store: Store;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(store: Store) {
    this.store = store;
  }

  private path(conversationId: string): string {
    return join(conversationDirectory(this.store.dataDir, conversationId), RUN_STATE_FILENAME);
  }

  /** Saves and loads of one conversation run one after another. */
  private serialize<T>(conversationId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(conversationId) ?? Promise.resolve();
    const next = previous.then(work, work);
    const tail = next.then(() => undefined, () => undefined);
    this.chains.set(conversationId, tail);
    void tail.then(() => { if (this.chains.get(conversationId) === tail) this.chains.delete(conversationId); });
    return next;
  }

  /** The revision SQLite holds for the run; 0 while it has no state. */
  revision(runId: string): number {
    const row = this.store.db.prepare('SELECT state_revision FROM runs WHERE id = ?').get(runId) as { state_revision: number | null } | undefined;
    if (!row) throw new Error(`Run ${runId} does not exist`);
    return row.state_revision ?? 0;
  }

  private async readFile(conversationId: string): Promise<RunStateFile | undefined> {
    const text = await readFile(this.path(conversationId), 'utf8').then(undefined, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    return text === undefined ? undefined : JSON.parse(text) as RunStateFile;
  }

  /**
   * The run's saved state. A file one revision ahead of SQLite was moved into place by a
   * save that did not reach its commit: it is the newer complete state, and SQLite takes
   * its revision. Any other difference means the two records disagree, which stops here.
   */
  load(conversationId: string, runId: string): Promise<SavedRunState | null> {
    return this.serialize(conversationId, async () => {
      const expected = this.revision(runId);
      const file = await this.readFile(conversationId);
      const own = file && file.runId === runId ? file : undefined;
      if (!own) {
        if (expected === 0) return null;
        throw new Error(`Run ${runId} has state revision ${expected} and no state file`);
      }
      if (own.revision === expected + 1) {
        this.store.db.prepare('UPDATE runs SET state_revision = ? WHERE id = ?').run(own.revision, runId);
      } else if (own.revision !== expected) {
        throw new Error(`Run ${runId} state file has revision ${own.revision}, SQLite has ${expected}`);
      }
      return { revision: own.revision, state: own.state };
    });
  }

  /** Saves the next revision; a run that is not running or a revision other than the saved one is refused. */
  save(conversationId: string, runId: string, expectedRevision: number, state: Record<string, unknown>): Promise<number> {
    return this.serialize(conversationId, async () => {
      const conflict = () => new WorkerRequestFailure(WORKER_ERROR_CODES.revisionConflict, 'Revision conflict');
      const running = () => (this.store.db.prepare('SELECT state FROM runs WHERE id = ?').get(runId) as { state: string } | undefined)?.state === 'running';
      if (!running() || this.revision(runId) !== expectedRevision) throw conflict();
      const revision = expectedRevision + 1;
      const directory = conversationDirectory(this.store.dataDir, conversationId);
      makeDirectory(directory);
      const temporary = `${this.path(conversationId)}.${revision}.tmp`;
      const handle = await open(temporary, 'w', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ revision, runId, state } satisfies RunStateFile));
        await handle.sync();
      } finally {
        await handle.close();
      }
      this.store.transaction(() => {
        if (!running() || this.revision(runId) !== expectedRevision) {
          rmSync(temporary, { force: true });
          throw conflict();
        }
        renameSync(temporary, this.path(conversationId));
        syncDirectory(directory);
        this.store.db.prepare('UPDATE runs SET state_revision = ? WHERE id = ?').run(revision, runId);
      });
      return revision;
    });
  }

  /**
   * Replaces the state from inside the daemon (the restart decision), as the next revision.
   * The run's worker is not running then.
   */
  replace(conversationId: string, runId: string, expectedRevision: number, state: Record<string, unknown>): Promise<number> {
    return this.save(conversationId, runId, expectedRevision, state);
  }

  /** Clears the revision; call inside the transaction that ends the run, then `discardFile`. */
  clearRevision(runId: string): void {
    this.store.db.prepare('UPDATE runs SET state_revision = NULL WHERE id = ?').run(runId);
  }

  /** Removes the run's state file and any unfinished temporary copy of it. */
  discardFile(conversationId: string, runId: string): Promise<void> {
    return this.serialize(conversationId, async () => {
      const file = await this.readFile(conversationId);
      if (file && file.runId === runId) rmSync(this.path(conversationId));
      const directory = conversationDirectory(this.store.dataDir, conversationId);
      for (const name of readdirSync(directory)) {
        if (name.startsWith(`${RUN_STATE_FILENAME}.`) && name.endsWith('.tmp')) rmSync(join(directory, name));
      }
    });
  }
}
