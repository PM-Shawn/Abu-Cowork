import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { appDataDir, join } from '@tauri-apps/api/path';
import { events, methods } from '@abu/protocol';
import { z } from 'zod';
import { useChatStore } from '@/stores/chatStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useTaskExecutionStore } from '@/stores/taskExecutionStore';
import { armGoal, clearGoalActivation, isGoalArmed } from '@/core/goal/goalActivation';
import { kickGoalDriver } from '@/core/goal/goalDriver';
import { sanitizeGoalState } from '@/core/goal/goalTypes';
import { flushIndex, flushStreamSnapshots, flushWrites, loadIndex, loadMessages, releaseConversationWriter, updateIndexEntry } from '@/core/session/conversationStorage';
import type { PlannedStep } from '@/types/execution';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { rendererConversationFs as fs } from '@/core/session/conversationFsRenderer';
import { projectLedger } from '@/core/session/ledgerReader';
import { beginConversationHandoff, isConversationHandoffActive } from './localDispatchHandoff';
import { parseNamespacedToolName } from '@/core/mcp/toolName';
import { getI18n } from '@/i18n';
import { cloudConnection } from './connection';
import { CloudRpcError } from './client';
import { invokeCloud } from './bridge';
import { readConversationFiles } from './conversationMirror';
import { unfinishedUploads, uploadPreparedFolder, type CloudTaskDeps } from './uploadPlan';
import type { UploadRecord } from './uploadRecords';
import { turnRecorder, writeBack } from './writeBack';

export type HandoffState = 'waitingForCloudBoundary' | 'uploading' | 'checkingLocation' | 'cloud' | 'waitingForDeviceBoundary' | 'writingBack' | 'needsFolder' | 'device';
interface OutgoingMove { serverId: string; deviceId: string; armed?: string }
interface InstalledMove extends OutgoingMove { requestId: string; completeId: string; plannedSteps: PlannedStep[] }
interface HandoffStore { conversations: Record<string, HandoffState>; outgoing: Record<string, OutgoingMove>; installed: Record<string, InstalledMove> }
export const useHandoffStore = create<HandoffStore>()(persist(() => ({ conversations: {}, outgoing: {}, installed: {} }), {
  name: 'abu-cloud-handoff', version: 1, partialize: ({ outgoing, installed }) => ({ outgoing, installed }),
}));
const requests = new Map<string, string>();
const readingLocation = new Set<string>();
// Only a move initiated in this desktop session can start a foreground run.
const localMoveBackRequests = new Set<string>();
const cancellations = new Map<string, () => void>();
type Ready = z.output<typeof events['handoff.ready']>;
const readyPackages = new Map<string, Ready>();
const writing = new Map<string, Promise<void>>();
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

async function setReadOnly(id: string, readOnly: boolean) {
  const meta = (await loadIndex()).entries[id];
  if (!meta) throw new Error('Missing conversation index entry');
  await updateIndexEntry({ ...meta, readOnly });
  await flushIndex();
  useChatStore.setState(s => {
    if (s.conversations[id]) s.conversations[id].readOnly = readOnly;
    if (s.conversationIndex[id]) s.conversationIndex[id].readOnly = readOnly;
  });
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
  return { serverId: snapshot.server.serverId, deviceId: snapshot.server.deviceId, call: cloudConnection.call, host: invokeCloud, newRequestId: () => crypto.randomUUID() };
}

