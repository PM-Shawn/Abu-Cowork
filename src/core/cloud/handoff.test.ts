// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useChatStore } from '@/stores/chatStore';
import { useToastStore } from '@/stores/toastStore';
import { getI18n } from '@/i18n';
import * as approvals from '@/core/agent/ports/approvalBridge';
import * as permissions from '@/core/agent/permissionBridge';
import { deriveRunInteractionMode } from '@/core/agent/runInteractionMode';
import { clearGoalActivation, isGoalArmed } from '@/core/goal/goalActivation';
import * as goals from '@/core/goal/goalDriver';
import { clearInputQueue, drainQueuedInputs, enqueueUserInput, getQueuedInputs, removeQueuedInput } from '@/core/agent/userInputQueue';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { CloudRpcError } from './client';
import { cloudConnection } from './connection';
import { deleteCloudConversation } from './conversationDeletion';
import { trackLocalDispatch } from './localDispatchHandoff';
import { pickAndWriteBackMissingFolder, sendCloudTaskFromConversation } from './cloudTaskRuntime';
import { cancelHandoff, getHandoffDeviceConnectors, handoffToCloud, moveBackToThisComputer, receiveHandoffReady, refreshCloudCopy, resumePendingHandoffs, useHandoffStore } from './handoff';
import readyFixture from '../../../protocol/fixtures/v1/handoff.ready.event.json';
import toCloudFixture from '../../../protocol/fixtures/v1/handoff.toCloud.request.json';

