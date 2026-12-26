/**
 * The messages this computer holds for conversations that were in the cloud, as the main process
 * keeps them (`electron/cloud/uploadRecords.cjs`). Relative imports only: the main process loads
 * this file directly.
 */
import { z } from 'zod';
import { inputRecord, movedInputs } from '../../../protocol/src/index.ts';
import { localTask, presentLine } from './operations.ts';

const id = z.string().min(1);
const line = z.strictObject({ serverId: id, deviceId: id, dataEpoch: id });
const origin = line.extend({ conversationId: id });
const location = origin.extend({ localConversationId: id });
const target = location.extend({ messageId: id });
/** A transfer recorded without an epoch. */
const withoutEpoch = { dataEpoch: z.literal('') };
const input = z.strictObject({
  id, text: z.string(), timestamp: z.int().nonnegative(), mayHaveRun: z.boolean().optional(), paused: z.boolean().optional(),
  cloudOrigin: origin.optional(),
});
const inputBatch = location.extend({ inputs: z.array(input) }).refine(
  p => p.inputs.every(({ cloudOrigin: o }) => !o || (o.serverId === p.serverId && o.deviceId === p.deviceId
    && o.dataEpoch === p.dataEpoch && o.conversationId === p.conversationId)), 'Input owner mismatch');

export const localInput = location.extend({
  dataEpoch: id.optional(), record: inputRecord, position: z.int(), state: z.enum(['queued', 'waiting', 'running', 'ended']),
  accepted: z.boolean(), opId: id.nullable(),
  /** Where the files of the message are on this computer, by their names. */
  files: z.record(z.string(), id),
  /** The move that brought it, and whether the server still holds the message until it knows that it arrived. */
  handoffId: id.nullable(), unconfirmed: z.boolean(),
}).refine(({ conversationId, record }) => record.conversationId === conversationId, 'Input owner mismatch');
export type LocalInput = z.infer<typeof localInput>;

export const pendingRequests = {
  'ops.get': z.strictObject({ kind: z.literal('createTask'), serverId: id, requestId: id, uploadKey: id }),
  'inputs.list': z.union([
    z.strictObject({}), z.strictObject({ localConversationId: id, messageIds: z.array(id) }),
    // The messages of a move the server has not heard about, those that ended here among them.
    location.extend({ handoffId: id }),
    // The messages of one conversation that the server has and its copy here does not show yet.
    z.strictObject({ localConversationId: id }),
    // The messages of other server data than this computer has now.
    z.strictObject({ leftFor: presentLine }),
  ]),
  /** The conversations of this computer that messages are kept for. */
  'inputs.owners': z.strictObject({}),
  /**
   * The messages that came with a conversation from the cloud, in their order. `saved` are the
   * messages its files hold. `check` only compares them with what this computer has.
   */
  'inputs.receive': location.extend({ handoffId: id, inputs: movedInputs, saved: z.array(id), check: z.literal(true).optional() }),
  'inputs.keepFiles': target.extend({ files: z.record(z.string(), id) }),
  /** The server knows that the messages of the move arrived. */
  'inputs.confirm': location.extend({ handoffId: id }),
  'inputs.save': z.union([
    inputBatch.safeExtend({ saved: z.array(id).optional(), installed: z.array(id).optional(), handoffId: id.optional() }),
    inputBatch.safeExtend({
      ...withoutEpoch, handoffId: id, saved: z.array(id),
      inputs: z.array(input.extend({ cloudOrigin: origin.extend(withoutEpoch).optional() })),
    }),
  ]),
  'inputs.decide': z.union([
    target.extend({ decision: z.enum(['drop', 'send']) }),
    target.extend({ ...withoutEpoch, decision: z.literal('drop') }),
    // The message as the message field holds it. The main process adds what it knows about it.
    target.extend({
      dataEpoch: z.string(), decision: z.literal('return'),
      offer: z.strictObject({ opId: z.uuidv4(), task: localTask.omit({ record: true }) }),
    }).refine(({ localConversationId, offer }) => offer.task.conversationId === localConversationId, 'Input owner mismatch'),
  ]),
  'inputs.dispatch': target.extend({ action: z.enum(['beginHere', 'finish', 'release', 'uncertain']), resendId: id.optional() }),
};
