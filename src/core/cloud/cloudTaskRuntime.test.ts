// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getI18n } from '@/i18n';
import { events, methods, RpcErrorCode } from '@abu/protocol';
import { createUploadRecords } from '../../../electron/cloud/uploadRecords.cjs';
import { testDir } from '../../../server/src/testing/fixtures';
import type { CloudConnection, CloudSnapshot } from './connection';
import { CloudDataChangedError, CloudDisconnectedError, CloudRpcError, type CloudEvent } from './client';
import { lineOf, sameLine, type DataLine } from './dataLine';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { pendingDatabase } from '@/test/pendingDatabase';
import { restorePendingInputs, saveFollowUp } from './opRunner';
import { useToastStore } from '@/stores/toastStore';
import type { UploadPatch, UploadRecord } from './uploadRecords';
import type { WriteBackRecorder } from './writeBack';
import { useMCPStore, type MCPServerEntry } from '@/stores/mcpStore';
import { localOnlyConnectorIds } from './migrationManifest';
import { useHandoffStore } from './handoffStore';
import { deleteConversationFiles, loadIndex } from '@/core/session/conversationStorage';

// The disk is the boundary: a test lists a copy in the index on disk only, and the files of a deleted copy go.
vi.mock('@/core/session/conversationStorage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/session/conversationStorage')>();
  return { ...actual, loadIndex: vi.fn(actual.loadIndex), deleteConversationFiles: vi.fn(async () => {}) };
});
import { abortUpload } from './uploadPlan';
import { ABANDON_REQUEST_ID, updatedUploadRecord, uploadRecordAnswers } from '@/test/uploadRecordAnswers';
import {
  abandonCloudSend,
  cloudSendFailureReason,
  createCloudTaskDeps,
  pickAndWriteBackMissingFolder,
  readLocalOnlyConnectors,
  sendCloudFollowUpFromConversation,
  sendCloudTaskFromConversation,
  startCloudTaskWatch,
  writeBackToConversation,
} from './cloudTaskRuntime';

const SERVER = { deviceId: 'd1', serverId: 's1', serverName: 'srv', serverEndpointId: 'e1' };
const SHA = (letter: string) => letter.repeat(64);
const TASK = { message: '整理周报', permissionMode: 'smart' as const, model: { providerId: 'p', modelId: 'm' } };

function emptyStore() {
  useCloudTaskStore.setState({
    links: {}, writeBackTurns: {}, uploadRequests: {}, conversations: {}, goals: {}, sends: {}, needsFolder: {}, resultFiles: {}, cloudFolders: [],
    listedUnder: undefined, followUps: {},
  });
}

const SCAN = {
  root: '/Users/demo/reports',
  totalBytes: 3,
  files: [{ path: 'a.txt', localPath: 'a.txt', kind: 'file' as const, size: 3, sha256: SHA('a'), mtime: 1, executable: false, chunks: [SHA('a')] }],
  excluded: [],
};

function uploadRecord(overrides: Partial<UploadRecord> = {}): UploadRecord {
  return {
    kind: 'upload',
    clientRequestId: '00000000-0000-4000-8000-000000000011',
    serverId: 's1',
    scan: SCAN,
    task: TASK,
    commitRequestId: '00000000-0000-4000-8000-000000000012',
    createRequestId: '00000000-0000-4000-8000-000000000013',
    putRequestIds: {},
    uploadId: null,
    confirmed: [],
    state: 'uploading',
    ...overrides,
  } as UploadRecord;
}

/** The main process's side of `abu:cloud`, answering each action from `answers`. */
function installHost(answers: Record<string, (request: Record<string, unknown>) => unknown>) {
  const host = vi.fn(async (action: string, request: Record<string, unknown> = {}) => {
    const answer = answers[action];
    if (!answer) throw new Error(`unexpected host action ${action}`);
    return { ok: true, value: await answer(request) };
  });
  (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: host };
  return host;
}

/** The main process's upload records, as `transfer.cjs` keeps them: one being given up takes no change. */
function uploadRecordHost(records: UploadRecord[], answers: Record<string, (request: Record<string, unknown>) => unknown> = {}) {
  const find = (request: Record<string, unknown>) => {
    const index = records.findIndex((entry) => entry.clientRequestId === request.clientRequestId);
    if (index < 0) throw new Error('Unknown cloud upload');
    return index;
  };
  return installHost({
    'upload.list': () => records.map((entry) => ({ ...entry })),
    'upload.update': (request) => {
      const index = find(request);
      records[index] = updatedUploadRecord(records[index]!, request.patch as object);
      return records[index];
    },
    'upload.forget': (request) => { records.splice(find(request), 1); return null; },
    ...answers,
  });
}

/** `uploadRecordHost` that also keeps the record of a task that sends nothing (`uploadRecordAnswers`). */
function preparingRecordHost(records: UploadRecord[] = [], answers: Record<string, (request: Record<string, unknown>) => unknown> = {}) {
  return uploadRecordHost(records, { ...uploadRecordAnswers(records), ...answers });
}

/** A connection whose requests `call` answers; one bound to other server data than its snapshot's never reaches it. */
function fakeConnection(answer: (method: string, params: Record<string, unknown>) => Promise<unknown>) {
  const snapshot: CloudSnapshot = { status: 'connected', revision: 1, server: SERVER, dataEpoch: 'epoch-1' };
  const call = vi.fn(answer);
  const eventListeners = new Set<(event: CloudEvent) => void>();
  const connection = {
    subscribe: () => () => {},
    onEvent: (listener: (event: CloudEvent) => void) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    connectionClock: () => ({ hello: { dataEpoch: 'epoch-1' }, correction: 0 }),
    start: vi.fn(async () => {}),
    connect: vi.fn(async () => {}),
    call,
    on: (line: DataLine) => ({ call: (method: string, params: Record<string, unknown>) =>
      sameLine(line, lineOf(connection.getSnapshot())!) ? connection.call(method, params) : Promise.reject(new CloudDataChangedError()) }),
  } as unknown as CloudConnection & { call: typeof call };
  const emit = (event: CloudEvent) => { for (const listener of eventListeners) listener(event); };
  return { connection, emit };
}

function recordingRecorder() {
  const begun: Array<{ conversationId: string; loopId: string; root: string }> = [];
  const recorder: WriteBackRecorder = {
    conversationOf: (conversationId) => conversationId,
    begin: async (conversationId, loopId, root) => { begun.push({ conversationId, loopId, root }); },
    capture: async () => {},
    end: async () => {},
  };
  return { recorder, begun };
}

