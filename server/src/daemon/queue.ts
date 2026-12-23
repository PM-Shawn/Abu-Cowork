import { getSetting } from '../store/settings';
import type { Store } from '../store/store';
import type { HandoffTurn, RunRow } from './runs';
import { HANDOFF_QUEUE_PREFIX } from './handoff';

export function handoffQueue(store: Store, id: string): HandoffTurn[] {
  const row = store.db.prepare('SELECT value FROM settings WHERE key=?').get(HANDOFF_QUEUE_PREFIX + id);
  return row ? JSON.parse(String(row.value)) as HandoffTurn[] : [];
}

export function queuedInputsFor(store: Store, id: string) {
  const turns = handoffQueue(store, id).filter(turn => !turn.hidden && !turn.claim);
  if (!turns.length) return [];
  const active = activeConversationRun(store, id);
  return turns.map(({ id, text, timestamp, steerRun, paused, mayHaveRun }) =>
    ({ id, text, timestamp, ...(paused && { paused }), ...(mayHaveRun && { mayHaveRun }),
      ...(steerRun && steerRun === active?.id ? { delivery: 'steer' as const } : {}) }));
}

export function runInputId(store: Store, runId: string): string | undefined {
  const row = store.db.prepare("SELECT json_extract(value, '$') AS input FROM settings WHERE key=?").get('input:run:' + runId);
  return typeof row?.input === 'string' ? row.input : undefined;
}

export const ACTIVE_STATES = "('queued', 'running', 'waiting')";

export function activeConversationRun(store: Store, conversationId: string): RunRow | undefined {
  return store.db.prepare(`SELECT * FROM runs WHERE conversation_id = ? AND state IN ${ACTIVE_STATES}`)
    .get(conversationId) as unknown as RunRow | undefined;
}

// One queue for the whole server (tech plan §14): runs start in `enqueued_seq` order
// while a slot is free. Only a run whose worker is executing takes a slot; a run that
// waits for the person and the subtasks a worker runs inside itself take none.

const GIB = 2 ** 30;

/**
 * `max(1, min(⌊cpu/2⌋, ⌊GiB/4⌋))`. Memory is counted in whole GiB as the server is sold
 * (an "8 GB" machine reports a little under 8 GiB to the system).
 */
export function defaultSlots(cpus: number, totalMemoryBytes: number): number {
  const gib = Math.round(totalMemoryBytes / GIB);
  return Math.max(1, Math.min(Math.floor(cpus / 2), Math.floor(gib / 4)));
}

/** The `concurrency` setting replaces the default when the person set one. */
export function slotCount(store: Store, cpus: number, totalMemoryBytes: number): number {
  const configured = getSetting(store, 'concurrency');
  if (configured === undefined) return defaultSlots(cpus, totalMemoryBytes);
  const value = Number(configured);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid concurrency setting ${configured}`);
  return value;
}

export function enqueue(store: Store, runId: string): void {
  const { next } = store.db.prepare('SELECT COALESCE(MAX(enqueued_seq), 0) + 1 AS next FROM run_queue').get() as { next: number };
  store.db.prepare('INSERT INTO run_queue (run_id, enqueued_seq, enqueued_at) VALUES (?, ?, ?)').run(runId, next, store.now());
}

export function dequeue(store: Store, runId: string): void {
  store.db.prepare('DELETE FROM run_queue WHERE run_id = ?').run(runId);
}

// A conversation that is moving back starts no queued run, except a schedule or trigger run
// that never started: it runs to its first step boundary so the move carries its task.
const MOVING_BACK = `EXISTS (SELECT 1 FROM settings s WHERE s.key = 'handoff:mirror-reservation:' || r.conversation_id)
  AND NOT (r.started_at IS NULL AND r.source IN ('schedule', 'trigger'))`;
// Nor does a conversation whose handoff file changes wait for the next start: its files are not
// yet the ones its records describe.
const FILES_UNFINISHED = 'EXISTS (SELECT 1 FROM handoff_file_ops o WHERE o.conversation_id = r.conversation_id)';
export const endPrefix = 'run:end:';
export const publishPrefix = 'run:publish:';
const END_UNFINISHED = `EXISTS (SELECT 1 FROM settings s WHERE s.key = '${endPrefix}' || r.conversation_id)`;
const UNPUBLISHED = `EXISTS (SELECT 1 FROM settings s WHERE s.key = '${publishPrefix}' || r.id)`;
const environmentCleanupPending = `EXISTS (SELECT 1 FROM task_environments e WHERE e.conversation_id=r.conversation_id AND e.state!='ready')`;

export function needsEnvironmentCleanup(store: Store, id: string): boolean {
  return Boolean(store.db.prepare("SELECT 1 FROM task_environments WHERE conversation_id=? AND state!='ready'").get(id));
}

export function ending(store: Store, id: string): boolean {
  return Boolean(store.db.prepare('SELECT 1 FROM settings WHERE key=?').get(endPrefix + id));
}

/** Only the tasks.create position estimate projects its own publication past commit. */
export function nextRuns(
  store: Store, slots: number, freshOnly: boolean, projectedRun?: string, inspecting?: ReadonlySet<string>,
  candidates?: readonly string[],
): string[] {
  const among = candidates ? JSON.stringify(candidates) : null;
  return store.db.prepare(`SELECT q.run_id FROM run_queue q JOIN runs r ON r.id = q.run_id
    WHERE r.state = 'queued' AND ${freshOnly ? "r.state_revision IS NULL AND r.source != 'goal' AND" : ''}
      NOT (${MOVING_BACK}) AND NOT ${FILES_UNFINISHED} AND NOT ${END_UNFINISHED}
      AND NOT ${environmentCleanupPending} AND (r.id = ? OR NOT ${UNPUBLISHED})
      AND r.conversation_id NOT IN (SELECT value FROM json_each(?))
      AND (? IS NULL OR q.run_id IN (SELECT value FROM json_each(?)))
    ORDER BY q.enqueued_seq LIMIT ?`).all(projectedRun ?? null, JSON.stringify(inspecting ? [...inspecting] : []), among, among, slots)
    .map(row => String(row.run_id));
}

/** A resident page may resume ahead of a blocked run, subject to the same checks: `candidates` limits the choice to those runs. */
export function queueHead(store: Store, inspecting?: ReadonlySet<string>, candidates?: readonly string[]): string | undefined {
  return nextRuns(store, 1, false, undefined, inspecting, candidates)[0];
}

/** Without settings, both continuations and automatic rounds keep their queue positions. */
export function firstFreshInQueue(store: Store, inspecting?: ReadonlySet<string>): string | undefined {
  return nextRuns(store, 1, true, undefined, inspecting)[0];
}

/** Each queued run with the number of runs ahead of it. */
export function queuePositions(store: Store): Array<{ runId: string; conversationId: string; position: number }> {
  const rows = store.db.prepare(`
    SELECT q.run_id AS runId, r.conversation_id AS conversationId FROM run_queue q JOIN runs r ON r.id = q.run_id
    WHERE r.state = 'queued'
    ORDER BY q.enqueued_seq
  `).all() as Array<{ runId: string; conversationId: string }>;
  return rows.map((row, position) => ({ ...row, position }));
}
