// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useChatStore } from '@/stores/chatStore';
import { useToastStore } from '@/stores/toastStore';
import { getI18n } from '@/i18n';
import * as approvals from '@/core/agent/ports/approvalBridge';
import * as permissions from '@/core/agent/permissionBridge';
import { deriveRunInteractionMode } from '@/core/agent/runInteractionMode';
import { clearGoalActivation, isGoalArmed } from '@/core/goal/goalActivation';
import * as goals from '@/core/goal/goalDriver';
import { drainQueuedInputs, enqueueUserInput, getQueuedInputs } from '@/core/agent/userInputQueue';
import { trackLocalDispatch } from './localDispatchHandoff';
import { cancelHandoff, getHandoffDeviceConnectors, handoffToCloud, moveBackToThisComputer, receiveHandoffReady, resumePendingHandoffs, useHandoffStore } from './handoff';
import readyFixture from '../../../protocol/fixtures/v1/handoff.ready.event.json';
import toCloudFixture from '../../../protocol/fixtures/v1/handoff.toCloud.request.json';

const env = vi.hoisted(() => ({
  call: vi.fn(), request: vi.fn(), findRunSessionForConversation: vi.fn(), updateIndexEntry: vi.fn(), atomicWriteText: vi.fn(),
  dispatch: vi.fn(),
  readConversationFiles: vi.fn(),
  loadIndex: vi.fn(),
  loadMessages: vi.fn(),
  installedFiles: new Map<string, string>(),
  meta: { id: 'notes', title: 'Notes', createdAt: 1, updatedAt: 2, messageCount: 1 },
}));
const packetFiles = () => ({
  'index.json': { version: 1, entries: { notes: env.meta } },
  'messages.jsonl': JSON.stringify({ id: 'message', role: 'user', content: 'Continue', timestamp: 1 }) + '\n',
  'stream-snapshot.json': null, 'checkpoint.json': null,
});
vi.mock('./connection', () => ({ cloudConnection: {
  call: env.call, getSnapshot: () => ({ status: 'connected', server: { deviceId: 'office', serverId: 'server' } }),
} }));
vi.mock('@/core/agent/agentLoopRunner', () => ({
  findHandoffRunSessions: () => [env.findRunSessionForConversation()].filter(Boolean), runAgentLoopDispatched: env.dispatch,
}));
vi.mock('@/core/sidecar/sidecarManager', () => ({ request: env.request }));
vi.mock('@/core/session/conversationStorage', async importOriginal => ({
  ...await importOriginal<typeof import('@/core/session/conversationStorage')>(),
  flushIndex: async () => {}, flushWrites: async () => {}, flushStreamSnapshots: async () => {},
  releaseConversationWriter: async () => {}, appendMessage: async () => {}, replaceMessageByIdStrict: async () => {},
  updateIndexEntry: env.updateIndexEntry, loadIndex: env.loadIndex,
  loadMessages: env.loadMessages,
}));
vi.mock('./conversationMirror', () => ({ allowConversationMirror: vi.fn(), readConversationFiles: env.readConversationFiles }));
vi.mock('./migrationManifest', () => ({
  deviceOnlyConnectors: () => [{ id: 'local', name: 'office' }, { id: 'other', name: 'unused' }],
}));
vi.mock('@/core/session/conversationFsRenderer', () => ({ rendererConversationFs: {
  mkdir: async () => {}, atomicWriteText: env.atomicWriteText, exists: async () => false,
  readTextFile: async (path: string) => env.installedFiles.get(path),
  remove: async (path: string) => { env.installedFiles.delete(path); },
} }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(readyFixture.params.payload.package.files['index.json'].entries['conversation-1'].updatedAt);
  drainQueuedInputs('notes');
  useHandoffStore.setState({ conversations: {}, outgoing: {}, incoming: {}, installed: {} });
  env.readConversationFiles.mockResolvedValue(packetFiles());
  env.loadIndex.mockResolvedValue({ version: 1, entries: { notes: env.meta } });
  env.installedFiles.clear();
  env.atomicWriteText.mockImplementation(async (path: string, data: string) => { env.installedFiles.set(path, data); });
  env.loadMessages.mockResolvedValue([JSON.parse(packetFiles()['messages.jsonl'])]);
  env.dispatch.mockResolvedValue({ reason: 'completed' });
  useChatStore.setState({ conversationIndex: { notes: env.meta } });
  env.call.mockImplementation(async (method: string) => {
    if (method === 'conversations.list') return { items: [] };
    if (method === 'handoff.pending') return { items: [], nextAfter: null };
    if (method === 'handoff.readCopy') return packetFiles();
    return { ok: true };
  });
});

