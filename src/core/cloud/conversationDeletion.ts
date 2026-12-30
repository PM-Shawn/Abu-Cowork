import { invoke } from '@tauri-apps/api/core';
import { redactFailureText } from '@/core/diagnostic/scrub';
import {
  deleteConversationFiles, flushIndex, indexUnreadable, loadIndex, removeIndexEntry, type ConversationMeta,
} from '@/core/session/conversationStorage';
import { format, getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { localIdForCloud, useCloudTaskStore, type CloudDeletionRecord } from '@/stores/cloudTaskStore';
import { clearConversationComposerDraft, getComposerDraftScopeForEnterpriseMode } from '@/stores/composerDraftStore';
import { useEnterpriseStore } from '@/stores/enterpriseStore';
import { useToastStore } from '@/stores/toastStore';
import { invokeCloud } from './bridge';
import { cloudConnection, type CloudConnection } from './connection';
import { lineOf, sameLine, type DataLine } from './dataLine';
import { cloudConversationOf, conversationPlace, type ConversationPlaceInput } from './conversationPlace';
import { localConversationId, useHandoffStore } from './handoffStore';
import { holdsOwnContent, keepHere } from './keptConversation';
import { composerIsEmpty } from './messageEdits';
import { refreshOperations, watchOperations, type OperationEnd, type OperationHandler } from './operationRounds';
import { deletionOf, messageOf, revokeFor, revokeOf, revokeOfMove, type LocalOffer, type NewOperation, type Operation } from './operations';
import { isLeftBehind, saveCopy } from './savedCopy';
import { leaveCloud } from './serverStartedRecord';

/**
 * What became of the request to delete a conversation on the server. `deleted`: the server holds
 * it no longer. `unreachable`: this computer is not connected to the server data the conversation
 * was shown from. `refused`: the server does not delete it. `kept`: the person cancelled it.
 */
export type CloudDeletion = 'deleted' | 'unreachable' | 'refused' | 'kept';

type Connection = Pick<CloudConnection, 'getSnapshot'>;

/** The connection's state and the records of this computer that tell where a conversation is. */
export interface PlaceRecords {
  snapshot: ConversationPlaceInput['snapshot'];
  /** The conversations this computer lists. */
  index: Record<string, Pick<ConversationMeta, 'readOnly' | 'importedFrom'>>;
  handoff: ConversationPlaceInput['handoff'];
  cloudTasks: ConversationPlaceInput['cloudTasks'];
}

/** Those records as they are now. */
export function placeRecords(connection: Connection = cloudConnection): PlaceRecords {
  return {
    snapshot: connection.getSnapshot(),
    index: useChatStore.getState().conversationIndex,
    handoff: useHandoffStore.getState(),
    cloudTasks: useCloudTaskStore.getState(),
  };
}

/**
 * The server's id of the conversation `localId` of this computer while the paired server holds it,
 * or may hold it: a conversation in the cloud there, and one whose move to the cloud this computer
 * has sent and not heard back about. Undefined for a conversation that is here, on another
 * computer, on a server this computer is no longer paired with, or on no server.
 */
export function cloudConversationShownBy(localId: string, connection: Connection = cloudConnection): string | undefined {
  const { snapshot, index, handoff, cloudTasks } = placeRecords(connection);
  const server = snapshot.server;
  if (!server) return undefined;
  const entry = index[localId];
  // The move was sent and its answer has not come: the server may hold the conversation already.
  const move = handoff.handOvers[localId];
  if (move?.asked && move.serverId === server.serverId && move.deviceId === server.deviceId) return move.conversationId;
  if (conversationPlace(localId, { snapshot, entry, handoff, cloudTasks }).location !== 'cloud') return undefined;
  const known = cloudConversationOf(localId, { snapshot, handoff, cloudTasks });
  if (known !== undefined) return known;
  // A conversation created elsewhere has no local link and uses the server's id directly.
  const listed = cloudTasks.conversations[localId];
  const writable = entry !== undefined && !entry.readOnly;
  return !writable && listed?.location === 'cloud' && (!listed.serverId || listed.serverId === server.serverId) ? localId : undefined;
}

/** The conversation of this computer that the paired server knows as `cloudId`, listed here or not. */
function localIdOf(cloudId: string, serverId: string, cloudTasks: PlaceRecords['cloudTasks']): string {
  return localIdForCloud(cloudTasks.links, cloudId, serverId) ?? localConversationId(cloudId, serverId);
}

/** The conversation of this computer that shows the server's conversation `cloudId`, if it has one. */
export function localConversationShowing(cloudId: string, connection: Connection = cloudConnection): string | undefined {
  const server = connection.getSnapshot().server;
  if (!server) return undefined;
  const localId = localIdOf(cloudId, server.serverId, useCloudTaskStore.getState());
  return useChatStore.getState().conversationIndex[localId] !== undefined && cloudConversationShownBy(localId, connection) === cloudId
    ? localId : undefined;
}

/**
 * Whether the paired server's conversation `cloudId` is in the cloud now, which is when 占用空间
 * offers its delete: the server lists it there, and this computer has not moved it back since
 * that list was read. A view passes the records it reads, so that it follows their changes.
 */
export function serverConversationInCloud(cloudId: string, records: PlaceRecords = placeRecords()): boolean {
  const { snapshot, index, handoff, cloudTasks } = records;
  const server = snapshot.server;
  if (!server) return false;
  const listed = cloudTasks.conversations[cloudId];
  if (listed?.location !== 'cloud' || (listed.serverId !== undefined && listed.serverId !== server.serverId)) return false;
  const localId = localIdOf(cloudId, server.serverId, cloudTasks);
  const entry = index[localId];
  if (!entry) return true;
  // The server has confirmed the move back, and this computer is still installing the conversation.
  if (handoff.moveBacks[localId]?.completed) return false;
  return conversationPlace(localId, { snapshot, entry, handoff, cloudTasks }).location === 'cloud';
}

/** The server data the conversations in view come from: the line a delete asked for now belongs to. */
export function shownLine(connection: Connection = cloudConnection): DataLine | null {
  return lineOf(connection.getSnapshot());
}

/** A conversation this computer writes: one it took back, or one it imported. */
function writtenHere(entry: Pick<ConversationMeta, 'readOnly' | 'importedFrom'> | null | undefined): boolean {
  return entry !== null && entry !== undefined && (!entry.readOnly || Boolean(entry.importedFrom));
}

/**
 * The entry of the conversation `id` here: the sidebar's, else the one in the index on disk.
 * Undefined when it is in neither; null when the sidebar lists none and the index on disk cannot
 * be read, so the conversation may be on disk.
 */
export async function entryHere(id: string): Promise<ConversationMeta | null | undefined> {
  const shown = useChatStore.getState().conversationIndex[id];
  if (shown !== undefined) return shown;
  const { entries } = await loadIndex();
  const entry = useChatStore.getState().conversationIndex[id] ?? entries[id];
  if (entry !== undefined) return entry;
  return indexUnreadable() ? null : undefined;
}

function logFailure(what: string, cause: unknown): void {
  const text = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
  console.warn(`[cloud] ${what}`, redactFailureText(text));
}

/** Local conversation id → the pairing under which the notice that its delete failed was shown. */
const failureShown = new Map<string, string>();

/** Stops the background commands of the conversation. False, with a notice, when they cannot be stopped. */
async function stopCommands(localId: string, pairing: string): Promise<boolean> {
  return invoke('background_command_stop_conversation', { conversationId: localId }).then(() => true, (error: unknown) =>
    failed(localId, pairing, 'The background commands of a conversation deleted in the cloud could not be stopped:', error));
}

/** The notice asks to try again once per conversation, until it is deleted or this computer is paired anew. */
function failed(localId: string, pairing: string, message: string, error: unknown): false {
  logFailure(message, error);
  if (failureShown.get(localId) === pairing) return false;
  failureShown.set(localId, pairing);
  useToastStore.getState().addToast({ type: 'error', title: getI18n().sidebar.deleteConversationFailed });
  return false;
}

/** Deletes the files and the entry of the conversation, whose commands have stopped. */
async function deleteFiles(localId: string, serverId: string, pairing: string): Promise<boolean> {
  try {
    await deleteConversationFiles(localId, { strict: true });
  } catch (error) {
    return failed(localId, pairing, 'The files of a conversation deleted in the cloud could not be deleted:', error);
  }
  useChatStore.getState().deleteConversation(localId);
  // It leaves the cloud once the index on disk no longer lists it: a copy whose files are gone and
  // whose entry is still on disk would show again after a restart, with nothing to retry.
  await removeIndexEntry(localId);
  await flushIndex();
  leaveCloud(localId, serverId);
  failureShown.delete(localId);
  return true;
}

// ---- A conversation that is gone from the server ----

/**
 * A copy here of the conversation `cloudId` of the server `serverId`, as this computer
 * (`deviceId`) learnt it is gone: from a list read, or a read of the copy, under the server's
 * `dataEpoch` (undefined when no connection gave one).
 */
export interface CopyOfServerConversation {
  localId: string;
  cloudId: string;
  serverId: string;
  deviceId: string;
  dataEpoch: string | undefined;
}

type CopyConnection = Pick<CloudConnection, 'getSnapshot' | 'connectionClock'>;

/** Copy id → its delete under way. One delete per copy at a time. */
const copiesUnderWay = new Map<string, Promise<boolean>>();
/** The copies whose conversation something was still being asked about, by local id. */
const leftToRecords = new Map<string, { copy: CopyOfServerConversation; connection: CopyConnection }>();
let stopWatching: (() => void) | undefined;

/** Looks again at the copies whose conversation nothing is asked about any more. */
async function lookAgain(): Promise<void> {
  const all = await invokeCloud<Operation[]>('operations.list');
  for (const [localId, { copy, connection }] of leftToRecords) {
    if (all.some(({ subject }) => subject === copy.cloudId)) continue;
    leftToRecords.delete(localId);
    void deleteCopyOfDeleted(copy, connection);
  }
  if (leftToRecords.size > 0) return;
  stopWatching?.();
  stopWatching = undefined;
}

/**
 * What becomes of the copy here of a conversation the server deleted or no longer gives, whichever
 * place learnt of it (a list that names it deleted, a copy the server no longer gives).
 *
 * - While a record of the conversation is open the copy is left to it, and looked at again after.
 * - A conversation this computer writes (`readOnly` false, or `importedFrom`) stays as it is, with
 *   its commands running.
 * - A copy shown from other server data is saved as a conversation of its own first (`savedCopy.ts`).
 * - A copy with something of the person that the server never showed stays, and goes on here by
 *   itself (`keepHere`).
 * - Any other is deleted by the rule of every delete here: its background commands are stopped
 *   first, and the stop awaited. When they cannot be stopped, or its files cannot be deleted, it
 *   stays with a notice.
 * - A copy learnt of under another pairing (server, device) or another `dataEpoch` than the
 *   current ones stays: checked before the stop and again after it.
 *
 * A second call for the same copy while one is under way gets the outcome of the first. Resolves
 * whether nothing of the copy is left to do; on false the caller keeps what makes the next list
 * try again.
 */
export function deleteCopyOfDeleted(copy: CopyOfServerConversation, connection: CopyConnection = cloudConnection): Promise<boolean> {
  const first = copiesUnderWay.get(copy.localId);
  if (first) return first;
  const deletion = deleteCopy(copy, connection).finally(() => copiesUnderWay.delete(copy.localId));
  copiesUnderWay.set(copy.localId, deletion);
  return deletion;
}

async function deleteCopy(copy: CopyOfServerConversation, connection: CopyConnection): Promise<boolean> {
  const { localId, cloudId, serverId, deviceId, dataEpoch } = copy;
  const pairing = JSON.stringify([serverId, deviceId]);
  const staysHere = () => {
    const { server } = connection.getSnapshot();
    return server?.serverId !== serverId || server.deviceId !== deviceId || dataEpoch === undefined
      || connection.connectionClock()?.hello.dataEpoch !== dataEpoch;
  };
  if (staysHere()) return false;
  if ((await invokeCloud<Operation[]>('operations.list')).some(({ subject }) => subject === cloudId)) {
    leftToRecords.set(localId, { copy, connection });
    stopWatching ??= watchOperations(() => { void lookAgain(); });
    return false;
  }
  /** What is settled without a delete; undefined for a copy that goes. */
  const settled = async (): Promise<boolean | undefined> => {
    const entry = await entryHere(localId);
    if (staysHere()) return false;
    if (writtenHere(entry)) {
      useCloudTaskStore.getState().unlink(localId);
      return true;
    }
    const present = { serverId, deviceId, dataEpoch };
    // Shown from other server data: the server may have it no longer without anyone having deleted it.
    if (entry !== null && isLeftBehind(localId, entry, present)) await saveCopy(localId, { present, all: true });
    if (await holdsOwnContent(localId)) {
      // It is written here once its record can be read.
      if (entry === null) return false;
      await keepHere(localId, cloudId, serverId, entry);
      return true;
    }
    if (entry !== undefined) return undefined;
    // Every delete here stops the background commands before the index entry goes, so a copy with
    // no entry has none left to stop.
    leaveCloud(localId, serverId);
    useCloudTaskStore.getState().forgetLocal(localId);
    failureShown.delete(localId);
    return true;
  };
  const before = await settled();
  if (before !== undefined) return before;
  if (!await stopCommands(localId, pairing)) return false;
  // The pairing and the conversation may have changed while the commands were stopped.
  if (staysHere()) return false;
  return await settled() ?? deleteFiles(localId, serverId, pairing);
}

/**
 * The conversation `cloudId` went from the cloud to another computer: its copy here gives way to
 * what that computer syncs, which the sidebar lists with the computer's name and where the person
 * goes on with it from here. A conversation in view stays in view. A copy with something of the
 * person that the server never showed, or shown from other server data, stays read-only, no longer
 * a cloud task. Resolves to false while a request about the conversation is open: the next list
 * tries again.
 */
export async function giveWayToComputer({ localId, cloudId, serverId, deviceId, dataEpoch }: CopyOfServerConversation): Promise<boolean> {
  if ((await invokeCloud<Operation[]>('operations.list')).some(({ subject }) => subject === cloudId)) return false;
  const entry = await entryHere(localId);
  const goes = entry && !writtenHere(entry) && dataEpoch !== undefined && !isLeftBehind(localId, entry, { serverId, deviceId, dataEpoch })
    && !await holdsOwnContent(localId);
  if (goes) {
    await deleteConversationFiles(localId, { strict: true });
    useChatStore.setState((state) => {
      delete state.conversationIndex[localId];
      if (state.activeConversationId !== localId) delete state.conversations[localId];
    });
    await removeIndexEntry(localId);
    await flushIndex();
  }
  leaveCloud(localId, serverId);
  return true;
}

/**
 * The conversations only the server had, and has no longer by its list `items` and `deletedIds`:
 * one that holds something of the person begins to stay here, before the list takes it away.
 */
export async function keepServerConversations(
  { serverId, deviceId, dataEpoch }: Omit<CopyOfServerConversation, 'localId' | 'cloudId'>,
  { items, deletedIds }: { items: readonly { id: string }[]; deletedIds: readonly string[] },
  connection: CopyConnection = cloudConnection,
): Promise<void> {
  const listed = new Set(items.map(({ id }) => id));
  const offers = await invokeCloud<LocalOffer[]>('operations.offers');
  const waiting = offers.filter(({ origin, task }) => origin?.conversationId === task.conversationId
    && origin.line.serverId === serverId && origin.line.deviceId === deviceId && !listed.has(task.conversationId));
  const gone = new Set([...waiting.map(({ task }) => task.conversationId), ...deletedIds.filter(id => !composerIsEmpty(id))]);
  for (const id of gone) {
    if (await entryHere(id) === undefined) await deleteCopyOfDeleted({ localId: id, cloudId: id, serverId, deviceId, dataEpoch }, connection);
  }
}

// ---- The delete the person asks for ----

/** Whoever waits for the end of a delete, by its record. */
const waiting = new Map<string, ((deletion: CloudDeletion) => void)[]>();

function ended(opId: string, deletion: CloudDeletion): void {
  for (const resolve of waiting.get(opId) ?? []) resolve(deletion);
  waiting.delete(opId);
}

/**
 * Whether the server's conversation `cloudId` is deleted, or being deleted, by this computer: its
 * delete is on record, or it ended as deleted and no list has been read since. The page of such a
 * conversation leaves it without saying another device deleted it.
 */
export function deletedByThisComputer(cloudId: string): boolean {
  const { deletions, deletedHere } = useCloudTaskStore.getState();
  return deletions[cloudId] !== undefined || deletedHere[cloudId] === true;
}

/** Shows the deletes the records tell of. */
export function showDeletions(all: readonly Operation[]): void {
  const deletions: Record<string, CloudDeletionRecord> = {};
  for (const { kind, subject, opId, askedAt } of all) {
    if (kind === 'deleteConversation') deletions[subject] = { opId, asked: askedAt !== undefined };
  }
  useCloudTaskStore.setState({ deletions });
}

/** Takes back what is still on its way for the conversation, so that nothing of it arrives after the delete. */
function takingBack(all: readonly Operation[], cloudId: string, line: DataLine): NewOperation[] {
  return all.filter(op => op.subject === cloudId && sameLine(op.line, line) && op.state !== 'concluded' && !revokeOf(all, op)).flatMap(op => {
    if (op.kind === 'toCloud' || op.kind === 'toDevice') return [revokeOfMove(op)];
    return op.kind !== 'createTask' && messageOf(op) !== undefined && op.local ? [revokeFor(op, 'ifNotCommitted', 'return')] : [];
  });
}

/**
 * Has the server delete its conversation `cloudId` (`conversations.delete`): it stops the run and
 * removes the results and the folder copy. The delete is a record (`deleteConversation`), so it
 * goes on after a lost answer or a restart, and what this computer has of the conversation goes
 * once the server has confirmed it. `line` is the server data the conversation was shown from when
 * the person chose the delete (`shownLine`); connected to no server, or to other data, nothing is
 * recorded. Resolves with the end of the delete, which has been told to the person.
 */
export async function deleteCloudConversation(cloudId: string, line: DataLine | null): Promise<CloudDeletion> {
  const snapshot = cloudConnection.getSnapshot();
  const current = lineOf(snapshot);
  if (snapshot.status !== 'connected' || !line || !current || !sameLine(line, current)) {
    useToastStore.getState().addToast({ type: 'error', title: getI18n().cloud.deleteConversationUnreachable });
    return 'unreachable';
  }
  const all = await invokeCloud<Operation[]>('operations.list');
  let opId = all.find(({ kind, subject }) => kind === 'deleteConversation' && subject === cloudId)?.opId;
  if (opId === undefined) {
    const deletion = deletionOf(cloudId, line);
    await invokeCloud('operations.open', { operations: [...takingBack(all, cloudId, line), deletion] });
    opId = deletion.opId;
    useCloudTaskStore.setState(({ deletions }) => ({ deletions: { ...deletions, [cloudId]: { opId: deletion.opId, asked: false } } }));
  }
  const id = opId;
  const end = new Promise<CloudDeletion>(resolve => { waiting.set(id, [...waiting.get(id) ?? [], resolve]); });
  await refreshOperations();
  return end;
}

/** 「取消删除」: possible until the request goes out. */
export async function cancelDeletion(cloudId: string): Promise<void> {
  const deletion = useCloudTaskStore.getState().deletions[cloudId];
  if (deletion && await invokeCloud<boolean>('operations.withdraw', { opId: deletion.opId })) ended(deletion.opId, 'kept');
  await refreshOperations();
}

/** Deletes what this computer has of the conversation: first what a later list would keep it for. */
async function deleteHere({ subject, line: { serverId, deviceId } }: Operation): Promise<void> {
  const store = useCloudTaskStore.getState();
  const localId = localIdOf(subject, serverId, store);
  await invokeCloud('operations.forget', { localConversationId: localId });
  clearConversationComposerDraft(localId, getComposerDraftScopeForEnterpriseMode(useEnterpriseStore.getState().mode));
  store.forgetConversation(subject, { deletedHere: true });
  if (await entryHere(localId) === undefined) {
    leaveCloud(localId, serverId);
    return;
  }
  const pairing = JSON.stringify([serverId, deviceId]);
  if (await stopCommands(localId, pairing)) await deleteFiles(localId, serverId, pairing);
}

/** Without an answer of the server this computer is connected to other server data by now. */
function deletionEnd({ outcome }: OperationEnd): CloudDeletion {
  if (outcome?.accepted) return 'deleted';
  const { code } = (outcome?.answer ?? {}) as { code?: number };
  return code !== undefined || outcome?.now ? 'refused' : 'unreachable';
}

export const deleteConversation: OperationHandler = {
  async step(op, round) {
    const reply = await round.ask(op, 'conversations.delete');
    if ('refusal' in reply) logFailure('The server did not delete a conversation:', reply.refusal);
    await round.conclude(reply.record);
    return true;
  },
  async settle(end) {
    const { op, outcome, isNew } = end;
    const became = deletionEnd(end);
    if (became === 'deleted') {
      await deleteHere(op);
      return undefined;
    }
    const { cloud, sidebar } = getI18n();
    const notice = (title: string) => { useToastStore.getState().addToast({ type: 'error', title }); };
    if (became === 'unreachable') notice(cloud.deleteConversationUnreachable);
    else if (isNew) {
      const deviceName = outcome?.now?.deviceName;
      notice(deviceName === undefined ? sidebar.deleteConversationFailed : format(cloud.deleteConversationElsewhere, { deviceName }));
    }
    return undefined;
  },
  closed(end) { ended(end.op.opId, deletionEnd(end)); },
};