const env = vi.hoisted(() => ({
  call: vi.fn(), request: vi.fn(), findRunSessionForConversation: vi.fn(), updateIndexEntry: vi.fn(), atomicWriteText: vi.fn(),
  dispatch: vi.fn(), status: 'connected', serverId: 'server', dataEpoch: 'epoch-1',
  readConversationFiles: vi.fn(),
  mirrorReclaimedConversation: vi.fn(async () => {}),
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
  call: env.call, getSnapshot: () => ({ status: env.status, server: { deviceId: 'office', serverId: env.serverId } }),
  connectionClock: () => env.status === 'connected' ? { hello: { dataEpoch: env.dataEpoch }, correction: 0 } : null,
  prepareCall: (method: string, params: unknown) => ({
    line: JSON.stringify({ jsonrpc: '2.0', id: 9, method, params }) + '\n', send: () => env.call(method, params),
  }),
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
vi.mock('./conversationMirror', () => ({
  allowConversationMirror: vi.fn(), mirrorAllowed: () => false, readConversationFiles: env.readConversationFiles, mirrorReclaimedConversation: env.mirrorReclaimedConversation,
}));
vi.mock('./migrationManifest', () => ({
  deviceOnlyConnectors: () => [{ id: 'local', name: 'office' }, { id: 'other', name: 'unused' }],
}));
// The write-back's undo copies are files of the main process.
vi.mock('@/core/session/turnChanges', async importOriginal => ({
  ...await importOriginal<typeof import('@/core/session/turnChanges')>(), beginTurn: async () => {}, endTurn: async () => {},
}));
vi.mock('@/utils/aiEditSnapshots', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/aiEditSnapshots')>(), snapshotBeforeAiEdit: async () => {},
}));
vi.mock('@/core/session/conversationFsRenderer', () => ({ rendererConversationFs: {
  mkdir: async () => {}, atomicWriteText: env.atomicWriteText, exists: async () => false,
  readTextFile: async (path: string) => env.installedFiles.get(path),
  remove: async (path: string) => { env.installedFiles.delete(path); },
} }));

beforeEach(() => {
  env.status = 'connected';
  env.serverId = 'server';
  env.dataEpoch = 'epoch-1';
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(readyFixture.params.payload.package.files['index.json'].entries['conversation-1'].updatedAt);
  drainQueuedInputs('notes');
  useHandoffStore.setState({ conversations: {}, outgoing: {}, incoming: {}, installed: {}, epochs: {}, sent: {}, serverConversations: {} });
  useCloudTaskStore.setState({ links: {}, writeBackTurns: {}, uploadRequests: {}, conversations: {}, sends: {}, needsFolder: {}, resultFiles: {} });
  env.readConversationFiles.mockResolvedValue(packetFiles());
  env.loadIndex.mockResolvedValue({ version: 1, entries: { notes: env.meta } });
  env.installedFiles.clear();
  env.atomicWriteText.mockImplementation(async (path: string, data: string) => { env.installedFiles.set(path, data); });
  env.loadMessages.mockResolvedValue([JSON.parse(packetFiles()['messages.jsonl'])]);
  env.dispatch.mockResolvedValue({ reason: 'completed' });
  useChatStore.setState({ conversationIndex: { notes: env.meta } });
  env.call.mockImplementation(async (method: string) => {
    if (method === 'conversations.list') return { items: [], deletedIds: [], deletedCursor: 0 };
    if (method === 'handoff.pending') return { items: [], nextAfter: null };
    if (method === 'handoff.readCopy') return { data: Buffer.from(JSON.stringify(packetFiles())).toString('base64'), nextOffset: null };
    return { ok: true };
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The main process's side of `abu:cloud`, answering each action from `answers`. */
function installHost(answers: Record<string, (request: Record<string, unknown>) => unknown>) {
  const host = vi.fn(async (action: string, request: Record<string, unknown> = {}) => {
    const answer = answers[action];
    if (!answer) throw new Error(`unexpected host action ${action}`);
    return { ok: true, value: answer(request) };
  });
  vi.stubGlobal('__ABU_SHELL__', { cloud: host });
  return host;
}

const NOTES_FOLDER = '/Users/demo/notes';
const REPORT = { path: 'report.md', kind: 'created' as const, newSha256: 'a'.repeat(64), size: 5, executable: false };
const NOT_BROUGHT_BACK = [{ name: 'a:b.txt', reason: 'nameConflict' as const }];

/**
 * The main process holding `folders` as the folders on disk: a write-back writes into the folder
 * it holds for the conversation (`registered`), and 「选择存放位置」 hands out `picks` in turn.
 */
function installWriteBackHost(folders: Set<string>, registered: { root: string | null }, picks: (string | null)[] = []) {
  return installHost({
    'writeBack.folder': () => registered.root,
    'writeBack.chooseFolder': () => {
      const picked = picks.shift() ?? null;
      if (picked !== null) registered.root = picked;
      return picked;
    },
    'writeBack.list': () => [],
    'writeBack.save': () => null,
    'writeBack.forget': () => null,
    'writeBack.inspect': (request) => request.root === registered.root && folders.has(String(request.root))
      ? { rootExists: true, rootIdentity: { device: 1, inode: 2 }, files: { 'report.md': { kind: 'absent' } } }
      : { rootExists: false, files: {} },
    'writeBack.cached': () => true,
    'writeBack.place': (request) => ({ placed: true, path: request.path }),
  });
}

/** The server: a conversation in the cloud with `REPORT` changed, ready to move back. */
function answerMoveBack(conversationId: string) {
  env.call.mockImplementation(async (method: string) => {
    if (method === 'conversations.list') return { items: [{ id: conversationId, location: 'cloud' }], deletedIds: [], deletedCursor: 0 };
    if (method === 'handoff.pending') return { items: [], nextAfter: null };
    if (method === 'results.changes') return { revision: 1, changes: [REPORT], excluded: NOT_BROUGHT_BACK };
    return { ok: true };
  });
}

function readyToMoveBack(conversationId: string, requestId: string, files = packetFiles()) {
  return { ...readyFixture.params.payload, conversationId, deviceId: 'office', requestId, changes: [REPORT],
    package: { ...readyFixture.params.payload.package, files } };
}

it('keeps the folder it sent as the one the results come back to', async () => {
  const meta = { ...env.meta, workspacePath: NOTES_FOLDER };
  env.loadIndex.mockResolvedValue({ version: 1, entries: { notes: meta } });
  useChatStore.setState({ conversationIndex: { notes: meta } });
  const record = {
    kind: 'upload', clientRequestId: 'upload-1', serverId: 'server', handoffConversationId: 'notes',
    scan: { root: NOTES_FOLDER, totalBytes: 0, files: [], excluded: [] },
    task: { message: 'Continue the conversation.', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } },
    commitRequestId: 'commit-1', createRequestId: 'create-1', putRequestIds: {}, uploadId: null, confirmed: [], state: 'uploading',
  };
  const host = installHost({
    'upload.list': () => [record],
    'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
    'upload.created': () => null,
  });
  env.call.mockImplementation(async (method: string) => {
    if (method === 'conversations.list') return { items: [], deletedIds: [], deletedCursor: 0 };
    if (method === 'uploads.begin') return { uploadId: 'upload-on-server', missing: [] };
    if (method === 'handoff.readCopy') return { data: Buffer.from(JSON.stringify(packetFiles())).toString('base64'), nextOffset: null };
    return { ok: true };
  });
  await handoffToCloud('notes');
  expect(env.call).toHaveBeenCalledWith('handoff.toCloud', expect.objectContaining({ uploadId: 'upload-on-server' }));
  expect(host).toHaveBeenCalledWith('upload.created', { serverId: 'server', clientRequestId: 'upload-1', conversationId: 'notes' });
  expect(host.mock.calls.map(([action]) => action)).not.toContain('upload.forget');
});

it('refuses 交给云端继续 for a conversation already in the cloud or gone, and leaves where it is as it was', async () => {
  const sent = { serverId: 'server', deviceId: 'office', requestId: 'r1', queuedInputs: [], messageCount: 1 };
  useChatStore.setState({ conversationIndex: { notes: { ...env.meta, readOnly: true } } });
  useHandoffStore.setState({ conversations: { notes: 'cloud' }, sent: { notes: sent } });
  const phases: unknown[] = [];
  const stop = useHandoffStore.subscribe((store) => phases.push(store.conversations.notes));

  await expect(handoffToCloud('notes')).rejects.toThrow('This conversation is unavailable for handoff');
  useChatStore.setState({ conversationIndex: {} });
  await expect(handoffToCloud('notes')).rejects.toThrow('This conversation is unavailable for handoff');
  stop();
  expect(phases).toEqual([]);
  expect(useHandoffStore.getState().conversations.notes).toBe('cloud');
  expect(env.call).not.toHaveBeenCalled();
  // No move is left claimed: once the conversation is on this computer again it moves as before.
  useChatStore.setState({ conversationIndex: { notes: env.meta } });
  useHandoffStore.setState({ conversations: { notes: 'device' }, sent: {} });
  await handoffToCloud('notes');
  expect(env.call).toHaveBeenCalledWith('handoff.toCloud', expect.objectContaining({ conversationId: 'notes' }));
  expect(useHandoffStore.getState().conversations.notes).toBe('cloud');
});

it('forgets the folder upload of a move to the cloud that stopped or that the server refused, so no task is made of it later', async () => {
  const meta = { ...env.meta, workspacePath: NOTES_FOLDER };
  env.loadIndex.mockResolvedValue({ version: 1, entries: { notes: meta } });
  useChatStore.setState({ conversationIndex: { notes: meta } });
  const record = {
    kind: 'upload', clientRequestId: 'upload-1', serverId: 'server', handoffConversationId: 'notes',
    scan: { root: NOTES_FOLDER, totalBytes: 1, files: [{ path: 'a.txt', localPath: 'a.txt', kind: 'file', size: 1, sha256: 'a'.repeat(64), mtime: 1, executable: false, chunks: ['a'.repeat(64)] }], excluded: [] },
    task: { message: 'Continue the conversation.', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } },
    commitRequestId: 'commit-1', createRequestId: 'create-1', putRequestIds: {}, uploadId: null, confirmed: [], state: 'uploading',
  };
  const host = installHost({
    'upload.list': () => [],
    'upload.prepare': () => record,
    'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
    'upload.forget': () => null,
  });

  // The connection drops in the middle of the upload.
  env.call.mockImplementation(async (method: string) => {
    if (method === 'conversations.list') return { items: [] };
    if (method === 'uploads.begin') return { uploadId: 'upload-on-server', missing: ['a'.repeat(64)] };
    if (method === 'uploads.put') throw new Error('The connection closed');
    return { ok: true };
  });
  await expect(handoffToCloud('notes')).rejects.toThrow('The connection closed');
  expect(host).toHaveBeenCalledWith('upload.forget', { serverId: 'server', clientRequestId: 'upload-1' });
  expect(useHandoffStore.getState().conversations.notes).toBe('device');

  // The server refuses the move once the folder is there.
  host.mockClear();
  env.call.mockImplementation(async (method: string) => {
    if (method === 'conversations.list') return { items: [] };
    if (method === 'uploads.begin') return { uploadId: 'upload-on-server', missing: [] };
    if (method === 'handoff.toCloud') throw new CloudRpcError(-32_000, 'refused');
    return { ok: true };
  });
  await expect(handoffToCloud('notes')).rejects.toThrow('refused');
  expect(host).toHaveBeenCalledWith('upload.forget', { serverId: 'server', clientRequestId: 'upload-1' });
  expect(useHandoffStore.getState().conversations.notes).toBe('device');
});

it('writes the changed files back into the folder the conversation came from when it moves back', async () => {
  const requestId = readyFixture.params.payload.requestId;
  useChatStore.setState({ conversationIndex: { notes: { ...env.meta, readOnly: true, workspacePath: NOTES_FOLDER } } });
  useHandoffStore.setState({ incoming: { notes: { serverId: 'server', deviceId: 'office', requestId } } });
  const host = installWriteBackHost(new Set([NOTES_FOLDER]), { root: NOTES_FOLDER });
  answerMoveBack('notes');
  await receiveHandoffReady(readyToMoveBack('notes', requestId));
  expect(host).toHaveBeenCalledWith('writeBack.place', expect.objectContaining({
    root: NOTES_FOLDER, path: 'report.md', conversationId: 'notes', turnConversationId: 'notes',
  }));
  expect(env.call).toHaveBeenCalledWith('results.applied', expect.objectContaining({ conversationId: 'notes', revision: 1 }));
  expect(env.call).toHaveBeenCalledWith('handoff.toDevice.complete', expect.objectContaining({ conversationId: 'notes' }));
  expect(useHandoffStore.getState().conversations.notes).toBe('device');
  expect(useCloudTaskStore.getState().writeBackTurns.notes.at(-1)).toMatchObject({ loopId: expect.any(String), excluded: NOT_BROUGHT_BACK });
});

it('asks where to put the files when the original folder is gone, waits through a cancelled choice and writes into the folder picked', async () => {
  const requestId = readyFixture.params.payload.requestId;
  useChatStore.setState({ conversationIndex: { notes: { ...env.meta, readOnly: true, workspacePath: NOTES_FOLDER } } });
  useHandoffStore.setState({ incoming: { notes: { serverId: 'server', deviceId: 'office', requestId } } });
  const picked = '/Users/demo/new place';
  const host = installWriteBackHost(new Set([picked]), { root: NOTES_FOLDER }, [null, picked]);
  answerMoveBack('notes');
  await receiveHandoffReady(readyToMoveBack('notes', requestId));
  expect(useHandoffStore.getState().conversations.notes).toBe('needsFolder');
  expect(useCloudTaskStore.getState().needsFolder.notes).toBe(true);
  expect(env.call).not.toHaveBeenCalledWith('handoff.toDevice.complete', expect.anything());

  await pickAndWriteBackMissingFolder(cloudConnection, 'notes', '选择存放位置');
  expect(host).toHaveBeenCalledWith('writeBack.chooseFolder', { serverId: 'server', conversationId: 'notes', title: '选择存放位置' });
  expect(useHandoffStore.getState().conversations.notes).toBe('needsFolder');
  expect(useCloudTaskStore.getState().needsFolder.notes).toBe(true);
  expect(host.mock.calls.map(([action]) => action)).not.toContain('writeBack.place');

  await pickAndWriteBackMissingFolder(cloudConnection, 'notes', '选择存放位置');
  expect(host).toHaveBeenCalledWith('writeBack.place', expect.objectContaining({ root: picked, path: 'report.md', turnConversationId: 'notes' }));
  expect(env.call).toHaveBeenCalledWith('handoff.toDevice.complete', expect.objectContaining({ conversationId: 'notes' }));
  expect(useHandoffStore.getState().conversations.notes).toBe('device');
  expect(useCloudTaskStore.getState().needsFolder.notes).toBeUndefined();
  expect(useChatStore.getState().conversationIndex.notes.workspacePath).toBe(picked);
});

it('keeps a new cloud task as a conversation in the cloud and moves it back to this computer', async () => {
  const cloudId = 'cloud-9';
  const cloudFiles = () => ({ ...packetFiles(), 'index.json': { version: 1, entries: { [cloudId]: { ...env.meta, id: cloudId, title: 'Weekly report' } } } });
  useChatStore.setState({ conversationIndex: { notes: { ...env.meta, workspacePath: NOTES_FOLDER } } });
  const host = installWriteBackHost(new Set([NOTES_FOLDER]), { root: NOTES_FOLDER });
  env.call.mockImplementation(async (method: string, params: { conversationId?: string }) => {
    if (method === 'tasks.create') return { conversationId: cloudId };
    if (method === 'conversations.list') return { items: [{ id: cloudId, location: 'cloud', locationRevision: 1 }], deletedIds: [], deletedCursor: 0 };
    if (method === 'handoff.readCopy' && params.conversationId === cloudId) {
      return { data: Buffer.from(JSON.stringify(cloudFiles())).toString('base64'), nextOffset: null };
    }
    if (method === 'results.changes') return { revision: 1, changes: [REPORT], excluded: [] };
    return { ok: true };
  });
  await sendCloudTaskFromConversation(cloudConnection, 'notes', {
    task: { message: 'Prepare the weekly report.', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } },
    localFolderPath: null, attachments: [], messageId: 'message',
  });

  // The same record as a conversation this computer moved to the cloud.
  expect(useCloudTaskStore.getState().links.notes).toEqual({ cloudId, serverId: 'server' });
  expect(env.updateIndexEntry).toHaveBeenCalledWith(expect.objectContaining({ id: 'notes', readOnly: true }));
  expect(useHandoffStore.getState()).toMatchObject({
    conversations: { notes: 'cloud' },
    sent: { notes: { serverId: 'server', deviceId: 'office', requestId: expect.any(String), queuedInputs: [], messageCount: 1 } },
    serverConversations: { notes: { serverId: 'server', conversationId: cloudId } },
  });
  expect(env.call).toHaveBeenCalledWith('handoff.readCopy', { conversationId: cloudId, offset: 0 });
  expect(useChatStore.getState().conversationIndex.notes).toMatchObject({ id: 'notes', title: 'Weekly report', readOnly: true });
  expect(useChatStore.getState().conversationIndex[cloudId]).toBeUndefined();

  await moveBackToThisComputer('notes');
  const [, request] = env.call.mock.calls.find(([method]) => method === 'handoff.toDevice.request')!;
  expect(request).toMatchObject({ conversationId: cloudId, deviceId: 'office', locationRevision: 1 });
  await receiveHandoffReady(readyToMoveBack(cloudId, request.clientRequestId, cloudFiles()));
  expect(host).toHaveBeenCalledWith('writeBack.place', expect.objectContaining({ root: NOTES_FOLDER, conversationId: cloudId, turnConversationId: 'notes' }));
  expect(env.call).toHaveBeenCalledWith('handoff.toDevice.complete', expect.objectContaining({ conversationId: cloudId }));
  expect(useChatStore.getState().conversations.notes).toMatchObject({ id: 'notes', readOnly: false });
  expect(useChatStore.getState().conversations[cloudId]).toBeUndefined();
  expect(useHandoffStore.getState().conversations.notes).toBe('device');
  expect(useHandoffStore.getState().sent.notes).toBeUndefined();
  // Back on this computer: no longer a cloud task, and still the same conversation on the server.
  expect(useCloudTaskStore.getState().links.notes).toBeUndefined();
  expect(useHandoffStore.getState().serverConversations.notes).toEqual({ serverId: 'server', conversationId: cloudId });
});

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

it('takes back the conversations it can write whose places a restored server brought back from before the restore', async () => {
  env.loadIndex.mockResolvedValue({ version: 1, entries: {
    notes: env.meta, copy: { ...env.meta, id: 'copy', readOnly: true }, local: { ...env.meta, id: 'local' },
  } });
  const places = new Map<string, { location: string; deviceId?: string; locationCurrent: boolean }>([
    ['notes', { location: 'device', deviceId: 'office', locationCurrent: true }], ['copy', { location: 'cloud', locationCurrent: true }],
    ['elsewhere', { location: 'cloud', locationCurrent: true }], ['local', { location: 'device', deviceId: 'office', locationCurrent: true }],
  ]);
  env.call.mockImplementation(async (method: string, params: { conversationId: string }) => {
    if (method === 'conversations.list') return { items: [...places].map(([id, place]) => ({ id, ...place })), deletedIds: [], deletedCursor: 0 };
    if (method === 'handoff.pending') return { items: [], nextAfter: null };
    if (method === 'handoff.reclaim') places.set(params.conversationId, { location: 'device', deviceId: 'office', locationCurrent: true });
    return { ok: true };
  });
  const reclaimed = () => env.call.mock.calls.filter(([method]) => method === 'handoff.reclaim').map(([, params]) => params.conversationId);
  // Every place was set under the server's current number.
  await resumePendingHandoffs();
  expect(reclaimed()).toEqual([]);
  expect(env.updateIndexEntry).not.toHaveBeenCalled();
  expect(useHandoffStore.getState().epochs).toEqual({ server: { dataEpoch: 'epoch-1', deletedCursor: 0 } });
  // The server restored a backup: each place it shows comes from before the restore.
  env.dataEpoch = 'epoch-2';
  for (const [id, place] of places) places.set(id, { ...place, locationCurrent: false });
  await resumePendingHandoffs();
  expect(reclaimed()).toEqual(['notes', 'local']);
  expect(env.mirrorReclaimedConversation.mock.calls.map(([, , meta]) => meta.id)).toEqual(['notes', 'local']);
  expect(useHandoffStore.getState().epochs).toEqual({ server: { dataEpoch: 'epoch-2', deletedCursor: 0 } });
  expect(useHandoffStore.getState().conversations.notes).toBe('device');
  // Both places are now set under the current number on this computer.
  await resumePendingHandoffs();
  expect(reclaimed()).toEqual(['notes', 'local']);
  expect(env.mirrorReclaimedConversation).toHaveBeenCalledTimes(2);
});

it('deletes the read-only copy of a conversation it sent to the cloud once the server lists it as deleted, and no other conversation', async () => {
  const sent = { serverId: 'server', deviceId: 'office', requestId: 'request', queuedInputs: [], messageCount: 1 };
  // `moved` went to the cloud from here and was deleted there. `written` is listed as deleted too,
  // and this computer writes it. `local` has the id of a deleted server conversation and no transfer.
  const entries = {
    moved: { ...env.meta, id: 'moved', readOnly: true }, written: { ...env.meta, id: 'written' }, local: { ...env.meta, id: 'local' },
  };
  env.loadIndex.mockResolvedValue({ version: 1, entries });
  useChatStore.setState({ conversationIndex: entries });
  useHandoffStore.setState({ sent: { moved: sent, written: sent }, serverConversations: { moved: { serverId: 'server', conversationId: 'moved-there' } } });
  env.call.mockImplementation(async (method: string) => {
    if (method === 'conversations.list') return { items: [], deletedIds: ['moved-there', 'written', 'local'], deletedCursor: 3 };
    if (method === 'handoff.pending') return { items: [], nextAfter: null };
    return { ok: true };
  });

  await resumePendingHandoffs();

  expect(Object.keys(useChatStore.getState().conversationIndex).sort()).toEqual(['local', 'written']);
  expect(useHandoffStore.getState().sent).toEqual({});
  expect(useHandoffStore.getState().serverConversations).toEqual({});
});

it('keeps the read-only copy of a conversation deleted in the cloud, with a notice to try again, when its background commands here cannot be stopped', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const sent = { serverId: 'server', deviceId: 'office', requestId: 'request', queuedInputs: [], messageCount: 1 };
  const entries = { moved: { ...env.meta, id: 'moved', readOnly: true } };
  env.loadIndex.mockResolvedValue({ version: 1, entries });
  useChatStore.setState({ conversationIndex: entries });
  useHandoffStore.setState({ sent: { moved: sent } });
  env.call.mockImplementation(async (method: string) => {
    if (method === 'conversations.list') return { items: [], deletedIds: ['moved'], deletedCursor: 1 };
    if (method === 'handoff.pending') return { items: [], nextAfter: null };
    return { ok: true };
  });
  const stops: unknown[] = [];
  let stopFails = true;
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd !== 'background_command_stop_conversation') return null;
    stops.push(args);
    if (stopFails) throw new Error('The main process did not stop the commands');
    return null;
  });
  useToastStore.setState({ toasts: [] });
  try {
    await resumePendingHandoffs();

    expect(stops).toEqual([{ conversationId: 'moved' }]);
    expect(Object.keys(useChatStore.getState().conversationIndex)).toEqual(['moved']);
    // Its record stays, so the next list read tries again.
    expect(useHandoffStore.getState().sent).toEqual({ moved: sent });
    expect(useToastStore.getState().toasts.map(toast => [toast.type, toast.title])).toEqual([['error', getI18n().sidebar.deleteConversationFailed]]);

    stopFails = false;
    await resumePendingHandoffs();
    expect(stops).toHaveLength(2);
    expect(useChatStore.getState().conversationIndex).toEqual({});
    expect(useHandoffStore.getState().sent).toEqual({});
  } finally {
    vi.mocked(invoke).mockReset();
    useToastStore.setState({ toasts: [] });
  }
});

