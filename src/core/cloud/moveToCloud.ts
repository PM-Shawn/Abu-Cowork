/**
 * The move of a conversation of this computer to the cloud (`toCloud`). The main process keeps it
 * as a record with its files and its package, so it goes on from its last step after a lost
 * connection or a restart, and sends the same bytes again. The conversation stays as it is on this
 * computer, and takes no message, until the server has answered.
 */
import { manifestDigestSource, packageDigestSource, RpcErrorCode, type ConversationNow } from '@abu/protocol';
import { findHandoffRunSessions } from '@/core/agent/agentLoopRunner';
import {
  canQueueInCloud, getQueuedInputs, isUserInputQueuePaused, removeQueuedInput, restoreDequeuedUserInput, sameCloudOrigin, setQueueReadOnly,
  type CloudInputOrigin,
} from '@/core/agent/userInputQueue';
import { armGoal, clearGoalActivation, isGoalArmed } from '@/core/goal/goalActivation';
import { kickGoalDriver } from '@/core/goal/goalDriver';
import { flushIndex, flushStreamSnapshots, flushWrites, loadIndex, loadMessages } from '@/core/session/conversationStorage';
import { projectLedger } from '@/core/session/ledgerReader';
import { latestRunRow } from '@/core/session/loadedMessageSanitizer';
import { placeResults, savedResultNames } from '@/core/session/movedResults';
import { sha256Hex } from '@/core/session/turnUndoRecord';
import { format, getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useTaskExecutionStore } from '@/stores/taskExecutionStore';
import { useToastStore } from '@/stores/toastStore';
import { attachmentFolder, SAVED_RESULTS_GROUP } from './attachments';
import { invokeCloud, isConnectionLoss } from './bridge';
import { CloudDisconnectedError, CloudRpcError } from './client';
import { cloudConnection } from './connection';
import { deleteCloudConversation, entryHere } from './conversationDeletion';
import { readConversationFiles } from './conversationMirror';
import { sendUpload } from './createTask';
import { sameLine } from './dataLine';
import {
  checkedCloudRequest, claim, cloudTeamId, deps, goByServerList, handOverOf, holdsClaim, listConversations, packConversation, PairChangedError,
  refreshCloudCopy, releaseClaim, setReadOnly, setSent, state as setPhase,
} from './handoff';
import { currentInputOrigin, listParams, serverConversationId, setWritableOn, useHandoffStore, type HandOver, type HandoffState } from './handoffStore';
import { beginConversationHandoff } from './localDispatchHandoff';
import { taskOfQueued } from './messageEdits';
import { isShownOn } from './moveBack';
import { logMoveFailure, MoveNoSpaceError, MoveRefusedError } from './moveFailure';
import { moveFailureText } from './moveFailureText';
import {
  closeLeft, closeUnsent, refreshOperations, RoundEnded, TryAgain,
  type MessageDraft, type OperationEnd, type OperationHandler, type OperationHandlers, type OperationRound,
} from './operationRounds';
import { filesKey, requestParams, revokeOf, type NewOperation, type Operation } from './operations';
import { queued, savePausedInputs, transferredInputs } from './opRunner';
import type { LocalInput } from './pendingOps';
import { uploadScans, type UploadRecord } from './uploadRecords';

type Package = ReturnType<typeof packConversation>;

const localIdOf = ({ handOver }: Operation): string => handOver!.localId;
const requestIdOf = ({ params }: Operation): string => String(params.clientRequestId);
const originOf = ({ line, subject }: Operation): CloudInputOrigin => ({ ...line, conversationId: subject });
const digestOf = (text: string): Promise<string> => sha256Hex(new TextEncoder().encode(text));

/** The moves the person asked for since the application started: only then a goal goes on by itself. */
const begun = new Set<string>();
/** Why this computer took a move back. */
const reasons = new Map<string, unknown>();
/** The moves the person took back. */
const withdrawn = new Set<string>();
/** Ends the wait for the step in progress, by conversation. */
const cancellations = new Map<string, () => void>();

