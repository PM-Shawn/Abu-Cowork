import { z } from 'zod';
import { conversationNow, inputAttachment, inputPosition, inputRecord } from '../inputs.ts';
import { movedInputs, moveStage, unfinishedMoveStage } from '../moves.ts';
import { ack, base64, clientRequestId, id, jsonObject, jsonValue, mutation, sha256, uint } from './common.ts';
import { fileChanges } from './files.ts';
import { modelRef, permissionMode, taskMethods, taskOrigin } from './tasks.ts';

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
  /** The messages that go along, with their records. */
  inputs: movedInputs.optional(),
  /** The last turn stopped before its end, so the work goes on after the move. */
  unfinishedTurn: z.literal(true).optional(),
  permissionMode,
});
const answered = { replayed: z.boolean(), now: conversationNow };
const conversationMutation = mutation({ conversationId: id });
const handoffChunk = z.strictObject({ data: base64.max(11184812), nextOffset: uint.nullable() });
const handoffIdentity = { conversationId: id, deviceId: id, requestId: id };
const pendingIdentity = { conversationId: id, requestId: id };
/** `handoffId` and `packageVersion` name the package that is ready: nothing in it changes after that. */
const packageIdentity = { handoffId: id, packageVersion: uint };
/** A result too long for the conversation, saved as the file `results/<name>` of the conversation. */
const savedResult = z.strictObject({ name: id, size: uint, sha256 });
export type SavedResult = z.output<typeof savedResult>;
export const handoffPayload = z.strictObject({
  ...handoffIdentity, ...z.strictObject(packageIdentity).partial().shape, package: handoffPackage, changes: fileChanges,
  /** The saved results the conversation refers to, which `handoff.pending.readResult` gives. */
  results: z.array(savedResult).optional(),
  /** The messages of the conversation whose image edit no service has been sent. `inputs.attachments.get` gives their pictures. */
  imageEdits: z.array(z.strictObject({ messageId: id, attachments: z.array(inputAttachment) })).optional(),
});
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
  /**
   * `packageSha256` is the SHA-256 of `packageDigestSource` of the package. The messages come as
   * `package.inputs`, an uploaded folder is named by its `manifestDigest` as well, and the work goes
   * on only for `package.unfinishedTurn`, a message in the queue or an armed goal. `recordMismatch`:
   * the server has another message under the id of `record`, and nothing was moved.
   */
  'handoff.toCloud': {
    params: mutation({
      conversationId: id, locationRevision: uint.default(0), package: handoffPackage, packageSha256: sha256,
      uploadId: id.optional(), manifestDigest: sha256.optional(), origin: taskOrigin,
    }),
    result: z.union([
      z.strictObject({ ok: z.literal(true), locationRevision: uint, ...answered }),
      z.strictObject({ outcome: z.literal('recordMismatch'), record: inputRecord, ...answered }),
    ]),
  },
  /**
   * The computer takes back the transfer to the cloud it asked for with `targetRequestId`: one that
   * has not arrived has no effect when it does. One the server accepted stays, and its messages can
   * be taken back one by one with `inputs.revoke`.
   */
  'handoff.toCloud.revoke': {
    params: mutation({ conversationId: id, targetRequestId: clientRequestId }),
    result: z.strictObject({ target: z.enum(['neverReceived', 'refused', 'accepted']), ...answered }),
  },
  'handoff.toDevice.request': { params: mutation({ conversationId: id, deviceId: id, locationRevision: uint.default(0) }), result: ack },
  /**
   * Completes the move with the `packageVersion` the computer installed. The answer tells where the
   * move is: a `state` says that it is not completed, and that of an ended move how it ended.
   */
  'handoff.toDevice.complete': {
    params: mutation({ conversationId: id, requestId: id, packageVersion: uint }),
    result: z.union([
      z.strictObject({ ok: z.literal(true), move: z.literal('completed'), ...answered }),
      unfinishedMoveStage.extend(answered),
    ]),
  },
  /**
   * The computer takes back the move it asked for with `targetRequestId`, whether or not that
   * request arrived: a move that has not ended is cancelled, and the request has no effect when it
   * arrives later. `target` is what became of the request.
   */
  'handoff.toDevice.revoke': {
    params: mutation({ conversationId: id, targetRequestId: clientRequestId }),
    result: moveStage.extend({ target: z.enum(['neverReceived', 'refused', 'accepted']), ...answered }),
  },
  /**
   * The conversation's location becomes the calling computer. Any paired computer may ask while the place comes from a
   * restored backup or has lost its device; the first one holds it. `elsewhere` when another computer holds it, `inCloud`
   * when it went on in the cloud. `version` is the one the computer read, and a conversation that changed since is
   * `conversationBusy`. `taken` names the messages the computer has not confirmed: each waits for the person, and is
   * confirmed with the `handoffId` of its position.
   */
  'handoff.reclaim': {
    params: mutation({ conversationId: id, version: z.strictObject({ seq: uint, contentRevision: uint }) }),
    result: z.union([
      z.strictObject({
        place: z.literal('taken'), records: z.array(inputRecord), positions: z.array(inputPosition), locationRevision: uint, ...answered,
      }),
      z.strictObject({ place: z.enum(['elsewhere', 'inCloud']), ...answered }),
    ]),
  },
  'handoff.pending': { params: z.strictObject({ after: id.optional() }), result: z.strictObject({ items: z.array(z.discriminatedUnion('state', [
    z.strictObject({ ...pendingIdentity, state: z.enum(['preparing', 'ready', 'diskFull']) }),
    z.strictObject({ ...pendingIdentity, state: z.literal('failed'), message: z.string() }),
  ])), nextAfter: id.nullable() }) },
  'handoff.pending.read': {
    params: z.strictObject({ conversationId: id, requestId: id, offset: uint }),
    result: handoffChunk.extend({ ...packageIdentity, now: conversationNow }),
  },
  /** One part of the saved result `name` of a package that is ready. */
  'handoff.pending.readResult': {
    params: z.strictObject({ conversationId: id, requestId: id, name: id, offset: uint }),
    result: handoffChunk,
  },
  /**
   * `attempt` grows each time the server starts the same tool use over. A step whose result is
   * unknown is carried out again only for a greater one.
   */
  'localStep.run': {
    params: mutation({
      stepId: id, conversationId: id, runId: id.optional(), ...localStepFields, attempt: uint.optional(),
    }),
    result: localStepResult,
  },
  // A conversation another device starts on a computer, without files, and a message it sends to one there.
  'remote.task.create': {
    params: mutation({
      message: z.string().min(1), permissionMode, model: modelRef, workspace: z.strictObject({ kind: z.literal('empty') }), origin: taskOrigin,
    }),
    result: z.strictObject({ conversationId: id }),
  },
  'remote.task.send': { params: mutation({ conversationId: id, message: z.string().min(1) }), result: ack },
  'remote.task.stop': { params: conversationMutation, result: ack },
  'remote.approval.decide': { params: taskMethods['approvals.decide'].params.extend({ conversationId: id }), result: ack },
  'remote.handoff': { params: conversationMutation, result: ack },
};

export const handoffEvents = {
  'handoff.ready': handoffPayload,
  'handoff.pendingChanged': z.strictObject(handoffIdentity),
  'localStep.denied': z.strictObject({ conversationId: id, runId: id, deviceId: id, toolName: id, ...localStepIdentity }),
};
