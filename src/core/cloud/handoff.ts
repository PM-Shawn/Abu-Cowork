import { appDataDir, join } from '@tauri-apps/api/path';
import { events, methods, RpcErrorCode } from '@abu/protocol';
import { z } from 'zod';
import { useChatStore } from '@/stores/chatStore';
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
import { ACTIVE_RUN_STATES } from '@/core/session/loadedMessageSanitizer';
import { findHandoffRunSessions, runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { getQueuedInputs, removeQueuedInput, restoreDequeuedUserInput, setQueueReadOnly } from '@/core/agent/userInputQueue';
import { createLogger } from '@/core/logging/logger';
import { beginConversationHandoff, isConversationHandoffActive } from './localDispatchHandoff';
import { logMoveFailure, MoveNoSpaceError, MoveRefusedError } from './moveFailure';
import { parseNamespacedToolName } from '@/core/mcp/toolName';
import { getI18n } from '@/i18n';
import { cloudConnection } from './connection';
import { CloudRpcError, type CloudEvent } from './client';
import { base64ToUint8Array } from '@/utils/base64';
import { invokeCloud, showCloudDiskFull } from './bridge';
import { allowConversationMirror, mirrorReclaimedConversation, readConversationFiles } from './conversationMirror';
import { forgetUpload, unfinishedUploads, uploadPreparedFolder, type CloudTaskDeps } from './uploadPlan';
import type { UploadRecord } from './uploadRecords';
import {
  localConversationId, serverConversationId, stopHandoffContinuation, useHandoffStore,
  type IncomingMove, type HandoffState, type InstalledMove, type OutgoingMove, type SentMove,
} from './handoffStore';
import { turnRecorder, writeBack } from './writeBack';

export { useHandoffStore, type HandoffState };
const logger = createLogger('cloud-handoff');
const controlLineBytes = 16 * 1024 * 1024;
const installedDetails = z.strictObject({
  files: methods['handoff.toCloud'].params.shape.package.shape.files,
  permissionMode: methods['handoff.toCloud'].params.shape.package.shape.permissionMode,
  goal: methods['handoff.toCloud'].params.shape.package.shape.goal,
  workspacePath: z.string().nullable().optional(),
  plannedSteps: z.array(z.object({ index: z.int(), description: z.string(), status: z.enum(['pending', 'in_progress', 'completed']), owner: z.string().optional() })),
  armed: z.object({ goalId: z.string(), roundsStarted: z.int().nonnegative() }).optional(),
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
const refreshing = new Map<string, Promise<void>>();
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
  const messages = getQueuedInputs(id).filter(item => !item.isSystem).map(item => {
    if (item.imageEditRequest || item.continuesTeamTask || item.teamConfirmationRetryId) {
      throw new MoveRefusedError('queuedDeviceInput', 'A queued message needs this computer');
    }
    return { id: item.id, text: item.text, timestamp: item.timestamp };
  });
  return messages.length ? messages : undefined;
}

function checkedCloudRequest(params: z.input<typeof methods['handoff.toCloud']['params']>) {
  const request = cloudConnection.prepareCall('handoff.toCloud', params);
  if (new TextEncoder().encode(request.line).byteLength > controlLineBytes) throw new MoveRefusedError('tooLarge', 'The conversation is too large to move');
  return request;
}

async function setReadOnly(id: string, readOnly: boolean) {
  useChatStore.setState(s => {
    if (s.conversations[id]) s.conversations[id].readOnly = readOnly;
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

function deps(): CloudTaskDeps {
  const snapshot = cloudConnection.getSnapshot();
  if (!snapshot.server || snapshot.status !== 'connected') throw new Error('The server is offline');
  const { serverId, deviceId } = snapshot.server;
  const call: CloudTaskDeps['call'] = (method, params) => {
    requirePair(serverId, deviceId);
    return cloudConnection.call(method, params);
  };
  return { serverId, deviceId, call, host: invokeCloud, newRequestId: () => crypto.randomUUID() };
}

function requirePair(serverId: string, deviceId: string): void {
  const current = cloudConnection.getSnapshot();
  if (current.status !== 'connected' || current.server?.serverId !== serverId || current.server.deviceId !== deviceId) {
    throw new Error('The paired server changed during the handoff');
  }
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

export function refreshCloudCopy(id: string): Promise<void> {
  if (!useChatStore.getState().conversationIndex[id]?.readOnly || useChatStore.getState().conversationIndex[id]?.importedFrom) return Promise.resolve();
  dirtyCopies.add(id);
  const existing = refreshing.get(id);
  if (existing) return existing;
  const work = (async () => {
    while (dirtyCopies.delete(id) && !requests.has(id)) {
      const host = deps();
      const cloudId = serverConversationId(id, host.serverId);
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
      const current = cloudConnection.getSnapshot();
      const entryBeforeInstall = useChatStore.getState().conversationIndex[id];
      if (requests.has(id) || !entryBeforeInstall?.readOnly || entryBeforeInstall.importedFrom ||
          current.server?.serverId !== host.serverId || current.server.deviceId !== host.deviceId) return;
      if (json === null) { dirtyCopies.add(id); continue; }
      const files = methods['handoff.toCloud'].params.shape.package.shape.files.parse(JSON.parse(json));
      await installFiles(id, files);
      const messages = projectLedger({ ledgerText: files['messages.jsonl'], snapshotText: files['stream-snapshot.json'] && JSON.stringify(files['stream-snapshot.json']) }).messages;
      const old = useChatStore.getState().conversationIndex[id];
      if (!old?.readOnly) return;
      const meta = zEntry(files['index.json'], cloudId);
      const entry = { ...old, ...meta, id, messageCount: messages.length };
      await updateIndexEntry(entry);
      useChatStore.setState(s => {
        s.conversationIndex[id] = entry;
        if (s.conversations[id]) Object.assign(s.conversations[id], entry, { messages });
      });
    }
  })().finally(() => refreshing.delete(id));
  refreshing.set(id, work);
  return work;
}

/**
 * New lines of a conversation on the server `serverId` (`conversation.lines`, `conversation.mirrorChanged`)
 * refresh this computer's copy of it, under the id this computer knows it by: the messages and
 * steps of a cloud task or of a conversation moved to the cloud show in its conversation here.
 */
export function followConversationLines(serverId: string, event: CloudEvent): Promise<void> {
  if (!event.conversationId) return Promise.resolve();
  return refreshCloudCopy(localConversationId(event.conversationId, serverId));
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
  // A conversation in the cloud, moving or gone is refused before anything of the move is written.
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
    const item = (await host.call('conversations.list', {})).items.find(item => item.id === cloudId);
    if (requests.get(conversationId) !== token) return;
    if (item && (item.location !== 'device' || item.deviceId !== host.deviceId)) throw new MoveRefusedError('moving', 'The conversation location has changed');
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
    const files = await readConversationFiles(meta, cloudId);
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
    signal?.throwIfAborted();
    requirePair(host.serverId, host.deviceId);
    const queuedInputs = queuedMessages(conversationId);
    const prepared = checkedCloudRequest({ ...base, uploadId, package: { ...base.package, queuedInputs } });
    setQueueReadOnly(conversationId, getI18n().cloudRun.localDispatchUnavailable);
    let sent = false;
    try {
      setOutgoing(conversationId, { serverId: host.serverId, deviceId: host.deviceId, requestId: token, armed, queuedInputs: queuedInputs ?? [],
        locationRevision: base.locationRevision });
      await setReadOnly(conversationId, true);
      signal?.throwIfAborted();
      requirePair(host.serverId, host.deviceId);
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
    setSent(conversationId, { serverId: host.serverId, deviceId: host.deviceId, requestId: token, queuedInputs: queuedInputs ?? [], messageCount: history.messages.length });
    setQueueReadOnly(conversationId);
    for (const item of queuedInputs ?? []) removeQueuedInput(conversationId, item.id);
    state(conversationId, 'cloud');
    setOutgoing(conversationId);
    requests.delete(conversationId);
    // The folder this computer sent is the one the conversation's results come back to.
    if (upload) await connection.host('upload.created', { serverId: host.serverId, clientRequestId: upload.clientRequestId, conversationId: cloudId });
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
    const item = (await host.call('conversations.list', {})).items.find(item => item.id === cloudId);
    readingLocation.delete(requestId);
    if (requests.get(conversationId) !== requestId) return;
    if (item?.location !== 'cloud') throw new MoveRefusedError('gone', 'The conversation is no longer on the server');
    setIncoming(conversationId, { serverId: host.serverId, deviceId: host.deviceId, requestId });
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
    if (!readingLocation.has(token)) {
      await cloudConnection.call('handoff.cancel', {
        conversationId: serverConversationId(conversationId, move.serverId), requestId: token, clientRequestId: crypto.randomUUID(),
      });
    }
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
  const details = installedDetails.parse({ files, workspacePath: root, permissionMode: packet.permissionMode, goal: packet.goal,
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
  const move: InstalledMove = { requestId: ready.requestId, completeId: crypto.randomUUID(), serverId: host.serverId, deviceId: host.deviceId };
  useHandoffStore.setState(s => ({ installed: { ...s.installed, [id]: move } }));
  await completeInstalled(id, move);
}

async function completeInstalled(id: string, move: InstalledMove) {
  const paired = cloudConnection.getSnapshot().server;
  if (move.serverId !== paired?.serverId || move.deviceId !== paired.deviceId) throw new Error('The installed package belongs to another server or computer');
  const cloudId = serverConversationId(id, move.serverId);
  const detailsPath = await installedDetailsPath(id);
  const details = installedDetails.parse(JSON.parse(await fs.readTextFile(detailsPath)));
  if (!move.completed) {
    const result = await deps().call('handoff.toDevice.complete', { conversationId: cloudId, requestId: move.requestId, clientRequestId: move.completeId })
      .then(undefined, (error: unknown) => {
        if (error instanceof CloudRpcError && error.code === RpcErrorCode.diskFull) { showCloudDiskFull(); return { state: 'diskFull' }; }
        throw error;
      });
    if ('state' in result) {
      requests.delete(id);
      readyPackages.delete(id);
      localMoveBackRequests.delete(move.requestId);
      setIncoming(id);
      const remaining = { ...useHandoffStore.getState().installed };
      delete remaining[id];
      useHandoffStore.setState({ installed: remaining });
      state(id, 'cloud');
      await fs.remove(detailsPath);
      return;
    }
    useHandoffStore.setState(s => ({ installed: { ...s.installed, [id]: { ...move, completed: true } } }));
    setSent(id);
    // Back on this computer: a cloud task sent from it is a conversation of this computer again.
    useCloudTaskStore.getState().unlink(id);
  }
  const old = (await loadIndex()).entries[id];
  let entry = { ...old, readOnly: false };
  if (!move.filesInstalled) {
    const meta = zEntry(details.files['index.json'], cloudId);
    await installFiles(id, details.files);
    entry = { ...old, ...meta, id, readOnly: false, permissionMode: details.permissionMode, workspacePath: details.workspacePath,
      goal: details.goal ? sanitizeGoalState(details.goal.state) : undefined, model: meta.model ?? old?.model };
  }
  const messages = await loadMessages(id, { strictRead: true });
  entry.messageCount = messages.length;
  await updateIndexEntry(entry);
  await flushIndex();
  if (!move.filesInstalled) useHandoffStore.setState(s => ({ installed: { ...s.installed, [id]: { ...s.installed[id], filesInstalled: true } } }));
  allowConversationMirror(move.serverId, move.deviceId, cloudId);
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
    const result = await runAgentLoopDispatched(id, text, { handoffMessageId, loopId: handoffMessageId, hiddenHandoffMessage, initiatedBy, requireNewRun: true,
      handoffHasMoreInputs: index < details.queuedInputs.length, onHandoffDispatchReady: () => markDispatching(index) });
    if (result.reason === 'error' && !result.messageTaken) throw new Error(result.error);
    if (result.reason === 'aborted') stopHandoffContinuation(id, index + 1);
    await flushWrites();
  }
  for (const [index, input] of details.queuedInputs.entries()) {
    if (remainingFrom() !== undefined) break;
    await continueTurn(input.text, `handoff-${move.requestId}-${index}`, index);
  }
  const continuationId = `handoff-${move.requestId}-continue`;
  const continuationIndex = details.queuedInputs.length;
  const remainingIndex = remainingFrom();
  if (remainingIndex !== undefined) {
    for (const item of details.queuedInputs.slice(remainingIndex).reverse()) restoreDequeuedUserInput(id, item);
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

async function installFiles(id: string, files: Ready['package']['files']) {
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
    model: methods['tasks.create'].params.shape.model.optional() })) }).parse(index).entries[id];
}

interface HandoffIdentity {
  conversationId: string; requestId: string; deviceId: string;
}

/** Whether the move of the server's conversation `conversationId` is one this computer asked for. */
function matchesIncomingHandoff({ conversationId, requestId, deviceId }: HandoffIdentity, host: CloudTaskDeps): boolean {
  const move = useHandoffStore.getState().incoming[localConversationId(conversationId, host.serverId)];
  return move?.requestId === requestId && move.serverId === host.serverId && move.deviceId === host.deviceId && deviceId === host.deviceId;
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

export async function resumeCompletedHandoffs() {
  const paired = cloudConnection.getSnapshot().server;
  await Promise.all(Object.entries(useHandoffStore.getState().installed)
    .filter(([, move]) => move.completed && move.serverId === paired?.serverId && move.deviceId === paired.deviceId)
    .map(([id, move]) => resumeInstallation(id, move)));
}

export function resumePendingHandoffs(): Promise<void> {
  const completed = resumeCompletedHandoffs();
  if (cloudConnection.getSnapshot().status !== 'connected') return completed;
  const host = deps();
  const hasOutgoing = Object.values(useHandoffStore.getState().outgoing).some(move => move.serverId === host.serverId && move.deviceId === host.deviceId);
  const outgoing = hasOutgoing ? reconcileOutgoing(host) : undefined;
  return Promise.all([completed, outgoing, recoverPending(host, hasOutgoing)]).then(() => takeBackShownHere(host)).then(() => reclaimAfterRestore(host));
}

/**
 * A read-only copy of a conversation this computer sent to the cloud, which the server shows on
 * this computer (it restored a backup taken before the transfer): the computer continues it,
 * with the queued inputs the cloud never received, and mirrors it again from its first line.
 * A copy the server shows on another computer stays read-only.
 */
async function takeBackShownHere(host: CloudTaskDeps): Promise<void> {
  const { entries } = await loadIndex();
  const { items } = await host.call('conversations.list', {});
  for (const item of items) {
    const { outgoing, incoming, installed, sent } = useHandoffStore.getState();
    const id = localConversationId(item.id, host.serverId);
    const meta = entries[id];
    if (item.location !== 'device' || item.deviceId !== host.deviceId || !meta?.readOnly || meta.importedFrom ||
        requests.has(id) || outgoing[id] || incoming[id] || installed[id]) continue;
    const move = sent[id]?.serverId === host.serverId && sent[id].deviceId === host.deviceId ? sent[id] : undefined;
    if (move) {
      // An input the cloud received is a user message of the copy after the transfer.
      const messages = (await loadMessages(id, { strictRead: true })).slice(move.messageCount);
      requirePair(host.serverId, host.deviceId);
      const received = new Set(messages.filter(message => message.role === 'user').map(message => message.content));
      for (const input of move.queuedInputs.filter(input => !received.has(input.text)).reverse()) restoreDequeuedUserInput(id, input);
    }
    await setReadOnly(id, false);
    setSent(id);
    useCloudTaskStore.getState().unlink(id);
    state(id, 'device');
    await mirrorReclaimedConversation(host.call, host, { ...meta, readOnly: false });
  }
}

/**
 * After the server restored a backup (its `dataEpoch` changed), a conversation it shows in the
 * cloud that this computer has taken back and can write stays with this computer: the newer work
 * here wins over the backup, and the server stops its run there.
 */
async function reclaimAfterRestore(host: CloudTaskDeps): Promise<void> {
  const epoch = cloudConnection.connectionClock()?.hello.dataEpoch;
  if (epoch === undefined) return;
  requirePair(host.serverId, host.deviceId);
  const checked = useHandoffStore.getState().epochs[host.serverId];
  if (checked === epoch) return;
  if (checked !== undefined) {
    const { entries } = await loadIndex();
    const { items } = await host.call('conversations.list', {});
    for (const item of items) {
      const { outgoing, incoming, installed } = useHandoffStore.getState();
      const id = localConversationId(item.id, host.serverId);
      const meta = entries[id];
      if (item.location !== 'cloud' || !meta || meta.readOnly || requests.has(id) || outgoing[id] || incoming[id] || installed[id]) continue;
      await host.call('handoff.reclaim', { conversationId: item.id, clientRequestId: host.newRequestId() });
      requirePair(host.serverId, host.deviceId);
      state(id, 'device');
      await mirrorReclaimedConversation(host.call, host, meta);
    }
  }
  useHandoffStore.setState(({ epochs }) => ({ epochs: { ...epochs, [host.serverId]: epoch } }));
}

async function recoverPending(host: CloudTaskDeps, checkingOutgoing: boolean): Promise<void> {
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
    if (move.serverId !== host.serverId || move.deviceId !== host.deviceId) continue;
    if (requests.get(id) === move.requestId) requests.delete(id);
    readyPackages.delete(id);
    localMoveBackRequests.delete(move.requestId);
    setIncoming(id);
    state(id, 'cloud');
  }
  await Promise.all([...installs, ...readyItems.map(recoverItem), !checkingOutgoing && reconcileOutgoing(host)]);
}

async function reconcileOutgoing(host: CloudTaskDeps) {
  for (const [id, move] of Object.entries(useHandoffStore.getState().outgoing)) {
    if (move.serverId !== host.serverId || move.deviceId !== host.deviceId || requests.has(id)) continue;
    const result = await host.call('handoff.settle', {
      conversationId: serverConversationId(id, host.serverId), locationRevision: move.locationRevision, requestId: move.requestId,
    });
    requirePair(host.serverId, host.deviceId);
    if (useHandoffStore.getState().outgoing[id]?.requestId !== move.requestId) continue;
    const onDevice = result.state !== 'accepted';
    if (!onDevice) {
      const { entries } = await loadIndex();
      setSent(id, { serverId: move.serverId, deviceId: move.deviceId, requestId: move.requestId, queuedInputs: move.queuedInputs, messageCount: entries[id]?.messageCount ?? 0 });
    }
    if (onDevice) for (const item of [...move.queuedInputs].reverse()) restoreDequeuedUserInput(id, item);
    await setReadOnly(id, !onDevice);
    setQueueReadOnly(id);
    if (!onDevice) for (const item of move.queuedInputs) removeQueuedInput(id, item.id);
    if (onDevice && move.armed) armGoal(id, move.armed, Date.now());
    state(id, onDevice ? 'device' : 'cloud');
    setOutgoing(id);
  }
  const { items: conversations } = await host.call('conversations.list', {});
  for (const item of conversations) {
    if (item.location === 'cloud' && item.origin?.deviceId === host.deviceId) await refreshCloudCopy(localConversationId(item.id, host.serverId));
  }
}

export const interruptedConversations = () => invokeCloud<string[]>('interruptions.list');
export const dismissInterruption = (conversationId: string) => invokeCloud<null>('interruptions.dismiss', { conversationId });
