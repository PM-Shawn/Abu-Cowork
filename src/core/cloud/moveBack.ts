/**
 * The two ways a conversation of the server comes to this computer. The main process keeps each as
 * a record, so it goes on from its last step after a lost connection or a restart.
 *
 * - A move back (`toDevice`) from the cloud. The conversation is written here in two parts: what
 *   the saved package holds needs no connection, and the files of its messages and the word to the
 *   server that they arrived follow with one.
 * - A take-back (`reclaim`) of a conversation that nobody writes: its place is one a restored
 *   backup names, or its computer was removed. The server gives it to the first computer that asks.
 */
import {
  conversationSnapshot, handoffPayload, RpcErrorCode, type ConversationNow, type ConversationSnapshot, type methods, type MovedInputs, type MoveStage, type RpcMethod,
  type TeamDefinition,
} from '@abu/protocol';
import { appDataDir, join } from '@tauri-apps/api/path';
import type { z } from 'zod';
import { runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { agentRegistry } from '@/core/agent/registry';
import { runQueuedInputs } from '@/core/agent/queuedInputRun';
import {
  getQueuedInputs, isUserInputQueuePaused, resumeUserInputQueue, sameCloudOrigin, updateQueuedInput, type CloudInputOrigin,
} from '@/core/agent/userInputQueue';
import { armGoal } from '@/core/goal/goalActivation';
import { kickGoalDriver } from '@/core/goal/goalDriver';
import { sanitizeGoalState } from '@/core/goal/goalTypes';
import { flushIndex, flushWrites, loadIndex, loadMessages, updateIndexEntry } from '@/core/session/conversationStorage';
import { rendererConversationFs } from '@/core/session/conversationFsRenderer';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { projectLedger } from '@/core/session/ledgerReader';
import { placeResults, savedResultNames } from '@/core/session/movedResults';
import { format, getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { showWriteBackInConversation, useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { invokeCloud, isConnectionLoss } from './bridge';
import { CloudRpcError } from './client';
import { cloudConnection } from './connection';
import { deletedByThisComputer, entryHere } from './conversationDeletion';
import { allowConversationMirror, readConversationFiles } from './conversationMirror';
import { nobodyWrites } from './conversationPlace';
import { addServedTeam } from './conversationTeams';
import { readAnywhere, readChunks } from './copyRead';
import { sameLine, type DataLine } from './dataLine';
import {
  arrivingTeam, claim, copyRefreshEnded, deps, goByServerList, holdsClaim, listConversations, packagedTeamId, PairChangedError,
  readCopyAfterMove, refreshCloudCopy, releaseClaim, setSent, state as setPhase, zEntry,
} from './handoff';
import { currentInputOrigin, localConversationId, serverConversationId, setWritableOn, useHandoffStore, type HandoffState, type MoveBack } from './handoffStore';
import { acknowledgeTaken } from './installedMessages';
import { installFiles } from './localCopy';
import { beginConversationHandoff } from './localDispatchHandoff';
import { keepMessageFiles } from './messageFiles';
import { picturesHere, placeImageEdits, type MovedPictures } from './movedImageEdits';
import { logMoveFailure, MoveRefusedError } from './moveFailure';
import {
  closeUnsent, operationsChanged, refreshOperations, RoundEnded, TryAgain, type OperationEnd, type OperationHandler, type OperationRound,
} from './operationRounds';
import { receivedPackage, revokeOf, revokeOfMove, type NewOperation, type Operation, type StepResult } from './operations';
import { queued, savePausedInputs } from './opRunner';
import type { LocalInput } from './pendingOps';
import { turnRecorder, writeBack } from './writeBack';

const PACKAGE_LIMIT_BYTES = 64 * 1024 ** 2;

type Outcome = NonNullable<Operation['outcome']>;

const localIdOf = ({ subject, line }: Operation): string => localConversationId(subject, line.serverId);
const requestIdOf = ({ params }: Operation): string => String(params.clientRequestId);
/** What the server names the handing over of the messages by. */
const handoffIdOf = (op: Operation): string => (op.kind === 'reclaim' ? requestIdOf(op) : op.moveBack!.handoffId!);
const originOf = ({ line, subject }: Operation): CloudInputOrigin => ({ ...line, conversationId: subject });

/** How the move ended or stands, from the answer of the move or of the request that took it back. */
function stageOf({ answer }: Outcome): MoveStage {
  const { move, code } = answer as unknown as Partial<MoveStage> & { code?: number };
  if (move === undefined) return { move: 'refused', ...(code !== undefined && { moveCode: code }) };
  return answer as unknown as MoveStage;
}

/** The conversation is this computer's again, or nobody's any more: its copy here can be written. */
const isOurs = ({ writer, deleted }: ConversationNow): boolean => writer === 'caller' || deleted;

function forget(id: string): void {
  useHandoffStore.setState(({ moveBacks }) => ({ moveBacks: Object.fromEntries(Object.entries(moveBacks).filter(([key]) => key !== id)) }));
}

// ---- The steps with the server ----

const PHASES: Partial<Record<Operation['state'], HandoffState>> = {
  requested: 'waitingForDeviceBoundary', receiving: 'waitingForDeviceBoundary',
  received: 'writingBack', needsFolder: 'needsFolder', completing: 'writingBack',
};

/** Where the server says the move is; `unknown` when it has no word of the request. */
async function readStage(op: Operation, round: OperationRound): Promise<{ stage: MoveStage | 'unknown'; now: ConversationNow }> {
  const found = await round.resultOf(op);
  if (!found.known) return { stage: 'unknown', now: found.now };
  if (found.outcome === 'refused') return { stage: { move: 'refused', moveCode: found.refusalCode }, now: found.now };
  return { stage: found.result as unknown as MoveStage, now: found.now };
}

const conclude = (op: Operation, round: OperationRound, answer: MoveStage, now?: ConversationNow): Promise<void> =>
  round.conclude(op, { accepted: answer.move !== 'refused', answer, ...(now && { now }) });

async function request(op: Operation, round: OperationRound): Promise<true> {
  const reply = await round.ask(op, 'handoff.toDevice.request');
  if ('refusal' in reply) await conclude(reply.record, round, { move: 'refused', moveCode: reply.refusal.code });
  else await round.change(reply.record, { event: 'moveAccepted' });
  return true;
}

/** The server gives one chunk of a package at a time to a connection. */
let reading: Promise<unknown> = Promise.resolve();
function readNext<T>(read: () => Promise<T>): Promise<T> {
  const chunk = reading.then(read, read);
  reading = chunk.then(() => {}, () => {});
  return chunk;
}

/** What `round` reads, for code that works with any connection. */
const callsOf = (op: Operation, round: OperationRound) => ({
  serverId: op.line.serverId, deviceId: op.line.deviceId, dataEpoch: op.line.dataEpoch,
  call: ((method: RpcMethod, params: never) => round.read(op, method, params)) as ReturnType<typeof deps>['call'],
  host: <T>(action: Parameters<OperationRound['host']>[0], params: Record<string, unknown>) => round.host<T>(action, params),
  newRequestId: () => crypto.randomUUID(),
});

async function receive(op: Operation, round: OperationRound): Promise<true> {
  const { stage, now } = await readStage(op, round);
  if (stage === 'unknown') {
    // The server keeps a request for as long as a move can take.
    await conclude(op, round, { move: 'superseded', endedBy: 'expired' }, now);
    return true;
  }
  if (stage.move === 'preparing') throw new TryAgain();
  if (stage.move !== 'ready') {
    await conclude(op, round, stage, now);
    return true;
  }
  const requestId = requestIdOf(op);
  const json = await readChunks(offset => readNext(() => round.read(op, 'handoff.pending.read', { conversationId: op.subject, requestId, offset })
    .then(undefined, (error: unknown) => {
      if (error instanceof CloudRpcError && error.code === RpcErrorCode.notFound) return null;
      throw error;
    })), PACKAGE_LIMIT_BYTES);
  // The move changed while its package was read.
  if (json === null) throw new TryAgain();
  try {
    const payload = handoffPayload.parse(JSON.parse(json));
    const team = await arrivingTeam(callsOf(op, round), packagedTeamId(payload.package.files['index.json'], op.subject));
    await round.received(op, { ...payload, ...(team !== undefined && { team }) });
  } catch (error) {
    await leaveInCloud(op, round, error);
  }
  return true;
}

/** The moves this computer took back because it could not write what arrived. */
const unwritten = new Set<string>();

/** What arrived cannot be written here: the conversation stays in the cloud, where it goes on as before. */
async function leaveInCloud(op: Operation, round: OperationRound, error: unknown): Promise<void> {
  if (error instanceof TryAgain || error instanceof RoundEnded) throw error;
  if (isConnectionLoss(error)) throw new TryAgain();
  logMoveFailure(error);
  unwritten.add(op.opId);
  await round.host('operations.open', { operations: [revokeOfMove(op)] });
  await round.refresh();
}

async function packageOf({ opId }: Operation) {
  const content = await invokeCloud('operations.package', { opId });
  if (content === null) throw new Error('The record of the move has no package');
  return receivedPackage.parse(content);
}
type KeptPackage = Awaited<ReturnType<typeof packageOf>>;

type ConversationFiles = KeptPackage['package']['files'];

/** A conversation as the server gives it to this computer. */
interface Arriving {
  files: ConversationFiles;
  goal: unknown;
  plannedSteps: readonly unknown[];
  permissionMode: KeptPackage['package']['permissionMode'];
  inputs: MovedInputs;
  /** The definition of its team when this computer lacks it; null when the server has none. */
  team: TeamDefinition | null | undefined;
  /** The saved results that are on this computer. */
  results: ReadonlySet<string>;
  /** The pictures of its image edits that are on this computer. */
  pictures: MovedPictures;
  folder: string | null | undefined;
  /** What the conversation says about its new place. */
  notice: string;
  /** Goes on with what the server had not finished; absent when everything waits for the person. */
  goOn?: (rows: readonly Row[]) => void;
}

function usersIn(files: ConversationFiles): string[] {
  const snapshot = files['stream-snapshot.json'];
  const history = projectLedger({ ledgerText: files['messages.jsonl'], snapshotText: snapshot && JSON.stringify(snapshot) });
  if (history.corruptCount) throw new Error('Invalid conversation ledger');
  return history.messages.filter(({ role }) => role === 'user').map(message => message.id);
}

/** What `inputs.receive` is asked with. All messages wait for the person unless the conversation goes on here. */
const arrivalOf = (op: Operation, id: string, { files, inputs }: Pick<Arriving, 'files' | 'inputs'>, goesOn: boolean) => ({
  ...originOf(op), localConversationId: id, handoffId: handoffIdOf(op),
  inputs: goesOn ? inputs : { ...inputs, hold: 'user' as const }, saved: usersIn(files),
});

function inputsOf({ package: { inputs } }: KeptPackage): MovedInputs {
  if (!inputs) throw new Error('The package does not name its messages');
  return inputs;
}

/** What the saved package of the move holds. */
async function arrivingPackage(op: Operation, id: string): Promise<Arriving> {
  const content = await packageOf(op);
  const { files, goal, plannedSteps, permissionMode } = content.package;
  return {
    files, goal: goal?.state, plannedSteps, permissionMode, inputs: inputsOf(content), team: content.team,
    results: new Set(content.results?.map(({ name }) => name)), folder: await folderOf(op, id, content),
    pictures: await picturesHere(op.line.serverId, id, content.imageEdits ?? []),
    notice: getI18n().cloudRun.movedToDevice, goOn: rows => goOnHere(id, requestIdOf(op), content.package, rows),
  };
}

/** Fails for a package this computer could not write, while the conversation can still stay in the cloud. */
async function checkPackage(op: Operation, id: string, content: KeptPackage): Promise<void> {
  const { files, goal } = content.package;
  if (!zEntry(files['index.json'], op.subject)) throw new Error('The conversation package has no matching index entry');
  if (goal && !sanitizeGoalState(goal.state)) throw new Error('Invalid conversation goal');
  await invokeCloud('inputs.receive', { ...arrivalOf(op, id, { files, inputs: inputsOf(content) }, true), check: true });
}

/** The folder the changed files go to: the one the person chose, else the one the conversation was sent from. */
async function folderOf(op: Operation, id: string, content: KeptPackage): Promise<string | null | undefined> {
  const kept = content.changes.length && op.moveBack!.folder === undefined
    ? await invokeCloud<string | null>('writeBack.folder', { serverId: op.line.serverId, conversationId: op.subject }) : null;
  return op.moveBack!.folder ?? kept ?? useChatStore.getState().conversationIndex[id]?.workspacePath;
}

/** Writes what the cloud changed into the folder. False when there is no folder to write to. */
async function writeChanges(op: Operation, round: OperationRound, id: string, content: KeptPackage): Promise<boolean> {
  if (!content.changes.length) return true;
  const root = await folderOf(op, id, content);
  // The write-back is a turn of this conversation, which the server names by its own id.
  const result = root
    ? await writeBack({
      ...callsOf(op, round), recorder: { ...turnRecorder, conversationOf: () => id },
      join: (folder, relative) => folder.replace(/[/\\]$/, '') + '/' + relative,
    }, op.subject, root)
    : { status: 'needsFolder' as const, conversationId: op.subject };
  showWriteBackInConversation(id, result);
  return result.status !== 'needsFolder';
}

/** Fetches the saved results the conversation refers to while the server still has it. False when the move is over there. */
async function fetchResults(op: Operation, round: OperationRound, id: string, { results = [] }: KeptPackage): Promise<boolean> {
  const requestId = requestIdOf(op);
  for (const { name, size, sha256 } of results) {
    const file = { serverId: op.line.serverId, localConversationId: id, name, sha256, size };
    if (await round.host<string | null>('file.keepResult', file) !== null) continue;
    let kept: string | null = null;
    for (let offset: number | null = 0; offset !== null;) {
      const from: number = offset;
      const part: { data: string; nextOffset: number | null } | null = await readNext(() =>
        round.read(op, 'handoff.pending.readResult', { conversationId: op.subject, requestId, name, offset: from }).then(undefined, (error: unknown) => {
          if (error instanceof CloudRpcError && error.code === RpcErrorCode.notFound) return null;
          throw error;
        }));
      if (part === null) {
        if (await concludeWhenOver(op, round)) return false;
        throw new Error(`The server does not have the saved result ${name}`);
      }
      kept = await round.host<string | null>('file.keepResult', { ...file, offset: from, data: part.data });
      offset = part.nextOffset;
    }
    if (kept === null) throw new Error(`The server left out a part of the saved result ${name}`);
  }
  return true;
}

/** Fetches the pictures of the image edits that can be carried out here. False when the move is over there. */
async function fetchPictures(op: Operation, round: OperationRound, id: string, { imageEdits = [] }: KeptPackage): Promise<boolean> {
  const here = await picturesHere(op.line.serverId, id, imageEdits);
  for (const { messageId, attachments } of imageEdits) {
    if (Object.keys(here.get(messageId)!).length === attachments.length) continue;
    const fetched = await readNext(() => keepMessageFiles(op.line, { conversationId: op.subject, messageId, attachments }, id).then(() => true, (error: unknown) => {
      if (error instanceof CloudRpcError && error.code === RpcErrorCode.notFound) return false;
      throw error;
    }));
    if (fetched) continue;
    if (await concludeWhenOver(op, round)) return false;
    throw new Error('The server does not have the pictures of an image edit');
  }
  return true;
}

async function writeHere(op: Operation, round: OperationRound): Promise<true> {
  const id = localIdOf(op);
  let written: boolean;
  try {
    const content = await packageOf(op);
    await checkPackage(op, id, content);
    if (!await fetchResults(op, round, id, content) || !await fetchPictures(op, round, id, content)) return true;
    written = await writeChanges(op, round, id, content);
  } catch (error) {
    await leaveInCloud(op, round, error);
    return true;
  }
  if (written) return complete(op, round);
  await round.change(op, { event: 'folderMissing' });
  return true;
}

/** Closes the record when the move ended on the server. False while the server still holds the conversation for this computer. */
async function concludeWhenOver(op: Operation, round: OperationRound): Promise<boolean> {
  const { stage, now } = await readStage(op, round);
  if (stage !== 'unknown' && (stage.move === 'ready' || stage.move === 'preparing')) return false;
  await conclude(op, round, stage === 'unknown' ? { move: 'superseded', endedBy: 'expired' } : stage, now);
  return true;
}

async function complete(op: Operation, round: OperationRound): Promise<true> {
  const { completeRequestId, packageVersion } = op.moveBack!;
  const reply = await round.ask(op, 'handoff.toDevice.complete', {
    conversationId: op.subject, requestId: requestIdOf(op), packageVersion: packageVersion!, clientRequestId: completeRequestId,
  });
  if ('refusal' in reply) throw reply.refusal;
  const { record, result } = reply;
  if (!('now' in result)) throw new Error('The server answered the move without the state of the conversation');
  if ('ok' in result) await conclude(record, round, { move: 'completed' }, result.now);
  else {
    const { state, replayed: _replayed, now, ...details } = result;
    await goOnFrom(record, round, { move: state, ...details }, now);
  }
  return true;
}

/** The completion was asked for and `stage` is where the move is. */
async function goOnFrom(op: Operation, round: OperationRound, stage: MoveStage, now: ConversationNow): Promise<true> {
  if (stage.move === 'preparing') throw new TryAgain();
  if (stage.move !== 'ready') await conclude(op, round, stage, now);
  else if (stage.packageVersion === op.moveBack!.packageVersion) return complete(op, round);
  else await round.change(op, { event: 'packageChanged' });
  return true;
}

async function finishCompletion(op: Operation, round: OperationRound): Promise<true> {
  const { stage, now } = await readStage(op, round);
  return goOnFrom(op, round, stage === 'unknown' ? { move: 'superseded', endedBy: 'expired' } : stage, now);
}

// ---- The conversation on this computer ----

type Row = LocalInput;
const rowsOf = (op: Operation, id: string): Promise<Row[]> =>
  invokeCloud<Row[]>('inputs.list', { ...originOf(op), localConversationId: id, handoffId: handoffIdOf(op) });
const isOpen = ({ state }: Row): boolean => state === 'queued' || state === 'waiting';

/** Goes on with what the cloud had not finished: the turn it was in, then the queue, then the goal. */
function goOnHere(id: string, requestId: string, { unfinishedTurn, goal }: KeptPackage['package'], rows: readonly Row[]): void {
  const state = goal?.armed ? sanitizeGoalState(goal.state) : undefined;
  const armed = state?.phase === 'active';
  if (armed) armGoal(id, state.id, Date.now());
  const open = rows.filter(isOpen);
  const runs = open.length > 0 && open.every(row => row.state === 'queued');
  if (unfinishedTurn) {
    if (runs) resumeUserInputQueue(id, []);
    const messageId = `handoff-${requestId}-continue`;
    void runAgentLoopDispatched(id, 'The conversation has moved to this computer. Continue from the last completed step.', {
      handoffMessageId: messageId, loopId: messageId, hiddenHandoffMessage: true, initiatedBy: 'user', requireNewRun: true,
      handoffHasMoreInputs: runs,
    });
  } else if (runs) void runQueuedInputs(id, []);
  else if (armed && open.length === 0) kickGoalDriver(id);
}

const installs = new Map<string, Promise<void>>();

/**
 * Writes the conversation that is now this computer's. The record says once it is done, before
 * anything runs, so what the server gave never replaces what happened here since.
 */
function install(op: Operation, now: ConversationNow, read: (op: Operation, id: string) => Promise<Arriving> = arrivingPackage): Promise<void> {
  if (op.installed) return Promise.resolve();
  const existing = installs.get(op.opId);
  if (existing) return existing;
  const id = localIdOf(op);
  const dispatch = beginConversationHandoff(id);
  let start: (() => void) | undefined;
  const work = (async () => {
    // Another window of the same work may have ended since `op` was read.
    const current = await invokeCloud<Operation | null>('operations.get', { opId: op.opId });
    if (!current || current.installed) return;
    start = await writeConversation(current, id, now, await read(current, id));
  })().finally(() => {
    installs.delete(op.opId);
    dispatch.release();
    start?.();
  });
  installs.set(op.opId, work);
  return work;
}

async function writeConversation(op: Operation, id: string, now: ConversationNow, arriving: Arriving): Promise<(() => void) | undefined> {
  const { files, team, inputs } = arriving;
  const requestId = requestIdOf(op);
  const origin = originOf(op);
  const ours = isOurs(now);
  const writes = now.writer === 'caller' && !now.deleted;
  // While the person's delete of the conversation waits, nothing of it starts.
  const goesOn = writes && arriving.goOn !== undefined && !deletedByThisComputer(op.subject);
  if (ours) {
    const meta = zEntry(files['index.json'], op.subject);
    const teamId = team === undefined ? packagedTeamId(files['index.json'], op.subject) : team ? await addServedTeam(team) : undefined;
    await copyRefreshEnded(id);
    await installFiles(id, placeResults(placeImageEdits(files, arriving.pictures), {
      conversationId: op.subject, directory: createConversationPaths(await appDataDir()).resultsDir(id), held: arriving.results,
    }));
    const old = (await loadIndex()).entries[id];
    const messages = await loadMessages(id, { strictRead: true });
    const { shownFrom: _from, savedAs: _saved, localOnly: _local, ...kept } = old ?? {};
    const entry = {
      ...kept, ...meta, id, teamId, readOnly: false, permissionMode: arriving.permissionMode,
      workspacePath: arriving.folder, goal: arriving.goal ? sanitizeGoalState(arriving.goal) : undefined,
      model: meta.model ?? old?.model, messageCount: messages.length,
    };
    await updateIndexEntry(entry);
    await flushIndex();
    await invokeCloud('inputs.receive', arrivalOf(op, id, arriving, goesOn));
    await acknowledgeTaken(id, origin, [...usersIn(files), ...inputs.records.map(({ messageId }) => messageId)], now.seq);
    if (sameCloudOrigin(origin, currentInputOrigin(id))) {
      setWritableOn(id, origin);
      if (writes) allowConversationMirror(op.line.serverId, op.line.deviceId, op.subject);
    } else setWritableOn(id);
    setSent(id);
    // Back on this computer: a cloud task sent from it is a conversation of this computer again.
    useCloudTaskStore.getState().unlink(id);
    useChatStore.setState(s => {
      s.conversationIndex[id] = entry;
      s.conversations[id] = { ...entry, messages, status: 'idle' };
    });
    if (!messages.some(message => message.id === requestId)) {
      useChatStore.getState().addMessage(id, {
        id: requestId, timestamp: Date.now(), role: 'system', content: arriving.notice,
        plannedSteps: arriving.plannedSteps as never,
      });
      await flushWrites();
    }
  } else await invokeCloud('inputs.receive', arrivalOf(op, id, arriving, false));
  const { done } = await invokeCloud<StepResult>('operations.advance', { opId: op.opId, version: op.version, change: { event: 'filesInstalled' } });
  if (!done) throw new Error('The record of the move changed while the conversation was written');
  // The queue shows what the main process has now, in its order.
  await savePausedInputs(id, origin, [], handoffIdOf(op));
  setPhase(id, ours ? 'device' : 'cloud');
  if (!goesOn || !sameCloudOrigin(origin, currentInputOrigin(id))) return undefined;
  const rows = await rowsOf(op, id);
  return () => { if (!deletedByThisComputer(op.subject)) arriving.goOn!(rows); };
}

/** Whether the person deleted the conversation here. One with the server's id may not have had an entry here before it was written. */
const wasDeletedHere = async (op: Operation, id: string): Promise<boolean> =>
  (id !== op.subject || op.installed === true) && await entryHere(id) === undefined;

/** Fetches the files of the messages that came along, then tells the server that they arrived. */
async function confirmInputs(op: Operation, id: string): Promise<void> {
  const origin = originOf(op);
  const target = { ...origin, localConversationId: id };
  const handoffId = handoffIdOf(op);
  let fetched = false;
  for (const { record, files, state } of await rowsOf(op, id)) {
    if (state === 'ended' || record.attachments.every(({ name }) => Object.hasOwn(files, name))) continue;
    await invokeCloud('inputs.keepFiles', { ...target, messageId: record.messageId, files: await keepMessageFiles(op.line, record, id, handoffId) });
    fetched = true;
  }
  const rows = await rowsOf(op, id);
  if (rows.length === 0) return;
  const inQueue = () => getQueuedInputs(id).filter(item => sameCloudOrigin(origin, item.cloudOrigin));
  if (fetched) {
    for (const row of rows.filter(isOpen)) updateQueuedInput(id, queued(row));
    // The message that waited for its files goes on, unless something runs or the person has to decide.
    const first = inQueue()[0];
    if (first && !first.missingFiles && !isUserInputQueuePaused(id) && !deletedByThisComputer(op.subject)
      && useChatStore.getState().conversations[id]?.status !== 'running') {
      void runQueuedInputs(id, []);
    }
  }
  const told = await cloudConnection.on(op.line).call('inputs.received', {
    conversationId: op.subject, handoffId, records: rows.map(({ record }) => record),
    endedIds: rows.filter(({ state }) => state === 'ended').map(({ record }) => record.messageId),
  });
  if (!told.accepted) throw new Error(`The server did not take the receipt of the messages: ${told.reason}`);
  await invokeCloud('inputs.confirm', { ...target, handoffId });
  for (const { unconfirmed, ...item } of inQueue()) if (unconfirmed) updateQueuedInput(id, item);
}

/** The person deleted the conversation here meanwhile: the server is told that its messages have ended. */
async function dropInputs(op: Operation, records: MovedInputs['records']): Promise<void> {
  if (records.length === 0) return;
  await cloudConnection.on(op.line).call('inputs.received', {
    conversationId: op.subject, handoffId: handoffIdOf(op), records, endedIds: records.map(({ messageId }) => messageId),
  });
}

/**
 * Writes the conversation here and has the server know that its messages arrived, unless this
 * computer has left it. `records`: those it handed over.
 */
async function arrive(
  { left }: OperationEnd, op: Operation, id: string, now: ConversationNow, records: () => MovedInputs['records'] | Promise<MovedInputs['records']>,
  read?: (op: Operation, id: string) => Promise<Arriving>,
): Promise<void> {
  if (!await wasDeletedHere(op, id)) {
    await install(op, now, read);
    if (left) return;
    await confirmInputs(op, id);
    if (!await wasDeletedHere({ ...op, installed: true }, id)) return;
  }
  if (!left) await dropInputs(op, await records());
}

/** Why the conversation is still in the cloud, when the person did not take the move back. */
function whyNot({ move, moveCode, endedBy, byDevice }: MoveStage): string {
  const { cloud } = getI18n();
  if (move === 'refused' || move === 'failed') {
    if (moveCode === RpcErrorCode.diskFull) return cloud.moveBackNoSpace;
    return move === 'refused' && moveCode === RpcErrorCode.alreadyHandled ? cloud.moveBackElsewhere : cloud.moveFailed;
  }
  const device = byDevice === undefined ? '' : format(cloud.moveBackByDevice, { deviceName: byDevice });
  switch (endedBy) {
    case 'messageDecided':
    case 'messageWithdrawn': return format(cloud.moveBackMessageDecided, { device });
    case 'stopped': return format(cloud.moveBackStopped, { device });
    case 'continued': return format(cloud.moveBackContinued, { device });
    case 'expired': return cloud.moveBackExpired;
    case 'reclaimed': return format(cloud.moveBackReclaimed, { deviceName: byDevice ?? '' });
    case 'deleted': return cloud.moveBackDeleted;
    case undefined: return cloud.moveFailed;
  }
}

async function settle(end: OperationEnd): Promise<undefined> {
  const op = end.target ?? end.op;
  const id = localIdOf(op);
  const stage = end.outcome && stageOf(end.outcome);
  if (stage?.move !== 'completed') {
    const takenBack = end.target !== undefined && !unwritten.has(op.opId);
    if (end.isNew && !takenBack && !deletedByThisComputer(op.subject)) {
      useToastStore.getState().addToast({
        type: 'info', title: getI18n().cloud.moveToDevice, message: end.target ? getI18n().cloud.moveFailed : whyNot(stage!),
      });
    }
    useCloudTaskStore.getState().setNeedsFolder(id, false);
    forget(id);
    setPhase(id, 'cloud');
    if (!end.left && cloudConnection.getSnapshot().status === 'connected') await readCopyAfterMove(id);
    return undefined;
  }
  const now = end.outcome!.now!;
  await arrive(end, op, id, now, async () => inputsOf(await packageOf(op)).records);
  forget(id);
  if (!end.left && !isOurs(now)) await readCopyAfterMove(id);
  if (end.target === undefined) end.op = (await invokeCloud<Operation | null>('operations.get', { opId: op.opId }))!;
  return undefined;
}

export const toDevice: OperationHandler = {
  async step(op, round) {
    const phase = PHASES[op.state];
    if (phase) setPhase(localIdOf(op), phase);
    switch (op.state) {
      case 'requested': return request(op, round);
      case 'receiving': return receive(op, round);
      case 'received': return writeHere(op, round);
      // Nothing to do until the person chose a folder, or the move ended on the server.
      case 'needsFolder': return concludeWhenOver(op, round);
      case 'completing': return finishCompletion(op, round);
      default: throw new Error(`A move to this computer has no step in ${op.state}`);
    }
  },
  settle,
};

/** The request that takes a move back. */
export const revokeMoveBack: OperationHandler = {
  async step(op, round) {
    const reply = await round.ask(op, 'handoff.toDevice.revoke');
    if ('refusal' in reply) throw reply.refusal;
    const { result } = reply;
    await round.conclude(reply.record, { accepted: true, answer: result, now: result.now });
    return true;
  },
  settle,
  closed({ target }) { if (target) unwritten.delete(target.opId); },
};

// ---- A conversation nobody writes ----

const sameVersion = ({ version }: Pick<ConversationSnapshot, 'version'>, { params }: Operation): boolean => {
  const { seq, contentRevision } = params.version as ConversationSnapshot['version'];
  return version.seq === seq && version.contentRevision === contentRevision;
};

/**
 * Asks for the conversation as the person saw it. A version the server has moved past cannot be
 * taken any more, not even by a request still on its way, so what the server recorded of the
 * request then is the last word.
 */
async function askForConversation(op: Operation, round: OperationRound): Promise<true> {
  const read = await readAnywhere(callsOf(op, round).call, op.subject);
  if (read && read !== 'deleted' && sameVersion(read, op)) {
    const reply = await round.ask(op, 'handoff.reclaim');
    if ('refusal' in reply) await round.conclude(reply.record, { accepted: false, answer: { code: reply.refusal.code } });
    else if (!('place' in reply.result)) throw new Error('The server gave a conversation without saying where it is');
    else await round.conclude(reply.record, { accepted: reply.result.place === 'taken', answer: reply.result, now: reply.result.now });
    return true;
  }
  if (op.askedAt === undefined) {
    if (!await round.host<boolean>('operations.withdraw', { opId: op.opId })) throw new TryAgain();
    operationsChanged();
    // The record is gone; the next connection reads the place and the copy again.
    await staysThere(op, undefined, true).catch((error: unknown) => { if (!isConnectionLoss(error)) throw error; });
    return true;
  }
  const found = await round.resultOf(op);
  const answer = !found.known ? {} : found.outcome === 'refused' ? { code: found.refusalCode } : found.result;
  await round.conclude(op, { accepted: (answer as Partial<Taken>).place === 'taken', answer, now: found.now });
  return true;
}

/** The conversation did not come here: this computer shows where it is now. */
async function staysThere(op: Operation, now: ConversationNow | undefined, isNew: boolean): Promise<void> {
  const id = localIdOf(op);
  if (isNew && !deletedByThisComputer(op.subject)) {
    const { cloud } = getI18n();
    const elsewhere = now?.writer === 'other' && now.deviceName !== undefined;
    useToastStore.getState().addToast({
      type: 'info', title: cloud.takeBackToDevice,
      message: now?.deleted ? cloud.takeBackDeleted
        : elsewhere ? format(cloud.taskContinuedElsewhere, { deviceName: now.deviceName! }) : cloud.takeBackChanged,
    });
  }
  forget(id);
  if (cloudConnection.getSnapshot().status !== 'connected') return;
  await goByServerList(id);
  await refreshCloudCopy(id);
}

type Taken = Extract<z.output<(typeof methods)['handoff.reclaim']['result']>, { place: 'taken' }>;

/** The messages that come along all wait for the person. */
const inputsTaken = ({ records, positions }: Taken): MovedInputs => ({
  hold: 'user', records,
  positions: positions.map(({ messageId, position, seenFact }) => ({ messageId, state: 'waiting', position, ...(seenFact && { seenFact }) })),
});

/**
 * What the server has of the conversation this computer has just taken; only this computer changes
 * it now. Once this computer has left the server, the copy here is what there is of it.
 */
const arrivingTaken = (taken: Taken, left?: true) => async (op: Operation, id: string): Promise<Arriving> => {
  const server = left ? undefined : cloudConnection.on(op.line);
  const read = server ? await readAnywhere(server.call, op.subject) : 'deleted';
  const old = (await loadIndex()).entries[id];
  // Deleted on another device meanwhile: the copy here is what is left of it.
  if (read === 'deleted' && !old) throw new TryAgain();
  // A snapshot that kept expiring is read again; only a deleted conversation is taken from its copy here.
  if (!read) throw new TryAgain();
  const files = read === 'deleted' ? conversationSnapshot.shape.files.parse(await readConversationFiles(old, op.subject)) : read.files;
  const entry = (files['index.json'] as { entries: Record<string, { goal?: unknown; permissionMode?: Arriving['permissionMode'] }> }).entries[op.subject];
  const directory = createConversationPaths(await appDataDir()).resultsDir(id);
  const names = savedResultNames(files, op.subject);
  const held = await Promise.all(names.map(async name => rendererConversationFs.exists(await join(directory, name))));
  return {
    files, goal: entry.goal, plannedSteps: [], permissionMode: entry.permissionMode ?? old?.permissionMode ?? 'standard',
    inputs: inputsTaken(taken),
    team: await arrivingTeam(server, packagedTeamId(files['index.json'], op.subject)),
    results: new Set(names.filter((_name, index) => held[index])), pictures: new Map(), folder: old?.workspacePath, notice: getI18n().cloudRun.takenToDevice,
  };
};

/** 「取回到这台电脑」. Nothing goes on by itself: every message waits for the person. */
export const reclaim: OperationHandler = {
  step: askForConversation,
  async settle(end) {
    const { op, outcome, isNew } = end;
    const answer = outcome!.answer as Partial<Taken>;
    if (answer.place !== 'taken') {
      await staysThere(op, outcome!.now, isNew);
      return undefined;
    }
    const now = outcome!.now!;
    const id = localIdOf(op);
    const taken = answer as Taken;
    const hereNow = await entryHere(id) !== undefined;
    if (!hereNow && end.left) {
      // Nothing but its messages can still be kept.
      if (!now.deleted) {
        await invokeCloud('inputs.receive', { ...originOf(op), localConversationId: id, handoffId: handoffIdOf(op), inputs: inputsTaken(taken), saved: [] });
      }
    } else if (now.deleted && !hereNow) await dropInputs(op, taken.records);
    else await arrive(end, op, id, now, () => taken.records, arrivingTaken(taken, end.left));
    forget(id);
    if (!end.left && !isOurs(now)) await readCopyAfterMove(id);
    end.op = (await invokeCloud<Operation | null>('operations.get', { opId: op.opId }))!;
    return undefined;
  },
};

// ---- What the person sees and does ----

export function isShownOn(line: DataLine): boolean {
  const { server, dataEpoch } = cloudConnection.getSnapshot();
  const epoch = cloudConnection.connectionClock()?.hello.dataEpoch ?? dataEpoch;
  return server?.serverId === line.serverId && server.deviceId === line.deviceId && (epoch === undefined || epoch === line.dataEpoch);
}

/** Shows the moves the records tell of, and writes a conversation whose move the server has completed. */
export function showMovesBack(all: readonly Operation[]): void {
  const moveBacks: Record<string, MoveBack> = {};
  const phases: Record<string, HandoffState> = {};
  const completed: { op: Operation; now: ConversationNow }[] = [];
  for (const op of all) {
    const id = localIdOf(op);
    if (op.kind === 'reclaim') moveBacks[id] = { opId: op.opId, ...(op.outcome?.accepted && { completed: true }) };
    if (op.kind !== 'toDevice') continue;
    const revoke = revokeOf(all, op);
    const outcome = revoke?.outcome ?? op.outcome;
    if (outcome && stageOf(outcome).move !== 'completed') continue;
    if (!outcome && !isShownOn(op.line)) continue;
    moveBacks[id] = { opId: op.opId, ...(outcome ? { completed: true } : revoke && { cancelling: true }) };
    const phase = PHASES[op.state];
    if (!outcome && phase) phases[id] = phase;
    if (!outcome && op.state === 'needsFolder') useCloudTaskStore.getState().setNeedsFolder(id, true);
    if (outcome && !op.installed) completed.push({ op, now: outcome.now! });
  }
  useHandoffStore.setState(({ conversations, moveBacks: before }) => {
    // A record that has gone since took its phase along.
    for (const id of Object.keys(before)) {
      if (!moveBacks[id] && Object.values(PHASES).includes(conversations[id])) phases[id] = 'cloud';
    }
    return { moveBacks, conversations: { ...conversations, ...phases } };
  });
  for (const { op, now } of completed) {
    const id = localIdOf(op);
    if (id === op.subject || useChatStore.getState().conversationIndex[id]) void install(op, now);
  }
}

export async function moveBackToThisComputer(id: string): Promise<void> {
  const host = deps();
  if (useCloudTaskStore.getState().messages[id]?.some(({ state }) => state === 'sending' || state === 'returning')) {
    throw new MoveRefusedError('unsentMessages', 'A message of the conversation is still being sent');
  }
  const token = claim(id);
  const cloudId = serverConversationId(id, host.serverId);
  setPhase(id, 'waitingForDeviceBoundary');
  let opened = false;
  try {
    const { revision } = cloudConnection.getSnapshot();
    const item = (await listConversations(host)).items.find(({ id: listed }) => listed === cloudId);
    const team = item?.location === 'cloud' ? await arrivingTeam(host, item.team?.id) : undefined;
    if (!holdsClaim(id, token)) return;
    if (team && !agentRegistry.getAgent(team.leader)) throw new MoveRefusedError('teamLeaderNotHere', 'The leader of the team is not on this computer');
    if (item?.location !== 'cloud') throw new MoveRefusedError('gone', 'The conversation is no longer on the server');
    const { serverId, deviceId, dataEpoch } = host;
    if (dataEpoch === undefined || cloudConnection.getSnapshot().revision !== revision
      || !sameCloudOrigin({ serverId, deviceId, dataEpoch, conversationId: item.id }, currentInputOrigin(id))) throw new PairChangedError();
    const operation: NewOperation = {
      opId: crypto.randomUUID(), kind: 'toDevice', line: { serverId, deviceId, dataEpoch }, method: 'handoff.toDevice.request',
      params: { conversationId: item.id, deviceId, locationRevision: item.locationRevision ?? 0, clientRequestId: crypto.randomUUID() },
    };
    await invokeCloud('operations.open', { operations: [operation] });
    opened = true;
    useHandoffStore.setState(({ moveBacks }) => ({ moveBacks: { ...moveBacks, [id]: { opId: operation.opId } } }));
  } finally {
    if (!opened && holdsClaim(id, token)) setPhase(id, 'cloud');
    releaseClaim(id, token);
  }
  await refreshOperations();
}

/** 「取回到这台电脑」: takes the conversation as its copy here shows it. */
export async function takeBackToThisComputer(id: string): Promise<void> {
  const { serverId, deviceId, dataEpoch } = deps();
  const subject = serverConversationId(id, serverId);
  const copy = useCloudTaskStore.getState().copies[subject];
  if (dataEpoch === undefined || !copy || !sameLine(copy.line, { serverId, deviceId, dataEpoch })) throw new PairChangedError();
  if (useCloudTaskStore.getState().messages[id]?.some(({ state }) => state === 'sending' || state === 'returning')) {
    throw new MoveRefusedError('unsentMessages', 'A message of the conversation is still being sent');
  }
  if (!nobodyWrites(copy.now)) throw new MoveRefusedError('gone', 'The conversation has a place on the server');
  const token = claim(id);
  try {
    const operation: NewOperation = {
      opId: crypto.randomUUID(), kind: 'reclaim', line: { serverId, deviceId, dataEpoch }, method: 'handoff.reclaim',
      params: { conversationId: subject, version: copy.version, clientRequestId: crypto.randomUUID() },
    };
    await invokeCloud('operations.open', { operations: [operation] });
    useHandoffStore.setState(({ moveBacks }) => ({ moveBacks: { ...moveBacks, [id]: { opId: operation.opId } } }));
  } finally {
    releaseClaim(id, token);
  }
  await refreshOperations();
}

/** Takes back a move that waits for the step in progress. */
export async function cancelMoveBack(id: string): Promise<void> {
  const move = useHandoffStore.getState().moveBacks[id];
  if (!move) {
    // Nothing has been asked of the server yet.
    releaseClaim(id);
    setPhase(id, 'cloud');
    return;
  }
  const all = await invokeCloud<Operation[]>('operations.list');
  const op = all.find(({ opId }) => opId === move.opId);
  if (!op || revokeOf(all, op) || (op.state !== 'requested' && op.state !== 'receiving')) return;
  const revoke = revokeOfMove(op);
  await invokeCloud('operations.open', { operations: [revoke] });
  useHandoffStore.setState(({ moveBacks }) => ({ moveBacks: { ...moveBacks, [id]: { ...move, cancelling: true } } }));
  const { status } = cloudConnection.getSnapshot();
  const reached = status === 'connected' && sameLine(cloudConnection.currentLine(), op.line);
  if (!reached) await closeUnsent(revoke.opId, { revoke: revokeMoveBack });
  await refreshOperations();
}

/** Goes on with a move whose changed files had no folder to go to. */
export async function finishMoveBack(id: string, folder: string): Promise<void> {
  const move = useHandoffStore.getState().moveBacks[id];
  const op = move && await invokeCloud<Operation | null>('operations.get', { opId: move.opId });
  if (op?.state !== 'needsFolder') throw new Error('This move is no longer waiting for a folder');
  await invokeCloud<StepResult>('operations.advance', { opId: op.opId, version: op.version, change: { event: 'folderChosen', folder } });
  await refreshOperations();
}
