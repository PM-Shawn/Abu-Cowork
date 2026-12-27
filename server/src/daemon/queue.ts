import { getSetting } from '../store/settings';
import type { Store } from '../store/store';
import type { RunRow } from './runs';
import { holdOf, inputBody, inputOfRun, inputText, isPending, openInputs, undeliveredInputs } from './inputs';

/** The person's messages that wait, as the computers show them. */
export function queuedInputsFor(store: Store, id: string) {
  const rows = openInputs(store, id).filter(row => !row.hidden && isPending(row));
  if (!rows.length) return [];
  const active = activeConversationRun(store, id);
  const held = holdOf(store, id) !== 'none';
  return rows.map(row => ({
    id: row.message_id, text: inputText(row), timestamp: inputBody(row).timestamp,
    ...((held || row.state === 'waiting') && { paused: true as const }), ...(row.fact === 'mayHaveRun' && { mayHaveRun: true as const }),
    ...(row.steer_run_id !== null && row.steer_run_id === active?.id ? { delivery: 'steer' as const } : {}),
  }));
}

/** The person's messages that another computer than `deviceId` was given and has not confirmed. */
export function handedInputsFor(store: Store, id: string, deviceId: string | undefined) {
  const nameOf = store.db.prepare('SELECT name FROM devices WHERE id = ?');
  return undeliveredInputs(store, id).filter(row => !row.hidden && row.holder !== deviceId).map(row => {
    const device = nameOf.get(row.holder) as { name: string } | undefined;
    return { id: row.message_id, text: inputText(row), timestamp: inputBody(row).timestamp, ...(device?.name && { deviceName: device.name }) };
  });
}

/** The person's message a run was started for. */
export function runInputId(store: Store, runId: string): string | undefined {
  const row = inputOfRun(store, runId);
  return row && !row.hidden ? row.message_id : undefined;
}

export const ACTIVE_STATES = "('queued', 'running', 'waiting')";

export function activeConversationRun(store: Store, conversationId: string): RunRow | undefined {
  return store.db.prepare(`SELECT * FROM runs WHERE conversation_id = ? AND state IN ${ACTIVE_STATES}`)
    .get(conversationId) as unknown as RunRow | undefined;
}

/** The experts of a run the person stopped, each as the worker names it. */
export function stoppedExperts({ stopped_experts }: Pick<RunRow, 'stopped_experts'>): string[] {
  return stopped_experts === null ? [] : JSON.parse(stopped_experts) as string[];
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

/** Where a run stood in the queue. SQLite gives no place out twice, so a run can take its own back. */
export interface QueuePlace { seq: number; at: number }

export function enqueue(store: Store, runId: string, place?: QueuePlace): void {
  store.db.prepare('INSERT INTO run_queue (run_id, enqueued_seq, enqueued_at) VALUES (?, ?, ?)').run(runId, place?.seq ?? null, place?.at ?? store.now());
}

export function dequeue(store: Store, runId: string): QueuePlace | undefined {
  return store.db.prepare('DELETE FROM run_queue WHERE run_id = ? RETURNING enqueued_seq AS seq, enqueued_at AS at')
    .get(runId) as unknown as QueuePlace | undefined;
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

/** The conversation's run was told to stop and has not ended. */
export function isStoppingWork(store: Store, id: string): boolean {
  return Boolean(store.db.prepare("SELECT 1 FROM runs WHERE conversation_id=? AND state='running' AND stop_at_step_boundary=1").get(id));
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