const revokeOfMove = (op: Operation): NewOperation => ({
  opId: crypto.randomUUID(), kind: 'revoke', line: op.line, method: 'handoff.toCloud.revoke', targetOpId: op.opId, then: 'none',
  params: { conversationId: op.subject, targetRequestId: requestIdOf(op), clientRequestId: crypto.randomUUID() },
});

// ---- The steps with the server ----

async function takeBackMove(op: Operation, round: OperationRound, reason: unknown): Promise<true> {
  logMoveFailure(reason);
  reasons.set(op.opId, reason);
  await round.host('operations.open', { operations: [revokeOfMove(op)] });
  await round.refresh();
  return true;
}

async function sendFiles(op: Operation, round: OperationRound): Promise<boolean> {
  if (op.state === 'blocked') {
    const { space } = await round.host<UploadRecord>('upload.get', { serverId: op.line.serverId, clientRequestId: filesKey(op) });
    if (op.problem === 'noSpace' && space) throw new MoveNoSpaceError(space.neededBytes, space.freeBytes);
    throw new Error(`The files of the move were not taken: ${op.problem}`);
  }
  // The server drops the files sent before first.
  const all = await round.host<Operation[]>('operations.list');
  if (all.some(({ causeOpId }) => causeOpId === op.opId)) return false;
  return sendUpload(op, round);
}

/** The messages that go along, in their order. One the conversation holds already has ended. */
async function inputsOf(op: Operation, round: OperationRound, saved: ReadonlySet<string>): Promise<NonNullable<Package['inputs']>> {
  const paused = op.handOver!.queuePaused === true;
  const rows = (await round.host<LocalInput[]>('inputs.list', {})).filter(row =>
    row.localConversationId === localIdOf(op) && sameCloudOrigin(originOf(op), row as CloudInputOrigin)
    && !saved.has(row.record.messageId) && !saved.has(`steer-${row.record.messageId}`));
  return {
    hold: paused ? 'user' : 'none',
    records: rows.map(({ record }) => record),
    positions: rows.map(({ record: { messageId, fact } }, index) => ({
      messageId, state: !paused && fact === 'never' ? 'queued' : 'waiting', position: index + 1, ...(fact !== 'never' && { seenFact: fact }),
    })),
  };
}

/** The names of the saved results among the files that go along. */
function sentResults(upload: UploadRecord | undefined): Set<string> {
  const prefix = `${attachmentFolder(SAVED_RESULTS_GROUP)}/`;
  return new Set(upload?.attachments?.files.flatMap(({ path }) => (path.startsWith(prefix) ? [path.slice(prefix.length)] : [])));
}

