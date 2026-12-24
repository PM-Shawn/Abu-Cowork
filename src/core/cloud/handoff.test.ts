// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import QueuedMessagesStrip from '@/components/chat/QueuedMessagesStrip';
import { pendingDatabase } from '@/test/pendingDatabase';
import { bindListedEpochs, decideQueuedInput, savePausedInputs, saveFollowUp, finishFollowUp } from './opRunner';
import * as runtime from './cloudTaskRuntime';
import { createElement, type ReactNode } from 'react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { NO_CONVERSATION_ROW_FOCUS } from '@/components/sidebar/conversationRowFocus';
import { useDeleteConversation } from '@/components/sidebar/useDeleteConversation';
import { useChatStore } from '@/stores/chatStore';
import { useToastStore } from '@/stores/toastStore';
import type { Message } from '@/types';
import { getI18n } from '@/i18n';
import * as approvals from '@/core/agent/ports/approvalBridge';
import * as permissions from '@/core/agent/permissionBridge';
import { deriveRunInteractionMode } from '@/core/agent/runInteractionMode';
import { projectLedger } from '@/core/session/ledgerReader';
import { rendererConversationFs } from '@/core/session/conversationFsRenderer';
import { clearGoalActivation, isGoalArmed } from '@/core/goal/goalActivation';
import * as goals from '@/core/goal/goalDriver';
import {
  clearInputQueue, dequeueNextUserInput, drainQueuedInputs, enqueueUserInput, getQueuedInputs, isUserInputQueuePaused, removeQueuedInput, restoreDequeuedUserInput, resumeUserInputQueue, setQueueReadOnly,
} from '@/core/agent/userInputQueue';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { CloudDisconnectedError, CloudRpcError } from './client';
import { cloudConnection } from './connection';
import { deleteCloudConversation } from './conversationDeletion';
import { trackLocalDispatch } from './localDispatchHandoff';
import { pickAndWriteBackMissingFolder, sendCloudTaskFromConversation, startCloudTaskWatch } from './cloudTaskRuntime';
import {
  cancelHandoff, followConversationLines, getHandoffDeviceConnectors, handoffToCloud, moveBackToThisComputer, receiveHandoffReady, refreshCloudCopy,
  resumePendingHandoffs, joinServerConversation, showServerConversation, useHandoffStore,
} from './handoff';
import { connectionChanged, forgetServerConversations, showServerConversations } from './serverConversations';
import { readServerStarted } from './serverStartedRecord';
import { uploadRecordAnswers } from '@/test/uploadRecordAnswers';
import readyFixture from '../../../protocol/fixtures/v1/handoff.ready.event.json';
import toCloudFixture from '../../../protocol/fixtures/v1/handoff.toCloud.request.json';