afterEach(() => vi.useRealTimers());

it('rejects a recovered move that this computer never requested', async () => {
  const ready = { ...readyFixture.params.payload, conversationId: 'notes', deviceId: 'office', changes: [],
    package: { ...readyFixture.params.payload.package, files: packetFiles() } };
  env.call.mockResolvedValueOnce({ items: [{ conversationId: 'notes', requestId: ready.requestId, state: 'ready' }], nextAfter: null });
  await resumePendingHandoffs();
  expect(env.atomicWriteText).not.toHaveBeenCalled();
  expect(env.call).not.toHaveBeenCalledWith('handoff.pending.read', expect.anything());
  expect(env.dispatch).not.toHaveBeenCalled();
  expect(env.call).toHaveBeenCalledWith('handoff.cancel', expect.objectContaining({ conversationId: 'notes', requestId: ready.requestId }));
});

it('leaves an oversized conversation writable without sending the request', async () => {
  env.readConversationFiles.mockResolvedValueOnce({ ...packetFiles(), 'messages.jsonl': '本'.repeat(6 * 1024 * 1024) });
  await expect(handoffToCloud('notes')).rejects.toThrow('This conversation is too large to continue in the cloud.');
  expect(env.call).not.toHaveBeenCalledWith('handoff.toCloud', expect.anything());
  expect(env.updateIndexEntry).not.toHaveBeenCalled();
  expect(useHandoffStore.getState().conversations.notes).toBe('device');
});

it('shows the disk-space notice and cancels the matching pending move', async () => {
  vi.useFakeTimers();
  const requestId = readyFixture.params.payload.requestId;
  useHandoffStore.setState({ incoming: { notes: { serverId: 'server', deviceId: 'office', requestId } } });
  env.call.mockResolvedValueOnce({ items: [{ conversationId: 'notes', requestId, state: 'diskFull' }], nextAfter: null });
  await resumePendingHandoffs();
  const toast = useToastStore.getState().toasts.find(item => item.title === getI18n().diagnostic.errMap.permDiskFull);
  expect(toast?.type).toBe('error');
  expect(env.call).toHaveBeenCalledWith('handoff.cancel', expect.objectContaining({ conversationId: 'notes', requestId }));
  expect(env.atomicWriteText).not.toHaveBeenCalled();
  if (toast) useToastStore.getState().removeToast(toast.id);
});

it('restores local writing and queued messages if sending fails', async () => {
  enqueueUserInput('notes', 'Check the numbers');
  env.call.mockResolvedValueOnce({ items: [] }).mockRejectedValueOnce(new Error('Transport closed'));
  await expect(handoffToCloud('notes')).rejects.toThrow('Transport closed');
  expect(env.updateIndexEntry).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
  expect(useHandoffStore.getState().conversations.notes).toBe('device');
  expect(getQueuedInputs('notes').map(item => item.text)).toEqual(['Check the numbers']);
});

