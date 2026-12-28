// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getI18n } from '@/i18n';
import { events, methods, RpcErrorCode } from '@abu/protocol';
import type { CloudConnection, CloudSnapshot } from './connection';
import { CloudDataChangedError, CloudDisconnectedError, CloudRpcError, type CloudEvent } from './client';
import { lineOf, sameLine, type DataLine } from './dataLine';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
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
import { CloudHostError } from './bridge';
import { NO_RECORDS } from '@/test/recordlessShell';
import {
  cloudSendFailureReason,
  joinConversation,
  pickAndWriteBackMissingFolder,
  readLocalOnlyConnectors,
  sendFailure,
  startCloudTaskWatch,
  writeBackToConversation,
} from './cloudTaskRuntime';

const SERVER = { deviceId: 'd1', serverId: 's1', serverName: 'srv', serverEndpointId: 'e1' };
const SHA = (letter: string) => letter.repeat(64);

function emptyStore() {
  useCloudTaskStore.setState({
    links: {}, writeBackTurns: {}, conversations: {}, goals: {}, sends: {}, needsFolder: {}, resultFiles: {}, cloudFolders: [],
    listedUnder: undefined, followUps: {},
  });
}

/** The main process's side of `abu:cloud`, answering each action from `answers`; it keeps no record. */
function installHost(answers: Record<string, (request: Record<string, unknown>) => unknown>) {
  const host = vi.fn(async (action: string, request: Record<string, unknown> = {}) => {
    const answer = answers[action] ?? NO_RECORDS[action];
    if (!answer) throw new Error(`unexpected host action ${action}`);
    return { ok: true, value: await answer(request) };
  });
  (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: host };
  return host;
}