const env = vi.hoisted(() => ({
  call: vi.fn(), request: vi.fn(), findRunSessionForConversation: vi.fn(), updateIndexEntry: vi.fn(), atomicWriteText: vi.fn(),
  dispatch: vi.fn(), status: 'connected', serverId: 'server', dataEpoch: 'epoch-1', revision: 1,
  readConversationFiles: vi.fn(),
  mirrorReclaimedConversation: vi.fn(async () => {}),
  loadIndex: vi.fn(),
  loadMessages: vi.fn(),
  deleteConversationFiles: vi.fn(async (_id: string, _options?: { strict?: boolean }) => {}),
  installedFiles: new Map<string, string>(),
  meta: { id: 'notes', title: 'Notes', createdAt: 1, updatedAt: 2, messageCount: 1 },
}));
const packetFiles = () => ({
  'index.json': { version: 1, entries: { notes: env.meta } },
  'messages.jsonl': JSON.stringify({ id: 'message', role: 'user', content: 'Continue', timestamp: 1 }) + '\n',
  'stream-snapshot.json': null, 'checkpoint.json': null,
});
vi.mock('./connection', () => ({ cloudConnection: {
  prepareRuns: async () => {},
  getSnapshot: () => ({ status: env.status, revision: env.revision, server: { deviceId: 'office', serverId: env.serverId }, dataEpoch: env.dataEpoch }),
  connectionClock: () => env.status === 'connected' ? { hello: { dataEpoch: env.dataEpoch }, correction: 0 } : null,
  currentLine: () => ({ serverId: env.serverId, deviceId: 'office', dataEpoch: env.dataEpoch }),
  on: ({ dataEpoch }: { dataEpoch: string }) => ({
    call: env.call,
    prepareCall: (method: string, params: unknown) => ({
      line: JSON.stringify({ jsonrpc: '2.0', id: 9, method, dataEpoch, params }) + '\n', send: () => env.call(method, params),
    }),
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
  loadMessages: env.loadMessages, deleteConversationFiles: env.deleteConversationFiles,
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
  installHost({});
  env.status = 'connected';
  env.serverId = 'server';
  env.revision = 1;
  env.dataEpoch = 'epoch-1';
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(readyFixture.params.payload.package.files['index.json'].entries['conversation-1'].updatedAt);
  drainQueuedInputs('notes');
  useHandoffStore.setState({ conversations: {}, outgoing: {}, incoming: {}, installed: {}, epochs: {}, sent: {}, serverConversations: {}, writableOn: {} });
  useCloudTaskStore.setState({ links: {}, writeBackTurns: {}, uploadRequests: {}, conversations: {}, sends: {}, followUps: {}, needsFolder: {}, resultFiles: {} });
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
let database: ReturnType<typeof pendingDatabase> | undefined;
afterEach(() => { database = undefined; });
function installHost(answers: Record<string, (request: Record<string, unknown>) => unknown>) {
  const host = vi.fn(async (action: string, request: Record<string, unknown> = {}) => {
    if (/^(ops|inputs)\./.test(action)) return { ok: true, value: (database ??= pendingDatabase()).dispatch(action, request) };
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
function installWriteBackHost(
  folders: Set<string>, registered: { root: string | null }, picks: (string | null)[] = [],
  answers: Record<string, (request: Record<string, unknown>) => unknown> = {},
) {
  return installHost({
    ...answers,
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

it('keeps the folder it sent as the one the results come back to when the transfer is settled as accepted after its answer was lost', async () => {
  const meta = { ...env.meta, workspacePath: NOTES_FOLDER };
  env.loadIndex.mockResolvedValue({ version: 1, entries: { notes: meta } });
  useChatStore.setState({ conversationIndex: { notes: meta } });
  const record = {
    kind: 'upload', clientRequestId: 'upload-1', serverId: 'server', handoffConversationId: 'notes',
    scan: { root: NOTES_FOLDER, totalBytes: 0, files: [], excluded: [] },
    task: { message: 'Continue the conversation.', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } },
    commitRequestId: 'commit-1', createRequestId: 'create-1', putRequestIds: {}, uploadId: null, confirmed: [], state: 'uploading',
  };
  let records = [record];
  const host = installHost({
    'upload.list': () => records,
    'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
    'upload.created': () => { records = []; return null; },
  });
  env.call.mockImplementation(async (method: string) => {
    if (method === 'conversations.list') return { items: [], deletedIds: [], deletedCursor: 0 };
    if (method === 'uploads.begin') return { uploadId: 'upload-on-server', missing: [] };
    if (method === 'handoff.toCloud') throw new Error('Transport closed');
    return { ok: true };
  });
  await expect(handoffToCloud('notes')).rejects.toThrow('Transport closed');
  expect(useHandoffStore.getState().outgoing.notes).toMatchObject({ uploadRequestId: 'upload-1' });
  expect(host).not.toHaveBeenCalledWith('upload.created', expect.anything());

  env.call.mockImplementation(async (method: string) => {
    if (method === 'handoff.settle') return { state: 'accepted' };
    if (method === 'conversations.list') return { items: [{ id: 'notes', location: 'cloud', locationCurrent: true }], deletedIds: [], deletedCursor: 0 };
    return { items: [], nextAfter: null };
  });
  await resumePendingHandoffs();

  expect(host).toHaveBeenCalledWith('upload.created', { serverId: 'server', clientRequestId: 'upload-1', conversationId: 'notes' });
  expect(useHandoffStore.getState().outgoing).toEqual({});
  expect(useHandoffStore.getState().sent.notes).toMatchObject({ requestId: expect.any(String) });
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

async function moveBackAfterCloudStop(newMessages: Message[] = [], work?: Pick<typeof toCloudFixture.params.package, 'queuedInputs' | 'goal'>, extra = false) {
  const inputs = [{ id: 'one', text: 'Check', timestamp: 1 }, { id: 'two', text: 'Write', timestamp: 2 }];
  for (const item of [...inputs].reverse()) restoreDequeuedUserInput('notes', item);
  const messages: Message[] = [
    { id: 'original', role: 'user', content: 'Review notes', timestamp: 1, loopId: 'old-run', runState: 'interrupted', runEndedAt: 3 },
    ...newMessages,
  ];
  const files = packetFiles();
  files['index.json'].entries.notes = { ...env.meta, messageCount: messages.length };
  files['messages.jsonl'] = messages.map(message => JSON.stringify(message) + '\n').join('');
  env.loadMessages.mockImplementationOnce(async () => {
    const ledger = [...env.installedFiles.keys()].find(path => path.endsWith('/messages.jsonl'))!;
    return projectLedger({ ledgerText: env.installedFiles.get(ledger)! }).messages;
  });
  useChatStore.setState({ conversationIndex: { notes: { ...env.meta, readOnly: true, workspacePath: NOTES_FOLDER } } });
  installWriteBackHost(new Set([NOTES_FOLDER]), { root: NOTES_FOLDER });
  answerMoveBack('notes');
  await moveBackToThisComputer('notes');
  const { requestId } = useHandoffStore.getState().incoming.notes;
  const ready = readyToMoveBack('notes', requestId, files);
  await receiveHandoffReady({ ...ready, package: { ...ready.package, ...work } });
  expect(useHandoffStore.getState().conversations.notes).toBe('device');
  if (!extra) expect(getQueuedInputs('notes')).toEqual(inputs);
  expect(isUserInputQueuePaused('notes')).toBe(true);
}

it('isolates a private stopped input across pairing, move back, resume, automatic drain and another move', async () => {
  env.serverId = 'previous';
  const cloudOrigin = { serverId: env.serverId, deviceId: 'office', dataEpoch: 'epoch-1', conversationId: 'notes' };
  installHost({});
  await savePausedInputs('notes', cloudOrigin, [{ id: 'B', text: 'private body', timestamp: 1 }], 'stop');
  env.status = 'unpaired';
  env.serverId = 'server';
  env.status = 'connected';
  await moveBackAfterCloudStop([], undefined, true);
  const page = render(createElement(QueuedMessagesStrip, { conversationId: 'notes' }), { wrapper: DesignSystemProvider });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: getI18n().queueStrip.resume })));
  expect(env.dispatch).toHaveBeenCalledWith('notes', 'Check', expect.anything());
  act(() => resumeUserInputQueue('notes'));
  let automatic: ReturnType<typeof dequeueNextUserInput>;
  act(() => { automatic = dequeueNextUserInput('notes'); });
  expect(automatic).toMatchObject({ text: 'Write' });
  act(() => { automatic = dequeueNextUserInput('notes'); });
  expect.soft(automatic).toBeUndefined();
  expect.soft(screen.queryByText('private body')).toBeTruthy();
  const result = packetFiles();
  result['messages.jsonl'] += JSON.stringify({ role: 'user', id: 'auto', content: automatic?.text ?? 'Write', timestamp: 8 }) + '\n';
  env.readConversationFiles.mockResolvedValue(result);
  env.call.mockImplementation(async method => {
    if (method === 'conversations.list') return { items: [], deletedIds: [], deletedCursor: 0 };
    if (method === 'handoff.readCopy') return { data: Buffer.from(JSON.stringify(result)).toString('base64'), nextOffset: null };
    return { ok: true };
  });
  useChatStore.setState({ conversationIndex: { notes: env.meta } });
  await act(async () => handoffToCloud('notes'));
  const transfer = env.call.mock.calls.find(([method]) => method === 'handoff.toCloud')!;
  expect(transfer).toBeDefined();
  expect(JSON.stringify(transfer)).not.toContain('private body');
  await act(async () => fireEvent.click(screen.getByRole('button', { name: getI18n().queueStrip.cancel })));
  expect(getQueuedInputs('notes')).toEqual([]);
  page.unmount();
});

it.each([undefined, 'epoch-1'])('keeps an unsent follow-up through move back, restart and one local execution (%s)', async dataEpoch => {
  database = pendingDatabase();
  env.status = 'offline';
  useCloudTaskStore.getState().setSend('notes', {
    phase: 'failed', sentBytes: 0, totalBytes: 0, failure: { kind: 'offline' },
    request: { task: { message: 'Write B', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } },
      messageId: 'B', localFolderPath: null, attachments: [NOTES_FOLDER + '/note.txt'] },
    followUp: { conversationId: 'notes', serverId: 'server', deviceId: 'office', dataEpoch,
      text: 'Write B', message: { id: 'B', role: 'user', content: 'Write B', timestamp: 6 }, mayHaveRun: false },
  });
  expect(await saveFollowUp('notes', useCloudTaskStore.getState().followUps.notes.B)).toBe(true);
  database.restart();
  useCloudTaskStore.setState({ followUps: {} });
  await runtime.restorePendingInputs();
  expect(useCloudTaskStore.getState().followUps.notes.B).toMatchObject({
    phase: 'failed', followUp: { text: 'Write B', persisted: true }, request: { attachments: [NOTES_FOLDER + '/note.txt'] },
  });
  env.status = 'connected';
  await moveBackAfterCloudStop([], undefined, true);
  expect(getQueuedInputs('notes').map(input => input.id)).toContain('B');
  expect(database.dispatch('ops.list', {})).toEqual([]);
  expect(useCloudTaskStore.getState().followUps.notes).toBeUndefined();
  clearInputQueue('notes');
  database.restart();
  await runtime.restorePendingInputs();
  await runtime.restorePendingInputs();
  expect(getQueuedInputs('notes')).toMatchObject([{ id: 'B', text: 'Write B', attachments: [NOTES_FOLDER + '/note.txt'] }]);
  expect(isUserInputQueuePaused('notes')).toBe(true);
  const page = render(createElement(QueuedMessagesStrip, { conversationId: 'notes' }), { wrapper: DesignSystemProvider });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: getI18n().queueStrip.resume })));
  page.unmount();
  expect(env.dispatch).toHaveBeenCalledTimes(1);
  expect(env.dispatch).toHaveBeenCalledWith('notes', 'Write B', expect.anything());
  database.restart();
  await runtime.restorePendingInputs();
  expect(getQueuedInputs('notes')).toEqual([]);
});

it('converts unresolved sends on move back and ends only inputs present in the ledger', async () => {
  for (const id of ['original', 'unknown', 'unsent']) {
    useCloudTaskStore.getState().setSend('notes', {
      phase: 'failed', sentBytes: 0, totalBytes: 0, failure: { kind: 'offline' },
      request: { task: { message: id, permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } },
        messageId: id, localFolderPath: null, attachments: [NOTES_FOLDER + '/note.txt'] },
      followUp: { conversationId: 'notes', serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1',
        text: id, message: { id, role: 'user', content: id, timestamp: 6 }, mayHaveRun: id !== 'unsent' },
    });
  }
  await moveBackAfterCloudStop([], undefined, true);
  expect(getQueuedInputs('notes').map(input => input.id)).toEqual(['one', 'two', 'unknown', 'unsent']);
  expect(getQueuedInputs('notes')[2]).toMatchObject({ mayHaveRun: true, attachments: [NOTES_FOLDER + '/note.txt'] });
  expect(useCloudTaskStore.getState().sends.notes).toBeUndefined();
  expect(useCloudTaskStore.getState().followUps.notes).toBeUndefined();
  expect(env.dispatch).not.toHaveBeenCalled();
});

it('keeps stopped inputs paused without starting a run when the conversation moves back', async () => {
  await moveBackAfterCloudStop();
  expect(env.dispatch).not.toHaveBeenCalled();
});

it('matches a stopped input to a pending send on move back only under its original pairing and epoch', async () => {
  const origin = { serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1', conversationId: 'notes' };
  for (const id of ['current', 'other']) {
    const cloudOrigin = id === 'current' ? origin : { ...origin, dataEpoch: 'earlier' };
    restoreDequeuedUserInput('notes', { id, cloudOrigin, text: id, timestamp: 1 });
    useCloudTaskStore.getState().setSend('notes', {
      phase: 'failed', sentBytes: 0, totalBytes: 0, failure: { kind: 'offline' },
      request: { task: { message: id, permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } },
        messageId: id, localFolderPath: null, attachments: [NOTES_FOLDER + '/note.txt'] },
      followUp: { ...origin, text: id, message: { id, role: 'user', content: id, timestamp: 6 }, mayHaveRun: true },
    });
  }
  await moveBackAfterCloudStop([], undefined, true);
  const items = getQueuedInputs('notes');
  expect(items.filter(item => item.id === 'current')).toEqual([expect.objectContaining({
    cloudOrigin: origin, attachments: [NOTES_FOLDER + '/note.txt'],
  })]);
  expect(items.filter(item => item.id === 'other')).toHaveLength(2);
  expect(items.find(item => item.cloudOrigin?.dataEpoch === 'earlier')?.attachments).toBeUndefined();
});

it('keeps an uncertain server input paused when moving back', async () => {
  const input = { id: 'unknown', text: 'Check', timestamp: 6, mayHaveRun: true as const, paused: true as const };
  await moveBackAfterCloudStop([], { queuedInputs: [input] }, true);
  expect(getQueuedInputs('notes')[0]).toMatchObject(input);
  expect(env.dispatch).not.toHaveBeenCalled();
  resumeUserInputQueue('notes');
  expect(dequeueNextUserInput('notes')).toBeUndefined();
  expect(isUserInputQueuePaused('notes')).toBe(true);
  const page = render(createElement(QueuedMessagesStrip, { conversationId: 'notes' }), { wrapper: DesignSystemProvider });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: getI18n().queueStrip.resume })));
  expect(env.dispatch).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: getI18n().cloud.retryStep })));
  expect(env.dispatch).toHaveBeenCalledTimes(1);
  const retry = env.dispatch.mock.calls[0][2].handoffMessageId;
  expect(retry).toBeTruthy();
  expect(retry).not.toBe(input.id);
  page.unmount();
});

