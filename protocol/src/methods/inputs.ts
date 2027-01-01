import { z } from 'zod';
import {
  conversationNow, inputFact, inputHold, inputPosition, inputRecord, inputSourceKind, preparation,
} from '../inputs.ts';
import { base64, clientRequestId, id, jsonObject, mutation, uint } from './common.ts';
import { conversationGoal } from './tasks.ts';

// Methods about the messages a conversation waits with. Every answer carries `now`, read when it is given.
// `replayed`: the request was carried out before, and this is its outcome with the present state.

/** The most bytes of one chunk of a snapshot or of a message's files. */
export const INPUT_CHUNK_BYTES = 8 * 1024 ** 2;
const chunk = base64.max(4 * Math.ceil(INPUT_CHUNK_BYTES / 3));
const answered = { replayed: z.boolean(), now: conversationNow };
const waitKey = { conversationId: id, attempt: z.int().positive() };

export const revokeResult = z.strictObject({
  input: z.enum(['neverReceived', 'withdrawn', 'committed']),
  conversation: z.enum(['none', 'removed', 'kept']),
});

/** The JSON a computer puts together from the chunks of `conversations.snapshot`. */
export const conversationSnapshot = z.strictObject({
  version: z.strictObject({ seq: uint, contentRevision: uint }),
  now: conversationNow,
  /** The move to a computer that has not ended. */
  move: z.strictObject({ requestId: id, state: z.enum(['preparing', 'ready']), mine: z.boolean() }).optional(),
  /** The message of the active run, one whose words the files already hold included. */
  run: id.optional(),
  goal: z.strictObject({ goalId: id, phase: z.enum(['active', 'paused', 'blocked', 'complete']) }).optional(),
  preparation,
  hold: inputHold,
  files: z.strictObject({
    'index.json': jsonObject, 'messages.jsonl': z.string(), 'stream-snapshot.json': jsonObject.nullable(), 'checkpoint.json': jsonObject.nullable(),
  }),
  records: z.array(inputRecord),
  positions: z.array(inputPosition),
});
export type ConversationSnapshot = z.output<typeof conversationSnapshot>;

export const inputMethods = {
  /**
   * What the person decided about one message. `seenFact` is what they were shown: `factChanged`
   * when it is another by now. `send` puts the message at the end of the queue; one that may have
   * run goes as the new message `newMessageId`. `return` and `drop` end it here.
   */
  'inputs.decide': {
    params: mutation({
      conversationId: id, messageId: id, seenFact: inputFact, decision: z.enum(['send', 'return', 'drop']), newMessageId: id.optional(),
    }).refine(({ seenFact, decision, newMessageId }) => (decision === 'send' && seenFact !== 'never') === (newMessageId !== undefined), {
      message: 'A message that may have run is sent again under a new id, and no other decision names one',
    }),
    result: z.strictObject({
      outcome: z.enum(['accepted', 'refused', 'factChanged', 'recordMismatch']), record: inputRecord.optional(), ...answered,
    }),
  },
  /** The device takes back the message it sent with the request `sourceRequestId`, whether or not that request arrived. */
  'inputs.revoke': {
    params: mutation({
      conversationId: id, messageId: id, sourceKind: inputSourceKind, sourceRequestId: clientRequestId, mode: z.enum(['ifNotCommitted', 'always']),
    }),
    result: z.discriminatedUnion('outcome', [
      z.strictObject({ outcome: z.literal('accepted'), ...revokeResult.shape, ...answered }),
      z.strictObject({ outcome: z.literal('refused'), refusalCode: z.int(), ...answered }),
    ]),
  },
  /**
   * The computer has the messages the move `handoffId` gave it: `records` as it keeps them, and in
   * `endedIds` those it has finished with. Taken as a whole or not at all.
   */
  'inputs.received': {
    params: z.strictObject({ conversationId: id, handoffId: id, records: z.array(inputRecord), endedIds: z.array(id) }),
    result: z.strictObject({ accepted: z.boolean(), reason: z.enum(['notHanded', 'recordMismatch']).optional(), now: conversationNow }),
  },
  /**
   * The files of a message, from `offset` on in their joined bytes. `handoffId` names the move that
   * gave the message to the calling computer; empty for a message that is on the server.
   */
  'inputs.attachments.get': {
    params: z.strictObject({ conversationId: id, handoffId: z.string(), messageId: id, offset: uint }),
    result: z.strictObject({
      files: z.array(z.strictObject({ name: id, offset: uint, data: z.union([z.literal(''), chunk]) })), nextOffset: uint.nullable(), now: conversationNow,
    }),
  },
  /** 「继续发送」: every message that never ran is queued again in its place, and the paused goal goes on, which `goalId` names. */
  'tasks.continue': {
    params: mutation({ conversationId: id, goalId: id.optional() }),
    result: z.strictObject({ outcome: z.enum(['accepted', 'refused', 'goalChanged']), goal: conversationGoal.nullable().optional(), ...answered }),
  },
  /** 「现在重试」: ends the wait the person saw, and no other. */
  'tasks.retryNow': {
    params: z.union([mutation({ ...waitKey, messageId: id }), mutation({ ...waitKey, goalId: id, round: uint })]),
    result: z.strictObject({ retried: z.boolean(), preparation, ...answered }),
  },
  /**
   * A conversation as it is at one moment (`conversationSnapshot`), in chunks. The server keeps the
   * snapshot for the connection until it has been read or 5 minutes without a request.
   */
  'conversations.snapshot': {
    params: z.union([
      z.strictObject({ conversationId: id, offset: z.literal(0) }),
      z.strictObject({ conversationId: id, snapshotId: id, offset: uint.positive() }),
    ]),
    result: z.strictObject({ snapshotId: id, data: chunk, nextOffset: uint.nullable(), now: conversationNow }),
  },
};