it('leaves the read-only copy of a conversation the server lists as deleted to the delete of this computer that is under way', async () => {
  const sent = { serverId: 'server', deviceId: 'office', requestId: 'request', queuedInputs: [], messageCount: 1 };
  const entries = { moved: { ...env.meta, id: 'moved', readOnly: true } };
  env.loadIndex.mockResolvedValue({ version: 1, entries });
  useChatStore.setState({ conversationIndex: entries });
  useHandoffStore.setState({ sent: { moved: sent } });
  env.call.mockImplementation(async (method: string) => {
    if (method === 'conversations.list') return { items: [], deletedIds: ['moved'], deletedCursor: 1 };
    if (method === 'handoff.pending') return { items: [], nextAfter: null };
    return { ok: true };
  });
  // This computer asked the server to delete it and has no answer; what it does afterwards waits.
  const afterwards = Promise.withResolvers<void>();
  const stopped = vi.fn(() => afterwards.promise);
  const link = {
    call: (() => new Promise(() => {})) as never,
    getSnapshot: () => ({ status: 'connected' as const, server: { serverId: 'server', deviceId: 'office' } as never, revision: 1 }),
    subscribe: () => () => {},
  };
  const outcome = deleteCloudConversation('moved', link, stopped);

  await resumePendingHandoffs();

  // The list read on the way named it deleted: the delete goes on, and the copy is its own to delete.
  await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));
  expect(Object.keys(useChatStore.getState().conversationIndex)).toEqual(['moved']);
  expect(useHandoffStore.getState().sent).toEqual({ moved: sent });
  afterwards.resolve();
  await expect(outcome).resolves.toBe('deleted');
});

