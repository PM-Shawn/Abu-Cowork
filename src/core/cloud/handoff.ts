import { appDataDir, join } from '@tauri-apps/api/path';
import { events, methods, RpcErrorCode, teamDefinition, type TeamDefinition } from '@abu/protocol';
import { z } from 'zod';
import { agentRegistry } from '@/core/agent/registry';
import { pluginActivationRecordsReady } from '@/core/plugin/activationPolicy';
import { useChatStore } from '@/stores/chatStore';
import { getVisibleTeamById } from '@/stores/teamStore';
import { showWriteBackInConversation, useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useTaskExecutionStore } from '@/stores/taskExecutionStore';
import { armGoal, clearGoalActivation, isGoalArmed } from '@/core/goal/goalActivation';
import { kickGoalDriver, startNextRound } from '@/core/goal/goalDriver';
import { sanitizeGoalState } from '@/core/goal/goalTypes';
import { flushIndex, flushStreamSnapshots, flushWrites, loadIndex, loadMessages, releaseConversationWriter, updateIndexEntry } from '@/core/session/conversationStorage';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { rendererConversationFs as fs } from '@/core/session/conversationFsRenderer';
import { projectLedger } from '@/core/session/ledgerReader';
import { ACTIVE_RUN_STATES, latestRunRow, UNFINISHED_RUN_STATES } from '@/core/session/loadedMessageSanitizer';
import { findHandoffRunSessions, runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { canQueueInCloud, canRunQueuedInput, getQueuedInputs, isUserInputQueuePaused, removeQueuedInput, sameCloudOrigin, setQueueReadOnly } from '@/core/agent/userInputQueue';
import { acknowledgeInstalled, bindListedEpochs, recordAcceptedTransfer, savePausedInputs, transferredInputs } from './opRunner';
import { createLogger } from '@/core/logging/logger';
import { beginConversationHandoff, isConversationHandoffActive } from './localDispatchHandoff';
import { logMoveFailure, MoveNoSpaceError, MoveRefusedError } from './moveFailure';
import { parseNamespacedToolName } from '@/core/mcp/toolName';
import { format, getI18n } from '@/i18n';
import { cloudConnection } from './connection';
import { lineOf, type DataLine } from './dataLine';
import { addServedTeam, serverTeamId } from './conversationTeams';
import { cloudTeamRefusal, teamsRead } from './teamSync';
import { mergeCloudMessages } from './liveOutput';
import { confirmDeletionUnderWay, deleteCopyOfDeleted } from './conversationDeletion';
import { CloudDisconnectedError, CloudRpcError, type CloudEvent } from './client';
import { isServerStarted } from './serverStartedRecord';
import { base64ToUint8Array } from '@/utils/base64';
import { invokeCloud, isConnectionLoss, showCloudDiskFull } from './bridge';
import { redactFailureText } from '@/core/diagnostic/scrub';
import { allowConversationMirror, mirrorAllowed, mirrorReclaimedConversation, readConversationFiles } from './conversationMirror';
import { forgetUpload, unfinishedUploads, uploadPreparedFolder, type CloudTaskDeps } from './uploadPlan';
import type { UploadRecord } from './uploadRecords';
import {
  holdsWritableCopy, listParams, localConversationId, serverConversationId, setEarlierPairing, shownUnderEarlierPairing,
  currentInputOrigin, setWritableOn, stopHandoffContinuation, useHandoffStore,
  type IncomingMove, type HandoffState, type InstalledMove, type OutgoingMove, type SentMove,
} from './handoffStore';
import { turnRecorder, writeBack } from './writeBack';

export { useHandoffStore, type HandoffState };
const logger = createLogger('cloud-handoff');
const controlLineBytes = 16 * 1024 * 1024;
const installedDetails = z.strictObject({
  dataEpoch: z.string().optional(),
  files: methods['handoff.toCloud'].params.shape.package.shape.files,
  permissionMode: methods['handoff.toCloud'].params.shape.package.shape.permissionMode,
  goal: methods['handoff.toCloud'].params.shape.package.shape.goal,
  workspacePath: z.string().nullable().optional(),
  plannedSteps: z.array(z.object({ index: z.int(), description: z.string(), status: z.enum(['pending', 'in_progress', 'completed']), owner: z.string().optional() })),
  armed: z.object({ goalId: z.string(), roundsStarted: z.int().nonnegative() }).optional(),
  /** A team this computer did not have when the package arrived; null when the server had none either. */
  team: teamDefinition.nullable().optional(),
  queuedInputs: methods['handoff.toCloud'].params.shape.package.shape.queuedInputs.unwrap(),
});
const requests = new Map<string, string>();
const readingLocation = new Set<string>();
// Only a move initiated in this desktop session can start a foreground run.
const localMoveBackRequests = new Set<string>();
const cancellations = new Map<string, () => void>();
type Ready = z.output<typeof events['handoff.ready']>;
const readyPackages = new Map<string, Ready>();
const writing = new Map<string, Promise<void>>();
const downloads = new Map<string, Promise<void>>();
let pendingRead: Promise<void> = Promise.resolve();
const refreshing = new Map<string, Promise<'gone' | 'moving' | undefined>>();
const dirtyCopies = new Set<string>();
function state(id: string, value: HandoffState) {
  useHandoffStore.setState(({ conversations }) => ({ conversations: { ...conversations, [id]: value } }));
}

function setOutgoing(id: string, move?: OutgoingMove) {
  const outgoing = { ...useHandoffStore.getState().outgoing };
  if (move) outgoing[id] = move;
  else delete outgoing[id];
  useHandoffStore.setState({ outgoing });
}

function setSent(id: string, move?: SentMove) {
  if (move) setWritableOn(id);
  const sent = { ...useHandoffStore.getState().sent };
  if (move) sent[id] = move;
  else delete sent[id];
  useHandoffStore.setState({ sent });
}

function setIncoming(id: string, move?: IncomingMove) {
  const incoming = { ...useHandoffStore.getState().incoming };
  if (move) incoming[id] = move;
  else delete incoming[id];
  useHandoffStore.setState({ incoming });
}

function queuedMessages(id: string) {
  if (isUserInputQueuePaused(id)) return undefined;
  const messages = getQueuedInputs(id).filter(item => !item.isSystem && canRunQueuedInput(id, item)).map(item => {
    if (!canQueueInCloud(item) || item.cloudOrigin || item.mayHaveRun) {
      throw new MoveRefusedError('queuedDeviceInput', 'A queued message needs this computer');
    }
    return { id: item.id, text: item.text, timestamp: item.timestamp };
  });
  return messages.length ? messages : undefined;
}

function checkedCloudRequest(line: DataLine, params: z.input<typeof methods['handoff.toCloud']['params']>) {
  const request = cloudConnection.on(line).prepareCall('handoff.toCloud', params);
  if (new TextEncoder().encode(request.line).byteLength > controlLineBytes) throw new MoveRefusedError('tooLarge', 'The conversation is too large to move');
  return request;
}

async function setReadOnly(id: string, readOnly: boolean, saved?: Awaited<ReturnType<typeof loadMessages>>) {
  if (saved) useTaskExecutionStore.getState().clearConversation(id);
  useChatStore.setState(s => {
    const copy = s.conversations[id];
    if (copy) {
      if (saved) {
        copy.messages = saved;
        copy.status = 'idle';
        const agents = new Map(s.agentStates);
        agents.delete(id);
        s.agentStates = agents;
      }
      copy.readOnly = readOnly;
    }
    if (s.conversationIndex[id]) s.conversationIndex[id].readOnly = readOnly;
  });
  const meta = (await loadIndex()).entries[id];
  if (!meta) throw new Error('Missing conversation index entry');
  await updateIndexEntry({ ...meta, readOnly });
  await flushIndex();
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

function deps(): CloudTaskDeps & DataLine {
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

/** The computer's connection or pairing changed while a step for the earlier one was under way. */
class PairChangedError extends Error {
  constructor() {
    super('The paired server changed during the handoff');
    this.name = 'PairChangedError';
  }
}

export function isPairChange(error: unknown): boolean {
  return error instanceof PairChangedError;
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

function claim(id: string): string {
  const { outgoing, incoming, installed } = useHandoffStore.getState();
  if (requests.has(id) || isConversationHandoffActive(id) || outgoing[id] || incoming[id] || installed[id]) {
    throw new MoveRefusedError('moving', 'A location change is already in progress');
  }
  const token = crypto.randomUUID();
  requests.set(id, token);
  return token;
}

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
      if (requests.has(id)) return 'moving' as const;
      dirtyCopies.delete(id);
      const host = deps();
      const cloudId = serverConversationId(id, host.serverId);
      const dataEpoch = cloudConnection.connectionClock()?.hello.dataEpoch;
      const revision = cloudConnection.getSnapshot().revision;
      const terminal = !!useCloudTaskStore.getState().runHistory[cloudId]?.unread;
      const files = await readServerCopy(host, cloudId).then(undefined, goneWhenNotFound);
      if (files === 'gone') return 'gone' as const;
      const current = cloudConnection.getSnapshot();
      const entryBeforeInstall = useChatStore.getState().conversationIndex[id];
      if (requests.has(id)) {
        dirtyCopies.add(id);
        return 'moving' as const;
      }
      if (!entryBeforeInstall?.readOnly || entryBeforeInstall.importedFrom || revision !== current.revision ||
          dataEpoch !== cloudConnection.connectionClock()?.hello.dataEpoch ||
          current.server?.serverId !== host.serverId || current.server.deviceId !== host.deviceId) return;
      if (files === null) {
        if (++expired === SERVER_COPY_ATTEMPTS) throw new Error('The server copy kept changing while it was read');
        dirtyCopies.add(id);
        continue;
      }
      expired = 0;
      await installFiles(id, files);
      const messages = projectLedger({ ledgerText: files['messages.jsonl'], snapshotText: files['stream-snapshot.json'] && JSON.stringify(files['stream-snapshot.json']) }).messages;
      if (dataEpoch && cloudConnection.getSnapshot().revision === revision) {
        // A `pending` message is still in its run's start file, so this computer keeps its own input.
        await acknowledgeInstalled(id, { serverId: host.serverId, deviceId: host.deviceId, dataEpoch, conversationId: cloudId },
          messages.filter(message => message.role === 'user' && message.runState !== 'pending').map(message => message.id));
      }
      const old = useChatStore.getState().conversationIndex[id];
      if (!old?.readOnly) return;
      const meta = zEntry(files['index.json'], cloudId);
      const entry = { ...old, ...meta, id, messageCount: messages.length };
      await updateIndexEntry(entry);
      const displayed = useChatStore.getState().conversations[id];
      const installed = displayed && mergeCloudMessages(displayed.messages, messages, terminal);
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

/** The server answers `notFound` for a conversation it no longer gives a copy of: deleted or moved since the list was read. */
function goneWhenNotFound(error: unknown): 'gone' {
  if (error instanceof CloudRpcError && error.code === RpcErrorCode.notFound) return 'gone';
  throw error;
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
async function readCopyAfterMove(id: string): Promise<void> {
  if (!dirtyCopies.has(id)) return;
  const { server } = cloudConnection.getSnapshot();
  const dataEpoch = cloudConnection.connectionClock()?.hello.dataEpoch;
  if (await refreshCloudCopy(id) === 'gone' && server && isServerStarted(server, id)) {
    await deleteCopyOfDeleted({ localId: id, cloudId: id, serverId: server.serverId, deviceId: server.deviceId, dataEpoch });
  }
}

/**
 * The server's copy of the conversation `cloudId`, read whole from one snapshot; null when that
 * snapshot expired midway, and the copy is to be read again.
 */
async function readServerCopy(host: CloudTaskDeps, cloudId: string) {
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
  return json === null ? null : methods['handoff.toCloud'].params.shape.package.shape.files.parse(JSON.parse(json));
}

async function readChunks(read: (offset: number) => Promise<{ data: string; nextOffset: number | null } | null>, limit = Infinity) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let json = '';
  let offset = 0;
  for (;;) {
    const part = await read(offset);
    if (!part) return null;
    const bytes = base64ToUint8Array(part.data);
    offset += bytes.length;
    if (!bytes.length || bytes.length > 8 * 1024 ** 2 || offset > limit || (part.nextOffset !== null && part.nextOffset !== offset)) {
      throw new Error('Invalid handoff package length');
    }
    json += decoder.decode(bytes, { stream: part.nextOffset !== null });
    if (part.nextOffset === null) return json;
  }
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
  await setReadOnly(localId, true);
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

const SERVER_COPY_ATTEMPTS = 3;

/** A move of the conversation `id` between this computer and the cloud is under way. */
function moving(id: string): boolean {
  const { outgoing, incoming, installed } = useHandoffStore.getState();
  return requests.has(id) || isConversationHandoffActive(id) || Boolean(outgoing[id] || incoming[id] || installed[id]);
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
  let files: Awaited<ReturnType<typeof readServerCopy>> | 'gone' = null;
  // A snapshot that expires midway is read again from its start, three times at most.
  for (let attempt = 0; files === null; attempt++) {
    if (attempt === SERVER_COPY_ATTEMPTS) throw new Error('The server copy kept changing while it was read');
    files = await readServerCopy(host, id).then(undefined, goneWhenNotFound);
  }
  if (files === 'gone') {
    if (!stored) return 'gone';
    // A copy written here before, whose entry never reached the sidebar, goes as well; it is
    // listed first, so a delete that leaves it is made again.
    joining();
    return await deleteCopyOfDeleted(copy) ? 'gone' : 'staying';
  }
  requirePair(host.serverId, host.deviceId);
  joining();
  await installFiles(id, files);
  const messages = projectLedger({ ledgerText: files['messages.jsonl'], snapshotText: files['stream-snapshot.json'] && JSON.stringify(files['stream-snapshot.json']) }).messages;
  const meta = zEntry(files['index.json'], id);
  if (!meta) throw new Error('The server copy does not name its conversation');
  const entry: ConversationEntry = { ...meta, id, teamId: serverTeamId(id), readOnly: true, messageCount: messages.length };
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
async function cloudTeamId(meta: Pick<ConversationEntry, 'teamId' | 'readOnly'> | undefined): Promise<string | undefined> {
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
async function arrivingTeam(host: CloudTaskDeps, teamId: string | undefined): Promise<TeamDefinition | null | undefined> {
  if (!teamId) return undefined;
  await teamsRead();
  if (getVisibleTeamById(teamId)) return undefined;
  return (await host.call('teams.get', { teamId })).team;
}

export async function handoffToCloud(conversationId: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const connection = deps();
  const host: CloudTaskDeps = {
    ...connection,
    call: async (method, params) => {
      signal?.throwIfAborted();
      return connection.call(method, params);
    },
    host: async (action, params) => {
      signal?.throwIfAborted();
      return connection.host(action, params);
    },
  };
  // A conversation in the cloud, moving or gone is refused before anything of the move is written,
  // as is one whose team stays on this computer.
  await cloudTeamId(useChatStore.getState().conversationIndex[conversationId]);
  const current = useChatStore.getState().conversationIndex[conversationId];
  if (!current || current.readOnly) throw new MoveRefusedError('unavailable', 'This conversation is unavailable for handoff');
  const token = claim(conversationId);
  const cloudId = serverConversationId(conversationId, host.serverId);
  const dispatch = beginConversationHandoff(conversationId);
  let moved = false;
  let armed: string | undefined;
  let upload: UploadRecord | undefined;
  const cancelled = new Promise<void>(resolve => cancellations.set(token, resolve));
  let boundaryAbort: Promise<void> | undefined;
  const abortBoundary = () => {
    if (useHandoffStore.getState().conversations[conversationId] === 'waitingForCloudBoundary') boundaryAbort = cancelHandoff(conversationId);
  };
  signal?.addEventListener('abort', abortBoundary, { once: true });
  try {
    state(conversationId, 'waitingForCloudBoundary');
    if (current.goal && isGoalArmed(conversationId, current.goal.id)) {
      armed = current.goal.id;
      clearGoalActivation(conversationId);
    }
    const { request } = await import('@/core/sidecar/sidecarManager');
    const permissions = await import('@/core/agent/permissionBridge');
    const item = (await listConversations(host)).items.find(item => item.id === cloudId);
    if (requests.get(conversationId) !== token) return;
    if (item && (item.location !== 'device' || item.deviceId !== host.deviceId)) throw new MoveRefusedError('moving', 'The conversation location has changed');
    const target = currentInputOrigin(conversationId);
    if (!target || target.serverId !== host.serverId || target.deviceId !== host.deviceId
      || target.conversationId !== cloudId || target.dataEpoch !== host.dataEpoch) throw new PairChangedError();
    const prior = useHandoffStore.getState().writableOn[conversationId];
    if (prior && !sameCloudOrigin(prior, target)) setWritableOn(conversationId);
    await Promise.race([dispatch.prepared, cancelled]);
    if (requests.get(conversationId) !== token) return;
    const runs = findHandoffRunSessions(conversationId);
    await Promise.all(runs.map(run => request('agent.stopAtStepBoundary', { runId: run.runId })));
    if (requests.get(conversationId) !== token) return;
    const withdrawWait = () => {
      if (requests.get(conversationId) !== token) return;
      if (permissions.getPendingCommandConfirmation()?.conversationId === conversationId ||
          permissions.getPendingFilePermission()?.conversationId === conversationId ||
          permissions.getPendingUserQuestions().some(item => item.conversationId === conversationId)) {
        for (const run of runs) run.shellAbortController.abort();
      }
    };
    const stopWatching = [permissions.subscribeToCommandConfirmation(withdrawWait), permissions.subscribeToFilePermission(withdrawWait),
      permissions.subscribeUserQuestion(withdrawWait)];
    try {
      withdrawWait();
      await Promise.race([dispatch.settled, cancelled]);
      if (requests.get(conversationId) !== token) return;
      await Promise.all(runs.map(run => run.resourceSettlement?.settlement));
    } finally {
      for (const off of stopWatching) off();
    }
    if (requests.get(conversationId) !== token) return;
    state(conversationId, 'uploading');
    await flushStreamSnapshots();
    await flushWrites();
    await flushIndex();
    const meta = (await loadIndex()).entries[conversationId];
    const { teamId: _teamId, ...unteamed } = meta;
    const teamId = await cloudTeamId(meta);
    const files = await readConversationFiles(teamId ? meta : unteamed, cloudId);
    const settings = useSettingsStore.getState();
    const permissionMode = meta.permissionMode ?? settings.permissionMode;
    const livePlan = useTaskExecutionStore.getState().getExecutionByConversationId(conversationId)?.plannedSteps;
    const history = projectLedger({ ledgerText: files['messages.jsonl'], snapshotText: files['stream-snapshot.json'] && JSON.stringify(files['stream-snapshot.json']) });
    const plan = livePlan?.length ? livePlan : history.messages.slice().reverse().find(message => message.plannedSteps?.length)?.plannedSteps ?? [];
    const base = { conversationId: cloudId, clientRequestId: token, locationRevision: item?.locationRevision ?? 0,
      origin: { deviceId: host.deviceId, ...(meta.workspacePath && { path: meta.workspacePath }) },
      package: packConversation({ formatVersion: 1, files, goal: meta.goal ? { state: meta.goal, armed: Boolean(armed) } : null,
        todos: plan, plannedSteps: plan, permissionMode }) };
    let uploadId: string | undefined;
    if (meta.workspacePath) {
      upload = (await unfinishedUploads(host)).find(record => record.handoffConversationId === conversationId && record.scan?.root === meta.workspacePath)
        ?? await host.host<UploadRecord>('upload.prepare', { serverId: host.serverId, root: meta.workspacePath, handoffConversationId: conversationId,
          task: { model: meta.model ?? settings.activeModel, permissionMode, message: 'Continue the conversation.' } });
      const result = await uploadPreparedFolder(host, upload, () => {});
      if (result.status === 'noSpace') throw new MoveNoSpaceError(result.neededBytes, result.freeBytes);
      uploadId = result.uploadId;
    }
    await cloudConnection.prepareRuns();
    signal?.throwIfAborted();
    requirePair(host.serverId, host.deviceId);
    if (!sameCloudOrigin(target, currentInputOrigin(conversationId))) throw new PairChangedError();
    const queuedInputs = queuedMessages(conversationId);
    const { dataEpoch } = target;
    const retained = (queuedInputs ?? []).map(input => ({ ...input, cloudOrigin: target }));
    const paused = isUserInputQueuePaused(conversationId) ? getQueuedInputs(conversationId)
      .filter(item => !item.isSystem && !item.cloudOrigin && canQueueInCloud(item)) : [];
    if (paused.length) {
      if (!dataEpoch) throw new Error('Missing epoch for paused inputs');
      const origin = { serverId: host.serverId, deviceId: host.deviceId, dataEpoch, conversationId: cloudId };
      await savePausedInputs(conversationId, origin, paused, token);
      setWritableOn(conversationId, origin);
      for (const item of paused) removeQueuedInput(conversationId, item.id, item);
      requirePair(host.serverId, host.deviceId);
      if (cloudConnection.connectionClock()?.hello.dataEpoch !== dataEpoch) throw new Error('The conversation changed data epoch');
    }
    const prepared = checkedCloudRequest(connection, { ...base, uploadId, package: { ...base.package, queuedInputs } });
    setQueueReadOnly(conversationId, getI18n().cloudRun.localDispatchUnavailable);
    let sent = false;
    try {
      setOutgoing(conversationId, { ...target, requestId: token, armed, queuedInputs: retained,
        locationRevision: base.locationRevision, ...(upload ? { uploadRequestId: upload.clientRequestId } : {}) });
      await setReadOnly(conversationId, true);
      signal?.throwIfAborted();
      requirePair(host.serverId, host.deviceId);
      if (!sameCloudOrigin(target, currentInputOrigin(conversationId))) throw new PairChangedError();
      const receipt = prepared.send();
      sent = true;
      await receipt;
    } catch (error) {
      if (!sent || error instanceof CloudRpcError) {
        await setReadOnly(conversationId, false);
        setOutgoing(conversationId);
        setQueueReadOnly(conversationId);
      }
      throw error;
    }
    moved = true;
    // The folder this computer sent is the one the conversation's results come back to. Noted while
    // the transfer is still recorded, so a failure here leaves it for `reconcileOutgoing`.
    if (upload) await connection.host('upload.created', { serverId: host.serverId, clientRequestId: upload.clientRequestId, conversationId: cloudId });
    await recordAcceptedTransfer(conversationId, token, retained);
    setSent(conversationId, { ...target, requestId: token, queuedInputs: retained, messageCount: history.messages.length });
    setQueueReadOnly(conversationId);
    for (const item of queuedInputs ?? []) removeQueuedInput(conversationId, item.id);
    state(conversationId, 'cloud');
    setOutgoing(conversationId);
    requests.delete(conversationId);
    await refreshCloudCopy(conversationId);
  } finally {
    signal?.removeEventListener('abort', abortBoundary);
    try {
      await boundaryAbort;
    } finally {
      dispatch.release();
      cancellations.delete(token);
      if (requests.get(conversationId) === token) requests.delete(conversationId);
      if (useHandoffStore.getState().outgoing[conversationId]) state(conversationId, 'checkingLocation');
      else if (!moved) {
        if (armed) armGoal(conversationId, armed, Date.now());
        state(conversationId, 'device');
        // The move ended here: its folder upload is no task to go on with.
        if (upload) await forgetUpload(connection, upload);
      }
    }
  }
}

export async function moveBackToThisComputer(conversationId: string): Promise<void> {
  const host = deps();
  const requestId = claim(conversationId);
  const cloudId = serverConversationId(conversationId, host.serverId);
  readingLocation.add(requestId);
  localMoveBackRequests.add(requestId);
  state(conversationId, 'waitingForDeviceBoundary');
  let sent = false;
  try {
    const listRevision = cloudConnection.getSnapshot().revision;
    const item = (await listConversations(host)).items.find(item => item.id === cloudId);
    const team = item?.location === 'cloud' ? await arrivingTeam(host, item.team?.id) : undefined;
    readingLocation.delete(requestId);
    if (requests.get(conversationId) !== requestId) return;
    if (team && !agentRegistry.getAgent(team.leader)) throw new MoveRefusedError('teamLeaderNotHere', 'The leader of the team is not on this computer');
    if (item?.location !== 'cloud') throw new MoveRefusedError('gone', 'The conversation is no longer on the server');
    const origin = currentInputOrigin(conversationId);
    const snapshot = cloudConnection.getSnapshot();
    if (snapshot.revision !== listRevision || !origin || origin.serverId !== host.serverId || origin.deviceId !== host.deviceId || origin.dataEpoch !== host.dataEpoch
      || origin.conversationId !== item.id) throw new PairChangedError();
    await bindListedEpochs(snapshot, { id: item.id, listRevision,
      listOrigin: { serverId: origin.serverId, deviceId: origin.deviceId, dataEpoch: origin.dataEpoch } });
    if (requests.get(conversationId) !== requestId) return;
    if (cloudConnection.getSnapshot().revision !== listRevision || !sameCloudOrigin(origin, currentInputOrigin(conversationId))) throw new PairChangedError();
    setIncoming(conversationId, { ...origin, requestId });
    sent = true;
    await host.call('handoff.toDevice.request', {
      conversationId: cloudId, deviceId: host.deviceId, clientRequestId: requestId, locationRevision: item.locationRevision ?? 0,
    })
      .then(undefined, (error: unknown) => {
        if (error instanceof CloudRpcError) {
          setIncoming(conversationId);
          sent = false;
        }
        throw error;
      });
  } finally {
    readingLocation.delete(requestId);
    if (!sent) localMoveBackRequests.delete(requestId);
    if (!sent && requests.get(conversationId) === requestId) {
      requests.delete(conversationId);
      state(conversationId, 'cloud');
    }
  }
}

export async function cancelHandoff(conversationId: string): Promise<void> {
  const phase = useHandoffStore.getState().conversations[conversationId];
  if (phase === 'waitingForCloudBoundary') {
    const token = requests.get(conversationId);
    if (!token) return;
    requests.delete(conversationId);
    try {
      const { request } = await import('@/core/sidecar/sidecarManager');
      await Promise.all(findHandoffRunSessions(conversationId).map(run => request('agent.cancelStopAtStepBoundary', { runId: run.runId })));
    } finally {
      cancellations.get(token)?.();
    }
  } else if (phase === 'waitingForDeviceBoundary') {
    const token = requests.get(conversationId);
    if (!token) return;
    const move = useHandoffStore.getState().incoming[conversationId];
    requests.delete(conversationId);
    setIncoming(conversationId);
    localMoveBackRequests.delete(token);
    state(conversationId, 'cloud');
    // The transfer was asked for on the data its record names; other data holds none to cancel.
    if (!readingLocation.has(token) && move.dataEpoch) {
      const line = { serverId: move.serverId, deviceId: move.deviceId, dataEpoch: move.dataEpoch };
      await cloudConnection.on(line).call('handoff.cancel', {
        conversationId: serverConversationId(conversationId, move.serverId), requestId: token, clientRequestId: crypto.randomUUID(),
      });
    }
    await readCopyAfterMove(conversationId);
  }
}

export function finishMoveBack(id: string, chosenFolder?: string): Promise<void> {
  const existing = writing.get(id);
  if (existing) return existing;
  const work = installMoveBack(id, chosenFolder).finally(() => writing.delete(id));
  writing.set(id, work);
  return work;
}

async function installMoveBack(id: string, chosenFolder?: string): Promise<void> {
  const host = deps();
  const ready = readyPackages.get(id);
  if (!ready || !matchesIncomingHandoff(ready, host)) throw new Error('This move is no longer pending');
  const installed = useHandoffStore.getState().installed[id];
  if (installed?.requestId === ready.requestId) return completeInstalled(id, installed);
  const cloudId = serverConversationId(id, host.serverId);
  const packet = packConversation(ready.package);
  const files = packet.files;
  const meta = zEntry(files['index.json'], cloudId);
  if (!meta) throw new Error('The conversation package has no matching index entry');
  const history = projectLedger({ ledgerText: files['messages.jsonl'], snapshotText: files['stream-snapshot.json'] && JSON.stringify(files['stream-snapshot.json']) });
  if (history.corruptCount) throw new Error('Invalid conversation ledger');
  const goal = packet.goal ? sanitizeGoalState(packet.goal.state) : undefined;
  if (packet.goal && !goal) throw new Error('Invalid conversation goal');
  const old = useChatStore.getState().conversationIndex[id];
  // The changed files go to the folder picked in 「选择存放位置」, else the one the main process
  // keeps for the conversation (the folder it was sent from), else the conversation's folder.
  const kept = ready.changes.length && !chosenFolder
    ? await host.host<string | null>('writeBack.folder', { serverId: host.serverId, conversationId: cloudId })
    : null;
  const root = chosenFolder ?? kept ?? old?.workspacePath;
  const details = installedDetails.parse({ files, dataEpoch: host.dataEpoch, team: await arrivingTeam(host, packagedTeamId(files['index.json'], cloudId)),
    workspacePath: root, permissionMode: packet.permissionMode, goal: packet.goal,
    plannedSteps: packet.plannedSteps, queuedInputs: packet.queuedInputs ?? [],
    armed: packet.goal?.armed && goal ? { goalId: goal.id, roundsStarted: goal.roundsStarted } : undefined });
  state(id, 'writingBack');
  if (ready.changes.length) {
    // The write-back is a turn of this conversation, which the server names `cloudId`.
    const recorder = { ...turnRecorder, conversationOf: () => id };
    const result = root
      ? await writeBack({ ...host, recorder, join: (folder, relative) => folder.replace(/[/\\]$/, '') + '/' + relative }, cloudId, root)
      : { status: 'needsFolder' as const, conversationId: cloudId };
    showWriteBackInConversation(id, result);
    if (result.status === 'needsFolder') { state(id, 'needsFolder'); return; }
  }
  await refreshing.get(id);
  await fs.atomicWriteText(await installedDetailsPath(id), JSON.stringify(details));
  const move: InstalledMove = { requestId: ready.requestId, completeId: crypto.randomUUID(), serverId: host.serverId,
    deviceId: host.deviceId, conversationId: cloudId, dataEpoch: details.dataEpoch };
  useHandoffStore.setState(s => ({ installed: { ...s.installed, [id]: move } }));
  await completeInstalled(id, move);
}

/** The move back of `id` is done on the server's side: the steps of this computer are left. */
function markMovedBack(id: string, move: InstalledMove): InstalledMove {
  const done = { ...move, completed: true };
  useHandoffStore.setState(s => ({ installed: { ...s.installed, [id]: done } }));
  setSent(id);
  // Back on this computer: a cloud task sent from it is a conversation of this computer again.
  useCloudTaskStore.getState().unlink(id);
  return done;
}

/** The move back `move` of `id` did not happen: its package goes, and the conversation stays a copy of the cloud. */
async function dropInstalled(id: string, move: InstalledMove): Promise<void> {
  requests.delete(id);
  readyPackages.delete(id);
  localMoveBackRequests.delete(move.requestId);
  setIncoming(id);
  const remaining = { ...useHandoffStore.getState().installed };
  delete remaining[id];
  useHandoffStore.setState({ installed: remaining });
  state(id, 'cloud');
  await fs.remove(await installedDetailsPath(id));
  await readCopyAfterMove(id);
}

async function completeInstalled(id: string, move: InstalledMove) {
  const paired = cloudConnection.getSnapshot().server;
  // A completed move has only steps of this computer left, whatever server it came from.
  if (!move.completed && (move.serverId !== paired?.serverId || move.deviceId !== paired.deviceId)) {
    throw new Error('The installed package belongs to another server or computer');
  }
  const cloudId = move.conversationId ?? serverConversationId(id, move.serverId);
  const detailsPath = await installedDetailsPath(id);
  const details = installedDetails.parse(JSON.parse(await fs.readTextFile(detailsPath)));
  const epoch = details.dataEpoch;
  if (move.dataEpoch && move.dataEpoch !== epoch) throw new Error('The installed package belongs to another data epoch');
  const origin = epoch ? { serverId: move.serverId, deviceId: move.deviceId, dataEpoch: epoch, conversationId: cloudId } : undefined;
  if (!move.completed) {
    if (epoch !== cloudConnection.connectionClock()?.hello.dataEpoch) throw new Error('The installed package belongs to another data epoch');
    if (!origin || !sameCloudOrigin(origin, currentInputOrigin(id))) throw new PairChangedError();
    const result = await deps().call('handoff.toDevice.complete', { conversationId: cloudId, requestId: move.requestId, clientRequestId: move.completeId })
      .then(undefined, (error: unknown) => {
        if (error instanceof CloudRpcError && error.code === RpcErrorCode.diskFull) { showCloudDiskFull(); return { state: 'diskFull' }; }
        throw error;
      });
    if ('state' in result) {
      await dropInstalled(id, move);
      return;
    }
    markMovedBack(id, move);
  }
  const old = (await loadIndex()).entries[id];
  let entry = { ...old, readOnly: false };
  if (!move.filesInstalled) {
    const meta = zEntry(details.files['index.json'], cloudId);
    const teamId = details.team === undefined ? packagedTeamId(details.files['index.json'], cloudId)
      : details.team ? await addServedTeam(details.team) : undefined;
    await installFiles(id, details.files);
    entry = { ...old, ...meta, id, teamId, readOnly: false, permissionMode: details.permissionMode, workspacePath: details.workspacePath,
      goal: details.goal ? sanitizeGoalState(details.goal.state) : undefined, model: meta.model ?? old?.model };
  }
  const messages = await loadMessages(id, { strictRead: true });
  entry.messageCount = messages.length;
  await updateIndexEntry(entry);
  await flushIndex();
  if (!move.filesInstalled) useHandoffStore.setState(s => ({ installed: { ...s.installed, [id]: { ...s.installed[id], filesInstalled: true } } }));
  const saved = new Set(messages.filter(message => message.role === 'user').map(message => message.id));
  if (origin) {
    const stopped = getQueuedInputs(id).filter(input => sameCloudOrigin(origin, input.cloudOrigin));
    await savePausedInputs(id, origin, stopped, move.requestId, [...saved], details.queuedInputs.map(input => input.id));
  }
  const priorInputs = await transferredInputs(id, details.queuedInputs.map(input => input.id));
  const ended = (messageId: string) => {
    if (saved.has(messageId) || saved.has('steer-' + messageId)) return true;
    const row = priorInputs.get(messageId);
    return row && (row.state === 'ended' || row.state === 'running' || row.record.fact === 'finished'
      || !origin || !row.dataEpoch || !sameCloudOrigin(origin, { ...row, dataEpoch: row.dataEpoch }));
  };
  const ownsInputs = () => !!origin && sameCloudOrigin(origin, currentInputOrigin(id));
  if (ownsInputs()) {
    setWritableOn(id, origin);
    allowConversationMirror(move.serverId, move.deviceId, cloudId);
  } else {
    setWritableOn(id);
    if (details.queuedInputs.length) stopHandoffContinuation(id, 0);
  }
  useChatStore.setState(s => {
    s.conversationIndex[id] = entry;
    s.conversations[id] = { ...entry, messages, status: 'idle' };
  });
  if (!messages.some(message => message.id === move.requestId)) {
    useChatStore.getState().addMessage(id, { id: move.requestId, timestamp: Date.now(), role: 'system', content: getI18n().cloudRun.movedToDevice, plannedSteps: details.plannedSteps });
    await flushWrites();
  }
  const initiatedBy = localMoveBackRequests.has(move.requestId) ? 'user' : 'automation';
  const markDispatching = (index: number) => {
    useHandoffStore.setState(s => ({ installed: { ...s.installed, [id]: { ...s.installed[id], dispatchingIndex: index } } }));
  };
  const remainingFrom = () => useHandoffStore.getState().installed[id]?.remainingFrom;
  // A paused desktop queue can belong to an earlier stop. The installed ledger keeps the
  // current cloud run's user row unfinished even when a step follows it.
  if (remainingFrom() === undefined && isUserInputQueuePaused(id) && !details.armed && !details.queuedInputs.length
    && !UNFINISHED_RUN_STATES.has(latestRunRow(messages)?.runState)) stopHandoffContinuation(id);
  async function canContinueTurn(handoffMessageId: string, index: number): Promise<boolean> {
    const prior = messages.find(message => message.id === handoffMessageId);
    const pending = prior?.runId === handoffMessageId && (prior.runState === 'pending' ||
      (prior.runState === 'interrupted' && prior.runInterruptCause === 'app_exit'));
    const mayHaveRun = move.dispatchingIndex !== undefined && index <= move.dispatchingIndex;
    if (prior && ACTIVE_RUN_STATES.has(prior.runState) && mayHaveRun) {
      useChatStore.getState().updateUserMessageRun(id, handoffMessageId, { state: 'interrupted', interruptCause: 'app_exit' });
      await flushWrites();
    }
    return !mayHaveRun && (!prior || pending);
  }
  async function continueTurn(text: string, handoffMessageId: string, index: number, hiddenHandoffMessage = false) {
    if (!await canContinueTurn(handoffMessageId, index)) {
      const prior = messages.find(message => message.id === handoffMessageId);
      if (prior?.runState === 'interrupted' && !prior.runInterruptCause) stopHandoffContinuation(id, index + 1);
      return;
    }
    if (remainingFrom() !== undefined) return;
    if (index < details.queuedInputs.length && !ownsInputs()) {
      stopHandoffContinuation(id, index);
      return;
    }
    const result = await runAgentLoopDispatched(id, text, { handoffMessageId, loopId: handoffMessageId, hiddenHandoffMessage, initiatedBy, requireNewRun: true,
      handoffHasMoreInputs: index < details.queuedInputs.length, onHandoffDispatchReady: () => markDispatching(index) });
    if (result.reason === 'error' && !result.messageTaken) throw new Error(result.error);
    if (result.reason === 'aborted') stopHandoffContinuation(id, index + 1);
    await flushWrites();
  }
  for (const [index, input] of details.queuedInputs.entries()) {
    if (remainingFrom() !== undefined) break;
    if (ended(input.id)) continue;
    const prior = priorInputs.get(input.id);
    if (input.mayHaveRun || input.paused || !ownsInputs() || (prior && (!prior.accepted || prior.record.fact !== 'never'))) {
      stopHandoffContinuation(id, index);
      break;
    }
    if (!prior && origin) await recordAcceptedTransfer(id, move.requestId, [{ ...input, cloudOrigin: origin }]);
    await continueTurn(input.text, `handoff-${move.requestId}-${index}`, index);
    if (origin && remainingFrom() !== index) await acknowledgeInstalled(id, origin, [input.id]);
  }
  const continuationId = `handoff-${move.requestId}-continue`;
  const continuationIndex = details.queuedInputs.length;
  const remainingIndex = remainingFrom();
  if (remainingIndex !== undefined) {
    const held = details.queuedInputs.slice(remainingIndex).filter(input => !ended(input.id));
    if (held.length) {
      if (!origin) throw new Error('Missing input origin in the installed package');
      await savePausedInputs(id, origin, held, move.requestId);
    }
  } else if (details.armed) {
    const { goalId, roundsStarted } = details.armed;
    const goal = useChatStore.getState().conversationIndex[id]?.goal;
    if (await canContinueTurn(continuationId, continuationIndex) && remainingFrom() === undefined) {
      armGoal(id, goalId, Date.now());
      await startNextRound(id, { handoffMessageId: continuationId, loopId: continuationId, initiatedBy,
        roundAlreadyCounted: goal?.id === goalId && goal.roundsStarted > roundsStarted,
        onHandoffDispatchReady: () => markDispatching(continuationIndex) });
      await flushWrites();
      await flushIndex();
    } else if (remainingFrom() === undefined && goal?.id === goalId && goal.phase === 'active' && !isGoalArmed(id, goalId)
      && messages.some(message => message.id === continuationId && message.runState === 'completed'
        && message.goalRound?.goalId === goalId && message.goalRound.round === goal.roundsStarted)) {
      armGoal(id, goalId, Date.now());
      kickGoalDriver(id);
    }
  } else {
    await continueTurn('The conversation has moved to this computer. Continue from the last completed step.', continuationId, continuationIndex, true);
  }
  requests.delete(id);
  readyPackages.delete(id);
  localMoveBackRequests.delete(move.requestId);
  setIncoming(id);
  const remaining = { ...useHandoffStore.getState().installed };
  delete remaining[id];
  useHandoffStore.setState({ installed: remaining });
  state(id, 'device');
  await fs.remove(detailsPath);
}

async function installedDetailsPath(id: string): Promise<string> {
  return join(createConversationPaths(await appDataDir()).conversationDir(id), 'handoff-install.json');
}

async function installFiles(id: string, files: Pick<Ready['package']['files'], 'messages.jsonl' | 'checkpoint.json' | 'stream-snapshot.json'>) {
  const paths = createConversationPaths(await appDataDir());
  const directory = paths.conversationDir(id);
  await releaseConversationWriter(id);
  await fs.mkdir(directory, { recursive: true });
  for (const name of ['messages.jsonl', 'checkpoint.json', 'stream-snapshot.json'] as const) {
    const file = await join(directory, name);
    const value = files[name];
    if (value !== null) await fs.atomicWriteText(file, typeof value === 'string' ? value : JSON.stringify(value));
    else if (await fs.exists(file)) await fs.remove(file);
  }
}

function zEntry(index: Record<string, unknown>, id: string) {
  return z.object({ entries: z.record(z.string(), z.object({ id: z.literal(id), title: z.string(), createdAt: z.int().nonnegative(),
    updatedAt: z.int().nonnegative(), lastUserMessageAt: z.int().nonnegative().nullable().optional(), totalCost: z.number().nonnegative().optional(),
    model: methods['tasks.create'].params.shape.model.optional(),
    permissionMode: methods['tasks.create'].params.shape.permissionMode.optional() })) }).parse(index).entries[id];
}

/** The team the server names for its conversation `id` in a package. */
function packagedTeamId(index: Record<string, unknown>, id: string): string | undefined {
  return z.object({ entries: z.record(z.string(), z.object({ teamId: z.string().optional() })) }).parse(index).entries[id]?.teamId;
}

interface HandoffIdentity {
  conversationId: string; requestId: string; deviceId: string;
}

/** Whether the move of the server's conversation `conversationId` is one this computer asked for. */
function matchesIncomingHandoff({ conversationId, requestId, deviceId }: HandoffIdentity, host: CloudTaskDeps): boolean {
  const move = useHandoffStore.getState().incoming[localConversationId(conversationId, host.serverId)];
  return move?.requestId === requestId && move.serverId === host.serverId && move.deviceId === host.deviceId && deviceId === host.deviceId
    && (!move.conversationId || move.conversationId === conversationId) && (!move.dataEpoch || move.dataEpoch === host.dataEpoch);
}

export async function authorizeIncomingHandoff(identity: HandoffIdentity): Promise<boolean> {
  const host = deps();
  if (matchesIncomingHandoff(identity, host)) return true;
  const { conversationId, requestId, deviceId } = identity;
  logger.warn('Rejected an unrequested move to this computer', {
    conversationId: conversationId.slice(0, 128), requestId: requestId.slice(0, 128), deviceId: deviceId.slice(0, 128),
  });
  await host.call('handoff.cancel', { conversationId, requestId, clientRequestId: crypto.randomUUID() });
  return false;
}

export async function receiveHandoffReady(value: unknown) {
  const ready = events['handoff.ready'].parse(value);
  if (!await authorizeIncomingHandoff(ready)) return;
  const id = localConversationId(ready.conversationId, deps().serverId);
  requests.set(id, ready.requestId);
  readyPackages.set(id, ready);
  return finishMoveBack(id);
}

function resumeInstallation(id: string, move: InstalledMove): Promise<void> {
  const existing = writing.get(id);
  if (existing) return existing;
  const work = completeInstalled(id, move).finally(() => writing.delete(id));
  writing.set(id, work);
  return work;
}

/**
 * Settles the moves of a server this computer is no longer paired with (`settleOtherServers`) and
 * goes on with the moves back whose server side is done: what is left are steps of this computer.
 */
export async function resumeCompletedHandoffs() {
  const paired = cloudConnection.getSnapshot().server;
  if (paired) await settleOtherServers(paired.serverId);
  await Promise.all(Object.entries(useHandoffStore.getState().installed)
    .filter(([, move]) => move.completed)
    .map(([id, move]) => resumeInstallation(id, move)));
}

/**
 * Settles the moves recorded under a server this computer is no longer paired with, which no
 * server settles and which keep their conversation from moving again (`claim`). The server paired
 * now never held such a conversation from this computer: a transfer to the cloud ends with the
 * conversation written here again and the inputs it held still queued (`keepHere`), and a move
 * back whose package is here ends with the package installed and the conversation written here.
 * The server it came from may still run the conversation: its queued inputs wait in the queue for
 * the person to send them, and nothing runs by itself, neither its goal nor a continuation
 * (`remainingFrom` 0).
 */
function settleOtherServers(serverId: string): Promise<void[]> {
  const { outgoing, installed } = useHandoffStore.getState();
  for (const [id, move] of Object.entries(installed)) {
    if (move.serverId !== serverId && !move.completed) markMovedBack(id, { ...move, remainingFrom: 0 });
  }
  return Promise.all(Object.entries(outgoing).filter(([, move]) => move.serverId !== serverId).map(([id, move]) => keepHere(id, move)));
}

/** Transfers to the cloud `keepHere` is ending, by request id: one ends once. */
const keeping = new Map<string, Promise<void>>();

/**
 * The transfer `move` of `id` to the cloud did not happen: the conversation is written here
 * again, with the inputs it held queued and its goal armed as before. The record of the transfer
 * goes last, so a computer that stops midway ends it again at the next start.
 */
function keepHere(id: string, move: OutgoingMove): Promise<void> {
  const existing = keeping.get(move.requestId);
  if (existing) return existing;
  const work = (async () => {
    const saved = useChatStore.getState().conversations[id]?.readOnly ? await loadMessages(id, { strictRead: true }) : undefined;
    await setReadOnly(id, false, saved);
    if (move.armed) armGoal(id, move.armed, Date.now());
    state(id, 'device');
    if (move.queuedInputs.length) {
      await recoverTransfer(id, move, saved ?? await loadMessages(id, { strictRead: true }));
      setWritableOn(id);
      setQueueReadOnly(id);
      for (const item of move.queuedInputs) removeQueuedInput(id, item.id);
    }
    finishUnreceived(id, move, true);
  })().finally(() => keeping.delete(move.requestId));
  keeping.set(move.requestId, work);
  return work;
}

/**
 * Settles the moves back to this computer recorded under an earlier pairing with the paired
 * server, which `handoff.toDevice.complete` no longer answers for: the server moves a conversation
 * only to the device that asks under the current pairing. The server's list decides: a
 * conversation it shows on this computer, under the earlier pairing or the current one, did move
 * back, and its package is installed; any other did not, and the package goes (`dropInstalled`).
 */
async function settleEarlierInstalls(host: CloudTaskDeps): Promise<void> {
  const earlier = Object.entries(useHandoffStore.getState().installed)
    .filter(([, move]) => move.serverId === host.serverId && move.deviceId !== host.deviceId && !move.completed);
  if (!earlier.length) return;
  const { items } = await listConversations(host);
  requirePair(host.serverId, host.deviceId);
  for (const [id, move] of earlier) {
    if (useHandoffStore.getState().installed[id]?.requestId !== move.requestId) continue;
    const item = items.find(entry => entry.id === serverConversationId(id, host.serverId));
    if (item?.location === 'device' && (item.deviceId === move.deviceId || item.deviceId === host.deviceId)) {
      // The server keeps showing the conversation on the earlier pairing: the take-back of later
      // connections counts that place as this computer's (`takeBack`).
      if (item.deviceId === move.deviceId) setEarlierPairing(id, host.serverId, move.deviceId);
      await resumeInstallation(id, markMovedBack(id, move));
    } else {
      await dropInstalled(id, move);
    }
  }
}

export async function resumePendingHandoffs(): Promise<void> {
  const completed = resumeCompletedHandoffs();
  if (cloudConnection.getSnapshot().status !== 'connected') return completed;
  const host = deps();
  const hasOutgoing = Object.values(useHandoffStore.getState().outgoing).some(move => move.serverId === host.serverId);
  const outgoing = hasOutgoing ? reconcileOutgoing(host) : undefined;
  // The conversations whose place was settled are taken back even when another step failed; the
  // failures are reported after that.
  const [done, settled, pending, earlier] = await Promise.allSettled([completed, outgoing, recoverPending(host, hasOutgoing), settleEarlierInstalls(host)]);
  const failures = [done, settled, pending, earlier].flatMap((result) => result.status === 'rejected' ? [result.reason as unknown] : []);
  if (pending.status === 'fulfilled') failures.push(...pending.value.failures);
  const unreceived = new Map([
    ...(settled.status === 'fulfilled' ? settled.value ?? [] : []),
    ...(pending.status === 'fulfilled' ? pending.value.unreceived ?? [] : []),
  ]);
  await takeBackHeld(host, unreceived);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Resuming moves between this computer and the cloud failed');
}

type ListedConversation = z.output<typeof methods['conversations.list']['result']>['items'][number];
type ConversationEntry = Awaited<ReturnType<typeof loadIndex>>['entries'][string];
/** What a transfer to the cloud took from the conversation: its queued inputs, its message count and its armed goal. */
type TakenAway = SentMove & { armed?: string };

/** Reconcile the original identities, including ended and uncertain rows, before releasing the transfer. */
async function recoverTransfer(id: string, move: IncomingMove & Pick<OutgoingMove, 'queuedInputs'>,
  messages: Awaited<ReturnType<typeof loadMessages>>) {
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

/** The wait before a server that asked to send a take-back again later gets it; each further wait doubles, up to an hour. */
export const TAKE_BACK_RETRY_MS = 30_000;
const TAKE_BACK_RETRY_LIMIT_MS = 60 * 60_000;
let takeBackRetry: ReturnType<typeof setTimeout> | undefined;
/** The server is busy with the conversation (still starting, stopping its cloud run, or in maintenance) and takes the request later. */
const busy = (error: unknown) => error instanceof CloudRpcError
  && (error.code === RpcErrorCode.requestConflict || error.code === RpcErrorCode.conversationBusy || error.code === RpcErrorCode.maintenance);
/** The server refused the step because the conversation's place differs from the list the computer read. */
const refused = (error: unknown) => error instanceof CloudRpcError && error.code === RpcErrorCode.invalidParams;
const listConversations = (host: CloudTaskDeps) =>
  host.call('conversations.list', listParams(host.serverId, cloudConnection.connectionClock()?.hello.dataEpoch));

/**
 * Each conversation this computer holds (a copy it can write, a transfer to the cloud it sent, or
 * one the server never received) by where the server shows it. The computer writes a conversation
 * only once the server confirms it under its current `dataEpoch`: it shows the conversation here,
 * or the computer took it back with `handoff.reclaim`, or the computer's mirror made it there again;
 * the mirror goes first. A conversation that fails waits for the next connection and the others go
 * on; one the server asks to send again later is taken back again in this connection, after
 * `TAKE_BACK_RETRY_MS`, and a connection that ends or a pairing that changes during that pass
 * leaves it to the next connection. A diskFull answer to the mirror leaves the copy as it is,
 * for a later connection. Then the conversations the restored backup shows here that this computer
 * holds no copy to write of go back to the cloud. The epoch and the deletion cursor are recorded
 * once every conversation is handled, unless the copy of a deleted conversation is still here
 * (kept, or left to a delete of this computer under way): the next list then names its deletion
 * again. `only` limits a pass that sends take-backs again to those conversations.
 */
async function takeBackHeld(host: CloudTaskDeps, unreceived: Map<string, OutgoingMove>, only?: ReadonlySet<string>, delay = TAKE_BACK_RETRY_MS): Promise<void> {
  if (!only) {
    clearTimeout(takeBackRetry);
    takeBackRetry = undefined;
  }
  const epoch = cloudConnection.connectionClock()?.hello.dataEpoch;
  const { entries } = await loadIndex();
  // A pass that sends take-backs again reads every deletion: its conversations were not decided before.
  const params: { deletedSince?: number } = only ? {} : listParams(host.serverId, epoch);
  const { items, deletedIds, deletedCursor } = await host.call('conversations.list', params);
  requirePair(host.serverId, host.deviceId);
  // Keyed by this computer's id: the server names a cloud task sent from here by its own id.
  const listed = new Map(items.map(item => [localConversationId(item.id, host.serverId), item]));
  const deleted = new Set(deletedIds.map(id => localConversationId(id, host.serverId)));
  const sentHere = Object.entries(useHandoffStore.getState().sent)
    .filter(([, move]) => move.serverId === host.serverId && move.deviceId === host.deviceId).map(([id]) => id);
  const held = new Set([...Object.values(entries).filter(holdsWritableCopy).map(meta => meta.id), ...sentHere, ...unreceived.keys()]);
  const again = new Set<string>();
  // A copy of a deleted conversation that is still here after its pass keeps the cursor where it
  // was, so the next list names the deletion again.
  let copyLeft = false;
  for (const id of held) {
    const { outgoing, incoming, installed } = useHandoffStore.getState();
    if ((only && !only.has(id)) || requests.has(id) || (outgoing[id] && !unreceived.has(id)) || incoming[id] || installed[id]) continue;
    // A transfer of an earlier pairing that the server says did not happen is written here
    // again, unless the conversation was deleted meanwhile (`takeBack` deletes its copy).
    const move = unreceived.get(id);
    const earlier = move !== undefined && move.deviceId !== host.deviceId && !deleted.has(id) ? move : undefined;
    const step = earlier ? keepHere(id, earlier).then(() => false)
      : takeBack(host, id, listed.get(id), deleted.has(id), move, params.deletedSince === undefined, epoch);
    const left = await step.then(undefined, (error: unknown) => {
      if (busy(error)) again.add(id);
      else logger.warn('A held conversation waits for the next connection', { conversationId: id, error: failureText(error) });
      return false;
    });
    if (left) copyLeft = true;
    requirePair(host.serverId, host.deviceId);
  }
  if (!only) await releaseUnheld(host, items, held);
  if (epoch !== undefined && !copyLeft) useHandoffStore.setState(({ epochs }) => ({ epochs: { ...epochs, [host.serverId]: { dataEpoch: epoch, deletedCursor } } }));
  if (!again.size) return;
  const { revision } = cloudConnection.getSnapshot();
  takeBackRetry = setTimeout(() => {
    takeBackRetry = undefined;
    const snapshot = cloudConnection.getSnapshot();
    // A new connection takes back everything it holds by itself.
    if (snapshot.status !== 'connected' || snapshot.revision !== revision) return;
    void takeBackHeld(host, unreceived, again, Math.min(delay * 2, TAKE_BACK_RETRY_LIMIT_MS)).then(undefined, (error: unknown) => {
      // The connection ended or the computer was unpaired during the pass: the next connection takes these conversations back.
      if (!isConnectionLoss(error) && !(error instanceof PairChangedError)) throw error;
      logger.warn('Held conversations wait for the next connection', { conversationIds: [...again], error: failureText(error) });
    });
  }, delay);
}

/**
 * Gives back to the cloud each conversation the restored backup shows on this computer that it
 * holds no copy to write of and no transfer for: any computer can then move it back from there.
 */
async function releaseUnheld(host: CloudTaskDeps, items: ListedConversation[], held: ReadonlySet<string>) {
  for (const item of items) {
    const { outgoing, incoming, installed } = useHandoffStore.getState();
    const id = localConversationId(item.id, host.serverId);
    if (item.location !== 'device' || item.deviceId !== host.deviceId || item.locationCurrent || held.has(id) ||
        requests.has(id) || outgoing[id] || incoming[id] || installed[id]) continue;
    await host.call('handoff.release', { conversationId: item.id, clientRequestId: host.newRequestId() }).then(undefined, (error: unknown) => {
      logger.warn('A conversation waits for the next connection to go back to the cloud', { conversationId: item.id, error: failureText(error) });
    });
    requirePair(host.serverId, host.deviceId);
  }
}

/** The conversation's place changed after the list the computer read: a new list decides it, once. */
async function takeBackListedAgain(host: CloudTaskDeps, id: string, unreceived: OutgoingMove | undefined): Promise<boolean> {
  const epoch = cloudConnection.connectionClock()?.hello.dataEpoch;
  const { items, deletedIds } = await host.call('conversations.list', {});
  requirePair(host.serverId, host.deviceId);
  const cloudId = serverConversationId(id, host.serverId);
  return takeBack(host, id, items.find(item => item.id === cloudId), deletedIds.includes(cloudId), unreceived, true, epoch, true);
}

/**
 * `complete`: the list named every deletion the server keeps, so a conversation it leaves out is
 * one the server does not hold. `epoch`: the server's `dataEpoch` the list was read under.
 * `listedAgain`: the list was read again after a refusal. Resolves whether the server deleted the
 * conversation and its copy is still here: kept, or left to a delete of this computer under way.
 */
async function takeBack(host: CloudTaskDeps, id: string, item: ListedConversation | undefined, deleted: boolean,
    unreceived: OutgoingMove | undefined, complete: boolean, epoch: string | undefined, listedAgain = false): Promise<boolean> {
  const meta: ConversationEntry | undefined = (await loadIndex()).entries[id];
  const writable = useHandoffStore.getState().writableOn[id];
  if (writable && !sameCloudOrigin(writable, currentInputOrigin(id))) setWritableOn(id);
  const sent = useHandoffStore.getState().sent[id];
  const taken: TakenAway | undefined = unreceived && meta ? { ...unreceived, messageCount: meta.messageCount ?? 0 }
    : sent?.serverId === host.serverId && sent.deviceId === host.deviceId ? sent : undefined;
  const readOnly = async () => {
    if (meta && !meta.readOnly) {
      await keepLocalCopyIfAhead(host, id, meta);
      await setReadOnly(id, true);
    }
    state(id, 'cloud');
    if (unreceived) finishUnreceived(id, unreceived, false);
  };
  if (deleted || !meta) {
    // The server deleted a conversation this computer sent to the cloud: its copy here goes too,
    // by the rule of `deleteCopyOfDeleted`, which reads the copy's entry itself. A move whose
    // answer never arrived counts: only a conversation in the cloud is deleted by another device,
    // and a delete of this computer takes the entry here with it.
    const copyOfDeleted = deleted && (unreceived !== undefined || (sent?.serverId === host.serverId && sent.deviceId === host.deviceId));
    const cloudId = serverConversationId(id, host.serverId);
    // A delete of this computer that is under way does what is left here itself: it stops the
    // background commands of the conversation before it deletes it, and keeps what it needs for that.
    if (deleted && confirmDeletionUnderWay(cloudId, host.serverId)) return true;
    // A copy that stays (its background commands cannot be stopped) keeps its record for the next list.
    const copy = { localId: id, cloudId, serverId: host.serverId, deviceId: host.deviceId, dataEpoch: epoch };
    if (copyOfDeleted && !await deleteCopyOfDeleted(copy)) return true;
    setSent(id);
    if (unreceived) finishUnreceived(id, unreceived, false);
    return false;
  }
  if (!item) {
    // The server restored a backup taken before the conversation reached it: a conversation this
    // computer sent there, or one it can write and mirrored there, comes back here once its mirror
    // makes it on the server again. A list without the deletions read earlier cannot tell a
    // conversation the server never held from one it deleted.
    if (taken || (complete && !meta.readOnly && mirrorAllowed(host.serverId, host.deviceId, serverConversationId(id, host.serverId)))) {
      return continueHere(host, id, meta, taken, unreceived, listedAgain, epoch);
    }
    return false;
  }
  // A place on an earlier pairing of this computer is this computer's; one elsewhere ends that note.
  const earlier = item.location === 'device' && shownUnderEarlierPairing(id, host.serverId, item.deviceId);
  if (!earlier && useHandoffStore.getState().earlierPairings[id]?.serverId === host.serverId) setEarlierPairing(id, host.serverId);
  const here = item.location === 'device' && (item.deviceId === host.deviceId || earlier);
  if (item.locationCurrent) {
    if (here) {
      // A read-only copy the server shows here: a take-back whose answer never arrived, or a
      // transfer the server never received.
      if (meta.readOnly || unreceived) return continueHere(host, id, meta, taken, unreceived, listedAgain, epoch);
      if (!earlier && epoch && epoch === cloudConnection.connectionClock()?.hello.dataEpoch) {
        setWritableOn(id, { serverId: host.serverId, deviceId: host.deviceId, dataEpoch: epoch, conversationId: item.id });
      }
      setSent(id);
      return false;
    }
    await readOnly();
    if (item.location === 'device') setSent(id);
    return false;
  }
  // The place comes from the backup the server restored.
  const result = await host.call('handoff.reclaim', { conversationId: serverConversationId(id, host.serverId), clientRequestId: host.newRequestId() }).then(answer => answer, (error: unknown) => {
    if (listedAgain || !refused(error)) throw error;
    return undefined;
  });
  requirePair(host.serverId, host.deviceId);
  if (!result) return takeBackListedAgain(host, id, unreceived);
  if (!('state' in result)) return continueHere(host, id, meta, taken, unreceived, listedAgain, epoch);
  await readOnly();
  return false;
}

/**
 * The transfer the server never received ends: the conversation's queue takes inputs again, and a
 * conversation that stays read-only drops the inputs the transfer held, as an accepted one does.
 */
function finishUnreceived(id: string, move: OutgoingMove, writable: boolean) {
  setQueueReadOnly(id);
  if (!writable) for (const input of move.queuedInputs) removeQueuedInput(id, input.id);
  setOutgoing(id);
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
 * Preserves local messages that the server does not hold by saving this computer's writable copy
 * as a new local conversation before the original conversation becomes read-only.
 */
async function keepLocalCopyIfAhead(host: CloudTaskDeps, id: string, meta: ConversationEntry): Promise<void> {
  await flushStreamSnapshots();
  await flushWrites();
  const localMessages = await loadMessages(id, { strictRead: true });
  requirePair(host.serverId, host.deviceId);
  if (!localMessages.length) return;
  const serverMessages = await readServerMessages(host, serverConversationId(id, host.serverId));
  if (!missingFrom(localMessages, serverMessages).length) return;
  const files = await readConversationFiles(meta);
  requirePair(host.serverId, host.deviceId);
  const copyId = crypto.randomUUID();
  const title = format(getI18n().cloudRun.localCopyTitle, { title: meta.title });
  // The copy is a plain local conversation: the original keeps its schedule, trigger, IM channel and goal.
  const { imChannelId: _im, imPlatform: _platform, scheduledTaskId: _schedule, triggerId: _trigger, goal: _goal, ...kept } = meta;
  const entry: ConversationEntry = { ...kept, id: copyId, title, readOnly: false, messageCount: localMessages.length };
  await installFiles(copyId, files);
  await updateIndexEntry(entry);
  await flushIndex();
  useChatStore.setState(s => {
    s.conversationIndex[copyId] = entry;
    s.conversations[copyId] = { ...entry, messages: localMessages, status: 'idle' };
  });
}

/**
 * The computer writes the conversation again once the server holds it here: the mirror sends the
 * conversation from its first line while the copy stays as it is, and only after the server took
 * it does a read-only copy get back the queued inputs the cloud never received and its armed goal,
 * and become writable. A server that refuses the mirror shows the conversation elsewhere: a new
 * list decides it.
 */
async function continueHere(host: CloudTaskDeps, id: string, meta: ConversationEntry, taken: TakenAway | undefined,
    unreceived: OutgoingMove | undefined, listedAgain: boolean, dataEpoch: string | undefined): Promise<boolean> {
  const origin = currentInputOrigin(id);
  if (!origin || origin.serverId !== host.serverId || origin.deviceId !== host.deviceId || origin.dataEpoch !== dataEpoch) throw new PairChangedError();
  state(id, 'device');
  const mirrored = await mirrorReclaimedConversation(host.call, host, { ...meta, readOnly: false }).then(() => true, (error: unknown) => {
    if (listedAgain || !refused(error)) throw error;
    return false;
  });
  requirePair(host.serverId, host.deviceId);
  if (!mirrored) return takeBackListedAgain(host, id, unreceived);
  // A copy this computer has written since holds the inputs already.
  const transferred = (meta.readOnly || unreceived) && taken;
  const saved = transferred || (meta.readOnly && useChatStore.getState().conversations[id])
    ? await loadMessages(id, { strictRead: true }) : undefined;
  requirePair(host.serverId, host.deviceId);
  if (dataEpoch !== cloudConnection.connectionClock()?.hello.dataEpoch) throw new Error('The restored copy belongs to another data epoch');
  if (transferred && saved) {
    await recoverTransfer(id, transferred, saved);
    requirePair(host.serverId, host.deviceId);
    if (unreceived) {
      setQueueReadOnly(id);
      for (const item of unreceived.queuedInputs) removeQueuedInput(id, item.id);
    }
    if (transferred.armed) armGoal(id, transferred.armed, Date.now());
  }
  if (!sameCloudOrigin(origin, currentInputOrigin(id))) throw new PairChangedError();
  setWritableOn(id, origin);
  if (unreceived) finishUnreceived(id, unreceived, true);
  if (meta.readOnly) await setReadOnly(id, false, saved);
  setSent(id);
  // The conversation is written here again: it no longer shows a cloud task.
  useCloudTaskStore.getState().unlink(id);
  return false;
}

/**
 * Reads the moves back the server holds for this computer and goes on with each. Resolves the
 * transfers to the cloud the server never received (when `checkingOutgoing` leaves their check
 * here) and the failures of the steps that did not end, for the caller to report once the
 * results the others got are used.
 */
async function recoverPending(
  host: CloudTaskDeps, checkingOutgoing: boolean,
): Promise<{ unreceived: Map<string, OutgoingMove> | undefined; failures: unknown[] }> {
  const incomingAtStart = Object.entries(useHandoffStore.getState().incoming);
  const missing = new Map(incomingAtStart);
  const readyItems: { conversationId: string; requestId: string }[] = [];
  let after: string | null = null;
  do {
    const page: z.output<typeof methods['handoff.pending']['result']> = await host.call('handoff.pending', after === null ? {} : { after });
    if (page.nextAfter !== null && (page.nextAfter !== page.items.at(-1)?.conversationId || (after !== null && page.nextAfter <= after))) {
      throw new Error('Invalid pending handoff cursor');
    }
    for (const item of page.items) {
      const id = localConversationId(item.conversationId, host.serverId);
      if (missing.get(id)?.requestId === item.requestId) missing.delete(id);
      if (!await authorizeIncomingHandoff({ ...item, deviceId: host.deviceId })) continue;
      requests.set(id, item.requestId);
      if (item.state === 'ready') readyItems.push(item);
      else {
        state(id, 'waitingForDeviceBoundary');
        if (item.state === 'diskFull') {
          showCloudDiskFull();
          await cancelHandoff(id);
        } else if (item.state === 'failed') {
          // The server's words stay in the console; the notice says what did not happen.
          logMoveFailure(item.message);
          useToastStore.getState().addToast({ type: 'error', title: getI18n().cloud.moveToDevice, message: getI18n().cloud.moveFailed });
          await cancelHandoff(id);
        }
      }
    }
    after = page.nextAfter;
  } while (after !== null);
  function recoverItem({ conversationId, requestId }: typeof readyItems[number]) {
    const key = JSON.stringify([host.serverId, host.deviceId, conversationId, requestId]);
    const active = writing.get(localConversationId(conversationId, host.serverId)) ?? downloads.get(key);
    if (active) return active;
    const work = (async () => {
      const identity = { conversationId, requestId, deviceId: host.deviceId };
      const json = await readChunks(offset => {
        const read = () => matchesIncomingHandoff(identity, deps()) ? host.call('handoff.pending.read', { conversationId, requestId, offset })
          .then(undefined, (error: unknown) => {
            if (error instanceof CloudRpcError && error.code === RpcErrorCode.notFound) return null;
            throw error;
          }) : null;
        const chunk = pendingRead.then(read, read);
        pendingRead = chunk.then(() => {}, () => {});
        return chunk;
      }, 64 * 1024 ** 2);
      if (json === null || !matchesIncomingHandoff(identity, deps())) return;
      const ready = events['handoff.ready'].parse(JSON.parse(json));
      if (ready.conversationId !== conversationId || ready.requestId !== requestId || ready.deviceId !== host.deviceId) {
        throw new Error('The handoff package belongs to another request');
      }
      await receiveHandoffReady(ready);
    })().finally(() => downloads.delete(key));
    downloads.set(key, work);
    return work;
  }
  const installs: Promise<void>[] = [];
  for (const [id, move] of Object.entries(useHandoffStore.getState().installed)) {
    if (move.serverId === host.serverId && move.deviceId === host.deviceId && !move.completed) {
      installs.push(resumeInstallation(id, move));
    }
  }
  for (const [id, move] of missing) {
    if (useHandoffStore.getState().incoming[id]?.requestId !== move.requestId) continue;
    if (useHandoffStore.getState().installed[id]?.requestId === move.requestId) continue;
    // A move back asked for under an earlier pairing never comes: the server moves a conversation
    // only to the device that asks under the current pairing, and a server no longer paired sends nothing.
    if (requests.get(id) === move.requestId) requests.delete(id);
    readyPackages.delete(id);
    localMoveBackRequests.delete(move.requestId);
    setIncoming(id);
    state(id, 'cloud');
  }
  // Each move back and the check of the transfers to the cloud go on by themselves: one that fails
  // (a read the server never answers ends at the request timeout) leaves the others' results.
  const [outgoing, ...rest] = await Promise.allSettled([
    checkingOutgoing ? undefined : reconcileOutgoing(host), ...installs, ...readyItems.map(recoverItem),
  ]);
  const failures = [outgoing, ...rest].flatMap((result) => result.status === 'rejected' ? [result.reason as unknown] : []);
  return { unreceived: outgoing.status === 'fulfilled' ? outgoing.value : undefined, failures };
}

/**
 * Settles the transfers to the cloud whose answer this computer never read. An accepted one ends
 * as sent; one the server never received stays recorded and is returned, for `takeBackHeld` to
 * decide by where the server shows the conversation. A transfer sent under an earlier pairing with
 * the server is asked about under the current one: the server finds no receipt of it for this
 * pairing, and answers `accepted` only when the conversation went on past the transfer's location
 * revision away from this pairing. Any other answer means the transfer did not happen: it is
 * returned too, and `takeBackHeld` writes the conversation here again (`keepHere`) unless the
 * server's list names it deleted, in which case its copy goes (`deleteCopyOfDeleted`).
 */
/** The upload of the folder the transfer `move` named, while the main process keeps it. */
async function transferUpload(host: CloudTaskDeps, move: OutgoingMove): Promise<UploadRecord | undefined> {
  if (move.uploadRequestId === undefined || move.serverId !== host.serverId) return undefined;
  return (await unfinishedUploads(host)).find(record => record.clientRequestId === move.uploadRequestId);
}

/**
 * Whether a move of this window, or a transfer to the cloud whose answer is not settled, uses the
 * upload `record` of a conversation's folder. One that no move uses is given up
 * (`resumeListedUpload`): its transfer was settled as not happened. A transfer an earlier build
 * recorded names no upload, and keeps every upload of its conversation.
 */
export function moveUsesUpload(record: UploadRecord): boolean {
  const id = record.handoffConversationId;
  if (id === undefined) return false;
  const move = useHandoffStore.getState().outgoing[id];
  return requests.has(id) || (move !== undefined && (move.uploadRequestId === undefined || move.uploadRequestId === record.clientRequestId));
}

async function reconcileOutgoing(host: CloudTaskDeps): Promise<Map<string, OutgoingMove>> {
  const unreceived = new Map<string, OutgoingMove>();
  for (const [id, move] of Object.entries(useHandoffStore.getState().outgoing)) {
    if (move.serverId !== host.serverId || requests.has(id)) continue;
    const result = await host.call('handoff.settle', {
      conversationId: serverConversationId(id, host.serverId), locationRevision: move.locationRevision, requestId: move.requestId,
    });
    requirePair(host.serverId, host.deviceId);
    if (useHandoffStore.getState().outgoing[id]?.requestId !== move.requestId) continue;
    if (result.state !== 'accepted') {
      unreceived.set(id, move);
      continue;
    }
    // The folder the transfer sent is the one the conversation's results come back to.
    const upload = await transferUpload(host, move);
    if (upload) await host.host('upload.created', { serverId: host.serverId, clientRequestId: upload.clientRequestId, conversationId: serverConversationId(id, host.serverId) });
    const { entries } = await loadIndex();
    // A transfer of an earlier pairing is held under the current one, which the server answers for.
    const queuedInputs = move.queuedInputs.map(input => input.cloudOrigin ? input : {
      ...input, cloudOrigin: { serverId: move.serverId, deviceId: move.deviceId, dataEpoch: move.dataEpoch ?? '', conversationId: move.conversationId ?? id },
    });
    await recordAcceptedTransfer(id, move.requestId, queuedInputs);
    setSent(id, { serverId: host.serverId, deviceId: host.deviceId, requestId: move.requestId, queuedInputs, messageCount: entries[id]?.messageCount ?? 0 });
    await setReadOnly(id, true);
    setQueueReadOnly(id);
    for (const item of move.queuedInputs) removeQueuedInput(id, item.id);
    state(id, 'cloud');
    setOutgoing(id);
  }
  const { items: conversations } = await listConversations(host);
  for (const item of conversations) {
    if (item.location === 'cloud' && item.locationCurrent && item.origin?.deviceId === host.deviceId) {
      await refreshCloudCopy(localConversationId(item.id, host.serverId));
    }
  }
  return unreceived;
}

export const interruptedConversations = () => invokeCloud<string[]>('interruptions.list');
export const dismissInterruption = (conversationId: string) => invokeCloud<null>('interruptions.dismiss', { conversationId });
