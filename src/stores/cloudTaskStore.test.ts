// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JSONType } from 'zod';
import type { CloudWaitingFor } from './cloudTaskStore';

const listed = {
  id: 'cloud', title: 'Drafts', location: 'cloud', locationCurrent: true, status: 'waiting', updatedAt: 1,
  waitingFor: 'approval', pending: { id: 'a', revision: 0, detail: { command: 'rm a' } },
} as const;

describe('cloud tasks on this computer', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  it('keeps which conversation shows which cloud task, its write-backs and its unfinished upload after the app starts again', async () => {
    const first = await import('./cloudTaskStore');
    const store = first.useCloudTaskStore.getState();
    store.link('local-1', 'cloud-1');
    store.addWriteBackTurn('local-1', { loopId: 'loop-1', asideNames: { 'a.txt': 'a（云端）.txt' }, keptFiles: [] });
    store.setUploadRequest('local-2', { clientRequestId: 'r-1', messageId: 'm-1', goalObjective: '整理合同' });
    store.applyRunState({ conversationId: 'cloud-1', state: 'waiting', waitingFor: 'approval' });

    const written = JSON.parse(localStorage.getItem('abu-cloud-tasks')!);
    expect(written.version).toBe(2);
    expect(Object.keys(written.state).sort()).toEqual(['links', 'uploadRequests', 'writeBackTurns']);

    vi.resetModules();
    const second = await import('./cloudTaskStore');
    await second.useCloudTaskStore.persist.rehydrate();
    const restored = second.useCloudTaskStore.getState();
    expect(restored.links).toEqual({ 'local-1': 'cloud-1' });
    expect(restored.writeBackTurns['local-1']).toHaveLength(1);
    expect(restored.uploadRequests['local-2']).toEqual({ clientRequestId: 'r-1', messageId: 'm-1', goalObjective: '整理合同' });
    // The server's state is read again on connecting.
    expect(restored.conversations).toEqual({});
  });

  it('keeps what a version 1 record held and writes it back as version 2', async () => {
    localStorage.setItem('abu-cloud-tasks', JSON.stringify({
      version: 1,
      state: { links: { 'local-1': 'cloud-1' }, writeBackTurns: {}, uploadRequests: { 'local-2': { clientRequestId: 'r-1', messageId: 'm-1' } } },
    }));
    const { useCloudTaskStore } = await import('./cloudTaskStore');
    await useCloudTaskStore.persist.rehydrate();

    expect(useCloudTaskStore.getState().links).toEqual({ 'local-1': 'cloud-1' });
    expect(useCloudTaskStore.getState().uploadRequests).toEqual({ 'local-2': { clientRequestId: 'r-1', messageId: 'm-1' } });
    expect(JSON.parse(localStorage.getItem('abu-cloud-tasks')!).version).toBe(2);
  });

  it('finds the local conversation of a cloud task', async () => {
    const { localIdForCloud } = await import('./cloudTaskStore');
    expect(localIdForCloud({ 'local-1': 'cloud-1', 'local-2': 'cloud-2' }, 'cloud-2')).toBe('local-2');
    expect(localIdForCloud({ 'local-1': 'cloud-1' }, 'cloud-9')).toBeUndefined();
  });

  it.each<[CloudWaitingFor, Record<string, JSONType>]>([
    ['approval', { command: 'rm a' }],
    ['question', { payload: { questions: [{ question: 'Which folder?' }] } }],
    ['outcome', { userText: 'Send report' }],
  ])('restores a pending %s from the list alone', async (waitingFor, detail) => {
    const { useCloudTaskStore } = await import('./cloudTaskStore');
    useCloudTaskStore.getState().setConversations([{ ...listed, waitingFor, pending: { id: 'item', revision: 3, detail } }]);
    const current = useCloudTaskStore.getState().conversations.cloud;
    expect(current).toMatchObject({ waitingFor, pendingId: 'item', pendingRevision: 3, pendingDetail: detail });
    expect(current).not.toHaveProperty('pending');
    expect(current.pendingResponse).toBeUndefined();
  });

  it.each([
    { id: 'b', revision: 0 },
    { id: 'a', revision: 1 },
  ])('clears the response when the list changes the wait to $id at revision $revision', async ({ id, revision }) => {
    const { useCloudTaskStore } = await import('./cloudTaskStore');
    const store = useCloudTaskStore.getState();
    const current = () => useCloudTaskStore.getState().conversations.cloud;
    store.applyRunState({ conversationId: 'cloud', state: 'waiting', waitingFor: 'approval', pendingId: 'a', pendingRevision: 0 });
    const previous = current();
    expect(store.setPendingResponse(previous, 'busy')).toBe(true);
    store.setConversations([{ ...listed, pending: { id, revision, detail: { command: 'rm b' } } }]);
    expect(current()).toMatchObject({ pendingId: id, pendingRevision: revision, pendingDetail: { command: 'rm b' } });
    expect(current().pendingResponse).toBeUndefined();
    expect(store.setPendingResponse(previous, 'handled')).toBe(false);
  });

  it('keeps a wait through list refreshes and replaces its identity and detail together', async () => {
    const { useCloudTaskStore } = await import('./cloudTaskStore');
    const store = useCloudTaskStore.getState();
    const current = () => useCloudTaskStore.getState().conversations.cloud;
    const wait = { conversationId: 'cloud', state: 'waiting', waitingFor: 'approval' } as const;
    const first = { pendingId: 'a', pendingRevision: 0, pendingDetail: { command: 'rm a' } };
    const second = { pendingId: 'b', pendingRevision: 3, pendingDetail: { command: 'rm b' } };
    store.applyRunState({ ...wait, ...first });
    expect(current()).toMatchObject(first);
    expect(store.setPendingResponse(current(), 'busy')).toBe(true);
    store.setConversations([listed]);
    expect(current()).toMatchObject({ ...first, pendingResponse: 'busy' });
    expect(store.setPendingResponse(current(), 'handled')).toBe(true);
    store.setConversations([listed]);
    expect(current().pendingResponse).toBe('handled');
    store.applyRunState({ ...wait, ...second });
    expect(current()).toMatchObject(second);
    expect(current().pendingResponse).toBeUndefined();
    store.applyRunState({ conversationId: 'cloud', state: 'running' });
    expect(current()).toMatchObject({ pendingId: undefined, pendingRevision: undefined, pendingDetail: undefined });
  });

  it('drops the waiting reason and queue place once a task moves on', async () => {
    const { useCloudTaskStore } = await import('./cloudTaskStore');
    const store = useCloudTaskStore.getState();
    store.applyRunState({ conversationId: 'cloud-1', state: 'queued', queuePosition: 3 });
    expect(useCloudTaskStore.getState().conversations['cloud-1']).toMatchObject({ status: 'queued', queuePosition: 3 });
    store.applyRunState({ conversationId: 'cloud-1', state: 'waiting', waitingFor: 'login', pendingDetail: { site: 'example.com' } });
    expect(useCloudTaskStore.getState().conversations['cloud-1']).toMatchObject({ status: 'waiting', waitingFor: 'login', queuePosition: undefined });
    store.applyRunState({ conversationId: 'cloud-1', state: 'running' });
    expect(useCloudTaskStore.getState().conversations['cloud-1']).toMatchObject({ status: 'running', waitingFor: undefined, pendingDetail: undefined });
  });

  it('keeps the folder, origin and pending write-back of a listed task through its run states', async () => {
    const { useCloudTaskStore } = await import('./cloudTaskStore');
    const store = useCloudTaskStore.getState();
    const kept = {
      workspaceKind: 'cloudFolder', cloudFolderId: 'folder-1',
      origin: { deviceId: 'device-1', path: '/Users/me/Drafts' }, writeBackPending: true,
    } as const;
    store.setConversations([{ ...listed, ...kept }]);
    store.applyRunState({ conversationId: 'cloud', state: 'running' });
    expect(useCloudTaskStore.getState().conversations.cloud).toMatchObject({ ...kept, title: 'Drafts', status: 'running' });
    store.applyRunState({ conversationId: 'cloud', state: 'waiting', waitingFor: 'question', pendingId: 'q', pendingRevision: 0 });
    expect(useCloudTaskStore.getState().conversations.cloud).toMatchObject({ ...kept, status: 'waiting', waitingFor: 'question' });
  });
});