it('leaves an oversized conversation writable without sending the request', async () => {
  env.readConversationFiles.mockResolvedValueOnce({ ...packetFiles(), 'messages.jsonl': '本'.repeat(6 * 1024 * 1024) });
  await expect(handoffToCloud('notes')).rejects.toMatchObject({ name: 'MoveRefusedError', reason: 'tooLarge' });
  expect(env.call).not.toHaveBeenCalledWith('handoff.toCloud', expect.anything());
  expect(env.updateIndexEntry).not.toHaveBeenCalled();
  expect(useHandoffStore.getState().conversations.notes).toBe('device');
});

it('restarts an expired cloud copy at offset zero', async () => {
  const id = 'notes';
  useChatStore.setState({ conversationIndex: { notes: { ...env.meta, readOnly: true } } });
  env.call.mockResolvedValueOnce({ data: Buffer.from('old').toString('base64'), nextOffset: 3, snapshotId: 'old' })
    .mockRejectedValueOnce(new CloudRpcError(-32004, 'Expired'))
    .mockResolvedValueOnce({ data: Buffer.from(JSON.stringify(packetFiles())).toString('base64'), nextOffset: null, snapshotId: 'new' });
  await refreshCloudCopy(id);
  expect(env.call.mock.calls.map(([, params]) => params)).toEqual([
    { conversationId: id, offset: 0 }, { conversationId: id, offset: 3, snapshotId: 'old' }, { conversationId: id, offset: 0 },
  ]);
  expect([...env.installedFiles.values()]).toContain(packetFiles()['messages.jsonl']);
});