it('transfers local follow-ups in order and clears them on confirmation', async () => {
  enqueueUserInput('notes', 'Check the numbers');
  enqueueUserInput('notes', 'Update the chart');
  await handoffToCloud('notes');
  expect(env.call).toHaveBeenCalledWith('handoff.toCloud', expect.objectContaining({ package: expect.objectContaining({
    queuedInputs: [expect.objectContaining({ text: 'Check the numbers' }), expect.objectContaining({ text: 'Update the chart' })],
  }) }));
  expect(getQueuedInputs('notes')).toEqual([]);
});

it('keeps a queued team confirmation and its local authorization on this computer', async () => {
  enqueueUserInput('notes', 'Continue the team task', false, 'confirmation-1', true);
  await expect(handoffToCloud('notes')).rejects.toThrow('A queued message needs this computer.');
  expect(env.call).not.toHaveBeenCalledWith('handoff.toCloud', expect.anything());
  expect(getQueuedInputs('notes')).toMatchObject([{ text: 'Continue the team task', teamConfirmationRetryId: 'confirmation-1', continuesTeamTask: true }]);
});

it('lists device-only connectors used by the conversation before handoff', async () => {
  useChatStore.setState({ conversations: { notes: { ...env.meta, status: 'idle', messages: [
    { id: 'first', role: 'assistant', content: '', timestamp: 1, toolCalls: [
      { id: 'one', name: 'office__read', input: {} }, { id: 'two', name: 'office__list', input: {} },
    ] },
  ] } } });
  expect(await getHandoffDeviceConnectors('notes')).toEqual([{ id: 'local', name: 'office' }]);
});

it('cancels a move back while the current location is being read', async () => {
  const listing = Promise.withResolvers<{ items: { id: string; location: string }[] }>();
  env.call.mockImplementationOnce(() => listing.promise);
  const moving = moveBackToThisComputer('notes');
  await cancelHandoff('notes');
  listing.resolve({ items: [{ id: 'notes', location: 'cloud' }] });
  await moving;
  expect(env.call.mock.calls.map(([method]) => method)).toEqual(['conversations.list']);
  expect(useHandoffStore.getState().conversations.notes).toBe('cloud');
});

it.each([
  { source: 'a local request', interactionMode: 'foreground' },
  { source: 'a recovered request', interactionMode: 'background' },
])('continues a move back from $source as a $interactionMode task', async ({ source, interactionMode }) => {
  const id = 'notes';
  const ready = { ...readyFixture.params.payload, conversationId: id, deviceId: 'office', changes: [],
    package: { ...readyFixture.params.payload.package, files: packetFiles() } };
  if (source === 'a local request') {
    env.call.mockResolvedValueOnce({ items: [{ id, location: 'cloud' }] }).mockResolvedValueOnce({ ok: true });
    await moveBackToThisComputer(id);
    const [, { clientRequestId }] = env.call.mock.calls[1];
    await receiveHandoffReady({ ...ready, requestId: clientRequestId });
  } else {
    useHandoffStore.setState({ incoming: { [id]: { requestId: ready.requestId, serverId: 'server', deviceId: 'office' } } });
    const bytes = Buffer.from(JSON.stringify(ready));
    env.call.mockResolvedValueOnce({ items: [{ conversationId: 'earlier', requestId: 'different-request', state: 'preparing' }], nextAfter: 'earlier' })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ items: [{ conversationId: id, requestId: ready.requestId, state: 'ready' }], nextAfter: null })
      .mockResolvedValueOnce({ data: bytes.subarray(0, 20).toString('base64'), nextOffset: 20 })
      .mockResolvedValueOnce({ data: bytes.subarray(20).toString('base64'), nextOffset: null });
    await resumePendingHandoffs();
    expect(env.call).toHaveBeenCalledWith('handoff.pending.read', { conversationId: id, requestId: ready.requestId, offset: 20 });
  }
  expect(env.call).toHaveBeenCalledWith('handoff.toDevice.complete', expect.objectContaining({ conversationId: id }));
  expect(useChatStore.getState().conversations[id].readOnly).toBe(false);
  expect(env.dispatch).toHaveBeenCalledExactlyOnceWith(id, expect.stringContaining('Continue from the last completed step'),
    expect.objectContaining({ hiddenHandoffMessage: true }));
  expect(deriveRunInteractionMode(env.dispatch.mock.calls[0][2])).toBe(interactionMode);
});