/** Saves the conversation as it is now, which is what every attempt sends. */
async function pack(op: Operation, round: OperationRound): Promise<true> {
  const id = localIdOf(op);
  const { serverId, deviceId, dataEpoch } = op.line;
  const { items } = await round.read(op, 'conversations.list', listParams(serverId, dataEpoch));
  const item = items.find(({ id: listed }) => listed === op.subject);
  if (item && (item.location !== 'device' || item.deviceId !== deviceId)) {
    throw new MoveRefusedError('moving', 'The conversation location has changed');
  }
  await flushStreamSnapshots();
  await flushWrites();
  await flushIndex();
  const meta = (await loadIndex()).entries[id];
  if (!meta) throw new MoveRefusedError('gone', 'The conversation is no longer on this computer');
  const { teamId: _teamId, ...unteamed } = meta;
  const upload = op.upload && await round.host<UploadRecord>('upload.get', { serverId, clientRequestId: filesKey(op) });
  const manifest = upload && uploadScans(upload).flatMap(part => part.files);
  // The server knows the conversation by its own id, and writes the final place of each result.
  const files = placeResults(await readConversationFiles(await cloudTeamId(meta) ? meta : unteamed, op.subject), {
    conversationId: id, directory: `/conversations/${op.subject}/results`, held: sentResults(upload),
  });
  const { messages } = projectLedger({
    ledgerText: files['messages.jsonl'], snapshotText: files['stream-snapshot.json'] && JSON.stringify(files['stream-snapshot.json']),
  });
  const live = useTaskExecutionStore.getState().getExecutionByConversationId(id)?.plannedSteps;
  const plan = live?.length ? live : messages.slice().reverse().find(message => message.plannedSteps?.length)?.plannedSteps ?? [];
  const { armedGoalId, unfinishedTurn } = op.handOver!;
  const content = packConversation({
    formatVersion: 1, files, goal: meta.goal ? { state: meta.goal, armed: armedGoalId !== undefined } : null,
    todos: plan, plannedSteps: plan, permissionMode: meta.permissionMode ?? useSettingsStore.getState().permissionMode,
    inputs: await inputsOf(op, round, new Set(messages.filter(({ role }) => role === 'user').map(message => message.id))),
    ...(unfinishedTurn && { unfinishedTurn }),
  });
  const params = {
    conversationId: op.subject, clientRequestId: requestIdOf(op), locationRevision: item?.locationRevision ?? 0,
    origin: { deviceId, ...(meta.workspacePath && { path: meta.workspacePath }) },
    packageSha256: await digestOf(packageDigestSource(content)),
    ...(manifest && { manifestDigest: await digestOf(manifestDigestSource(manifest)) }),
  };
  checkedCloudRequest(op.line, { ...params, ...(op.upload && { uploadId: op.upload.id }), package: content });
  await round.packed(op, params, content as unknown as Operation['params']);
  return true;
}

async function ask(op: Operation, round: OperationRound): Promise<true> {
  await round.prepareRun(op);
  const content = await round.host<Package | null>('operations.package', { opId: op.opId });
  if (!content) throw new Error('The package of the move is missing');
  const reply = await round.ask(op, 'handoff.toCloud', { ...requestParams(op), package: content as unknown as Operation['params'][string] });
  if ('refusal' in reply) {
    const { code } = reply.refusal;
    if (code === RpcErrorCode.uploadGone || code === RpcErrorCode.attachmentsGone) {
      await round.newUpload(reply.record);
      return true;
    }
    const { now } = await round.resultOf(reply.record);
    await round.conclude(reply.record, { accepted: false, answer: { code }, now });
    return true;
  }
  const { result } = reply;
  if (!('now' in result) || !result.now) throw new Error('The server took the conversation without its state');
  await round.conclude(reply.record, { accepted: 'ok' in result, answer: result, now: result.now });
  return true;
}

// ---- The end of the move ----

interface Ending {
  op: Operation;
  id: string;
  /** The server has carried the move out. */
  taken: boolean;
  now?: ConversationNow;
}

function endingOf({ op, target, outcome }: OperationEnd): Ending {
  const move = target ?? op;
  const answer = outcome?.answer as { target?: string } | undefined;
  return {
    op: move, id: localIdOf(move), now: outcome?.now,
    taken: target ? answer?.target === 'accepted' : outcome?.accepted === true,
  };
}

/** The messages of the conversation that wait on this computer, in the order they are saved in. */
async function showWaiting(id: string, origin: CloudInputOrigin): Promise<void> {
  const rows = (await invokeCloud<LocalInput[]>('inputs.list')).filter(row =>
    row.localConversationId === id && sameCloudOrigin(origin, row as CloudInputOrigin));
  leaveQueue(id, origin, rows.map(({ record }) => record.messageId));
  for (const row of rows) restoreDequeuedUserInput(id, queued(row), true);
}

/** Takes messages of the move out of the queue, which the person can use again from here on. */
function leaveQueue(id: string, origin: CloudInputOrigin, messageIds: readonly string[]): void {
  setQueueReadOnly(id);
  for (const item of getQueuedInputs(id)) {
    if (messageIds.includes(item.id) && sameCloudOrigin(origin, item.cloudOrigin)) removeQueuedInput(id, item.id, item);
  }
}

