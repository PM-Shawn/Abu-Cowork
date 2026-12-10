import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { appDataDir, join } from '@tauri-apps/api/path';
import { encodeLine, events, methods } from '@abu/protocol';
import { z } from 'zod';
import { useChatStore } from '@/stores/chatStore';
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
import { clearInputQueue, getQueuedInputs } from '@/core/agent/userInputQueue';
import { createLogger } from '@/core/logging/logger';
import { beginConversationHandoff, isConversationHandoffActive } from './localDispatchHandoff';
import { parseNamespacedToolName } from '@/core/mcp/toolName';
import { getI18n } from '@/i18n';
import { cloudConnection } from './connection';
import { CloudRpcError } from './client';
import { base64ToUint8Array } from '@/utils/base64';
import { invokeCloud, showCloudDiskFull } from './bridge';
import { allowConversationMirror, readConversationFiles } from './conversationMirror';
import { unfinishedUploads, uploadPreparedFolder, type CloudTaskDeps } from './uploadPlan';
import type { UploadRecord } from './uploadRecords';
import { turnRecorder, writeBack } from './writeBack';

export type HandoffState = 'waitingForCloudBoundary' | 'uploading' | 'checkingLocation' | 'cloud' | 'waitingForDeviceBoundary' | 'writingBack' | 'needsFolder' | 'device';
interface OutgoingMove { serverId: string; deviceId: string; armed?: string }
interface IncomingMove { serverId: string; deviceId: string; requestId: string }
interface InstalledMove extends IncomingMove {
  completeId: string;
  completed?: boolean;
  dispatchingIndex?: number;
}
interface HandoffStore {
  conversations: Record<string, HandoffState>;
  outgoing: Record<string, OutgoingMove>;
  incoming: Record<string, IncomingMove>;
  installed: Record<string, InstalledMove>;
}
export const useHandoffStore = create<HandoffStore>()(persist(() => ({ conversations: {}, outgoing: {}, incoming: {}, installed: {} }), {
  name: 'abu-cloud-handoff', version: 2,
  migrate: (stored, version) => version < 2 ? { outgoing: (stored as Partial<HandoffStore>).outgoing ?? {}, incoming: {}, installed: {} } : stored,
  partialize: ({ outgoing, incoming, installed }) => ({ outgoing, incoming, installed }),
}));
const logger = createLogger('cloud-handoff');
const controlLineBytes = 16 * 1024 * 1024;
const installedDetails = z.strictObject({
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

function setIncoming(id: string, move?: IncomingMove) {
  const incoming = { ...useHandoffStore.getState().incoming };
  if (move) incoming[id] = move;
  else delete incoming[id];
  useHandoffStore.setState({ incoming });
}

function queuedMessages(id: string) {
  const messages = getQueuedInputs(id).filter(item => !item.isSystem).map(item => {
    if (item.imageEditRequest || item.continuesTeamTask || item.teamConfirmationRetryId) {
      throw new Error(getI18n().cloudRun.handoffQueuedDeviceInput);
    }
    return { id: item.id, text: item.text, timestamp: item.timestamp };
  });
  return messages.length ? messages : undefined;
}

function checkedCloudRequest(params: z.input<typeof methods['handoff.toCloud']['params']>) {
  const checked = methods['handoff.toCloud'].params.parse(params);
  const line = encodeLine({ jsonrpc: '2.0', id: Number.MAX_SAFE_INTEGER, method: 'handoff.toCloud', params: checked });
  if (new TextEncoder().encode(line).byteLength > controlLineBytes) throw new Error(getI18n().cloudRun.handoffConversationTooLarge);
  return checked;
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
  const { serverId, deviceId } = snapshot.server;
  const call: CloudTaskDeps['call'] = (method, params) => {
    const current = cloudConnection.getSnapshot();
    if (current.status !== 'connected' || current.server?.serverId !== serverId || current.server.deviceId !== deviceId) {
      throw new Error('The paired server changed during the handoff');
    }
    return cloudConnection.call(method, params);
  };
  return { serverId, deviceId, call, host: invokeCloud, newRequestId: () => crypto.randomUUID() };
}

function claim(id: string): string {
  const { outgoing, incoming, installed } = useHandoffStore.getState();
  if (requests.has(id) || isConversationHandoffActive(id) || outgoing[id] || incoming[id] || installed[id]) throw new Error('A location change is already in progress');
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
  const token = claim(conversationId);
  const dispatch = beginConversationHandoff(conversationId);
  let moved = false;
  let armed: string | undefined;
  const cancelled = new Promise<void>(resolve => cancellations.set(token, resolve));
  let boundaryAbort: Promise<void> | undefined;
  const abortBoundary = () => {
    if (useHandoffStore.getState().conversations[conversationId] === 'waitingForCloudBoundary') boundaryAbort = cancelHandoff(conversationId);
  };
  signal?.addEventListener('abort', abortBoundary, { once: true });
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
    const base = { conversationId, clientRequestId: token, locationRevision: item?.locationRevision ?? 0,
      origin: { deviceId: host.deviceId, ...(meta.workspacePath && { path: meta.workspacePath }) },
      package: packConversation({ formatVersion: 1, files, goal: meta.goal ? { state: meta.goal, armed: Boolean(armed) } : null,
        todos: plan, plannedSteps: plan, permissionMode, queuedInputs: queuedMessages(conversationId) }) };
    let params = checkedCloudRequest(base);
    let upload: UploadRecord | undefined;
    if (meta.workspacePath) {
      upload = (await unfinishedUploads(host)).find(record => record.handoffConversationId === conversationId && record.scan.root === meta.workspacePath)
        ?? await host.host<UploadRecord>('upload.prepare', { serverId: host.serverId, root: meta.workspacePath, handoffConversationId: conversationId,
          task: { model: meta.model ?? settings.activeModel, permissionMode, message: 'Continue the conversation.' } });
      const result = await uploadPreparedFolder(host, upload, () => {});
      if (result.status === 'noSpace') throw new Error(`The server needs ${result.neededBytes} more bytes`);
      params = checkedCloudRequest({ ...base, uploadId: result.uploadId, package: { ...base.package, queuedInputs: queuedMessages(conversationId) } });
    }
    signal?.throwIfAborted();
    setOutgoing(conversationId, { serverId: host.serverId, deviceId: host.deviceId, armed });
    await setReadOnly(conversationId, true);
    await host.call('handoff.toCloud', params).then(undefined, async (error: unknown) => {
      await setReadOnly(conversationId, false);
      setOutgoing(conversationId);
      throw error;
    });
    moved = true;
    clearInputQueue(conversationId);
    state(conversationId, 'cloud');
    setOutgoing(conversationId);
    requests.delete(conversationId);
    await refreshCloudCopy(conversationId);
    if (upload) await connection.host('upload.forget', { serverId: host.serverId, clientRequestId: upload.clientRequestId });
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
      }
    }
  }
}

