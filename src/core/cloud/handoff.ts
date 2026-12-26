import { methods, RpcErrorCode, type ConversationSnapshot, type TeamDefinition } from '@abu/protocol';
import { z } from 'zod';
import { pluginActivationRecordsReady } from '@/core/plugin/activationPolicy';
import { useChatStore } from '@/stores/chatStore';
import { getVisibleTeamById } from '@/stores/teamStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { flushIndex, flushStreamSnapshots, flushWrites, loadIndex, loadMessages, updateIndexEntry } from '@/core/session/conversationStorage';
import { projectLedger } from '@/core/session/ledgerReader';
import { getQueuedInputs, removeQueuedInput, sameCloudOrigin } from '@/core/agent/userInputQueue';
import { acknowledgeInstalled } from './installedMessages';
import { savePausedInputs, transferredInputs } from './opRunner';
import { createLogger } from '@/core/logging/logger';
import { isConversationHandoffActive, localRunEnd } from './localDispatchHandoff';
import { MoveRefusedError } from './moveFailure';
import type { Operation } from './operations';
import { parseNamespacedToolName } from '@/core/mcp/toolName';
import { cloudConnection } from './connection';
import { lineOf, sameLine, type DataLine } from './dataLine';
import { serverTeamId } from './conversationTeams';
import { cloudTeamRefusal, teamsRead } from './teamSync';
import { COPY_ATTEMPTS, filesOf, givesSnapshots, keepCopyState, readChunks, readSnapshot } from './copyRead';
import { mergeCloudMessages } from './liveOutput';
import { deleteCopyOfDeleted } from './conversationDeletion';
import { installFiles, setReadOnly, standAlone } from './localCopy';
import { saveBeforeReplacing, saveCopy } from './savedCopy';
import { CloudDisconnectedError, CloudRpcError, type CloudEvent } from './client';
import { isServerStarted } from './serverStartedRecord';
import { invokeCloud } from './bridge';
import { redactFailureText } from '@/core/diagnostic/scrub';
import { mirrorAllowed, mirrorReclaimedConversation } from './conversationMirror';
import type { CloudTaskDeps } from './uploadPlan';
import {
  holdsWritableCopy, listParams, localConversationId, serverConversationId, currentInputOrigin, setWritableOn, useHandoffStore,
  type HandOver, type HandoffState, type SentMove,
} from './handoffStore';

export { useHandoffStore, type HandoffState };
const logger = createLogger('cloud-handoff');
const controlLineBytes = 16 * 1024 * 1024;
const requests = new Map<string, string>();
const refreshing = new Map<string, Promise<'gone' | 'moving' | undefined>>();
const dirtyCopies = new Set<string>();
export function state(id: string, value: HandoffState) {
  useHandoffStore.setState(({ conversations }) => ({ conversations: { ...conversations, [id]: value } }));
}

export function setSent(id: string, move?: SentMove) {
  if (move) setWritableOn(id);
  const sent = { ...useHandoffStore.getState().sent };
  if (move) sent[id] = move;
  else delete sent[id];
  useHandoffStore.setState({ sent });
}

/** Refuses a conversation the server cannot take in one request. */
export function checkedCloudRequest(line: DataLine, params: z.input<typeof methods['handoff.toCloud']['params']>) {
  const request = cloudConnection.on(line).prepareCall('handoff.toCloud', params);
  if (new TextEncoder().encode(request.line).byteLength > controlLineBytes) throw new MoveRefusedError('tooLarge', 'The conversation is too large to move');
}

export function packConversation(value: unknown) {
  return methods['handoff.toCloud'].params.shape.package.parse(value);
}

export async function getHandoffDeviceConnectors(conversationId: string): Promise<{ id: string; name: string }[]> {
  const { server } = cloudConnection.getSnapshot();
  if (!server) throw new Error('No paired server');
  const { deviceOnlyConnectors } = await import('./migrationManifest');
  const messages = useChatStore.getState().conversations[conversationId]?.messages ?? await loadMessages(conversationId, { strictRead: true });
  const used = new Set(messages.flatMap(message => [...message.toolCalls ?? [], ...message.toolCallsForContext ?? []])
    .map(call => parseNamespacedToolName(call.name)?.serverName));
  return deviceOnlyConnectors(server).filter(connector => used.has(connector.name));
}

export function deps(): CloudTaskDeps & DataLine {
  const snapshot = cloudConnection.getSnapshot();
  const line = lineOf(snapshot);
  if (!line || snapshot.status !== 'connected') throw new Error('The server is offline');
  const { serverId, deviceId, dataEpoch } = line;
  const call: CloudTaskDeps['call'] = (method, params) => {
    requirePair(serverId, deviceId);
    if (cloudConnection.getSnapshot().revision !== snapshot.revision
      || cloudConnection.connectionClock()?.hello.dataEpoch !== dataEpoch) throw new PairChangedError();
    return cloudConnection.on(line).call(method, params);
  };
  return { serverId, deviceId, dataEpoch, call, host: invokeCloud, newRequestId: () => crypto.randomUUID() };
}