it('continues the restored queue after exiting between two desktop dispatches', async () => {
  const id = 'notes';
  env.call.mockResolvedValueOnce({ items: [{ id, location: 'cloud' }] }).mockResolvedValueOnce({ ok: true });
  await moveBackToThisComputer(id);
  const [, { clientRequestId: requestId }] = env.call.mock.calls[1];
  const firstMessage = { id: `handoff-${requestId}-0`, role: 'user', content: 'Check the numbers', timestamp: env.meta.updatedAt };
  const pendingId = `handoff-${requestId}-1`;
  const pending = { id: pendingId, role: 'user', runId: pendingId, runState: 'pending', clientMessageId: pendingId, content: 'Update the chart', timestamp: env.meta.updatedAt };
  env.dispatch.mockResolvedValueOnce({ reason: 'completed' }).mockImplementationOnce(async () => {
    env.loadMessages.mockResolvedValue([firstMessage, pending]);
    throw new Error('Renderer exited before preparing the pending message');
  });
  const ready = { ...readyFixture.params.payload, conversationId: id, requestId, deviceId: 'office', changes: [],
    package: { ...readyFixture.params.payload.package, files: packetFiles(), queuedInputs: [
      { id: 'first', text: 'Check the numbers', timestamp: 1 }, { id: 'second', text: 'Update the chart', timestamp: 2 },
    ] } };
  await expect(receiveHandoffReady(ready)).rejects.toThrow('Renderer exited');
  const storage = localStorage.getItem('abu-cloud-handoff')!;
  expect(JSON.parse(storage)).toMatchObject({ version: 2, state: { installed: { [id]: { completed: true } } } });
  useHandoffStore.setState({ installed: {}, incoming: {} });
  localStorage.setItem('abu-cloud-handoff', storage);
  await useHandoffStore.persist.rehydrate();
  env.dispatch.mockClear();
  await resumePendingHandoffs();
  expect(env.dispatch.mock.calls.map(([, message]) => message)).toEqual([
    'Update the chart', 'The conversation has moved to this computer. Continue from the last completed step.',
  ]);
  expect(env.dispatch).toHaveBeenNthCalledWith(1, id, pending.content, expect.objectContaining({ handoffMessageId: pendingId, loopId: pendingId }));
  expect(env.call.mock.calls.filter(([method]) => method === 'handoff.toDevice.complete')).toHaveLength(1);
  expect(useHandoffStore.getState().installed[id]).toBeUndefined();
});

it('does not repeat a handoff turn if the app exited after preparation could execute a command', async () => {
  const id = 'notes';
  env.call.mockResolvedValueOnce({ items: [{ id, location: 'cloud' }] }).mockResolvedValueOnce({ ok: true });
  await moveBackToThisComputer(id);
  const [, { clientRequestId: requestId }] = env.call.mock.calls[1];
  env.dispatch.mockImplementationOnce(async (_id, message, options) => {
    const { handoffMessageId, onHandoffDispatchReady } = options;
    env.loadMessages.mockResolvedValue([{ id: handoffMessageId, role: 'user', runId: handoffMessageId,
      runState: 'pending', content: message, timestamp: env.meta.updatedAt }]);
    onHandoffDispatchReady();
    throw new Error('Renderer exited during preparation');
  });
  const ready = { ...readyFixture.params.payload, conversationId: id, requestId, deviceId: 'office', changes: [],
    package: { ...readyFixture.params.payload.package, files: packetFiles() } };
  await expect(receiveHandoffReady(ready)).rejects.toThrow('Renderer exited during preparation');
  await useHandoffStore.persist.rehydrate();
  await resumePendingHandoffs();
  expect(env.dispatch).toHaveBeenCalledTimes(1);
  expect(useChatStore.getState().conversations[id].messages).toContainEqual(expect.objectContaining({
    id: `handoff-${requestId}-continue`, runState: 'interrupted', runInterruptCause: 'app_exit',
  }));
});

