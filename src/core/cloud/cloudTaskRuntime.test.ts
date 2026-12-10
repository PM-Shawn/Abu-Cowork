// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listen } from '@tauri-apps/api/event';
import type { CloudConnection, CloudSnapshot } from './connection';
import { CloudDisconnectedError, type CloudEvent } from './client';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import type { UploadRecord } from './uploadRecords';
import type { WriteBackRecorder } from './writeBack';
import {
  abandonCloudSend,
  sendCloudTaskFromConversation,
  startCloudTaskWatch,
} from './cloudTaskRuntime';

const SERVER = { deviceId: 'd1', serverId: 's1', serverName: 'srv', serverEndpointId: 'e1' };
const SHA = (letter: string) => letter.repeat(64);
const TASK = { message: '整理周报', permissionMode: 'smart' as const, model: { providerId: 'p', modelId: 'm' } };

function emptyStore() {
  useCloudTaskStore.setState({
    links: {}, writeBackTurns: {}, uploadRequests: {}, conversations: {}, sends: {}, needsFolder: {}, resultFiles: {}, cloudFolders: [],
  });
}

function uploadRecord(overrides: Partial<UploadRecord> = {}): UploadRecord {
  return {
    kind: 'upload',
    clientRequestId: '00000000-0000-4000-8000-000000000011',
    serverId: 's1',
    scan: {
      root: '/Users/demo/reports',
      totalBytes: 3,
      files: [{ path: 'a.txt', localPath: '/Users/demo/reports/a.txt', kind: 'file', size: 3, sha256: SHA('a'), mtime: 1, executable: false, chunks: [SHA('a')] }],
      excluded: [],
    },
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
    return { ok: true, value: answer(request) };
  });
  (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: host };
  return host;
}

function fakeConnection(call: (method: string, params: Record<string, unknown>) => Promise<unknown>) {
  const snapshot: CloudSnapshot = { status: 'connected', revision: 1, server: SERVER };
  const eventListeners = new Set<(event: CloudEvent) => void>();
  const connection = {
    subscribe: () => () => {},
    onEvent: (listener: (event: CloudEvent) => void) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    start: vi.fn(async () => {}),
    connect: vi.fn(async () => {}),
    call: vi.fn(call),
  } as unknown as CloudConnection;
  const emit = (event: CloudEvent) => { for (const listener of eventListeners) listener(event); };
  return { connection, emit };
}