/** The computer's connection or pairing changed while a step for the earlier one was under way: that connection is lost to it. */
export class PairChangedError extends CloudDisconnectedError {
  constructor() {
    super();
    this.message = 'The paired server changed during the handoff';
    this.name = 'PairChangedError';
  }
}

function requirePair(serverId: string, deviceId: string): void {
  const current = cloudConnection.getSnapshot();
  if (current.status !== 'connected' || current.server?.serverId !== serverId || current.server.deviceId !== deviceId) {
    throw new PairChangedError();
  }
}

/** The text of a failure, fit for the log. */
function failureText(error: unknown): string {
  return redactFailureText(error instanceof Error ? error.message : String(error));
}

/** Whether this computer is moving the conversation: a step of this window, or a move that is recorded. */
function isMoving(id: string): boolean {
  const { moveBacks, handOvers } = useHandoffStore.getState();
  return requests.has(id) || Boolean(moveBacks[id] || handOvers[id]);
}

/** Takes the conversation for a move. The claim holds until `releaseClaim`. */
export function claim(id: string): string {
  if (moving(id)) {
    throw new MoveRefusedError('moving', 'A location change is already in progress');
  }
  const token = crypto.randomUUID();
  requests.set(id, token);
  return token;
}

export const holdsClaim = (id: string, token: string): boolean => requests.get(id) === token;

/** Ends the claim `token` of the conversation, or whichever there is. */
export function releaseClaim(id: string, token = requests.get(id)): void {
  if (requests.get(id) === token) requests.delete(id);
}

/** Resolves once a read of the conversation's copy that is under way has ended. */
export async function copyRefreshEnded(id: string): Promise<void> {
  await refreshing.get(id);
}

/** The copy stays as it is while the conversation moves to this computer. */
const holdsCopy = (id: string): boolean => requests.has(id) || useHandoffStore.getState().moveBacks[id] !== undefined;

/**
 * Reads this computer's read-only copy of a cloud conversation again. `gone` when the server no
 * longer gives its copy: deleted, or moved to a computer, since the copy was read. `moving` when
 * a move of it to this computer is under way: the copy is read once the move ends with the
 * conversation still in the cloud (`readCopyAfterMove`).
 */
export function refreshCloudCopy(id: string): Promise<'gone' | 'moving' | undefined> {
  if (!useChatStore.getState().conversationIndex[id]?.readOnly || useChatStore.getState().conversationIndex[id]?.importedFrom) return Promise.resolve(undefined);
  dirtyCopies.add(id);
  const existing = refreshing.get(id);
  if (existing) return existing;
  const work = (async () => {
    // Snapshots that expired midway one after the other; the third ends the reading.
    let expired = 0;
    while (dirtyCopies.has(id)) {
      if (holdsCopy(id)) return 'moving' as const;
      dirtyCopies.delete(id);
      const host = deps();
      const cloudId = serverConversationId(id, host.serverId);
      const dataEpoch = cloudConnection.connectionClock()?.hello.dataEpoch;
      const revision = cloudConnection.getSnapshot().revision;
      const terminal = !!useCloudTaskStore.getState().runHistory[cloudId]?.unread;
      const copy = await readServerCopy(host, cloudId, id);
      if (copy === 'gone') return 'gone' as const;
      const line = lineTo(host, dataEpoch);
      if (copy && line) await saveBeforeReplacing(id, line, heldIn(copy));
      const current = cloudConnection.getSnapshot();
      const entryBeforeInstall = useChatStore.getState().conversationIndex[id];
      if (holdsCopy(id)) {
        dirtyCopies.add(id);
        return 'moving' as const;
      }
      if (!entryBeforeInstall?.readOnly || entryBeforeInstall.importedFrom || revision !== current.revision ||
          dataEpoch !== cloudConnection.connectionClock()?.hello.dataEpoch ||
          current.server?.serverId !== host.serverId || current.server.deviceId !== host.deviceId) return;
      if (copy === null) {
        if (++expired === COPY_ATTEMPTS) throw new Error('The server copy kept changing while it was read');
        dirtyCopies.add(id);
        continue;
      }
      expired = 0;
      const { files, snapshot } = copy;
      if (snapshot) keepCopyState({ serverId: host.serverId, deviceId: host.deviceId, dataEpoch: snapshot.now.dataEpoch }, cloudId, snapshot);
      await installFiles(id, files);
      const messages = messagesIn(files);
      if (dataEpoch && cloudConnection.getSnapshot().revision === revision) {
        await acknowledgeInstalled(id, { serverId: host.serverId, deviceId: host.deviceId, dataEpoch, conversationId: cloudId }, messages, snapshot);
      }
      const old = useChatStore.getState().conversationIndex[id];
      if (!old?.readOnly) return;
      const meta = zEntry(files['index.json'], cloudId);
      const { shownFrom, savedAs, ...kept } = old;
      const sameData = !shownFrom || !line || sameLine(shownFrom, line);
      const goal = useCloudTaskStore.getState().goals[cloudId]?.state;
      const entry = {
        ...kept, ...meta, id, messageCount: messages.length, shownFrom: line ?? shownFrom, savedAs: sameData ? savedAs : undefined,
        ...(goal?.id === old.goal?.id && { goal }),
      };
      await updateIndexEntry(entry);
      const displayed = useChatStore.getState().conversations[id];
      const installed = displayed && mergeCloudMessages(sameData ? displayed.messages : [], messages, terminal);
      useChatStore.setState(s => {
        s.conversationIndex[id] = entry;
        if (displayed && installed && s.conversations[id]?.readOnly && !s.conversations[id].importedFrom) {
          Object.assign(s.conversations[id], entry, { messages: installed, status: displayed.status });
        }
      });
    }
    return undefined;
  })().finally(() => refreshing.delete(id));
  refreshing.set(id, work);
  return work;
}

