import { z } from 'zod';
import { ack, id, jsonObject, jsonValue, mutation } from './common.ts';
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

export const handoffMethods = {
  'handoff.toCloud': {
    params: mutation({ conversationId: id, package: handoffPackage, uploadId: id.optional(), origin: taskOrigin }),
    result: ack,
  },
  'handoff.toDevice.request': { params: mutation({ conversationId: id, deviceId: id }), result: ack },
  'handoff.toDevice.complete': { params: conversationMutation, result: ack },
  'handoff.cancel': { params: conversationMutation, result: ack },
  'localStep.run': {
    params: mutation({
      stepId: id, conversationId: id, deviceId: id, tool: id,
      input: jsonObject, reason: z.string().min(1),
    }),
    result: z.strictObject({ result: jsonValue }),
  },
  'remote.task.create': taskMethods['tasks.create'],
  'remote.task.send': taskMethods['tasks.send'],
  'remote.task.stop': taskMethods['tasks.stop'],
  'remote.approval.decide': taskMethods['approvals.decide'],
  'remote.handoff': { params: conversationMutation, result: ack },
};

export const handoffEvents = {
  'handoff.ready': z.strictObject({ conversationId: id, package: handoffPackage, changes: fileChanges }),
};