export async function moveBackToThisComputer(conversationId: string): Promise<void> {
  const host = deps();
  const requestId = claim(conversationId);
  readingLocation.add(requestId);
  localMoveBackRequests.add(requestId);
  state(conversationId, 'waitingForDeviceBoundary');
  let sent = false;
  try {
    const item = (await host.call('conversations.list', {})).items.find(item => item.id === conversationId);
    readingLocation.delete(requestId);
    if (requests.get(conversationId) !== requestId) return;
    if (item?.location !== 'cloud') throw new Error('The conversation is no longer on the server');
    setIncoming(conversationId, { serverId: host.serverId, deviceId: host.deviceId, requestId });
    sent = true;
    await host.call('handoff.toDevice.request', { conversationId, deviceId: host.deviceId, clientRequestId: requestId, locationRevision: item.locationRevision ?? 0 })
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
      const { findHandoffRunSessions } = await import('@/core/agent/agentLoopRunner');
      const { request } = await import('@/core/sidecar/sidecarManager');
      await Promise.all(findHandoffRunSessions(conversationId).map(run => request('agent.cancelStopAtStepBoundary', { runId: run.runId })));
    } finally {
      cancellations.get(token)?.();
    }
  } else if (phase === 'waitingForDeviceBoundary') {
    const token = requests.get(conversationId);
    if (!token) return;
    requests.delete(conversationId);
    setIncoming(conversationId);
    localMoveBackRequests.delete(token);
    state(conversationId, 'cloud');
    if (!readingLocation.has(token)) await cloudConnection.call('handoff.cancel', { conversationId, requestId: token, clientRequestId: crypto.randomUUID() });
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
  const packet = packConversation(ready.package);
  const files = packet.files;
  const meta = zEntry(files['index.json'], id);
  if (!meta) throw new Error('The conversation package has no matching index entry');
  const history = projectLedger({ ledgerText: files['messages.jsonl'], snapshotText: files['stream-snapshot.json'] && JSON.stringify(files['stream-snapshot.json']) });
  if (history.corruptCount) throw new Error('Invalid conversation ledger');
  const goal = packet.goal ? sanitizeGoalState(packet.goal.state) : undefined;
  if (packet.goal && !goal) throw new Error('Invalid conversation goal');
  const details = installedDetails.parse({ plannedSteps: packet.plannedSteps, queuedInputs: packet.queuedInputs ?? [],
    armed: packet.goal?.armed && goal ? { goalId: goal.id, roundsStarted: goal.roundsStarted } : undefined });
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
  await fs.atomicWriteText(await installedDetailsPath(id), JSON.stringify(details));
  const move: InstalledMove = { requestId: ready.requestId, completeId: crypto.randomUUID(), serverId: host.serverId, deviceId: host.deviceId };
  useHandoffStore.setState(s => ({ installed: { ...s.installed, [id]: move } }));
  await completeInstalled(id, move);
}