/**
 * New lines of a conversation on the server `serverId` (`conversation.lines`, `conversation.mirrorChanged`)
 * refresh this computer's copy of it, under the id this computer knows it by: the messages and
 * steps of a cloud task or of a conversation moved to the cloud show in its conversation here.
 * A copy of a conversation the server started is deleted once the server no longer gives it
 * (`deleteCopyOfDeleted`); a copy that stays is tried again by the next showing.
 */
export async function followConversationLines(serverId: string, event: CloudEvent): Promise<void> {
  if (!event.conversationId) return;
  const id = localConversationId(event.conversationId, serverId);
  const { server } = cloudConnection.getSnapshot();
  const dataEpoch = cloudConnection.connectionClock()?.hello.dataEpoch;
  if (await refreshCloudCopy(id) === 'gone' && server?.serverId === serverId && isServerStarted(server, id)) {
    await deleteCopyOfDeleted({ localId: id, cloudId: id, serverId, deviceId: server.deviceId, dataEpoch });
  }
}

/**
 * A move of `id` to this computer ended with the conversation still in the cloud: a change of its
 * copy that came while the move waited is read now.
 */
export async function readCopyAfterMove(id: string): Promise<void> {
  if (!dirtyCopies.has(id)) return;
  const { server } = cloudConnection.getSnapshot();
  const dataEpoch = cloudConnection.connectionClock()?.hello.dataEpoch;
  if (await refreshCloudCopy(id) === 'gone' && server && isServerStarted(server, id)) {
    await deleteCopyOfDeleted({ localId: id, cloudId: id, serverId: server.serverId, deviceId: server.deviceId, dataEpoch });
  }
}

const copyShape = methods['handoff.toCloud'].params.shape.package.shape.files;
interface ServerCopy { files: z.output<typeof copyShape>; snapshot?: ConversationSnapshot }

/** The data of the server as it was last greeted. */
const lineTo = ({ serverId, deviceId }: Omit<DataLine, 'dataEpoch'>, dataEpoch: string | undefined): DataLine | undefined =>
  (dataEpoch === undefined ? undefined : { serverId, deviceId, dataEpoch });
const messagesIn = (files: ServerCopy['files']) => projectLedger({
  ledgerText: files['messages.jsonl'], snapshotText: files['stream-snapshot.json'] && JSON.stringify(files['stream-snapshot.json']),
}).messages;
/** The messages the server has of a conversation, by id. */
const heldIn = ({ files, snapshot }: ServerCopy) => ({
  messages: messagesIn(files).map(({ id }) => id), inputs: snapshot?.records.map(({ messageId }) => messageId) ?? [],
});

/**
 * The server's copy of the conversation `cloudId`, which `localId` shows, read whole from one moment;
 * null when it expired midway and is to be read again. `gone`: deleted or moved since the list was read.
 */
async function readServerCopy(host: CloudTaskDeps, cloudId: string, localId: string): Promise<ServerCopy | 'gone' | null> {
  if (!givesSnapshots()) {
    const files = await readCopyOnly(host, cloudId).then(undefined, (error: unknown) => {
      if (error instanceof CloudRpcError && error.code === RpcErrorCode.notFound) return 'gone' as const;
      throw error;
    });
    return files === null || files === 'gone' ? files : { files };
  }
  const snapshot = await readSnapshot(host.call, cloudId);
  return snapshot === null || snapshot === 'gone' ? snapshot : { files: copyShape.parse(filesOf(snapshot, localId)), snapshot };
}

/** The files of a server without snapshots. */
async function readCopyOnly(host: CloudTaskDeps, cloudId: string) {
  let snapshotId: string | undefined;
  const json = await readChunks(async offset => {
    const part = await host.call('handoff.readCopy', snapshotId ? { conversationId: cloudId, offset, snapshotId } : { conversationId: cloudId, offset: 0 })
      .then(undefined, (error: unknown) => {
        if (offset && error instanceof CloudRpcError && error.code === RpcErrorCode.notFound) return null;
        throw error;
      });
    if (!part) return null;
    if (offset && part.snapshotId !== snapshotId) throw new Error('Cloud copy snapshot changed');
    snapshotId = part.snapshotId;
    return part;
  });
  return json === null ? null : copyShape.parse(JSON.parse(json));
}

