import { RpcErrorCode } from '@abu/protocol';
import { invoke } from '@tauri-apps/api/core';
import { redactFailureText } from '@/core/diagnostic/scrub';
import {
  deleteConversationFiles, flushIndex, indexUnreadable, loadIndex, removeIndexEntry, type ConversationMeta,
} from '@/core/session/conversationStorage';
import { getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { localIdForCloud, useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { isConnectionLoss } from './bridge';
import { CloudRequestWithdrawnError, CloudRpcError } from './client';
import { cloudConnection, type CloudConnection } from './connection';
import { lineOf, type DataLine } from './dataLine';
import { cloudConversationOf, conversationPlace, type ConversationPlaceInput } from './conversationPlace';
import { localConversationId, serverConversationId, useHandoffStore } from './handoffStore';
import { leaveCloud } from './serverStartedRecord';

/**
 * What became of the request to delete a conversation on the server. `deleted`: the server holds
 * it no longer. `unreachable`: the server could not be asked, or its answer and the list read
 * after it never arrived, or that list still shows the conversation. `refused`: the server
 * answered that it does not delete it.
 */
export type CloudDeletion = 'deleted' | 'unreachable' | 'refused';

/** How long a delete waits for the server's answer before it reads the list instead. */
export const DELETE_ANSWER_WAIT_MS = 30_000;
/**
 * How long a delete may take in all, from the request: the answer, then, without one, the
 * connection coming back and the list being read.
 */
export const DELETE_SETTLE_MS = 45_000;

type Connection = Pick<CloudConnection, 'on' | 'getSnapshot' | 'subscribe'>;

/** The connection's state and the records of this computer that tell where a conversation is. */
export interface PlaceRecords {
  snapshot: ConversationPlaceInput['snapshot'];
  /** The conversations this computer lists. */
  index: Record<string, Pick<ConversationMeta, 'readOnly' | 'importedFrom'>>;
  handoff: ConversationPlaceInput['handoff'];
  cloudTasks: ConversationPlaceInput['cloudTasks'];
}

/** Those records as they are now. */
export function placeRecords(connection: Pick<Connection, 'getSnapshot'> = cloudConnection): PlaceRecords {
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
export function cloudConversationShownBy(localId: string, connection: Pick<Connection, 'getSnapshot'> = cloudConnection): string | undefined {
  const { snapshot, index, handoff, cloudTasks } = placeRecords(connection);
  const server = snapshot.server;
  if (!server) return undefined;
  const entry = index[localId];
  // The move was sent and its answer has not come: the server may hold the conversation already.
  const outgoing = handoff.outgoing[localId];
  if (outgoing?.serverId === server.serverId && outgoing.deviceId === server.deviceId) return serverConversationId(localId, server.serverId);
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
export function localConversationShowing(cloudId: string, connection: Pick<Connection, 'getSnapshot'> = cloudConnection): string | undefined {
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

/**
 * A delete this computer asked the server for, from the request until what this computer does
 * after it has ended.
 */
interface DeleteUnderWay {
  serverId: string;
  /** Resolves when a list of the server names the conversation deleted (`confirmByList`). */
  listedDeleted: Promise<void>;
  confirmByList: () => void;
  /** A list of the server named the conversation deleted. */
  confirmedByList: boolean;
  outcome: Promise<CloudDeletion>;
}

/** Server conversation id → its delete under way. One delete per conversation at a time. */
const underWay = new Map<string, DeleteUnderWay>();

/** Whether a delete of the server's conversation `cloudId` that this computer asked for is under way. */
export function deletionUnderWay(cloudId: string): boolean {
  return underWay.has(cloudId);
}

/**
 * Whether the server's conversation `cloudId` is deleted, or being deleted, by this computer: its
 * delete is under way, or it ended as deleted and no list has been read since. The page of such a
 * conversation leaves it without saying another device deleted it.
 */
export function deletedByThisComputer(cloudId: string): boolean {
  return underWay.has(cloudId) || useCloudTaskStore.getState().deletedHere[cloudId] === true;
}

/**
 * For whoever reads a list of the server `serverId` that names `cloudId` deleted. True when a
 * delete of this computer is under way for it: that delete goes on as confirmed and does what is
 * left to do here (it stops the background commands, then deletes the conversation), so the
 * caller deletes nothing itself.
 */
export function confirmDeletionUnderWay(cloudId: string, serverId: string): boolean {
  const deletion = underWay.get(cloudId);
  if (!deletion || deletion.serverId !== serverId) return false;
  deletion.confirmedByList = true;
  deletion.confirmByList();
  return true;
}

/**
 * A read-only copy here of the conversation `cloudId` of the server `serverId`, as this computer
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
/** Copy id → the pairing under which the notice that its delete failed was shown. */
const failureShown = new Map<string, string>();

/** A delete of this computer for the server's conversation `cloudId` is under way, and takes its copy here. */
function takenByDeletion(cloudId: string, serverId: string): boolean {
  return underWay.get(cloudId)?.serverId === serverId;
}

/**
 * Deletes the read-only copy of a conversation the server deleted or no longer gives, by the rule
 * of every delete here: the background commands of the conversation are stopped first, and the
 * stop awaited. It is the one delete of such a copy, whichever place learnt that the server's
 * conversation is gone (a list that names it deleted, a copy the server no longer gives).
 *
 * - The entry of the copy is the sidebar's, else the one in the index on disk. A conversation this
 *   computer writes (`readOnly` false, or `importedFrom`) stays as it is, with its commands
 *   running; the entry is read again once the commands have stopped.
 * - When the commands cannot be stopped, or the files of the copy cannot be deleted, the copy
 *   stays and a notice asks to try again (`t.sidebar.deleteConversationFailed`), once per copy
 *   until it is deleted or this computer is paired anew.
 * - A delete of this computer under way for the server's conversation (`deletionUnderWay`) does
 *   what is left here itself, so the copy is left to it.
 * - A copy learnt of under another pairing (server, device) or another `dataEpoch` than the
 *   current ones stays: checked before the stop and again after it.
 * - A copy that is no longer here (in the sidebar's index nor in the index on disk) was deleted
 *   here already: it only leaves the cloud, with no stop and no notice. An index on disk that
 *   cannot be read tells nothing of that, so the copy is stopped and deleted as one that is here.
 *
 * A deleted copy is taken out of the cloud (`leaveCloud`) only once its files are deleted and the
 * index without it is on disk. A second call for the same copy while one is under way gets the
 * outcome of the first and stops nothing itself. Resolves whether nothing of the copy is left to
 * delete; on false the caller keeps what makes the next list try again.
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
      || connection.connectionClock()?.hello.dataEpoch !== dataEpoch || takenByDeletion(cloudId, serverId);
  };
  const failed = (message: string, error: unknown) => {
    logFailure(message, error);
    if (failureShown.get(localId) === pairing) return false;
    failureShown.set(localId, pairing);
    useToastStore.getState().addToast({ type: 'error', title: getI18n().sidebar.deleteConversationFailed });
    return false;
  };
  if (staysHere()) return false;
  const before = await entryHere(localId);
  if (staysHere()) return false;
  if (before === undefined) {
    // Every delete here stops the background commands before the index entry goes, so a copy
    // with no entry has none left to stop.
    leaveCloud(localId, serverId);
    failureShown.delete(localId);
    return true;
  }
  if (writtenHere(before)) return true;
  try {
    await invoke('background_command_stop_conversation', { conversationId: localId });
  } catch (error) {
    return failed('The background commands of a conversation deleted in the cloud could not be stopped:', error);
  }
  // The pairing and the conversation may have changed while the commands were stopped.
  if (staysHere()) return false;
  const after = await entryHere(localId);
  if (staysHere()) return false;
  if (writtenHere(after)) return true;
  try {
    await deleteConversationFiles(localId, { strict: true });
  } catch (error) {
    return failed('The files of a conversation deleted in the cloud could not be deleted:', error);
  }
  useChatStore.getState().deleteConversation(localId);
  // The copy leaves the cloud once the index on disk no longer lists it: a copy whose files are
  // gone and whose entry is still on disk would show again after a restart, with nothing to retry.
  await removeIndexEntry(localId);
  await flushIndex();
  leaveCloud(localId, serverId);
  failureShown.delete(localId);
  return true;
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
export async function entryHere(id: string): Promise<Pick<ConversationMeta, 'readOnly' | 'importedFrom'> | null | undefined> {
  const shown = useChatStore.getState().conversationIndex[id];
  if (shown !== undefined) return shown;
  const { entries } = await loadIndex();
  const entry = useChatStore.getState().conversationIndex[id] ?? entries[id];
  if (entry !== undefined) return entry;
  return indexUnreadable() ? null : undefined;
}

const NO_ANSWER = Symbol('no answer');

/**
 * What the request `send` makes settles with, or `NO_ANSWER` once the time `at` (of
 * `performance.now()`, which a change of the computer's clock does not move) has come or `ended`
 * has resolved. A request given up that way is withdrawn, so the connection keeps no record of it.
 */
function answered<T>(send: (signal: AbortSignal) => Promise<T>, at: number, ended: Promise<void>): Promise<T | typeof NO_ANSWER> {
  const request = new AbortController();
  return new Promise((resolve, reject) => {
    const giveUp = () => {
      clearTimeout(timer);
      request.abort();
      resolve(NO_ANSWER);
    };
    const timer = setTimeout(giveUp, Math.max(0, at - performance.now()));
    void ended.then(giveUp);
    // The request leaves in this turn; a request that cannot be made at all is the caller's failure.
    new Promise<T>((made) => { made(send(request.signal)); }).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => {
        clearTimeout(timer);
        // The withdrawal above has already been answered with `NO_ANSWER`.
        if (!(error instanceof CloudRequestWithdrawnError)) reject(error);
      },
    );
  });
}

/**
 * Resolves true once this computer is connected to `serverId` again; false when it is not by the
 * time `at`, when it is paired with that server no longer, or when `ended` has resolved.
 */
function connectedAgain(connection: Connection, serverId: string, at: number, ended: Promise<void>): Promise<boolean> {
  return new Promise((resolve) => {
    const stop: Array<() => void> = [];
    const finish = (value: boolean) => {
      for (const end of stop) end();
      resolve(value);
    };
    const check = () => {
      const { status, server } = connection.getSnapshot();
      if (server?.serverId !== serverId) finish(false);
      else if (status === 'connected') finish(true);
    };
    const timer = setTimeout(() => finish(false), Math.max(0, at - performance.now()));
    stop.push(() => clearTimeout(timer), connection.subscribe(check));
    void ended.then(() => finish(false));
    check();
  });
}

/**
 * Whether the server still lists the conversation; undefined when the list was not read by the
 * time `at` or before `ended` resolved: the connection did not come back, dropped again, or the
 * server refused the read. Any other failure of the read is thrown.
 */
async function stillListed(connection: Connection, line: DataLine, cloudId: string, at: number, ended: Promise<void>): Promise<boolean | undefined> {
  if (!await connectedAgain(connection, line.serverId, at, ended)) return undefined;
  const listed = await answered((signal) => connection.on(line).call('conversations.list', {}, { signal }).then(
    ({ items }) => items.some((item) => item.id === cloudId),
    (error: unknown) => {
      if (!isConnectionLoss(error) && !(error instanceof CloudRpcError)) throw error;
      logFailure('The conversation list could not be read after a delete without an answer:', error);
      return undefined;
    },
  ), at, ended);
  return listed === NO_ANSWER ? undefined : listed;
}

/** The server data the conversations in view come from: the line a delete asked for now belongs to. */
export function shownLine(connection: Pick<CloudConnection, 'getSnapshot'> = cloudConnection): DataLine | null {
  return lineOf(connection.getSnapshot());
}

function logFailure(what: string, cause: unknown): void {
  const text = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
  console.warn(`[cloud] ${what}`, redactFailureText(text));
}

/** Sends `conversations.delete` and settles what became of it, within `DELETE_SETTLE_MS` of the request. */
async function askServer(connection: Connection, cloudId: string, line: DataLine, deletion: Pick<DeleteUnderWay, 'listedDeleted' | 'confirmedByList'>): Promise<CloudDeletion> {
  const asked = performance.now();
  const { listedDeleted } = deletion;
  const answer = await answered((signal) => connection.on(line).call('conversations.delete', { id: cloudId, clientRequestId: crypto.randomUUID() }, { signal }).then(
    () => 'deleted' as const,
    (error: unknown) => {
      // A server in maintenance answers with no delete: the request is settled as one without an answer.
      if (isConnectionLoss(error)) {
        logFailure('A delete of a conversation got no answer:', error);
        return NO_ANSWER;
      }
      if (error instanceof CloudRpcError) return error;
      throw error;
    },
  ), asked + DELETE_ANSWER_WAIT_MS, listedDeleted);
  // A list that names the conversation deleted settles it, whatever this request was answered with.
  if (deletion.confirmedByList) return 'deleted';
  if (answer instanceof CloudRpcError) {
    // The server holds no conversation of this id: there is nothing left for it to delete.
    if (answer.code === RpcErrorCode.notFound) return 'deleted';
    logFailure('The server did not delete a conversation:', answer);
    return 'refused';
  }
  if (answer === 'deleted') return 'deleted';
  const listed = await stillListed(connection, line, cloudId, asked + DELETE_SETTLE_MS, listedDeleted);
  return listed === false || deletion.confirmedByList ? 'deleted' : 'unreachable';
}

/**
 * Asks the paired server to delete its conversation `cloudId` (`conversations.delete`): the server
 * stops its run and removes its results and its folder copy. `line` is the server data the
 * conversation was shown from when its delete was asked for (`shownLine`): a server that holds
 * other data by now is asked nothing, and the conversation stays (`unreachable`). `afterwards` is
 * what this computer does once the server has deleted it (it stops the conversation's background
 * commands, then deletes the conversation here); it runs only after `deleted`.
 *
 * A request that was sent and got no answer (the connection dropped, or `DELETE_ANSWER_WAIT_MS`
 * passed) is withdrawn and settled by the server's list, read once the connection is back: a
 * conversation the list no longer shows is deleted, one it shows is kept. The whole of it ends
 * within `DELETE_SETTLE_MS` of the request, counted on a clock that a change of the computer's
 * time does not move. A failure that is neither an answer of the server nor a loss of the
 * connection is thrown.
 *
 * From the request until `afterwards` has ended the delete is under way (`deletionUnderWay`): a
 * list read meanwhile that names the conversation deleted hands it to this delete
 * (`confirmDeletionUnderWay`), and a second call for the same conversation waits for this one and
 * runs no `afterwards` of its own.
 */
export function deleteCloudConversation(
  cloudId: string, line: DataLine | null, afterwards?: () => Promise<void>, connection: Connection = cloudConnection,
): Promise<CloudDeletion> {
  if (connection.getSnapshot().status !== 'connected' || !line) return Promise.resolve('unreachable');
  const first = underWay.get(cloudId);
  if (first) return first.outcome;
  let confirmByList = (): void => {};
  const listedDeleted = new Promise<void>((resolve) => { confirmByList = resolve; });
  const settle = async (deletion: Omit<DeleteUnderWay, 'outcome'>): Promise<CloudDeletion> => {
    try {
      const result = await askServer(connection, cloudId, line, deletion);
      if (result !== 'deleted') return result;
      useCloudTaskStore.getState().forgetConversation(cloudId, { deletedHere: true });
      await afterwards?.();
      return result;
    } finally {
      underWay.delete(cloudId);
    }
  };
  // Under way from before the request leaves: its outcome is the promise of all that follows.
  const deletion = { serverId: line.serverId, listedDeleted, confirmByList, confirmedByList: false } as DeleteUnderWay;
  underWay.set(cloudId, deletion);
  deletion.outcome = settle(deletion);
  return deletion.outcome;
}
