import { z } from 'zod';
import { ack, empty, id, jsonObject, jsonValue, mutation, sha256, uint } from './common.ts';
import { fileChanges } from './files.ts';
import { permissionMode, taskMethods, taskOrigin } from './tasks.ts';

const handoffPackage = z.strictObject({
  formatVersion: z.literal(1),
  files: z.strictObject({
    'index.json': jsonObject,
    'messages.jsonl': z.string(),
    'stream-snapshot.json': jsonObject.nullable(),
    'checkpoint.json': jsonObject.nullable(),
  }),
  goal: z.strictObject({ state: jsonObject, armed: z.boolean() }).nullable(),
  todos: z.array(jsonObject),
  plannedSteps: z.array(jsonObject),
  permissionMode,
});
const conversationMutation = mutation({ conversationId: id });
const ready = z.strictObject({ conversationId: id, deviceId: id, requestId: id, package: handoffPackage, changes: fileChanges });
export const localStepIdentity = { toolUseId: id, argsSha256: sha256 };
export const localStepFields = {
  ...localStepIdentity, deviceId: id, tool: id, input: jsonObject, reason: z.string().min(1),
  approved: z.strictObject(localStepIdentity).optional(),
};
export const localStepResult = z.union([
  z.strictObject({ result: jsonValue }), z.strictObject({ deferred: z.literal(true) }),
  z.strictObject({ approvalRequired: z.strictObject({ toolName: id, summary: z.string().min(1) }) }),
]);

export const handoffMethods = {
  'handoff.toCloud': {
    params: mutation({ conversationId: id, locationRevision: uint.default(0), package: handoffPackage, uploadId: id.optional(), origin: taskOrigin }),
    result: ack,
  },
  'handoff.toDevice.request': { params: mutation({ conversationId: id, deviceId: id, locationRevision: uint.default(0) }), result: ack },
  'handoff.toDevice.complete': { params: mutation({ conversationId: id, requestId: id }), result: ack },
  'handoff.cancel': { params: conversationMutation, result: ack },
  'handoff.readCopy': { params: z.strictObject({ conversationId: id }), result: handoffPackage.shape.files },
  'handoff.pending': { params: empty, result: z.strictObject({ items: z.array(z.strictObject({
    conversationId: id, requestId: id, ready: ready.nullable(),
  })) }) },
  'localStep.run': {
    params: mutation({
      stepId: id, conversationId: id, runId: id.optional(), ...localStepFields,
    }),
    result: localStepResult,
  },
  'remote.task.create': taskMethods['tasks.create'],
  'remote.task.send': taskMethods['tasks.send'],
  'remote.task.stop': taskMethods['tasks.stop'],
  'remote.approval.decide': { params: taskMethods['approvals.decide'].params.extend({ conversationId: id }), result: ack },
  'remote.handoff': { params: conversationMutation, result: ack },
};

export const handoffEvents = {
  'handoff.ready': ready,
  'localStep.denied': z.strictObject({ conversationId: id, runId: id, deviceId: id, toolName: id, ...localStepIdentity }),
};