/**
 * A cloud task sent from the conversation `localId` (S3) is a conversation in the cloud, kept as
 * one this computer moved there: the server's id of it, a read-only copy of the server's, and a
 * transfer the server accepted. 「移回这台电脑」 brings it back as any such conversation.
 */
export async function keepCloudTaskConversation(localId: string, cloudId: string, server: { serverId: string; deviceId: string }): Promise<void> {
  useHandoffStore.setState(({ serverConversations }) => ({
    serverConversations: { ...serverConversations, [localId]: { serverId: server.serverId, conversationId: cloudId } },
  }));
  const entry = useChatStore.getState().conversationIndex[localId];
  // The conversation was deleted on this computer while its task was being sent.
  if (!entry) return;
  await setReadOnly(localId, true, { shownFrom: lineTo(server, cloudConnection.connectionClock()?.hello.dataEpoch) });
  setSent(localId, { serverId: server.serverId, deviceId: server.deviceId, requestId: crypto.randomUUID(), queuedInputs: [], messageCount: entry.messageCount });
  state(localId, 'cloud');
  await refreshCloudCopy(localId);
}

/**
 * What became of a conversation the server started: `shown` as a copy here, `kept` because a
 * conversation of this computer has its id, `gone` because the server no longer gives its copy,
 * `moving` because a move of it to this computer is under way and its copy is not read meanwhile.
 * `staying`: the server no longer gives its copy, and the copy here was not deleted
 * (`deleteCopyOfDeleted`); it stays listed, and the next showing tries again.
 */
export type ServerConversationShown = 'shown' | 'kept' | 'gone' | 'moving' | 'staying';

/** A move of the conversation `id` between this computer and the cloud is under way. */
function moving(id: string): boolean {
  return isMoving(id) || isConversationHandoffActive(id);
}

/**
 * A read-only copy of a conversation the server started is its cloud task: joined to it and shown
 * as in the cloud. A move of it under way (「移回这台电脑」) keeps its own state.
 */
export function joinServerConversation(id: string, serverId: string): void {
  const entry = useChatStore.getState().conversationIndex[id];
  if (!entry?.readOnly || entry.importedFrom) return;
  const link = useCloudTaskStore.getState().links[id];
  if (link?.cloudId !== id || link.serverId !== serverId) useCloudTaskStore.getState().link(id, id, serverId);
  if (!moving(id)) state(id, 'cloud');
}

/** The connection `host` came from still holds: else a lost connection, or a change of pairing. */
function requireConnected(host: CloudTaskDeps): void {
  if (cloudConnection.getSnapshot().status !== 'connected') throw new CloudDisconnectedError();
  requirePair(host.serverId, host.deviceId);
}

/**
 * Shows a conversation the server started by itself (the run of a cloud scheduled task or of a
 * cloud listener) on this computer under the server's id, as a read-only copy of the server's
 * joined to its cloud task, as one sent from here is: the results of what runs in the cloud are
 * read in the sidebar. A copy in the sidebar is read again, and deleted when the server no longer
 * gives it (`deleteCopyOfDeleted`). Any other is entered once its copy is read, an index entry
 * that never reached the sidebar included. `joining` is called before the copy is joined to the
 * server's cloud task, and before a copy to delete is deleted, so the record lists it before
 * either happens. A copy counts as shown once its index entry is on disk, and is
 * joined only while this computer is still paired with the same server as the same device.
 * Callers run one at a time (`showServerConversations`).
 */
