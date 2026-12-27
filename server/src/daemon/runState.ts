import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { daemonMethods, WORKER_ERROR_CODES } from '@abu/protocol/worker';
import { z } from 'zod';
import { storageFailure, storageOperation, type Store } from '../store/store';
import { WorkerRequestFailure } from './workerProcess';

// The continuation state of a run (tech plan §3.2): `conversations/<id>/run-state.json`,
// replaced atomically, with `runs.state_revision` raised in the SQLite transaction that
// moves the new file into place. A missing revision counts as 0, and a run has no
// state until its worker saves revision 1.

export const RUN_STATE_FILENAME = 'run-state.json';

// The worker owns the remaining snapshot fields. Preserve them when recovery adds results.
const toolId = z.string().min(1).max(1024).refine(id => id !== '__proto__' && !/\p{Surrogate}/u.test(id));
const input = z.record(z.string(), z.unknown());
const toolCall = z.looseObject({ id: toolId, name: z.string().min(1).max(1024), input });
const calls = z.array(toolCall).refine(items => new Set(items.map(item => item.id)).size === items.length);
const record = z.strictObject({
  input: input.optional(),
  result: z.strictObject({
    id: toolId, result: z.string(), error: z.boolean(), duration: z.number().nonnegative(),
    resultContent: z.array(z.unknown()).optional(), metadata: input.optional(),
  }).optional(),
});
const turn = z.looseObject({
  calls, dispatchCalls: calls.optional(), records: z.record(toolId, record),
}).refine(value => Object.entries(value.records).every(([id, entry]) => !entry.result || entry.result.id === id));
const outcome = z.looseObject({
  reason: daemonMethods['run.settled'].params.shape.stopReason,
  error: z.string().optional(), retryableLLMError: z.boolean().optional(),
});
const loop = z.looseObject({
  turn: turn.optional(),
  execution: z.looseObject({ plannedSteps: z.array(z.unknown()) }).optional(),
  result: outcome.optional(),
  delegate: input.optional(),
}).optional();
const runStateFile = z.object({
  revision: z.int().positive(),
  runId: z.string().min(1),
  state: z.discriminatedUnion('status', [
    z.looseObject({ status: z.literal('terminal'), result: outcome, loop }),
    z.looseObject({ status: z.enum(['running', 'suspended']), result: outcome.optional(), loop }),
  ]),
});
type RunStateFile = z.output<typeof runStateFile>;

export class InvalidRunState extends Error {}

export interface SavedRunState {
  revision: number;
  state: RunStateFile['state'];
}

export function parseRunState(text: string): RunStateFile | InvalidRunState {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return new InvalidRunState(error.message, { cause: error });
  }
  const file = runStateFile.safeParse(value);
  return file.success ? file.data : new InvalidRunState(file.error.message, { cause: file.error });
}

export function conversationDirectory(dataDir: string, conversationId: string): string {
  return join(dataDir, 'conversations', conversationId);
}

export function syncDirectory(directory: string): void {
  const fd = storageOperation('Open directory', () => openSync(directory, 'r'));
  try {
    storageOperation('Sync directory', () => fsyncSync(fd));
  } finally {
    storageOperation('Close directory', () => closeSync(fd));
  }
}

/** Creates `directory` and its missing parents, and syncs the parent of each directory it created. */
export function makeDirectory(directory: string, mode?: number): void {
  const target = resolve(directory);
  const first = storageOperation('Create directory', () => mkdirSync(target, { recursive: true, mode }));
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

  private async readFile(conversationId: string): Promise<RunStateFile | InvalidRunState | undefined> {
    const text = await readFile(this.path(conversationId), 'utf8').then(undefined, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw storageFailure('Read run state', error);
    });
    if (text !== undefined) return parseRunState(text);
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
      if (file instanceof InvalidRunState) throw file;
      const own = file && file.runId === runId ? file : undefined;
      if (!own) {
        if (expected === 0) return null;
        throw new InvalidRunState(`Run ${runId} has state revision ${expected} and no state file`);
      }
      if (own.revision === expected + 1) {
        this.store.db.prepare('UPDATE runs SET state_revision = ? WHERE id = ?').run(own.revision, runId);
      } else if (own.revision !== expected) {
        throw new InvalidRunState(`Run ${runId} state file has revision ${own.revision}, SQLite has ${expected}`);
      }
      return { revision: own.revision, state: own.state };
    });
  }

  /** Saves the next revision; a run that has ended or moved, or a revision other than the saved one, is refused. */
  save(conversationId: string, runId: string, expectedRevision: number, state: Record<string, unknown>): Promise<number> {
    return this.serialize(conversationId, async () => {
      const conflict = () => new WorkerRequestFailure(WORKER_ERROR_CODES.revisionConflict, 'Revision conflict');
      // A run whose page waits for the person, or for a slot after that, saves what its other experts do.
      const running = () => this.store.db.prepare("SELECT 1 FROM runs WHERE id = ? AND state IN ('running', 'waiting', 'queued')").get(runId) !== undefined;
      if (!running() || this.revision(runId) !== expectedRevision) throw conflict();
      const revision = expectedRevision + 1;
      const directory = conversationDirectory(this.store.dataDir, conversationId);
      makeDirectory(directory);
      const temporary = `${this.path(conversationId)}.${revision}.tmp`;
      const content = JSON.stringify({ revision, runId, state });
      try {
        const handle = await open(temporary, 'w', 0o600);
        try {
          await handle.writeFile(content);
          await handle.sync();
        } finally {
          await handle.close();
        }
      } catch (error) {
        throw storageFailure('Write run state', error);
      }
      this.store.transaction(() => {
        if (!running() || this.revision(runId) !== expectedRevision) {
          storageOperation('Remove stale run state', () => rmSync(temporary, { force: true }));
          throw conflict();
        }
        storageOperation('Replace run state', () => renameSync(temporary, this.path(conversationId)));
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
      // A corrupt file cannot identify its owner. Keep it if another run owns a revision.
      if (file instanceof InvalidRunState) {
        const owner = this.store.db.prepare('SELECT 1 FROM runs WHERE conversation_id=? AND id!=? AND state_revision IS NOT NULL')
          .get(conversationId, runId);
        if (!owner) storageOperation('Remove invalid run state', () => rmSync(this.path(conversationId)));
      } else if (file?.runId === runId) storageOperation('Remove run state', () => rmSync(this.path(conversationId)));
      const directory = conversationDirectory(this.store.dataDir, conversationId);
      if (!storageOperation('Inspect run directory', () => statSync(directory, { throwIfNoEntry: false }))) return;
      for (const name of storageOperation('List run files', () => readdirSync(directory))) {
        if (name.startsWith(`${RUN_STATE_FILENAME}.`) && name.endsWith('.tmp')) {
          storageOperation('Remove temporary run state', () => rmSync(join(directory, name)));
        }
      }
    });
  }
}