it('restores an armed goal when the app exits before its first desktop round', async () => {
  const id = 'notes';
  const goal = toCloudFixture.params.package.goal;
  using round = vi.spyOn(goals, 'startNextRound').mockRejectedValueOnce(new Error('Renderer exited')).mockResolvedValue(undefined);
  env.call.mockResolvedValueOnce({ items: [{ id, location: 'cloud' }] }).mockResolvedValueOnce({ ok: true });
  await moveBackToThisComputer(id);
  const [, { clientRequestId: requestId }] = env.call.mock.calls[1];
  const ready = { ...readyFixture.params.payload, conversationId: id, requestId, deviceId: 'office', changes: [],
    package: { ...readyFixture.params.payload.package, files: packetFiles(), goal } };
  try {
    await expect(receiveHandoffReady(ready)).rejects.toThrow('Renderer exited');
    expect(useHandoffStore.getState().installed[id]?.completed).toBe(true);
    clearGoalActivation(id);
    await useHandoffStore.persist.rehydrate();
    await resumePendingHandoffs();
    expect(isGoalArmed(id, goal.state.id)).toBe(true);
    expect(round).toHaveBeenCalledTimes(2);
    expect(env.dispatch).not.toHaveBeenCalled();
    expect(useHandoffStore.getState().installed[id]).toBeUndefined();
  } finally {
    clearGoalActivation(id);
  }
});

it('re-arms an active goal that completed its first round before the app exited', async () => {
  const id = 'notes';
  const goal = toCloudFixture.params.package.goal;
  const advanced = { ...goal.state, roundsStarted: goal.state.roundsStarted + 1 };
  using kick = vi.spyOn(goals, 'kickGoalDriver').mockImplementation(() => {});
  using round = vi.spyOn(goals, 'startNextRound').mockImplementationOnce(async (_id, handoff) => {
    handoff?.onHandoffDispatchReady?.();
    env.loadIndex.mockResolvedValue({ version: 1, entries: { notes: { ...env.meta, goal: advanced } } });
    env.loadMessages.mockResolvedValue([{ id: handoff?.handoffMessageId, role: 'user', content: 'Continue', timestamp: 2,
      runState: 'completed', goalRound: { goalId: advanced.id, round: advanced.roundsStarted } }]);
    throw new Error('Renderer exited after the first round completed');
  });
  env.call.mockResolvedValueOnce({ items: [{ id, location: 'cloud' }] }).mockResolvedValueOnce({ ok: true });
  await moveBackToThisComputer(id);
  const [, { clientRequestId: requestId }] = env.call.mock.calls[1];
  const ready = { ...readyFixture.params.payload, conversationId: id, requestId, deviceId: 'office', changes: [],
    package: { ...readyFixture.params.payload.package, files: packetFiles(), goal } };
  try {
    await expect(receiveHandoffReady(ready)).rejects.toThrow('Renderer exited after the first round completed');
    clearGoalActivation(id);
    await useHandoffStore.persist.rehydrate();
    await resumePendingHandoffs();
    expect(isGoalArmed(id, advanced.id)).toBe(true);
    expect(round).toHaveBeenCalledTimes(1);
    expect(kick).toHaveBeenCalledWith(id);
    expect(useHandoffStore.getState().installed[id]).toBeUndefined();
  } finally {
    clearGoalActivation(id);
  }
});