export async function showServerConversation(item: Pick<ListedConversation, 'id'>, joining: () => void): Promise<ServerConversationShown> {
  const { id } = item;
  if (cloudConnection.getSnapshot().status !== 'connected') throw new CloudDisconnectedError();
  const host = deps();
  const dataEpoch = cloudConnection.connectionClock()?.hello.dataEpoch;
  const copy = { localId: id, cloudId: id, serverId: host.serverId, deviceId: host.deviceId, dataEpoch };
  const stored = (await loadIndex()).entries[id];
  requireConnected(host);
  const shown = useChatStore.getState().conversationIndex[id];
  const local = shown ?? stored;
  if (local && (!local.readOnly || local.importedFrom)) return 'kept';
  if (shown) {
    joining();
    joinServerConversation(id, host.serverId);
    const refreshed = await refreshCloudCopy(id);
    if (refreshed === 'gone') return await deleteCopyOfDeleted(copy) ? 'gone' : 'staying';
    if (refreshed === 'moving') return 'moving';
    await flushIndex();
    requirePair(host.serverId, host.deviceId);
    return 'shown';
  }
  let read: Awaited<ReturnType<typeof readServerCopy>> = null;
  // A snapshot that expires midway is read again from its start, three times at most.
  for (let attempt = 0; read === null; attempt++) {
    if (attempt === COPY_ATTEMPTS) throw new Error('The server copy kept changing while it was read');
    read = await readServerCopy(host, id, id);
  }
  if (read === 'gone') {
    if (!stored) return 'gone';
    // A copy written here before, whose entry never reached the sidebar, goes as well; it is
    // listed first, so a delete that leaves it is made again.
    joining();
    return await deleteCopyOfDeleted(copy) ? 'gone' : 'staying';
  }
  requirePair(host.serverId, host.deviceId);
  joining();
  const { files, snapshot } = read;
  const shownFrom = lineTo(host, dataEpoch);
  if (shownFrom) {
    await saveBeforeReplacing(id, shownFrom, heldIn(read));
    requirePair(host.serverId, host.deviceId);
  }
  if (snapshot) keepCopyState({ serverId: host.serverId, deviceId: host.deviceId, dataEpoch: snapshot.now.dataEpoch }, id, snapshot);
  await installFiles(id, files);
  const messages = messagesIn(files);
  const meta = zEntry(files['index.json'], id);
  if (!meta) throw new Error('The server copy does not name its conversation');
  const entry: ConversationEntry = { ...meta, id, teamId: serverTeamId(id), readOnly: true, messageCount: messages.length, shownFrom };
  await updateIndexEntry(entry);
  await flushIndex();
  useChatStore.setState(s => { s.conversationIndex[id] = entry; });
  // Unpaired while the copy was written: it stays here, read-only, and is no cloud task of that server.
  requirePair(host.serverId, host.deviceId);
  joinServerConversation(id, host.serverId);
  return 'shown';
}

/**
 * The team a conversation takes with it to the cloud; none for a team that was deleted, which the
 * conversation works without here as well. Throws for a team that works on this computer only.
 */
export async function cloudTeamId(meta: Pick<ConversationEntry, 'teamId' | 'readOnly'> | undefined): Promise<string | undefined> {
  if (!meta?.teamId || meta.readOnly) return undefined;
  await teamsRead();
  const refusal = cloudTeamRefusal(cloudConnection, meta.teamId);
  if (!refusal) return meta.teamId;
  if (refusal !== 'missing') throw new MoveRefusedError(refusal, 'The team of this conversation works on this computer only');
  if (!pluginActivationRecordsReady()) throw new MoveRefusedError('unavailable', 'The teams of this computer have not been read');
  return undefined;
}

/**
 * The server's definition of the team `teamId`, which this computer gets with a conversation moved
 * back to it; null when the server has none, undefined when no team comes or this computer has it.
 */
export async function arrivingTeam(
  host: Pick<CloudTaskDeps, 'call'> | undefined, teamId: string | undefined,
): Promise<TeamDefinition | null | undefined> {
  if (!teamId) return undefined;
  await teamsRead();
  if (getVisibleTeamById(teamId)) return undefined;
  return host ? (await host.call('teams.get', { teamId })).team : null;
}

export function zEntry(index: Record<string, unknown>, id: string) {
  return z.object({ entries: z.record(z.string(), z.object({ id: z.literal(id), title: z.string(), createdAt: z.int().nonnegative(),
    updatedAt: z.int().nonnegative(), lastUserMessageAt: z.int().nonnegative().nullable().optional(), totalCost: z.number().nonnegative().optional(),
    model: methods['tasks.create'].params.shape.model.optional(),
    permissionMode: methods['tasks.create'].params.shape.permissionMode.optional() })) }).parse(index).entries[id];
}

/** The team the server names for its conversation `id` in a package. */
export function packagedTeamId(index: Record<string, unknown>, id: string): string | undefined {
  return z.object({ entries: z.record(z.string(), z.object({ teamId: z.string().optional() })) }).parse(index).entries[id]?.teamId;
}

/** Goes on with what the last connection left: ends moves no record asks for, reads the copies again and settles where each conversation is. */
export async function resumePendingHandoffs(): Promise<void> {
  if (cloudConnection.getSnapshot().status !== 'connected') return;
  const host = deps();
  // Where the conversations are is settled even when an earlier step failed; its failure is reported after that.
  const [earlier] = await Promise.allSettled([recoverPending(host).then(() => refreshCopies(host))]);
  await takeBackHeld(host);
  if (earlier.status === 'rejected') throw earlier.reason;
}

/** Reads the copies of the conversations this computer has in the cloud, and of those nobody writes. */
async function refreshCopies(host: CloudTaskDeps): Promise<void> {
  const { items } = await listConversations(host);
  for (const item of items) {
    if (!item.locationCurrent || (item.location === 'cloud' && item.origin?.deviceId === host.deviceId)) {
      await refreshCloudCopy(localConversationId(item.id, host.serverId));
    }
  }
}

type ListedConversation = z.output<typeof methods['conversations.list']['result']>['items'][number];
type ConversationEntry = Awaited<ReturnType<typeof loadIndex>>['entries'][string];