it('says a move back the server could not prepare did not happen, keeps the server text in the console, and cancels it', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const requestId = readyFixture.params.payload.requestId;
  useHandoffStore.setState({ incoming: { notes: { serverId: 'server', deviceId: 'office', requestId } } });
  env.call.mockResolvedValueOnce({ items: [{ conversationId: 'notes', requestId, state: 'failed', message: 'EIO: i/o error, read' }], nextAfter: null });
  await resumePendingHandoffs();
  const toasts = useToastStore.getState().toasts;
  expect(toasts).toEqual([expect.objectContaining({ type: 'error', title: getI18n().cloud.moveToDevice, message: getI18n().cloud.moveFailed })]);
  expect(JSON.stringify(toasts)).not.toContain('EIO');
  expect(warn.mock.calls.flat().join(' ')).toContain('EIO');
  expect(env.call).toHaveBeenCalledWith('handoff.cancel', expect.objectContaining({ conversationId: 'notes', requestId }));
  useToastStore.setState({ toasts: [] });
  warn.mockRestore();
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

it('restores local writing and queued messages after an explicit rejection', async () => {
  enqueueUserInput('notes', 'Check the numbers');
  env.call.mockResolvedValueOnce({ items: [] }).mockRejectedValueOnce(new CloudRpcError(-32602, 'Rejected'));
  await expect(handoffToCloud('notes')).rejects.toThrow('Rejected');
  expect(env.updateIndexEntry).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
  expect(useHandoffStore.getState().conversations.notes).toBe('device');
  expect(getQueuedInputs('notes').map(item => item.text)).toEqual(['Check the numbers']);
});

it.each(['accepted', 'rejected', 'abandoned'])('settles the original outgoing request after restart (%s)', async outcome => {
  enqueueUserInput('notes', 'Check the numbers');
  enqueueUserInput('notes', 'Write the report');
  const sent = getQueuedInputs('notes').map(({ id, text, timestamp }) => ({ id, text, timestamp }));
  env.call.mockResolvedValueOnce({ items: [] }).mockRejectedValueOnce(new Error('Transport closed'));
  await expect(handoffToCloud('notes')).rejects.toThrow('Transport closed');
  expect(useChatStore.getState().conversationIndex.notes.readOnly).toBe(true);
  const requestId = env.call.mock.calls.find(([method]) => method === 'handoff.toCloud')![1].clientRequestId;
  const saved = localStorage.getItem('abu-cloud-handoff')!;
  expect(JSON.parse(saved).state.outgoing.notes).toMatchObject({ requestId, queuedInputs: sent, locationRevision: 0 });
  clearInputQueue('notes');
  useHandoffStore.setState({ outgoing: {}, conversations: {} });
  localStorage.setItem('abu-cloud-handoff', saved);
  await useHandoffStore.persist.rehydrate();
  expect(useHandoffStore.getState().outgoing.notes).toMatchObject({ requestId, queuedInputs: sent });
  env.loadIndex.mockImplementation(async () => ({ version: 1, entries: useChatStore.getState().conversationIndex }));
  // The server shows an accepted transfer in the cloud, and any other on this computer.
  const place = outcome === 'accepted' ? { location: 'cloud' } : { location: 'device', deviceId: 'office' };
  env.call.mockImplementation(async method => {
    if (method === 'handoff.settle') return { state: outcome };
    if (method === 'conversations.list') return { items: [{ id: 'notes', ...place, locationCurrent: true }], deletedIds: [], deletedCursor: 0 };
    return { items: [], nextAfter: null };
  });
  await resumePendingHandoffs();
  expect(useHandoffStore.getState().outgoing.notes).toBeUndefined();
  expect(env.call).toHaveBeenCalledWith('handoff.settle', { conversationId: 'notes', locationRevision: 0, requestId });
  expect(env.call).not.toHaveBeenCalledWith('handoff.reclaim', expect.anything());
  expect(useChatStore.getState().conversationIndex.notes.readOnly).toBe(outcome === 'accepted');
  expect(getQueuedInputs('notes')).toEqual(outcome === 'accepted' ? [] : sent);
});

it.each(['cancelled', 'diskFull'])('discards the staged copy without dispatching its queue after %s', async reason => {
  const requestId = readyFixture.params.payload.requestId;
  useHandoffStore.setState({ incoming: { notes: { requestId, serverId: 'server', deviceId: 'office' } } });
  if (reason === 'cancelled') env.call.mockResolvedValueOnce({ state: 'cancelled' });
  else env.call.mockRejectedValueOnce(new CloudRpcError(-32006, 'Storage is full'));
  await receiveHandoffReady({ ...readyFixture.params.payload, deviceId: 'office', conversationId: 'notes', changes: [],
    package: { ...readyFixture.params.payload.package, files: packetFiles(), queuedInputs: [{ id: 'a', text: 'Check', timestamp: 1 }] } });
  expect(env.dispatch).not.toHaveBeenCalled();
  expect(useHandoffStore.getState()).toMatchObject({ installed: {}, incoming: {}, conversations: { notes: 'cloud' } });
  expect([...env.installedFiles.keys()]).toEqual([]);
  if (reason === 'diskFull') {
    const toast = useToastStore.getState().toasts.find(item => item.title === getI18n().diagnostic.errMap.permDiskFull);
    expect(toast?.type).toBe('error');
    useToastStore.getState().removeToast(toast!.id);
  }
});

it('locks additions and withdrawals while saving the outgoing snapshot', async () => {
  enqueueUserInput('notes', 'First');
  const [first] = getQueuedInputs('notes');
  env.updateIndexEntry.mockImplementationOnce(async () => {
    expect(useChatStore.getState().conversationIndex.notes.readOnly).toBe(true);
    expect(() => removeQueuedInput('notes', first.id)).toThrow();
    expect(() => enqueueUserInput('notes', 'Second')).toThrow();
    enqueueUserInput('notes', 'Local system event', true);
  });
  await handoffToCloud('notes');
  expect(getQueuedInputs('notes')).toMatchObject([{ text: 'Local system event' }]);
});

it('keeps the snapshot on this computer when pairing changes before sending', async () => {
  enqueueUserInput('notes', 'Check the numbers');
  env.readConversationFiles.mockImplementationOnce(async () => { env.serverId = 'other'; return packetFiles(); });
  await expect(handoffToCloud('notes')).rejects.toThrow('The paired server changed');
  expect(env.call).not.toHaveBeenCalledWith('handoff.toCloud', expect.anything());
  expect(getQueuedInputs('notes')).toMatchObject([{ text: 'Check the numbers' }]);
});

it.each(['aborted', 'user stop'])('returns the remaining queue and skips automatic continuation after %s', async reason => {
  const requestId = readyFixture.params.payload.requestId;
  useHandoffStore.setState({ incoming: { notes: { requestId, serverId: 'server', deviceId: 'office' } } });
  env.dispatch.mockImplementationOnce(async (_id, _text, options) => {
    options.onHandoffDispatchReady();
    if (reason === 'user stop') useChatStore.getState().cancelStreaming('notes');
    return { reason: reason === 'user stop' ? 'completed' : 'aborted', messageTaken: true };
  });
  await receiveHandoffReady({ ...readyFixture.params.payload, deviceId: 'office', conversationId: 'notes', changes: [],
    package: { ...readyFixture.params.payload.package, files: packetFiles(), queuedInputs: [
      { id: 'a', text: 'Check', timestamp: 1 }, { id: 'b', text: 'Publish', timestamp: 2 },
    ] } });
  expect(env.dispatch).toHaveBeenCalledTimes(1);
  expect(getQueuedInputs('notes')).toMatchObject([{ id: 'b', text: 'Publish', timestamp: 2 }]);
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

it('accepts exactly 16 MiB with the request ID that will be sent', async () => {
  const files = { ...packetFiles(), 'messages.jsonl': '' };
  env.readConversationFiles.mockResolvedValue(files);
  await handoffToCloud('notes');
  const [, params] = env.call.mock.calls.find(([method]) => method === 'handoff.toCloud')!;
  const bytes = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'handoff.toCloud', params }) + '\n');
  files['messages.jsonl'] = 'x'.repeat(16 * 1024 ** 2 - bytes);
  useChatStore.setState({ conversationIndex: { notes: env.meta } });
  await handoffToCloud('notes');
  files['messages.jsonl'] += 'x';
  useChatStore.setState({ conversationIndex: { notes: env.meta } });
  await expect(handoffToCloud('notes')).rejects.toMatchObject({ name: 'MoveRefusedError', reason: 'tooLarge' });
});