it('validates a returned plan before installing the conversation files', async () => {
  const id = readyFixture.params.payload.conversationId;
  env.call.mockResolvedValueOnce({ items: [{ id, location: 'cloud' }] }).mockResolvedValueOnce({ ok: true });
  await moveBackToThisComputer(id);
  const [, { clientRequestId }] = env.call.mock.calls[1];
  const ready = readyFixture.params.payload;
  await expect(receiveHandoffReady({ ...ready, deviceId: 'office', requestId: clientRequestId, changes: [],
    package: { ...ready.package, plannedSteps: [{}] } })).rejects.toThrow();
  expect(env.atomicWriteText).not.toHaveBeenCalled();
  await cancelHandoff(id);
});

it('withdraws a file permission that opens after the boundary request', async () => {
  const watching = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const controller = new AbortController();
  trackLocalDispatch('notes', finished.promise)!();
  const subscribe = permissions.subscribeUserQuestion;
  using observer = vi.spyOn(permissions, 'subscribeUserQuestion').mockImplementation(callback => {
    const stop = subscribe(callback);
    watching.resolve();
    return stop;
  });
  env.findRunSessionForConversation.mockReturnValue({ runId: 'active', shellAbortController: controller });
  env.request.mockResolvedValue({ accepted: true });
  const move = handoffToCloud('notes');
  await watching.promise;
  const answer = approvals.request('file-permission', { id: 'read-note', conversationId: 'notes',
    payload: { path: '/Documents/note', capability: 'read', toolName: 'read_file' } });
  try {
    expect(observer).toHaveBeenCalledOnce();
    expect(controller.signal.aborted).toBe(true);
  } finally {
    approvals.resolve('file-permission', 'read-note', false);
    await answer;
    finished.resolve();
    await move;
  }
});

it.each([true, false])('waits for the complete local step before transferring ownership (cancel=%s)', async cancel => {
  let finish!: () => void;
  const terminalPromise = new Promise<void>(resolve => { finish = resolve; });
  trackLocalDispatch('notes', terminalPromise)!();
  env.findRunSessionForConversation.mockReturnValue({ runId: 'active', terminalPromise });
  let stopRequested!: () => void;
  const stopped = new Promise<void>(resolve => { stopRequested = resolve; });
  env.request.mockImplementation(async () => { stopRequested(); return { accepted: true }; });
  const move = handoffToCloud('notes');
  await stopped;
  expect(useHandoffStore.getState().conversations.notes).toBe('waitingForCloudBoundary');
  expect(env.call.mock.calls.map(([method]) => method)).toEqual(['conversations.list']);
  if (cancel) {
    await cancelHandoff('notes');
    await move;
    expect(env.request).toHaveBeenCalledWith('agent.cancelStopAtStepBoundary', { runId: 'active' });
    expect(env.updateIndexEntry).not.toHaveBeenCalled();
    expect(useHandoffStore.getState().conversations.notes).toBe('device');
    finish();
  } else {
    finish();
    await move;
    expect(env.call.mock.calls.map(([method]) => method)).toEqual(['conversations.list', 'handoff.toCloud', 'handoff.readCopy']);
    expect(env.updateIndexEntry).toHaveBeenCalledWith({ ...env.meta, readOnly: true });
    expect(useHandoffStore.getState().conversations.notes).toBe('cloud');
  }
});

it('cancels a remote handoff when its authorization is withdrawn at a step boundary', async () => {
  const finished = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const controller = new AbortController();
  trackLocalDispatch('notes', finished.promise)!();
  env.findRunSessionForConversation.mockReturnValue({ runId: 'active', terminalPromise: finished.promise });
  env.request.mockImplementation(async (method: string) => {
    if (method === 'agent.stopAtStepBoundary') stopped.resolve();
    return { accepted: true };
  });
  const move = handoffToCloud('notes', controller.signal);
  try {
    await stopped.promise;
    controller.abort();
    await move;
    expect(env.request).toHaveBeenCalledWith('agent.cancelStopAtStepBoundary', { runId: 'active' });
    expect(env.call).not.toHaveBeenCalledWith('handoff.toCloud', expect.anything());
    expect(useHandoffStore.getState().conversations.notes).toBe('device');
  } finally {
    finished.resolve();
  }
});