/** The server deleted its conversation: the one here goes on by itself, and the server gets it under another id. */
function standAlone(id: string, serverId: string): void {
  setWritableOn(id);
  useHandoffStore.setState(({ serverConversations }) => ({
    serverConversations: { ...serverConversations, [id]: { serverId, conversationId: crypto.randomUUID() } },
  }));
}

async function leaveForCloud({ op, id, now }: Ending, isNew: boolean): Promise<void> {
  const content = await invokeCloud<Package | null>('operations.package', { opId: op.opId });
  if (!content) throw new Error('The package of the move is missing');
  const origin = originOf(op);
  const records = content.inputs?.records ?? [];
  await setReadOnly(id, true);
  setSent(id, {
    ...origin, requestId: requestIdOf(op),
    queuedInputs: records.map(({ messageId, body }) => ({ id: messageId, text: body!.content, timestamp: body!.timestamp, cloudOrigin: origin })),
    messageCount: projectLedger({
      ledgerText: content.files['messages.jsonl'],
      snapshotText: content.files['stream-snapshot.json'] && JSON.stringify(content.files['stream-snapshot.json']),
    }).messages.length,
  });
  leaveQueue(id, origin, records.map(({ messageId }) => messageId));
  setPhase(id, 'cloud');
  if (isNew && now?.writer !== 'cloud' && now?.deviceName) {
    const { cloud } = getI18n();
    useToastStore.getState().addToast({
      type: 'info', title: cloud.moveToCloud, message: format(cloud.taskContinuedElsewhere, { deviceName: now.deviceName }),
    });
  }
}

/** The conversation was in the cloud and was deleted there. It stays here, and its messages wait for the person. */
async function keepDeleted({ op, id }: Ending, isNew: boolean): Promise<MessageDraft[]> {
  const content = await invokeCloud<Package | null>('operations.package', { opId: op.opId });
  const messageIds = content?.inputs?.records.map(({ messageId }) => messageId) ?? [];
  const rows = await transferredInputs(id, messageIds);
  const drafts: MessageDraft[] = [];
  for (const messageId of messageIds) {
    const row = rows.get(messageId);
    if (!row) throw new Error('A message of the move is not on this computer');
    drafts.push({ messageId, opId: crypto.randomUUID(), task: await taskOfQueued(id, queued(row)) });
  }
  leaveQueue(id, originOf(op), messageIds);
  standAlone(id, op.line.serverId);
  setPhase(id, 'device');
  if (isNew) {
    const { cloud } = getI18n();
    useToastStore.getState().addToast({ type: 'info', title: cloud.moveToCloud, message: cloud.handedOverThenDeleted });
  }
  return drafts;
}

/** The person deleted the conversation here while it was on its way. */
async function deleteThere({ op, taken, now }: Ending): Promise<void> {
  if (!taken || now?.deleted) return;
  const deletion = await deleteCloudConversation(op.subject, op.line, async () => {});
  if (deletion === 'unreachable') throw new CloudDisconnectedError();
  if (deletion === 'refused') useToastStore.getState().addToast({ type: 'error', title: getI18n().sidebar.deleteConversationFailed });
}

function tellWhy(op: Operation, end: OperationEnd): void {
  if (!end.isNew || withdrawn.has(op.opId)) return;
  const t = getI18n();
  const code = (op.outcome?.answer as { code?: number } | undefined)?.code;
  const reason = reasons.get(op.opId) ?? (code === undefined ? new Error('The server did not take the conversation') : new CloudRpcError(code, ''));
  useToastStore.getState().addToast({ type: 'error', title: t.cloud.moveToCloud, message: moveFailureText(t, reason, true) });
}

