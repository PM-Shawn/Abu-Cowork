import type { Store } from '../store/store';
import { markDeleted } from './conversationNow';
import { endInputs } from './inputs';

/**
 * The deletion time of a conversation, later than every earlier deletion even within one
 * millisecond: `conversations.list` hands out the latest one as the cursor of the deletions read.
 * Takes the current time as its parameter.
 */
export const DELETED_AT_SQL = 'COALESCE(deleted_at,MAX(?,(SELECT COALESCE(MAX(deleted_at),0)+1 FROM conversations)))';

/**
 * The tasks an abandon of their create request deletes, joined as `c` to the request `t`: not
 * deleted yet, and in the cloud or on the computer that sent the request. A task another computer
 * holds now stays with it.
 */
const ABANDONED_TASKS = `task_create_requests t JOIN conversations c ON c.id = t.conversation_id
  WHERE c.deleted_at IS NULL AND (c.location = 'cloud' OR c.device_id = t.device_id)`;

/** The task the `tasks.create` `requestId` of `deviceId` made that its abandon deletes. */
export function abandonedTask(store: Pick<Store, 'db'>, deviceId: string, requestId: string): string | undefined {
  const row = store.db.prepare(`SELECT c.id FROM ${ABANDONED_TASKS} AND t.device_id = ? AND t.request_id = ?`).get(deviceId, requestId);
  return row ? String(row.id) : undefined;
}

/**
 * Whether the task is in the cloud and no device asked anything of it but the request `requestId`
 * of `deviceId`, which created it: the task goes with its first message.
 */
export function isOnlyCreated({ db }: Pick<Store, 'db'>, conversationId: string, deviceId: string, requestId: string): boolean {
  return db.prepare(`SELECT 1 FROM conversations c JOIN conversation_heads h ON h.conversation_id = c.id
    JOIN commands m ON m.conversation_id = c.id AND m.kind = 'create' AND m.device_id = ? AND m.request_id = ?
    WHERE c.id = ? AND c.location = 'cloud' AND h.foreign_seq IS NULL`).get(deviceId, requestId, conversationId) !== undefined;
}

/**
 * Deletes a task from the restored data in the transaction of a restore. Each unfinished run is
 * marked to stop, which ends it when the daemon starts (`RunService` recovery), the messages the
 * task holds end, and the storage cleanup removes its files.
 */
export function deleteRestoredTask(staged: Store, id: string): void {
  staged.db.prepare(`UPDATE conversations SET deleted_at = ${DELETED_AT_SQL} WHERE id = ?`).run(staged.now(), id);
  markDeleted(staged, id);
  staged.db.prepare("UPDATE runs SET stop_at_step_boundary = 1 WHERE conversation_id = ? AND state IN ('queued', 'running', 'waiting')").run(id);
  endInputs(staged, id);
}

/**
 * In the transaction of a restore: the tasks of the create requests their computers abandoned are
 * deleted from the restored data, as their abandon deleted them.
 */
export function deleteAbandonedTasks(staged: Store): void {
  const tasks = staged.db.prepare(`SELECT c.id FROM ${ABANDONED_TASKS}
    AND EXISTS (SELECT 1 FROM abandoned_task_creates a WHERE a.device_id = t.device_id AND a.request_id = t.request_id)`).all();
  for (const { id } of tasks) deleteRestoredTask(staged, String(id));
}
