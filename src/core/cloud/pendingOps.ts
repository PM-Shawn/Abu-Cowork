/**
 * The messages this computer holds for conversations that were in the cloud, as the main process
 * keeps them (`electron/cloud/uploadRecords.cjs`). Relative imports only: the main process loads
 * this file directly.
 */
import { z } from 'zod';
import { inputRecord } from '../../../protocol/src/index.ts';
import { localTask } from './operations.ts';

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
}).refine(({ conversationId, record }) => record.conversationId === conversationId, 'Input owner mismatch');
export type LocalInput = z.infer<typeof localInput>;

export const pendingRequests = {
  'ops.get': z.strictObject({ kind: z.literal('createTask'), serverId: id, requestId: id, uploadKey: id }),
  'inputs.list': z.union([z.strictObject({}), z.strictObject({ localConversationId: id, messageIds: z.array(id) })]),
  'inputs.save': z.union([
    inputBatch.safeExtend({
      saved: z.array(id).optional(), transferred: z.array(id).optional(),
      installed: z.array(id).optional(), handoffId: id.optional(),
    }),
    inputBatch.safeExtend({ accepted: z.literal(true), handoffId: id }),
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