/** The conversation goes on here as before the move. Its messages wait for the person. */
async function goOnHere({ op, id, now }: Ending): Promise<void> {
  await showWaiting(id, originOf(op));
  const { armedGoalId } = op.handOver!;
  const asked = begun.delete(op.opId);
  if (now && now.writer !== 'caller' && now.writer !== 'none') {
    await goByServerList(id);
    return;
  }
  if (!asked || armedGoalId === undefined || useChatStore.getState().conversationIndex[id]?.goal?.id !== armedGoalId) return;
  armGoal(id, armedGoalId, Date.now());
  kickGoalDriver(id);
}

const settle: OperationHandler['settle'] = async end => {
  const ending = endingOf(end);
  const { op, id, taken, now } = ending;
  if (await entryHere(id) === undefined) {
    await deleteThere(ending);
    return undefined;
  }
  if (taken && now?.deleted) return { drafts: await keepDeleted(ending, end.isNew) };
  if (taken) {
    await leaveForCloud(ending, end.isNew);
    return undefined;
  }
  if (now?.deleted) standAlone(id, op.line.serverId);
  setPhase(id, 'device');
  tellWhy(op, end);
  return undefined;
};

const closed: OperationHandler['closed'] = end => {
  const ending = endingOf(end);
  const { op, id, taken, now } = ending;
  reasons.delete(op.opId);
  withdrawn.delete(op.opId);
  if (!useChatStore.getState().conversationIndex[id]) return;
  const work = !taken ? goOnHere(ending) : now?.deleted ? undefined : refreshCloudCopy(id);
  // The next connection reads the place and the copy again.
  void work?.catch((error: unknown) => { if (!isConnectionLoss(error)) throw error; });
};

export const toCloud: OperationHandler = {
  async step(op, round) {
    try {
      if (op.state === 'blocked' || (op.upload && !op.upload.done)) return await sendFiles(op, round);
      return await (op.state === 'prepared' ? pack(op, round) : ask(op, round));
    } catch (error) {
      if (error instanceof TryAgain || error instanceof RoundEnded) throw error;
      if (isConnectionLoss(error)) throw new TryAgain();
      return takeBackMove(op, round, error);
    }
  },
  settle,
  closed,
};

export const revokeMoveToCloud: OperationHandler = {
  async step(op, round) {
    const reply = await round.ask(op, 'handoff.toCloud.revoke');
    if ('refusal' in reply) throw reply.refusal;
    await round.conclude(reply.record, { accepted: true, answer: reply.result, now: reply.result.now });
    return true;
  },
  settle,
  closed,
};

const handlers: OperationHandlers = { toCloud, revoke: revokeMoveToCloud };

// ---- What the records show ----

const PHASES: ReadonlySet<HandoffState | undefined> = new Set<HandoffState>(['uploading', 'checkingLocation']);

/** Shows the moves the records tell of. */
export function showHandOvers(all: readonly Operation[]): void {
  const connected = cloudConnection.getSnapshot().status === 'connected';
  const handOvers: Record<string, HandOver> = {};
  const phases: Record<string, HandoffState> = {};
  for (const op of all) {
    if (op.kind !== 'toCloud') continue;
    const id = localIdOf(op);
    handOvers[id] = handOverOf(op);
    if (revokeOf(all, op)?.outcome || op.outcome) continue;
    const checking = !isShownOn(op.line) || (op.askedAt !== undefined && !connected);
    phases[id] = checking ? 'checkingLocation' : 'uploading';
    setQueueReadOnly(id, getI18n().cloudRun.localDispatchUnavailable);
  }
  const { conversations, handOvers: before } = useHandoffStore.getState();
  // A record that has gone since took its phase and its hold on the queue along.
  for (const id of Object.keys(before)) {
    if (handOvers[id]) continue;
    setQueueReadOnly(id);
    if (PHASES.has(conversations[id])) phases[id] = 'device';
  }
  useHandoffStore.setState({ handOvers, conversations: { ...conversations, ...phases } });
}

