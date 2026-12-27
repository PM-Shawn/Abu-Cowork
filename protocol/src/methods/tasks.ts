import { z } from 'zod';
import { liveEvent, watchResult } from '../liveOutput.ts';
import { conversationNow, inputAttachment, inputRecord, inputState } from '../inputs.ts';
import { ack, base64, clientRequestId, expertName, id, jsonObject, jsonValue, mutation, sha256, timestamp, transfer, uint } from './common.ts';
import { filePath } from './files.ts';

export const permissionMode = z.enum(['standard', 'smart', 'autonomous']);
export const modelRef = z.strictObject({ providerId: id, modelId: id });
/** The team of a cloud conversation. Without a name when the server no longer has the team. */
const conversationTeam = z.strictObject({ id, name: z.string().min(1).optional() });
/** How much of the model's context window the last request of a conversation took, and by what. */
export const contextUsage = z.strictObject({
  percent: z.int().min(0).max(100), tokensUsed: uint, tokensMax: z.int().positive(), messageCountAtPublish: uint,
  breakdown: z.strictObject({ version: z.literal(1), systemPrompt: uint, tools: uint, mcp: uint, skills: uint, conversation: uint }),
});
export const taskOrigin = z.strictObject({ deviceId: id, path: z.string().min(1).optional() });
export const handoffQueuedInput = z.strictObject({
  id, text: z.string().min(1), timestamp: uint, mayHaveRun: z.literal(true).optional(), paused: z.literal(true).optional(),
});
const queuedInputs = z.array(handoffQueuedInput.extend({ delivery: z.literal('steer').optional() }));
export const proposalSignal = z.strictObject({
  computedAt: uint, toolCallCount: z.int().min(3), hadErrors: z.literal(false), usedSkill: z.boolean(),
  triggerLevel: z.enum(['companion', 'butler']),
}).refine(value => value.triggerLevel === 'butler' || value.toolCallCount >= 5);
export const generatedTitle = z.string().trim().min(1).max(120).regex(/^[^\r\n]+$/);
/**
 * Why a run failed or an automation occurrence did not start: the reason of a failed `run.state`
 * and of a failed conversation in `conversations.list`, and the error of a refused schedule or
 * trigger run. `restoredElsewhere` is the error a run that `handoff.reclaim` stopped records in its
 * automation history. `environmentLost` ends a run whose task environment can no longer be
 * resumed: it is missing, another owner replaced it, or a server update changed its parameters;
 * the conversation's next message starts in a new environment. `teamUnavailable`: the server no
 * longer has the team of the conversation, or the team's leader. The desktop words each reason in
 * its interface language (`runFailureText`).
 */
export const runFailureReason = z.enum([
  'settingsNotSynced', 'noModelConfigured',
  'writableLimit', 'lowSpace', 'workspaceUnreadable',
  'eventTooLarge', 'eventQueueFull', 'watchPermissionDenied', 'watchLimitReached', 'watchTooLarge',
  'restoredElsewhere', 'environmentLost', 'teamUnavailable',
]);

export const MIRROR_REQUEST_BYTES = 8 * 1024 ** 2;
const uuidLength = 36;
const mirrorEnvelopeBytes = JSON.stringify({ jsonrpc: '2.0', id: Number.MAX_SAFE_INTEGER, method: 'conversations.mirror.chunk',
  dataEpoch: '0'.repeat(uuidLength), params: { conversationId: 'c'.repeat(128), transferId: '0'.repeat(uuidLength), offset: Number.MAX_SAFE_INTEGER,
    data: '', last: false, clientRequestId: '0'.repeat(uuidLength) } }).length + 1;
export const MIRROR_CHUNK_BASE64_LENGTH = 4 * Math.floor((MIRROR_REQUEST_BYTES - mirrorEnvelopeBytes) / 4);

