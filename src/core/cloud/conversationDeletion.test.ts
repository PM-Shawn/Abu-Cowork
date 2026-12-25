import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { RpcErrorCode } from '@abu/protocol';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';
import { scriptedConnection, scriptedServer } from '@/test/cloudLink';
import { CloudDataChangedError, CloudDisconnectedError, CloudRpcError, type PairedServer } from './client';
import { lineOf, sameLine, type DataLine } from './dataLine';
import type { CloudConnection, CloudSnapshot } from './connection';
import {
  cloudConversationShownBy, confirmDeletionUnderWay, deleteCloudConversation, deleteCopyOfDeleted, DELETE_ANSWER_WAIT_MS, DELETE_SETTLE_MS, deletedByThisComputer,
  deletionUnderWay, localConversationShowing, placeRecords, serverConversationInCloud,
} from './conversationDeletion';
import { useHandoffStore } from './handoffStore';
import { getI18n } from '@/i18n';
import { useToastStore } from '@/stores/toastStore';

// The disk is the boundary: the index on disk, whether it could be read, and the files of a conversation.
const disk = vi.hoisted(() => ({
  entries: {} as Record<string, { id: string; readOnly?: boolean; importedFrom?: { schemaVersion: number; importedAt: number } }>,
  unreadable: false,
  removeFails: false,
  strictDeletes: [] as string[],
  flushed: Promise.resolve(),
}));
vi.mock('@/core/session/conversationStorage', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/core/session/conversationStorage')>(),
  loadIndex: async () => ({ version: 1, entries: { ...disk.entries } }),
  indexUnreadable: () => disk.unreadable,
  deleteConversationFiles: async (id: string, options?: { strict?: boolean }) => {
    if (disk.removeFails) throw new Error('EBUSY');
    if (options?.strict) disk.strictDeletes.push(id);
  },
  removeIndexEntry: async (id: string) => { delete disk.entries[id]; },
  flushIndex: () => disk.flushed,
}));

const SERVER = { serverId: 'server', deviceId: 'office' } as PairedServer;
const listed = (id: string, patch: Partial<CloudConversationState> = {}): CloudConversationState =>
  ({ id, title: id, location: 'cloud', status: 'finished', updatedAt: 1, serverId: 'server', ...patch });
const meta = (id: string, readOnly = false) => ({ id, title: id, createdAt: 1, updatedAt: 1, messageCount: 1, ...(readOnly ? { readOnly } : {}) });

