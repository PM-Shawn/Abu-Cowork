import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { newOperation, uuid } from '@/test/cloudOperations';
import { operationDesk } from '@/test/operationDesk';
import type { PairedServer } from './client';
import type { CloudSnapshot } from './connection';
import {
  cloudConversationShownBy, deleteCopyOfDeleted, deletedByThisComputer, localConversationShowing, placeRecords, serverConversationInCloud, showDeletions,
} from './conversationDeletion';
import type { DataLine } from './dataLine';
import { useHandoffStore } from './handoffStore';
import { operationsChanged } from './operationRounds';
import type { Operation } from './operations';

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
/** The server data the conversations are shown from. */
const LINE: DataLine = { serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1' };
const listed = (id: string, patch: Partial<CloudConversationState> = {}): CloudConversationState =>
  ({ id, title: id, location: 'cloud', status: 'finished', updatedAt: 1, serverId: 'server', ...patch });
const meta = (id: string, readOnly = false) => ({ id, title: id, createdAt: 1, updatedAt: 1, messageCount: 1, ...(readOnly ? { readOnly } : {}) });
const connectedTo = (patch: Partial<CloudSnapshot> = {}) => ({
  getSnapshot: (): CloudSnapshot => ({ status: 'connected', server: SERVER, revision: 1, dataEpoch: 'epoch-1', ...patch }),
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null, loadFailures: {} });
  useCloudTaskStore.setState({ links: {}, conversations: {}, goals: {}, sends: {}, uploadRequests: {}, deletions: {}, deletedHere: {} });
  useHandoffStore.setState({ conversations: {}, moveBacks: {}, handOvers: {}, epochs: {}, sent: {}, serverConversations: {} });
});

afterEach(() => { vi.restoreAllMocks(); });

describe('the deletes on record', () => {
  const deletion = (more: object = {}) => ({ ...newOperation('deleteConversation', 1, { conversation: 'task' }), subject: 'task', ...more }) as unknown as Operation;

  it('are shown with whether their request has left', () => {
    showDeletions([deletion()]);
    expect(useCloudTaskStore.getState().deletions).toEqual({ task: { opId: uuid(101), asked: false } });
    showDeletions([deletion({ askedAt: 1 })]);
    expect(useCloudTaskStore.getState().deletions).toEqual({ task: { opId: uuid(101), asked: true } });
  });

  it('are deletes of this computer until a list has been read after their end', () => {
    showDeletions([deletion()]);
    expect(deletedByThisComputer('task')).toBe(true);
    expect(deletedByThisComputer('other')).toBe(false);
    useCloudTaskStore.getState().forgetConversation('task', { deletedHere: true });
    showDeletions([]);
    expect(deletedByThisComputer('task')).toBe(true);
    useCloudTaskStore.getState().setConversations([], connectedTo().getSnapshot());
    expect(deletedByThisComputer('task')).toBe(false);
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
  let desk: ReturnType<typeof operationDesk>;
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
    desk = operationDesk(LINE);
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

  it('leaves the copy to what is on record for the conversation, and looks at it again after that', async () => {
    shownCopy();
    const [op] = desk.open({ ...newOperation('deleteConversation', 1, { conversation: 'copy' }), line: LINE });

    await expect(deleteCopyOfDeleted(COPY, pairing())).resolves.toBe(false);
    operationsChanged();
    await vi.waitFor(() => expect(desk.list()).toHaveLength(1));
    expect(stops).toEqual([]);
    expect(disk.entries.copy).toBeDefined();

    expect(desk.act('operations.withdraw', { opId: op.opId })).toBe(true);
    operationsChanged();
    await vi.waitFor(() => expect(disk.entries.copy).toBeUndefined());
    expect(stops).toEqual(['copy']);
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
  const inCloud = (cloudId: string, link = connectedTo()) => serverConversationInCloud(cloudId, placeRecords(link));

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
    expect(inCloud('remote', connectedTo({ status: 'unpaired', server: null }))).toBe(false);
  });
});

describe('cloudConversationShownBy', () => {
  const connection = connectedTo();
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
    const unpaired = connectedTo({ status: 'unpaired', server: null });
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