/** Ends the moves to a server this computer is no longer paired with. Their conversations stay here. */
export async function closeMovesElsewhere(): Promise<void> {
  const paired = cloudConnection.getSnapshot().server;
  if (!paired) return;
  const all = await invokeCloud<Operation[]>('operations.list');
  const left = all.filter(({ kind, line }) => kind === 'toCloud' && line.serverId !== paired.serverId);
  if (!left.length) return;
  for (const op of left) await closeLeft(revokeOf(all, op) ?? op, handlers);
  await refreshOperations();
}

// ---- What the person asks for ----

/** Waits for the step in progress. A step that waits for the person is stopped, and goes along unanswered. */
async function stopAtStep(id: string, holds: () => boolean, settled: Promise<void>, cancelled: Promise<void>): Promise<void> {
  const [{ request }, permissions] = await Promise.all([import('@/core/sidecar/sidecarManager'), import('@/core/agent/permissionBridge')]);
  const runs = findHandoffRunSessions(id);
  await Promise.all(runs.map(run => request('agent.stopAtStepBoundary', { runId: run.runId })));
  if (!holds()) return;
  const withdrawWait = () => {
    if (!holds()) return;
    if (permissions.getPendingCommandConfirmation()?.conversationId === id || permissions.getPendingFilePermission()?.conversationId === id
      || permissions.getPendingUserQuestions().some(item => item.conversationId === id)) {
      for (const run of runs) run.shellAbortController.abort();
    }
  };
  const stopWatching = [permissions.subscribeToCommandConfirmation(withdrawWait), permissions.subscribeToFilePermission(withdrawWait),
    permissions.subscribeUserQuestion(withdrawWait)];
  try {
    withdrawWait();
    await Promise.race([settled, cancelled]);
    if (holds()) await Promise.all(runs.map(run => run.resourceSettlement?.settlement));
  } finally {
    for (const off of stopWatching) off();
  }
}

/** Saves the messages that wait in the queue beside those from the cloud, and gives the ids of all that go along. */
async function saveQueue(id: string, origin: CloudInputOrigin, token: string): Promise<string[]> {
  const own = getQueuedInputs(id).filter(item => !item.isSystem && (!item.cloudOrigin || sameCloudOrigin(origin, item.cloudOrigin)));
  if (own.some(item => item.unconfirmed || item.missingFiles || (!item.cloudOrigin && !canQueueInCloud(item)))) {
    throw new MoveRefusedError('queuedDeviceInput', 'A queued message needs this computer');
  }
  const typed = own.filter(item => !item.cloudOrigin);
  if (typed.length) {
    await savePausedInputs(id, origin, typed, token);
    setWritableOn(id, origin);
    for (const item of typed) removeQueuedInput(id, item.id, item);
    await showWaiting(id, origin);
  }
  return own.map(item => item.id);
}