const runState = z.enum(['queued', 'uploading', 'running', 'waiting', 'retrying', 'finished', 'failed', 'stopped']);
/** How a compaction the person asked for (`tasks.compact`) ended. */
export const compactionOutcome = z.enum(['done', 'tooFew', 'failed', 'stopped']);
export type CompactionOutcome = z.output<typeof compactionOutcome>;
const compactionState = z.enum(['running', ...compactionOutcome.options]);
const waitingFor = z.enum(['approval', 'question', 'localStep', 'login', 'verification', 'payment', 'outcome']);
// The answering method expects this item's id and revision. The card displays its detail.
const pendingItem = z.strictObject({ id, revision: uint, detail: jsonObject });

// A conversation's goal as the desktop keeps it: the durable `GoalState` and the driver's
// `GoalActivation` (src/core/goal/goalTypes.ts, goalActivation.ts).
const goalPhase = z.enum(['active', 'paused', 'blocked', 'complete']);
export const goalState = z.strictObject({
  id,
  revision: z.int().positive(),
  objective: z.string().min(1).max(2000),
  phase: goalPhase,
  blockedReason: z.strictObject({
    code: z.enum(['model-reported', 'no-progress', 'round-limit', 'dispatch-failed', 'team-dispatch-limit']),
    message: z.string(),
  }).optional(),
  maxRounds: z.int().min(1).max(1000),
  roundsStarted: uint,
  consecutiveIdleRounds: uint,
  teamDispatches: uint.optional(),
  completion: z.strictObject({ summary: z.string(), evidence: z.array(z.string()) }).optional(),
  elapsedMs: uint,
  settledLoopId: id.optional(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const goalActivation = z.strictObject({
  goalId: id,
  armed: z.boolean(),
  disarmReason: z.enum(['restart', 'run-error', 'user-stop', 'inactive']).optional(),
  armedAt: timestamp.optional(),
  retry: z.strictObject({ attempt: uint, at: timestamp }).optional(),
  retriesUsed: uint.optional(),
  retryNotifiedAt: timestamp.optional(),
  armedRevision: z.int().positive().optional(),
});
export const conversationGoal = z.strictObject({ state: goalState, activation: goalActivation.nullable() });
/** A goal change the goal's own state refused: the `GoalTransitionResult` failure of the desktop. */
const goalRefusal = z.strictObject({
  ok: z.literal(false),
  error: z.enum(['no-goal', 'stale-revision', 'invalid-transition', 'empty-objective', 'rounds-exhausted', 'missing-evidence']),
  phase: goalPhase.optional(),
});
const goalChange = z.discriminatedUnion('ok', [z.strictObject({ ok: z.literal(true), goal: conversationGoal.nullable() }), goalRefusal]);
const conversationItem = z.strictObject({
  id,
  title: z.string(),
  location: z.enum(['cloud', 'device']),
  // The location was set under the server's current `dataEpoch`; false for a location a
  // restored backup brought back.
  locationCurrent: z.boolean(),
  deviceId: id.optional(),
  deviceName: id.optional(),
  remoteControl: z.enum(['allowed', 'disabled', 'offline']).optional(),
  receivedLines: uint.optional(),
  locationRevision: uint.optional(),
  status: runState,
  runId: id.optional(),
  inputId: id.optional(),
  // The input of the queued, running or waiting run, a round of the goal included: what `tasks.stop` names as `seen`.
  activeInputId: id.optional(),
  queuedInputs: queuedInputs.optional(),
  // The messages that went to another computer, `deviceName`, which has not confirmed them yet.
  handedInputs: z.array(handoffQueuedInput.pick({ id: true, text: true, timestamp: true }).extend({ deviceName: id.optional() })).optional(),
  updatedAt: timestamp,
  // Grows with each change of the conversation on the server (its lines, title, state and time),
  // whatever the server's clock says: a computer reads its copy again when this differs from the
  // one it read under the same `dataEpoch`.
  contentRevision: uint,
  // The number of the last command of the conversation (`commandResult`).
  seq: uint.optional(),
  // The move to the calling computer that has not ended.
  move: z.strictObject({ requestId: id, state: z.enum(['preparing', 'ready']) }).optional(),
  // A queued or waiting cloud task: its place in the queue, or what it waits for, as `run.state`
  // tells them; a computer that missed those events still shows them.
  queuePosition: uint.optional(),
  waitingFor: waitingFor.optional(),
  pending: pendingItem.optional(),
  // A failed cloud task: the reason its last run's `run.state` carried.
  reason: runFailureReason.optional(),
  // A finished cloud task: the proposal its last run's `run.state` carried.
  proposal: proposalSignal.optional(),
  // A cloud task: the folder it works in, the computer and folder it came from, and whether
  // that computer still has results to write back (tech plan §11.2).
  workspaceKind: z.enum(['upload', 'cloudFolder', 'empty']).optional(),
  // The cloud folder a task of kind `cloudFolder` works in: a later message puts its attachments there.
  cloudFolderId: id.optional(),
  origin: taskOrigin.optional(),
  writeBackPending: z.boolean().optional(),
  goal: conversationGoal.optional(),
  // A cloud task: the model its next run takes and the permission mode it works under now, as
  // `conversation.settings` tells them. Absent until the conversation has them of its own.
  model: modelRef.optional(),
  permissionMode: permissionMode.optional(),
  // A cloud task: the team its next run works with, as `conversation.settings` tells it.
  team: conversationTeam.optional(),
  // A cloud task: the last `conversation.usage` of its runs.
  contextUsage: contextUsage.optional(),
  // A cloud task whose last run is a compaction: that run, as its `run.state` tells it.
  compaction: z.strictObject({ runId: id, state: compactionState }).optional(),
}).refine(({ location, status, queuePosition, waitingFor, pending }) =>
  (location === 'cloud' && status === 'queued') === (queuePosition !== undefined) &&
  (location === 'cloud' && status === 'waiting') === (waitingFor !== undefined) &&
  (waitingFor !== undefined) === (pending !== undefined), {
  message: 'Queued cloud tasks carry a queue position and waiting cloud tasks carry a reason and a pending item',
}).refine(({ workspaceKind, cloudFolderId }) => (workspaceKind === 'cloudFolder') === (cloudFolderId !== undefined), {
  message: 'A task in a cloud folder names that folder, and no other task does',
}).refine(({ location, status, reason }) => reason === undefined || (location === 'cloud' && status === 'failed'), {
  message: 'Only a failed cloud task carries a failure reason',
});

const toolCall = z.object({
  id, name: id, input: jsonObject, result: z.string().optional(), truncated: z.literal(true).optional(),
  userConfirmed: z.literal(true).optional(),
}).catchall(jsonValue);
// Preserve ledger metadata and optional message fields across app versions.
const lines = z.array(z.object({
  id, role: z.enum(['user', 'assistant', 'system']),
  content: z.union([z.string(), z.array(jsonObject)]),
  timestamp, toolCalls: z.array(toolCall).optional(),
}).catchall(jsonValue));
const page = z.strictObject({
  id,
  fromLine: uint.optional(),
  beforeLine: uint.optional(),
  limit: uint.min(1).max(1000).default(200),
}).refine(({ fromLine, beforeLine }) => fromLine === undefined || beforeLine === undefined, {
  message: 'Use a single conversation line cursor',
});
const workspace = z.discriminatedUnion('kind', [
  // `manifestDigest`: SHA-256 of `manifestDigestSource` of the folder's files.
  z.strictObject({ kind: z.literal('upload'), uploadId: id, manifestDigest: sha256.optional() }),
  z.strictObject({ kind: z.literal('cloudFolder'), cloudFolderId: id }),
  z.strictObject({ kind: z.literal('empty') }),
]);
const conversationMutation = mutation({ conversationId: id });

/** What the answers of the requests about inputs share: see `inputMethods`. */
const answered = { replayed: z.boolean(), now: conversationNow };
/** A message the device sends, as it keeps it: with its words, and never run. */
const sentRecord = inputRecord.refine(({ source, hidden, body, fact }) => source === 'user' && !hidden && body !== undefined && fact === 'never', {
  message: 'A device sends a message of the person that has its words and never ran',
});
/** What the person knew of the message a new one was made from: it may have run, or it ran to its end. */
const seenFact = z.enum(['never', 'mayHaveRun', 'finished']).optional();
const sentInput = z.strictObject({ ok: z.literal(true), input: inputState, ...answered });

/** What a device asks of a conversation. The server records each request as a numbered command of the conversation. */
export const commandKind = z.enum([
  'create', 'abandonCreate', 'send', 'compact', 'queue', 'configure', 'stop', 'delete',
  'goal.set', 'goal.edit', 'goal.pause', 'goal.resume', 'goal.clear', 'goal.continue',
  'approval.decide', 'question.answer', 'outcome.resolve', 'results.applied', 'mirror.first',
  'toCloud', 'toCloud.revoke', 'moveBack.request', 'moveBack.cancel', 'moveBack.revoke', 'moveBack.complete', 'reclaim', 'release',
  'input.decide', 'input.revoke', 'continue', 'retryNow', 'rerun', 'expert.stop',
]);
export type CommandKind = z.output<typeof commandKind>;
/** The outcome of a request this device sent: what the request was answered, or the refusal it got. */
const recordedCommand = z.strictObject({ known: z.literal(true), kind: commandKind, conversationId: id, seq: z.int().positive() });
const commandResult = z.union([
  z.strictObject({ known: z.literal(false) }),
  recordedCommand.extend({ result: jsonValue }),
  recordedCommand.extend({ refusal: z.strictObject({ code: z.int(), message: z.string() }) }),
]);
/** The same, asked with the conversation. `revoked`: the device took the request back, so it has no effect when it arrives. */
const askedCommand = { known: z.literal(true), seq: z.int().positive(), now: conversationNow, kind: commandKind };
const commandAnswer = z.union([
  z.strictObject({ known: z.literal(false), revoked: z.boolean(), now: conversationNow }),
  z.strictObject({ ...askedCommand, outcome: z.literal('refused'), refusalCode: z.int() }),
  // `result`: what the request would be answered if it were sent again; for `moveBack.request` where the move is (`moveStage`).
  z.strictObject({ ...askedCommand, outcome: z.literal('accepted'), result: jsonValue }),
]);

/** The conversation as the person saw it. */
const conversationVersion = z.strictObject({ seq: uint, contentRevision: uint });
/** What a file holds once it is restored. */
const restoreTarget = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('absent') }),
  z.strictObject({ kind: z.literal('file'), sha256, size: uint }),
]);
/**
 * What running a conversation again from a message does: how many turns after that one leave, and
 * which files of the task's folder can go back to what they held before. Paths are relative to the folder.
 */