/** The server data the conversation was shown from. */
const LINE: DataLine = { serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1' };

/** The connection as the delete sees it: a snapshot that can change, and a server that answers `call`. */
function fakeConnection(answer: (method: string, params: unknown) => Promise<unknown>) {
  let snapshot: CloudSnapshot = { status: 'connected', server: SERVER, revision: 1, dataEpoch: 'epoch-1' };
  const listeners = new Set<() => void>();
  const call = vi.fn(answer);
  return {
    call,
    on(line: DataLine) {
      return { prepareCall: undefined as never, call: ((method: string, params: unknown) => sameLine(line, lineOf(snapshot)!)
        ? this.call(method, params) : Promise.reject(new CloudDataChangedError())) as never };
    },
    calls: () => call.mock.calls.map(([method, params]) => [method, params] as const),
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    listeners,
    set(patch: Partial<CloudSnapshot>) {
      snapshot = { ...snapshot, ...patch };
      for (const listener of [...listeners]) listener();
    },
  };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null, loadFailures: {} });
  useCloudTaskStore.setState({ links: {}, conversations: {}, goals: {}, sends: {}, uploadRequests: {} });
  useHandoffStore.setState({ conversations: {}, moveBacks: {}, handOvers: {}, epochs: {}, sent: {}, serverConversations: {} });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('deleteCloudConversation', () => {
  it('asks the server to delete the conversation and forgets its state once the server confirms', async () => {
    useCloudTaskStore.setState({ conversations: { task: listed('task'), kept: listed('kept') } });
    const connection = fakeConnection(async () => ({ ok: true }));

    await expect(deleteCloudConversation('task', LINE, undefined, connection)).resolves.toBe('deleted');

    expect(connection.calls()).toEqual([['conversations.delete', { id: 'task', clientRequestId: expect.stringMatching(/^[0-9a-f-]{36}$/) }]]);
    expect(Object.keys(useCloudTaskStore.getState().conversations)).toEqual(['kept']);
  });

  it.each(['offline', 'connecting', 'failed', 'serverTooOld', 'clientTooOld'] as const)('sends nothing while the server is %s', async (status) => {
    useCloudTaskStore.setState({ conversations: { task: listed('task') } });
    const connection = fakeConnection(async () => ({ ok: true }));
    connection.set({ status });

    await expect(deleteCloudConversation('task', LINE, undefined, connection)).resolves.toBe('unreachable');

    expect(connection.calls()).toEqual([]);
    expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
  });

  it.each([
    ['before the answer to the question', { dataEpoch: 'epoch-2' }],
    ['by another pairing', { server: { ...SERVER, serverId: 'server-2' } }],
  ])('sends nothing about a conversation whose server data was replaced %s', async (_, change) => {
    useCloudTaskStore.setState({ conversations: { task: listed('task') } });
    const connection = fakeConnection(async () => ({ ok: true }));
    connection.set(change);

    await expect(deleteCloudConversation('task', LINE, undefined, connection)).resolves.toBe('unreachable');

    expect(connection.calls()).toEqual([]);
    expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
  });

  it('keeps the conversation when the server took a restored backup under the request, whatever the restored data lists', async () => {
    useCloudTaskStore.setState({ conversations: { task: listed('task') } });
    const connection = fakeConnection(async (method) => {
      if (method !== 'conversations.delete') return { items: [], deletedIds: ['task'], deletedCursor: 1 };
      connection.set({ dataEpoch: 'epoch-2' });
      throw new CloudDisconnectedError();
    });

    await expect(deleteCloudConversation('task', LINE, undefined, connection)).resolves.toBe('unreachable');

    expect(connection.calls().map(([method]) => method)).toEqual(['conversations.delete']);
    expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
  });

  it('keeps the conversation when the server refuses', async () => {
    useCloudTaskStore.setState({ conversations: { task: listed('task') } });
    const connection = fakeConnection(async () => { throw new CloudRpcError(RpcErrorCode.invalidParams, 'This device cannot delete that conversation'); });

    await expect(deleteCloudConversation('task', LINE, undefined, connection)).resolves.toBe('refused');

    expect(connection.calls().map(([method]) => method)).toEqual(['conversations.delete']);
    expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
  });

  it('keeps the conversation as one the server could not be reached for while the server is in maintenance', async () => {
    useCloudTaskStore.setState({ conversations: { task: listed('task') } });
    const connection = fakeConnection(async () => { throw new CloudRpcError(RpcErrorCode.maintenance, 'Server maintenance in progress'); });

    await expect(deleteCloudConversation('task', LINE, undefined, connection)).resolves.toBe('unreachable');

    // The request had no answer: the list settles it, and the server in maintenance does not read it either.
    expect(connection.calls().map(([method]) => method)).toEqual(['conversations.delete', 'conversations.list']);
    expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
  });

  it('counts a conversation the server does not hold as deleted', async () => {
    useCloudTaskStore.setState({ conversations: { task: listed('task') } });
    const connection = fakeConnection(async () => { throw new CloudRpcError(RpcErrorCode.notFound, 'Unknown conversation'); });

    await expect(deleteCloudConversation('task', LINE, undefined, connection)).resolves.toBe('deleted');
    expect(useCloudTaskStore.getState().conversations.task).toBeUndefined();
  });

  describe('waits that have an end', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      useCloudTaskStore.setState({ conversations: { task: listed('task') } });
    });

    it('reads the list once the answer has not come within its wait, and keeps a conversation the list still shows', async () => {
      const connection = fakeConnection((method) => (method === 'conversations.delete'
        ? new Promise(() => {})
        : Promise.resolve({ items: [{ id: 'task' }], deletedIds: [], deletedCursor: 0 })));
      const outcome = deleteCloudConversation('task', LINE, undefined, connection);
      await vi.advanceTimersByTimeAsync(DELETE_ANSWER_WAIT_MS - 1);
      expect(connection.calls().map(([method]) => method)).toEqual(['conversations.delete']);
      await vi.advanceTimersByTimeAsync(1);

      await expect(outcome).resolves.toBe('unreachable');
      expect(connection.calls().map(([method]) => method)).toEqual(['conversations.delete', 'conversations.list']);
      expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('deletes the conversation when the list read after that wait no longer shows it', async () => {
      const connection = fakeConnection((method) => (method === 'conversations.delete'
        ? new Promise(() => {})
        : Promise.resolve({ items: [], deletedIds: ['task'], deletedCursor: 1 })));
      const outcome = deleteCloudConversation('task', LINE, undefined, connection);
      await vi.advanceTimersByTimeAsync(DELETE_ANSWER_WAIT_MS);

      await expect(outcome).resolves.toBe('deleted');
      expect(useCloudTaskStore.getState().conversations.task).toBeUndefined();
    });

    it('keeps the conversation when neither the answer nor the list has come by the end of the whole wait', async () => {
      const connection = fakeConnection(() => new Promise(() => {}));
      const outcome = deleteCloudConversation('task', LINE, undefined, connection);
      await vi.advanceTimersByTimeAsync(DELETE_SETTLE_MS - 1);
      let settled = false;
      void outcome.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      await expect(outcome).resolves.toBe('unreachable');
      expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
      expect(connection.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('ends within the whole wait of the request when the clock of the computer is set back an hour meanwhile', async () => {
      const requestedAt = 1_800_000_000_000;
      vi.setSystemTime(requestedAt);
      const connection = fakeConnection(() => new Promise(() => {}));
      const outcome = deleteCloudConversation('task', LINE, undefined, connection);
      let settled = false;
      void outcome.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(1_000);
      vi.setSystemTime(requestedAt + 1_000 - 3_600_000);
      await vi.advanceTimersByTimeAsync(DELETE_SETTLE_MS - 1_000 - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(settled).toBe(true);
      await expect(outcome).resolves.toBe('unreachable');
      expect(connection.calls().map(([method]) => method)).toEqual(['conversations.delete', 'conversations.list']);
      expect(connection.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('counts the wait for the connection from the request, so a late loss of the connection leaves less of it', async () => {
      const connection = fakeConnection(() => new Promise(() => {}));
      let lose: (error: Error) => void = () => undefined;
      connection.call = vi.fn(() => new Promise((_resolve, reject) => { lose = reject; })) as never;
      const outcome = deleteCloudConversation('task', LINE, undefined, connection);
      await vi.advanceTimersByTimeAsync(DELETE_ANSWER_WAIT_MS - 1_000);
      connection.set({ status: 'offline' });
      lose(new CloudDisconnectedError());
      await vi.advanceTimersByTimeAsync(DELETE_SETTLE_MS - DELETE_ANSWER_WAIT_MS + 1_000 - 1);
      expect(connection.listeners.size).toBe(1);
      await vi.advanceTimersByTimeAsync(1);

      await expect(outcome).resolves.toBe('unreachable');
      expect(connection.listeners.size).toBe(0);
    });
  });

  describe('an error that is no loss of the connection', () => {
    beforeEach(() => { useCloudTaskStore.setState({ conversations: { task: listed('task') } }); });

    it('is thrown from the delete, and nothing is forgotten', async () => {
      const connection = fakeConnection(async () => { throw new TypeError('The answer does not match its schema'); });

      await expect(deleteCloudConversation('task', LINE, undefined, connection)).rejects.toThrow('The answer does not match its schema');
      expect(connection.calls().map(([method]) => method)).toEqual(['conversations.delete']);
      expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
    });

    it('is thrown from the list read after a delete without an answer', async () => {
      const connection = fakeConnection(async (method) => {
        if (method === 'conversations.delete') throw new CloudDisconnectedError();
        throw new TypeError('The list does not match its schema');
      });

      await expect(deleteCloudConversation('task', LINE, undefined, connection)).rejects.toThrow('The list does not match its schema');
      expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
    });

    it('keeps the conversation when the list read meets a refusal of the server', async () => {
      const connection = fakeConnection(async (method) => {
        if (method === 'conversations.delete') throw new CloudDisconnectedError();
        throw new CloudRpcError(RpcErrorCode.requestConflict, 'This clientRequestId was already used for a different request');
      });

      await expect(deleteCloudConversation('task', LINE, undefined, connection)).resolves.toBe('unreachable');
      expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
    });
  });

  describe('a request that was sent and got no answer', () => {
    /** The connection drops under the request; `items` is what the server lists once it is back. */
    function dropped(items: () => Promise<Array<{ id: string }>>) {
      const connection = fakeConnection(async (method) => {
        if (method === 'conversations.delete') {
          connection.set({ status: 'offline' });
          throw new CloudDisconnectedError();
        }
        return { items: await items(), deletedIds: [], deletedCursor: 0 };
      });
      return connection;
    }

    beforeEach(() => {
      vi.useFakeTimers();
      useCloudTaskStore.setState({ conversations: { task: listed('task') } });
    });

    it('deletes the conversation when the list read after the connection returns no longer shows it', async () => {
      const connection = dropped(async () => [{ id: 'other' }]);
      const outcome = deleteCloudConversation('task', LINE, undefined, connection);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(connection.calls().map(([method]) => method)).toEqual(['conversations.delete']);

      connection.set({ status: 'connected', revision: 2 });

      await expect(outcome).resolves.toBe('deleted');
      expect(connection.calls().map(([method]) => method)).toEqual(['conversations.delete', 'conversations.list']);
      expect(useCloudTaskStore.getState().conversations.task).toBeUndefined();
      expect(connection.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps the conversation when that list still shows it', async () => {
      const connection = dropped(async () => [{ id: 'task' }]);
      const outcome = deleteCloudConversation('task', LINE, undefined, connection);
      await vi.advanceTimersByTimeAsync(1_000);
      connection.set({ status: 'connected', revision: 2 });

      await expect(outcome).resolves.toBe('unreachable');
      expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
    });

    it('keeps the conversation when the connection does not return within the wait', async () => {
      const connection = dropped(async () => []);
      const outcome = deleteCloudConversation('task', LINE, undefined, connection);
      await vi.advanceTimersByTimeAsync(DELETE_SETTLE_MS - 1);
      expect(connection.listeners.size).toBe(1);
      await vi.advanceTimersByTimeAsync(1);

      await expect(outcome).resolves.toBe('unreachable');
      expect(connection.calls().map(([method]) => method)).toEqual(['conversations.delete']);
      expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
      expect(connection.listeners.size).toBe(0);
    });

    it('keeps the conversation when the list cannot be read', async () => {
      const connection = dropped(async () => { throw new CloudDisconnectedError(); });
      const outcome = deleteCloudConversation('task', LINE, undefined, connection);
      await vi.advanceTimersByTimeAsync(1_000);
      connection.set({ status: 'connected', revision: 2 });

      await expect(outcome).resolves.toBe('unreachable');
      expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
    });

    it('keeps the conversation at once when the computer is unpaired meanwhile', async () => {
      const connection = dropped(async () => []);
      const outcome = deleteCloudConversation('task', LINE, undefined, connection);
      await vi.advanceTimersByTimeAsync(1_000);
      connection.set({ status: 'unpaired', server: null });

      await expect(outcome).resolves.toBe('unreachable');
      expect(connection.calls().map(([method]) => method)).toEqual(['conversations.delete']);
      expect(connection.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('reads no list of another server the computer was paired with meanwhile', async () => {
      const connection = dropped(async () => []);
      const outcome = deleteCloudConversation('task', LINE, undefined, connection);
      await vi.advanceTimersByTimeAsync(1_000);
      connection.set({ status: 'connected', revision: 2, server: { ...SERVER, serverId: 'another' } });

      await expect(outcome).resolves.toBe('unreachable');
      expect(connection.calls().map(([method]) => method)).toEqual(['conversations.delete']);
      expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
    });
  });
});

describe('the requests a delete leaves on the connection', () => {
  const PAIRED = { ...SERVER, serverName: 'Server', serverEndpointId: 'e1' };
  const inFlight = (connection: CloudConnection) => (connection as unknown as { client: { pending: Map<number, unknown> } }).client.pending.size;

  it('withdraws the delete and the list read once their waits are over, so no request of it stays with the connection', async () => {
    vi.useFakeTimers();
    useCloudTaskStore.setState({ conversations: { task: listed('task') } });
    const server = scriptedServer(PAIRED);
    // The server receives every request and answers none.
    server.answerWith(() => undefined);
    const connection = scriptedConnection(PAIRED, server.transport);
    await connection.start();
    try {
      expect(connection.getSnapshot().status).toBe('connected');
      for (const round of [1, 2]) {
        const outcome = deleteCloudConversation('task', LINE, undefined, connection);
        await vi.advanceTimersByTimeAsync(DELETE_ANSWER_WAIT_MS);
        expect(server.sent('conversations.delete')).toHaveLength(round);
        expect(server.sent('conversations.list')).toHaveLength(round);
        // The delete has been given up; only the list read still waits.
        expect(inFlight(connection)).toBe(1);
        await vi.advanceTimersByTimeAsync(DELETE_SETTLE_MS - DELETE_ANSWER_WAIT_MS);
        await expect(outcome).resolves.toBe('unreachable');
        expect(inFlight(connection)).toBe(0);
      }
      expect(connection.getSnapshot().status).toBe('connected');
      expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
    } finally { connection.stop(); }
  });
});

describe('a delete under way', () => {
  beforeEach(() => { useCloudTaskStore.setState({ conversations: { task: listed('task') }, deletedHere: {} }); });

  it('is known as a delete of this computer from its request until what this computer does after it has ended', async () => {
    let confirm: (value: unknown) => void = () => undefined;
    const connection = fakeConnection(() => new Promise((resolve) => { confirm = resolve; }));
    const here = Promise.withResolvers<void>();
    const afterwards = vi.fn(() => here.promise);
    expect(deletedByThisComputer('task')).toBe(false);

    const outcome = deleteCloudConversation('task', LINE, afterwards, connection);
    expect(deletionUnderWay('task')).toBe(true);
    expect(deletedByThisComputer('task')).toBe(true);
    // A list read meanwhile, which no longer shows the conversation, leaves it known.
    useCloudTaskStore.getState().setConversations([], connection.getSnapshot());
    expect(deletedByThisComputer('task')).toBe(true);

    confirm({ ok: true });
    await vi.waitFor(() => expect(afterwards).toHaveBeenCalledTimes(1));
    expect(deletionUnderWay('task')).toBe(true);
    here.resolve();
    await expect(outcome).resolves.toBe('deleted');
    expect(deletionUnderWay('task')).toBe(false);
    // The run of the deleted conversation may still report its end: until the next list it stays known.
    expect(deletedByThisComputer('task')).toBe(true);
    useCloudTaskStore.getState().setConversations([], connection.getSnapshot());
    expect(deletedByThisComputer('task')).toBe(false);
  });

  it.each(['unreachable', 'refused'] as const)('is known no longer once it has ended as %s', async (ending) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const connection = fakeConnection(async (method) => {
      if (method === 'conversations.list') return { items: [{ id: 'task' }], deletedIds: [], deletedCursor: 0 };
      throw ending === 'refused' ? new CloudRpcError(RpcErrorCode.invalidParams, 'This device cannot delete that conversation') : new CloudDisconnectedError();
    });
    const afterwards = vi.fn(async () => undefined);

    await expect(deleteCloudConversation('task', LINE, afterwards, connection)).resolves.toBe(ending);

    expect(afterwards).not.toHaveBeenCalled();
    expect(deletionUnderWay('task')).toBe(false);
    expect(deletedByThisComputer('task')).toBe(false);
  });

  it('goes on as confirmed when a list of the paired server names the conversation deleted, and reads no list itself', async () => {
    vi.useFakeTimers();
    const connection = fakeConnection(() => new Promise(() => {}));
    const outcome = deleteCloudConversation('task', LINE, undefined, connection);
    await vi.advanceTimersByTimeAsync(1_000);
    // A list of another server, or one that names another conversation, ends nothing.
    expect(confirmDeletionUnderWay('task', 'another')).toBe(false);
    expect(confirmDeletionUnderWay('other', 'server')).toBe(false);

    expect(confirmDeletionUnderWay('task', 'server')).toBe(true);

    await expect(outcome).resolves.toBe('deleted');
    expect(connection.calls().map(([method]) => method)).toEqual(['conversations.delete']);
    expect(useCloudTaskStore.getState().conversations.task).toBeUndefined();
    expect(connection.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(confirmDeletionUnderWay('task', 'server')).toBe(false);
  });
});

describe('a delete under way that a list settles', () => {
  it('ends as deleted when a list named the conversation deleted, though its own request is refused', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    useCloudTaskStore.setState({ conversations: { task: listed('task') }, deletedHere: {} });
    // Another device deleted the conversation first; the server refuses this request for a record that is that device's.
    const connection = fakeConnection(async () => {
      expect(confirmDeletionUnderWay('task', 'server')).toBe(true);
      throw new CloudRpcError(RpcErrorCode.invalidParams, 'This device cannot delete that conversation');
    });
    const afterwards = vi.fn(async () => undefined);

    await expect(deleteCloudConversation('task', LINE, afterwards, connection)).resolves.toBe('deleted');

    expect(afterwards).toHaveBeenCalledTimes(1);
    expect(useCloudTaskStore.getState().conversations.task).toBeUndefined();
    expect(deletionUnderWay('task')).toBe(false);
  });

  it('gives a second call for the same conversation the outcome of the first, and runs only the first one\'s steps here', async () => {
    useCloudTaskStore.setState({ conversations: { task: listed('task') }, deletedHere: {} });
    let confirm: (value: unknown) => void = () => undefined;
    const connection = fakeConnection(() => new Promise((resolve) => { confirm = resolve; }));
    const first = vi.fn(async () => undefined);
    const second = vi.fn(async () => undefined);

    const outcomes = [deleteCloudConversation('task', LINE, first, connection), deleteCloudConversation('task', LINE, second, connection)];
    confirm({ ok: true });

    await expect(Promise.all(outcomes)).resolves.toEqual(['deleted', 'deleted']);
    expect(connection.calls().map(([method]) => method)).toEqual(['conversations.delete']);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });
});

describe('deleteCopyOfDeleted', () => {
  /** The copy `copy` of the server's conversation `copy`, as a list read by `office` under `epoch-1` named it gone. */
  const COPY = { localId: 'copy', cloudId: 'copy', serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1' };
  /** The pairing and the server's `dataEpoch` as the delete reads them, both of which can change. */
  function pairing() {
    let server: PairedServer = SERVER;
    let dataEpoch = 'epoch-1';
    return {
      getSnapshot: () => ({ status: 'connected' as const, server, revision: 1 }),
      connectionClock: () => ({ hello: { dataEpoch }, correction: 0 }) as never,
      pair(next: PairedServer) { server = next; },
      restore(next: string) { dataEpoch = next; },
    };
  }
  let stops: string[];
  /** The main process answers each stop with `answer`. */
  function mainProcess(answer: () => Promise<null> = async () => null) {
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd !== 'background_command_stop_conversation') return null;
      stops.push((args as { conversationId: string }).conversationId);
      return answer();
    });
  }
  const failureNotices = () => useToastStore.getState().toasts.filter((toast) => toast.title === getI18n().sidebar.deleteConversationFailed);
  /** The copy as the sidebar shows it, joined to the server's cloud task. */
  function shownCopy(entry = meta('copy', true)) {
    useChatStore.setState({ conversationIndex: { copy: entry } });
    disk.entries = { copy: entry };
    useCloudTaskStore.setState({ links: { copy: { cloudId: 'copy', serverId: 'server' } } });
    useHandoffStore.setState({ conversations: { copy: 'cloud' } });
  }
  beforeEach(() => {
    stops = [];
    disk.entries = {};
    disk.unreadable = false;
    disk.removeFails = false;
    disk.strictDeletes = [];
    disk.flushed = Promise.resolve();
    useToastStore.setState({ toasts: [] });
    mainProcess();
  });
  afterEach(() => {
    vi.mocked(invoke).mockReset();
    useToastStore.setState({ toasts: [] });
  });

  it('stops the background commands, deletes the files and the entry, and only then takes the copy out of the cloud', async () => {
    shownCopy();
    const flush = Promise.withResolvers<void>();
    disk.flushed = flush.promise;
    let settled = false;
    const outcome = deleteCopyOfDeleted(COPY, pairing()).then((value) => { settled = true; return value; });

    await vi.waitFor(() => expect(disk.entries).toEqual({}));
    expect(stops).toEqual(['copy']);
    expect(disk.strictDeletes).toEqual(['copy']);
    expect(useChatStore.getState().conversationIndex.copy).toBeUndefined();
    // The index without the copy is not on disk yet: the copy is still the server's cloud task here.
    expect(useHandoffStore.getState().conversations.copy).toBe('cloud');
    expect(settled).toBe(false);

    flush.resolve();
    await expect(outcome).resolves.toBe(true);
    expect(useHandoffStore.getState().conversations.copy).toBeUndefined();
  });

  it('keeps the copy, its record and its cloud task, with a notice, when its files cannot be deleted', async () => {
    shownCopy();
    disk.removeFails = true;

    await expect(deleteCopyOfDeleted(COPY, pairing())).resolves.toBe(false);

    expect(stops).toEqual(['copy']);
    expect(useChatStore.getState().conversationIndex.copy).toBeDefined();
    expect(disk.entries.copy).toBeDefined();
    expect(useCloudTaskStore.getState().links.copy).toEqual({ cloudId: 'copy', serverId: 'server' });
    expect(useHandoffStore.getState().conversations.copy).toBe('cloud');
    expect(failureNotices()).toHaveLength(1);
  });

  it.each([
    ['one it took back', { readOnly: false }],
    ['one it imported', { readOnly: true, importedFrom: { schemaVersion: 1, importedAt: 1 } }],
  ])('keeps a conversation this computer writes (%s) whose entry is only on disk, and stops none of its commands', async (_kind, entry) => {
    disk.entries = { copy: { id: 'copy', ...entry } };

    await expect(deleteCopyOfDeleted(COPY, pairing())).resolves.toBe(true);

    expect(stops).toEqual([]);
    expect(disk.strictDeletes).toEqual([]);
    expect(disk.entries.copy).toBeDefined();
  });

  it('stops none of the commands of a conversation this computer writes that the sidebar shows', async () => {
    shownCopy(meta('copy'));

    await expect(deleteCopyOfDeleted(COPY, pairing())).resolves.toBe(true);

    expect(stops).toEqual([]);
    expect(useChatStore.getState().conversationIndex.copy).toEqual(meta('copy'));
  });

  it('keeps a copy whose entry on disk this computer writes by the time its background commands have stopped', async () => {
    disk.entries = { copy: meta('copy', true) };
    useHandoffStore.setState({ conversations: { copy: 'cloud' } });
    mainProcess(async () => {
      // The conversation was moved back to this computer while the commands were stopped.
      disk.entries = { copy: meta('copy') };
      return null;
    });

    await expect(deleteCopyOfDeleted(COPY, pairing())).resolves.toBe(true);

    expect(stops).toEqual(['copy']);
    expect(disk.strictDeletes).toEqual([]);
    expect(disk.entries.copy).toEqual(meta('copy'));
    // Nothing of it was deleted, nor taken out of the place this computer records for it.
    expect(useHandoffStore.getState().conversations.copy).toBe('cloud');
  });

  it('stops and deletes a copy the sidebar does not show while the index on disk cannot be read', async () => {
    disk.unreadable = true;
    useHandoffStore.setState({ conversations: { copy: 'cloud' } });

    await expect(deleteCopyOfDeleted(COPY, pairing())).resolves.toBe(true);

    expect(stops).toEqual(['copy']);
    expect(disk.strictDeletes).toEqual(['copy']);
    expect(useHandoffStore.getState().conversations.copy).toBeUndefined();
  });

  it('only takes a copy that is in no index out of the cloud, with no stop', async () => {
    useHandoffStore.setState({ conversations: { copy: 'cloud' } });

    await expect(deleteCopyOfDeleted(COPY, pairing())).resolves.toBe(true);

    expect(stops).toEqual([]);
    expect(disk.strictDeletes).toEqual([]);
    expect(useHandoffStore.getState().conversations.copy).toBeUndefined();
  });

  it.each([
    ['this computer is paired again with the same server as another device', (link: ReturnType<typeof pairing>) => link.pair({ ...SERVER, deviceId: 'office-2' })],
    ['the server restored a backup', (link: ReturnType<typeof pairing>) => link.restore('epoch-2')],
  ])('keeps the copy when %s while its background commands are stopped', async (_change, change) => {
    shownCopy();
    const link = pairing();
    mainProcess(async () => { change(link); return null; });

    await expect(deleteCopyOfDeleted(COPY, link)).resolves.toBe(false);

    expect(stops).toEqual(['copy']);
    expect(disk.strictDeletes).toEqual([]);
    expect(useChatStore.getState().conversationIndex.copy).toBeDefined();
    expect(useHandoffStore.getState().conversations.copy).toBe('cloud');
  });

  it.each([
    ['another device', { ...COPY, deviceId: 'office-2' }],
    ['another dataEpoch', { ...COPY, dataEpoch: 'epoch-0' }],
    ['no dataEpoch', { ...COPY, dataEpoch: undefined }],
  ])('stops nothing of a copy learnt of under %s than the current one', async (_learnt, copy) => {
    shownCopy();

    await expect(deleteCopyOfDeleted(copy, pairing())).resolves.toBe(false);

    expect(stops).toEqual([]);
    expect(useChatStore.getState().conversationIndex.copy).toBeDefined();
  });

  it('tells once that a copy cannot be deleted, until it is deleted or this computer is paired anew', async () => {
    shownCopy();
    const link = pairing();
    let fails = true;
    mainProcess(async () => {
      if (fails) throw new Error('The main process did not stop the commands');
      return null;
    });
    const attempt = async (expected: number, copy = COPY) => {
      useToastStore.setState({ toasts: [] });
      await expect(deleteCopyOfDeleted(copy, link)).resolves.toBe(false);
      expect(failureNotices()).toHaveLength(expected);
    };

    await attempt(1);
    await attempt(0);
    await attempt(0);
    // Deleted once, the same copy id tells again when it later cannot be deleted.
    fails = false;
    await expect(deleteCopyOfDeleted(COPY, link)).resolves.toBe(true);
    shownCopy();
    fails = true;
    await attempt(1);
    await attempt(0);
    // Paired anew, as another device: the notice shows again, once.
    link.pair({ ...SERVER, deviceId: 'office-2' });
    await attempt(1, { ...COPY, deviceId: 'office-2' });
    await attempt(0, { ...COPY, deviceId: 'office-2' });
  });
});

describe('serverConversationInCloud', () => {
  const connection = fakeConnection(async () => ({ ok: true }));
  const inCloud = (cloudId: string, link: Pick<typeof connection, 'getSnapshot'> = connection) => serverConversationInCloud(cloudId, placeRecords(link));

  it('holds for a conversation the server lists in the cloud, and for none it lists on a computer or not at all', () => {
    useCloudTaskStore.setState({ conversations: { remote: listed('remote'), elsewhere: listed('elsewhere', { location: 'device', deviceId: 'laptop' }) } });
    expect(inCloud('remote')).toBe(true);
    expect(inCloud('elsewhere')).toBe(false);
    expect(inCloud('absent')).toBe(false);
  });

  it('holds no longer once this computer has moved the conversation back, though the list read before still shows it in the cloud', () => {
    useChatStore.setState({ conversationIndex: { shared: meta('shared'), local: meta('local') } });
    useCloudTaskStore.setState({ conversations: { shared: listed('shared'), task: listed('task') } });
    // `shared` was handed to the cloud and is back; `local` showed the cloud task `task` and is back.
    useHandoffStore.setState({
      conversations: { shared: 'device', local: 'device' },
      serverConversations: { local: { serverId: 'server', conversationId: 'task' } },
    });
    expect(inCloud('shared')).toBe(false);
    expect(inCloud('task')).toBe(false);
  });

  it('holds no longer once the server has confirmed the move back, while this computer still installs the conversation', () => {
    useChatStore.setState({ conversationIndex: { shared: meta('shared', true) } });
    useCloudTaskStore.setState({ conversations: { shared: listed('shared') } });
    useHandoffStore.setState({ conversations: { shared: 'writingBack' }, moveBacks: { shared: { opId: 'move' } } });
    expect(inCloud('shared')).toBe(true);
    useHandoffStore.setState({ moveBacks: { shared: { opId: 'move', completed: true } } });
    expect(inCloud('shared')).toBe(false);
  });

  it('holds for nothing a list of another server shows, and for nothing while no server is paired', () => {
    useCloudTaskStore.setState({ conversations: { remote: listed('remote', { serverId: 'another' }) } });
    expect(inCloud('remote')).toBe(false);
    useCloudTaskStore.setState({ conversations: { remote: listed('remote') } });
    const unpaired = fakeConnection(async () => ({ ok: true }));
    unpaired.set({ status: 'unpaired', server: null });
    expect(inCloud('remote', unpaired)).toBe(false);
  });
});

describe('cloudConversationShownBy', () => {
  const connection = fakeConnection(async () => ({ ok: true }));
  const task = { cloudId: 'task', serverId: 'server' };

  it('names the cloud task a conversation of this computer shows', () => {
    useChatStore.setState({ conversationIndex: { local: meta('local') } });
    useCloudTaskStore.setState({ links: { local: task }, conversations: { task: listed('task') } });
    expect(cloudConversationShownBy('local', connection)).toBe('task');
    expect(localConversationShowing('task', connection)).toBe('local');
  });

  it('names a conversation created elsewhere by the id both sides share', () => {
    useChatStore.setState({ conversationIndex: { shared: meta('shared', true) } });
    useCloudTaskStore.setState({ conversations: { shared: listed('shared') } });
    expect(cloudConversationShownBy('shared', connection)).toBe('shared');
    expect(localConversationShowing('shared', connection)).toBe('shared');
  });

  it('names nothing for a conversation that is on this computer or on another one', () => {
    useChatStore.setState({ conversationIndex: { here: meta('here'), copy: meta('copy', true), moved: meta('moved') } });
    useCloudTaskStore.setState({
      links: { moved: task },
      conversations: { copy: listed('copy', { location: 'device', deviceId: 'laptop' }), task: listed('task', { location: 'device', deviceId: 'laptop' }) },
    });
    for (const id of ['here', 'copy', 'moved']) expect(cloudConversationShownBy(id, connection)).toBeUndefined();
    expect(localConversationShowing('task', connection)).toBeUndefined();
    expect(localConversationShowing('absent', connection)).toBeUndefined();
  });

  it('names nothing while no server is paired', () => {
    useChatStore.setState({ conversationIndex: { local: meta('local') } });
    useCloudTaskStore.setState({ links: { local: task }, conversations: { task: listed('task') } });
    const unpaired = fakeConnection(async () => ({ ok: true }));
    unpaired.set({ status: 'unpaired', server: null });
    expect(cloudConversationShownBy('local', unpaired)).toBeUndefined();
    expect(localConversationShowing('task', unpaired)).toBeUndefined();
  });

  it('names nothing for the cloud task of a server this computer is no longer paired with, though the paired server has a conversation of that id', () => {
    useChatStore.setState({ conversationIndex: { local: meta('local', true) } });
    useCloudTaskStore.setState({ links: { local: { cloudId: 'task', serverId: 'former' } }, conversations: { task: listed('task') } });
    expect(cloudConversationShownBy('local', connection)).toBeUndefined();
    expect(localConversationShowing('task', connection)).toBeUndefined();
  });

  it('names the conversation whose move to the cloud this computer has sent to the paired server and not heard back about', () => {
    const move = { opId: 'move', serverId: 'server', deviceId: 'office', conversationId: 'moving', asked: true } as const;
    useChatStore.setState({ conversationIndex: { moving: meta('moving'), named: meta('named'), elsewhere: meta('elsewhere'), unsent: meta('unsent'), waiting: meta('waiting') } });
    useHandoffStore.setState({
      conversations: { moving: 'uploading', named: 'uploading', elsewhere: 'uploading', unsent: 'uploading', waiting: 'waitingForCloudBoundary' },
      handOvers: {
        moving: move, named: { ...move, conversationId: 'task' }, elsewhere: { ...move, serverId: 'another' },
        unsent: { opId: 'unsent', serverId: 'server', deviceId: 'office', conversationId: 'unsent' },
      },
      serverConversations: { named: { serverId: 'server', conversationId: 'task' } },
    });
    expect(cloudConversationShownBy('moving', connection)).toBe('moving');
    expect(cloudConversationShownBy('named', connection)).toBe('task');
    // A move sent to another server, and one that has sent nothing yet, are conversations of this computer.
    expect(cloudConversationShownBy('elsewhere', connection)).toBeUndefined();
    expect(cloudConversationShownBy('unsent', connection)).toBeUndefined();
    expect(cloudConversationShownBy('waiting', connection)).toBeUndefined();
  });
});