/** 「交给云端继续」: ends once the move is recorded, which goes on by itself from there. */
export async function moveToCloud(id: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const host = deps();
  // A conversation in the cloud, moving or gone is refused before anything of the move is written,
  // as is one whose team stays on this computer.
  await cloudTeamId(useChatStore.getState().conversationIndex[id]);
  const entry = useChatStore.getState().conversationIndex[id];
  if (!entry || entry.readOnly) throw new MoveRefusedError('unavailable', 'This conversation is unavailable for handoff');
  const token = claim(id);
  const holds = () => holdsClaim(id, token);
  const dispatch = beginConversationHandoff(id);
  const cancelled = new Promise<void>(resolve => cancellations.set(id, resolve));
  let cancelling: Promise<void> | undefined;
  const abort = () => { cancelling = cancelMoveToCloud(id); };
  signal?.addEventListener('abort', abort, { once: true });
  const armed = entry.goal && isGoalArmed(id, entry.goal.id) ? entry.goal.id : undefined;
  let opened = false;
  try {
    setPhase(id, 'waitingForCloudBoundary');
    if (armed) clearGoalActivation(id);
    const cloudId = serverConversationId(id, host.serverId);
    const { serverId, deviceId, dataEpoch } = host;
    const line = { serverId, deviceId, dataEpoch };
    const origin = { ...line, conversationId: cloudId };
    const item = (await listConversations(host)).items.find(({ id: listed }) => listed === cloudId);
    if (!holds()) return;
    if (item && (item.location !== 'device' || item.deviceId !== deviceId)) throw new MoveRefusedError('moving', 'The conversation location has changed');
    if (!sameCloudOrigin(origin, currentInputOrigin(id))) throw new PairChangedError();
    const prior = useHandoffStore.getState().writableOn[id];
    if (prior && !sameCloudOrigin(prior, origin)) setWritableOn(id);
    await Promise.race([dispatch.prepared, cancelled]);
    if (!holds()) return;
    await stopAtStep(id, holds, dispatch.settled, cancelled);
    if (!holds()) return;

    setPhase(id, 'uploading');
    await flushStreamSnapshots();
    await flushWrites();
    await flushIndex();
    const messages = useChatStore.getState().conversations[id]?.messages ?? await loadMessages(id, { strictRead: true });
    const queuePaused = isUserInputQueuePaused(id) && getQueuedInputs(id).length > 0;
    const messageIds = await saveQueue(id, origin, token);
    signal?.throwIfAborted();
    const operation: NewOperation = {
      opId: crypto.randomUUID(), kind: 'toCloud', line, method: 'handoff.toCloud',
      params: { conversationId: cloudId, clientRequestId: crypto.randomUUID() },
      handOver: {
        localId: id, ...(queuePaused && { queuePaused }), ...(armed && { armedGoalId: armed }),
        ...(latestRunRow(messages)?.runState === 'stoppedForHandoff' && { unfinishedTurn: true }),
      },
    };
    const resultNames = savedResultNames(await readConversationFiles(entry), id);
    await invokeCloud('upload.prepareMove', { serverId, operation, root: entry.workspacePath ?? null, messageIds, resultNames });
    opened = true;
    begun.add(operation.opId);
    setQueueReadOnly(id, getI18n().cloudRun.localDispatchUnavailable);
    useHandoffStore.setState(({ handOvers }) => ({
      handOvers: { ...handOvers, [id]: { opId: operation.opId, serverId, deviceId, conversationId: cloudId } },
    }));
    if (signal?.aborted) await cancelMoveToCloud(id);
  } finally {
    signal?.removeEventListener('abort', abort);
    try {
      await cancelling;
    } finally {
      dispatch.release();
      cancellations.delete(id);
      releaseClaim(id, token);
      if (!opened) {
        setPhase(id, 'device');
        if (armed) {
          armGoal(id, armed, Date.now());
          // The round may have ended while the move waited for it.
          kickGoalDriver(id);
        }
      }
    }
  }
  await refreshOperations();
}

/** Takes back a move to the cloud. One that still waits for the step in progress has no record, and the step goes on. */
export async function cancelMoveToCloud(id: string): Promise<void> {
  const move = useHandoffStore.getState().handOvers[id];
  if (!move) {
    if (useHandoffStore.getState().conversations[id] !== 'waitingForCloudBoundary') return;
    releaseClaim(id);
    try {
      const { request } = await import('@/core/sidecar/sidecarManager');
      await Promise.all(findHandoffRunSessions(id).map(run => request('agent.cancelStopAtStepBoundary', { runId: run.runId })));
    } finally {
      cancellations.get(id)?.();
    }
    return;
  }
  const all = await invokeCloud<Operation[]>('operations.list');
  const op = all.find(({ opId }) => opId === move.opId);
  if (!op || op.outcome || revokeOf(all, op)) return;
  const revoke = revokeOfMove(op);
  withdrawn.add(op.opId);
  await invokeCloud('operations.open', { operations: [revoke] });
  const reached = cloudConnection.getSnapshot().status === 'connected' && sameLine(cloudConnection.currentLine(), op.line);
  if (!reached) await closeUnsent(revoke.opId, handlers);
  await refreshOperations();
}
