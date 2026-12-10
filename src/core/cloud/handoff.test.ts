import { beforeEach, expect, it, vi } from 'vitest';
import { useChatStore } from '@/stores/chatStore';
import * as approvals from '@/core/agent/ports/approvalBridge';
import * as permissions from '@/core/agent/permissionBridge';
import { deriveRunInteractionMode } from '@/core/agent/runInteractionMode';
import { trackLocalDispatch } from './localDispatchHandoff';
import { cancelHandoff, getHandoffDeviceConnectors, handoffToCloud, moveBackToThisComputer, receiveHandoffReady, resumePendingHandoffs, useHandoffStore } from './handoff';
import readyFixture from '../../../protocol/fixtures/v1/handoff.ready.event.json';

const env = vi.hoisted(() => ({
  call: vi.fn(), request: vi.fn(), findRunSessionForConversation: vi.fn(), updateIndexEntry: vi.fn(), atomicWriteText: vi.fn(),
  dispatch: vi.fn(),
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
  releaseConversationWriter: async () => {}, appendMessage: async () => {},
  updateIndexEntry: env.updateIndexEntry, loadIndex: async () => ({ version: 1, entries: { notes: env.meta } }),
  loadMessages: async () => [JSON.parse(packetFiles()['messages.jsonl'])],
}));
vi.mock('./conversationMirror', () => ({ readConversationFiles: async () => packetFiles() }));
vi.mock('./migrationManifest', () => ({
  deviceOnlyConnectors: () => [{ id: 'local', name: 'office' }, { id: 'other', name: 'unused' }],
}));
vi.mock('@/core/session/conversationFsRenderer', () => ({ rendererConversationFs: {
  mkdir: async () => {}, atomicWriteText: env.atomicWriteText, exists: async () => false,
} }));

beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState({ conversationIndex: { notes: env.meta } });
  env.call.mockImplementation(async (method: string) => {
    if (method === 'conversations.list') return { items: [] };
    if (method === 'handoff.readCopy') return packetFiles();
    return { ok: true };
  });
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
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(readyFixture.params.payload.package.files['index.json'].entries['conversation-1'].updatedAt);
  try {
    const id = 'notes';
    const ready = { ...readyFixture.params.payload, conversationId: id, deviceId: 'office', changes: [],
      package: { ...readyFixture.params.payload.package, files: packetFiles() } };
    if (source === 'a local request') {
      env.call.mockResolvedValueOnce({ items: [{ id, location: 'cloud' }] }).mockResolvedValueOnce({ ok: true });
      await moveBackToThisComputer(id);
      const [, { clientRequestId }] = env.call.mock.calls[1];
      await receiveHandoffReady({ ...ready, requestId: clientRequestId });
    } else {
      env.call.mockResolvedValueOnce({ items: [{ conversationId: id, requestId: ready.requestId, ready }] });
      await resumePendingHandoffs();
    }
    expect(env.call).toHaveBeenCalledWith('handoff.toDevice.complete', expect.objectContaining({ conversationId: id }));
    expect(useChatStore.getState().conversations[id].readOnly).toBe(false);
    expect(env.dispatch).toHaveBeenCalledExactlyOnceWith(id, expect.stringContaining('Continue from the last completed step'),
      expect.objectContaining({ hiddenHandoffMessage: true }));
    expect(deriveRunInteractionMode(env.dispatch.mock.calls[0][2])).toBe(interactionMode);
  } finally {
    vi.useRealTimers();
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
