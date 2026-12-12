// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listen } from '@tauri-apps/api/event';
import { RpcErrorCode } from '@abu/protocol';
import type { CloudConnection, CloudSnapshot } from './connection';
import { CloudDisconnectedError, CloudRpcError, type CloudEvent } from './client';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import type { UploadRecord } from './uploadRecords';
import type { WriteBackRecorder } from './writeBack';
import { useMCPStore, type MCPServerEntry } from '@/stores/mcpStore';
import { localOnlyConnectorIds } from './migrationManifest';
import {
  abandonCloudSend,
  readLocalOnlyConnectors,
  sendCloudFollowUpFromConversation,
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
      expect(state.links).toEqual({ 'local-1': 'cloud-1' });
      expect(state.conversations['cloud-1']).toMatchObject({ status: 'queued', queuePosition: 2 });
      expect(state.sends['local-1']).toBeUndefined();
      expect(state.uploadRequests['local-1']).toBeUndefined();
    });

    it('shows a task at the head of the queue as queued, and one the server started at once as running', async () => {
      let created: { conversationId: string; queuePosition?: number } = { conversationId: 'cloud-1', queuePosition: 0 };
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
      expect(useCloudTaskStore.getState().links['local-1']).toBe('cloud-1');
      expect(useCloudTaskStore.getState().conversations['cloud-1']?.status).toBe('running');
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
      // The server kept nothing of a folder that does not fit: nothing is given up there.
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { noSpace: true, neededBytes: 2048, freeBytes: 1000, capacityKind: 'disk' };
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-1', { task: TASK, localFolderPath: '/Users/demo/reports', attachments: [], messageId: 'm1' });
      expect(kept.state).toBe('noSpace');
      expect(useCloudTaskStore.getState().sends['local-1']).toMatchObject({ phase: 'noSpace', neededBytes: 2048, freeBytes: 1000 });

      await abandonCloudSend(connection, 'local-1');
      expect(host).toHaveBeenCalledWith('upload.forget', { serverId: 's1', clientRequestId: record.clientRequestId });
      expect(useCloudTaskStore.getState().sends['local-1']).toBeUndefined();
      expect(useCloudTaskStore.getState().uploadRequests['local-1']).toBeUndefined();
    });

    it('改用这台电脑 gives up on the server an upload it began while connected, and only forgets it here without a connection', async () => {
      const record = uploadRecord();
      let kept = record;
      const host = installHost({
        'upload.prepare': () => record,
        'upload.update': (request) => { kept = { ...kept, ...(request.patch as object) }; return kept; },
        'upload.list': () => [kept],
        'upload.chunk': () => ({ ok: false, reason: 'digestMismatch' }),
        'upload.forget': () => null,
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'uploads.begin') return { uploadId: 'u1', missing: [SHA('a')], freeBytes: 1024, capacityKind: 'disk' };
        if (method === 'uploads.put') return { transferId: 't1', kind: 'upload', offset: 0 };
        if (method === 'uploads.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
      const request = { task: TASK, localFolderPath: '/Users/demo/reports', attachments: [], messageId: 'm1' };

      await sendCloudTaskFromConversation(connection, 'local-1', request);
      expect(useCloudTaskStore.getState().sends['local-1']).toMatchObject({ phase: 'failed' });
      await abandonCloudSend(connection, 'local-1');
      expect(connection.call).toHaveBeenCalledWith('uploads.abort', { uploadId: 'u1', clientRequestId: expect.any(String) });
      expect(host).toHaveBeenCalledWith('upload.forget', { serverId: 's1', clientRequestId: record.clientRequestId });

      vi.mocked(connection.call).mockClear();
      host.mockClear();
      await sendCloudTaskFromConversation(connection, 'local-2', request);
      vi.spyOn(connection, 'getSnapshot').mockReturnValue({ status: 'offline', revision: 2, server: SERVER });
      await abandonCloudSend(connection, 'local-2');
      expect(connection.call).not.toHaveBeenCalledWith('uploads.abort', expect.anything());
      expect(host).toHaveBeenCalledWith('upload.forget', { serverId: 's1', clientRequestId: record.clientRequestId });
      expect(useCloudTaskStore.getState().sends['local-2']).toBeUndefined();
    });

    it('creates a task without a folder of this computer in the chosen cloud folder', async () => {
      installHost({});
      const { connection } = fakeConnection(async (method, params) => {
        if (method === 'tasks.create') {
          expect(params.workspace).toEqual({ kind: 'cloudFolder', cloudFolderId: 'cf-1' });
          return { conversationId: 'cloud-2' };
        }
        throw new Error(`unexpected ${method}`);
      });

      await sendCloudTaskFromConversation(connection, 'local-2', { task: TASK, localFolderPath: null, cloudFolderId: 'cf-1', attachments: [], messageId: 'm2' });
      expect(useCloudTaskStore.getState().links['local-2']).toBe('cloud-2');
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
      });
      expect(useCloudTaskStore.getState().links['local-1']).toBe('cloud-1');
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
      const host = installHost({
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
      expect(useCloudTaskStore.getState().links['local-2']).toBe('cloud-2');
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
        'file.send': () => ({ ok: false, reason: 'refused', error: { code: RpcErrorCode.invalidParams, message: '.abu-attachments/m2/Photo.png and .abu-attachments/m2/photo.png are one name on some computers' } }),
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

      // The composer sends the same words again; the image was saved to a new file with the same bytes.
      online = true;
      expect(await sendCloudFollowUpFromConversation(connection, 'local-1', 'cloud-1', {
        messageId: '00000000-0000-4000-8000-000000000507', message: '发图', attachments: ['/Users/demo/Desktop/photo-2.png'], task: TASK,
      })).toEqual({ status: 'sent' });
      expect(rpcCalls.map(([method]) => method)).toEqual(['uploads.begin', 'uploads.commit', 'tasks.send', 'tasks.send']);
      expect(rpcCalls[3]![1]).toEqual({
        conversationId: 'cloud-1', message: '发图', attachments: [`.abu-attachments/${firstId}/photo-1.png`], clientRequestId: firstId,
      });
      expect(host.mock.calls.filter(([action]) => action === 'upload.prepare')).toHaveLength(1);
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
        'file.send': () => ({ ok: false, reason: 'refused', error: { code: RpcErrorCode.invalidParams, message: 'same name' } }),
      });
      const { connection: cfConn } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.files.put') return { transferId: 't-1', kind: 'upload', offset: 0 };
        throw new Error(`unexpected ${method}`);
      });
      expect(await sendCloudFollowUpFromConversation(cfConn, 'local-cf', 'cloud-cf', {
        messageId: msgId, message: 'conflict', attachments: ['/Users/demo/Photo.png'], task: TASK,
      })).toEqual({ status: 'failed', failure: { kind: 'nameConflict' } });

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
        const payload = { conversationId: 'c', state: 'waiting', waitingFor: 'approval', pending: { id: 'b', revision: 1, detail: {} } };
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

    it('reads the server title for a wait created elsewhere after the initial list', async () => {
      vi.useFakeTimers();
      installHost({ 'upload.list': () => [], 'writeBack.list': () => [] });
      let created = false;
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method !== 'conversations.list') throw new Error(method);
        return { items: created ? [{ id: 'remote', title: 'Report', location: 'cloud', status: 'running', updatedAt: 2 }] : [] };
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

    it('reads the server on connecting, asks for a folder when the original is gone, and follows run.state in the linked conversation', async () => {
      useCloudTaskStore.getState().link('local-1', 'cloud-1');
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
        if (method === 'results.changes') return { revision: 1, changes: [{ kind: 'created', path: 'out.txt', size: 3, executable: false, newSha256: SHA('b') }] };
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
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return {
            items: [
              { id: 'cloud-1', title: '周报', location: 'cloud', status: 'queued', queuePosition: 2, updatedAt: 1, workspaceKind: 'empty', origin: { deviceId: 'd1' } },
              { id: 'cloud-2', title: '订机票', location: 'cloud', status: 'waiting', waitingFor: 'login', updatedAt: 2, workspaceKind: 'empty',
                origin: { deviceId: 'd1' }, pending: { id: 'login-1', revision: 0, detail: { site: 'example.org' } } },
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
      stop();
    });

    it('writes back a finished task as a turn of the local conversation', async () => {
      useCloudTaskStore.getState().link('local-1', 'cloud-1');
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
        if (method === 'results.changes') return { revision: 1, changes: [{ kind: 'created', path: 'out.txt', size: 3, executable: false, newSha256: SHA('b') }] };
        if (method === 'results.get') return { revision: 1, sha256: SHA('b'), size: 3, transferId: 't1', kind: 'writeBack', offset: 0 };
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
      // The main process keeps the overwritten files under the local conversation, for undo.
      expect(host.mock.calls.find(([action]) => action === 'writeBack.place')![1]).toMatchObject({
        conversationId: 'cloud-1', turnConversationId: 'local-1', loopId: begun[0]!.loopId,
      });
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
      await vi.waitFor(() => expect(useCloudTaskStore.getState().links['local-1']).toBe('cloud-1'));
      expect(useCloudTaskStore.getState().sends['local-2']).toMatchObject({
        phase: 'noSpace', neededBytes: 9000, freeBytes: 10, request: { messageId: 'm2', localFolderPath: '/Users/demo/reports' },
      });
      stop();
    });

    it('starts no cloud task from the folder upload of a conversation moving to the cloud, stopped or still going', async () => {
      const moving = uploadRecord({ handoffConversationId: 'notes', task: { ...TASK, message: 'Continue the conversation.' } });
      const host = installHost({ 'upload.list': () => [moving], 'writeBack.list': () => [] });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list') return { items: [] };
        if (method === 'cloudFolders.list') return { items: [] };
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(connection.call).toHaveBeenCalledWith('cloudFolders.list', expect.anything()));
      await vi.waitFor(() => expect(host).toHaveBeenCalledWith('writeBack.list', expect.anything()));
      expect(connection.call).not.toHaveBeenCalledWith('uploads.begin', expect.anything());
      expect(connection.call).not.toHaveBeenCalledWith('tasks.create', expect.anything());
      expect(useCloudTaskStore.getState().links).toEqual({});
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
  });
});
