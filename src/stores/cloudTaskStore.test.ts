// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    store.link('local-1', 'cloud-1', 'server-1');
    store.addWriteBackTurn('local-1', { loopId: 'loop-1', asideNames: { 'a.txt': 'a（云端）.txt' }, keptFiles: [] });
    store.setUploadRequest('local-2', { clientRequestId: 'r-1', messageId: 'm-1', goalObjective: '整理合同' });
    store.applyRunState({ conversationId: 'cloud-1', state: 'waiting', waitingFor: 'approval' });

    const written = JSON.parse(localStorage.getItem('abu-cloud-tasks')!);
    expect(written.version).toBe(7);
    expect(Object.keys(written.state).sort()).toEqual(['links', 'runHistory', 'uploadRequests', 'writeBackTurns']);

    vi.resetModules();
    const second = await import('./cloudTaskStore');
    await second.useCloudTaskStore.persist.rehydrate();
    const restored = second.useCloudTaskStore.getState();
    expect(restored.links).toEqual({ 'local-1': { cloudId: 'cloud-1', serverId: 'server-1' } });
    expect(restored.writeBackTurns['local-1']).toHaveLength(1);
    expect(restored.uploadRequests['local-2']).toEqual({ clientRequestId: 'r-1', messageId: 'm-1', goalObjective: '整理合同' });
    // The server's state is read again on connecting.
    expect(restored.conversations).toEqual({});
  });

  it('keeps a message on its way in memory only, and an accepted one until the conversation shows it', async () => {
    const { useCloudTaskStore } = await import('./cloudTaskStore');
    const store = useCloudTaskStore.getState();
    const message = (id: string) => ({
      opId: `op-${id}`, messageId: id, state: 'sending' as const,
      origin: { line: { serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1' }, conversationId: 'cloud' },
      task: { conversationId: 'notes', content: id, timestamp: 6, text: id, imagePaths: [], filePaths: [], folderPath: null },
    });
    const shown = () => useCloudTaskStore.getState().messages.notes?.map(({ messageId, state }) => [messageId, state]);
    store.setMessageRecords({ notes: [message('a'), message('b')] }, {});
    store.acceptMessage('notes', { ...message('a'), state: 'accepted' });
    // The record of an accepted message is gone from the main process.
    store.setMessageRecords({ notes: [message('b')] }, {});
    expect(shown()?.sort()).toEqual([['a', 'accepted'], ['b', 'sending']]);
    store.dropMessages('notes', new Set(['a']));
    expect(shown()).toEqual([['b', 'sending']]);
    expect(JSON.parse(localStorage.getItem('abu-cloud-tasks')!).state).not.toHaveProperty('messages');
  });

  it('remembers an unfinished run across restarts until its end is read', async () => {
    const first = await import('./cloudTaskStore');
    first.useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud', state: 'running' }, 'office');
    vi.resetModules();
    const { useCloudTaskStore } = await import('./cloudTaskStore');
    const store = useCloudTaskStore.getState();
    const snapshot = { status: 'connected', revision: 2, server: { serverId: 'office', deviceId: 'd', serverName: 'Office', serverEndpointId: 'e' } } as const;
    const done = { ...listed, contentRevision: 1, status: 'finished' as const, pending: undefined, waitingFor: undefined };
    store.setConversations([done, { ...done, id: 'older' }], snapshot);
    const history = () => useCloudTaskStore.getState().runHistory;
    expect(history().cloud.unread).toBe(true);
    expect(history().older).toBeUndefined();
    store.setConversations([done], snapshot);
    expect(history().cloud.unread).toBe(true);
    store.markRunRead('cloud');
    store.setConversations([done], snapshot);
    expect(history().cloud).toBeUndefined();
    store.applyRunState({ conversationId: 'cloud', state: 'retrying' });
    store.applyRunState({ conversationId: 'cloud', state: 'stopped' });
    expect(history().cloud.unread).toBe(true);
    store.applyRunState({ conversationId: 'cloud', state: 'running' });
    expect(history().cloud.unread).toBe(false);
    store.applyRunState({ conversationId: 'cloud', state: 'finished' }, 'other');
    expect(history().cloud).toBeUndefined();
  });

  it('marks nothing unread for a compaction and keeps the mark of the run before it', async () => {
    const { useCloudTaskStore } = await import('./cloudTaskStore');
    const { applyRunState } = useCloudTaskStore.getState();
    const compact = (state: 'running' | 'finished') => applyRunState({ conversationId: 'cloud', runId: 'c', state,
      compaction: { runId: 'c', state: state === 'running' ? 'running' : 'done' } }, 'office');
    const mark = () => useCloudTaskStore.getState().runHistory.cloud?.unread;
    compact('running');
    compact('finished');
    expect(mark()).toBeUndefined();
    applyRunState({ conversationId: 'cloud', state: 'running' }, 'office');
    expect(useCloudTaskStore.getState().conversations.cloud.compaction).toBeUndefined();
    applyRunState({ conversationId: 'cloud', state: 'finished' }, 'office');
    compact('running');
    compact('finished');
    expect(mark()).toBe(true);
  });

  it('marks the end of a run that started before a list named the cloud as the place of its conversation', async () => {
    const { useCloudTaskStore } = await import('./cloudTaskStore');
    const store = useCloudTaskStore.getState();
    const snapshot = { status: 'connected', revision: 2, server: { serverId: 'office', deviceId: 'd', serverName: 'Office', serverEndpointId: 'e' } } as const;
    const onComputer = { ...listed, location: 'device' as const, contentRevision: 1, status: 'finished' as const, pending: undefined, waitingFor: undefined };
    store.setConversations([onComputer], snapshot);
    store.applyRunState({ conversationId: 'cloud', state: 'running' }, 'office');
    expect(useCloudTaskStore.getState().runHistory.cloud.unread).toBe(false);
    store.applyRunState({ conversationId: 'cloud', state: 'finished' }, 'office');
    expect(useCloudTaskStore.getState().runHistory.cloud.unread).toBe(true);
    // Back on a computer, the conversation shows no run of the cloud.
    store.setConversations([onComputer], snapshot);
    expect(useCloudTaskStore.getState().runHistory.cloud).toBeUndefined();
  });

  describe('a record written before the links named their server', () => {
    const writeBackTurns = { 'local-1': [{ loopId: 'loop-1', asideNames: {}, keptFiles: [] }] };
    const uploadRequests = { 'local-2': { clientRequestId: 'r-1', messageId: 'm-1' } };
    /** The main process, which answers with the server this computer is paired with. */
    function pairedWith(server: { serverId: string } | null) {
      const host = vi.fn(async (action: string) => {
        if (action !== 'server.get') throw new Error(`unexpected host action ${action}`);
        return { ok: true, value: server && { ...server, deviceId: 'd1', serverName: 'Server', serverEndpointId: 'e1' } };
      });
      (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: host };
      return host;
    }
    afterEach(() => { delete (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__; });

    it.each([1, 2])('gives the links of a version %i record the server paired at that moment and keeps the rest', async (version) => {
      localStorage.setItem('abu-cloud-tasks', JSON.stringify({
        version, state: { links: { 'local-1': 'cloud-1', 'local-3': 'cloud-3' }, writeBackTurns, uploadRequests },
      }));
      const host = pairedWith({ serverId: 'server-1' });
      const { useCloudTaskStore } = await import('./cloudTaskStore');
      // The store reads its record when it is created; the paired server is read from the main process.
      await vi.waitFor(() => expect(useCloudTaskStore.persist.hasHydrated()).toBe(true));

      expect(host).toHaveBeenCalledTimes(1);
      expect(useCloudTaskStore.getState().links).toEqual({
        'local-1': { cloudId: 'cloud-1', serverId: 'server-1' }, 'local-3': { cloudId: 'cloud-3', serverId: 'server-1' },
      });
      expect(useCloudTaskStore.getState().writeBackTurns).toEqual(writeBackTurns);
      expect(useCloudTaskStore.getState().uploadRequests).toEqual(uploadRequests);
      expect(JSON.parse(localStorage.getItem('abu-cloud-tasks')!)).toEqual({
        version: 7,
        state: { links: { 'local-1': { cloudId: 'cloud-1', serverId: 'server-1' }, 'local-3': { cloudId: 'cloud-3', serverId: 'server-1' } }, writeBackTurns, uploadRequests, runHistory: {} },
      });
    });

    it('drops the links when no server is paired at that moment, and keeps the rest', async () => {
      localStorage.setItem('abu-cloud-tasks', JSON.stringify({ version: 2, state: { links: { 'local-1': 'cloud-1' }, writeBackTurns, uploadRequests } }));
      pairedWith(null);
      const { useCloudTaskStore } = await import('./cloudTaskStore');
      await vi.waitFor(() => expect(useCloudTaskStore.persist.hasHydrated()).toBe(true));

      expect(useCloudTaskStore.getState().links).toEqual({});
      expect(useCloudTaskStore.getState().writeBackTurns).toEqual(writeBackTurns);
      expect(JSON.parse(localStorage.getItem('abu-cloud-tasks')!)).toEqual({ version: 7, state: { links: {}, writeBackTurns, uploadRequests, runHistory: {} } });
    });

    it('leaves the links that name their server as they are in a record an older build wrote back as version 2', async () => {
      // An older build opened the version 3 record and wrote it back under its own version,
      // with one link it made itself.
      const kept = { cloudId: 'cloud-1', serverId: 'former' };
      localStorage.setItem('abu-cloud-tasks', JSON.stringify({
        version: 2, state: { links: { 'local-1': kept, 'local-3': 'cloud-3' }, writeBackTurns, uploadRequests },
      }));
      pairedWith({ serverId: 'server-1' });
      const { useCloudTaskStore } = await import('./cloudTaskStore');
      await vi.waitFor(() => expect(useCloudTaskStore.persist.hasHydrated()).toBe(true));

      const links = { 'local-1': kept, 'local-3': { cloudId: 'cloud-3', serverId: 'server-1' } };
      expect(useCloudTaskStore.getState().links).toEqual(links);
      expect(JSON.parse(localStorage.getItem('abu-cloud-tasks')!)).toEqual({ version: 7, state: { links, writeBackTurns, uploadRequests, runHistory: {} } });
    });

    it('keeps such a record whole without a paired server, and asks for none when every link names its server', async () => {
      const links = { 'local-1': { cloudId: 'cloud-1', serverId: 'former' } };
      localStorage.setItem('abu-cloud-tasks', JSON.stringify({ version: 2, state: { links, writeBackTurns, uploadRequests } }));
      const host = pairedWith(null);
      const { useCloudTaskStore } = await import('./cloudTaskStore');
      await vi.waitFor(() => expect(useCloudTaskStore.persist.hasHydrated()).toBe(true));

      expect(host).not.toHaveBeenCalled();
      expect(useCloudTaskStore.getState().links).toEqual(links);
    });

    it('reports a paired server that cannot be read, and leaves the record on disk as it was whatever the store is told meanwhile', async () => {
      const record = JSON.stringify({ version: 2, state: { links: { 'local-1': 'cloud-1' }, writeBackTurns, uploadRequests } });
      localStorage.setItem('abu-cloud-tasks', record);
      const failure = new Error('The main process did not answer');
      (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: vi.fn(async () => { throw failure; }) };
      const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const { useCloudTaskStore } = await import('./cloudTaskStore');
        // Told before the record has been read, and after the reading has failed.
        useCloudTaskStore.getState().setUploadRequest('local-4', { clientRequestId: 'r-4', messageId: 'm-4' });
        await vi.waitFor(() => expect(reported).toHaveBeenCalledTimes(1));
        expect(reported.mock.calls[0]).toEqual([expect.stringContaining('abu-cloud-tasks'), failure]);
        useCloudTaskStore.getState().link('local-5', 'cloud-5', 'server-1');
        useCloudTaskStore.getState().addWriteBackTurn('local-5', { loopId: 'loop-5', asideNames: {}, keptFiles: [] });

        expect(localStorage.getItem('abu-cloud-tasks')).toBe(record);
      } finally { reported.mockRestore(); }
    });

    it('reads a version 3 record as it is, without asking for the paired server', async () => {
      const links = { 'local-1': { cloudId: 'cloud-1', serverId: 'former' } };
      localStorage.setItem('abu-cloud-tasks', JSON.stringify({ version: 3, state: { links, writeBackTurns, uploadRequests } }));
      const host = pairedWith({ serverId: 'server-1' });
      const { useCloudTaskStore } = await import('./cloudTaskStore');
      await useCloudTaskStore.persist.rehydrate();

      expect(host).not.toHaveBeenCalled();
      expect(useCloudTaskStore.getState().links).toEqual(links);
    });
  });

  it('joins a conversation to a cloud task of one server only', async () => {
    const { linkedCloudId, localIdForCloud } = await import('./cloudTaskStore');
    const links = { 'local-1': { cloudId: 'cloud-1', serverId: 'server-1' }, 'local-2': { cloudId: 'cloud-2', serverId: 'server-1' }, old: { cloudId: 'cloud-2', serverId: 'former' } };
    expect(localIdForCloud(links, 'cloud-2', 'server-1')).toBe('local-2');
    expect(localIdForCloud(links, 'cloud-2', 'former')).toBe('old');
    expect(localIdForCloud(links, 'cloud-9', 'server-1')).toBeUndefined();
    expect(localIdForCloud(links, 'cloud-1', undefined)).toBeUndefined();
    expect(linkedCloudId(links, 'local-1', 'server-1')).toBe('cloud-1');
    expect(linkedCloudId(links, 'old', 'server-1')).toBeUndefined();
    expect(linkedCloudId(links, 'local-1', undefined)).toBeUndefined();
    expect(linkedCloudId(links, 'absent', 'server-1')).toBeUndefined();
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