it('does not dispatch an already cancelled input from a move-back package', async () => {
  const origin = { serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1', conversationId: 'notes' };
  const input = { id: 'P', text: 'Private P', timestamp: 6 };
  await savePausedInputs('notes', origin, [input], 'stop');
  await decideQueuedInput('notes', getQueuedInputs('notes')[0], 'drop');
  database!.restart();
  await moveBackAfterCloudStop([], { queuedInputs: [input] }, true);
  expect(env.dispatch.mock.calls.map(([, text]) => text)).not.toContain(input.text);
  await runtime.restorePendingInputs();
  expect(getQueuedInputs('notes').map(item => item.id)).not.toContain(input.id);
});

it('checks the installed ledger before dispatching a transferred input first seen on this computer', async () => {
  const alreadySaved = { id: 'P', text: 'Already executed', timestamp: 2 };
  const steered = { id: 'Q', text: 'Already steered', timestamp: 3 };
  const pending = { id: 'R', text: 'Next input', timestamp: 4 };
  await moveBackAfterCloudStop([
    { id: 'P', role: 'user', content: alreadySaved.text, timestamp: 2 },
    { id: 'steer-Q', role: 'user', content: steered.text, timestamp: 3 },
  ], { queuedInputs: [alreadySaved, steered, pending] }, true);
  const sent = env.dispatch.mock.calls.map(([, text]) => text);
  expect.soft(sent).not.toContain(alreadySaved.text);
  expect.soft(sent).not.toContain(steered.text);
  expect(sent.filter(text => text === pending.text)).toHaveLength(1);
  database!.restart();
  clearInputQueue('notes');
  await runtime.restorePendingInputs();
  expect(getQueuedInputs('notes')).toEqual([]);
  expect(database!.dispatch('inputs.list', { localConversationId: 'notes', messageIds: ['R'] }))
    .toMatchObject([{ state: 'ended', record: { messageId: 'R' } }]);
});

it('executes a transferred server input only once when the accepted message has no saved line yet', async () => {
  const input = { id: 'B', text: 'Only once', timestamp: 6 };
  const send = {
    phase: 'preparing' as const, sentBytes: 0, totalBytes: 0,
    request: { task: { message: input.text, permissionMode: 'standard' as const, model: { providerId: 'p', modelId: 'm' } },
      messageId: input.id, localFolderPath: null, attachments: [] },
    followUp: { conversationId: 'notes', serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1',
      text: input.text, message: { id: input.id, role: 'user' as const, content: input.text, timestamp: 6 }, mayHaveRun: true },
  };
  expect(await saveFollowUp('notes', send)).toBe(true);
  expect(await finishFollowUp('notes', send, 'accepted')).toBe(true);
  await moveBackAfterCloudStop([], { queuedInputs: [input] }, true);
  expect(env.dispatch.mock.calls.filter(([, text]) => text === input.text)).toHaveLength(1);
  clearInputQueue('notes');
  await runtime.restorePendingInputs();
  expect(getQueuedInputs('notes')).toEqual([]);
});

const newerRun = (runState: Message['runState']): Message[] => [
  { id: 'new', role: 'user', content: 'Compare versions', timestamp: 4, loopId: 'new-run', runState },
  { id: 'step', role: 'assistant', content: 'Reading both versions', timestamp: 5, loopId: 'new-run', isStreaming: false },
];

// A run that waits for an approval, an answer or a step of a computer is `suspended`; one that waits
// for a retry or on a page the person works in keeps the state it had, as does one between two steps.
it.each(['pending', 'accepted', 'running', 'recovering', 'suspended', 'stoppedForHandoff'] as const)(
  'continues a newer cloud run once when moving back and keeps the stopped inputs paused in order (%s)', async runState => {
    await moveBackAfterCloudStop(newerRun(runState));
    expect(env.dispatch).toHaveBeenCalledExactlyOnceWith('notes', expect.stringContaining('Continue from the last completed step'),
      expect.objectContaining({ hiddenHandoffMessage: true, initiatedBy: 'user' }));
  });

it.each(['completed', 'failed', 'connection-failed', 'interrupted'] as const)(
  'starts no run for a newer cloud run that has ended when stopped inputs wait here (%s)', async runState => {
    await moveBackAfterCloudStop(newerRun(runState));
    expect(env.dispatch).not.toHaveBeenCalled();
  });

it('runs the transferred input and armed goal while earlier stopped inputs stay paused', async () => {
  const { queuedInputs, goal } = toCloudFixture.params.package;
  using round = vi.spyOn(goals, 'startNextRound').mockResolvedValue(undefined);
  try {
    await moveBackAfterCloudStop([], { queuedInputs, goal });
    expect(env.dispatch).toHaveBeenCalledExactlyOnceWith('notes', queuedInputs[0].text, expect.objectContaining({ hiddenHandoffMessage: false }));
    expect(isGoalArmed('notes', goal.state.id)).toBe(true);
    expect(round).toHaveBeenCalledTimes(1);
  } finally {
    clearGoalActivation('notes');
  }
});

it('writes the changed files back into the folder the conversation came from when it moves back', async () => {
  const requestId = readyFixture.params.payload.requestId;
  useChatStore.setState({ conversationIndex: { notes: { ...env.meta, readOnly: true, workspacePath: NOTES_FOLDER } } });
  useHandoffStore.setState({ incoming: { notes: { serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1', requestId } } });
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
  useHandoffStore.setState({ incoming: { notes: { serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1', requestId } } });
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
  const host = installWriteBackHost(new Set([NOTES_FOLDER]), { root: NOTES_FOLDER }, [], uploadRecordAnswers());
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

it('drops a move back this computer asked for before it was paired with the same server again, so it can be asked for again', async () => {
  useChatStore.setState({ conversationIndex: { notes: { ...env.meta, readOnly: true } } });
  useHandoffStore.setState({ incoming: { notes: { serverId: 'server', deviceId: 'removed', requestId: 'request' } } });
  env.call.mockImplementation(async (method: string) => {
    if (method === 'conversations.list') return { items: [{ id: 'notes', location: 'cloud', locationCurrent: true }], deletedIds: [], deletedCursor: 0 };
    if (method === 'handoff.pending') return { items: [], nextAfter: null };
    return { ok: true };
  });

  await resumePendingHandoffs();

  expect(useHandoffStore.getState().incoming).toEqual({});
  expect(useHandoffStore.getState().conversations.notes).toBe('cloud');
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

it('keeps an open conversation read-only after a failed saved-message read and retries on reconnection', async () => {
  const meta = { ...env.meta, readOnly: true };
  env.loadIndex.mockResolvedValue({ version: 1, entries: { notes: meta } });
  const saved = [JSON.parse(packetFiles()['messages.jsonl'])];
  env.loadMessages.mockRejectedValueOnce(new Error('EIO')).mockResolvedValue(saved);
  useChatStore.setState({ conversationIndex: { notes: meta }, conversations: {
    notes: { ...meta, status: 'running', messages: [{ id: 'unsaved', role: 'assistant', content: 'Partial', timestamp: 5 }] },
  } });
  useHandoffStore.setState({ conversations: { notes: 'cloud' }, sent: {
    notes: { serverId: 'server', deviceId: 'office', requestId: 'sent', queuedInputs: [], messageCount: 1 },
  } });
  await resumePendingHandoffs();
  expect(env.loadMessages).toHaveBeenCalledWith('notes', { strictRead: true });
  expect(useChatStore.getState().conversations.notes.readOnly).toBe(true);
  expect(useHandoffStore.getState().sent.notes).toBeDefined();
  await resumePendingHandoffs();
  expect(useChatStore.getState().conversations.notes).toMatchObject({ readOnly: false, status: 'idle', messages: saved });
  expect(useHandoffStore.getState().sent.notes).toBeUndefined();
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

it('deletes the read-only copy of a conversation whose move to the cloud got no answer here and that another computer deleted there', async () => {
  const entries = { moved: { ...env.meta, id: 'moved', readOnly: true } };
  env.loadIndex.mockResolvedValue({ version: 1, entries });
  useChatStore.setState({ conversationIndex: entries });
  useHandoffStore.setState({ outgoing: { moved: { serverId: 'server', deviceId: 'office', requestId: 'request', queuedInputs: [], locationRevision: 0 } } });
  // The server took the move, then another computer deleted the conversation in the cloud.
  env.call.mockImplementation(async (method: string) => {
    if (method === 'handoff.settle') return { state: 'abandoned' };
    if (method === 'conversations.list') return { items: [], deletedIds: ['moved'], deletedCursor: 1 };
    if (method === 'handoff.pending') return { items: [], nextAfter: null };
    return { ok: true };
  });
  const stops: unknown[] = [];
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === 'background_command_stop_conversation') stops.push(args);
    return null;
  });
  try {
    await resumePendingHandoffs();

    expect(stops).toEqual([{ conversationId: 'moved' }]);
    expect(env.deleteConversationFiles).toHaveBeenCalledWith('moved', { strict: true });
    expect(useChatStore.getState().conversationIndex).toEqual({});
    expect(useHandoffStore.getState().outgoing).toEqual({});
  } finally {
    vi.mocked(invoke).mockReset();
  }
});

it('deletes the read-only copy of a conversation deleted in the cloud that only the index on disk lists', async () => {
  const sent = { serverId: 'server', deviceId: 'office', requestId: 'request', queuedInputs: [], messageCount: 1 };
  env.loadIndex.mockResolvedValue({ version: 1, entries: { moved: { ...env.meta, id: 'moved', readOnly: true } } });
  useChatStore.setState({ conversationIndex: {} });
  useHandoffStore.setState({ sent: { moved: sent } });
  env.call.mockImplementation(async (method: string) => {
    if (method === 'conversations.list') return { items: [], deletedIds: ['moved'], deletedCursor: 1 };
    if (method === 'handoff.pending') return { items: [], nextAfter: null };
    return { ok: true };
  });
  const stops: unknown[] = [];
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === 'background_command_stop_conversation') stops.push(args);
    return null;
  });
  try {
    await resumePendingHandoffs();

    expect(stops).toEqual([{ conversationId: 'moved' }]);
    expect(env.deleteConversationFiles).toHaveBeenCalledWith('moved', { strict: true });
    expect(useHandoffStore.getState().sent).toEqual({});
  } finally {
    vi.mocked(invoke).mockReset();
  }
});

it('keeps the read-only copy of a conversation deleted in the cloud, with a notice to try again, when its background commands here cannot be stopped', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const sent = { serverId: 'server', deviceId: 'office', requestId: 'request', queuedInputs: [], messageCount: 1 };
  const entries = { moved: { ...env.meta, id: 'moved', readOnly: true } };
  env.loadIndex.mockResolvedValue({ version: 1, entries });
  useChatStore.setState({ conversationIndex: entries });
  useHandoffStore.setState({ sent: { moved: sent } });
  // The server names a deletion to a list that asks for those after a cursor (`deletedSince`) only when it came later.
  const deletions = [{ id: 'moved', cursor: 1 }];
  const lists: unknown[] = [];
  env.call.mockImplementation(async (method: string, params: { deletedSince?: number }) => {
    if (method === 'conversations.list') {
      lists.push(params);
      const since = params.deletedSince ?? 0;
      return { items: [], deletedIds: deletions.filter(({ cursor }) => cursor > since).map(({ id }) => id), deletedCursor: 1 };
    }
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
    // Its record stays, and the deletion cursor stays where it was, so the next list names the deletion again.
    expect(useHandoffStore.getState().sent).toEqual({ moved: sent });
    expect(useHandoffStore.getState().epochs).toEqual({});
    expect(useHandoffStore.getState().conversations.moved).toBeUndefined();
    expect(env.mirrorReclaimedConversation).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.map(toast => [toast.type, toast.title])).toEqual([['error', getI18n().sidebar.deleteConversationFailed]]);

    stopFails = false;
    // Each pass reads the list twice: for the pending transfers, then for the conversations held here.
    await resumePendingHandoffs();
    expect(lists).toEqual([{}, {}, {}, {}]);
    expect(stops).toHaveLength(2);
    expect(useChatStore.getState().conversationIndex).toEqual({});
    expect(useHandoffStore.getState().sent).toEqual({});
    expect(useHandoffStore.getState().epochs).toEqual({ server: { dataEpoch: 'epoch-1', deletedCursor: 1 } });
    expect(env.mirrorReclaimedConversation).not.toHaveBeenCalled();

    await resumePendingHandoffs();
    expect(lists.slice(4)).toEqual([{ deletedSince: 1 }, { deletedSince: 1 }]);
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
    on: () => ({ call: (() => new Promise(() => {})) as never, prepareCall: undefined as never }),
    getSnapshot: () => ({ status: 'connected' as const, server: { serverId: 'server', deviceId: 'office' } as never, revision: 1, dataEpoch: env.dataEpoch }),
    subscribe: () => () => {},
  };
  const outcome = deleteCloudConversation('moved', { serverId: 'server', deviceId: 'office', dataEpoch: env.dataEpoch }, stopped, link);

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

it('keeps the input of a message the server has not saved yet when it installs a copy', async () => {
  const host = installHost({});
  useChatStore.setState({ conversationIndex: { notes: { ...env.meta, readOnly: true } } });
  const copy = { ...packetFiles(), 'messages.jsonl': packetFiles()['messages.jsonl']
    + JSON.stringify({ id: 'waiting', role: 'user', content: 'Then the chart', timestamp: 2, loopId: 'run', runState: 'pending' }) + '\n' };
  env.call.mockResolvedValueOnce({ data: Buffer.from(JSON.stringify(copy)).toString('base64'), nextOffset: null, snapshotId: 'copy' });
  await refreshCloudCopy('notes');
  expect([...env.installedFiles.values()]).toContain(copy['messages.jsonl']);
  expect(host).toHaveBeenCalledWith('inputs.save', expect.objectContaining({ inputs: [], installed: ['message'] }));
});

describe('a conversation the server started', () => {
  const reply = JSON.stringify({ id: 'reply', role: 'assistant', content: 'Weekly report ready.', timestamp: 6 }) + '\n';
  const copyOf = (entry: Record<string, unknown>) => ({
    'index.json': { version: 1, entries: { weekly: { id: 'weekly', title: 'Weekly report', createdAt: 5, updatedAt: 6, lastUserMessageAt: 5, ...entry } } },
    'messages.jsonl': reply, 'stream-snapshot.json': null, 'checkpoint.json': null,
  });
  const answerCopy = (copy: (() => object) | Error) => env.call.mockImplementation(async (method: string) => {
    if (method !== 'handoff.readCopy') throw new Error('Unexpected call ' + method);
    if (copy instanceof Error) throw copy;
    return { data: Buffer.from(JSON.stringify(copy())).toString('base64'), nextOffset: null, snapshotId: 'copy' };
  });
  const weekly = { id: 'weekly', title: 'Weekly report', updatedAt: 6 };

  it('shows once its copy is read, as a read-only copy under its id joined to its cloud task', async () => {
    answerCopy(() => copyOf({ scheduledTaskId: 'report' }));
    // The joining is recorded before the copy is joined.
    const joining = vi.fn(() => expect(useCloudTaskStore.getState().links).toEqual({}));
    expect(await showServerConversation(weekly, joining)).toBe('shown');
    expect(joining).toHaveBeenCalledOnce();
    expect(env.updateIndexEntry).toHaveBeenCalledTimes(1);
    // The schedule's own mark stays out: the sidebar lists the conversation as a cloud task.
    expect(useChatStore.getState().conversationIndex.weekly).toEqual({
      id: 'weekly', title: 'Weekly report', createdAt: 5, updatedAt: 6, lastUserMessageAt: 5, messageCount: 1, readOnly: true,
    });
    expect([...env.installedFiles.values()]).toContain(reply);
    expect(useCloudTaskStore.getState().links).toEqual({ weekly: { cloudId: 'weekly', serverId: 'server' } });
    expect(useHandoffStore.getState().conversations.weekly).toBe('cloud');

    // A copy already shown is read again.
    env.call.mockClear();
    expect(await showServerConversation(weekly, () => {})).toBe('shown');
    expect(env.call).toHaveBeenCalledWith('handoff.readCopy', { conversationId: 'weekly', offset: 0 });
  });

  it('takes the run settings the server gives a copy that has none of its own', async () => {
    answerCopy(() => copyOf({ permissionMode: 'smart' }));
    expect(await showServerConversation(weekly, () => {})).toBe('shown');
    expect(useChatStore.getState().conversationIndex.weekly).toMatchObject({ permissionMode: 'smart', readOnly: true });
  });

  it('leaves no entry when the server no longer gives its copy', async () => {
    answerCopy(new CloudRpcError(-32004, 'This computer has no cloud copy of the conversation'));
    expect(await showServerConversation(weekly, () => {})).toBe('gone');
    expect(env.updateIndexEntry).not.toHaveBeenCalled();
    expect(useChatStore.getState().conversationIndex.weekly).toBeUndefined();
    expect(useCloudTaskStore.getState().links).toEqual({});
  });

  it('shows the conversation of a cloud listener\'s run in the sidebar, as one of a cloud scheduled task', async () => {
    answerCopy(() => copyOf({ triggerId: 'webhook' }));
    expect(await showServerConversation(weekly, () => {})).toBe('shown');
    expect(env.updateIndexEntry).toHaveBeenCalledTimes(1);
    expect([...env.installedFiles.values()]).toContain(reply);
    // The listener's own mark stays out: the sidebar lists the conversation as a cloud task.
    expect(useChatStore.getState().conversationIndex.weekly).toEqual({
      id: 'weekly', title: 'Weekly report', createdAt: 5, updatedAt: 6, lastUserMessageAt: 5, messageCount: 1, readOnly: true,
    });
    expect(useCloudTaskStore.getState().links).toEqual({ weekly: { cloudId: 'weekly', serverId: 'server' } });
  });

  it('leaves a conversation of this computer under the same id alone', async () => {
    answerCopy(() => copyOf({}));
    expect(await showServerConversation({ id: 'notes' }, () => {})).toBe('kept');
    expect(env.call).not.toHaveBeenCalled();
    joinServerConversation('notes', 'server');
    expect(useCloudTaskStore.getState().links.notes).toBeUndefined();
    expect(useChatStore.getState().conversationIndex.notes.readOnly).toBeUndefined();
  });

  it('joins a copy shown before to its cloud task again without reading it', () => {
    useChatStore.setState({ conversationIndex: { weekly: { id: 'weekly', title: 'Weekly report', createdAt: 5, updatedAt: 6, messageCount: 1, readOnly: true } } });
    joinServerConversation('weekly', 'server');
    expect(env.call).not.toHaveBeenCalled();
    expect(useCloudTaskStore.getState().links).toEqual({ weekly: { cloudId: 'weekly', serverId: 'server' } });
    expect(useHandoffStore.getState().conversations.weekly).toBe('cloud');
  });
});

describe('the conversations the server started, as each connection shows them', () => {
  type Listed = {
    id: string; title: string; location: 'cloud' | 'device'; locationCurrent: true; status: 'finished'; updatedAt: number; contentRevision: number;
    origin?: { deviceId: string };
  };
  const started = (id: string, contentRevision = 6, location: 'cloud' | 'device' = 'cloud'): Listed => ({
    id, title: 'Report ' + id, location, locationCurrent: true, status: 'finished', updatedAt: 6, contentRevision,
  });
  const reply = (id: string) => JSON.stringify({ id: 'reply-' + id, role: 'assistant', content: 'Ready: ' + id, timestamp: 6 }) + '\n';
  let listed: Listed[];
  /** The conversations the list names deleted. */
  let deleted: string[];
  /** Conversation id → what the server answers to a read of its copy instead of the copy. */
  let refusals: Map<string, Error>;
  const session = { serverId: 'server', call: env.call } as never;
  const reads = () => env.call.mock.calls.filter(([method]) => method === 'handoff.readCopy').map(([, params]) => params.conversationId);
  const index = () => useChatStore.getState().conversationIndex;

  beforeEach(() => {
    localStorage.removeItem('abu-cloud-server-conversations:' + JSON.stringify(['server', 'office']));
    localStorage.removeItem('abu-cloud-server-conversations:' + JSON.stringify(['other', 'office']));
    listed = [];
    deleted = [];
    refusals = new Map();
    env.loadIndex.mockImplementation(async () => ({ version: 1, entries: { ...useChatStore.getState().conversationIndex } }));
    env.call.mockImplementation(async (method: string, params: { conversationId: string }) => {
      if (method === 'conversations.list') return { items: listed, deletedIds: deleted, deletedCursor: deleted.length };
      if (method !== 'handoff.readCopy') throw new Error('Unexpected call ' + method);
      const refusal = refusals.get(params.conversationId);
      if (refusal) throw refusal;
      const id = params.conversationId;
      const files = {
        'index.json': { version: 1, entries: { [id]: { id, title: 'Report ' + id, createdAt: 5, updatedAt: 6 } } },
        'messages.jsonl': reply(id), 'stream-snapshot.json': null, 'checkpoint.json': null,
      };
      return { data: Buffer.from(JSON.stringify(files)).toString('base64'), nextOffset: null, snapshotId: 'copy-' + id };
    });
  });

  it('shows every conversation the server started, however many ran while this computer was closed', async () => {
    const runs = Array.from({ length: 25 }, (_, i) => started('run-' + i));
    listed = [...runs, { ...started('sent'), origin: { deviceId: 'home' } }, started('moved', 6, 'device')];
    await showServerConversations(session);
    expect(reads()).toEqual(runs.map((run) => run.id));
    for (const run of runs) expect(index()[run.id]).toMatchObject({ readOnly: true, messageCount: 1 });
    expect(index().sent).toBeUndefined();
  });

  it('reads a conversation again only once the server changed it or its data changed', async () => {
    listed = [started('report')];
    await showServerConversations(session);
    env.call.mockClear();
    await showServerConversations(session);
    expect(reads()).toEqual([]);
    expect(useCloudTaskStore.getState().links.report).toEqual({ cloudId: 'report', serverId: 'server' });

    listed = [started('report', 7)];
    await showServerConversations(session);
    expect(reads()).toEqual(['report']);

    // The revision says the server changed it, also when its time went back with the server's clock.
    env.call.mockClear();
    listed = [{ ...started('report', 8), updatedAt: 1 }];
    await showServerConversations(session);
    expect(reads()).toEqual(['report']);

    // A restored backup gives the server new data: everything is read again.
    env.call.mockClear();
    env.dataEpoch = 'epoch-2';
    await showServerConversations(session);
    expect(reads()).toEqual(['report']);
  });

  it('removes a copy the server no longer gives, and goes on with the others', async () => {
    listed = [started('moved-away'), started('report')];
    await showServerConversations(session);
    expect(index()['moved-away']).toBeDefined();

    refusals.set('moved-away', new CloudRpcError(-32004, 'This computer has no cloud copy of the conversation'));
    listed = [started('moved-away', 7), started('report', 7)];
    await showServerConversations(session);
    expect(index()['moved-away']).toBeUndefined();
    expect(useCloudTaskStore.getState().links['moved-away']).toBeUndefined();
    expect(index().report).toBeDefined();
    expect(reads()).toEqual(['moved-away', 'report', 'moved-away', 'report']);

    // The same answer to the new lines of a copy removes it as well.
    refusals.set('report', new CloudRpcError(-32004, 'This computer has no cloud copy of the conversation'));
    await followConversationLines('server', { seq: 9, type: 'conversation.mirrorChanged', conversationId: 'report', payload: {} });
    expect(index().report).toBeUndefined();
  });

  it('goes on with the other conversations when one copy cannot be read, and reports that failure', async () => {
    listed = [started('broken'), started('report')];
    refusals.set('broken', new CloudRpcError(-32603, 'Internal error'));
    await expect(showServerConversations(session)).rejects.toMatchObject({ code: -32603 });
    expect(index().report).toMatchObject({ readOnly: true });
    expect(index().broken).toBeUndefined();
    // Not read yet: the next showing reads it again.
    refusals.clear();
    env.call.mockClear();
    await showServerConversations(session);
    expect(reads()).toEqual(['broken']);
    expect(index().broken).toMatchObject({ readOnly: true });
  });

  it('gives up a copy that keeps expiring while it is read after three attempts', async () => {
    listed = [started('restless')];
    const answer = env.call.getMockImplementation()!;
    let attempts = 0;
    env.call.mockImplementation(async (method: string, params: { conversationId: string; offset?: number }) => {
      if (method !== 'handoff.readCopy' || attempts >= 10) return answer(method, params);
      // A first part, then the snapshot has expired before the rest is read.
      if (params.offset === 0) { attempts += 1; return { data: Buffer.from('{"a').toString('base64'), nextOffset: 3, snapshotId: '00000000-0000-4000-8000-00000000000' + attempts % 10 }; }
      throw new CloudRpcError(-32004, 'The conversation snapshot has expired');
    });
    await expect(showServerConversations(session)).rejects.toThrow(/kept changing/);
    expect(attempts).toBe(3);
    expect(index().restless).toBeUndefined();
  });

  it('gives up reading a copy shown before that keeps expiring after three attempts, and shows the others', async () => {
    listed = [started('restless')];
    await showServerConversations(session);
    const answer = env.call.getMockImplementation()!;
    let attempts = 0;
    env.call.mockImplementation(async (method: string, params: { conversationId: string; offset?: number }) => {
      if (method !== 'handoff.readCopy' || params.conversationId !== 'restless') return answer(method, params);
      if (params.offset === 0) { attempts += 1; return { data: Buffer.from('{"a').toString('base64'), nextOffset: 3, snapshotId: '00000000-0000-4000-8000-00000000000' + attempts % 10 }; }
      throw new CloudRpcError(-32004, 'The conversation snapshot has expired');
    });
    listed = [started('restless', 7), started('report')];
    await expect(showServerConversations(session)).rejects.toThrow(/kept changing/);
    expect(attempts).toBe(3);
    expect(index().report).toMatchObject({ readOnly: true, messageCount: 1 });
    // The next showing is not held up by it, and reads it again.
    env.call.mockImplementation(answer);
    env.call.mockClear();
    await showServerConversations(session);
    expect(reads()).toEqual(['restless']);
  });

  it('reports a failure of one conversation that came before the connection ended', async () => {
    listed = [started('broken'), started('report'), started('later')];
    refusals.set('broken', new CloudRpcError(-32603, 'Internal error'));
    refusals.set('report', new CloudDisconnectedError());
    await expect(showServerConversations(session)).rejects.toMatchObject({ code: -32603 });
    // Without the connection the rest waits for the next one.
    expect(reads()).toEqual(['broken', 'report']);
  });

  it('runs one showing at a time, and saves a conversation as read only once its copy is in place', async () => {
    listed = [started('report')];
    refusals.set('report', new CloudDisconnectedError());
    const first = showServerConversations(session);
    const second = showServerConversations(session);
    await expect(first).rejects.toBeInstanceOf(CloudDisconnectedError);
    refusals.clear();
    await second.catch(() => undefined);
    await showServerConversations(session);
    expect(index().report).toMatchObject({ readOnly: true, messageCount: 1 });
  });

  it('tells a connection that ended or changed from any other failure by the error alone', async () => {
    listed = [started('report'), started('second')];
    const answer = env.call.getMockImplementation()!;
    const failure = () => showServerConversations(session).then(() => { throw new Error('The showing went through'); }, (error: unknown) => error);
    // The computer is paired with another server while a copy is read.
    env.call.mockImplementation(async (method: string, params: { conversationId: string }) => {
      const result = await answer(method, params);
      if (method === 'handoff.readCopy') env.serverId = 'other';
      return result;
    });
    expect(connectionChanged(await failure())).toBe(true);
    expect(index().report).toBeUndefined();
    // The connection ends while a copy is read.
    env.serverId = 'server';
    env.call.mockImplementation(answer);
    refusals.set('report', new CloudDisconnectedError());
    expect(connectionChanged(await failure())).toBe(true);
    expect(connectionChanged(new CloudRpcError(-32603, 'Internal error'))).toBe(false);
    expect(connectionChanged(new Error('Cloud copy snapshot changed'))).toBe(false);
  });

  it('still takes a copy out of the cloud on unpairing when reading it under new server data failed', async () => {
    listed = [started('report')];
    await showServerConversations(session);
    env.dataEpoch = 'epoch-2';
    refusals.set('report', new CloudRpcError(-32603, 'Internal error'));
    await expect(showServerConversations(session)).rejects.toMatchObject({ code: -32603 });
    expect(useCloudTaskStore.getState().links.report).toEqual({ cloudId: 'report', serverId: 'server' });
    forgetServerConversations();
    expect(useCloudTaskStore.getState().links.report).toBeUndefined();
    expect(useHandoffStore.getState().conversations.report).toBeUndefined();
  });

  it('leaves the conversations of a server this computer no longer pairs with out of the cloud', async () => {
    listed = [started('report')];
    await showServerConversations(session);
    expect(useHandoffStore.getState().conversations.report).toBe('cloud');
    forgetServerConversations();
    expect(useCloudTaskStore.getState().links.report).toBeUndefined();
    expect(useHandoffStore.getState().conversations.report).toBeUndefined();
    // The copy stays, read-only, as what the conversation was.
    expect(index().report).toMatchObject({ readOnly: true });

    // Paired with another server, the first one's conversations are no longer its cloud tasks.
    await showServerConversations(session);
    expect(useCloudTaskStore.getState().links.report).toEqual({ cloudId: 'report', serverId: 'server' });
    env.serverId = 'other';
    listed = [];
    await showServerConversations({ serverId: 'other', call: env.call } as never);
    expect(useCloudTaskStore.getState().links.report).toBeUndefined();
  });

  describe('the copy of one the server deleted or no longer gives', () => {
    const computer = { serverId: 'server', deviceId: 'office' };
    const notFound = () => new CloudRpcError(-32004, 'This computer has no cloud copy of the conversation');
    const recorded = () => readServerStarted(computer)?.conversations ?? {};
    const linesOf = (id: string) => followConversationLines('server', { seq: 9, type: 'conversation.mirrorChanged', conversationId: id, payload: {} });
    const notices = () => useToastStore.getState().toasts.map(toast => [toast.type, toast.title]);
    /** The main process stops the background commands of a conversation as `answer` says; returns the conversations it was asked to stop. */
    function stopsAnswered(answer: () => Promise<unknown> = async () => null) {
      const stops: string[] = [];
      vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd !== 'background_command_stop_conversation') return null;
        stops.push((args as { conversationId: string }).conversationId);
        return answer();
      });
      return stops;
    }
    /** The server holds its answers to `conversations.delete` until `answer` settles; the rest is answered as before. */
    function serverAnswersDeleteWith(answer: Promise<unknown>) {
      const listing = env.call.getMockImplementation()!;
      env.call.mockImplementation(async (method: string, params: { conversationId: string }) =>
        method === 'conversations.delete' ? answer : listing(method, params));
    }
    const deletesSent = () => env.call.mock.calls.filter(([method]) => method === 'conversations.delete').map(([, params]) => params.id);
    /**
     * 删除会话 chosen in the sidebar's row menu for the conversation `id`, through the sidebar's own
     * delete (`useDeleteConversation`); resolves once its question is on the page, with the answer 删除.
     */
    async function deleteFromSidebar(id: string) {
      const wrapper = ({ children }: { children: ReactNode }) => createElement(DesignSystemProvider, null, children);
      const { result } = renderHook(() => useDeleteConversation(NO_CONVERSATION_ROW_FOCUS, true), { wrapper });
      await act(async () => {
        result.current.fromMenu(id);
        result.current.menuClosed();
      });
      const question = await screen.findByRole('alertdialog');
      return async () => {
        await act(async () => { fireEvent.click(within(question).getByRole('button', { name: getI18n().common.delete })); });
      };
    }

    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      useToastStore.setState({ toasts: [] });
    });
    afterEach(() => {
      cleanup();
      vi.mocked(invoke).mockReset();
      vi.restoreAllMocks();
      useToastStore.setState({ toasts: [] });
    });

    it('is left to the sidebar\'s delete under way when its new lines find no copy on the server', async () => {
      listed = [started('deleting-lines')];
      await showServerConversations(session);
      const answer = Promise.withResolvers<unknown>();
      serverAnswersDeleteWith(answer.promise);
      const stops = stopsAnswered();
      await (await deleteFromSidebar('deleting-lines'))();
      await vi.waitFor(() => expect(deletesSent()).toEqual(['deleting-lines']));
      refusals.set('deleting-lines', notFound());

      await linesOf('deleting-lines');

      // The sidebar's delete does what is left here once the server has answered.
      expect(stops).toEqual([]);
      expect(index()['deleting-lines']).toMatchObject({ readOnly: true });
      expect(useCloudTaskStore.getState().links['deleting-lines']).toEqual({ cloudId: 'deleting-lines', serverId: 'server' });
      answer.resolve({ ok: true });
      await vi.waitFor(() => expect(index()['deleting-lines']).toBeUndefined());
      expect(stops).toEqual(['deleting-lines']);
      // The next showing finds the copy gone and takes what is left of it out of the cloud.
      listed = [];
      deleted = ['deleting-lines'];
      await showServerConversations(session);
      expect(recorded()['deleting-lines']).toBeUndefined();
      expect(useHandoffStore.getState().conversations['deleting-lines']).toBeUndefined();
      expect(notices()).toEqual([]);
    });

    it('is handed to the sidebar\'s delete under way when the list names it deleted, and forgotten once that delete has taken it', async () => {
      listed = [started('deleting-list')];
      await showServerConversations(session);
      // The server's answer to the delete is lost: only a list settles it.
      serverAnswersDeleteWith(new Promise(() => {}));
      const stops = stopsAnswered();
      await (await deleteFromSidebar('deleting-list'))();
      await vi.waitFor(() => expect(deletesSent()).toEqual(['deleting-list']));
      listed = [];
      deleted = ['deleting-list'];

      await showServerConversations(session);

      // Only the sidebar's delete stops the commands and deletes the copy.
      await vi.waitFor(() => expect(index()['deleting-list']).toBeUndefined());
      expect(stops).toEqual(['deleting-list']);
      // Listed until the next showing finds the copy gone.
      expect(recorded()['deleting-list']).toBeDefined();
      await showServerConversations(session);
      expect(recorded()['deleting-list']).toBeUndefined();
      expect(useHandoffStore.getState().conversations['deleting-list']).toBeUndefined();
      expect(notices()).toEqual([]);
    });

    it('is forgotten with no stop and no notice when the list names it deleted after the sidebar deleted it', async () => {
      listed = [started('deleted-here')];
      await showServerConversations(session);
      serverAnswersDeleteWith(Promise.resolve({ ok: true }));
      stopsAnswered();
      await (await deleteFromSidebar('deleted-here'))();
      await vi.waitFor(() => expect(index()['deleted-here']).toBeUndefined());
      // What the sidebar's delete left: the record of the conversations the server started, the cloud place.
      expect(recorded()['deleted-here']).toBeDefined();
      expect(useHandoffStore.getState().conversations['deleted-here']).toBe('cloud');
      const stops = stopsAnswered(async () => { throw new Error('The main process did not stop the commands'); });
      listed = [];
      deleted = ['deleted-here'];

      await expect(showServerConversations(session)).resolves.toBeUndefined();

      expect(stops).toEqual([]);
      expect(notices()).toEqual([]);
      expect(recorded()['deleted-here']).toBeUndefined();
      expect(useHandoffStore.getState().conversations['deleted-here']).toBeUndefined();
    });

    it('is deleted once, with no notice, when the sidebar\'s delete is confirmed while a list\'s delete waits for the stop', async () => {
      listed = [started('both')];
      await showServerConversations(session);
      serverAnswersDeleteWith(Promise.resolve({ ok: true }));
      // The first stop is the list's; it answers once the sidebar's delete is done.
      const firstStop = Promise.withResolvers<null>();
      let stopCount = 0;
      const stops = stopsAnswered(() => (++stopCount === 1 ? firstStop.promise : Promise.resolve(null)));
      const confirm = await deleteFromSidebar('both');
      // Another device deletes the conversation while the sidebar's question is open.
      listed = [];
      deleted = ['both'];
      const showing = showServerConversations(session);
      await vi.waitFor(() => expect(stops).toEqual(['both']));

      await confirm();

      // The sidebar stops the commands itself (a stop finds those of the first still exiting, or
      // none left) and deletes the copy.
      await vi.waitFor(() => expect(index().both).toBeUndefined());
      expect(stops).toEqual(['both', 'both']);
      expect(deletesSent()).toEqual(['both']);
      firstStop.resolve(null);
      await expect(showing).resolves.toBeUndefined();
      expect(stops).toEqual(['both', 'both']);
      expect(recorded().both).toBeUndefined();
      expect(useHandoffStore.getState().conversations.both).toBeUndefined();
      expect(useCloudTaskStore.getState().links.both).toBeUndefined();
      expect(notices()).toEqual([]);
    });

    it('stays, with a notice, while its background commands cannot be stopped, and goes with the next list once they can', async () => {
      listed = [started('busy')];
      await showServerConversations(session);
      let stopFails = true;
      const stops = stopsAnswered(async () => {
        if (stopFails) throw new Error('The main process did not stop the commands');
        return null;
      });
      listed = [];
      deleted = ['busy'];

      await expect(showServerConversations(session)).resolves.toBeUndefined();

      expect(stops).toEqual(['busy']);
      expect(index().busy).toMatchObject({ readOnly: true });
      // Still the server's cloud task, and listed, so the next list tries again.
      expect(useCloudTaskStore.getState().links.busy).toEqual({ cloudId: 'busy', serverId: 'server' });
      expect(useHandoffStore.getState().conversations.busy).toBe('cloud');
      expect(recorded().busy).toBeDefined();
      expect(notices()).toEqual([['error', getI18n().sidebar.deleteConversationFailed]]);

      stopFails = false;
      await showServerConversations(session);
      expect(stops).toEqual(['busy', 'busy']);
      expect(index().busy).toBeUndefined();
      expect(useCloudTaskStore.getState().links.busy).toBeUndefined();
      expect(useHandoffStore.getState().conversations.busy).toBeUndefined();
      expect(recorded().busy).toBeUndefined();
    });

    it('stays, with a notice, when its new lines find no copy on the server and its background commands cannot be stopped', async () => {
      listed = [started('busy-lines')];
      await showServerConversations(session);
      const stops = stopsAnswered(async () => { throw new Error('The main process did not stop the commands'); });
      refusals.set('busy-lines', notFound());

      await expect(linesOf('busy-lines')).resolves.toBeUndefined();

      expect(stops).toEqual(['busy-lines']);
      expect(index()['busy-lines']).toMatchObject({ readOnly: true });
      expect(useCloudTaskStore.getState().links['busy-lines']).toEqual({ cloudId: 'busy-lines', serverId: 'server' });
      expect(recorded()['busy-lines']).toBeDefined();
      expect(notices()).toEqual([['error', getI18n().sidebar.deleteConversationFailed]]);
    });

    it('stays listed when the server no longer gives a copy read again and its background commands cannot be stopped', async () => {
      listed = [started('busy-read')];
      await showServerConversations(session);
      stopsAnswered(async () => { throw new Error('The main process did not stop the commands'); });
      // The server changed it, then deleted it before its copy was read.
      listed = [started('busy-read', 7)];
      refusals.set('busy-read', notFound());

      await showServerConversations(session);

      expect(index()['busy-read']).toMatchObject({ readOnly: true });
      expect(recorded()['busy-read']).toBeDefined();
      // The next list names it deleted: it goes once its commands stop.
      stopsAnswered();
      listed = [];
      deleted = ['busy-read'];
      await showServerConversations(session);
      expect(index()['busy-read']).toBeUndefined();
      expect(recorded()['busy-read']).toBeUndefined();
    });

    it('lists a copy written before, whose entry never reached the sidebar, before it deletes it, so a delete that leaves it is made again', async () => {
      env.loadIndex.mockResolvedValue({ version: 1, entries: { unseen: { id: 'unseen', title: 'Report unseen', createdAt: 5, updatedAt: 6, readOnly: true } } });
      refusals.set('unseen', notFound());
      const joining = vi.fn();
      let stopFails = true;
      const stops = stopsAnswered(async () => {
        if (stopFails) throw new Error('The main process did not stop the commands');
        return null;
      });

      expect(await showServerConversation({ id: 'unseen' }, joining)).toBe('staying');
      expect(joining).toHaveBeenCalledOnce();

      stopFails = false;
      expect(await showServerConversation({ id: 'unseen' }, joining)).toBe('gone');
      expect(stops).toEqual(['unseen', 'unseen']);
    });

    it('stops the background commands of a copy once when the showing and the cloud task list delete it at the same time', async () => {
      listed = [started('twice')];
      await showServerConversations(session);
      const stopped = Promise.withResolvers<null>();
      const stops = stopsAnswered(() => stopped.promise);
      listed = [];
      deleted = ['twice'];
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      // The watch's list also shows another cloud task: the list is applied, in the same turn as
      // the watch hands the deleted copy to its delete, once that task shows.
      const other = { id: 'other', title: 'Other', location: 'cloud', locationCurrent: true, status: 'finished', updatedAt: 6 };
      const watched = vi.fn(async (method: string) => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'conversations.list') return { items: [other], deletedIds: ['twice'], deletedCursor: 1 };
        throw new Error('Unexpected call ' + method);
      });
      const watchConnection = {
        subscribe: () => () => {}, onEvent: () => () => {}, start: async () => {}, connect: async () => {},
        getSnapshot: () => ({ status: 'connected', revision: 1, server: { ...computer, serverName: 'Server', serverEndpointId: 'endpoint' },
          dataEpoch: env.dataEpoch }),
        connectionClock: () => ({ hello: { dataEpoch: env.dataEpoch }, correction: 0 }),
        on: () => ({ call: watched }),
      } as never;

      const showing = showServerConversations(session);
      await vi.waitFor(() => expect(stops).toEqual(['twice']));
      const stopWatch = startCloudTaskWatch(watchConnection);
      try {
        // Both have handed the copy to its delete; neither has seen the copy go.
        await vi.waitFor(() => expect(useCloudTaskStore.getState().conversations.other).toBeDefined());
        expect(index().twice).toBeDefined();
        stopped.resolve(null);
        await showing;
        await vi.waitFor(() => expect(index().twice).toBeUndefined());

        expect(stops).toEqual(['twice']);
        expect(useCloudTaskStore.getState().links.twice).toBeUndefined();
        expect(useHandoffStore.getState().conversations.twice).toBeUndefined();
        expect(recorded().twice).toBeUndefined();
      } finally {
        stopWatch();
      }
    });

    it('stays, a conversation of this computer, when it is paired with another server while the new lines are read', async () => {
      listed = [started('switched')];
      await showServerConversations(session);
      const answer = env.call.getMockImplementation()!;
      env.call.mockImplementation(async (method: string, params: { conversationId: string }) => {
        if (method !== 'handoff.readCopy') return answer(method, params);
        // The answer of the server this computer was paired with arrives after the pairing changed.
        env.serverId = 'other';
        throw notFound();
      });
      const stops = stopsAnswered();

      await linesOf('switched');

      expect(stops).toEqual([]);
      expect(index().switched).toMatchObject({ readOnly: true });
    });
  });
});

it('says a move back the server could not prepare did not happen, keeps the server text in the console, and cancels it', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const requestId = readyFixture.params.payload.requestId;
  useHandoffStore.setState({ incoming: { notes: { serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1', requestId } } });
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
  useHandoffStore.setState({ incoming: { notes: { serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1', requestId } } });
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
  expect(getQueuedInputs('notes')).toMatchObject(outcome === 'accepted' ? [] : sent);
  clearInputQueue('notes');
  await runtime.restorePendingInputs();
  expect(getQueuedInputs('notes')).toMatchObject(outcome === 'accepted' ? [] : sent);
});

describe('moves recorded under another pairing', () => {
  /** A transfer to the cloud that got no answer, left with its queued inputs; returns its request id and inputs. */
  async function unansweredTransfer() {
    enqueueUserInput('notes', 'Check the numbers');
    const queued = getQueuedInputs('notes').map(({ id, text, timestamp }) => ({ id, text, timestamp }));
    env.call.mockResolvedValueOnce({ items: [] }).mockRejectedValueOnce(new Error('Transport closed'));
    await expect(handoffToCloud('notes')).rejects.toThrow('Transport closed');
    env.loadIndex.mockImplementation(async () => ({ version: 1, entries: useChatStore.getState().conversationIndex }));
    return { requestId: useHandoffStore.getState().outgoing.notes.requestId, queued };
  }

  /** A move back whose package is installed here and whose completion got no answer. */
  async function unansweredMoveBack(queuedInputs: { id: string; text: string; timestamp: number }[] = []) {
    env.call.mockResolvedValueOnce({ items: [{ id: 'notes', location: 'cloud' }] }).mockResolvedValueOnce({ ok: true });
    await moveBackToThisComputer('notes');
    const [, { clientRequestId: requestId }] = env.call.mock.calls[1];
    env.call.mockRejectedValueOnce(new CloudDisconnectedError());
    await expect(receiveHandoffReady({ ...readyFixture.params.payload, conversationId: 'notes', requestId, deviceId: 'office', changes: [],
      package: { ...readyFixture.params.payload.package, files: packetFiles(), queuedInputs } })).rejects.toThrow();
    expect(useHandoffStore.getState().installed.notes).toMatchObject({ requestId, deviceId: 'office' });
    expect(useHandoffStore.getState().installed.notes.completed).toBeUndefined();
    env.dispatch.mockClear();
    env.call.mockClear();
  }

  it.each(['rejected', 'abandoned'] as const)('writes here again, with its queued inputs, a transfer of an earlier pairing that the server says did not happen (%s)', async outcome => {
    const { requestId, queued } = await unansweredTransfer();
    // The app restarted, which empties the queue it keeps in memory.
    clearInputQueue('notes');
    setQueueReadOnly('notes');
    // The computer was paired with the same server again, under a new device id.
    useHandoffStore.setState(({ outgoing }) => ({ outgoing: { notes: { ...outgoing.notes, deviceId: 'removed' } } }));
    env.call.mockImplementation(async method => {
      if (method === 'handoff.settle') return { state: outcome };
      if (method === 'conversations.list') return { items: [], deletedIds: [], deletedCursor: 0 };
      return { items: [], nextAfter: null };
    });

    await resumePendingHandoffs();

    expect(env.call).toHaveBeenCalledWith('handoff.settle', { conversationId: 'notes', locationRevision: 0, requestId });
    expect(useHandoffStore.getState().outgoing).toEqual({});
    expect(useHandoffStore.getState().sent).toEqual({});
    expect(useChatStore.getState().conversationIndex.notes.readOnly).toBe(false);
    expect(useHandoffStore.getState().conversations.notes).toBe('device');
    expect(getQueuedInputs('notes').map(({ id, text, timestamp }) => ({ id, text, timestamp }))).toEqual(queued);
    expect(() => enqueueUserInput('notes', 'One more')).not.toThrow();
  });

  it('writes here again a transfer the server says did not happen while the read of another conversation\'s move back fails', async () => {
    // The transfer of `notes` waits for the list, which shows the conversation on this computer.
    const { queued } = await unansweredTransfer();
    useHandoffStore.setState({ incoming: { second: { requestId: 'second', deviceId: 'office', serverId: 'server' } } });
    env.call.mockImplementation(async method => {
      if (method === 'handoff.settle') return { state: 'abandoned' };
      if (method === 'handoff.pending') return { items: [{ conversationId: 'second', requestId: 'second', state: 'ready' }], nextAfter: null };
      // The server keeps the connection and never answers: the read ends at the request timeout.
      if (method === 'handoff.pending.read') throw new Error('Request timed out');
      if (method === 'conversations.list') {
        return { items: [{ id: 'notes', location: 'device', deviceId: 'office', locationCurrent: true }], deletedIds: [], deletedCursor: 0 };
      }
      return { items: [], nextAfter: null };
    });

    await expect(resumePendingHandoffs()).rejects.toThrow('Request timed out');

    expect(useHandoffStore.getState().outgoing).toEqual({});
    expect(useChatStore.getState().conversationIndex.notes.readOnly).toBe(false);
    expect(getQueuedInputs('notes').map(({ id, text, timestamp }) => ({ id, text, timestamp }))).toEqual(queued);
    expect(useHandoffStore.getState().incoming.second).toEqual({ requestId: 'second', deviceId: 'office', serverId: 'server' });
  });

  it('keeps in the cloud, under the current pairing, a transfer of an earlier pairing that the server says took place', async () => {
    const { requestId } = await unansweredTransfer();
    useHandoffStore.setState(({ outgoing }) => ({ outgoing: { notes: { ...outgoing.notes, deviceId: 'removed' } } }));
    env.call.mockImplementation(async method => {
      if (method === 'handoff.settle') return { state: 'accepted' };
      if (method === 'conversations.list') return { items: [{ id: 'notes', location: 'cloud', locationCurrent: true }], deletedIds: [], deletedCursor: 0 };
      return { items: [], nextAfter: null };
    });

    await resumePendingHandoffs();

    expect(useHandoffStore.getState().outgoing).toEqual({});
    expect(useHandoffStore.getState().sent.notes).toMatchObject({ serverId: 'server', deviceId: 'office', requestId });
    expect(useChatStore.getState().conversationIndex.notes.readOnly).toBe(true);
    expect(getQueuedInputs('notes')).toEqual([]);
  });

  it('keeps the original device of a legacy transfer through settlement and a later reclaim', async () => {
    const { requestId, queued } = await unansweredTransfer();
    useHandoffStore.setState({ outgoing: { notes: {
      requestId, serverId: 'server', deviceId: 'removed', locationRevision: 0, queuedInputs: queued,
    } } });
    let inCloud = true;
    env.call.mockImplementation(async method => {
      if (method === 'handoff.settle') return { state: 'accepted' };
      if (method === 'conversations.list') return {
        items: inCloud ? [{ id: 'notes', location: 'cloud', locationCurrent: true }] : [], deletedIds: [], deletedCursor: 0,
      };
      return { items: [], nextAfter: null };
    });
    await resumePendingHandoffs();
    expect(useHandoffStore.getState().sent.notes.deviceId).toBe('office');
    inCloud = false;
    env.dataEpoch = 'restored';
    await resumePendingHandoffs();
    database!.restart();
    clearInputQueue('notes');
    await runtime.restorePendingInputs();
    const [kept] = getQueuedInputs('notes');
    expect.soft(kept.cloudOrigin).toEqual({ serverId: 'server', deviceId: 'removed', dataEpoch: '', conversationId: 'notes' });
    resumeUserInputQueue('notes');
    expect(dequeueNextUserInput('notes')).toBeUndefined();
    await decideQueuedInput('notes', kept, 'drop');
    database!.restart();
    await runtime.restorePendingInputs();
    expect(getQueuedInputs('notes')).toEqual([]);
  });

  it('writes here again, without asking any server, a transfer to a server this computer is no longer paired with', async () => {
    const { queued } = await unansweredTransfer();
    useChatStore.setState({ conversations: { notes: { ...env.meta, readOnly: true, status: 'running',
      messages: [{ id: 'unsaved', role: 'assistant', content: 'Partial', timestamp: 5 }] } } });
    clearInputQueue('notes');
    setQueueReadOnly('notes');
    env.serverId = 'server-2';
    env.status = 'offline';
    env.call.mockClear();

    await resumePendingHandoffs();

    expect(env.call).not.toHaveBeenCalled();
    expect(useHandoffStore.getState().outgoing).toEqual({});
    expect(useChatStore.getState().conversations.notes).toMatchObject({ status: 'idle', messages: [JSON.parse(packetFiles()['messages.jsonl'])] });
    expect(useChatStore.getState().conversationIndex.notes.readOnly).toBe(false);
    expect(useHandoffStore.getState().conversations.notes).toBe('device');
    expect(getQueuedInputs('notes').map(({ id, text, timestamp }) => ({ id, text, timestamp }))).toEqual(queued);
  });

  it('installs a move back of an earlier pairing that the server shows done, without asking to complete it again, and keeps it writable here', async () => {
    await unansweredMoveBack();
    useHandoffStore.setState(({ installed }) => ({ installed: { notes: { ...installed.notes, deviceId: 'removed' } } }));
    env.call.mockImplementation(async method => {
      if (method === 'conversations.list') return { items: [{ id: 'notes', location: 'device', deviceId: 'removed', locationCurrent: true }], deletedIds: [], deletedCursor: 0 };
      if (method === 'handoff.pending') return { items: [], nextAfter: null };
      if (method === 'conversations.read') return { lines: [], firstLine: 0, lastLine: -1, totalLines: 0 };
      return { ok: true };
    });

    await resumePendingHandoffs();

    expect(env.call).not.toHaveBeenCalledWith('handoff.toDevice.complete', expect.anything());
    expect(useHandoffStore.getState().installed).toEqual({});
    expect(useChatStore.getState().conversations.notes.readOnly).toBe(false);
    expect(useHandoffStore.getState().conversations.notes).toBe('device');
    expect(env.dispatch).toHaveBeenCalledOnce();
    // The server still shows the conversation on the earlier pairing: this computer's place, at the next connection too.
    await resumePendingHandoffs();
    expect(useChatStore.getState().conversationIndex.notes.readOnly).toBe(false);
    expect(Object.keys(useChatStore.getState().conversationIndex)).toEqual(['notes']);
  });

  it('deletes the copy of a transfer of an earlier pairing that the server did not take and another device deleted', async () => {
    await unansweredTransfer();
    useHandoffStore.setState(({ outgoing }) => ({ outgoing: { notes: { ...outgoing.notes, deviceId: 'removed' } } }));
    // A receipt kept under the earlier device id is unknown to the new one, and the deleted conversation has no place.
    env.call.mockImplementation(async method => {
      if (method === 'handoff.settle') return { state: 'abandoned' };
      if (method === 'conversations.list') return { items: [], deletedIds: ['notes'], deletedCursor: 1 };
      if (method === 'handoff.pending') return { items: [], nextAfter: null };
      return { ok: true };
    });
    const stops: unknown[] = [];
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'background_command_stop_conversation') stops.push(args);
      return null;
    });
    try {
      await resumePendingHandoffs();

      expect(stops).toEqual([{ conversationId: 'notes' }]);
      expect(env.deleteConversationFiles).toHaveBeenCalledWith('notes', { strict: true });
      expect(useChatStore.getState().conversationIndex.notes).toBeUndefined();
      expect(useHandoffStore.getState().outgoing).toEqual({});
    } finally {
      vi.mocked(invoke).mockReset();
    }
  });

  it('drops a move back of an earlier pairing that the server shows still in the cloud, keeping the copy read-only', async () => {
    await unansweredMoveBack();
    useHandoffStore.setState(({ installed }) => ({ installed: { notes: { ...installed.notes, deviceId: 'removed' } } }));
    env.call.mockImplementation(async method => {
      if (method === 'conversations.list') return { items: [{ id: 'notes', location: 'cloud', locationCurrent: true }], deletedIds: [], deletedCursor: 0 };
      if (method === 'handoff.pending') return { items: [], nextAfter: null };
      return { ok: true };
    });

    await resumePendingHandoffs();

    expect(env.call).not.toHaveBeenCalledWith('handoff.toDevice.complete', expect.anything());
    expect(useHandoffStore.getState()).toMatchObject({ installed: {}, incoming: {}, conversations: { notes: 'cloud' } });
    expect([...env.installedFiles.keys()]).toEqual([]);
    expect(env.dispatch).not.toHaveBeenCalled();
  });

  it('installs, without asking any server and without running anything, a move back whose server this computer is no longer paired with', async () => {
    // The server it came from may still run the conversation: what the move held waits for the person.
    const queued = [{ id: 'input-a', text: 'Check the numbers', timestamp: 1 }, { id: 'input-b', text: 'Write the report', timestamp: 2 }];
    await unansweredMoveBack(queued);
    env.serverId = 'server-2';
    env.status = 'offline';

    await resumePendingHandoffs();

    expect(env.call).not.toHaveBeenCalled();
    expect(useHandoffStore.getState().installed).toEqual({});
    expect(useChatStore.getState().conversations.notes.readOnly).toBe(false);
    expect(useHandoffStore.getState().conversations.notes).toBe('device');
    expect(env.dispatch).not.toHaveBeenCalled();
    expect(getQueuedInputs('notes').map(({ id, text, timestamp }) => ({ id, text, timestamp }))).toEqual(queued);
    expect(isUserInputQueuePaused('notes')).toBe(true);
    expect(() => enqueueUserInput('notes', 'One more')).not.toThrow();
  });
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

it('keeps stopped messages paused when moving to the cloud', async () => {
  const input = { id: 'paused', text: 'Later', timestamp: 1 };
  restoreDequeuedUserInput('notes', input);
  await handoffToCloud('notes');
  expect(getQueuedInputs('notes')).toMatchObject([input]);
  expect(isUserInputQueuePaused('notes')).toBe(true);
  expect(env.call.mock.calls.find(([method]) => method === 'handoff.toCloud')![1].package.queuedInputs).toBeUndefined();
  clearInputQueue('notes');
  await runtime.restorePendingInputs();
  expect(getQueuedInputs('notes')).toMatchObject([{ ...input,
    cloudOrigin: { serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1', conversationId: 'notes' } }]);
  expect(isUserInputQueuePaused('notes')).toBe(true);
});

it('remembers a transferred input confirmed in the ledger even when a later restore omits that line', async () => {
  database = pendingDatabase();
  enqueueUserInput('notes', 'Already done');
  const [message] = getQueuedInputs('notes');
  const files = packetFiles();
  files['messages.jsonl'] += JSON.stringify({ id: message.id, role: 'user', content: message.text, timestamp: message.timestamp }) + '\n';
  env.loadIndex.mockImplementation(async () => ({ version: 1, entries: useChatStore.getState().conversationIndex }));
  env.call.mockImplementation(async method => {
    if (method === 'handoff.readCopy') return { data: Buffer.from(JSON.stringify(files)).toString('base64'), nextOffset: null };
    if (method === 'handoff.toCloud') return { ok: true };
    return { items: [], nextAfter: null, deletedIds: [], deletedCursor: 0 };
  });
  await handoffToCloud('notes');
  expect(env.call).toHaveBeenCalledWith('handoff.readCopy', expect.anything());
  expect(getQueuedInputs('notes')).toEqual([]);
  env.dataEpoch = 'restored';
  database.restart();
  await resumePendingHandoffs();
  database.restart();
  clearInputQueue('notes');
  await runtime.restorePendingInputs();
  expect(getQueuedInputs('notes')).toEqual([]);
  expect(database.dispatch('inputs.list', { localConversationId: 'notes', messageIds: [message.id] }))
    .toMatchObject([{ dataEpoch: 'epoch-1', state: 'ended' }]);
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
  const bytes = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'handoff.toCloud', dataEpoch: env.dataEpoch, params }) + '\n');
  files['messages.jsonl'] = 'x'.repeat(16 * 1024 ** 2 - bytes);
  useChatStore.setState({ conversationIndex: { notes: env.meta } });
  await handoffToCloud('notes');
  files['messages.jsonl'] += 'x';
  useChatStore.setState({ conversationIndex: { notes: env.meta } });
  await expect(handoffToCloud('notes')).rejects.toMatchObject({ name: 'MoveRefusedError', reason: 'tooLarge' });
});

it('resumes an acknowledged local installation while the server is offline', async () => {
  const requestId = 'local';
  useHandoffStore.setState({ incoming: { notes: { serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1', requestId } } });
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

it('checks the owner again after reading the move-back package on disk', async () => {
  useChatStore.setState({ conversationIndex: { notes: { ...env.meta, readOnly: true } } });
  installWriteBackHost(new Set([NOTES_FOLDER]), { root: NOTES_FOLDER });
  answerMoveBack('notes');
  await moveBackToThisComputer('notes');
  const { requestId } = useHandoffStore.getState().incoming.notes;
  const ready = readyToMoveBack('notes', requestId);
  const read = vi.spyOn(rendererConversationFs, 'readTextFile').mockImplementationOnce(async path => {
    env.serverId = 'different';
    return env.installedFiles.get(path)!;
  });
  try {
    await expect(receiveHandoffReady({ ...ready, package: { ...ready.package, queuedInputs: [
      { id: 'P', text: 'Private P', timestamp: 1 },
    ] } })).rejects.toThrow('paired server changed');
  } finally { read.mockRestore(); }
  expect(env.dispatch).not.toHaveBeenCalled();
  expect(env.call).not.toHaveBeenCalledWith('handoff.toDevice.complete', expect.anything());
  expect(useHandoffStore.getState().installed.notes).toMatchObject({ serverId: 'server', dataEpoch: 'epoch-1' });
  env.serverId = 'server';
  await resumePendingHandoffs();
  expect(useHandoffStore.getState().installed.notes).toBeUndefined();
});

it('applies a delayed epoch receipt only to the offline inputs included in the transaction', async () => {
  const db = pendingDatabase();
  const release = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  vi.stubGlobal('__ABU_SHELL__', { cloud: async (action: string, request: Record<string, unknown>) => {
    const value = db.dispatch(action, request);
    if (action === 'ops.advance') {
      written.resolve();
      await release.promise;
    }
    return { ok: true, value };
  } });
  const save = async (messageId: string) => {
    db.dispatch('ops.open', {
      localConversationId: 'notes', conversationId: 'notes', serverId: 'server', deviceId: 'office',
      messageId, requestId: messageId, kind: 'followUp', text: messageId, messageContent: messageId,
      timestamp: 1, mayHaveRun: false, attachmentPaths: [],
      task: { message: messageId, permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } },
    });
    await runtime.restorePendingInputs();
  };
  await save('P');
  const binding = bindListedEpochs(cloudConnection.getSnapshot(), { id: 'notes', listRevision: env.revision,
    listOrigin: { serverId: 'server', deviceId: 'office', dataEpoch: env.dataEpoch } });
  await written.promise;
  env.revision++;
  env.status = 'offline';
  await save('Q');
  release.resolve();
  await binding;
  const sends = useCloudTaskStore.getState().followUps.notes;
  expect(sends.P.followUp?.dataEpoch).toBe('epoch-1');
  expect.soft(sends.Q.followUp?.dataEpoch).toBeUndefined();
  db.restart();
  expect(db.dispatch('ops.list', {})).toMatchObject([{ messageId: 'P', dataEpoch: 'epoch-1' }, { messageId: 'Q', dataEpoch: undefined }]);
});

it('does not assign an epoch from a move-back list that returns after reconnecting', async () => {
  database = pendingDatabase();
  database.dispatch('ops.open', {
    localConversationId: 'notes', conversationId: 'notes', serverId: 'server', deviceId: 'office',
    messageId: 'P', requestId: 'P', kind: 'followUp', text: 'Private P', messageContent: 'Private P',
    timestamp: 1, mayHaveRun: false, attachmentPaths: [],
    task: { message: 'Private P', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } },
  });
  await runtime.restorePendingInputs();
  const listing = Promise.withResolvers<{ items: { id: string; location: string }[] }>();
  env.call.mockImplementationOnce(() => listing.promise);
  const moving = moveBackToThisComputer('notes');
  env.revision++;
  listing.resolve({ items: [{ id: 'notes', location: 'cloud' }] });
  await expect(moving).rejects.toThrow('paired server changed');
  database.restart();
  expect(database.dispatch('ops.list', {})).toMatchObject([{ messageId: 'P', dataEpoch: undefined }]);
  expect(useCloudTaskStore.getState().followUps.notes.P.followUp?.dataEpoch).toBeUndefined();
  expect(env.call.mock.calls.map(([method]) => method)).toEqual(['conversations.list']);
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
  expect(JSON.parse(storage)).toMatchObject({ version: 10, state: { installed: { [id]: { completed: true } } } });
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
