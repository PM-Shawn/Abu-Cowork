import type { CommandKind } from '@abu/protocol';
import type { Store } from '../store/store';
import { conversationNow } from './conversationNow';
import { readConversationGoal } from './goals';
import { positionOf, preparationOf, recordOf } from './inputRecords';
import { findInput, unconfirmedInputs } from './inputs';
import { activeConversationRun, queuePositions } from './queue';

/** What a request about a conversation decided, as its command keeps it; its answer is read again each time (`answerOf`). */
export class Conclusion {
  readonly result: Record<string, unknown>;

  constructor(result: Record<string, unknown>) {
    this.result = result;
  }
}

/**
 * Thrown by a command that changes nothing and leaves no record: the person decided on something
 * that is different by now. `answer` is read once the transaction is undone.
 */
export class UnrecordedAnswer extends Error {
  readonly answer: () => unknown;

  constructor(answer: () => unknown) {
    super('The request was decided on an earlier state');
    this.name = 'UnrecordedAnswer';
    this.answer = answer;
  }
}

/** The state of the message a conclusion names. */
function inputNow(store: Store, conversationId: string, messageId: unknown) {
  return findInput(store, conversationId, String(messageId))!;
}

/** The goal of the conversation, while the conversation is here. */
function goalNow(store: Store, conversationId: string) {
  const here = store.db.prepare('SELECT 1 FROM conversations WHERE id = ? AND deleted_at IS NULL').get(conversationId);
  return here ? readConversationGoal(store, conversationId) : null;
}

/**
 * The answer a conclusion gives the device now. The first answer, the answer to a repeated request
 * (`replayed`) and `commands.result` all come from here.
 */
export function answerOf(store: Store, deviceId: string, { kind, conversationId, result }: {
  kind: CommandKind; conversationId: string; result: Record<string, unknown>;
}, replayed: boolean): Record<string, unknown> {
  const answered = { replayed, now: conversationNow(store, deviceId, conversationId) };
  switch (kind) {
    case 'create': {
      const row = inputNow(store, conversationId, result.messageId);
      const run = activeConversationRun(store, conversationId);
      const place = run && queuePositions(store).find(entry => entry.runId === run.id);
      const goal = goalNow(store, conversationId);
      return { conversationId, input: row.state, record: recordOf(store, row),...(run && { run: run.state }), ...(place && { queuePosition: place.position }),
        ...(goal && { goal }), ...answered };
    }
    case 'send':
    case 'goal.set': {
      const { messageId, ...fixed } = result;
      return { ...fixed, input: inputNow(store, conversationId, messageId).state, ...answered };
    }
    case 'rerun': {
      const { messageId, ...fixed } = result;
      const row = inputNow(store, conversationId, messageId);
      return { ...fixed, input: row.state, record: recordOf(store, row), ...answered };
    }
    case 'input.decide': {
      const { messageId, ...fixed } = result;
      return { ...fixed, ...(messageId !== undefined && { record: recordOf(store, inputNow(store, conversationId, messageId)) }), ...answered };
    }
    case 'input.revoke': {
      const { messageId: _messageId, ...fixed } = result;
      return { ...fixed, ...answered };
    }
    case 'reclaim': {
      if (result.place !== 'taken') return { ...result, ...answered };
      const rows = unconfirmedInputs(store, conversationId, deviceId);
      return { ...result, records: rows.map(row => recordOf(store, row)), positions: rows.map(row => positionOf(store, row, deviceId)), ...answered };
    }
    case 'retryNow':
      return { ...result, preparation: preparationOf(store, conversationId), ...answered };
    default:
      return { ...result, ...answered };
  }
}