it('resumes an acknowledged local installation while the server is offline', async () => {
  const requestId = 'local';
  useHandoffStore.setState({ incoming: { notes: { serverId: 'server', deviceId: 'office', requestId } } });
  env.dispatch.mockRejectedValueOnce(new Error('Renderer exited'));
  await expect(receiveHandoffReady({ ...readyFixture.params.payload, conversationId: 'notes', deviceId: 'office', requestId, changes: [],
    package: { ...readyFixture.params.payload.package, files: packetFiles() } })).rejects.toThrow('Renderer exited');
  expect(useHandoffStore.getState().installed.notes.completed).toBe(true);
  env.call.mockClear();
  env.status = 'offline';
  await resumePendingHandoffs();
  expect(env.dispatch).toHaveBeenCalledTimes(2);
  expect(useHandoffStore.getState().installed.notes).toBeUndefined();
  expect(env.call).not.toHaveBeenCalled();
});

it('installs the next page while another local continuation is waiting', async () => {
  const ids = ['notes', 'second'];
  const incoming = Object.fromEntries(ids.map(id => [id, { requestId: id, deviceId: 'office', serverId: 'server' }]));
  useHandoffStore.setState({ incoming });
  const entries = Object.fromEntries(ids.map(id => [id, { ...env.meta, id }]));
  env.loadIndex.mockResolvedValue({ version: 1, entries });
  env.call.mockImplementation(async (method, params) => {
    if (method === 'handoff.pending') {
      const id = params.after ? 'second' : 'notes';
      return { items: [{ conversationId: id, requestId: id, state: 'ready' }], nextAfter: params.after ? null : id };
    }
    if (method === 'handoff.pending.read') {
      const id = params.conversationId;
      const value = { ...readyFixture.params.payload, deviceId: 'office', conversationId: id, requestId: id, changes: [],
        package: { ...readyFixture.params.payload.package, files: { ...packetFiles(), 'index.json': { version: 1, entries: { [id]: entries[id] } } } } };
      return { data: Buffer.from(JSON.stringify(value)).toString('base64'), nextOffset: null };
    }
    return method === 'conversations.list' ? { items: [], deletedIds: [], deletedCursor: 0 } : { ok: true };
  });
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  env.dispatch.mockImplementation(async id => {
    if (id === 'notes') await first.promise;
    else second.resolve();
    return { reason: 'completed' };
  });
  const recovered = resumePendingHandoffs();
  try { await second.promise; } finally { first.resolve(); await recovered; }
  expect(env.call.mock.calls.filter(([method]) => method === 'handoff.toDevice.complete')).toHaveLength(2);
});