const rerunPlan = z.strictObject({
  version: conversationVersion,
  laterTurns: uint,
  // `exists`: whether the folder has the file now.
  willRestore: z.array(z.strictObject({ path: filePath, exists: z.boolean(), target: restoreTarget })),
  wontRestore: z.array(z.strictObject({
    path: z.string().min(1), reason: z.enum(['by-command', 'changed-since', 'too-large', 'folder-gone', 'not-authorized']),
  })),
});
export type RerunPlan = z.output<typeof rerunPlan>;

export const taskMethods = {
  // `requestId`: the `clientRequestId` of a request about a conversation. Unknown when the server
  // recorded no outcome for it: it never arrived, or can be sent again. `conversationId` (servers
  // advertising `inputs`) names the conversation of the request, and the answer tells its state.
  'commands.result': {
    params: z.strictObject({ requestId: clientRequestId, conversationId: id.optional() }),
    result: z.union([commandResult, commandAnswer]),
  },
  'conversations.watch': { params: z.strictObject({ id }), result: watchResult },
  'conversations.unwatch': { params: z.strictObject({}), result: ack },
  'conversations.list': {
    // `deletedSince`: the `deletedCursor` of an earlier answer under the same `dataEpoch`.
    params: z.strictObject({ deletedSince: uint.optional() }),
    // `deletedIds`: conversations deleted on the server whose records it still keeps, only those
    // deleted after `deletedSince` when it is sent. `deletedCursor` marks the last deletion listed.
    result: z.strictObject({ items: z.array(conversationItem), deletedIds: z.array(id), deletedCursor: uint }),
  },
  'conversations.read': {
    params: page,
    // Inclusive line indices. An empty page ends immediately before its firstLine.
    result: z.strictObject({ lines, firstLine: uint, lastLine: z.int().min(-1), totalLines: uint }),
  },
  'conversations.readToolResult': {
    params: z.strictObject({ id, toolUseId: id }),
    result: transfer.extend({ kind: z.literal('toolResult') }),
  },
  // With `expectNow` (servers advertising `inputs`) a conversation the server does not have, or that
  // is another device's, is an answer as well. An id the server never had (`notHeld`) can no longer be created.
  'conversations.delete': {
    params: mutation({ id, expectNow: z.literal(true).optional() }),
    result: z.union([ack, z.strictObject({ result: z.enum(['deleted', 'alreadyDeleted', 'notHeld', 'refused']), ...answered })]),
  },
  'conversations.mirror': {
    params: mutation({ id, index: jsonObject, ledgerFromLine: uint, lines, checkpoint: jsonObject.nullable() }),
    result: ack,
  },
  'conversations.mirror.chunk': {
    params: mutation({ conversationId: id.max(128).regex(/^[A-Za-z0-9._-]+$/), transferId: z.uuidv4(), offset: uint,
      data: base64.max(MIRROR_CHUNK_BASE64_LENGTH), last: z.boolean() }),
    result: ack,
  },
  'tasks.create': {
    params: mutation({
      message: z.string().min(1),
      permissionMode,
      model: modelRef,
      workspace,
      origin: taskOrigin,
      goal: z.strictObject({ objective: z.string().min(1).max(2000), goalId: id.optional() }).optional(),
      // A team the server has (servers advertising `teams`).
      teamId: id.optional(),
      // The ids the computer gave the conversation and its first message (servers advertising
      // `inputs`). `attachmentsDigest`: SHA-256 of `attachmentsDigestSource` of the message's files.
      conversationId: id.optional(),
      messageId: id.optional(),
      attachmentsDigest: sha256.optional(),
    }).refine(({ conversationId, messageId, attachmentsDigest, workspace: folder, goal }) => {
      const named = conversationId !== undefined;
      return (messageId !== undefined) === named && (attachmentsDigest !== undefined) === named
        && (folder.kind !== 'upload' || (folder.manifestDigest !== undefined) === named)
        && (goal === undefined || (goal.goalId !== undefined) === named);
    }, { message: 'A computer that names the conversation names its message, its goal and the digests of its files as well' }),
    // `queuePosition` is there while the task waits in the queue: the tasks ahead of it, 0 at its head.
    result: z.union([
      z.strictObject({ conversationId: id, queuePosition: uint.optional(), goal: conversationGoal.optional() }),
      // The answer to a request that names the conversation: where its first message is, also after it ended.
      z.strictObject({
        conversationId: id, input: inputState, record: inputRecord, run: runState.optional(),
        queuePosition: uint.optional(), goal: conversationGoal.optional(), ...answered,
      }),
    ]),
  },
  // The computer gives up the `tasks.create` it sent with `clientRequestId` `createRequestId`:
  // a task that request made is deleted as `conversations.delete` deletes one, and the request,
  // arriving or sent again later, creates none (`createAbandoned`). Saying so again changes nothing.
  'tasks.abandonCreate': { params: mutation({ createRequestId: clientRequestId }), result: ack },
  'tasks.send': {
    // `attachments`: files already in the task's folder under `.abu-attachments/<clientRequestId>/`
    // (`uploads.begin` with `conversationId`, or `cloudFolders.files.put`). A message carries words, attachments or both.
    // `imageEdit` (servers advertising `images`): the image edit the message submits. Its `id` is the
    // `clientRequestId`, and each of its pictures is the attachment `image-edit-<kind>.png`.
    // `record` (servers advertising `inputs`): the message as the computer keeps it. The files and
    // the image edit are then named by the id of the message, and the request has an id of its own.
    params: mutation({
      conversationId: id,
      message: z.string(),
      attachments: z.array(filePath).optional(),
      imageEdit: jsonObject.optional(),
      record: sentRecord.optional(),
      seenFact,
    }).refine(({ message, imageEdit }) => message.trim().length > 0 || imageEdit === undefined, {
      message: 'An image edit requires text',
    }).refine(({ message, attachments }) => message.length > 0 || (attachments !== undefined && attachments.length > 0), {
      message: 'A message requires text or at least one attachment',
    }).refine(({ conversationId, record }) => record === undefined || (record.conversationId === conversationId && record.goalId === undefined), {
      message: 'The record is of a message of this conversation that sets no goal',
    }).refine(({ record, seenFact: seen }) => seen === undefined || (record !== undefined && record.origin.length > 0), {
      message: 'Only a message made from another one names what was seen of that one',
    }),
    result: z.union([ack, sentInput]),
  },
  // Runs a cloud conversation again from an earlier message of the person (servers advertising `rerun`):
  // that message and everything after it leave the conversation, and `record`, the message made from
  // it, runs in their place. `version` is the one the person saw: with another one nothing changes
  // (`requestConflict`). `attachments` names the files the new message keeps, in the order of its
  // record: `path` is a file of an earlier message, below `.abu-attachments/`, of which the server
  // makes a copy under `name`. Files uploaded for the new message, as for `tasks.send`, are named at
  // their place in its own folder, and then all of them are. One that is gone or has changed answers `attachmentsGone`.
  // `conversationBusy` while the conversation runs, moves, or has messages or a goal still to run.
  // `restore` names files of the task's folder, of those `tasks.rerunPlan` can restore: they go back
  // to what they held before the first turn that leaves, together with the messages or not at all.
  // `filesChanged` when one of them can no longer be restored, and `restoreFailed` when one could not
  // be written: nothing has changed then, and the request leaves no record. `conversationBusy` too
  // while results wait to be written back or another task runs in the same cloud folder.
  'tasks.rerun': {
    params: mutation({
      conversationId: id,
      fromMessageId: id,
      version: conversationVersion,
      record: sentRecord,
      attachments: z.array(z.strictObject({ path: filePath, name: inputAttachment.shape.name })).optional(),
      seenFact: seenFact.unwrap().exclude(['never']),
      restore: z.strictObject({
        paths: z.array(filePath).min(1).refine(paths => new Set(paths).size === paths.length, { message: 'A file is restored once' }),
      }).optional(),
    }).refine(({ conversationId, record }) => record.conversationId === conversationId && record.goalId === undefined, {
      message: 'The record is of a message of this conversation that sets no goal',
    }).refine(({ conversationId, fromMessageId, record }) => {
      const from = record.origin.at(-1);
      return from?.conversationId === conversationId && from.messageId === fromMessageId;
    }, { message: 'The message is made from the one the conversation runs again from' }).refine(({ record }) => record.body?.imageEdit === undefined, {
      message: 'The message submits no image edit',
    }).refine(({ record, attachments = [] }) => attachments.length === record.attachments.length
      && attachments.every(({ name }, index) => name === record.attachments[index].name), {
      message: 'The attachments are those of the record',
    }).refine(({ record }) => record.body!.content.length > 0 || record.attachments.length > 0, {
      message: 'A message requires text or at least one attachment',
    }),
    result: z.discriminatedUnion('outcome', [
      z.strictObject({ outcome: z.literal('accepted'), input: inputState, record: inputRecord, ...answered }),
      z.strictObject({ outcome: z.literal('filesChanged'), plan: rerunPlan, ...answered, replayed: z.literal(false) }),
      z.strictObject({ outcome: z.literal('restoreFailed'), notDone: z.array(filePath).min(1), ...answered, replayed: z.literal(false) }),
    ]),
  },
  // What `tasks.rerun` from this message would do now. `conversationBusy` in the cases it names.
  'tasks.rerunPlan': { params: z.strictObject({ conversationId: id, fromMessageId: id }), result: rerunPlan },
  // What the file at `path` holds after the restore of `tasks.rerun`, for the computer the task's
  // folder came from, until it reports with `rerun.restored`.
  'rerun.target': {
    params: z.strictObject({ conversationId: id, rerunRequestId: clientRequestId, path: filePath }),
    result: z.strictObject({ data: z.base64(), executable: z.boolean() }),
  },
  // The computer the task's folder came from has done its part of the restore. A file it restored
  // holds what the server has, and one it kept stays as it is there. Answered without effect when
  // the server waits for no such report.
  'rerun.restored': {
    params: mutation({
      conversationId: id, rerunRequestId: clientRequestId,
      files: z.array(z.strictObject({ path: filePath, outcome: z.enum(['restored', 'kept']) })),
    }),
    result: ack,
  },
  // The model, the permission mode or the team the person picked in a cloud conversation; `teamId`
  // null takes the team away. A run in progress keeps its model and its team, and its next step
  // works under the new permission mode; the answer comes once the worker took the mode. A model
  // the server cannot run answers `noModelConfigured`.
  'tasks.configure': {
    params: mutation({
      conversationId: id, model: modelRef.optional(), permissionMode: permissionMode.optional(), teamId: id.nullable().optional(),
    }).refine(({ model, permissionMode: mode, teamId }) => model !== undefined || mode !== undefined || teamId !== undefined, {
      message: 'A change of the settings names a model, a permission mode or a team',
    }),
    result: ack,
  },
  // `/compact` in a cloud conversation with no run in progress. The compaction is a run of its own:
  // the answer names it, and its `run.state` tells how it ended.
  'tasks.compact': { params: conversationMutation, result: z.strictObject({ runId: id }) },
  'tasks.queue': {
    params: mutation({ conversationId: id, change: z.discriminatedUnion('action', [
      z.strictObject({ action: z.enum(['cancel', 'defer']), inputId: id }),
      z.strictObject({ action: z.literal('resume'), inputIds: z.array(id).min(1) }),
      z.strictObject({ action: z.literal('restore'), inputs: z.array(handoffQueuedInput).min(1) }),
    ]) }),
    result: ack,
  },
  // `seen` (servers advertising `inputs`): the message of the run the person stops, null for a goal
  // between its rounds. Anything else that runs by now goes on, and the messages that wait stay on the server.
  'tasks.stop': {
    params: mutation({ conversationId: id, seen: id.nullable().optional() }),
    result: z.union([
      ack.extend({ queuedInputs: z.array(handoffQueuedInput).optional() }),
      z.strictObject({ ok: z.literal(true), stopped: z.boolean(), ...answered }),
    ]),
  },
  // Stops one expert of run `runId`. The run and its other experts go on. `stopped`: false when the run has ended by now.
  'tasks.stopExpert': {
    params: mutation({ conversationId: id, runId: id, expert: expertName }),
    result: ack.extend({ stopped: z.boolean() }),
  },
  'goals.continue': { params: conversationMutation, result: ack },
  // `/goal` in a cloud conversation. `replacesGoalId` names the unfinished goal the person
  // agreed to replace; `objectiveSent` says whether the objective went to the conversation as
  // the person's message (it does not while a run is in progress: the goal goes on after it).
  // `record` (servers advertising `inputs`): that message with the id of the goal. It then always
  // goes to the conversation, at the end of its queue. A refusal because another goal than
  // `replacesGoalId` is there tells that goal.
  'goals.set': {
    params: mutation({
      conversationId: id,
      objective: z.string().min(1).max(2000),
      maxRounds: z.int().min(1).max(1000).optional(),
      replacesGoalId: id.optional(),
      record: sentRecord.optional(),
      seenFact,
    }).refine(({ conversationId, record }) => record === undefined || (record.conversationId === conversationId && record.goalId !== undefined), {
      message: 'The record is of a message of this conversation that names the goal',
    }).refine(({ record, seenFact: seen }) => seen === undefined || (record !== undefined && record.origin.length > 0), {
      message: 'Only a message made from another one names what was seen of that one',
    }),
    result: z.union([
      z.strictObject({ ok: z.literal(true), goal: conversationGoal, objectiveSent: z.boolean() }),
      goalRefusal,
      sentInput.extend({ goal: conversationGoal, objectiveSent: z.literal(true) }),
      goalRefusal.extend({ goal: conversationGoal.nullable(), ...answered }),
    ]),
  },
  // `goalId` is the goal the person acted on; another goal in its place refuses with `stale-revision`.
  // `/goal edit` and the goal bar's edit: the objective of the goal named; the run in progress goes on.
  'goals.edit': { params: mutation({ conversationId: id, goalId: id, objective: z.string().min(1).max(2000) }), result: goalChange },
  // `expectNow` (servers advertising `inputs`): the round in progress stops with the goal, and the
  // messages that wait stay on the server until the person continues the conversation.
  'goals.pause': { params: mutation({ conversationId: id, goalId: id, expectNow: z.literal(true).optional() }), result: z.union([
    z.strictObject({ ok: z.literal(true), goal: conversationGoal.nullable(), queuedInputs: z.array(handoffQueuedInput).optional() }), goalRefusal,
    z.strictObject({ ok: z.literal(true), goal: conversationGoal.nullable(), ...answered }),
    goalRefusal.extend({ goal: conversationGoal.nullable(), ...answered }),
  ]) },
  'goals.resume': { params: mutation({ conversationId: id, goalId: id, extraRounds: z.int().positive().optional() }), result: goalChange },
  'goals.clear': { params: mutation({ conversationId: id, goalId: id }), result: goalChange },
  'approvals.decide': {
    params: mutation({ approvalId: id, revision: uint, allow: z.boolean() }),
    result: ack,
  },
  /**
   * A text is the choice of a single question, or a JSON array with the choices of each of several.
   * `chatReply`: written in the message field instead of chosen. null: closed without an answer.
   */
  'questions.answer': {
    params: mutation({
      questionId: id, revision: uint,
      answer: z.union([z.string(), z.strictObject({ chatReply: z.string().trim().min(1) })]).nullable(),
    }),
    result: ack,
  },
  'outcomes.resolve': {
    params: mutation({ opId: id, revision: uint, choice: z.enum(['completed', 'retry', 'stop']) }),
    result: ack,
  },
};

