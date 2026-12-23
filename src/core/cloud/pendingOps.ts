// Shared by the renderer and Electron main. The main process loads this module directly.
import { z } from 'zod';
import { imageEditRequestSchema } from '../../types/media.ts';
import { cloudTaskRequestSchema } from './uploadRecords.ts';

const id = z.string().min(1);
const identity = z.strictObject({ conversationId: id, messageId: id });
const line = z.strictObject({ serverId: id, deviceId: id, dataEpoch: id });
const origin = line.extend({ conversationId: id });
const location = origin.extend({ localConversationId: id });
const target = location.extend({ messageId: id });
const fact = z.enum(['never', 'mayHaveRun', 'finished']);
const timestamp = z.int().nonnegative();
const image = z.strictObject({
  id, mediaType: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp']), data: z.string(), filePath: id.optional(),
  resized: z.strictObject({ fromWidth: z.int(), fromHeight: z.int(), toWidth: z.int(), toHeight: z.int() }).optional(),
});
const files = z.strictObject({ attachments: z.array(id).optional(), images: z.array(image).optional() });
const messageContent = z.union([z.string(), z.array(z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: z.string() }),
  z.strictObject({
    type: z.literal('image'), filePath: image.shape.filePath, resized: image.shape.resized,
    source: z.strictObject({ type: z.literal('base64'), media_type: image.shape.mediaType, data: z.string() }),
  }),
]))]);
const input = files.extend({
  id, text: z.string(), timestamp, mayHaveRun: z.boolean().optional(), paused: z.boolean().optional(),
  cloudOrigin: origin.optional(),
});
const inputBatch = location.extend({ inputs: z.array(input) }).refine(
  p => p.inputs.every(({ cloudOrigin: o }) => !o || (o.serverId === p.serverId && o.deviceId === p.deviceId
    && o.dataEpoch === p.dataEpoch && o.conversationId === p.conversationId)), 'Input owner mismatch');
export const inputRecord = identity.extend({
  source: z.literal('user'), hidden: z.literal(false), goalId: z.null(), origin: z.array(identity),
  body: z.string(), attachments: z.array(id), digest: z.string().regex(/^[a-f0-9]{64}$/),
  fact, ranIn: id.nullable(),
});
export const localInput = location.extend({
  dataEpoch: id.optional(), record: inputRecord, position: z.int(), state: z.enum(['queued', 'waiting', 'running', 'box', 'ended']),
  files: files.extend({ timestamp }), accepted: z.boolean(), opId: id.nullable(),
});
export type LocalInput = z.infer<typeof localInput>;

const failure = z.union([
  z.strictObject({ kind: z.enum(['offline', 'excluded', 'nameConflict', 'nameTakenByFolder', 'nameTakenByFile', 'sourceChanged', 'other']) }),
  z.strictObject({ kind: z.literal('described'), message: z.string() }),
]);
const followUp = target.extend({
  kind: z.literal('followUp'), dataEpoch: id.optional(), requestId: id, task: cloudTaskRequestSchema,
  text: z.string(), timestamp, messageContent, attachmentPaths: z.array(id), images: z.array(image).optional(),
  imageEdit: imageEditRequestSchema.optional(), retryOf: id.optional(), mayHaveRun: z.boolean(), failure: failure.optional(),
}).refine(value => value.messageId === value.requestId && (!!value.dataEpoch || !value.mayHaveRun));
export const storedFollowUp = followUp.safeExtend({
  cloudConversationId: id, localText: z.string(), record: inputRecord,
}).refine(value => value.cloudConversationId === value.conversationId && value.record.conversationId === value.conversationId
  && value.record.messageId === value.messageId && value.record.body === value.localText);
export const pendingRequests = {
  'ops.get': z.strictObject({ kind: z.literal('createTask'), serverId: id, requestId: id, uploadKey: id }),
  'ops.list': z.strictObject({}),
  'ops.open': followUp,
  'ops.advance': origin.extend({ connectionRevision: timestamp, listRevision: timestamp })
    .refine(p => p.connectionRevision === p.listRevision, 'Stale conversation list'),
  'ops.finish': z.union([
    target.extend({ outcome: z.enum(['accepted', 'cancelled']) }),
    target.extend({ outcome: z.literal('runHere'), newLocalId: id, newMessageId: id }),
  ]),
  'inputs.list': z.union([z.strictObject({}), z.strictObject({ localConversationId: id, messageIds: z.array(id) })]),
  'inputs.save': z.union([
    inputBatch.safeExtend({
      saved: z.array(id).optional(), transferred: z.array(id).optional(),
      installed: z.array(id).optional(), handoffId: id.optional(),
    }),
    inputBatch.safeExtend({ accepted: z.literal(true), handoffId: id }),
    // Transfers recorded without an epoch can only be held for cancellation.
    inputBatch.safeExtend({
      dataEpoch: z.literal(''), handoffId: id, saved: z.array(id),
      inputs: z.array(input.extend({ cloudOrigin: origin.extend({ dataEpoch: z.literal('') }).optional() })),
    }),
  ]),
  'inputs.decide': z.union([
    target.extend({ decision: z.enum(['drop', 'send']), requestId: id.optional() }),
    target.extend({ dataEpoch: z.literal(''), decision: z.literal('drop') }),
  ]),
  'inputs.dispatch': target.extend({ action: z.enum(['beginHere', 'finish', 'release', 'uncertain']), resendId: id.optional() }),
};
