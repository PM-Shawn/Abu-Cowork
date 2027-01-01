import type { Store } from '../store/store';
import { isDeleted } from './conversationNow';
import { pauseRestoredGoal } from './goals';
import { endInput, findInput, holdAfter, inputIsHere, isSaved, unfinishedInputs, waitRestored, wasResent, type InputRow } from './inputs';
import { ACTIVE_STATES } from './queue';
import { savedInputIds } from './startFile';

/**
 * In the transaction of a restore, once its moves have ended: nothing of the restored data goes on
 * by itself. Each unfinished run is marked to stop, which ends it when the daemon starts
 * (`RunService` recovery), each message that has not ended waits for the person, and so does each
 * goal. `replaced` is the data the restored data takes the place of: a message counts as one that
 * never ran only when both held it as such, and one the person was done with there has ended.
 */
export function settleRestoredWork(staged: Store, replaced: Store): void {
  staged.db.exec(`UPDATE runs SET stop_at_step_boundary = 1 WHERE state IN ${ACTIVE_STATES}`);
  // What a computer did with its own files since the backup is unknown: the next results are compared as they are.
  staged.db.exec("DELETE FROM rerun_restores WHERE state = 'awaitingComputer'");
  const kept = new Set(staged.db.prepare('SELECT id FROM conversations WHERE deleted_at IS NULL').all().map(({ id }) => String(id)));
  for (const { id } of staged.db.prepare("SELECT DISTINCT conversation_id AS id FROM inputs WHERE state != 'ended'").all()) {
    const conversationId = String(id);
    const saved = kept.has(conversationId) ? savedInputIds(staged, conversationId) : undefined;
    for (const row of unfinishedInputs(staged, conversationId)) settle(staged, replaced, row, saved);
  }
  for (const id of kept) {
    pauseRestoredGoal(staged, id);
    holdAfter(staged, id, 'stop');
  }
}

/** `saved` are the messages the files of the conversation hold; a deleted conversation has none. */
function settle(staged: Store, replaced: Store, row: InputRow, saved: ReadonlySet<string> | undefined): void {
  const done = saved !== undefined && isSaved(row, saved);
  // The computer that confirmed a message has it.
  if (!saved || done || row.hidden || row.received_at !== null) return endInput(staged, row, done);
  const there = findInput(replaced, row.conversation_id, row.message_id);
  const doneWith = there?.state === 'ended' && there.fact !== 'finished' && !wasResent(replaced, there);
  if (doneWith || isDeleted(replaced, row.conversation_id)) return endInput(staged, row);
  const neverRan = row.fact === 'never' && inputIsHere(row) && there?.fact === 'never' && inputIsHere(there);
  waitRestored(staged, row, neverRan ? null : there?.ran_in ?? row.conversation_id);
}