/** A list the server gives names the deleted conversations as well; an answer here that names none stands for an empty list of them. */
const withDeleted = (method: string, reply: unknown) => method === 'conversations.list' && reply ? { deletedIds: [], ...reply } : reply;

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
      sameLine(line, lineOf(connection.getSnapshot())!) ? connection.call(method, params).then((reply: unknown) => withDeleted(method, reply))
        : Promise.reject(new CloudDataChangedError()) }),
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

  describe('sendFailure', () => {
    it.each([
      ['a lost connection', new CloudDisconnectedError(), 'offline'],
      ['maintenance', new CloudRpcError(RpcErrorCode.maintenance, 'Server maintenance in progress'), 'offline'],
      ['a password or key file', new CloudHostError('excluded', 'This file is never sent to the cloud'), 'excluded'],
      ['a file changed after it was read', new CloudHostError('sourceChanged', 'a.txt changed after it was read'), 'sourceChanged'],
      ['too many other uploads', new CloudRpcError(RpcErrorCode.tooManyUploads, 'Too many uploads'), 'tooManyUploads'],
      ['a name held in another spelling', new CloudRpcError(RpcErrorCode.nameTakenBySpelling, 'one name on some computers'), 'nameConflict'],
      ['a folder that holds the name', new CloudRpcError(RpcErrorCode.nameTakenByFolder, 'photo.png is a folder'), 'nameTakenByFolder'],
      ['a file that holds the name of a folder', new CloudRpcError(RpcErrorCode.nameTakenByFile, 'not inside a folder'), 'nameTakenByFile'],
    ])('names %s', (_case, error, kind) => {
      expect(sendFailure(error)).toEqual({ kind });
    });

    it('names a failure the person cannot act on in plain words, and keeps the words the app gave a failure', () => {
      const t = getI18n();
      const failure = sendFailure(new CloudRpcError(RpcErrorCode.internalError, 'Workspace table locked'));
      expect(failure).toEqual({ kind: 'other' });
      expect(cloudSendFailureReason(t, failure)).toBe(t.cloud.failedUnexpected);
      const full = sendFailure(new CloudRpcError(RpcErrorCode.diskFull, t.diagnostic.errMap.permDiskFull));
      expect(cloudSendFailureReason(t, full)).toBe(t.diagnostic.errMap.permDiskFull);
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

  describe('startCloudTaskWatch', () => {
    it('deletes the read-only copies of this computer whose cloud task the server lists as deleted, and no conversation this computer writes', async () => {
      vi.useFakeTimers({ now: 1000 });
      vi.mocked(invoke).mockResolvedValue(null);
      installHost({ 'writeBack.list': () => [] });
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
        installHost({ 'writeBack.list': () => [] });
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
        installHost({ 'writeBack.list': () => [] });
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
      installHost({ 'writeBack.list': () => [] });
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
      installHost({ 'writeBack.list': async () => {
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
      installHost({ 'writeBack.list': () => [] });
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
      installHost({ 'writeBack.list': () => [] });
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
        emit({ type: 'run.state', seq: 3, conversationId: 'c', payload: { conversationId: 'c', state: 'running', activeInputId: 'm' } });
        expect(useCloudTaskStore.getState().conversations.c).toMatchObject({ proposal: undefined, activeInputId: 'm' });
      } finally {
        stop();
        vi.useRealTimers();
      }
    });

    it('gives the copy of a cloud conversation the name another computer changed, and leaves one this computer writes alone', async () => {
      vi.useFakeTimers({ now: 1000 });
      installHost({ 'writeBack.list': () => [] });
      let title = 'Report';
      const of = (id: string) => ({ id, title, location: 'cloud', locationCurrent: true, status: 'finished', updatedAt: 1 });
      const { connection, emit } = fakeConnection(async method => method === 'cloudFolders.list' ? { items: [] }
        : { items: [of('copy'), of('own')], deletedIds: [], deletedCursor: 0 });
      const entry = (id: string) => ({ id, title: 'Report', createdAt: 1, updatedAt: 1, messageCount: 1, lastUserMessageAt: 1 });
      useChatStore.setState({ conversationIndex: { copy: { ...entry('copy'), readOnly: true }, own: entry('own') } });
      const { serverId } = connection.getSnapshot().server!;
      useCloudTaskStore.setState({ links: { copy: { cloudId: 'copy', serverId }, own: { cloudId: 'own', serverId } } });
      const stop = startCloudTaskWatch(connection);
      try {
        await vi.advanceTimersByTimeAsync(0);
        title = 'Weekly report';
        emit({ type: 'conversation.mirrorChanged', seq: 1, conversationId: 'copy', payload: { conversationId: 'copy', receivedLines: 0 } });
        await vi.advanceTimersByTimeAsync(0);
        const { copy, own } = useChatStore.getState().conversationIndex;
        expect([copy.title, own.title]).toEqual(['Weekly report', 'Report']);
      } finally {
        stop();
        vi.useRealTimers();
      }
    });

    it('keeps the reason a failed run.state names until the conversation runs again', async () => {
      vi.useFakeTimers({ now: 1000 });
      installHost({ 'writeBack.list': () => [] });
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
      installHost({ 'writeBack.list': () => [] });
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
        installHost({ 'writeBack.list': () => [] });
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
      installHost({ 'writeBack.list': () => [] });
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
      installHost({ 'writeBack.list': () => [] });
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
      installHost({ 'writeBack.list': () => [] });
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
      installHost({ 'writeBack.list': () => [] });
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
      installHost({ 'writeBack.list': () => [] });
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
      useCloudTaskStore.getState().link('local-1', 'cloud-1', 's1');
      installHost({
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
      installHost({ 'writeBack.list': () => [] });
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
      installHost({ 'writeBack.list': () => [] });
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
      installHost({ 'writeBack.list': () => [] });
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
      installHost({ 'writeBack.list': () => [] });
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
      installHost({ 'writeBack.list': () => [] });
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

    it('writes no results into a folder whose files are still to go back, and writes them after that', async () => {
      useCloudTaskStore.getState().link('local-1', 'cloud-1', 's1');
      const files = [{ path: 'a.md', now: { kind: 'absent' }, target: { kind: 'absent' } }];
      let records: object[] = [{ subject: 'cloud-1', ownFiles: { files } }, { subject: 'cloud-2', ownFiles: { files: [] } }];
      installHost({
        'operations.list': () => records,
        'writeBack.list': () => [], 'writeBack.folder': () => null, 'writeBack.save': () => null, 'writeBack.forget': () => null,
        'writeBack.inspect': () => ({ rootExists: true, rootIdentity: { device: '1', inode: '2' }, files: {} }),
      });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return { items: ['cloud-1', 'cloud-2'].map((id) => ({
            id, title: id, location: 'cloud', status: 'finished', updatedAt: 1, workspaceKind: 'upload', origin: { deviceId: 'd1', path: `/work/${id}` }, writeBackPending: true,
          })) };
        }
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'results.changes') return { revision: 1, runId: 'run-1', runIds: ['run-1'], changes: [], excluded: [] };
        if (method === 'results.applied') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
      const written = () => vi.mocked(connection.call).mock.calls.filter(([method]) => method === 'results.applied')
        .map(([, params]) => (params as { conversationId: string }).conversationId);
      const { recorder } = recordingRecorder();
      const stop = startCloudTaskWatch(connection, recorder);
      await vi.waitFor(() => expect(written()).toEqual(['cloud-2']));
      await expect(writeBackToConversation(connection, 'cloud-1', '/work/cloud-1', recorder)).resolves.toBeNull();

      records = [];
      await expect(writeBackToConversation(connection, 'cloud-1', '/work/cloud-1', recorder)).resolves.toMatchObject({ status: 'done', runIds: ['run-1'] });
      expect(written()).toEqual(['cloud-2', 'cloud-1']);
      stop();
    });

    it('writes the results of one conversation one after the other', async () => {
      installHost({
        'operations.list': () => [], 'writeBack.list': () => [], 'writeBack.save': () => null, 'writeBack.forget': () => null,
        'writeBack.inspect': () => ({ rootExists: true, rootIdentity: { device: '1', inode: '2' }, files: {} }),
      });
      const first = Promise.withResolvers<void>();
      const asked: string[] = [];
      const { connection } = fakeConnection(async (method) => {
        asked.push(method);
        if (method === 'results.applied') return { ok: true };
        if (asked.length === 1) await first.promise;
        return { revision: 1, runIds: [], changes: [], excluded: [] };
      });
      const { recorder } = recordingRecorder();
      const writes = [1, 2].map(() => writeBackToConversation(connection, 'cloud-1', '/work', recorder));
      await vi.waitFor(() => expect(asked).toEqual(['results.changes']));
      first.reject(new CloudDisconnectedError());
      await expect(writes[0]).rejects.toThrow(CloudDisconnectedError);
      await expect(writes[1]).resolves.toMatchObject({ status: 'done' });
      expect(asked).toEqual(['results.changes', 'results.changes', 'results.applied']);
    });

    it.each(['finished', 'stopped', 'failed'])('writes the files of a run that ended %s into the folder at once', async (state) => {
      useCloudTaskStore.getState().link('local-1', 'cloud-1', 's1');
      installHost({
        'operations.list': () => [], 'writeBack.list': () => [], 'writeBack.folder': () => null,
        'writeBack.save': () => null, 'writeBack.forget': () => null,
        'writeBack.inspect': () => ({ rootExists: true, rootIdentity: { device: '1', inode: '2' }, files: {} }),
      });
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return {
            items: [{
              id: 'cloud-1', title: '云端任务', location: 'cloud', status: 'running', updatedAt: 1,
              workspaceKind: 'upload', origin: { deviceId: 'd1', path: '/Users/demo/reports' }, writeBackPending: false,
            }],
          };
        }
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'results.changes') return { revision: 1, runIds: ['run-1'], changes: [], excluded: [] };
        if (method === 'results.applied') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(useCloudTaskStore.getState().conversations['cloud-1']?.status).toBe('running'));
      const asked = () => vi.mocked(connection.call).mock.calls.filter(([method]) => method === 'results.changes').length;
      expect(asked()).toBe(0);
      emit({ seq: 2, type: 'run.state', conversationId: 'cloud-1', payload: { conversationId: 'cloud-1', runId: 'run-1', state } });
      await vi.waitFor(() => expect(asked()).toBe(1));
      stop();
    });

    it('writes back a finished task as a turn of the local conversation', async () => {
      useCloudTaskStore.getState().link('local-1', 'cloud-1', 's1');
      const saved: unknown[] = [];
      const host = installHost({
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
      installHost({ 'writeBack.list': () => { done.resolve(); return []; } });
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
      installHost({ 'writeBack.list': () => [] });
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

    it('lists what a task changed in the folder of another computer, without the attachments, and writes nothing back here', async () => {
      useCloudTaskStore.getState().link('local-4', 'cloud-4', 's1');
      installHost({ 'writeBack.list': () => [] });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return { items: [{ id: 'cloud-4', title: 'Trip', location: 'cloud', status: 'finished', updatedAt: 1, workspaceKind: 'upload',
            origin: { deviceId: 'd2', path: '/Users/laptop/trip' }, writeBackPending: true }] };
        }
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'results.files') {
          return { files: [
            { path: '.abu-attachments/m1/map.png', size: 9, sha256: SHA('b'), executable: false },
            { path: 'plan.md', size: 12, sha256: SHA('c'), executable: false },
          ] };
        }
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(useCloudTaskStore.getState().resultFiles['local-4'])
        .toEqual([{ path: 'plan.md', size: 12, sha256: SHA('c'), executable: false }]));
      expect(vi.mocked(connection.call).mock.calls.map(([method]) => method)).not.toContain('results.changes');
      stop();
    });

    it('lists the result files of the other tasks, and goes on with the write-backs, when the results of one cannot be read', async () => {
      useCloudTaskStore.getState().link('local-1', 'cloud-1', 's1');
      useCloudTaskStore.getState().link('local-2', 'cloud-2', 's1');
      const writeBacksRead = Promise.withResolvers<void>();
      installHost({ 'writeBack.list': () => { writeBacksRead.resolve(); return []; } });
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

    it.each([undefined, 0])('shows a new task by its place in the queue (%s)', (queuePosition) => {
      joinConversation('local-1', 'cloud-1', 's1', queuePosition, undefined);
      expect(useCloudTaskStore.getState().links['local-1']).toEqual({ cloudId: 'cloud-1', serverId: 's1' });
      expect(useCloudTaskStore.getState().conversations['cloud-1']).toMatchObject(queuePosition === undefined
        ? { status: 'running' } : { status: 'queued', queuePosition: 0 });
    });

    it('keeps the failure the list reported when a conversation joins its task after that', async () => {
      installHost({ 'writeBack.list': () => [] });
      const { connection } = fakeConnection(async (method) => {
        if (method === 'conversations.list') {
          return { items: [{ id: 'cloud-1', title: 'Report', location: 'cloud', locationCurrent: true, status: 'failed', updatedAt: 2, reason: 'environmentLost' }],
            deletedIds: [], deletedCursor: 0 };
        }
        if (method === 'cloudFolders.list') return { items: [] };
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await vi.waitFor(() => expect(useCloudTaskStore.getState().conversations['cloud-1']).toBeDefined());
      joinConversation('local-1', 'cloud-1', 's1', 0, undefined);
      expect(useCloudTaskStore.getState().conversations['cloud-1']).toMatchObject({ status: 'failed', reason: 'environmentLost' });
      expect(useCloudTaskStore.getState().conversations['cloud-1'].queuePosition).toBeUndefined();
      stop();
    });

    it.each([
      ['paused', true],
      ['cleared', false],
    ] as const)('keeps a goal another computer %s while the reply to the creation of its task was on its way', async (_case, kept) => {
      useToastStore.setState({ toasts: [] });
      const state = {
        id: 'goal-1', revision: 1, objective: '整理报表', phase: 'active' as const, maxRounds: 256, roundsStarted: 0,
        consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 1,
      };
      const created = { state, activation: { goalId: 'goal-1', armed: true, armedAt: 1, armedRevision: 1 } };
      const later = kept
        ? { state: { ...state, revision: 2, phase: 'paused' as const }, activation: { goalId: 'goal-1', armed: false, disarmReason: 'inactive' as const } }
        : null;
      const listed = Promise.withResolvers<void>();
      installHost({ 'writeBack.list': () => { listed.resolve(); return []; } });
      const { connection, emit } = fakeConnection(async (method) => {
        if (method === 'conversations.list') return { items: [], deletedIds: [], deletedCursor: 0 };
        if (method === 'cloudFolders.list') return { items: [] };
        throw new Error(`unexpected ${method}`);
      });

      const stop = startCloudTaskWatch(connection, recordingRecorder().recorder);
      await listed.promise;
      // The change of the other computer arrives after the server created the task and before this computer has read its reply.
      emit({ seq: 5, type: 'goal.changed', conversationId: 'cloud-1', payload: { conversationId: 'cloud-1', goal: later } });
      joinConversation('local-1', 'cloud-1', 's1', 0, created);
      expect(useCloudTaskStore.getState().links['local-1']).toEqual({ cloudId: 'cloud-1', serverId: 's1' });
      expect(useCloudTaskStore.getState().goals['cloud-1']).toEqual(later ?? undefined);
      // A goal that is gone is not announced as created.
      expect(useToastStore.getState().toasts).toHaveLength(kept ? 1 : 0);
      stop();
    });

  });
});
