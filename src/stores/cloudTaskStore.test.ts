// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
});