export const notifyKind = z.enum(['done', 'action', 'failed', 'scheduleDone', 'retrying', 'goalStopped']);

export const taskEvents = {
  'conversation.output': liveEvent,
  'run.state': z.strictObject({
    proposal: proposalSignal.optional(),
    generatedTitle: generatedTitle.optional(),
    conversationId: id,
    runId: id.optional(),
    inputId: id.optional(),
    // As `activeInputId` of `conversations.list`.
    activeInputId: id.optional(),
    state: runState,
    queuedInputs: queuedInputs.optional(),
    queuePosition: uint.optional(),
    waitingFor: waitingFor.optional(),
    pending: pendingItem.optional(),
    reason: runFailureReason.optional(),
    // The run is a compaction (`tasks.compact`).
    compaction: compactionState.optional(),
  }).refine(({ state, queuePosition, waitingFor, pending, reason }) =>
    (state === 'queued') === (queuePosition !== undefined) &&
    (state === 'waiting') === (waitingFor !== undefined) &&
    (state === 'waiting') === (pending !== undefined) &&
    (reason === undefined || state === 'failed'), {
    message: 'Queued runs carry a queue position, waiting runs carry a reason and the item they wait on, and only failed runs carry a failure reason',
  }),
  'conversation.lines': z.strictObject({ conversationId: id, fromLine: uint, lines }),
  'conversation.mirrorChanged': z.strictObject({ conversationId: id, receivedLines: uint }),
  // A cloud conversation's goal changed; null once it has none.
  'goal.changed': z.strictObject({ conversationId: id, goal: conversationGoal.nullable() }),
  // A cloud conversation's model, permission mode and team after `tasks.configure` changed one of them.
  'conversation.settings': z.strictObject({
    conversationId: id, model: modelRef.optional(), permissionMode: permissionMode.optional(), team: conversationTeam.optional(),
  }),
  // The context use of a running cloud conversation, for each request to the model.
  'conversation.usage': z.strictObject({ conversationId: id, usage: contextUsage }),
  notification: z.strictObject({
    notificationId: id,
    conversationId: id,
    runId: id.optional(),
    kind: notifyKind,
    text: z.string().min(1),
    createdAt: timestamp,
  }),
};