/** Reconcile the original identities, including ended and uncertain rows, before releasing the transfer. */
async function recoverTransfer(id: string, move: SentMove, messages: Awaited<ReturnType<typeof loadMessages>>) {
  const users = messages.filter(message => message.role === 'user').map(message => message.id);
  const origin = move.queuedInputs[0]?.cloudOrigin ?? {
    serverId: move.serverId, deviceId: move.deviceId, dataEpoch: move.dataEpoch ?? '',
    conversationId: move.conversationId ?? id,
  };
  if (!origin.dataEpoch) {
    const known = await transferredInputs(id, move.queuedInputs.map(item => item.id));
    const unknown = move.queuedInputs.filter(item => !known.has(item.id));
    await savePausedInputs(id, origin, unknown, move.requestId, users);
    return;
  }
  await savePausedInputs(id, origin, move.queuedInputs, move.requestId, users);
}

/** The server refused the step because the conversation's place differs from the list the computer read. */
const refused = (error: unknown) => error instanceof CloudRpcError && error.code === RpcErrorCode.invalidParams;
export const listConversations = (host: CloudTaskDeps) =>
  host.call('conversations.list', listParams(host.serverId, cloudConnection.connectionClock()?.hello.dataEpoch));

/**
 * Each conversation this computer holds (a copy it can write, or a move to the cloud the server
 * took) by where the server shows it. One with a move on record is left to that move. The computer
 * writes a conversation only once the server confirms it under its current `dataEpoch`: it shows
 * the conversation here, or the computer's mirror made it there again; the mirror goes first. One
 * whose place comes from a restored backup becomes a read-only copy, which the person can take back
 * (`takeBackToThisComputer`). A conversation that fails waits for the next connection and the
 * others go on. A diskFull answer to the mirror leaves the copy as it is, for a later connection.
 * The epoch and the deletion cursor are recorded once every conversation is handled, unless the
 * copy of a deleted conversation is still here: the next list then names its deletion again.
 */
async function takeBackHeld(host: CloudTaskDeps): Promise<void> {
  const epoch = cloudConnection.connectionClock()?.hello.dataEpoch;
  const { entries } = await loadIndex();
  const params: { deletedSince?: number } = listParams(host.serverId, epoch);
  const { items, deletedIds, deletedCursor } = await host.call('conversations.list', params);
  requirePair(host.serverId, host.deviceId);
  // Keyed by this computer's id: the server names a cloud task sent from here by its own id.
  const listed = new Map(items.map(item => [localConversationId(item.id, host.serverId), item]));
  const deleted = new Set(deletedIds.map(id => localConversationId(id, host.serverId)));
  const sentHere = Object.entries(useHandoffStore.getState().sent)
    .filter(([, move]) => move.serverId === host.serverId && move.deviceId === host.deviceId).map(([id]) => id);
  const held = new Set([...Object.values(entries).filter(holdsWritableCopy).map(meta => meta.id), ...sentHere]);
  // A copy of a deleted conversation that is still here after its pass keeps the cursor where it
  // was, so the next list names the deletion again.
  let copyLeft = false;
  for (const id of held) {
    if (isMoving(id)) continue;
    const step = takeBack(host, id, listed.get(id), deleted.has(id), params.deletedSince === undefined, epoch);
    const left = await step.then(undefined, waitsForConnection(id));
    if (left) copyLeft = true;
    requirePair(host.serverId, host.deviceId);
  }
  if (epoch !== undefined && !copyLeft) useHandoffStore.setState(({ epochs }) => ({ epochs: { ...epochs, [host.serverId]: { dataEpoch: epoch, deletedCursor } } }));
}

const waitsForConnection = (id: string) => (error: unknown): boolean => {
  logger.warn('A held conversation waits for the next connection', { conversationId: id, error: failureText(error) });
  return false;
};

/** A move of the conversation ended with its place changed meanwhile: the server's list decides where it is. */
export const goByServerList = (id: string): Promise<boolean> => takeBackListedAgain(deps(), id);

/** The conversation's place changed after the list the computer read: a new list decides it, once. */
async function takeBackListedAgain(host: CloudTaskDeps, id: string): Promise<boolean> {
  const epoch = cloudConnection.connectionClock()?.hello.dataEpoch;
  const { items, deletedIds } = await host.call('conversations.list', {});
  requirePair(host.serverId, host.deviceId);
  const cloudId = serverConversationId(id, host.serverId);
  return takeBack(host, id, items.find(item => item.id === cloudId), deletedIds.includes(cloudId), true, epoch, true);
}

/**
 * `complete`: the list named every deletion the server keeps, so a conversation it leaves out is
 * one the server does not hold. `epoch`: the server's `dataEpoch` the list was read under.
 * `listedAgain`: the list was read again after a refusal. Resolves whether the server deleted the
 * conversation and its copy is still here.
 */