it('keeps a queued team confirmation and its local authorization on this computer', async () => {
  enqueueUserInput('notes', 'Continue the team task', false, 'confirmation-1', true);
  await expect(handoffToCloud('notes')).rejects.toMatchObject({ name: 'MoveRefusedError', reason: 'queuedDeviceInput' });
  expect(env.call).not.toHaveBeenCalledWith('handoff.toCloud', expect.anything());
  expect(getQueuedInputs('notes')).toMatchObject([{ text: 'Continue the team task', teamConfirmationRetryId: 'confirmation-1', continuesTeamTask: true }]);
});

it('keeps a queued image edit and its captured source on this computer', async () => {
  enqueueUserInput('notes', 'Change the title', false, undefined, undefined, {
    schemaVersion: 1, id: 'edit', messageId: 'm', scope: 'local', conversationId: 'notes', sourceArtifactId: 'image',
    sourceCaptureId: 'capture', sourceDigest: 'a'.repeat(64), prompt: 'Change the title', comments: [], markup: [], region: [],
    attachmentRefs: [{ kind: 'source', fileRef: { originalPath: '/source.png', captureId: 'capture', contentDigest: 'a'.repeat(64) },
      mimeType: 'image/png', width: 100, height: 100, byteLength: 100 }], backendId: 'images', capabilityVersion: '1',
  });
  await expect(handoffToCloud('notes')).rejects.toMatchObject({ name: 'MoveRefusedError', reason: 'queuedDeviceInput' });
  expect(env.call).not.toHaveBeenCalledWith('handoff.toCloud', expect.anything());
  expect(getQueuedInputs('notes')).toMatchObject([{ imageEditRequest: { id: 'edit', sourceCaptureId: 'capture' } }]);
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
      .mockResolvedValueOnce({ items: [] })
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
  expect(JSON.parse(storage)).toMatchObject({ version: 7, state: { installed: { [id]: { completed: true } } } });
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
