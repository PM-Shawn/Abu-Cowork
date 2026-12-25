// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { act, cleanup, fireEvent, renderHook, screen, within } from '@testing-library/react';
import { pendingDatabase } from '@/test/pendingDatabase';
import { createElement, type ReactNode } from 'react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { NO_CONVERSATION_ROW_FOCUS } from '@/components/sidebar/conversationRowFocus';
import { useDeleteConversation } from '@/components/sidebar/useDeleteConversation';
import { useChatStore } from '@/stores/chatStore';
import { useToastStore } from '@/stores/toastStore';
import { getI18n } from '@/i18n';
import { drainQueuedInputs } from '@/core/agent/userInputQueue';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { CloudDisconnectedError, CloudRpcError } from './client';
import { cloudConnection } from './connection';
import { deleteCloudConversation } from './conversationDeletion';
import { sendCloudTaskFromConversation, startCloudTaskWatch } from './cloudTaskRuntime';
import {
  followConversationLines, getHandoffDeviceConnectors, refreshCloudCopy, resumePendingHandoffs,
joinServerConversation, showServerConversation, useHandoffStore,
} from './handoff';
import { isConnectionLoss } from './bridge';
import { forgetServerConversations, showServerConversations } from './serverConversations';
import { readServerStarted } from './serverStartedRecord';
import { uploadRecordAnswers } from '@/test/uploadRecordAnswers';
import readyFixture from '../../../protocol/fixtures/v1/handoff.ready.event.json';

const env = vi.hoisted(() => ({
  call: vi.fn(), updateIndexEntry: vi.fn(), atomicWriteText: vi.fn(),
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
  findHandoffRunSessions: () => [], runAgentLoopDispatched: env.dispatch,
}));
vi.mock('@/core/sidecar/sidecarManager', () => ({ request: vi.fn() }));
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
  useHandoffStore.setState({ conversations: {}, moveBacks: {}, handOvers: {}, epochs: {}, sent: {}, serverConversations: {}, writableOn: {} });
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
    if (action === 'operations.list') return { ok: true, value: [] };
    const answer = answers[action];
    if (!answer) throw new Error(`unexpected host action ${action}`);
    return { ok: true, value: answer(request) };
  });
  vi.stubGlobal('__ABU_SHELL__', { cloud: host });
  return host;
}

const NOTES_FOLDER = '/Users/demo/notes';
const REPORT = { path: 'report.md', kind: 'created' as const, newSha256: 'a'.repeat(64), size: 5, executable: false };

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

it('keeps a new cloud task as a conversation in the cloud', async () => {
  const cloudId = 'cloud-9';
  const cloudFiles = () => ({ ...packetFiles(), 'index.json': { version: 1, entries: { [cloudId]: { ...env.meta, id: cloudId, title: 'Weekly report' } } } });
  useChatStore.setState({ conversationIndex: { notes: { ...env.meta, workspacePath: NOTES_FOLDER } } });
  installWriteBackHost(new Set([NOTES_FOLDER]), { root: NOTES_FOLDER }, [], uploadRecordAnswers());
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
    expect(isConnectionLoss(await failure())).toBe(true);
    expect(index().report).toBeUndefined();
    // The connection ends while a copy is read.
    env.serverId = 'server';
    env.call.mockImplementation(answer);
    refusals.set('report', new CloudDisconnectedError());
    expect(isConnectionLoss(await failure())).toBe(true);
    expect(isConnectionLoss(new CloudRpcError(-32603, 'Internal error'))).toBe(false);
    expect(isConnectionLoss(new Error('Cloud copy snapshot changed'))).toBe(false);
  });

  it('leaves the conversations it holds to the next connection when this one ends meanwhile', async () => {
    env.call.mockImplementation(async method => {
      if (method === 'handoff.pending') env.serverId = 'other';
      return { items: [], nextAfter: null, deletedIds: [], deletedCursor: 0 };
    });
    expect(isConnectionLoss(await resumePendingHandoffs().then(() => undefined, (error: unknown) => error))).toBe(true);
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

it('lists device-only connectors used by the conversation before handoff', async () => {
  useChatStore.setState({ conversations: { notes: { ...env.meta, status: 'idle', messages: [
    { id: 'first', role: 'assistant', content: '', timestamp: 1, toolCalls: [
      { id: 'one', name: 'office__read', input: {} }, { id: 'two', name: 'office__list', input: {} },
    ] },
  ] } } });
  expect(await getHandoffDeviceConnectors('notes')).toEqual([{ id: 'local', name: 'office' }]);
});