async function takeBack(host: CloudTaskDeps, id: string, item: ListedConversation | undefined, deleted: boolean,
    complete: boolean, epoch: string | undefined, listedAgain = false): Promise<boolean> {
  const meta: ConversationEntry | undefined = (await loadIndex()).entries[id];
  const writable = useHandoffStore.getState().writableOn[id];
  if (writable && !sameCloudOrigin(writable, currentInputOrigin(id))) setWritableOn(id);
  const sent = useHandoffStore.getState().sent[id];
  const taken = sent?.serverId === host.serverId && sent.deviceId === host.deviceId ? sent : undefined;
  const line = lineTo(host, epoch);
  /** Resolves false while a turn runs here: once it has ended, a new list decides. */
  const readOnly = async (place: 'cloud' | 'device' = 'cloud'): Promise<boolean> => {
    if (meta && !meta.readOnly) {
      const running = localRunEnd(id);
      if (running) {
        void running.then(() => takeBackListedAgain(host, id)).then(undefined, waitsForConnection(id));
        return false;
      }
      await keepLocalCopyIfAhead(host, id, line);
      await setReadOnly(id, true, { shownFrom: line });
    }
    state(id, place);
    return true;
  };
  if (deleted || !meta) {
    // The server deleted a conversation this computer sent to the cloud: its copy here goes too,
    // by the rule of `deleteCopyOfDeleted`, which reads the copy's entry itself.
    const cloudId = serverConversationId(id, host.serverId);
    // A copy that stays (its background commands cannot be stopped) keeps its record for the next list.
    const copy = { localId: id, cloudId, serverId: host.serverId, deviceId: host.deviceId, dataEpoch: epoch };
    if (deleted && taken && !await deleteCopyOfDeleted(copy)) return true;
    setSent(id);
    return false;
  }
  if (!item) {
    // The server restored a backup taken before the conversation reached it. A list without the
    // deletions read earlier cannot tell a conversation the server never held from one it deleted.
    const cloudId = serverConversationId(id, host.serverId);
    if (meta.readOnly) {
      if (!taken) return false;
      // What this computer has of a conversation in the cloud goes on as a copy.
      await saveCopy(id, { present: line ?? null, all: true });
      requirePair(host.serverId, host.deviceId);
      const copy = { localId: id, cloudId, serverId: host.serverId, deviceId: host.deviceId, dataEpoch: epoch };
      if (await deleteCopyOfDeleted(copy)) setSent(id);
      return false;
    }
    if (!taken && !(complete && mirrorAllowed(host.serverId, host.deviceId, cloudId))) return false;
    if (await invokeCloud<boolean>('operations.hadOther', { localConversationId: id, line: line ?? null })) {
      // It holds messages the server had before: it is of this computer alone until the person moves it.
      standAlone(id, host.serverId);
      await setReadOnly(id, false, { localOnly: true });
      setSent(id);
      useCloudTaskStore.getState().unlink(id);
      state(id, 'device');
      return false;
    }
    // One this computer mirrored there is there again once its mirror has made it.
    return continueHere(host, id, meta, taken, listedAgain, epoch);
  }
  const here = item.location === 'device' && item.deviceId === host.deviceId;
  if (item.locationCurrent) {
    if (here) {
      // A read-only copy the server shows here: a take-back whose answer never arrived.
      if (meta.readOnly) return continueHere(host, id, meta, taken, listedAgain, epoch);
      if (epoch && epoch === cloudConnection.connectionClock()?.hello.dataEpoch) {
        setWritableOn(id, { serverId: host.serverId, deviceId: host.deviceId, dataEpoch: epoch, conversationId: item.id });
      }
      setSent(id);
      return false;
    }
    if (await readOnly() && item.location === 'device') setSent(id);
    return false;
  }
  // The place comes from the backup the server restored: the copy shows what the server has, until
  // the person takes the conversation back.
  if (await readOnly(item.location) && !meta.readOnly) await refreshCloudCopy(id);
  return false;
}

/** Items whose id is absent from `known`. */
function missingFrom<T extends { id: string }>(items: readonly T[], known: readonly { id: string }[]): T[] {
  const ids = new Set(known.map(item => item.id));
  return items.filter(item => !ids.has(item.id));
}

async function readServerMessages(host: CloudTaskDeps, id: string): Promise<{ id: string }[]> {
  const messages: { id: string }[] = [];
  let fromLine = 0;
  for (;;) {
    const page = await host.call('conversations.read', { id, fromLine, limit: 1000 });
    requirePair(host.serverId, host.deviceId);
    for (const line of page.lines) messages.push({ id: line.id });
    if (!page.lines.length || page.lastLine + 1 >= page.totalLines) return messages;
    fromLine = page.lastLine + 1;
  }
}

/**
 * This computer's writable copy is about to become read-only: what it has and the server does not,
 * messages of the conversation or ones that wait here, is saved as a conversation of its own.
 */