async function completeInstalled(id: string, move: InstalledMove) {
  const host = deps();
  if (move.serverId !== host.serverId || move.deviceId !== host.deviceId) throw new Error('The installed package belongs to another server or computer');
  const detailsPath = await installedDetailsPath(id);
  const details = installedDetails.parse(JSON.parse(await fs.readTextFile(detailsPath)));
  if (!move.completed) {
    await host.call('handoff.toDevice.complete', { conversationId: id, requestId: move.requestId, clientRequestId: move.completeId });
    useHandoffStore.setState(s => ({ installed: { ...s.installed, [id]: { ...move, completed: true } } }));
  }
  const meta = (await loadIndex()).entries[id];
  const entry = { ...meta, readOnly: false };
  const messages = await loadMessages(id, { strictRead: true });
  await updateIndexEntry(entry);
  await flushIndex();
  allowConversationMirror(move.serverId, move.deviceId, id);
  useChatStore.setState(s => {
    s.conversationIndex[id] = entry;
    s.conversations[id] = { ...entry, messages, status: 'idle' };
  });
  if (!messages.some(message => message.id === move.requestId)) {
    useChatStore.getState().addMessage(id, { id: move.requestId, timestamp: Date.now(), role: 'system', content: getI18n().cloudRun.movedToDevice, plannedSteps: details.plannedSteps });
    await flushWrites();
  }
  const initiatedBy = localMoveBackRequests.has(move.requestId) ? 'user' : 'automation';
  const { runAgentLoopDispatched } = await import('@/core/agent/agentLoopRunner');
  const markDispatching = (index: number) => {
    useHandoffStore.setState(s => ({ installed: { ...s.installed, [id]: { ...s.installed[id], dispatchingIndex: index } } }));
  };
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
    if (!await canContinueTurn(handoffMessageId, index)) return;
    const result = await runAgentLoopDispatched(id, text, { handoffMessageId, loopId: handoffMessageId, hiddenHandoffMessage, initiatedBy, requireNewRun: true,
      handoffHasMoreInputs: index < details.queuedInputs.length, onHandoffDispatchReady: () => markDispatching(index) });
    if (result.reason === 'error' && !result.messageTaken) throw new Error(result.error);
    await flushWrites();
  }
  for (const [index, input] of details.queuedInputs.entries()) {
    await continueTurn(input.text, `handoff-${move.requestId}-${index}`, index);
  }
  const continuationId = `handoff-${move.requestId}-continue`;
  const continuationIndex = details.queuedInputs.length;
  if (details.armed) {
    const { goalId, roundsStarted } = details.armed;
    const goal = useChatStore.getState().conversationIndex[id]?.goal;
    if (await canContinueTurn(continuationId, continuationIndex)) {
      armGoal(id, goalId, Date.now());
      await startNextRound(id, { handoffMessageId: continuationId, loopId: continuationId, initiatedBy,
        roundAlreadyCounted: goal?.id === goalId && goal.roundsStarted > roundsStarted,
        onHandoffDispatchReady: () => markDispatching(continuationIndex) });
      await flushWrites();
      await flushIndex();
    } else if (goal?.id === goalId && goal.phase === 'active' && !isGoalArmed(id, goalId)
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

function matchesIncomingHandoff({ conversationId, requestId, deviceId }: HandoffIdentity, host: CloudTaskDeps): boolean {
  const move = useHandoffStore.getState().incoming[conversationId];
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
  requests.set(ready.conversationId, ready.requestId);
  readyPackages.set(ready.conversationId, ready);
  return finishMoveBack(ready.conversationId);
}

const recoveries = new Map<string, Promise<void>>();

export function resumePendingHandoffs(): Promise<void> {
  const host = deps();
  const key = JSON.stringify([host.serverId, host.deviceId]);
  const previous = recoveries.get(key) ?? Promise.resolve();
  const recover = () => recoverPending(host);
  const work = previous.then(recover, recover).finally(() => {
    if (recoveries.get(key) === work) recoveries.delete(key);
  });
  recoveries.set(key, work);
  return work;
}

async function recoverPending(host: CloudTaskDeps): Promise<void> {
  const incomingAtStart = Object.entries(useHandoffStore.getState().incoming);
  const missing = new Map(incomingAtStart);
  let after: string | null = null;
  do {
    const page: z.output<typeof methods['handoff.pending']['result']> = await host.call('handoff.pending', after === null ? {} : { after });
    if (page.nextAfter !== null && (page.nextAfter !== page.items.at(-1)?.conversationId || (after !== null && page.nextAfter <= after))) {
      throw new Error('Invalid pending handoff cursor');
    }
    for (const item of page.items) {
      if (missing.get(item.conversationId)?.requestId === item.requestId) missing.delete(item.conversationId);
      await recoverItem(item);
    }
    after = page.nextAfter;
  } while (after !== null);
  async function recoverItem(item: z.output<typeof methods['handoff.pending']['result']>['items'][number]) {
    if (!await authorizeIncomingHandoff({ ...item, deviceId: host.deviceId })) return;
    const { conversationId, requestId } = item;
    requests.set(conversationId, requestId);
    if (item.state === 'diskFull') {
      showCloudDiskFull();
      state(conversationId, 'waitingForDeviceBoundary');
      await cancelHandoff(conversationId);
    } else if (item.state === 'ready') {
      const identity = { conversationId, requestId, deviceId: host.deviceId };
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let json = '';
      let offset = 0;
      for (;;) {
        if (!matchesIncomingHandoff(identity, deps())) return;
        const part = await host.call('handoff.pending.read', { conversationId, requestId, offset });
        const bytes = base64ToUint8Array(part.data);
        offset += bytes.length;
        if (!bytes.length || offset > 64 * 1024 ** 2 || (part.nextOffset !== null && part.nextOffset !== offset)) {
          throw new Error('Invalid handoff package length');
        }
        json += decoder.decode(bytes, { stream: part.nextOffset !== null });
        if (part.nextOffset === null) break;
      }
      if (!matchesIncomingHandoff(identity, deps())) return;
      const ready = events['handoff.ready'].parse(JSON.parse(json));
      if (ready.conversationId !== conversationId || ready.requestId !== requestId || ready.deviceId !== host.deviceId) {
        throw new Error('The handoff package belongs to another request');
      }
      await receiveHandoffReady(ready);
    } else state(conversationId, 'waitingForDeviceBoundary');
  }
  const { items: conversations } = await host.call('conversations.list', {});
  for (const [id, move] of Object.entries(useHandoffStore.getState().installed)) {
    if (move.serverId === host.serverId && move.deviceId === host.deviceId && !writing.has(id)) {
      const work = completeInstalled(id, move).finally(() => writing.delete(id));
      writing.set(id, work);
      await work;
    }
  }
  for (const [id, move] of missing) {
    if (useHandoffStore.getState().incoming[id]?.requestId !== move.requestId) continue;
    if (move.serverId !== host.serverId || move.deviceId !== host.deviceId) continue;
    if (requests.get(id) === move.requestId) requests.delete(id);
    localMoveBackRequests.delete(move.requestId);
    setIncoming(id);
    state(id, 'cloud');
  }
  for (const [id, move] of Object.entries(useHandoffStore.getState().outgoing)) {
    if (move.serverId !== host.serverId || move.deviceId !== host.deviceId || requests.has(id)) continue;
    const location = conversations.find(item => item.id === id);
    const onDevice = !location || (location.location === 'device' && location.deviceId === host.deviceId);
    await setReadOnly(id, !onDevice);
    if (!onDevice) clearInputQueue(id);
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