function claim(id: string): string {
  if (requests.has(id) || isConversationHandoffActive(id) || useHandoffStore.getState().outgoing[id]) throw new Error('A location change is already in progress');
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
      const files = await deps().call('handoff.readCopy', { conversationId: id });
      if (requests.has(id)) return;
      await installFiles(id, files);
      const messages = projectLedger({ ledgerText: files['messages.jsonl'], snapshotText: files['stream-snapshot.json'] && JSON.stringify(files['stream-snapshot.json']) }).messages;
      const old = useChatStore.getState().conversationIndex[id];
      if (!old?.readOnly) return;
      const meta = zEntry(files['index.json'], id);
      const entry = { ...old, ...meta, messageCount: messages.length };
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

export async function handoffToCloud(conversationId: string): Promise<void> {
  const host = deps();
  const token = claim(conversationId);
  const dispatch = beginConversationHandoff(conversationId);
  let moved = false;
  let armed: string | undefined;
  const cancelled = new Promise<void>(resolve => cancellations.set(token, resolve));
  try {
    state(conversationId, 'waitingForCloudBoundary');
    const current = useChatStore.getState().conversationIndex[conversationId];
    if (!current || current.readOnly) throw new Error('This conversation is unavailable for handoff');
    if (current.goal && isGoalArmed(conversationId, current.goal.id)) {
      armed = current.goal.id;
      clearGoalActivation(conversationId);
    }
    const { findHandoffRunSessions } = await import('@/core/agent/agentLoopRunner');
    const { request } = await import('@/core/sidecar/sidecarManager');
    const permissions = await import('@/core/agent/permissionBridge');
    const item = (await host.call('conversations.list', {})).items.find(item => item.id === conversationId);
    if (requests.get(conversationId) !== token) return;
    if (item && (item.location !== 'device' || item.deviceId !== host.deviceId)) throw new Error('The conversation location has changed');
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
    const files = await readConversationFiles(meta);
    const settings = useSettingsStore.getState();
    const permissionMode = meta.permissionMode ?? settings.permissionMode;
    const livePlan = useTaskExecutionStore.getState().getExecutionByConversationId(conversationId)?.plannedSteps;
    const history = projectLedger({ ledgerText: files['messages.jsonl'], snapshotText: files['stream-snapshot.json'] && JSON.stringify(files['stream-snapshot.json']) });
    const plan = livePlan?.length ? livePlan : history.messages.slice().reverse().find(message => message.plannedSteps?.length)?.plannedSteps ?? [];
    const packet = packConversation({ formatVersion: 1, files, goal: meta.goal ? { state: meta.goal, armed: Boolean(armed) } : null,
      todos: plan, plannedSteps: plan, permissionMode });
    let upload: UploadRecord | undefined;
    let uploadId: string | undefined;
    if (meta.workspacePath) {
      upload = (await unfinishedUploads(host)).find(record => record.handoffConversationId === conversationId && record.scan.root === meta.workspacePath)
        ?? await invokeCloud<UploadRecord>('upload.prepare', { serverId: host.serverId, root: meta.workspacePath, handoffConversationId: conversationId,
          task: { model: meta.model ?? settings.activeModel, permissionMode, message: 'Continue the conversation.' } });
      const result = await uploadPreparedFolder(host, upload, () => {});
      if (result.status === 'noSpace') throw new Error(`The server needs ${result.neededBytes} more bytes`);
      uploadId = result.uploadId;
    }
    setOutgoing(conversationId, { serverId: host.serverId, deviceId: host.deviceId, armed });
    await setReadOnly(conversationId, true);
    await host.call('handoff.toCloud', { conversationId, package: packet, clientRequestId: token, uploadId, locationRevision: item?.locationRevision ?? 0,
      origin: { deviceId: host.deviceId, ...(meta.workspacePath && { path: meta.workspacePath }) } }).then(undefined, async (error: unknown) => {
        if (error instanceof CloudRpcError) {
          await setReadOnly(conversationId, false);
          setOutgoing(conversationId);
        }
        throw error;
      });
    moved = true;
    state(conversationId, 'cloud');
    setOutgoing(conversationId);
    requests.delete(conversationId);
    await refreshCloudCopy(conversationId);
    if (upload) await host.host('upload.forget', { serverId: host.serverId, clientRequestId: upload.clientRequestId });
  } finally {
    dispatch.release();
    cancellations.delete(token);
    if (requests.get(conversationId) === token) requests.delete(conversationId);
    if (useHandoffStore.getState().outgoing[conversationId]) state(conversationId, 'checkingLocation');
    else if (!moved) {
      if (armed) armGoal(conversationId, armed, Date.now());
      state(conversationId, 'device');
    }
  }
}

export async function moveBackToThisComputer(conversationId: string): Promise<void> {
  const host = deps();
  const requestId = claim(conversationId);
  readingLocation.add(requestId);
  localMoveBackRequests.add(requestId);
  state(conversationId, 'waitingForDeviceBoundary');
  let accepted = false;
  try {
    const item = (await host.call('conversations.list', {})).items.find(item => item.id === conversationId);
    readingLocation.delete(requestId);
    if (requests.get(conversationId) !== requestId) return;
    if (item?.location !== 'cloud') throw new Error('The conversation is no longer on the server');
    await host.call('handoff.toDevice.request', { conversationId, deviceId: host.deviceId, clientRequestId: requestId, locationRevision: item.locationRevision ?? 0 });
    accepted = true;
  } finally {
    readingLocation.delete(requestId);
    if (!accepted) localMoveBackRequests.delete(requestId);
    if (!accepted && requests.get(conversationId) === requestId) {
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
      const { findHandoffRunSessions } = await import('@/core/agent/agentLoopRunner');
      const { request } = await import('@/core/sidecar/sidecarManager');
      await Promise.all(findHandoffRunSessions(conversationId).map(run => request('agent.cancelStopAtStepBoundary', { runId: run.runId })));
    } finally {
      cancellations.get(token)?.();
    }
  } else if (phase === 'waitingForDeviceBoundary') {
    const token = requests.get(conversationId);
    if (!token) return;
    if (!readingLocation.has(token)) await cloudConnection.call('handoff.cancel', { conversationId, clientRequestId: crypto.randomUUID() });
    if (requests.get(conversationId) !== token) return;
    requests.delete(conversationId);
    localMoveBackRequests.delete(token);
    state(conversationId, 'cloud');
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
  if (!ready || ready.requestId !== requests.get(id) || ready.deviceId !== host.deviceId) throw new Error('This move is no longer pending');
  const installed = useHandoffStore.getState().installed[id];
  if (installed?.requestId === ready.requestId) return completeInstalled(id, installed);
  const packet = packConversation(ready.package);
  const files = packet.files;
  const meta = zEntry(files['index.json'], id);
  if (!meta) throw new Error('The conversation package has no matching index entry');
  const history = projectLedger({ ledgerText: files['messages.jsonl'], snapshotText: files['stream-snapshot.json'] && JSON.stringify(files['stream-snapshot.json']) });
  if (history.corruptCount) throw new Error('Invalid conversation ledger');
  const goal = packet.goal ? sanitizeGoalState(packet.goal.state) : undefined;
  if (packet.goal && !goal) throw new Error('Invalid conversation goal');
  const plannedSteps = z.array(z.object({ index: z.int(), description: z.string(), status: z.enum(['pending', 'in_progress', 'completed']), owner: z.string().optional() })).parse(packet.plannedSteps);
  const old = useChatStore.getState().conversationIndex[id];
  const root = chosenFolder ?? old?.workspacePath;
  state(id, 'writingBack');
  if (ready.changes.length) {
    if (!root) { state(id, 'needsFolder'); return; }
    const result = await writeBack({ ...host, recorder: turnRecorder, join: (folder, relative) => folder.replace(/[/\\]$/, '') + '/' + relative }, id, root);
    if (result.status === 'needsFolder') { state(id, 'needsFolder'); return; }
  }
  await refreshing.get(id);
  await installFiles(id, files);
  const entry = { ...old, ...meta, id, messageCount: history.messages.length,
    permissionMode: packet.permissionMode, workspacePath: root, goal, model: meta.model ?? old?.model, readOnly: false };
  await updateIndexEntry({ ...entry, readOnly: true });
  await flushIndex();
  const move: InstalledMove = { requestId: ready.requestId, completeId: crypto.randomUUID(), serverId: host.serverId, deviceId: host.deviceId,
    plannedSteps, armed: packet.goal?.armed ? goal?.id : undefined };
  useHandoffStore.setState(s => ({ installed: { ...s.installed, [id]: move } }));
  await completeInstalled(id, move);
}

async function completeInstalled(id: string, move: InstalledMove) {
  const host = deps();
  if (move.serverId !== host.serverId || move.deviceId !== host.deviceId) throw new Error('The installed package belongs to another server or computer');
  await host.call('handoff.toDevice.complete', { conversationId: id, requestId: move.requestId, clientRequestId: move.completeId });
  const meta = (await loadIndex()).entries[id];
  const entry = { ...meta, readOnly: false };
  const messages = await loadMessages(id, { strictRead: true });
  await updateIndexEntry(entry);
  await flushIndex();
  useChatStore.setState(s => {
    s.conversationIndex[id] = entry;
    s.conversations[id] = { ...entry, messages, status: 'idle' };
  });
  requests.delete(id);
  readyPackages.delete(id);
  state(id, 'device');
  const remaining = { ...useHandoffStore.getState().installed };
  delete remaining[id];
  useHandoffStore.setState({ installed: remaining });
  useChatStore.getState().addMessage(id, { id: move.requestId, timestamp: Date.now(), role: 'system', content: getI18n().cloudRun.movedToDevice, plannedSteps: move.plannedSteps });
  const initiatedBy = localMoveBackRequests.delete(move.requestId) ? 'user' : 'automation';
  if (move.armed) {
    armGoal(id, move.armed, Date.now());
    kickGoalDriver(id);
  } else {
    const { runAgentLoopDispatched } = await import('@/core/agent/agentLoopRunner');
    await runAgentLoopDispatched(id, 'The conversation has moved to this computer. Continue from the last completed step.', {
      hiddenHandoffMessage: true, initiatedBy,
    });
  }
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

export function receiveHandoffReady(value: unknown) {
  const ready = events['handoff.ready'].parse(value);
  if (ready.requestId !== requests.get(ready.conversationId) || ready.deviceId !== deps().deviceId) return;
  readyPackages.set(ready.conversationId, ready);
  return finishMoveBack(ready.conversationId);
}

export async function resumePendingHandoffs(): Promise<void> {
  const host = deps();
  const { items } = await host.call('handoff.pending', {});
  for (const item of items) {
    requests.set(item.conversationId, item.requestId);
    if (item.ready) await receiveHandoffReady(item.ready);
    else state(item.conversationId, 'waitingForDeviceBoundary');
  }
  const { items: conversations } = await host.call('conversations.list', {});
  for (const [id, move] of Object.entries(useHandoffStore.getState().installed)) {
    if (move.serverId === host.serverId && move.deviceId === host.deviceId && !writing.has(id)) await completeInstalled(id, move);
  }
  for (const [id, move] of Object.entries(useHandoffStore.getState().outgoing)) {
    if (move.serverId !== host.serverId || move.deviceId !== host.deviceId || requests.has(id)) continue;
    const location = conversations.find(item => item.id === id);
    const onDevice = !location || (location.location === 'device' && location.deviceId === host.deviceId);
    await setReadOnly(id, !onDevice);
    if (onDevice && move.armed) armGoal(id, move.armed, Date.now());
    state(id, onDevice ? 'device' : 'cloud');
    setOutgoing(id);
  }
  for (const item of conversations) {
    if (item.location === 'cloud' && item.origin?.deviceId === host.deviceId) await refreshCloudCopy(item.id);
  }
}

export const interruptedConversations = () => invokeCloud<string[]>('interruptions.list');
export const dismissInterruption = (conversationId: string) => invokeCloud<null>('interruptions.dismiss', { conversationId });