async function keepLocalCopyIfAhead(host: CloudTaskDeps, id: string, line: DataLine | undefined): Promise<void> {
  await flushStreamSnapshots();
  await flushWrites();
  const localMessages = await loadMessages(id, { strictRead: true });
  requirePair(host.serverId, host.deviceId);
  const queue = [...getQueuedInputs(id)];
  const waits = queue.length > 0 || await invokeCloud<boolean>('operations.hadOther', { localConversationId: id, line: line ?? null, waiting: true });
  if (!waits) {
    if (!localMessages.length) return;
    const serverMessages = await readServerMessages(host, serverConversationId(id, host.serverId));
    if (!missingFrom(localMessages, serverMessages).length) return;
  }
  requirePair(host.serverId, host.deviceId);
  await saveCopy(id, { present: line ?? null, queue });
  for (const item of queue) removeQueuedInput(id, item.id);
}

/**
 * The computer writes the conversation again once the server holds it here: the mirror sends the
 * conversation from its first line while the copy stays as it is, and only after the server took
 * it does a read-only copy get back the queued inputs the cloud never received and become writable. A server that refuses the mirror shows the conversation elsewhere: a new
 * list decides it.
 */
async function continueHere(host: CloudTaskDeps, id: string, meta: ConversationEntry, taken: SentMove | undefined,
    listedAgain: boolean, dataEpoch: string | undefined): Promise<boolean> {
  const origin = currentInputOrigin(id);
  if (!origin || origin.serverId !== host.serverId || origin.deviceId !== host.deviceId || origin.dataEpoch !== dataEpoch) throw new PairChangedError();
  state(id, 'device');
  const mirrored = await mirrorReclaimedConversation(host.call, host, { ...meta, readOnly: false }).then(() => true, (error: unknown) => {
    if (listedAgain || !refused(error)) throw error;
    return false;
  });
  requirePair(host.serverId, host.deviceId);
  if (!mirrored) return takeBackListedAgain(host, id);
  // A copy this computer has written since holds the inputs already.
  const transferred = meta.readOnly && taken;
  const saved = transferred || (meta.readOnly && useChatStore.getState().conversations[id])
    ? await loadMessages(id, { strictRead: true }) : undefined;
  requirePair(host.serverId, host.deviceId);
  if (dataEpoch !== cloudConnection.connectionClock()?.hello.dataEpoch) throw new Error('The restored copy belongs to another data epoch');
  if (transferred && saved) {
    await recoverTransfer(id, transferred, saved);
    requirePair(host.serverId, host.deviceId);
  }
  if (!sameCloudOrigin(origin, currentInputOrigin(id))) throw new PairChangedError();
  setWritableOn(id, origin);
  if (meta.readOnly) await setReadOnly(id, false, { saved });
  setSent(id);
  // The conversation is written here again: it no longer shows a cloud task.
  useCloudTaskStore.getState().unlink(id);
  return false;
}

/**
 * Ends the moves to this computer that the server holds and no record of this computer asks for;
 * the round of the connection goes on with the others.
 */
async function recoverPending(host: CloudTaskDeps): Promise<void> {
  const listed: { conversationId: string; requestId: string }[] = [];
  let after: string | null = null;
  do {
    const page: z.output<typeof methods['handoff.pending']['result']> = await host.call('handoff.pending', after === null ? {} : { after });
    if (page.nextAfter !== null && (page.nextAfter !== page.items.at(-1)?.conversationId || (after !== null && page.nextAfter <= after))) {
      throw new Error('Invalid pending handoff cursor');
    }
    listed.push(...page.items);
    after = page.nextAfter;
  } while (after !== null);
  // Read after the server's list: a move is recorded here before the server hears of it.
  const all = await host.host<Operation[]>('operations.list', {});
  const recorded = all.filter(({ kind }) => kind === 'toDevice' || kind === 'reclaim');
  // The records count as moves under way for the take-backs that follow, also when no view has read them yet.
  useHandoffStore.setState(({ moveBacks, handOvers }) => ({
    moveBacks: { ...Object.fromEntries(recorded.map(op => [localConversationId(op.subject, op.line.serverId), { opId: op.opId }])), ...moveBacks },
    handOvers: { ...Object.fromEntries(all.filter(({ handOver }) => handOver).map(op => [op.handOver!.localId, handOverOf(op)])), ...handOvers },
  }));
  const asked = new Set(recorded.map(({ params }) => params.clientRequestId));
  for (const { conversationId, requestId } of listed) {
    if (asked.has(requestId)) continue;
    logger.warn('Ended a move to this computer that it has no record of', { conversationId: conversationId.slice(0, 128), requestId: requestId.slice(0, 128) });
    await host.call('handoff.cancel', { conversationId, requestId, clientRequestId: crypto.randomUUID() });
  }
}

/** The move to the cloud that `op` records. */
export function handOverOf({ opId, line: { serverId, deviceId }, subject, askedAt }: Operation): HandOver {
  return { opId, serverId, deviceId, conversationId: subject, ...(askedAt !== undefined && { asked: true }) };
}

export const interruptedConversations = () => invokeCloud<string[]>('interruptions.list');
export const dismissInterruption = (conversationId: string) => invokeCloud<null>('interruptions.dismiss', { conversationId });