describe('cloud task runtime', () => {
  beforeEach(() => {
    emptyStore();
    vi.mocked(listen).mockImplementation(async () => () => {});
  });

  it('tells a server whose data was replaced nothing about results written before, and keeps their record', async () => {
    const { connection } = fakeConnection(async (method) => {
      if (method === 'results.changes') return { revision: 3, changes: [], excluded: [] };
      throw new Error(method);
    });
    const saved: unknown[] = [];
    installHost({
      'writeBack.list': () => [],
      'writeBack.inspect': () => ({ rootExists: true, rootIdentity: { device: '1', inode: '2' }, files: {} }),
      'writeBack.save': ({ record }) => {
        saved.push(record);
        // The backup is restored while the files are being written.
        connection.getSnapshot = () => ({ status: 'connected', revision: 2, server: SERVER, dataEpoch: 'epoch-2' });
        return null;
      },
    });

    await expect(writeBackToConversation(connection, 'cloud', '/work/report', recordingRecorder().recorder)).rejects.toThrow(CloudDataChangedError);
    expect(connection.call.mock.calls.map(([method]) => method)).toEqual(['results.changes']);
    expect(saved).toEqual([expect.objectContaining({ conversationId: 'cloud', revision: 3 })]);
  });

  afterEach(() => {
    emptyStore();
    delete (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__;
  });

  describe('sendCloudTaskFromConversation', () => {
    it('keeps a failed create on its original server when retrying after another pairing', async () => {
      const records: UploadRecord[] = [];
      preparingRecordHost(records);
      const { connection } = fakeConnection(async () => { throw new CloudDisconnectedError(); });
      const request = { task: TASK, localFolderPath: null, attachments: [], messageId: 'm1' };
      await sendCloudTaskFromConversation(connection, 'local', request);
      const original = useCloudTaskStore.getState().sends.local;
      expect(original.phase).toBe('failed');
      const other = fakeConnection(async () => ({ conversationId: 'other' })).connection;
      vi.spyOn(other, 'getSnapshot').mockReturnValue({ status: 'connected', revision: 2, server: { ...SERVER, serverId: 'different' }, dataEpoch: 'epoch-1' });
      await sendCloudTaskFromConversation(other, 'local', request);
      expect(other.call).not.toHaveBeenCalled();
      expect(useCloudTaskStore.getState().sends.local).toBe(original);
    });

    it.each([undefined, 0])('uses the presence of queuePosition to set the initial status (%s)', async queuePosition => {
      preparingRecordHost();
      const { connection } = fakeConnection(async () => ({ conversationId: 'cloud', ...(queuePosition === undefined ? {} : { queuePosition }) }));
      await sendCloudTaskFromConversation(connection, 'local', { task: TASK, localFolderPath: null, attachments: [], messageId: 'm' });
      expect(useCloudTaskStore.getState().conversations.cloud).toMatchObject(queuePosition === undefined
        ? { status: 'running' } : { status: 'queued', queuePosition: 0 });
    });

    it.each([undefined, 'folder-1'])('creates one task for overlapping sends without an upload (folder %s)', async (cloudFolderId) => {
      const records: UploadRecord[] = [];
      preparingRecordHost(records);
      const gate = Promise.withResolvers<void>();
      const { connection } = fakeConnection(async (method) => {
        if (method !== 'tasks.create') throw new Error(method);
        await gate.promise;
        return { conversationId: 'cloud-1', queuePosition: 0 };
      });
      const request = { task: { ...TASK, goal: { objective: TASK.message } }, localFolderPath: null, cloudFolderId, attachments: [], messageId: 'm' };
      const first = sendCloudTaskFromConversation(connection, 'local', request);
      const second = sendCloudTaskFromConversation(connection, 'local', request);
      gate.resolve();
      await Promise.all([first, second]);
      expect(connection.call).toHaveBeenCalledTimes(1);
      expect(useCloudTaskStore.getState().links.local).toEqual({ cloudId: 'cloud-1', serverId: 's1' });
      expect(records).toEqual([]);
    });

    it.each([undefined, 'cf-1'])('asks again for the same task, after an answer lost to a dropped connection, when sent again (folder %s)', async (cloudFolderId) => {
      const records: UploadRecord[] = [];
      preparingRecordHost(records);
      let answered = false;
      const { connection } = fakeConnection(async (method) => {
        if (method !== 'tasks.create') throw new Error(method);
        // The server created the task and the connection dropped before its answer came.
        if (!answered) {
          answered = true;
          throw new CloudDisconnectedError();
        }
        return { conversationId: 'cloud-1' };
      });
      const request = { task: TASK, localFolderPath: null, cloudFolderId, attachments: [], messageId: 'm1' };

      await sendCloudTaskFromConversation(connection, 'local-1', request);
      expect(useCloudTaskStore.getState().sends['local-1']).toMatchObject({ phase: 'failed', failure: { kind: 'offline' } });
      // The send stays this conversation's after a restart: the main process keeps its request.
      expect(useCloudTaskStore.getState().uploadRequests['local-1']).toEqual({ clientRequestId: records[0]!.clientRequestId, messageId: 'm1' });
      expect(records).toEqual([expect.objectContaining({
        workspace: cloudFolderId ? { kind: 'cloudFolder', cloudFolderId } : { kind: 'empty' }, localConversationId: 'local-1', messageId: 'm1', creating: true,
      })]);
      const { createRequestId } = records[0]!;

      // Retry
      await sendCloudTaskFromConversation(connection, 'local-1', request);

      const creates = vi.mocked(connection.call).mock.calls.filter(([method]) => method === 'tasks.create');
      expect(creates.map(([, params]) => (params as { clientRequestId: string }).clientRequestId)).toEqual([createRequestId, createRequestId]);
      expect(useCloudTaskStore.getState().links['local-1']).toEqual({ cloudId: 'cloud-1', serverId: 's1' });
      expect(records).toEqual([]);
    });

    it('uploads the folder, then joins the local conversation to the task the server created', async () => {
      const record = uploadRecord();
      installHost({
        'upload.prepare': () => record,
        'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
        'upload.chunk': () => ({ ok: true }),
        'upload.created': () => null,
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [SHA('a')], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.put') return { offerId: 'o1' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') return { conversationId: 'cloud-1', queuePosition: 2 };
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-1', { task: TASK, localFolderPath: '/Users/demo/reports', attachments: [], messageId: 'm1' });

      const state = useCloudTaskStore.getState();
      expect(state.links).toEqual({ 'local-1': { cloudId: 'cloud-1', serverId: 's1' } });
      expect(state.conversations['cloud-1']).toMatchObject({ status: 'queued', queuePosition: 2 });
      expect(state.sends['local-1']).toBeUndefined();
      expect(state.uploadRequests['local-1']).toBeUndefined();
    });

    it('joins the conversation to its task before the main process forgets the upload', async () => {
      const record = uploadRecord();
      const linkedWhenForgotten: unknown[] = [];
      installHost({
        'upload.prepare': () => record,
        'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
        'upload.created': () => {
          linkedWhenForgotten.push(useCloudTaskStore.getState().links['local-1']);
          return null;
        },
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') return { conversationId: 'cloud-1' };
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-1', { task: TASK, localFolderPath: SCAN.root, attachments: [], messageId: 'm1' });

      expect(linkedWhenForgotten).toEqual([{ cloudId: 'cloud-1', serverId: 's1' }]);
      expect(useHandoffStore.getState().serverConversations['local-1']).toEqual({ serverId: 's1', conversationId: 'cloud-1' });
    });

    it('sends an upload the server began again under another id as new chunk and commit requests, and keeps the request that creates the task', async () => {
      const oldPut = '00000000-0000-4000-8000-0000000000a1';
      const record = uploadRecord({ uploadId: 'u-old', putRequestIds: { [SHA('a')]: oldPut } });
      const records: UploadRecord[] = [{ ...record }];
      const host = uploadRecordHost(records, {
        'upload.chunk': () => ({ ok: true }),
        'upload.created': () => { records.splice(0, 1); return null; },
      });
      // The server restored a backup taken before the upload began: the upload it had is gone.
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { uploadId: 'u-new', missing: [SHA('a')], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.put') return { offerId: 'o1' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') return { conversationId: 'cloud-1' };
        throw new Error(`unexpected ${method}`);
      });
      const request = { task: TASK, localFolderPath: SCAN.root, attachments: [], messageId: 'm1' };
      useCloudTaskStore.getState().setSend('local-1', { phase: 'failed', sentBytes: 0, totalBytes: 3, request, record, failure: { kind: 'offline' } });

      await sendCloudTaskFromConversation(connection, 'local-1', request);

      // One change of the record names the new upload and its new requests.
      const begun = host.mock.calls.find(([action, sent]) => action === 'upload.update' && (sent as { patch: UploadPatch }).patch.uploadId === 'u-new');
      const patch = (begun![1] as { patch: UploadPatch }).patch;
      expect(patch).toMatchObject({ uploadId: 'u-new', putRequestIds: {} });
      expect(patch.commitRequestId).toEqual(expect.any(String));
      expect(patch.commitRequestId).not.toBe(record.commitRequestId);
      const calls = vi.mocked(connection.call).mock.calls;
      const put = calls.find(([method]) => method === 'uploads.put')![1] as { uploadId: string; clientRequestId: string };
      expect(put.uploadId).toBe('u-new');
      expect(put.clientRequestId).not.toBe(oldPut);
      expect(connection.call).toHaveBeenCalledWith('uploads.commit', { uploadId: 'u-new', clientRequestId: patch.commitRequestId });
      expect(connection.call).toHaveBeenCalledWith('tasks.create', expect.objectContaining({
        workspace: { kind: 'upload', uploadId: 'u-new' }, clientRequestId: record.createRequestId,
      }));
      expect(useCloudTaskStore.getState().links['local-1']).toEqual({ cloudId: 'cloud-1', serverId: 's1' });
    });

    it('keeps a send the server in maintenance did not take as one the connection lost, and sends it again under the same request at the next list read', async () => {
      const record = uploadRecord();
      const records: UploadRecord[] = [];
      const host = uploadRecordHost(records, {
        'upload.prepare': () => { records.push({ ...record }); return record; },
        'upload.created': () => { records.splice(0, 1); return null; },
        'writeBack.list': () => [],
      });
      let maintenance = true;
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') {
          if (maintenance) throw new CloudRpcError(RpcErrorCode.maintenance, 'Server maintenance in progress');
          return { conversationId: 'cloud-1' };
        }
        if (method === 'conversations.list' || method === 'cloudFolders.list') return { items: [], deletedIds: [] };
        throw new Error(`unexpected ${method}`);
      });
      const request = { task: TASK, localFolderPath: SCAN.root, attachments: [], messageId: 'm1' };
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

      await sendCloudTaskFromConversation(connection, 'local-1', request);

      expect(useCloudTaskStore.getState().sends['local-1']).toMatchObject({ phase: 'failed', failure: { kind: 'offline' } });
      expect(errors).not.toHaveBeenCalled();
      expect(records).toEqual([expect.objectContaining({ clientRequestId: record.clientRequestId, uploadId: 'u1', creating: true })]);
      expect(useCloudTaskStore.getState().uploadRequests['local-1']).toMatchObject({ clientRequestId: record.clientRequestId });

      maintenance = false;
      vi.mocked(connection.call).mockClear();
      const created = Promise.withResolvers<void>();
      const answers = host.getMockImplementation()!;
      host.mockImplementation(async (action: string, sent: Record<string, unknown> = {}) => {
        const answer = await answers(action, sent);
        if (action === 'upload.created') created.resolve();
        return answer;
      });
      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      try {
        await created.promise;
        expect(connection.call).toHaveBeenCalledWith('tasks.create', expect.objectContaining({ clientRequestId: record.createRequestId }));
        expect(useCloudTaskStore.getState().links['local-1']).toEqual({ cloudId: 'cloud-1', serverId: 's1' });
        expect(records).toEqual([]);
      } finally {
        stop();
        errors.mockRestore();
      }
    });

    it('keeps the requests of an upload the server answers under the same id', async () => {
      const oldPut = '00000000-0000-4000-8000-0000000000a1';
      const record = uploadRecord({ uploadId: 'u1', putRequestIds: { [SHA('a')]: oldPut } });
      const records: UploadRecord[] = [{ ...record }];
      const host = uploadRecordHost(records, {
        'upload.chunk': () => ({ ok: true }),
        'upload.created': () => { records.splice(0, 1); return null; },
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [SHA('a')], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.put') return { offerId: 'o1' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') return { conversationId: 'cloud-1' };
        throw new Error(`unexpected ${method}`);
      });
      const request = { task: TASK, localFolderPath: SCAN.root, attachments: [], messageId: 'm1' };
      useCloudTaskStore.getState().setSend('local-1', { phase: 'failed', sentBytes: 0, totalBytes: 3, request, record, failure: { kind: 'offline' } });

      await sendCloudTaskFromConversation(connection, 'local-1', request);

      expect(host).not.toHaveBeenCalledWith('upload.update', expect.objectContaining({ patch: expect.objectContaining({ commitRequestId: expect.anything() }) }));
      expect(connection.call).toHaveBeenCalledWith('uploads.put', expect.objectContaining({ uploadId: 'u1', clientRequestId: oldPut }));
      expect(connection.call).toHaveBeenCalledWith('uploads.commit', { uploadId: 'u1', clientRequestId: record.commitRequestId });
    });

    it('gives up the upload of a conversation deleted while its folder was uploading, and asks for no task', async () => {
      const record = uploadRecord();
      const chunk = Promise.withResolvers<void>();
      const uploading = Promise.withResolvers<void>();
      let kept: UploadRecord[] = [];
      const host = installHost({
        'upload.prepare': () => { kept = [record]; return record; },
        'upload.update': (request) => {
          kept = [{ ...kept[0]!, ...(request.patch as object) }];
          return kept[0];
        },
        'upload.chunk': async () => {
          uploading.resolve();
          await chunk.promise;
          return { ok: true };
        },
        'upload.list': () => kept,
        'upload.forget': () => { kept = []; return null; },
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [SHA('a'), SHA('b')], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.put') return { offerId: 'o1' };
        if (method === 'uploads.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
      useHandoffStore.setState({ serverConversations: {} });

      const sending = sendCloudTaskFromConversation(connection, 'local-1', { task: TASK, localFolderPath: SCAN.root, attachments: [], messageId: 'm1' });
      await uploading.promise;
      useCloudTaskStore.getState().forgetLocal('local-1');
      chunk.resolve();
      await sending;

      const state = useCloudTaskStore.getState();
      expect(state.links).toEqual({});
      expect(state.sends).toEqual({});
      expect(state.uploadRequests).toEqual({});
      expect(useHandoffStore.getState().serverConversations).toEqual({});
      // The second chunk is not sent, the server gives up what it kept and the main process forgets the upload.
      expect(host.mock.calls.filter(([action]) => action === 'upload.chunk')).toHaveLength(1);
      expect(connection.call).toHaveBeenCalledWith('uploads.abort', expect.objectContaining({ uploadId: 'u1' }));
      expect(connection.call).not.toHaveBeenCalledWith('tasks.create', expect.anything());
      expect(host).toHaveBeenCalledWith('upload.forget', { serverId: 's1', clientRequestId: record.clientRequestId });
      expect(host).not.toHaveBeenCalledWith('upload.created', expect.anything());
    });

    it('gives up, once connected again, the upload of a conversation deleted after its send failed', async () => {
      const record = uploadRecord();
      let listed: UploadRecord[] = [];
      const done = Promise.withResolvers<void>();
      const host = installHost({
        'upload.prepare': () => record,
        'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
        'upload.list': () => listed,
        'upload.forget': () => { listed = []; return null; },
        'writeBack.list': () => { done.resolve(); return []; },
      });
      let online = false;
      const { connection } = fakeConnection(async (method) => {
        if (!online) throw new CloudDisconnectedError();
        if (method === 'conversations.list' || method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
      useHandoffStore.setState({ serverConversations: {} });

      await sendCloudTaskFromConversation(connection, 'local-1', { task: TASK, localFolderPath: SCAN.root, attachments: [], messageId: 'm1' });
      expect(useCloudTaskStore.getState().sends['local-1']).toMatchObject({ phase: 'failed' });
      useCloudTaskStore.getState().forgetLocal('local-1');
      expect(useCloudTaskStore.getState().uploadRequests).toEqual({});
      expect(useCloudTaskStore.getState().sends).toEqual({});

      online = true;
      listed = [record];
      vi.mocked(connection.call).mockClear();
      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      try {
        await done.promise;
        expect(connection.call).toHaveBeenCalledWith('uploads.abort', expect.objectContaining({ beginRequestId: record.clientRequestId }));
        expect(host).toHaveBeenCalledWith('upload.forget', { serverId: 's1', clientRequestId: record.clientRequestId });
        expect(connection.call).not.toHaveBeenCalledWith('uploads.begin', expect.anything());
        expect(connection.call).not.toHaveBeenCalledWith('tasks.create', expect.anything());
        expect(useCloudTaskStore.getState().links).toEqual({});
      } finally { stop(); }
    });

    it('gives up on the server the task of a conversation deleted while the task was asked for', async () => {
      const records: UploadRecord[] = [];
      const created = Promise.withResolvers<{ conversationId: string }>();
      const asked = Promise.withResolvers<void>();
      const host = uploadRecordHost(records, { 'upload.prepare': () => { records.push(uploadRecord()); return uploadRecord(); } });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') { asked.resolve(); return created.promise; }
        if (method === 'tasks.abandonCreate' || method === 'uploads.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
      useHandoffStore.setState({ serverConversations: {} });

      const sending = sendCloudTaskFromConversation(connection, 'local-1', { task: TASK, localFolderPath: SCAN.root, attachments: [], messageId: 'm1' });
      await asked.promise;
      // The record notes that the task was asked for before the request left.
      expect(host).toHaveBeenCalledWith('upload.update', { serverId: 's1', clientRequestId: uploadRecord().clientRequestId, patch: { creating: true } });
      useCloudTaskStore.getState().forgetLocal('local-1');
      created.resolve({ conversationId: 'cloud-1' });
      await sending;

      expect(connection.call).toHaveBeenCalledWith('tasks.abandonCreate', { createRequestId: uploadRecord().createRequestId, clientRequestId: ABANDON_REQUEST_ID });
      expect(connection.call).not.toHaveBeenCalledWith('conversations.delete', expect.anything(), expect.anything());
      expect(records).toEqual([]);
      expect(host).not.toHaveBeenCalledWith('upload.created', expect.anything());
      expect(useCloudTaskStore.getState().links).toEqual({});
    });

    it('gives up, once the conversation is deleted while its task is being marked, the task before asking for it', async () => {
      const records: UploadRecord[] = [];
      const marking = Promise.withResolvers<void>();
      const marked = Promise.withResolvers<void>();
      const host = uploadRecordHost(records, { 'upload.prepare': () => { records.push(uploadRecord()); return uploadRecord(); } });
      const update = host.getMockImplementation()!;
      host.mockImplementation(async (action: string, request: Record<string, unknown> = {}) => {
        if (action === 'upload.update' && (request.patch as { creating?: true }).creating) {
          const answer = await update(action, request);
          marking.resolve();
          await marked.promise;
          return answer;
        }
        return update(action, request);
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.abandonCreate' || method === 'uploads.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
      useHandoffStore.setState({ serverConversations: {} });

      const sending = sendCloudTaskFromConversation(connection, 'local-1', { task: TASK, localFolderPath: SCAN.root, attachments: [], messageId: 'm1' });
      await marking.promise;
      useCloudTaskStore.getState().forgetLocal('local-1');
      marked.resolve();
      await sending;

      expect(connection.call).not.toHaveBeenCalledWith('tasks.create', expect.anything());
      expect(connection.call).toHaveBeenCalledWith('tasks.abandonCreate', { createRequestId: uploadRecord().createRequestId, clientRequestId: ABANDON_REQUEST_ID });
      expect(records).toEqual([]);
    });

    it('gives up after a restart the task asked for by a conversation deleted here, under the same request, and keeps its record until the server answers', async () => {
      const records = [uploadRecord({ uploadId: 'u1', creating: true, localConversationId: 'local-1', messageId: 'm1' })];
      const done = Promise.withResolvers<void>();
      let reachable = false;
      const host = uploadRecordHost(records, { 'writeBack.list': () => { done.resolve(); return []; } });
      const locked = new CloudRpcError(RpcErrorCode.internalError, 'Database locked');
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list' || method === 'cloudFolders.list') return { items: [], deletedIds: [] };
        if (method === 'tasks.abandonCreate') {
          if (!reachable) throw locked;
          return { ok: true };
        }
        if (method === 'uploads.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
      const unhandled = Promise.withResolvers<unknown>();
      const onUnhandled = (reason: unknown) => unhandled.resolve(reason);
      process.on('unhandledRejection', onUnhandled);
      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      try {
        await done.promise;
        expect(connection.call).toHaveBeenCalledWith('tasks.abandonCreate', { createRequestId: records[0]!.createRequestId, clientRequestId: ABANDON_REQUEST_ID });
        expect(records).toEqual([expect.objectContaining({ state: 'abandoning', abandonRequestId: ABANDON_REQUEST_ID })]);
        // The failure is reported once the rest of the pass has run.
        expect(await unhandled.promise).toBe(locked);
      } finally {
        stop();
        process.off('unhandledRejection', onUnhandled);
      }

      reachable = true;
      vi.mocked(connection.call).mockClear();
      const again = Promise.withResolvers<void>();
      host.mockImplementation(async (action: string) => {
        if (action === 'writeBack.list') { again.resolve(); return { ok: true, value: [] }; }
        if (action === 'upload.list') return { ok: true, value: records.map((entry) => ({ ...entry })) };
        if (action === 'upload.forget') { records.splice(0, 1); return { ok: true, value: null }; }
        throw new Error(`unexpected host action ${action}`);
      });
      const restarted = startCloudTaskWatch(connection, recordingRecorder().recorder);
      try {
        await again.promise;
        // The request sent again is the same one, and the task is never asked for.
        expect(connection.call).toHaveBeenCalledWith('tasks.abandonCreate', { createRequestId: '00000000-0000-4000-8000-000000000013', clientRequestId: ABANDON_REQUEST_ID });
        expect(connection.call).toHaveBeenCalledWith('uploads.abort', expect.objectContaining({ uploadId: 'u1' }));
        expect(connection.call).not.toHaveBeenCalledWith('tasks.create', expect.anything());
        expect(records).toEqual([]);
        expect(host).not.toHaveBeenCalledWith('upload.created', expect.anything());
        expect(useCloudTaskStore.getState().links).toEqual({});
      } finally { restarted(); }
    });

    it('stops with its own reason when a file of the folder changed after it was read, and Retry reads the folder again', async () => {
      const record = uploadRecord();
      const renewed = uploadRecord({
        clientRequestId: '00000000-0000-4000-8000-000000000031', commitRequestId: '00000000-0000-4000-8000-000000000032',
        createRequestId: '00000000-0000-4000-8000-000000000033',
        scan: { ...SCAN, files: [{ ...SCAN.files[0]!, sha256: SHA('c'), chunks: [SHA('c')] }] },
      });
      let changed = true;
      const host = vi.fn(async (action: string, request: Record<string, unknown> = {}) => {
        if (action === 'upload.chunk' && changed) {
          return { ok: false, error: { code: 'sourceChanged', message: 'a.txt changed after it was read' } };
        }
        const answers: Record<string, () => unknown> = {
          'upload.prepare': () => record,
          'upload.renew': () => renewed,
          'upload.update': () => ({ ...(request.clientRequestId === renewed.clientRequestId ? renewed : record), ...(request.patch as object) }),
          'upload.chunk': () => ({ ok: true }),
          'upload.created': () => null,
        };
        if (!answers[action]) throw new Error(`unexpected host action ${action}`);
        return { ok: true, value: answers[action]() };
      });
      (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: host };
      const { connection } = fakeConnection(async (method, params) => {
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [(params.files as { sha256: string }[])[0]!.sha256], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.put') return { offerId: 'o1' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') return { conversationId: 'cloud-1' };
        throw new Error(`unexpected ${method}`);
      });
      const request = { task: TASK, localFolderPath: SCAN.root, attachments: [], messageId: 'm1' };

      await sendCloudTaskFromConversation(connection, 'local-1', request);
      const failed = useCloudTaskStore.getState().sends['local-1'];
      expect(failed).toMatchObject({ phase: 'failed', failure: { kind: 'sourceChanged' }, record });
      expect(cloudSendFailureReason(getI18n(), failed!.failure)).toBe(getI18n().cloud.uploadSourceChanged);

      changed = false;
      await sendCloudTaskFromConversation(connection, 'local-1', failed!.request);
      expect(host).toHaveBeenCalledWith('upload.renew', { serverId: 's1', clientRequestId: record.clientRequestId });
      expect(host).toHaveBeenCalledWith('upload.created', { serverId: 's1', clientRequestId: renewed.clientRequestId, conversationId: 'cloud-1' });
      expect(useCloudTaskStore.getState().links['local-1']).toEqual({ cloudId: 'cloud-1', serverId: 's1' });
    });

    it('names a failure the person cannot act on in plain words, and keeps the words the app gave a failure', async () => {
      const t = getI18n();
      preparingRecordHost();
      const { connection } = fakeConnection(async () => { throw new CloudRpcError(RpcErrorCode.internalError, 'Workspace table locked'); });
      await sendCloudTaskFromConversation(connection, 'local-1', { task: TASK, attachments: [], messageId: 'm1' });
      const failure = useCloudTaskStore.getState().sends['local-1']!.failure;
      expect(failure).toEqual({ kind: 'other' });
      expect(cloudSendFailureReason(t, failure)).toBe(t.cloud.failedUnexpected);

      const full = fakeConnection(async () => { throw new CloudRpcError(RpcErrorCode.diskFull, t.diagnostic.errMap.permDiskFull); });
      await sendCloudTaskFromConversation(full.connection, 'local-2', { task: TASK, attachments: [], messageId: 'm2' });
      expect(cloudSendFailureReason(t, useCloudTaskStore.getState().sends['local-2']!.failure)).toBe(t.diagnostic.errMap.permDiskFull);
    });

    it('shows a task at the head of the queue as queued, and one the server started at once as running', async () => {
      let created: { conversationId: string; queuePosition?: number } = { conversationId: 'cloud-1', queuePosition: 0 };
      preparingRecordHost();
      const { connection } = fakeConnection(async (method) => {
        if (method === 'tasks.create') return created;
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-1', { task: TASK, attachments: [], messageId: 'm1' });
      expect(useCloudTaskStore.getState().conversations['cloud-1']).toMatchObject({ status: 'queued', queuePosition: 0 });

      created = { conversationId: 'cloud-2' };
      await sendCloudTaskFromConversation(connection, 'local-2', { task: TASK, attachments: [], messageId: 'm2' });
      expect(useCloudTaskStore.getState().conversations['cloud-2']?.status).toBe('running');
    });

    it('keeps a send that lost the server in its conversation, and sends it again from the kept record', async () => {
      const record = uploadRecord();
      const host = installHost({
        'upload.prepare': () => record,
        'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
        'upload.created': () => null,
      });
      let online = false;
      const { connection } = fakeConnection(async (method) => {
        if (!online) throw new CloudDisconnectedError();
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') return { conversationId: 'cloud-1' };
        throw new Error(`unexpected ${method}`);
      });
      const request = { task: TASK, localFolderPath: '/Users/demo/reports', attachments: [], messageId: 'm1' };

      await sendCloudTaskFromConversation(connection, 'local-1', request);
      const failed = useCloudTaskStore.getState().sends['local-1'];
      expect(failed).toMatchObject({ phase: 'failed', failure: { kind: 'offline' }, request });
      // The upload stays known to the conversation across a restart.
      expect(useCloudTaskStore.getState().uploadRequests['local-1']).toEqual({ clientRequestId: record.clientRequestId, messageId: 'm1' });

      online = true;
      await sendCloudTaskFromConversation(connection, 'local-1', failed!.request);
      expect(host.mock.calls.filter(([action]) => action === 'upload.prepare')).toHaveLength(1);
      expect(useCloudTaskStore.getState().links['local-1']).toEqual({ cloudId: 'cloud-1', serverId: 's1' });
      expect(useCloudTaskStore.getState().conversations['cloud-1']).toMatchObject({ status: 'running' });
    });

    it('stops at no space with both sizes, and 改用这台电脑 forgets the upload', async () => {
      const record = uploadRecord();
      let kept = record;
      const host = installHost({
        'upload.prepare': () => record,
        'upload.update': (request) => { kept = { ...kept, ...(request.patch as object) }; return kept; },
        'upload.list': () => [kept],
        'upload.forget': () => null,
      });
      // A folder the server answered `noSpace` for may be one it began earlier and keeps: it is asked to give it up.
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { noSpace: true, neededBytes: 2048, freeBytes: 1000, capacityKind: 'disk' };
        if (method === 'uploads.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-1', { task: TASK, localFolderPath: '/Users/demo/reports', attachments: [], messageId: 'm1' });
      expect(kept.state).toBe('noSpace');
      expect(useCloudTaskStore.getState().sends['local-1']).toMatchObject({ phase: 'noSpace', neededBytes: 2048, freeBytes: 1000 });

      await abandonCloudSend(connection, 'local-1');
      expect(connection.call).toHaveBeenCalledWith('uploads.abort', { beginRequestId: record.clientRequestId, clientRequestId: expect.any(String) });
      expect(host).toHaveBeenCalledWith('upload.forget', { serverId: 's1', clientRequestId: record.clientRequestId });
      expect(useCloudTaskStore.getState().sends['local-1']).toBeUndefined();
      expect(useCloudTaskStore.getState().uploadRequests['local-1']).toBeUndefined();
    });

    it('gives up by its id an upload the server began and later answered `noSpace` for', async () => {
      const record = { ...uploadRecord(), uploadId: 'u-kept', state: 'noSpace' as const, space: { neededBytes: 2048, freeBytes: 1000 } };
      const records = [record];
      uploadRecordHost(records);
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
      const deps = createCloudTaskDeps(connection)!;

      await abortUpload(deps, record);

      expect(connection.call).toHaveBeenCalledWith('uploads.abort', { uploadId: 'u-kept', clientRequestId: expect.any(String) });
      expect(records).toEqual([]);
    });

    it('改用这台电脑 gives up on the server an upload it began while connected', async () => {
      const record = uploadRecord();
      const records: UploadRecord[] = [];
      uploadRecordHost(records, {
        'upload.prepare': () => { records.push(record); return record; },
        'upload.chunk': () => ({ ok: false, reason: 'digestMismatch' }),
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [SHA('a')], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.put') return { transferId: 't1', kind: 'upload', offset: 0 };
        if (method === 'uploads.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-1', { task: TASK, localFolderPath: '/Users/demo/reports', attachments: [], messageId: 'm1' });
      expect(useCloudTaskStore.getState().sends['local-1']).toMatchObject({ phase: 'failed' });
      await abandonCloudSend(connection, 'local-1');
      expect(connection.call).toHaveBeenCalledWith('uploads.abort', { uploadId: 'u1', clientRequestId: expect.any(String) });
      expect(records).toEqual([]);
      expect(useCloudTaskStore.getState().sends['local-1']).toBeUndefined();
      expect(useCloudTaskStore.getState().uploadRequests['local-1']).toBeUndefined();
    });

    it.each([
      ['offline', null],
      ['asked to try later', new CloudRpcError(RpcErrorCode.invalidParams, 'A backup is being made')],
    ] as const)('改用这台电脑 %s keeps the intent, never sends the upload again, and gives it up at the next list read', async (_case, refusal) => {
      const record = uploadRecord({ uploadId: 'u1' });
      const records: UploadRecord[] = [record];
      const done = Promise.withResolvers<void>();
      uploadRecordHost(records, {
        'upload.chunk': () => ({ ok: true }),
        'writeBack.list': () => { done.resolve(); return []; },
      });
      let refusing = refusal !== null;
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list' || method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.abort') {
          if (refusing) throw refusal;
          return { ok: true };
        }
        throw new Error(`unexpected ${method}`);
      });
      const request = { task: TASK, localFolderPath: '/Users/demo/reports', attachments: [], messageId: 'm1' };
      useCloudTaskStore.getState().setUploadRequest('local-1', { clientRequestId: record.clientRequestId, messageId: 'm1' });
      useCloudTaskStore.getState().setSend('local-1', { phase: 'failed', sentBytes: 0, totalBytes: 0, request, record, failure: { kind: 'offline' } });
      const snapshot = refusal === null
        ? vi.spyOn(connection, 'getSnapshot').mockReturnValue({ status: 'offline', revision: 2, server: SERVER, dataEpoch: 'epoch-1' })
        : undefined;

      await abandonCloudSend(connection, 'local-1');
      expect(useCloudTaskStore.getState().sends['local-1']).toBeUndefined();
      expect(useCloudTaskStore.getState().uploadRequests['local-1']).toBeUndefined();
      expect(records).toEqual([{ ...record, state: 'abandoning' }]);

      // The next list read gives the upload up and sends nothing of it.
      snapshot?.mockRestore();
      refusing = false;
      vi.mocked(connection.call).mockClear();
      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      try {
        await done.promise;
        expect(connection.call).toHaveBeenCalledWith('uploads.abort', { uploadId: 'u1', clientRequestId: expect.any(String) });
        expect(connection.call).not.toHaveBeenCalledWith('uploads.begin', expect.anything());
        expect(connection.call).not.toHaveBeenCalledWith('tasks.create', expect.anything());
        expect(records).toEqual([]);
      } finally { stop(); }
    });

    it('goes on with the other uploads and the write-backs when giving up one upload fails, and reports the failure', async () => {
      const refused = uploadRecord({ clientRequestId: '00000000-0000-4000-8000-000000000061', uploadId: 'u-refused', state: 'abandoning' });
      const other = uploadRecord({ clientRequestId: '00000000-0000-4000-8000-000000000062', uploadId: 'u-other', state: 'abandoning' });
      const records: UploadRecord[] = [refused, other];
      const done = Promise.withResolvers<void>();
      const host = uploadRecordHost(records, { 'writeBack.list': () => { done.resolve(); return []; } });
      const refusal = new CloudRpcError(RpcErrorCode.invalidParams, 'A backup is being made');
      const { connection } = fakeConnection(async (method, params) => {
        if (method === 'conversations.list' || method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.abort') {
          if (params.uploadId === 'u-refused') throw refusal;
          return { ok: true };
        }
        throw new Error(`unexpected ${method}`);
      });
      const unhandled = Promise.withResolvers<unknown>();
      const onUnhandled = (reason: unknown) => unhandled.resolve(reason);
      process.on('unhandledRejection', onUnhandled);
      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      try {
        await done.promise;
        expect(records).toEqual([refused]);
        expect(host).toHaveBeenCalledWith('upload.forget', { serverId: 's1', clientRequestId: other.clientRequestId });
        expect(await unhandled.promise).toBe(refusal);
      } finally {
        stop();
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('改用这台电脑 gives up on the server the task a send asked for without hearing back, never asks for it again, and keeps its record while offline', async () => {
      const record = uploadRecord();
      const kept: UploadRecord[] = [];
      const host = uploadRecordHost(kept, { 'upload.prepare': () => { kept.push(record); return record; } });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        // The request is lost before it reaches the server.
        if (method === 'tasks.create') throw new CloudDisconnectedError();
        if (method === 'tasks.abandonCreate' || method === 'uploads.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
      const request = { task: TASK, localFolderPath: SCAN.root, attachments: [], messageId: 'm1' };

      await sendCloudTaskFromConversation(connection, 'local-1', request);
      expect(useCloudTaskStore.getState().sends['local-1']).toMatchObject({ phase: 'failed' });
      expect(kept).toEqual([expect.objectContaining({ clientRequestId: record.clientRequestId, uploadId: 'u1', creating: true })]);

      const snapshot = vi.spyOn(connection, 'getSnapshot').mockReturnValue({ status: 'offline', revision: 2, server: SERVER, dataEpoch: 'epoch-1' });
      vi.mocked(connection.call).mockClear();
      await abandonCloudSend(connection, 'local-1');
      expect(useCloudTaskStore.getState().sends['local-1']).toBeUndefined();
      expect(host).not.toHaveBeenCalledWith('upload.forget', expect.anything());
      expect(connection.call).not.toHaveBeenCalled();
      // The intent and the request that carries it are kept before the server is asked.
      expect(kept).toEqual([expect.objectContaining({ state: 'abandoning', creating: true, abandonRequestId: ABANDON_REQUEST_ID })]);

      // The next list read gives the task up under the same request.
      snapshot.mockRestore();
      const done = Promise.withResolvers<void>();
      host.mockImplementation(async (action: string, request: Record<string, unknown> = {}) => {
        if (action === 'writeBack.list') { done.resolve(); return { ok: true, value: [] }; }
        if (action === 'upload.list') return { ok: true, value: kept.map((entry) => ({ ...entry })) };
        if (action === 'upload.forget') { kept.splice(0, 1); return { ok: true, value: null }; }
        throw new Error(`unexpected host action ${action} ${JSON.stringify(request)}`);
      });
      vi.mocked(connection.call).mockImplementation(async (method: string) => {
        if (method === 'conversations.list' || method === 'cloudFolders.list') return { items: [], deletedIds: [] };
        if (method === 'tasks.abandonCreate' || method === 'uploads.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      try {
        await done.promise;
        expect(connection.call).toHaveBeenCalledWith('tasks.abandonCreate', { createRequestId: record.createRequestId, clientRequestId: ABANDON_REQUEST_ID });
        expect(connection.call).toHaveBeenCalledWith('uploads.abort', expect.objectContaining({ uploadId: 'u1' }));
        expect(connection.call).not.toHaveBeenCalledWith('tasks.create', expect.anything());
        expect(kept).toEqual([]);
      } finally { stop(); }
    });

    it('改用这台电脑 while connected gives up the task a send asked for, and the upload, without asking for the task again', async () => {
      const record = uploadRecord({ uploadId: 'u1', creating: true });
      const kept: UploadRecord[] = [{ ...record }];
      const host = uploadRecordHost(kept);
      const { connection } = fakeConnection(async (method) => {
        if (method === 'tasks.abandonCreate' || method === 'uploads.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
      const request = { task: TASK, localFolderPath: SCAN.root, attachments: [], messageId: 'm1' };
      useCloudTaskStore.getState().setSend('local-1', { phase: 'failed', sentBytes: 0, totalBytes: 0, request, record, failure: { kind: 'offline' } });

      await abandonCloudSend(connection, 'local-1');

      expect(vi.mocked(connection.call).mock.calls.map(([method]) => method)).toEqual(['tasks.abandonCreate', 'uploads.abort']);
      expect(connection.call).toHaveBeenCalledWith('tasks.abandonCreate', { createRequestId: record.createRequestId, clientRequestId: ABANDON_REQUEST_ID });
      expect(host).toHaveBeenCalledWith('upload.forget', { serverId: 's1', clientRequestId: record.clientRequestId });
      expect(kept).toEqual([]);
      expect(useCloudTaskStore.getState().sends['local-1']).toBeUndefined();
    });

    it('creates a task without a folder of this computer in the chosen cloud folder', async () => {
      preparingRecordHost();
      const { connection } = fakeConnection(async (method, params) => {
        if (method === 'tasks.create') {
          expect(params.workspace).toEqual({ kind: 'cloudFolder', cloudFolderId: 'cf-1' });
          return { conversationId: 'cloud-2' };
        }
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-2', { task: TASK, localFolderPath: null, cloudFolderId: 'cf-1', attachments: [], messageId: 'm2' });
      expect(useCloudTaskStore.getState().links['local-2']).toEqual({ cloudId: 'cloud-2', serverId: 's1' });
    });

    it('sends the attached images and files with the folder and names each one in the message where the task sees it', async () => {
      const record = uploadRecord();
      const host = installHost({
        'upload.prepare': () => record,
        'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
        'upload.created': () => null,
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') return { conversationId: 'cloud-1' };
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-1', {
        task: TASK, localFolderPath: '/Users/demo/reports', messageId: 'm1',
        attachments: ['/Users/demo/reports/notes.txt', '/Users/demo/Desktop/photo.png', '/Users/demo/Downloads/photo.png'],
      });

      const prepare = host.mock.calls.find(([action]) => action === 'upload.prepare')![1] as Record<string, unknown>;
      expect(prepare).toEqual({
        serverId: 's1',
        root: '/Users/demo/reports',
        attachments: [
          { source: '/Users/demo/Desktop/photo.png', name: 'photo.png' },
          { source: '/Users/demo/Downloads/photo.png', name: 'photo (2).png' },
        ],
        task: {
          ...TASK,
          message: [
            '整理周报',
            '',
            '[Attachment: `/workspace/notes.txt`]',
            '[Attachment: `/workspace/.abu-attachments/photo.png`]',
            '[Attachment: `/workspace/.abu-attachments/photo (2).png`]',
          ].join('\n'),
        },
        localConversationId: 'local-1',
        messageId: 'm1',
      });
      expect(useCloudTaskStore.getState().links['local-1']).toEqual({ cloudId: 'cloud-1', serverId: 's1' });
    });

    it('uploads only the attachments of a task without a folder, and asks for no write-back', async () => {
      const record = uploadRecord({
        scan: null,
        attachments: { ...SCAN, root: '/app/cloud-attachments/x', files: [{ ...SCAN.files[0]!, path: '.abu-attachments/photo.png', localPath: '.abu-attachments/photo.png' }] },
      });
      const host = installHost({
        'upload.prepare': () => record,
        'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
        'upload.created': () => null,
      });
      const created: Array<Record<string, unknown>> = [];
      const { connection } = fakeConnection(async (method, params) => {
        if (method === 'uploads.begin') {
          expect(params.files).toEqual([expect.objectContaining({ path: '.abu-attachments/photo.png' })]);
          return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        }
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') {
          created.push(params);
          return { conversationId: 'cloud-1' };
        }
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-1', {
        task: { ...TASK, message: '描述这张图' }, localFolderPath: null, attachments: ['/Users/demo/Desktop/photo.png'], messageId: 'm1',
      });

      expect(host.mock.calls.find(([action]) => action === 'upload.prepare')![1]).toMatchObject({
        root: null, attachments: [{ source: '/Users/demo/Desktop/photo.png', name: 'photo.png' }],
      });
      expect(created[0]).toMatchObject({ workspace: { kind: 'upload', uploadId: 'u1' }, origin: { deviceId: 'd1' } });
      expect(created[0]!.origin).not.toHaveProperty('path');
    });

    it('puts the attachments of a task in a cloud folder into the folder before creating the task', async () => {
      const host = preparingRecordHost([], {
        'file.describe': (request) => ({ token: `t-${String(request.path)}`, name: 'photo.png', size: 3, sha256: SHA('e'), mtime: 1, executable: false }),
        'file.send': () => ({ ok: true }),
      });
      const calls: Array<[string, Record<string, unknown>]> = [];
      const { connection } = fakeConnection(async (method, params) => {
        calls.push([method, params]);
        if (method === 'cloudFolders.files.put') return { transferId: 't1', kind: 'upload', offset: 0 };
        if (method === 'tasks.create') return { conversationId: 'cloud-2' };
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-2', {
        task: TASK, localFolderPath: null, cloudFolderId: 'cf-1', attachments: ['/Users/demo/Desktop/photo.png'], messageId: 'm2',
      });

      expect(calls.map(([method]) => method)).toEqual(['cloudFolders.files.put', 'tasks.create']);
      // The folder keeps the attachments of every task in it: this send's go into a folder of their own.
      expect(calls[0]![1]).toMatchObject({ folderId: 'cf-1', path: '.abu-attachments/m2/photo.png', size: 3, sha256: SHA('e') });
      expect(calls[1]![1]).toMatchObject({
        workspace: { kind: 'cloudFolder', cloudFolderId: 'cf-1' },
        message: '整理周报\n\n[Attachment: `/workspace/.abu-attachments/m2/photo.png`]',
      });
      expect(host).toHaveBeenCalledWith('file.send', { serverId: 's1', token: 't-/Users/demo/Desktop/photo.png', header: { transferId: 't1', kind: 'upload', offset: 0 } });
      expect(useCloudTaskStore.getState().links['local-2']).toEqual({ cloudId: 'cloud-2', serverId: 's1' });
    });

    it('stops with the reason when an attachment is a password or key file', async () => {
      const host = vi.fn(async () => ({ ok: false, error: { code: 'excluded', message: 'This file is never sent to the cloud' } }));
      (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: host };
      const { connection } = fakeConnection(async (method) => { throw new Error(`unexpected ${method}`); });

      await sendCloudTaskFromConversation(connection, 'local-1', {
        task: TASK, localFolderPath: '/Users/demo/reports', attachments: ['/Users/demo/.ssh/id_rsa'], messageId: 'm1',
      });

      expect(useCloudTaskStore.getState().sends['local-1']).toMatchObject({ phase: 'failed', failure: { kind: 'excluded' } });
    });

    it('stops with the name conflict when the cloud folder refuses an attachment held there in another spelling', async () => {
      installHost({
        'file.describe': () => ({ token: 't-1', name: 'Photo.png', size: 3, sha256: SHA('e'), mtime: 1, executable: false }),
        'file.send': () => ({ ok: false, reason: 'refused', error: { code: RpcErrorCode.nameTakenBySpelling, message: '.abu-attachments/m2/Photo.png and .abu-attachments/m2/photo.png are one name on some computers' } }),
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.files.put') return { transferId: 't1', kind: 'upload', offset: 0 };
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-2', {
        task: TASK, localFolderPath: null, cloudFolderId: 'cf-1', attachments: ['/Users/demo/Desktop/Photo.png'], messageId: 'm2',
      });

      expect(useCloudTaskStore.getState().sends['local-2']).toMatchObject({ phase: 'failed', failure: { kind: 'nameConflict' } });
      expect(useCloudTaskStore.getState().links['local-2']).toBeUndefined();
    });

    it('stops with its own reason when a folder in the cloud folder holds the name of an attachment', async () => {
      installHost({
        'file.describe': () => ({ token: 't-1', name: 'photo.png', size: 3, sha256: SHA('e'), mtime: 1, executable: false }),
        'file.send': () => ({ ok: false, reason: 'refused', error: { code: RpcErrorCode.nameTakenByFolder, message: '.abu-attachments/m2/photo.png is a folder' } }),
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.files.put') return { transferId: 't1', kind: 'upload', offset: 0 };
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-2', {
        task: TASK, localFolderPath: null, cloudFolderId: 'cf-1', attachments: ['/Users/demo/Desktop/photo.png'], messageId: 'm2',
      });

      expect(useCloudTaskStore.getState().sends['local-2']).toMatchObject({ phase: 'failed', failure: { kind: 'nameTakenByFolder' } });
    });

    it('stops with its own reason when a file in the cloud folder holds the name of a folder on the way', async () => {
      installHost({
        'file.describe': () => ({ token: 't-1', name: 'photo.png', size: 3, sha256: SHA('e'), mtime: 1, executable: false }),
        'file.send': () => ({ ok: false, reason: 'refused', error: { code: RpcErrorCode.nameTakenByFile, message: '.abu-attachments/m2/photo.png is not inside a folder' } }),
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.files.put') return { transferId: 't1', kind: 'upload', offset: 0 };
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-2', {
        task: TASK, localFolderPath: null, cloudFolderId: 'cf-1', attachments: ['/Users/demo/Desktop/photo.png'], messageId: 'm2',
      });

      expect(useCloudTaskStore.getState().sends['local-2']).toMatchObject({ phase: 'failed', failure: { kind: 'nameTakenByFile' } });
    });
  });

  describe('readLocalOnlyConnectors', () => {
    afterEach(() => {
      localStorage.removeItem('abu-cloud-library:s1:d1');
      useMCPStore.setState({ servers: {} });
    });

    it('lists the connectors that run on this computer only, apart from those left out of the move', () => {
      const entry = (name: string, enabled = true) => ({ config: { name, enabled } as MCPServerEntry['config'], status: 'disconnected' as const, tools: [] });
      useMCPStore.setState({ servers: { 'on-device': entry('本地数据库'), 'left-out': entry('财务插件'), disabled: entry('旧插件', false) } });
      localStorage.setItem('abu-cloud-library:s1:d1', JSON.stringify({
        cloudExclusions: { providers: [], connectors: ['left-out'] },
        ledger: { localOnly: ['on-device', 'disabled'] },
        library: {}, epoch: 'e1',
      }));

      expect(readLocalOnlyConnectors(SERVER)).toEqual([{ id: 'on-device', name: '本地数据库' }]);
      expect(localOnlyConnectorIds(SERVER)).toEqual(['left-out']);
    });
  });

  describe('sendCloudFollowUpFromConversation', () => {
    it('uploads follow-up attachments to the conversation workspace and calls tasks.send with their relative paths', async () => {
      const msgId = '00000000-0000-4000-8000-000000000501';
      useCloudTaskStore.getState().setConversations([{
        id: 'cloud-1', title: '周报', location: 'cloud', status: 'finished', updatedAt: 1,
        workspaceKind: 'upload', origin: { deviceId: 'd1' },
      }]);
      const record = uploadRecord({
        scan: null,
        attachmentConversationId: 'cloud-1',
        attachments: {
          ...SCAN,
          root: '/app/cloud-attachments/req',
          files: [
            { ...SCAN.files[0]!, path: `.abu-attachments/${msgId}/photo.png`, localPath: `.abu-attachments/${msgId}/photo.png` },
            { ...SCAN.files[0]!, path: `.abu-attachments/${msgId}/photo (2).png`, localPath: `.abu-attachments/${msgId}/photo (2).png` },
          ],
        },
      });
      const host = installHost({
        'upload.prepare': () => record,
        'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
        'upload.forget': () => null,
      });
      const rpcCalls: Array<[string, Record<string, unknown>]> = [];
      const { connection } = fakeConnection(async (method, params) => {
        rpcCalls.push([method, params]);
        if (method === 'uploads.begin') return { uploadId: 'u-att', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'ws-1' };
        if (method === 'tasks.send') return { runId: 'run-2' };
        throw new Error(`unexpected ${method}`);
      });

      const outcome = await sendCloudFollowUpFromConversation(connection, 'local-1', 'cloud-1', {
        messageId: msgId,
        message: '继续处理这两张图',
        attachments: ['/Users/demo/Desktop/photo.png', '/Users/demo/Downloads/photo.png'],
        task: TASK,
      });

      expect(outcome).toEqual({ status: 'sent' });
      expect(host.mock.calls.find(([action]) => action === 'upload.prepare')![1]).toMatchObject({
        root: null,
        attachmentGroup: msgId,
        attachmentConversationId: 'cloud-1',
        attachments: [
          { source: '/Users/demo/Desktop/photo.png', name: 'photo.png' },
          { source: '/Users/demo/Downloads/photo.png', name: 'photo (2).png' },
        ],
      });
      expect(rpcCalls.map(([method]) => method)).toEqual(['uploads.begin', 'uploads.commit', 'tasks.send']);
      expect(rpcCalls[0]![1]).toMatchObject({ conversationId: 'cloud-1' });
      expect(rpcCalls[2]![1]).toEqual({
        conversationId: 'cloud-1',
        message: '继续处理这两张图',
        attachments: [`.abu-attachments/${msgId}/photo.png`, `.abu-attachments/${msgId}/photo (2).png`],
        clientRequestId: msgId,
      });
    });

    it('uses addAttachmentsToCloudFolder for a follow-up in a cloud folder conversation', async () => {
      const msgId = '00000000-0000-4000-8000-000000000502';
      useCloudTaskStore.getState().setConversations([{
        id: 'cloud-cf', title: '共享资料', location: 'cloud', status: 'finished', updatedAt: 1,
        workspaceKind: 'cloudFolder', cloudFolderId: 'cf-1', origin: { deviceId: 'd1' },
      }]);
      const host = installHost({
        'file.describe': () => ({ token: 'tok-1', name: 'photo.png', size: 3, sha256: SHA('e'), mtime: 1, executable: false }),
        'file.send': () => ({ ok: true }),
      });
      const rpcCalls: Array<[string, Record<string, unknown>]> = [];
      const { connection } = fakeConnection(async (method, params) => {
        rpcCalls.push([method, params]);
        if (method === 'cloudFolders.files.put') return { transferId: 't-1', kind: 'upload', offset: 0 };
        if (method === 'tasks.send') return { runId: 'run-cf' };
        throw new Error(`unexpected ${method}`);
      });

      const outcome = await sendCloudFollowUpFromConversation(connection, 'local-cf', 'cloud-cf', {
        messageId: msgId,
        message: '看看这张',
        attachments: ['/Users/demo/Desktop/photo.png'],
        task: TASK,
      });

      expect(outcome).toEqual({ status: 'sent' });
      expect(rpcCalls.map(([method]) => method)).toEqual(['cloudFolders.files.put', 'tasks.send']);
      expect(rpcCalls[0]![1]).toMatchObject({ folderId: 'cf-1', path: `.abu-attachments/${msgId}/photo.png` });
      expect(rpcCalls[1]![1]).toEqual({
        conversationId: 'cloud-cf',
        message: '看看这张',
        attachments: [`.abu-attachments/${msgId}/photo.png`],
        clientRequestId: msgId,
      });
      expect(host).toHaveBeenCalledWith('file.send', expect.objectContaining({ token: 'tok-1' }));
    });

    it('returns noSpace and does not call tasks.send when the server has no room', async () => {
      const msgId = '00000000-0000-4000-8000-000000000503';
      useCloudTaskStore.getState().setConversations([{
        id: 'cloud-1', title: '周报', location: 'cloud', status: 'finished', updatedAt: 1,
        workspaceKind: 'upload', origin: { deviceId: 'd1' },
      }]);
      const record = uploadRecord({
        scan: null,
        attachmentConversationId: 'cloud-1',
        attachments: { ...SCAN, root: '/app/cloud-attachments/req', files: [{ ...SCAN.files[0]!, path: `.abu-attachments/${msgId}/photo.png`, localPath: `.abu-attachments/${msgId}/photo.png` }] },
      });
      const host = installHost({
        'upload.prepare': () => record,
        'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
        'upload.list': () => [record],
        'upload.forget': () => null,
      });
      // The server kept nothing of an upload that does not fit: there is nothing to give up there.
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { noSpace: true, neededBytes: 4096, freeBytes: 512, capacityKind: 'disk' };
        throw new Error(`unexpected ${method}`);
      });

      const outcome = await sendCloudFollowUpFromConversation(connection, 'local-1', 'cloud-1', {
        messageId: msgId, message: '发图', attachments: ['/Users/demo/Desktop/photo.png'], task: TASK,
      });

      expect(outcome).toEqual({ status: 'noSpace', neededBytes: 4096, freeBytes: 512 });
      expect(host).toHaveBeenCalledWith('upload.forget', { serverId: 's1', clientRequestId: record.clientRequestId });
    });

    /** The host of a follow-up upload into `cloud-1` whose record follows `upload.update`, as the main process keeps it. */
    function followUpHost(msgId: string, sha256 = SHA('a')) {
      const record = uploadRecord({
        clientRequestId: `00000000-0000-4000-8000-0000000006${msgId.slice(-2)}`,
        scan: null,
        attachmentConversationId: 'cloud-1',
        attachments: { ...SCAN, root: '/app/cloud-attachments/req', files: [{ ...SCAN.files[0]!, sha256, path: `.abu-attachments/${msgId}/photo.png`, localPath: `.abu-attachments/${msgId}/photo.png` }] },
      });
      const records: UploadRecord[] = [];
      const host = installHost({
        'upload.prepare': () => { records.push(record); return record; },
        'upload.update': (request) => {
          const index = records.findIndex((entry) => entry.clientRequestId === request.clientRequestId);
          records[index] = { ...records[index]!, ...(request.patch as object) };
          return records[index];
        },
        'upload.list': () => [...records],
        'upload.chunk': () => ({ ok: false, reason: 'digestMismatch' }),
        'upload.forget': (request) => {
          records.splice(records.findIndex((entry) => entry.clientRequestId === request.clientRequestId), 1);
          return null;
        },
        'file.describe': (request) => ({ token: `t-${String(request.path)}`, name: 'photo.png', size: 3, sha256, mtime: 1, executable: false }),
      });
      return { host, records };
    }

    it('gives up on the server an upload of attachments that did not finish, then forgets it here', async () => {
      const msgId = '00000000-0000-4000-8000-000000000505';
      useCloudTaskStore.getState().setConversations([{
        id: 'cloud-1', title: '周报', location: 'cloud', status: 'finished', updatedAt: 1, workspaceKind: 'upload', origin: { deviceId: 'd1' },
      }]);
      const { records } = followUpHost(msgId);
      const rpcCalls: Array<[string, Record<string, unknown>]> = [];
      const { connection } = fakeConnection(async (method, params) => {
        rpcCalls.push([method, params]);
        if (method === 'uploads.begin') return { uploadId: 'u-att', missing: [SHA('a')], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.put') return { transferId: 't-1', kind: 'upload', offset: 0 };
        if (method === 'uploads.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });

      const outcome = await sendCloudFollowUpFromConversation(connection, 'local-1', 'cloud-1', {
        messageId: msgId, message: '发图', attachments: ['/Users/demo/Desktop/photo.png'], task: TASK,
      });

      expect(outcome).toMatchObject({ status: 'failed' });
      expect(rpcCalls.map(([method]) => method)).toEqual(['uploads.begin', 'uploads.put', 'uploads.abort']);
      expect(rpcCalls[2]![1]).toEqual({ uploadId: 'u-att', clientRequestId: expect.any(String) });
      expect(records).toEqual([]);
    });

    it('sends a message whose tasks.send got no answer again under its first id, naming the files already on the server', async () => {
      const firstId = '00000000-0000-4000-8000-000000000506';
      useCloudTaskStore.getState().setConversations([{
        id: 'cloud-1', title: '周报', location: 'cloud', status: 'finished', updatedAt: 1, workspaceKind: 'upload', origin: { deviceId: 'd1' },
      }]);
      const { host } = followUpHost(firstId);
      let online = false;
      const rpcCalls: Array<[string, Record<string, unknown>]> = [];
      const { connection } = fakeConnection(async (method, params) => {
        rpcCalls.push([method, params]);
        if (method === 'uploads.begin') return { uploadId: 'u-att', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'ws-1' };
        if (method === 'tasks.send') {
          if (!online) throw new CloudDisconnectedError();
          return { ok: true };
        }
        throw new Error(`unexpected ${method}`);
      });

      expect(await sendCloudFollowUpFromConversation(connection, 'local-1', 'cloud-1', {
        messageId: firstId, message: '发图', attachments: ['/Users/demo/Desktop/photo-1.png'], task: TASK,
      })).toEqual({ status: 'failed', failure: { kind: 'offline' } });

      // Retry identifies the same input even when the image was saved to a new file.
      online = true;
      expect(await sendCloudFollowUpFromConversation(connection, 'local-1', 'cloud-1', {
        messageId: firstId, message: '发图', attachments: ['/Users/demo/Desktop/photo-2.png'], task: TASK,
      })).toEqual({ status: 'sent' });
      expect(rpcCalls.map(([method]) => method)).toEqual(['uploads.begin', 'uploads.commit', 'tasks.send', 'tasks.send']);
      expect(rpcCalls[3]![1]).toEqual({
        conversationId: 'cloud-1', message: '发图', attachments: [`.abu-attachments/${firstId}/photo-1.png`], clientRequestId: firstId,
      });
      expect(host.mock.calls.filter(([action]) => action === 'upload.prepare')).toHaveLength(1);
    });

    it('keeps committed attachments separate for equal messages with different ids', async () => {
      const ids = ['00000000-0000-4000-8000-000000000517', '00000000-0000-4000-8000-000000000518'];
      useCloudTaskStore.getState().setConversations([{
        id: 'cloud-1', title: 'Reports', location: 'cloud', status: 'finished', updatedAt: 1, workspaceKind: 'upload', origin: { deviceId: 'd1' },
      }]);
      const { host } = followUpHost(ids[0]);
      const sent: unknown[] = [];
      const { connection } = fakeConnection(async (method, params) => {
        if (method === 'uploads.begin') return { uploadId: 'u', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w' };
        if (method !== 'tasks.send') throw new Error(method);
        sent.push(params.clientRequestId);
        if (sent.length <= 2) throw new CloudDisconnectedError();
        return { ok: true };
      });
      for (const messageId of [...ids, ...ids]) await sendCloudFollowUpFromConversation(connection, 'local-1', 'cloud-1', {
        messageId, message: 'same', attachments: ['/Users/demo/Desktop/photo.png'], task: TASK,
      });
      expect(sent).toEqual([...ids, ...ids]);
      expect(host.mock.calls.filter(([action]) => action === 'upload.prepare')).toHaveLength(2);
    });

    it('sends other words or other files with a new upload, and a message the server refused under a new id', async () => {
      const firstId = '00000000-0000-4000-8000-000000000508';
      const secondId = '00000000-0000-4000-8000-000000000509';
      const thirdId = '00000000-0000-4000-8000-000000000510';
      useCloudTaskStore.getState().setConversations([{
        id: 'cloud-1', title: '周报', location: 'cloud', status: 'finished', updatedAt: 1, workspaceKind: 'upload', origin: { deviceId: 'd1' },
      }]);
      const { host } = followUpHost(firstId);
      let answer: () => unknown = () => { throw new CloudDisconnectedError(); };
      const sends: Array<Record<string, unknown>> = [];
      const { connection } = fakeConnection(async (method, params) => {
        if (method === 'uploads.begin') return { uploadId: `u-${sends.length}`, missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'ws-1' };
        if (method === 'tasks.send') {
          sends.push(params);
          return answer();
        }
        throw new Error(`unexpected ${method}`);
      });
      const send = (messageId: string, message: string) => sendCloudFollowUpFromConversation(connection, 'local-1', 'cloud-1', {
        messageId, message, attachments: ['/Users/demo/Desktop/photo.png'], task: TASK,
      });

      expect(await send(firstId, '发图')).toMatchObject({ status: 'failed' });
      // Other words: a message of its own, with its own files.
      answer = () => { throw new CloudRpcError(RpcErrorCode.notFound, 'Conversation not found'); };
      expect(await send(secondId, '换一句话')).toMatchObject({ status: 'failed' });
      // Refused by the server: the next send goes under its own id.
      answer = () => ({ ok: true });
      expect(await send(thirdId, '换一句话')).toEqual({ status: 'sent' });
      expect(sends.map((params) => params.clientRequestId)).toEqual([firstId, secondId, thirdId]);
      expect(host.mock.calls.filter(([action]) => action === 'upload.prepare')).toHaveLength(3);
    });

    it('reports excluded, nameConflict, nameTakenByFolder, and offline failures without sending tasks.send', async () => {
      const msgId = '00000000-0000-4000-8000-000000000504';
      useCloudTaskStore.getState().setConversations([
        {
          id: 'cloud-1', title: '周报', location: 'cloud', status: 'finished', updatedAt: 1,
          workspaceKind: 'upload', origin: { deviceId: 'd1' },
        },
        {
          id: 'cloud-cf', title: '共享资料', location: 'cloud', status: 'finished', updatedAt: 1,
          workspaceKind: 'cloudFolder', cloudFolderId: 'cf-1', origin: { deviceId: 'd1' },
        },
      ]);
      const excludedHost = vi.fn(async () => ({ ok: false, error: { code: 'excluded', message: 'sensitive' } }));
      (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: excludedHost };
      const { connection: unusedConn } = fakeConnection(async (method) => { throw new Error(`unexpected ${method}`); });
      expect(await sendCloudFollowUpFromConversation(unusedConn, 'local-1', 'cloud-1', {
        messageId: msgId, message: 'key', attachments: ['/Users/demo/.ssh/id_rsa'], task: TASK,
      })).toEqual({ status: 'failed', failure: { kind: 'excluded' } });

      installHost({
        'file.describe': () => ({ token: 'tok-1', name: 'Photo.png', size: 3, sha256: SHA('e'), mtime: 1, executable: false }),
        'file.send': () => ({ ok: false, reason: 'refused', error: { code: RpcErrorCode.nameTakenBySpelling, message: 'same name' } }),
      });
      const { connection: cfConn } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.files.put') return { transferId: 't-1', kind: 'upload', offset: 0 };
        throw new Error(`unexpected ${method}`);
      });
      expect(await sendCloudFollowUpFromConversation(cfConn, 'local-cf', 'cloud-cf', {
        messageId: msgId, message: 'conflict', attachments: ['/Users/demo/Photo.png'], task: TASK,
      })).toEqual({ status: 'failed', failure: { kind: 'nameConflict' } });

      // Any other refusal, and a code this version does not know, is told in general words.
      for (const code of [RpcErrorCode.invalidParams, -32099]) {
        installHost({
          'file.describe': () => ({ token: 'tok-1', name: 'Photo.png', size: 3, sha256: SHA('e'), mtime: 1, executable: false }),
          'file.send': () => ({ ok: false, reason: 'refused', error: { code, message: 'Refused by the server' } }),
        });
        expect(await sendCloudFollowUpFromConversation(cfConn, 'local-cf', 'cloud-cf', {
          messageId: msgId, message: 'refused', attachments: ['/Users/demo/Photo.png'], task: TASK,
        })).toEqual({ status: 'failed', failure: { kind: 'other' } });
      }

      installHost({
        'file.describe': () => ({ token: 'tok-1', name: 'photo.png', size: 3, sha256: SHA('e'), mtime: 1, executable: false }),
        'file.send': () => ({ ok: false, reason: 'refused', error: { code: RpcErrorCode.nameTakenByFolder, message: 'folder exists' } }),
      });
      expect(await sendCloudFollowUpFromConversation(cfConn, 'local-cf', 'cloud-cf', {
        messageId: msgId, message: 'folder', attachments: ['/Users/demo/photo.png'], task: TASK,
      })).toEqual({ status: 'failed', failure: { kind: 'nameTakenByFolder' } });

      const { connection: offlineConn } = fakeConnection(async () => { throw new CloudDisconnectedError(); });
      expect(await sendCloudFollowUpFromConversation(offlineConn, 'local-1', 'cloud-1', {
        messageId: msgId, message: 'plain', attachments: [], task: TASK,
      })).toEqual({ status: 'failed', failure: { kind: 'offline' } });
    });
  });

  describe('startCloudTaskWatch', () => {
    it('binds an offline draft to the first verified list even while the conversation is closed', async () => {
      vi.useFakeTimers({ now: 1000 });
      const database = pendingDatabase();
      installHost({
        'upload.list': () => [], 'writeBack.list': () => [],
        'ops.list': request => database.dispatch('ops.list', request),
        'ops.advance': request => database.dispatch('ops.advance', request),
        'ops.open': request => database.dispatch('ops.open', request),
        'inputs.list': request => database.dispatch('inputs.list', request),
      });
      const { connection } = fakeConnection(async method => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method !== 'conversations.list') throw new Error(method);
        return { items: [{ id: 'task', title: 'Report', location: 'cloud', locationCurrent: true, status: 'finished', updatedAt: 1 }],
          deletedIds: [], deletedCursor: 0 };
      });
      for (const deviceId of [SERVER.deviceId, 'other']) {
        await saveFollowUp('local', {
          phase: 'failed', failure: { kind: 'offline' }, sentBytes: 0, totalBytes: 0,
          request: { task: TASK, messageId: deviceId, localFolderPath: null, attachments: [] },
          followUp: { conversationId: 'task', serverId: SERVER.serverId, deviceId, text: TASK.message,
            message: { id: deviceId, role: 'user', timestamp: 1, content: TASK.message }, mayHaveRun: false },
        });
      }
      await restorePendingInputs();
      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(useCloudTaskStore.getState().conversations.task.listRevision).toBe(1);
        database.restart();
        useCloudTaskStore.setState({ followUps: {} });
        await restorePendingInputs();
        const restored = useCloudTaskStore.getState().followUps.local;
        expect(restored[SERVER.deviceId].followUp?.dataEpoch).toBe('epoch-1');
        expect(restored.other.followUp?.dataEpoch).toBeUndefined();
        expect(connection.call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
      } finally {
        stop();
        vi.useRealTimers();
      }
    });

    it('deletes the read-only copies of this computer whose cloud task the server lists as deleted, and no conversation this computer writes', async () => {
      vi.useFakeTimers({ now: 1000 });
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const entry = (id: string, readOnly = false) => ({ id, title: id, createdAt: 1, updatedAt: 1, messageCount: 1, ...(readOnly ? { readOnly } : {}) });
      const task = (cloudId: string, serverId = 's1') => ({ cloudId, serverId });
      // `shown` is the read-only copy of the cloud task `task`, deleted on the server while this
      // computer was closed. `written` is joined to the deleted `draft` and this computer writes it.
      // `former` showed a task of another server that had the id `task`. `gone` is a conversation
      // of this computer whose id a deleted server conversation happens to have.
      useChatStore.setState({ conversations: {}, conversationIndex: {
        shown: entry('shown', true), written: entry('written'), former: entry('former', true),
        running: entry('running', true), gone: entry('gone'), local: entry('local'),
      } });
      const turn = { loopId: 'turn', asideNames: {}, keptFiles: [] };
      useCloudTaskStore.setState({
        links: { shown: task('task'), written: task('draft'), former: task('task', 'former'), running: task('kept') },
        writeBackTurns: { shown: [turn], written: [turn] },
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method !== 'conversations.list') throw new Error(method);
        return {
          items: [{ id: 'kept', title: 'Kept', location: 'cloud', locationCurrent: true, status: 'finished', updatedAt: 1 }],
          deletedIds: ['task', 'draft', 'gone', 'never-here'], deletedCursor: 4,
        };
      });
      const stop = startCloudTaskWatch(connection);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(Object.keys(useChatStore.getState().conversationIndex).sort()).toEqual(['former', 'gone', 'local', 'running', 'written']);
        // The conversation this computer writes shows no cloud task any more and keeps what it wrote back.
        expect(useCloudTaskStore.getState().links).toEqual({ former: task('task', 'former'), running: task('kept') });
        expect(useCloudTaskStore.getState().writeBackTurns).toEqual({ written: [turn] });
        expect(useToastStore.getState().toasts).toEqual([]);
      } finally {
        stop();
        useChatStore.setState({ conversations: {}, conversationIndex: {} });
        vi.useRealTimers();
      }
    });

    describe('the read-only copy of a cloud task the server lists as deleted', () => {
      const copy = { id: 'shown', title: 'shown', createdAt: 1, updatedAt: 1, messageCount: 1, readOnly: true };
      /** The watch reads a list that names `task` deleted; `stop` is the main process's answer to the stop of the background commands. */
      async function listedAsDeleted(stop: () => Promise<null>) {
        vi.useFakeTimers({ now: 1000 });
        installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
        useChatStore.setState({ conversations: {}, conversationIndex: { shown: copy } });
        useCloudTaskStore.setState({ links: { shown: { cloudId: 'task', serverId: 's1' } } });
        const stops: unknown[] = [];
        vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
          if (cmd !== 'background_command_stop_conversation') return null;
          stops.push(args);
          return stop();
        });
        const { connection } = fakeConnection(async (method) => {
          if (method === 'cloudFolders.list') return { items: [] };
          if (method !== 'conversations.list') throw new Error(method);
          return { items: [], deletedIds: ['task'], deletedCursor: 1 };
        });
        const end = startCloudTaskWatch(connection);
        await vi.advanceTimersByTimeAsync(0);
        return { stops, end };
      }
      afterEach(() => {
        vi.mocked(invoke).mockReset();
        vi.restoreAllMocks();
        useChatStore.setState({ conversations: {}, conversationIndex: {} });
        useToastStore.setState({ toasts: [] });
        vi.useRealTimers();
      });

      it('goes only once the background commands of the conversation here have been stopped', async () => {
        let stopped: (value: null) => void = () => undefined;
        const { stops, end } = await listedAsDeleted(() => new Promise((resolve) => { stopped = resolve; }));
        try {
          expect(stops).toEqual([{ conversationId: 'shown' }]);
          expect(useChatStore.getState().conversationIndex.shown).toBeDefined();
          stopped(null);
          await vi.advanceTimersByTimeAsync(0);
          expect(useChatStore.getState().conversationIndex.shown).toBeUndefined();
          expect(useCloudTaskStore.getState().links).toEqual({});
          expect(useToastStore.getState().toasts).toEqual([]);
        } finally { end(); }
      });

      it('stays, with a notice to try again, when its background commands cannot be stopped', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { stops, end } = await listedAsDeleted(async () => { throw new Error('The main process did not stop the commands'); });
        try {
          expect(stops).toEqual([{ conversationId: 'shown' }]);
          expect(useChatStore.getState().conversationIndex.shown).toBeDefined();
          expect(useCloudTaskStore.getState().links).toEqual({ shown: { cloudId: 'task', serverId: 's1' } });
          expect(useToastStore.getState().toasts.map((toast) => [toast.type, toast.title])).toEqual([['error', getI18n().sidebar.deleteConversationFailed]]);
        } finally { end(); }
      });

      /** The watch reads a list that names `deletedIds` deleted; the copies and their links are set by the caller. */
      async function watchListing(deletedIds: string[], stop: (connection: CloudConnection) => Promise<null> = async () => null) {
        vi.useFakeTimers({ now: 1000 });
        installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
        const { connection } = fakeConnection(async (method) => {
          if (method === 'cloudFolders.list') return { items: [] };
          if (method !== 'conversations.list') throw new Error(method);
          return { items: [], deletedIds, deletedCursor: deletedIds.length };
        });
        const stops: string[] = [];
        vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
          if (cmd !== 'background_command_stop_conversation') return null;
          stops.push((args as { conversationId: string }).conversationId);
          return stop(connection);
        });
        const end = startCloudTaskWatch(connection);
        await vi.advanceTimersByTimeAsync(0);
        return { stops, end };
      }

      it('goes, once its background commands have stopped, when only the index on disk lists it', async () => {
        useChatStore.setState({ conversations: {}, conversationIndex: {} });
        useCloudTaskStore.setState({ links: { shown: { cloudId: 'task', serverId: 's1' } } });
        vi.mocked(loadIndex).mockResolvedValue({ version: 1, entries: { shown: copy } });
        vi.mocked(deleteConversationFiles).mockClear();
        const { stops, end } = await watchListing(['task']);
        try {
          expect(stops).toEqual(['shown']);
          expect(deleteConversationFiles).toHaveBeenCalledWith('shown', { strict: true });
          expect(useCloudTaskStore.getState().links).toEqual({});
        } finally {
          end();
          vi.mocked(loadIndex).mockReset();
        }
      });

      describe('of a conversation the server started', () => {
        const weekly = { ...copy, id: 'weekly', title: 'weekly' };
        beforeEach(() => {
          useChatStore.setState({ conversations: {}, conversationIndex: { weekly } });
          useCloudTaskStore.setState({ links: { weekly: { cloudId: 'weekly', serverId: 's1' } } });
          useHandoffStore.setState({ conversations: { weekly: 'cloud' } });
        });
        afterEach(() => { useHandoffStore.setState({ conversations: {} }); });

        it('is taken out of the cloud once the copy is deleted', async () => {
          const { stops, end } = await watchListing(['weekly']);
          try {
            expect(stops).toEqual(['weekly']);
            expect(useChatStore.getState().conversationIndex.weekly).toBeUndefined();
            expect(useCloudTaskStore.getState().links).toEqual({});
            expect(useHandoffStore.getState().conversations.weekly).toBeUndefined();
          } finally { end(); }
        });
      });

      it('stays, a conversation of this computer, when this computer is paired with another server while the copies are deleted', async () => {
        const second = { ...copy, id: 'second', title: 'second' };
        useChatStore.setState({ conversations: {}, conversationIndex: { shown: copy, second } });
        useCloudTaskStore.setState({ links: { shown: { cloudId: 'task', serverId: 's1' }, second: { cloudId: 'task-2', serverId: 's1' } } });
        const { stops, end } = await watchListing(['task', 'task-2'], async (connection) => {
          // Paired with another server while the commands of the first copy are stopped.
          vi.spyOn(connection, 'getSnapshot').mockReturnValue({ ...connection.getSnapshot(), revision: 2, server: { ...SERVER, serverId: 's2' } });
          return null;
        });
        try {
          expect(stops).toEqual(['shown']);
          expect(Object.keys(useChatStore.getState().conversationIndex).sort()).toEqual(['second', 'shown']);
        } finally { end(); }
      });
    });

    it('updates the computer and its remote control permission when rechecking a mirror', async () => {
      vi.useFakeTimers({ now: 1000 });
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const device = { id: 'c', title: 'Report', location: 'device', locationCurrent: true, status: 'stopped', updatedAt: 1 };
      let owner = { deviceId: 'd2', deviceName: 'Office', remoteControl: 'allowed' };
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method !== 'conversations.list') throw new Error(method);
        return { items: [{ ...device, ...owner }], deletedIds: [], deletedCursor: 0 };
      });
      const stop = startCloudTaskWatch(connection);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(useCloudTaskStore.getState().conversations.c).toMatchObject(owner);
        owner = { deviceId: 'd3', deviceName: 'Home', remoteControl: 'disabled' };
        emit({ type: 'run.state', seq: 1, conversationId: 'c', payload: { conversationId: 'c', state: 'stopped' } });
        await vi.advanceTimersByTimeAsync(0);
        expect(useCloudTaskStore.getState().conversations.c).toMatchObject(owner);
      } finally {
        stop();
        vi.useRealTimers();
      }
    });

    it('reads the list once at a time for the conversations other computers sync, and follows the title, last change and place of each', async () => {
      vi.useFakeTimers({ now: 1000 });
      let listsInFlight = 0;
      let mostLists = 0;
      let writeBacksInFlight = 0;
      let mostWriteBacks = 0;
      let writeGate: Promise<void> = Promise.resolve();
      installHost({ 'upload.list': () => [], 'writeBack.list': async () => {
        writeBacksInFlight += 1;
        mostWriteBacks = Math.max(mostWriteBacks, writeBacksInFlight);
        await writeGate;
        writeBacksInFlight -= 1;
        return [];
      } });
      const report = { id: 'r', title: 'Report', location: 'cloud', locationCurrent: true, status: 'finished', updatedAt: 1 };
      const clients = { id: 'n', title: 'Clients', location: 'device', locationCurrent: true, status: 'stopped', updatedAt: 2, deviceId: 'd2', deviceName: 'Office', remoteControl: 'disabled' };
      let items: unknown[] = [report];
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method !== 'conversations.list') throw new Error(method);
        listsInFlight += 1;
        mostLists = Math.max(mostLists, listsInFlight);
        await Promise.resolve();
        listsInFlight -= 1;
        return { items, deletedIds: [], deletedCursor: 0 };
      });
      // Each read of the lists reads the cloud folders once.
      const reads = () => vi.mocked(connection.call).mock.calls.filter(([method]) => method === 'cloudFolders.list').length;
      const synced = (conversationId: string, receivedLines: number) =>
        emit({ type: 'conversation.mirrorChanged', seq: receivedLines, conversationId, payload: { conversationId, receivedLines } });
      const stop = startCloudTaskWatch(connection);
      try {
        await vi.advanceTimersByTimeAsync(0);
        const before = reads();
        const held = Promise.withResolvers<void>();
        writeGate = held.promise;
        items = [report, clients];
        synced('n', 1);
        await vi.advanceTimersByTimeAsync(0);
        expect(reads()).toBe(before + 1);
        expect(writeBacksInFlight).toBe(1);
        // A conversation the server does not list yet (its first lines are on their way).
        for (let line = 1; line <= 10; line += 1) synced('p', line);
        await vi.advanceTimersByTimeAsync(0);
        expect(reads()).toBe(before + 1);
        writeGate = Promise.resolve();
        held.resolve();
        await vi.advanceTimersByTimeAsync(0);
        // The events that came meanwhile take one more read together.
        expect(reads()).toBe(before + 2);
        expect([mostLists, mostWriteBacks]).toEqual([1, 1]);
        expect(useCloudTaskStore.getState().conversations.n).toMatchObject({ title: 'Clients', location: 'device', deviceId: 'd2', deviceName: 'Office' });
        expect(useCloudTaskStore.getState().listedUnder).toEqual({ serverId: 's1', deviceId: 'd1', dataEpoch: 'epoch-1' });
        // The cloud task moved back to the computer it came from, which syncs it under its new title.
        items = [{ ...report, title: 'Report, final', location: 'device', updatedAt: 9, deviceId: 'd2', deviceName: 'Office', remoteControl: 'disabled' }, clients];
        synced('r', 3);
        await vi.advanceTimersByTimeAsync(0);
        expect(reads()).toBe(before + 3);
        expect(useCloudTaskStore.getState().conversations.r).toMatchObject({ title: 'Report, final', location: 'device', updatedAt: 9, deviceId: 'd2' });
      } finally {
        stop();
        vi.useRealTimers();
      }
    });

    it('follows another computer starting or stopping remote control, or going offline, in each of its conversations', async () => {
      vi.useFakeTimers({ now: 1000 });
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const of = (id: string, deviceId: string, remoteControl = 'disabled') => ({ id, title: id, location: 'device', locationCurrent: true, status: 'stopped', updatedAt: 1, deviceId, deviceName: deviceId, remoteControl });
      let d3 = 'disabled';
      let gate: Promise<void> = Promise.resolve();
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method !== 'conversations.list') throw new Error(method);
        const items = [of('a', 'd2'), of('b', 'd2'), of('c', 'd3', d3)];
        await gate;
        return { items, deletedIds: [], deletedCursor: 0 };
      });
      const stop = startCloudTaskWatch(connection);
      const states = () => Object.fromEntries(Object.values(useCloudTaskStore.getState().conversations).map((item) => [item.id, item.remoteControl]));
      try {
        await vi.advanceTimersByTimeAsync(0);
        emit({ type: 'device.remoteControlChanged', seq: 1, payload: { deviceId: 'd2', remoteControl: 'allowed' } });
        expect(states()).toEqual({ a: 'allowed', b: 'allowed', c: 'disabled' });
        emit({ type: 'device.remoteControlChanged', seq: 2, payload: { deviceId: 'd2', remoteControl: 'offline' } });
        expect(states()).toEqual({ a: 'offline', b: 'offline', c: 'disabled' });
        // A list read before a change brings back the earlier state: the lists are read again after it.
        const held = Promise.withResolvers<void>();
        gate = held.promise;
        emit({ type: 'conversation.mirrorChanged', seq: 3, conversationId: 'a', payload: { conversationId: 'a', receivedLines: 1 } });
        await vi.advanceTimersByTimeAsync(0);
        d3 = 'allowed';
        emit({ type: 'device.remoteControlChanged', seq: 4, payload: { deviceId: 'd3', remoteControl: 'allowed' } });
        gate = Promise.resolve();
        held.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(states()).toEqual({ a: 'disabled', b: 'disabled', c: 'allowed' });
      } finally {
        stop();
        vi.useRealTimers();
      }
    });

    it('accepts only bounded proposal data and rejects executable fields', () => {
      const proposal = { computedAt: 1, toolCallCount: 5, hadErrors: false, usedSkill: false, triggerLevel: 'companion' };
      const parse = (fields: object) => events['run.state'].safeParse({
        conversationId: 'c', runId: 'r', state: 'finished', proposal: { ...proposal, ...fields },
      }).success;
      expect(parse({})).toBe(true);
      for (const invalid of [{ computedAt: -1 }, { toolCallCount: 4 }, { toolCallCount: 5.5 }, { hadErrors: true },
        { usedSkill: 'false' }, { triggerLevel: 'shy' }, { tool: 'write_file' }, { settings: {} }]) expect(parse(invalid)).toBe(false);
    });

    it('binds a generated title and proposal to the finished cloud conversation only', async () => {
      vi.useFakeTimers({ now: 1000 });
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const { connection, emit } = fakeConnection(async method => method === 'cloudFolders.list' ? { items: [] } : {
        items: [{ id: 'c', title: 'Report', location: 'cloud', locationCurrent: true, status: 'running', updatedAt: 1 }], deletedIds: [], deletedCursor: 0,
      });
      const stop = startCloudTaskWatch(connection);
      try {
        await vi.advanceTimersByTimeAsync(0);
        const proposal = { computedAt: 1, toolCallCount: 5, hadErrors: false, usedSkill: false, triggerLevel: 'companion' };
        const payload = { conversationId: 'c', state: 'finished', runId: 'r', generatedTitle: 'New title', proposal };
        emit({ type: 'run.state', seq: 1, conversationId: 'other', payload });
        expect(useCloudTaskStore.getState().conversations.c.title).toBe('Report');
        emit({ type: 'run.state', seq: 2, conversationId: 'c', payload });
        expect(useCloudTaskStore.getState().conversations.c).toMatchObject({ title: 'New title', proposal });
        emit({ type: 'run.state', seq: 3, conversationId: 'c', payload: { conversationId: 'c', state: 'running' } });
        expect(useCloudTaskStore.getState().conversations.c.proposal).toBeUndefined();
      } finally {
        stop();
        vi.useRealTimers();
      }
    });

    it('keeps the reason a failed run.state names until the conversation runs again', async () => {
      vi.useFakeTimers({ now: 1000 });
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method !== 'conversations.list') throw new Error(method);
        return { items: [{ id: 'c', title: 'Report', location: 'cloud', locationCurrent: true, status: 'running', updatedAt: 1 }], deletedIds: [], deletedCursor: 0 };
      });
      const stop = startCloudTaskWatch(connection);
      try {
        await vi.advanceTimersByTimeAsync(0);
        emit({ type: 'run.state', seq: 1, conversationId: 'c', payload: { conversationId: 'c', runId: 'r1', state: 'failed', reason: 'environmentLost' } });
        expect(useCloudTaskStore.getState().conversations.c).toMatchObject({ status: 'failed', reason: 'environmentLost' });
        emit({ type: 'run.state', seq: 2, conversationId: 'c', payload: { conversationId: 'c', state: 'running' } });
        expect(useCloudTaskStore.getState().conversations.c.reason).toBeUndefined();
      } finally {
        stop();
        vi.useRealTimers();
      }
    });

    it('updates a mirrored conversation after handoff without replacing the latest busy wait', async () => {
      vi.useFakeTimers();
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const moved = Promise.withResolvers<void>();
      let moving = false;
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method !== 'conversations.list') throw new Error(method);
        if (!moving) return { items: [{ id: 'c', title: 'Local notes', location: 'device', status: 'finished', updatedAt: 1 }] };
        await moved.promise;
        return { items: [{ id: 'c', title: 'Project notes', location: 'cloud', status: 'queued', queuePosition: 0, updatedAt: 2 }] };
      });
      const stop = startCloudTaskWatch(connection);
      try {
        await vi.advanceTimersByTimeAsync(0);
        const state = useCloudTaskStore.getState;
        expect(state().conversations.c.location).toBe('device');
        moving = true;
        emit({ type: 'run.state', seq: 1, conversationId: 'c', payload: { conversationId: 'c', state: 'queued', queuePosition: 0 } });
        emit({ type: 'run.state', seq: 2, conversationId: 'c', payload: {
          conversationId: 'c', state: 'waiting', waitingFor: 'question', pending: { id: 'q', revision: 2, detail: {} },
        } });
        expect(state().setPendingResponse(state().conversations.c, 'busy')).toBe(true);
        moved.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(state().conversations.c).toMatchObject({
          location: 'cloud', title: 'Project notes', status: 'waiting', waitingFor: 'question',
          pendingId: 'q', pendingRevision: 2, pendingResponse: 'busy', listRevision: 1,
        });
      } finally {
        stop();
        vi.useRealTimers();
      }
    });

    describe.each(['approval', 'question', 'outcome'] as const)('recovering a %s after a failed list', waitingFor => {
      it.each(['running', 'replacement', 'same'])('uses the current request for %s', async result => {
        vi.useFakeTimers();
        installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
        const state = useCloudTaskStore.getState;
        const list = (id: string, revision: number, running = false) => {
          const userText = 'POST https://example.org/' + id;
          const detail = {
            outcome: { toolName: 'http_fetch', userText, summary: userText },
            approval: { toolName: 'run_command', command: 'ls ' + id, summary: 'ls ' + id },
            question: { payload: { questions: [{ header: 'Format', question: id, multiSelect: false, options: [{ label: 'PDF' }] }] }, summary: id },
          }[waitingFor];
          return methods['conversations.list'].result.parse({
            items: [{ id: 'c', title: 'Report', location: 'cloud', locationCurrent: true, updatedAt: 2, contentRevision: 2,
              ...(running ? { status: 'running' } : { status: 'waiting', waitingFor, pending: { id, revision, detail } }) }],
            deletedIds: [], deletedCursor: 0,
          });
        };
        state().setConversations(list('a', 1).items, { status: 'connected', revision: 0, server: SERVER });
        const old = state().conversations.c;
        let reads = 0;
        const { connection } = fakeConnection(async method => {
          if (method === 'cloudFolders.list') return { items: [] };
          if (method !== 'conversations.list') throw new Error(method);
          if (++reads === 1) throw new Error('List unavailable');
          return result === 'same' ? list('a', 1) : list('b', 2, result === 'running');
        });
        const stop = startCloudTaskWatch(connection);
        try {
          await vi.advanceTimersByTimeAsync(0);
          const current = state().conversations.c;
          expect(reads).toBe(2);
          expect(current.listRevision).toBe(1);
          expect(state().setPendingResponse(old, 'busy')).toBe(false);
          if (result === 'running') {
            expect(current.status).toBe('running');
            expect(current.pendingId).toBeUndefined();
          } else {
            const id = result === 'same' ? 'a' : 'b';
            expect(current).toMatchObject({ status: 'waiting', waitingFor, pendingId: id, pendingRevision: id === 'a' ? 1 : 2,
              pendingDetail: list(id, 1).items[0].pending!.detail });
            expect(state().setPendingResponse(current, 'busy')).toBe(true);
          }
        } finally {
          stop();
          useToastStore.setState({ toasts: [] });
          vi.useRealTimers();
        }
      });
    });

    it('recovers wait titles after a failed list and refreshes on the next event', async () => {
      vi.useFakeTimers();
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const first = Promise.withResolvers<void>();
      let reads = 0;
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method !== 'conversations.list') throw new Error(method);
        if (++reads === 1) await first.promise;
        return { items: [{ id: 'c', title: reads === 2 ? 'Report' : 'Updated', location: 'cloud',
          status: 'waiting', waitingFor: 'approval', pending: { id: 'b', revision: 1, detail: {} }, updatedAt: 2 }] };
      });
      const stop = startCloudTaskWatch(connection);
      try {
        const state = useCloudTaskStore.getState;
        const payload = events['run.state'].parse({ conversationId: 'c', state: 'waiting', waitingFor: 'approval', pending: { id: 'b', revision: 1, detail: {} } });
        emit({ type: 'run.state', seq: 1, conversationId: 'c', payload });
        first.reject(new Error('List unavailable'));
        await vi.advanceTimersByTimeAsync(0);
        expect(state().conversations.c).toMatchObject({ pendingId: 'b', title: 'Report', listRevision: 1 });
        expect(useToastStore.getState().toasts.map((toast) => toast.title)).toEqual(["Couldn't load the cloud task list."]);
        emit({ type: 'run.state', seq: 2, conversationId: 'c', payload });
        await vi.advanceTimersByTimeAsync(0);
        expect(state().conversations.c).toMatchObject({ pendingId: 'b', title: 'Updated' });
      } finally {
        stop();
        useToastStore.setState({ toasts: [] });
        vi.useRealTimers();
      }
    });

    it('says nothing when the server in maintenance does not read the list, and reads it at the next event', async () => {
      vi.useFakeTimers();
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      let reads = 0;
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method !== 'conversations.list') throw new Error(method);
        if (++reads === 1) throw new CloudRpcError(RpcErrorCode.maintenance, 'Server maintenance in progress');
        return { items: [{ id: 'c', title: 'Report', location: 'cloud', status: 'running', updatedAt: 2 }] };
      });
      useToastStore.setState({ toasts: [] });
      const stop = startCloudTaskWatch(connection);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(useToastStore.getState().toasts).toEqual([]);
        emit({ type: 'run.state', seq: 1, conversationId: 'c', payload: { conversationId: 'c', state: 'running' } });
        await vi.advanceTimersByTimeAsync(0);
        expect(useCloudTaskStore.getState().conversations.c).toMatchObject({ title: 'Report' });
        expect(useToastStore.getState().toasts).toEqual([]);
      } finally {
        stop();
        useToastStore.setState({ toasts: [] });
        vi.useRealTimers();
      }
    });

    it('reads the server title for a wait created elsewhere after the initial list', async () => {
      vi.useFakeTimers();
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      let created = false;
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method !== 'conversations.list') throw new Error(method);
        return { items: created ? [{ id: 'remote', title: 'Report', location: 'cloud', status: 'waiting', updatedAt: 2,
          waitingFor: 'approval', pending: { id: 'a', revision: 2, detail: {} } }] : [] };
      });
      const stop = startCloudTaskWatch(connection);
      try {
        await vi.advanceTimersByTimeAsync(0);
        created = true;
        emit({ type: 'run.state', seq: 1, conversationId: 'remote', payload: {
          conversationId: 'remote', state: 'waiting', waitingFor: 'approval', pending: { id: 'a', revision: 2, detail: {} },
        } });
        await vi.advanceTimersByTimeAsync(0);
        expect(useCloudTaskStore.getState().conversations.remote).toMatchObject({ title: 'Report', pendingId: 'a' });
      } finally {
        stop();
        vi.useRealTimers();
      }
    });

    it('reads the list once for a task created after the initial list, so it can be stopped', async () => {
      vi.useFakeTimers();
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      let status = '';
      let reads = 0;
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method !== 'conversations.list') throw new Error(method);
        reads++;
        return { items: status ? [{ id: 'new', title: 'Report', location: 'cloud', status, updatedAt: 2 }] : [] };
      });
      const stop = startCloudTaskWatch(connection);
      try {
        await vi.advanceTimersByTimeAsync(0);
        const before = reads;
        status = 'queued';
        emit({ type: 'run.state', seq: 1, conversationId: 'new', payload: { conversationId: 'new', state: 'queued', queuePosition: 0 } });
        await vi.advanceTimersByTimeAsync(0);
        expect(useCloudTaskStore.getState().conversations.new).toMatchObject({ status: 'queued', listRevision: 1 });
        status = 'running';
        emit({ type: 'run.state', seq: 2, conversationId: 'new', payload: { conversationId: 'new', state: 'running' } });
        await vi.advanceTimersByTimeAsync(0);
        expect(useCloudTaskStore.getState().conversations.new).toMatchObject({ status: 'running', listRevision: 1 });
        expect(reads).toBe(before + 1);
      } finally {
        stop();
        vi.useRealTimers();
      }
    });

    it.each(['folders', 'conversations'])('restores waits independently and replays events in order while %s are pending', async (slow) => {
      vi.useFakeTimers();
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const deferred = Promise.withResolvers<void>();
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.list') {
          if (slow === 'folders') await deferred.promise;
          return { items: [{ id: 'folder', name: 'Reports', createdAt: 1 }] };
        }
        if (method !== 'conversations.list') throw new Error(method);
        if (slow === 'conversations') await deferred.promise;
        return { items: [{ id: 'c', title: 'Report', location: 'cloud', status: 'waiting', waitingFor: 'approval',
          pending: { id: 'a', revision: 1, detail: {} }, updatedAt: 2 }] };
      });
      const stop = startCloudTaskWatch(connection);
      try {
        await vi.advanceTimersByTimeAsync(0);
        const state = useCloudTaskStore.getState;
        if (slow === 'folders') expect.soft(state().conversations.c?.pendingId).toBe('a');
        else expect.soft(state().cloudFolders[0]?.id).toBe('folder');
        for (const id of ['b', 'c']) {
          emit({ type: 'run.state', seq: id === 'b' ? 1 : 2, conversationId: 'c', payload: {
            conversationId: 'c', state: 'waiting', waitingFor: 'approval', pending: { id, revision: 2, detail: {} },
          } });
        }
        expect(state().setPendingResponse(state().conversations.c, 'busy')).toBe(true);
        deferred.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(state().conversations.c).toMatchObject({ title: 'Report', pendingId: 'c', pendingResponse: 'busy' });
      } finally {
        stop();
        deferred.resolve();
        vi.useRealTimers();
      }
    });

    it('leaves a persisted handoff upload for the handoff flow on reconnect', async () => {
      const dir = testDir();
      const records = createUploadRecords(dir.path);
      const record = uploadRecord({ handoffConversationId: 'existing', scan: { ...SCAN, identity: { device: '1', inode: '2' } } });
      records.put(record);
      // The transfer that names the upload waits for the server's answer.
      useHandoffStore.setState({ outgoing: { existing: {
        serverId: 's1', deviceId: 'd1', requestId: 'transfer', queuedInputs: [], locationRevision: 0, uploadRequestId: record.clientRequestId,
      } } });
      const done = Promise.withResolvers<void>();
      installHost({
        'upload.list': () => records.list('upload', SERVER.serverId),
        'upload.update': request => records.put({ ...records.get('upload', record.clientRequestId), ...request.patch as object }),
        'upload.created': () => null,
        'writeBack.list': () => { done.resolve(); return []; },
      });
      const { connection } = fakeConnection(async method => {
        if (method === 'conversations.list' || method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') return { conversationId: 'duplicate' };
        throw new Error(method);
      });
      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      try {
        await done.promise;
        expect(vi.mocked(connection.call).mock.calls.map(([method]) => method)).not.toContain('tasks.create');
        expect(records.list('upload', SERVER.serverId)).toEqual([record]);
      } finally {
        stop();
        useHandoffStore.setState({ outgoing: {} });
        records.close();
        dir.remove();
      }
    });

    it.each([
      ['no transfer is recorded for its conversation', undefined],
      ['its transfer names the upload a new scan replaced it with', 'renewed'],
    ])('gives up on reconnect a persisted handoff upload when %s', async (_case, named) => {
      const dir = testDir();
      const records = createUploadRecords(dir.path);
      const record = uploadRecord({ handoffConversationId: 'existing', scan: { ...SCAN, identity: { device: '1', inode: '2' } } });
      records.put({ ...record, uploadId: 'u-old' });
      if (named) {
        useHandoffStore.setState({ outgoing: { existing: {
          serverId: 's1', deviceId: 'd1', requestId: 'transfer', queuedInputs: [], locationRevision: 0, uploadRequestId: named,
        } } });
      }
      const done = Promise.withResolvers<void>();
      installHost({
        'upload.list': () => records.list('upload', SERVER.serverId),
        'upload.update': request => records.put({ ...records.get('upload', record.clientRequestId), ...request.patch as object }),
        'upload.forget': () => { records.remove('upload', record.clientRequestId); return null; },
        'writeBack.list': () => { done.resolve(); return []; },
      });
      const { connection } = fakeConnection(async method => {
        if (method === 'conversations.list' || method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.abort') return { ok: true };
        throw new Error(method);
      });
      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      try {
        await done.promise;
        expect(connection.call).toHaveBeenCalledWith('uploads.abort', { uploadId: 'u-old', clientRequestId: expect.any(String) });
        expect(records.list('upload', SERVER.serverId)).toEqual([]);
      } finally {
        stop();
        useHandoffStore.setState({ outgoing: {} });
        records.close();
        dir.remove();
      }
    });

    it.each(['abandoned', 'abandoning', 'sending', 'linked'])('rechecks an upload that became %s while listing unfinished uploads', async (phase) => {
      const task = { ...TASK, goal: { objective: TASK.message } };
      const record = uploadRecord({ task });
      const request = { task, localFolderPath: SCAN.root, attachments: [], messageId: 'm' };
      const list = Promise.withResolvers<UploadRecord[]>();
      const listing = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<void>();
      const sending = Promise.withResolvers<void>();
      const begin = Promise.withResolvers<void>();
      const forget = Promise.withResolvers<null>();
      let firstList = true;
      installHost({
        'upload.list': () => {
          if (!firstList) return [record];
          firstList = false;
          listing.resolve();
          return list.promise;
        },
        'upload.prepare': () => record,
        'upload.update': (args) => ({ ...record, ...(args.patch as object) }),
        'upload.created': () => null,
        'upload.forget': () => forget.promise,
        'writeBack.list': () => { finished.resolve(); return []; },
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list' || method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.abort') return { ok: true };
        if (method === 'uploads.begin') {
          sending.resolve();
          await begin.promise;
          return { uploadId: 'u', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        }
        if (method === 'uploads.commit') return { workspaceId: 'w' };
        if (method === 'tasks.create') return { conversationId: 'cloud', queuePosition: 0 };
        throw new Error(method);
      });
      const abandon = phase === 'abandoned' || phase === 'abandoning';
      if (abandon) {
        useCloudTaskStore.getState().setUploadRequest('local', { clientRequestId: record.clientRequestId, messageId: 'm' });
        useCloudTaskStore.getState().setSend('local', { phase: 'failed', request, record, totalBytes: 3, sentBytes: 0 });
      }
      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      try {
        await listing.promise;
        const action = abandon ? abandonCloudSend(connection, 'local') : sendCloudTaskFromConversation(connection, 'local', request);
        if (!abandon) await sending.promise;
        if (phase === 'abandoned') forget.resolve(null);
        if (phase === 'linked') begin.resolve();
        if (phase === 'abandoned' || phase === 'linked') await action;
        list.resolve([record]);
        begin.resolve();
        await finished.promise;
        forget.resolve(null);
        await action;
        expect(vi.mocked(connection.call).mock.calls.filter(([name]) => name === 'uploads.abort')).toHaveLength(abandon ? 1 : 0);
        for (const method of ['uploads.begin', 'tasks.create']) {
          expect(vi.mocked(connection.call).mock.calls.filter(([name]) => name === method)).toHaveLength(abandon ? 0 : 1);
        }
        expect(useCloudTaskStore.getState().links.local).toEqual(abandon ? undefined : { cloudId: 'cloud', serverId: 's1' });
        expect(useCloudTaskStore.getState().sends.local).toBeUndefined();
      } finally { stop(); }
    });

    it('joins a conversation again to the upload a new scan made before the app quit, and lets go a send whose upload is gone', async () => {
      const old = uploadRecord({ uploadId: 'u-old', state: 'abandoning', localConversationId: 'local-1', messageId: 'm1' });
      const renewed = uploadRecord({
        clientRequestId: '00000000-0000-4000-8000-000000000031', commitRequestId: '00000000-0000-4000-8000-000000000032',
        createRequestId: '00000000-0000-4000-8000-000000000033', localConversationId: 'local-1', messageId: 'm1',
      });
      const records = [old, renewed];
      const done = Promise.withResolvers<void>();
      uploadRecordHost(records, {
        'upload.created': (request) => { records.splice(records.findIndex((entry) => entry.clientRequestId === request.clientRequestId), 1); return null; },
        'writeBack.list': () => { done.resolve(); return []; },
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list' || method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.abort') return { ok: true };
        if (method === 'uploads.begin') return { uploadId: 'u-new', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w' };
        if (method === 'tasks.create') return { conversationId: 'cloud-1' };
        throw new Error(`unexpected ${method}`);
      });
      // The window kept the id of the upload the new scan replaced: the app quit before it kept the new one.
      useCloudTaskStore.getState().setUploadRequest('local-1', { clientRequestId: old.clientRequestId, messageId: 'm1' });
      // The main process gave up this send's upload before the app quit, and the window had not let the send go.
      useCloudTaskStore.getState().setUploadRequest('local-2', { clientRequestId: '00000000-0000-4000-8000-000000000041', messageId: 'm2' });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      try {
        await done.promise;
        expect(connection.call).toHaveBeenCalledWith('uploads.abort', expect.objectContaining({ uploadId: 'u-old' }));
        expect(connection.call).toHaveBeenCalledWith('tasks.create', expect.objectContaining({ clientRequestId: renewed.createRequestId }));
        expect(useCloudTaskStore.getState().links['local-1']).toEqual({ cloudId: 'cloud-1', serverId: 's1' });
        expect(useCloudTaskStore.getState().uploadRequests).toEqual({});
        expect(records).toEqual([]);
      } finally { stop(); }
    });

    it('reads the server on connecting, asks for a folder when the original is gone, and follows run.state in the linked conversation', async () => {
      useCloudTaskStore.getState().link('local-1', 'cloud-1', 's1');
      installHost({
        'upload.list': () => [],
        'writeBack.list': () => [],
        'writeBack.folder': () => null,
        'writeBack.inspect': () => ({ rootExists: false, files: {} }),
        'writeBack.save': () => null,
      });
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return {
            items: [{
              id: 'cloud-1', title: '云端任务', location: 'cloud', status: 'finished', updatedAt: 1_796_860_800_000,
              workspaceKind: 'upload', origin: { deviceId: 'd1', path: '/Users/demo/gone' }, writeBackPending: true,
            }],
          };
        }
        if (method === 'cloudFolders.list') return { items: [{ id: 'cf-1', name: '资料', createdAt: 1_796_860_800_000 }] };
        if (method === 'results.changes') {
          return { revision: 1, changes: [{ kind: 'created', path: 'out.txt', size: 3, executable: false, newSha256: SHA('b') }], excluded: [] };
        }
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(useCloudTaskStore.getState().needsFolder['local-1']).toBe(true));
      expect(useCloudTaskStore.getState().cloudFolders).toEqual([{ id: 'cf-1', name: '资料', createdAt: 1_796_860_800_000 }]);

      emit({
        seq: 1,
        type: 'run.state',
        conversationId: 'cloud-1',
        payload: { conversationId: 'cloud-1', state: 'waiting', waitingFor: 'approval', pending: { id: 'a1', revision: 1, detail: { summary: '写入文件' } } },
      });
      expect(useCloudTaskStore.getState().conversations['cloud-1']).toMatchObject({
        status: 'waiting', waitingFor: 'approval', pendingId: 'a1', pendingRevision: 1, pendingDetail: { summary: '写入文件' },
      });
      stop();
    });

    it('takes the queue place and the waiting reason from the list, for a computer that missed run.state', async () => {
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return {
            items: [
              { id: 'cloud-1', title: '周报', location: 'cloud', status: 'queued', queuePosition: 2, updatedAt: 1, workspaceKind: 'empty', origin: { deviceId: 'd1' } },
              { id: 'cloud-2', title: '订机票', location: 'cloud', status: 'waiting', waitingFor: 'login', updatedAt: 2, workspaceKind: 'empty',
                origin: { deviceId: 'd1' }, pending: { id: 'login-1', revision: 0, detail: { site: 'example.org' } } },
              { id: 'cloud-3', title: '资料', location: 'cloud', status: 'waiting', waitingFor: 'localStep', updatedAt: 3, workspaceKind: 'empty',
                origin: { deviceId: 'd1' }, pending: { id: 'step-1', revision: 0, detail: { reason: 'Read the report' } } },
            ],
          };
        }
        if (method === 'cloudFolders.list') return { items: [] };
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(useCloudTaskStore.getState().conversations['cloud-2']).toMatchObject({ status: 'waiting', waitingFor: 'login' }));
      expect(useCloudTaskStore.getState().conversations['cloud-2']).toMatchObject({
        pendingId: 'login-1', pendingRevision: 0, pendingDetail: { site: 'example.org' },
      });
      expect(useCloudTaskStore.getState().conversations['cloud-1']).toMatchObject({ status: 'queued', queuePosition: 2 });
      const localStep = () => useCloudTaskStore.getState().conversations['cloud-3'];
      expect(localStep()).toMatchObject({ waitingFor: 'localStep', pendingDetail: { reason: 'Read the report' } });
      emit({
        seq: 1, type: 'run.state', conversationId: 'cloud-3',
        payload: { conversationId: 'cloud-3', state: 'waiting', waitingFor: 'localStep',
          pending: { id: 'step-2', revision: 0, detail: { reason: 'Open the spreadsheet' } } },
      });
      expect(localStep()).toMatchObject({ pendingId: 'step-2', pendingDetail: { reason: 'Open the spreadsheet' } });
      stop();
    });

    it('takes a cloud conversation\'s goal from the list and follows goal.changed, through the run states', async () => {
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const goal = {
        state: {
          id: 'goal-1', revision: 2, objective: '整理合同', phase: 'active' as const, maxRounds: 256, roundsStarted: 1,
          consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 2,
        },
        activation: { goalId: 'goal-1', armed: true, armedAt: 2 },
      };
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return { items: [{ id: 'cloud-1', title: '合同', location: 'cloud', status: 'running', updatedAt: 1, workspaceKind: 'empty', origin: { deviceId: 'd1' }, goal }] };
        }
        if (method === 'cloudFolders.list') return { items: [] };
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(useCloudTaskStore.getState().goals['cloud-1']).toEqual(goal));
      emit({ seq: 1, type: 'run.state', conversationId: 'cloud-1', payload: { conversationId: 'cloud-1', state: 'queued', queuePosition: 0 } });
      expect(useCloudTaskStore.getState().conversations['cloud-1']).toMatchObject({ status: 'queued' });
      expect(useCloudTaskStore.getState().goals['cloud-1']).toEqual(goal);
      const paused = { state: { ...goal.state, revision: 3, phase: 'paused' as const }, activation: { goalId: 'goal-1', armed: false, disarmReason: 'inactive' as const } };
      emit({ seq: 2, type: 'goal.changed', conversationId: 'cloud-1', payload: { conversationId: 'cloud-1', goal: paused } });
      expect(useCloudTaskStore.getState().goals['cloud-1']).toEqual(paused);
      emit({ seq: 3, type: 'goal.changed', conversationId: 'cloud-1', payload: { conversationId: 'cloud-1', goal: null } });
      expect(useCloudTaskStore.getState().goals['cloud-1']).toBeUndefined();
      stop();
    });

    it('takes the model and permission mode from the list and follows conversation.settings, also while the list is in flight', async () => {
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const listed = Promise.withResolvers<void>();
      const model = { providerId: 'p', modelId: 'm' };
      const { connection, emit } = fakeConnection(async method => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method !== 'conversations.list') throw new Error(method);
        await listed.promise;
        const item = { title: 'Reports', location: 'cloud', status: 'running', updatedAt: 1, model, permissionMode: 'standard' };
        return { items: [{ ...item, id: 'a' }, { ...item, id: 'b' }] };
      });
      const change = (seq: number, conversationId: string, permissionMode: string) => emit({
        seq, type: 'conversation.settings', conversationId, payload: { conversationId, model, permissionMode },
      });
      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      change(1, 'a', 'autonomous');
      listed.resolve();
      const settings = () => useCloudTaskStore.getState().settings;
      await vi.waitFor(() => expect(settings().b).toEqual({ model, permissionMode: 'standard' }));
      expect(settings().a).toEqual({ model, permissionMode: 'autonomous' });
      change(2, 'b', 'smart');
      expect(settings().b).toEqual({ model, permissionMode: 'smart' });
      stop();
    });

    it('takes the context use from the list and follows conversation.usage, also while the list is in flight', async () => {
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const listed = Promise.withResolvers<void>();
      const usage = (tokensUsed: number) => ({
        percent: 1, tokensUsed, tokensMax: 200_000, messageCountAtPublish: 1,
        breakdown: { version: 1 as const, systemPrompt: tokensUsed, tools: 0, mcp: 0, skills: 0, conversation: 0 },
      });
      const { connection, emit } = fakeConnection(async method => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method !== 'conversations.list') throw new Error(method);
        await listed.promise;
        const item = { title: 'Reports', location: 'cloud', status: 'running', updatedAt: 1, contextUsage: usage(100) };
        return { items: [{ ...item, id: 'a' }, { ...item, id: 'b' }] };
      });
      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      emit({ seq: 1, type: 'conversation.usage', conversationId: 'a', payload: { conversationId: 'a', usage: usage(200) } });
      listed.resolve();
      const known = () => useCloudTaskStore.getState().contextUsage;
      await vi.waitFor(() => expect(known().b).toEqual(usage(100)));
      expect(known().a).toEqual(usage(200));
      emit({ seq: 1, type: 'conversation.usage', conversationId: 'b', payload: { conversationId: 'b', usage: usage(300) } });
      expect(known().b).toEqual(usage(300));
      stop();
    });

    it('keeps both a goal change and a pending question received while the list was in flight', async () => {
      vi.useFakeTimers({ now: 1000 });
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const listed = Promise.withResolvers<void>();
      const { connection, emit } = fakeConnection(async method => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method !== 'conversations.list') throw new Error(method);
        await listed.promise;
        return { items: [{ id: 'c', title: 'Reports', location: 'cloud', locationCurrent: true, status: 'running', updatedAt: 1 }] };
      });
      const goal = {
        state: {
          id: 'g', revision: 1, objective: 'Reports', phase: 'active', maxRounds: 256, roundsStarted: 0,
          consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 1,
        },
        activation: { goalId: 'g', armed: true, armedAt: 1, armedRevision: 1 },
      };
      const stop = startCloudTaskWatch(connection);
      try {
        emit({ type: 'goal.changed', seq: 1, conversationId: 'c', payload: { conversationId: 'c', goal } });
        emit({ type: 'run.state', seq: 2, conversationId: 'c', payload: {
          conversationId: 'c', state: 'waiting', waitingFor: 'question', pending: { id: 'q', revision: 2, detail: {} },
        } });
        listed.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(useCloudTaskStore.getState().conversations.c).toMatchObject({ title: 'Reports', pendingId: 'q', pendingRevision: 2 });
        expect(useCloudTaskStore.getState().goals.c).toEqual(goal);
      } finally {
        stop();
        vi.useRealTimers();
      }
    });

    it('writes back a finished task as a turn of the local conversation', async () => {
      useCloudTaskStore.getState().link('local-1', 'cloud-1', 's1');
      const saved: unknown[] = [];
      const host = installHost({
        'upload.list': () => [],
        'writeBack.list': () => [],
        'writeBack.folder': () => null,
        'writeBack.inspect': () => ({ rootExists: true, rootIdentity: { device: '1', inode: '2' }, files: { 'out.txt': { kind: 'absent' } } }),
        'writeBack.save': (request) => { saved.push(request.record); return null; },
        'writeBack.cached': () => false,
        'writeBack.download': () => null,
        'writeBack.place': () => ({ placed: true, path: 'out.txt' }),
        'writeBack.forget': () => null,
      });
      let finished = false;
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return {
            items: [{
              id: 'cloud-1', title: '云端任务', location: 'cloud', status: finished ? 'finished' : 'running', updatedAt: 1,
              workspaceKind: 'upload', origin: { deviceId: 'd1', path: '/Users/demo/reports' }, writeBackPending: false,
            }],
          };
        }
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'results.changes') {
          return { revision: 1, runId: 'run-1', changes: [{ kind: 'created', path: 'out.txt', size: 3, executable: false, newSha256: SHA('b') }], excluded: [] };
        }
        if (method === 'results.get') return { revision: 1, sha256: SHA('b'), size: 3, transferId: 't1', kind: 'writeBack', offset: 0 };
        if (method === 'results.applied') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
      const { recorder, begun } = recordingRecorder();

      const stop = startCloudTaskWatch(connection, recorder);
      await vi.waitFor(() => expect(useCloudTaskStore.getState().conversations['cloud-1']?.status).toBe('running'));
      const lists = () => vi.mocked(connection.call).mock.calls.filter(([method]) => method === 'conversations.list').length;
      const listed = lists();
      emit({ seq: 2, type: 'run.state', conversationId: 'cloud-1', payload: { conversationId: 'cloud-1', runId: 'compact-1', state: 'finished', compaction: 'done' } });
      expect(useCloudTaskStore.getState().conversations['cloud-1']!.compaction).toEqual({ runId: 'compact-1', state: 'done' });
      expect(lists()).toBe(listed);
      finished = true;
      emit({ seq: 3, type: 'run.state', conversationId: 'cloud-1', payload: { conversationId: 'cloud-1', state: 'finished' } });

      await vi.waitFor(() => expect(useCloudTaskStore.getState().writeBackTurns['local-1']).toHaveLength(1));
      expect(begun).toHaveLength(1);
      expect(begun[0]).toMatchObject({ conversationId: 'local-1', root: '/Users/demo/reports' });
      expect(useCloudTaskStore.getState().writeBackTurns['local-1']![0]).toEqual({
        loopId: begun[0]!.loopId, runId: 'run-1', root: '/Users/demo/reports', asideNames: {}, keptFiles: [], excluded: [],
      });
      // The main process keeps the overwritten files under the local conversation, for undo.
      expect(host.mock.calls.find(([action]) => action === 'writeBack.place')![1]).toMatchObject({
        conversationId: 'cloud-1', turnConversationId: 'local-1', loopId: begun[0]!.loopId,
      });
      stop();
    });

    it('writes back a conversation this computer moved to the cloud when its run finishes, and asks for a folder there once its folder is gone', async () => {
      useHandoffStore.setState({
        conversations: {}, serverConversations: {},
        sent: { notes: { serverId: 's1', deviceId: 'd1', requestId: 'r', queuedInputs: [], messageCount: 1 } },
      });
      const folders = new Set(['/Users/demo/notes']);
      const registered: { root: string | null } = { root: null };
      const host = installHost({
        'upload.list': () => [],
        'writeBack.list': () => [],
        'writeBack.folder': () => registered.root,
        'writeBack.chooseFolder': () => {
          registered.root = '/Users/demo/picked';
          folders.add(registered.root);
          return registered.root;
        },
        'writeBack.inspect': (request) => folders.has(String(request.root))
          ? { rootExists: true, rootIdentity: { device: '1', inode: '2' }, files: { 'out.txt': { kind: 'absent' } } }
          : { rootExists: false, files: {} },
        'writeBack.save': () => null,
        'writeBack.cached': () => false,
        'writeBack.download': () => null,
        'writeBack.place': (request) => ({ placed: true, path: request.path }),
        'writeBack.forget': () => null,
      });
      let finished = false;
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return {
            items: [{
              id: 'notes', title: 'Notes', location: 'cloud', status: finished ? 'finished' : 'running', updatedAt: 1,
              workspaceKind: 'upload', origin: { deviceId: 'd1', path: '/Users/demo/notes' }, writeBackPending: false,
            }],
          };
        }
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'results.changes') {
          return { revision: 1, changes: [{ kind: 'created', path: 'out.txt', size: 3, executable: false, newSha256: SHA('b') }], excluded: [] };
        }
        if (method === 'results.get') return { revision: 1, sha256: SHA('b'), size: 3, transferId: 't1', kind: 'writeBack', offset: 0 };
        if (method === 'results.applied') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
      const { recorder, begun } = recordingRecorder();

      const stop = startCloudTaskWatch(connection, recorder);
      try {
        await vi.waitFor(() => expect(useCloudTaskStore.getState().conversations.notes?.status).toBe('running'));
        finished = true;
        emit({ seq: 2, type: 'run.state', conversationId: 'notes', payload: { conversationId: 'notes', state: 'finished' } });
        await vi.waitFor(() => expect(useCloudTaskStore.getState().writeBackTurns.notes).toHaveLength(1));
        expect(begun).toEqual([expect.objectContaining({ conversationId: 'notes', root: '/Users/demo/notes' })]);

        // The folder was moved away before the conversation finished again.
        folders.clear();
        emit({ seq: 3, type: 'run.state', conversationId: 'notes', payload: { conversationId: 'notes', state: 'finished' } });
        await vi.waitFor(() => expect(useCloudTaskStore.getState().needsFolder.notes).toBe(true));
        await pickAndWriteBackMissingFolder(connection, 'notes', '选择存放位置');
        expect(host).toHaveBeenCalledWith('writeBack.place', expect.objectContaining({ root: '/Users/demo/picked', turnConversationId: 'notes' }));
        expect(useCloudTaskStore.getState().needsFolder.notes).toBeUndefined();
        expect(useCloudTaskStore.getState().writeBackTurns.notes).toHaveLength(2);
      } finally { stop(); }
    });

    it('checks current links before requesting and applying result files during refresh', async () => {
      const store = useCloudTaskStore.getState();
      store.link('a', 'first', 's1');
      store.link('b', 'second', 's1');
      const done = Promise.withResolvers<void>();
      installHost({ 'upload.list': () => [], 'writeBack.list': () => { done.resolve(); return []; } });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return { items: ['first', 'second'].map((id) => ({
            id, title: id, location: 'cloud', status: 'finished', updatedAt: 1, workspaceKind: 'empty',
          })) };
        }
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'results.changes') {
          store.link('a', 'another', 's1');
          store.link('b', 'other', 's1');
          return { revision: 1, changes: [] };
        }
        throw new Error(method);
      });
      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      try {
        await done.promise;
        expect.soft(vi.mocked(connection.call).mock.calls.filter(([method]) => method === 'results.changes')).toHaveLength(1);
        expect(useCloudTaskStore.getState().resultFiles).toEqual({});
      } finally { stop(); }
    });

    it('lists the result files of a finished task without a folder', async () => {
      useCloudTaskStore.getState().link('local-3', 'cloud-3', 's1');
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return { items: [{ id: 'cloud-3', title: '写诗', location: 'cloud', status: 'finished', updatedAt: 1, workspaceKind: 'empty', origin: { deviceId: 'd1' } }] };
        }
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'results.changes') {
          return {
            revision: 1,
            changes: [
              { kind: 'created', path: 'poem.md', size: 12, executable: false, newSha256: SHA('c') },
              { kind: 'deleted', path: 'old.md', baseSha256: SHA('d') },
            ],
          };
        }
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(useCloudTaskStore.getState().resultFiles['local-3']).toHaveLength(1));
      expect(useCloudTaskStore.getState().resultFiles['local-3']![0]!.path).toBe('poem.md');
      stop();
    });

    it('lists the result files of the other tasks, and goes on with uploads and write-backs, when the results of one cannot be read', async () => {
      useCloudTaskStore.getState().link('local-1', 'cloud-1', 's1');
      useCloudTaskStore.getState().link('local-2', 'cloud-2', 's1');
      const writeBacksRead = Promise.withResolvers<void>();
      installHost({ 'upload.list': () => [], 'writeBack.list': () => { writeBacksRead.resolve(); return []; } });
      const timedOut = new Error('Request timed out');
      const { connection } = fakeConnection(async (method, params) => {
        if (method === 'conversations.list') {
          return { items: ['cloud-1', 'cloud-2'].map((id) => ({ id, title: id, location: 'cloud', status: 'finished', updatedAt: 1, workspaceKind: 'empty' })) };
        }
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'results.changes') {
          if (params.conversationId === 'cloud-1') throw timedOut;
          return { revision: 1, changes: [{ kind: 'created', path: 'poem.md', size: 12, executable: false, newSha256: SHA('c') }] };
        }
        throw new Error(`unexpected ${method}`);
      });
      const unhandled = Promise.withResolvers<unknown>();
      const onUnhandled = (reason: unknown) => unhandled.resolve(reason);
      process.on('unhandledRejection', onUnhandled);

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      try {
        await writeBacksRead.promise;
        expect(useCloudTaskStore.getState().resultFiles['local-2']).toHaveLength(1);
        expect(useCloudTaskStore.getState().resultFiles['local-1']).toBeUndefined();
        // The failure is reported once the rest of the pass has run.
        expect(await unhandled.promise).toBe(timedOut);
      } finally {
        stop();
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('goes on with an upload that stopped in its conversation, and shows a folder that did not fit', async () => {
      const stopped = uploadRecord();
      const tooBig = uploadRecord({ clientRequestId: '00000000-0000-4000-8000-000000000021', state: 'noSpace', space: { neededBytes: 9000, freeBytes: 10 } });
      useCloudTaskStore.getState().setUploadRequest('local-1', { clientRequestId: stopped.clientRequestId, messageId: 'm1' });
      useCloudTaskStore.getState().setUploadRequest('local-2', { clientRequestId: tooBig.clientRequestId, messageId: 'm2' });
      installHost({
        'upload.list': () => [stopped, tooBig],
        'upload.update': (request) => ({ ...stopped, ...(request.patch as object) }),
        'upload.created': () => null,
        'writeBack.list': () => [],
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list') return { items: [] };
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') return { conversationId: 'cloud-1' };
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(useCloudTaskStore.getState().links['local-1']).toEqual({ cloudId: 'cloud-1', serverId: 's1' }));
      expect(useCloudTaskStore.getState().sends['local-2']).toMatchObject({
        phase: 'noSpace', neededBytes: 9000, freeBytes: 10, request: { messageId: 'm2', localFolderPath: '/Users/demo/reports' },
      });
      stop();
    });

    it('keeps, after a restart, the conversation joined to the task whose upload the main process had not yet forgotten', async () => {
      const stopped = uploadRecord({ uploadId: 'u1', creating: true, localConversationId: 'local-1', messageId: 'm1' });
      // The app quit after the conversation was joined to its task and before the upload record went.
      useCloudTaskStore.getState().link('local-1', 'cloud-1', 's1');
      useHandoffStore.setState({ serverConversations: {} });
      const done = Promise.withResolvers<void>();
      const host = installHost({
        'upload.list': () => [stopped],
        'upload.created': () => null,
        'writeBack.list': () => { done.resolve(); return []; },
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list' || method === 'cloudFolders.list') return { items: [] };
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      try {
        await done.promise;
        expect(host).toHaveBeenCalledWith('upload.created', { serverId: 's1', clientRequestId: stopped.clientRequestId, conversationId: 'cloud-1' });
        expect(useCloudTaskStore.getState().links).toEqual({ 'local-1': { cloudId: 'cloud-1', serverId: 's1' } });
        expect(useHandoffStore.getState().serverConversations['local-1']).toEqual({ serverId: 's1', conversationId: 'cloud-1' });
      } finally { stop(); }
    });

    it('keeps the failure the list reported when a resumed upload gets the replayed reply to its creation', async () => {
      const stopped = uploadRecord();
      useCloudTaskStore.getState().setUploadRequest('local-1', { clientRequestId: stopped.clientRequestId, messageId: 'm1' });
      installHost({
        'upload.list': () => [stopped],
        'upload.update': (request) => ({ ...stopped, ...(request.patch as object) }),
        'upload.created': () => null,
        'writeBack.list': () => [],
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return { items: [{ id: 'cloud-1', title: 'Report', location: 'cloud', locationCurrent: true, status: 'failed', updatedAt: 2, reason: 'environmentLost' }],
            deletedIds: [], deletedCursor: 0 };
        }
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        // The server answers the request it already carried out with its first reply.
        if (method === 'tasks.create') return { conversationId: 'cloud-1', queuePosition: 0 };
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(useCloudTaskStore.getState().links['local-1']).toEqual({ cloudId: 'cloud-1', serverId: 's1' }));
      expect(useCloudTaskStore.getState().conversations['cloud-1']).toMatchObject({ status: 'failed', reason: 'environmentLost' });
      expect(useCloudTaskStore.getState().conversations['cloud-1'].queuePosition).toBeUndefined();
      stop();
    });

    it.each([
      ['paused on another computer', 'paused' as const],
      ['cleared on another computer', undefined],
    ])('keeps the goal the list reported (%s) when a resumed upload gets the replayed reply to its creation', async (_case, listedPhase) => {
      const goalTask = { ...TASK, message: '整理报表', goal: { objective: '整理报表' } };
      const stopped = uploadRecord({ task: goalTask });
      useCloudTaskStore.getState().setUploadRequest('local-1', { clientRequestId: stopped.clientRequestId, messageId: 'm1', goalObjective: '整理报表' });
      useToastStore.setState({ toasts: [] });
      installHost({
        'upload.list': () => [stopped],
        'upload.update': (request) => ({ ...stopped, ...(request.patch as object) }),
        'upload.created': () => null,
        'writeBack.list': () => [],
      });
      const state = {
        id: 'goal-1', revision: 1, objective: '整理报表', phase: 'active' as const, maxRounds: 256, roundsStarted: 0,
        consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 1,
      };
      const created = { state, activation: { goalId: 'goal-1', armed: true, armedAt: 1, armedRevision: 1 } };
      const listed = listedPhase
        ? { state: { ...state, revision: 2, phase: listedPhase }, activation: { goalId: 'goal-1', armed: false, disarmReason: 'inactive' as const } }
        : undefined;
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return { items: [{ id: 'cloud-1', title: '整理报表', location: 'cloud', locationCurrent: true, status: 'finished', updatedAt: 2,
            ...(listed ? { goal: listed } : {}) }], deletedIds: [], deletedCursor: 0 };
        }
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        // The server answers the request it already carried out with its first reply.
        if (method === 'tasks.create') return { conversationId: 'cloud-1', queuePosition: 0, goal: created };
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(useCloudTaskStore.getState().links['local-1']).toEqual({ cloudId: 'cloud-1', serverId: 's1' }));
      expect(useCloudTaskStore.getState().goals['cloud-1']).toEqual(listed);
      expect(useToastStore.getState().toasts).toEqual([]);
      stop();
    });

    it.each([
      ['paused', true],
      ['cleared', false],
    ] as const)('keeps a goal another computer %s while the reply to the creation of a first upload\'s task was on its way', async (_case, kept) => {
      const goalTask = { ...TASK, message: '整理报表', goal: { objective: '整理报表' } };
      const record = uploadRecord({ task: goalTask });
      useToastStore.setState({ toasts: [] });
      const state = {
        id: 'goal-1', revision: 1, objective: '整理报表', phase: 'active' as const, maxRounds: 256, roundsStarted: 0,
        consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 1,
      };
      const created = { state, activation: { goalId: 'goal-1', armed: true, armedAt: 1, armedRevision: 1 } };
      const later = kept
        ? { state: { ...state, revision: 2, phase: 'paused' as const }, activation: { goalId: 'goal-1', armed: false, disarmReason: 'inactive' as const } }
        : null;
      let change: () => void = () => {};
      installHost({
        'upload.list': () => [],
        'upload.prepare': () => record,
        'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
        'upload.created': () => null,
        'writeBack.list': () => [],
      });
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'conversations.list') return { items: [], deletedIds: [], deletedCursor: 0 };
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') {
          // The change of the other computer arrives after the server created the task and before this computer has read its reply.
          change();
          return { conversationId: 'cloud-1', queuePosition: 0, goal: created };
        }
        throw new Error(`unexpected ${method}`);
      });
      change = () => emit({ seq: 5, type: 'goal.changed', conversationId: 'cloud-1', payload: { conversationId: 'cloud-1', goal: later } });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(connection.call).toHaveBeenCalledWith('conversations.list', expect.anything()));
      await sendCloudTaskFromConversation(connection, 'local-1', { task: goalTask, localFolderPath: SCAN.root, attachments: [], messageId: 'm1' });
      expect(useCloudTaskStore.getState().links['local-1']).toEqual({ cloudId: 'cloud-1', serverId: 's1' });
      expect(useCloudTaskStore.getState().goals['cloud-1']).toEqual(later ?? undefined);
      // A goal that is gone is not announced as created.
      expect(useToastStore.getState().toasts).toHaveLength(kept ? 1 : 0);
      stop();
    });

    it('starts no cloud task from the folder upload of a conversation whose move to the cloud stopped, and gives the upload up', async () => {
      const moving = uploadRecord({ handoffConversationId: 'notes', task: { ...TASK, message: 'Continue the conversation.' } });
      const records = [moving];
      const host = uploadRecordHost(records, { 'writeBack.list': () => [] });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list') return { items: [] };
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(connection.call).toHaveBeenCalledWith('cloudFolders.list', expect.anything()));
      await vi.waitFor(() => expect(host).toHaveBeenCalledWith('writeBack.list', expect.anything()));
      expect(connection.call).toHaveBeenCalledWith('uploads.abort', { beginRequestId: moving.clientRequestId, clientRequestId: expect.any(String) });
      expect(records).toEqual([]);
      expect(connection.call).not.toHaveBeenCalledWith('uploads.begin', expect.anything());
      expect(connection.call).not.toHaveBeenCalledWith('tasks.create', expect.anything());
      expect(useCloudTaskStore.getState().links).toEqual({});
      stop();
    });

    it('carries the goal in the upload record so reconnecting sends tasks.create with goal and never calls goals.set', async () => {
      const goalTask = { ...TASK, message: '整理报表', goal: { objective: '整理报表' } };
      const stopped = uploadRecord({ task: goalTask });
      let storedRecords: UploadRecord[] = [stopped];
      useCloudTaskStore.getState().setUploadRequest('local-1', { clientRequestId: stopped.clientRequestId, messageId: 'm1', goalObjective: '整理报表' });
      installHost({
        'upload.list': () => storedRecords,
        'upload.update': (request) => ({ ...stopped, ...(request.patch as object) }),
        'upload.created': () => { storedRecords = []; return null; },
        'writeBack.list': () => [],
      });
      const goal = {
        state: {
          id: 'goal-1', revision: 1, objective: '整理报表', phase: 'active' as const, maxRounds: 256, roundsStarted: 0,
          consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 1,
        },
        activation: { goalId: 'goal-1', armed: true, armedAt: 1, armedRevision: 1 },
      };
      const seen: Array<[string, Record<string, unknown>]> = [];
      const { connection } = fakeConnection(async (method, params) => {
        seen.push([method, params]);
        if (method === 'conversations.list') return { items: [] };
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') return { conversationId: 'cloud-1', queuePosition: 0, goal };
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(useCloudTaskStore.getState().goals['cloud-1']?.state.objective).toBe('整理报表'));
      const createCall = seen.find(([method]) => method === 'tasks.create');
      expect(createCall?.[1]).toMatchObject({ message: '整理报表', goal: { objective: '整理报表' } });
      expect(seen.filter(([method]) => method === 'goals.set')).toHaveLength(0);
      expect(useCloudTaskStore.getState().links['local-1']).toEqual({ cloudId: 'cloud-1', serverId: 's1' });
      stop();
    });

    it('removes the attachments a closed window left of a message it was sending, and leaves those being sent', async () => {
      const msgId = '00000000-0000-4000-8000-000000000505';
      const attachments = (group: string) => ({
        ...SCAN, root: '/app/cloud-attachments/f', files: [{ ...SCAN.files[0]!, path: `.abu-attachments/${group}/a.png`, localPath: `.abu-attachments/${group}/a.png` }],
      });
      const left = uploadRecord({
        clientRequestId: '00000000-0000-4000-8000-000000000022', scan: null, attachmentConversationId: 'cloud-9', attachments: attachments('m9'), uploadId: 'u-left',
      });
      const sending = uploadRecord({ clientRequestId: '00000000-0000-4000-8000-000000000023', scan: null, attachmentConversationId: 'cloud-1', attachments: attachments(msgId) });
      useCloudTaskStore.getState().setConversations([{
        id: 'cloud-1', title: '周报', location: 'cloud', status: 'finished', updatedAt: 1, workspaceKind: 'upload', origin: { deviceId: 'd1' },
      }]);
      const prepared = Promise.withResolvers<UploadRecord>();
      const records = [left];
      const order: string[] = [];
      const host = installHost({
        'upload.prepare': () => { records.push(sending); return prepared.promise; },
        'upload.list': () => [...records],
        'upload.update': (request) => {
          const index = records.findIndex((record) => record.clientRequestId === request.clientRequestId);
          records[index] = { ...records[index]!, ...(request.patch as object) };
          return records[index];
        },
        'upload.forget': (request) => {
          order.push('upload.forget');
          records.splice(records.findIndex((record) => record.clientRequestId === request.clientRequestId), 1);
          return null;
        },
        'writeBack.list': () => [],
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list') return { items: [] };
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.abort') {
          order.push(method);
          return { ok: true };
        }
        throw new Error(`unexpected ${method}`);
      });
      // The message is being sent: its record is made and its upload has not begun.
      const sent = sendCloudFollowUpFromConversation(connection, 'local-1', 'cloud-1', {
        messageId: msgId, message: '发图', attachments: ['/Users/demo/Desktop/a.png'], task: TASK,
      });
      await vi.waitFor(() => expect(records).toContain(sending));

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(host).toHaveBeenCalledWith('upload.forget', { serverId: 's1', clientRequestId: left.clientRequestId }));
      await vi.waitFor(() => expect(host).toHaveBeenCalledWith('writeBack.list', expect.anything()));
      expect(records).toEqual([sending]);
      // The server gives up the upload it kept for the left record first, then the record here goes.
      expect(connection.call).toHaveBeenCalledWith('uploads.abort', { uploadId: 'u-left', clientRequestId: expect.any(String) });
      expect(order).toEqual(['uploads.abort', 'upload.forget']);
      expect(connection.call).not.toHaveBeenCalledWith('uploads.begin', expect.anything());
      stop();
      prepared.reject(new Error('stopped by the test'));
      expect(await sent).toMatchObject({ status: 'failed' });
    });

    it('does not resend or call goals.set when refresh() overlaps with a manual retry', async () => {
      const goalTask = { ...TASK, goal: { objective: '整理报表' } };
      const record = uploadRecord({ task: goalTask });
      useCloudTaskStore.getState().setUploadRequest('local-1', {
        clientRequestId: record.clientRequestId, messageId: 'm1', goalObjective: '整理报表',
      });
      const listGate = Promise.withResolvers<UploadRecord[]>();
      const host = installHost({
        'upload.list': () => listGate.promise,
        'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
        'upload.created': () => null,
        'writeBack.list': () => [],
      });
      const goal = {
        state: {
          id: 'goal-1', revision: 1, objective: '整理报表', phase: 'active' as const, maxRounds: 256, roundsStarted: 0,
          consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 1,
        },
        activation: { goalId: 'goal-1', armed: true, armedAt: 1, armedRevision: 1 },
      };
      const createCalls: Array<Record<string, unknown>> = [];
      const goalSetCalls: Array<Record<string, unknown>> = [];
      const { connection } = fakeConnection(async (method, params) => {
        if (method === 'conversations.list') return { items: [] };
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') {
          createCalls.push(params);
          return { conversationId: 'cloud-1', queuePosition: 0, goal };
        }
        if (method === 'goals.set') {
          goalSetCalls.push(params);
          return { ok: false, error: 'invalid-transition', phase: 'active' };
        }
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(host).toHaveBeenCalledWith('upload.list', { serverId: 's1' }));

      useCloudTaskStore.getState().setSend('local-1', {
        phase: 'failed', sentBytes: 0, totalBytes: 3,
        request: { task: goalTask, localFolderPath: '/Users/demo/reports', attachments: [], messageId: 'm1' },
        record, failure: { kind: 'offline' },
      });
      await sendCloudTaskFromConversation(connection, 'local-1', useCloudTaskStore.getState().sends['local-1']!.request);
      expect(createCalls).toHaveLength(1);
      expect(useCloudTaskStore.getState().links['local-1']).toEqual({ cloudId: 'cloud-1', serverId: 's1' });

      listGate.resolve([record]);
      await vi.waitFor(() => expect(host).toHaveBeenCalledWith('writeBack.list', { serverId: 's1' }));
      expect(createCalls).toHaveLength(1);
      expect(goalSetCalls).toHaveLength(0);
      stop();
    });
  });
});