function recordingRecorder() {
  const begun: Array<{ conversationId: string; loopId: string; root: string }> = [];
  const recorder: WriteBackRecorder = {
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

  afterEach(() => {
    emptyStore();
    delete (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__;
  });

  describe('sendCloudTaskFromConversation', () => {
    it('uploads the folder, then joins the local conversation to the task the server created', async () => {
      const record = uploadRecord();
      installHost({
        'upload.prepare': () => record,
        'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
        'upload.chunk': () => ({ ok: true }),
        'upload.forget': () => null,
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [SHA('a')], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.put') return { offerId: 'o1' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') return { conversationId: 'cloud-1', queuePosition: 2 };
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-1', { task: TASK, localFolderPath: '/Users/demo/reports', messageId: 'm1' });

      const state = useCloudTaskStore.getState();
      expect(state.links).toEqual({ 'local-1': 'cloud-1' });
      expect(state.conversations['cloud-1']).toMatchObject({ status: 'queued', queuePosition: 2 });
      expect(state.sends['local-1']).toBeUndefined();
      expect(state.uploadRequests['local-1']).toBeUndefined();
    });

    it('keeps a send that lost the server in its conversation, and sends it again from the kept record', async () => {
      const record = uploadRecord();
      const host = installHost({
        'upload.prepare': () => record,
        'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
        'upload.forget': () => null,
      });
      let online = false;
      const { connection } = fakeConnection(async (method) => {
        if (!online) throw new CloudDisconnectedError();
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') return { conversationId: 'cloud-1', queuePosition: 0 };
        throw new Error(`unexpected ${method}`);
      });
      const request = { task: TASK, localFolderPath: '/Users/demo/reports', messageId: 'm1' };

      await sendCloudTaskFromConversation(connection, 'local-1', request);
      const failed = useCloudTaskStore.getState().sends['local-1'];
      expect(failed).toMatchObject({ phase: 'failed', failure: { kind: 'offline' }, request });
      // The upload stays known to the conversation across a restart.
      expect(useCloudTaskStore.getState().uploadRequests['local-1']).toEqual({ clientRequestId: record.clientRequestId, messageId: 'm1' });

      online = true;
      await sendCloudTaskFromConversation(connection, 'local-1', failed!.request);
      expect(host.mock.calls.filter(([action]) => action === 'upload.prepare')).toHaveLength(1);
      expect(useCloudTaskStore.getState().links['local-1']).toBe('cloud-1');
      expect(useCloudTaskStore.getState().conversations['cloud-1']?.status).toBe('running');
    });

    it('stops at no space with both sizes, and 改用这台电脑 forgets the upload', async () => {
      const record = uploadRecord({ scan: { ...uploadRecord().scan, totalBytes: 2048 } });
      const host = installHost({
        'upload.prepare': () => record,
        'upload.update': (request) => ({ ...record, ...(request.patch as object) }),
        'upload.forget': () => null,
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [SHA('a')], freeBytes: 1000, capacityKind: 'disk' };
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-1', { task: TASK, localFolderPath: '/Users/demo/reports', messageId: 'm1' });
      expect(useCloudTaskStore.getState().sends['local-1']).toMatchObject({ phase: 'noSpace', neededBytes: 2048, freeBytes: 1000 });

      await abandonCloudSend(connection, 'local-1');
      expect(host).toHaveBeenCalledWith('upload.forget', { serverId: 's1', clientRequestId: record.clientRequestId });
      expect(useCloudTaskStore.getState().sends['local-1']).toBeUndefined();
      expect(useCloudTaskStore.getState().uploadRequests['local-1']).toBeUndefined();
    });

    it('creates a task without a folder of this computer in the chosen cloud folder', async () => {
      installHost({});
      const { connection } = fakeConnection(async (method, params) => {
        if (method === 'tasks.create') {
          expect(params.workspace).toEqual({ kind: 'cloudFolder', cloudFolderId: 'cf-1' });
          return { conversationId: 'cloud-2', queuePosition: 0 };
        }
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-2', { task: TASK, localFolderPath: null, cloudFolderId: 'cf-1', messageId: 'm2' });
      expect(useCloudTaskStore.getState().links['local-2']).toBe('cloud-2');
    });
  });

  describe('startCloudTaskWatch', () => {
    it('reads the server on connecting, asks for a folder when the original is gone, and follows run.state in the linked conversation', async () => {
      useCloudTaskStore.getState().link('local-1', 'cloud-1');
      installHost({
        'upload.list': () => [],
        'writeBack.list': () => [],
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
        if (method === 'results.changes') return { changes: [{ kind: 'created', path: 'out.txt', size: 3, executable: false, newSha256: SHA('b') }] };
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
      expect(useCloudTaskStore.getState().conversations['cloud-1']).toMatchObject({ status: 'waiting', waitingFor: 'approval' });
      stop();
    });

    it('takes the queue place and the waiting reason from the list, for a computer that missed run.state', async () => {
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return {
            items: [
              { id: 'cloud-1', title: '周报', location: 'cloud', status: 'queued', queuePosition: 2, updatedAt: 1, workspaceKind: 'empty', origin: { deviceId: 'd1' } },
              { id: 'cloud-2', title: '订机票', location: 'cloud', status: 'waiting', waitingFor: 'login', updatedAt: 2, workspaceKind: 'empty', origin: { deviceId: 'd1' } },
            ],
          };
        }
        if (method === 'cloudFolders.list') return { items: [] };
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(useCloudTaskStore.getState().conversations['cloud-2']).toMatchObject({ status: 'waiting', waitingFor: 'login' }));
      expect(useCloudTaskStore.getState().conversations['cloud-1']).toMatchObject({ status: 'queued', queuePosition: 2 });
      stop();
    });

    it('writes back a finished task as a turn of the local conversation', async () => {
      useCloudTaskStore.getState().link('local-1', 'cloud-1');
      const saved: unknown[] = [];
      installHost({
        'upload.list': () => [],
        'writeBack.list': () => [],
        'writeBack.inspect': () => ({ rootExists: true, files: { 'out.txt': { kind: 'absent' } } }),
        'writeBack.save': (request) => { saved.push(request.record); return null; },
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
        if (method === 'results.changes') return { changes: [{ kind: 'created', path: 'out.txt', size: 3, executable: false, newSha256: SHA('b') }] };
        if (method === 'results.get') return { offerId: 'o1' };
        if (method === 'results.applied') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
      const { recorder, begun } = recordingRecorder();

      const stop = startCloudTaskWatch(connection, recorder);
      await vi.waitFor(() => expect(useCloudTaskStore.getState().conversations['cloud-1']?.status).toBe('running'));
      finished = true;
      emit({ seq: 2, type: 'run.state', conversationId: 'cloud-1', payload: { conversationId: 'cloud-1', state: 'finished' } });

      await vi.waitFor(() => expect(useCloudTaskStore.getState().writeBackTurns['local-1']).toHaveLength(1));
      expect(begun).toHaveLength(1);
      expect(begun[0]).toMatchObject({ conversationId: 'local-1', root: '/Users/demo/reports' });
      expect(useCloudTaskStore.getState().writeBackTurns['local-1']![0]).toEqual({ loopId: begun[0]!.loopId, asideNames: {}, keptFiles: [] });
      stop();
    });

    it('lists the result files of a finished task without a folder', async () => {
      useCloudTaskStore.getState().link('local-3', 'cloud-3');
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return { items: [{ id: 'cloud-3', title: '写诗', location: 'cloud', status: 'finished', updatedAt: 1, workspaceKind: 'empty', origin: { deviceId: 'd1' } }] };
        }
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'results.changes') {
          return {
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

    it('goes on with an upload that stopped in its conversation, and shows a folder that did not fit', async () => {
      const stopped = uploadRecord();
      const tooBig = uploadRecord({ clientRequestId: '00000000-0000-4000-8000-000000000021', state: 'noSpace', space: { neededBytes: 9000, freeBytes: 10 } });
      useCloudTaskStore.getState().setUploadRequest('local-1', { clientRequestId: stopped.clientRequestId, messageId: 'm1' });
      useCloudTaskStore.getState().setUploadRequest('local-2', { clientRequestId: tooBig.clientRequestId, messageId: 'm2' });
      installHost({
        'upload.list': () => [stopped, tooBig],
        'upload.update': (request) => ({ ...stopped, ...(request.patch as object) }),
        'upload.forget': () => null,
        'writeBack.list': () => [],
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list') return { items: [] };
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.commit') return { workspaceId: 'w1' };
        if (method === 'tasks.create') return { conversationId: 'cloud-1', queuePosition: 0 };
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(useCloudTaskStore.getState().links['local-1']).toBe('cloud-1'));
      expect(useCloudTaskStore.getState().sends['local-2']).toMatchObject({
        phase: 'noSpace', neededBytes: 9000, freeBytes: 10, request: { messageId: 'm2', localFolderPath: '/Users/demo/reports' },
      });
      stop();
    });
  });
});
