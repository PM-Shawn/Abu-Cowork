import type { InputAttachment, InputPosition, InputRecord, MovedInputs, Preparation } from '@abu/protocol';
import type { Store } from '../store/store';
import { readConversationGoal } from './goals';
import { imageEditOf } from './imageEdits';
import { inputBody, inputOrigin, inputSender, openInputs, type InputRow } from './inputs';

// The rows of `inputs` as the devices read them.

export function inputAttachments(row: InputRow): InputAttachment[] {
  return JSON.parse(row.attachments) as InputAttachment[];
}

export function recordOf(store: Store, row: InputRow): InputRecord {
  const words = row.body === null ? undefined : inputBody(row);
  const imageEdit = words && imageEditOf(store, row.conversation_id, row.message_id);
  return {
    conversationId: row.conversation_id, messageId: row.message_id, origin: inputOrigin(row), source: row.source, hidden: row.hidden === 1,
    ...(row.goal_id !== null && { goalId: row.goal_id }), digest: row.digest,
    ...(words && { body: { content: words.content, timestamp: words.timestamp, ...(imageEdit && { imageEdit }) } }), attachments: inputAttachments(row),
    fact: row.fact, ...(row.ran_in !== null && { ranIn: row.ran_in }),
  };
}

/** The person stopped the run the input is in, and it has not ended yet. */
export function isStopping(store: Pick<Store, 'db'>, row: InputRow): boolean {
  return row.state === 'running'
    && store.db.prepare('SELECT stop_at_step_boundary AS stopped FROM runs WHERE id = ?').get(row.run_id)?.stopped === 1;
}

export function positionOf(store: Pick<Store, 'db'>, row: InputRow, deviceId: string): InputPosition {
  const sender = inputSender(row);
  const here = row.state === 'queued' || row.state === 'preparing' || row.state === 'running';
  return {
    messageId: row.message_id, state: row.state, position: row.position,
    ...(row.holder !== null && { holder: row.holder }), ...(row.handoff_id !== null && { handoffId: row.handoff_id }),
    ...(row.received_at !== null && { receivedAt: row.received_at }),
    ...(here && row.run_id !== null && { runId: row.run_id }), ...(isStopping(store, row) && { stopping: true as const }),
    mine: sender?.deviceId === deviceId,
    ...(sender && { sourceKind: sender.kind, ...(sender.requestId !== undefined && { requestId: sender.requestId }) }),
    ...(row.seen_fact !== null && row.seen_fact !== 'never' && { seenFact: row.seen_fact }),
    ...(row.prep_reason !== null && {
      prepReason: row.prep_reason, prepAttempt: row.prep_attempt, ...(row.prep_retry_at !== null && { prepRetryAt: row.prep_retry_at }),
    }),
    ...(row.removed === 1 && { removed: true as const }),
  };
}

/** How the message stands for the computer it goes to: a run that was given it leaves it for the person to decide. */
export function movedPosition(row: InputRow): MovedInputs['positions'][number] {
  if (row.state === 'handed' || row.state === 'offered' || row.state === 'ended') throw new Error(`The input ${row.message_id} is ${row.state}`);
  return {
    messageId: row.message_id, state: row.state === 'waiting' || row.state === 'running' ? 'waiting' : 'queued', position: row.position,
    ...(row.seen_fact !== null && row.seen_fact !== 'never' && { seenFact: row.seen_fact }),
  };
}

/** What the conversation waits for before it can start again: a message whose run could not start, a goal between its rounds, or both. */
export function preparationOf(store: Store, conversationId: string): Preparation {
  const row = openInputs(store, conversationId).find(input => !input.hidden && input.prep_reason !== null
    && (input.state === 'waiting' || input.prep_retry_at !== null));
  const goal = readConversationGoal(store, conversationId);
  const retry = goal?.activation?.armed ? goal.activation.retry : undefined;
  const last = retry && store.db.prepare('SELECT error FROM runs WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1').get(conversationId);
  return {
    ...(row && {
      message: { messageId: row.message_id, attempt: row.prep_attempt, ...(row.prep_retry_at !== null && { retryAt: row.prep_retry_at }), reason: row.prep_reason! },
    }),
    ...(goal && retry && {
      goal: { goalId: goal.state.id, round: goal.state.roundsStarted, attempt: retry.attempt, retryAt: retry.at, reason: String(last?.error ?? '') },
    }),
  };
}
