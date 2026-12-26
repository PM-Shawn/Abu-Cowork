import { describe, expect, it } from 'vitest';
import type { ConversationNow } from '@abu/protocol';
import type { CloudCopy } from '@/stores/cloudTaskStore';
import type { PairedServer } from './client';
import { cloudConversationOf, conversationPlace, type ConversationPlaceInput } from './conversationPlace';

const SERVER = { serverId: 'server', deviceId: 'office' } as PairedServer;

function input(patch: {
  status?: ConversationPlaceInput['snapshot']['status'];
  server?: PairedServer | null;
  dataEpoch?: string;
  entry?: ConversationPlaceInput['entry'] | null;
  handoff?: Partial<ConversationPlaceInput['handoff']>;
  cloudTasks?: Partial<ConversationPlaceInput['cloudTasks']>;
} = {}): ConversationPlaceInput {
  return {
    snapshot: { status: patch.status ?? 'connected', server: patch.server === undefined ? SERVER : patch.server, dataEpoch: patch.dataEpoch },
    entry: patch.entry === null ? undefined : patch.entry ?? { readOnly: false },
    handoff: { conversations: {}, moveBacks: {}, handOvers: {}, sent: {}, serverConversations: {}, ...patch.handoff },
    cloudTasks: { links: {}, sends: {}, uploadRequests: {}, conversations: {}, copies: {}, deletions: {}, ...patch.cloudTasks },
  };
}

const MOVE = { serverId: 'server', deviceId: 'office', requestId: 'request' };
const SENT = { ...MOVE, queuedInputs: [], messageCount: 3 };

describe('conversationPlace', () => {
  describe('a conversation of this computer', () => {
    it('offers 交给云端继续 while the server is connected', () => {
      expect(conversationPlace('notes', input())).toEqual({
        location: 'device', move: 'toCloud', moveAvailable: true, waiting: null, cancelling: false, uploading: false,
      });
    });

    it('offers no move while no server is connected', () => {
      for (const status of ['loading', 'unpaired', 'connecting', 'offline', 'failed', 'serverTooOld', 'clientTooOld'] as const) {
        expect(conversationPlace('notes', input({ status, server: status === 'unpaired' || status === 'loading' ? null : SERVER })))
          .toMatchObject({ location: 'device', move: null });
      }
    });

    it('offers no move for a conversation that is not listed, imported or a read-only copy', () => {
      expect(conversationPlace('notes', input({ entry: null })).move).toBeNull();
      expect(conversationPlace('notes', input({ entry: { importedFrom: { schemaVersion: 1, importedAt: 1 } } })).move).toBeNull();
      expect(conversationPlace('notes', input({ entry: { readOnly: true } })).move).toBeNull();
    });

    it('waits for the step in progress and holds the menu item while the move is under way', () => {
      expect(conversationPlace('notes', input({ handoff: { conversations: { notes: 'waitingForCloudBoundary' } } }))).toEqual({
        location: 'device', move: 'toCloud', moveAvailable: false, waiting: 'toCloud', cancelling: false, uploading: false,
      });
      expect(conversationPlace('notes', input({ entry: { readOnly: true }, handoff: { conversations: { notes: 'uploading' } } }))).toEqual({
        location: 'device', move: 'toCloud', moveAvailable: false, waiting: null, cancelling: false, uploading: true,
      });
      expect(conversationPlace('notes', input({
        entry: {}, handoff: { conversations: { notes: 'checkingLocation' }, handOvers: { notes: { opId: 'move', serverId: 's1', deviceId: 'd1', conversationId: 'notes' } } },
      }))).toMatchObject({ location: 'device', move: 'toCloud', moveAvailable: false });
    });

    it('is on this computer again once it moved back, whatever older records say', () => {
      expect(conversationPlace('notes', input({ handoff: { conversations: { notes: 'device' }, sent: { notes: SENT } } })))
        .toMatchObject({ location: 'device', move: 'toCloud', moveAvailable: true });
    });

    it('keeps no record of a move to another server', () => {
      expect(conversationPlace('notes', input({ handoff: { sent: { notes: { ...SENT, serverId: 'old-server' } } } })))
        .toMatchObject({ location: 'device', move: 'toCloud' });
    });
  });

  describe('a conversation in the cloud', () => {
    it('is in the cloud after a move this computer made, also after a restart, and offers 移回这台电脑', () => {
      expect(conversationPlace('notes', input({ entry: { readOnly: true }, handoff: { sent: { notes: SENT } } }))).toEqual({
        location: 'cloud', move: 'toDevice', moveAvailable: true, waiting: null, cancelling: false, uploading: false,
      });
      expect(conversationPlace('notes', input({ entry: { readOnly: true }, handoff: { conversations: { notes: 'cloud' } } })))
        .toMatchObject({ location: 'cloud', move: 'toDevice', moveAvailable: true });
    });

    it('is in the cloud as a cloud task sent from this computer to the paired server', () => {
      expect(conversationPlace('local-1', input({ cloudTasks: { links: { 'local-1': { cloudId: 'cloud-9', serverId: 'server' } } } })))
        .toMatchObject({ location: 'cloud', move: 'toDevice', moveAvailable: true });
    });

    it('is on this computer as the cloud task of a server this computer is no longer paired with', () => {
      const listed = { id: 'cloud-9', title: 'Notes', location: 'cloud' as const, status: 'running' as const, updatedAt: 1 };
      const former = { links: { 'local-1': { cloudId: 'cloud-9', serverId: 'former' } } };
      expect(conversationPlace('local-1', input({ cloudTasks: former }))).toMatchObject({ location: 'device', move: 'toCloud' });
      // The paired server has a conversation of that id: it is another conversation.
      expect(conversationPlace('local-1', input({ cloudTasks: { ...former, conversations: { 'cloud-9': listed } } })))
        .toMatchObject({ location: 'device', move: 'toCloud' });
      expect(conversationPlace('local-1', input({ status: 'unpaired', server: null, cloudTasks: former })))
        .toMatchObject({ location: 'device', move: null });
    });

    it('follows the server list, under the server name of the conversation', () => {
      const listed = { id: 'cloud-9', title: 'Notes', location: 'cloud' as const, status: 'running' as const, updatedAt: 1 };
      expect(conversationPlace('notes', input({
        handoff: { serverConversations: { notes: { serverId: 'server', conversationId: 'cloud-9' } } },
        cloudTasks: { conversations: { 'cloud-9': listed } },
      }))).toMatchObject({ location: 'cloud', move: 'toDevice' });
      expect(conversationPlace('notes', input({
        handoff: { sent: { notes: SENT } },
        cloudTasks: { conversations: { notes: { ...listed, id: 'notes', location: 'device', deviceId: 'office' } } },
      }))).toMatchObject({ location: 'device', move: 'toCloud' });
    });

    it('shows a cloud task that is still being sent in the cloud, with no move', () => {
      const send = { phase: 'uploading' as const, sentBytes: 0, totalBytes: 1, request: { task: { message: 'm', permissionMode: 'smart' as const, model: { providerId: 'p', modelId: 'm' } }, localFolderPath: null, attachments: [], messageId: 'm1' } };
      expect(conversationPlace('local-1', input({ cloudTasks: { sends: { 'local-1': send } } })))
        .toMatchObject({ location: 'cloud', move: null });
      expect(conversationPlace('local-1', input({ cloudTasks: { uploadRequests: { 'local-1': { clientRequestId: 'c', messageId: 'm1' } } } })))
        .toMatchObject({ location: 'cloud', move: null });
    });

    it('waits for the step in progress before moving back, and holds the menu item until the move is done', () => {
      expect(conversationPlace('notes', input({
        entry: { readOnly: true }, handoff: { conversations: { notes: 'waitingForDeviceBoundary' }, moveBacks: { notes: { opId: 'move' } } },
      }))).toEqual({ location: 'cloud', move: 'toDevice', moveAvailable: false, waiting: 'toDevice', cancelling: false, uploading: false });
      expect(conversationPlace('notes', input({
        entry: { readOnly: true }, handoff: { conversations: { notes: 'waitingForDeviceBoundary' }, moveBacks: { notes: { opId: 'move', cancelling: true } } },
      }))).toMatchObject({ waiting: 'toDevice', cancelling: true });
      for (const phase of ['writingBack', 'needsFolder'] as const) {
        expect(conversationPlace('notes', input({ entry: { readOnly: true }, handoff: { conversations: { notes: phase }, moveBacks: { notes: { opId: 'move' } } } })))
          .toMatchObject({ location: 'cloud', move: 'toDevice', moveAvailable: false, waiting: null });
      }
    });

    it('is offered to be taken back, in place of 移回这台电脑, once nobody writes it any more', () => {
      const now = { writer: 'cloud', fromBackup: false } as ConversationNow;
      const line = { serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1' };
      const place = (seen: Partial<ConversationNow>, more: Parameters<typeof input>[0] = {}, copyLine = line) => conversationPlace('notes', input({
        entry: { readOnly: true }, handoff: { sent: { notes: SENT }, ...more.handoff }, status: more.status, dataEpoch: 'epoch-1',
        cloudTasks: { copies: { notes: { line: copyLine, now: { ...now, ...seen } } as unknown as CloudCopy }, ...more.cloudTasks },
      }));
      expect(place({})).toMatchObject({ move: 'toDevice' });
      for (const seen of [{ fromBackup: true }, { writer: 'stale' }, { writer: 'callerStale' }] as const) {
        expect(place(seen)).toMatchObject({ location: 'cloud', move: 'takeBack', moveAvailable: true });
      }
      // What was read under other data of the server says nothing about it now.
      expect(place({ fromBackup: true }, {}, { ...line, dataEpoch: 'epoch-0' })).toMatchObject({ move: 'toDevice' });
      expect(place({ fromBackup: true }, { status: 'offline' })).toMatchObject({ move: null });
      expect(place({ fromBackup: true }, { handoff: { moveBacks: { notes: { opId: 'reclaim' } } } })).toMatchObject({ move: 'takeBack', moveAvailable: false });
      expect(place({ fromBackup: true }, { cloudTasks: { deletions: { notes: { opId: 'delete', asked: false } } } }))
        .toMatchObject({ move: 'takeBack', moveAvailable: false });
    });

    it('holds the menu item while its delete is on record', () => {
      expect(conversationPlace('notes', input({
        entry: { readOnly: true }, handoff: { sent: { notes: SENT } }, cloudTasks: { deletions: { notes: { opId: 'delete', asked: true } } },
      }))).toMatchObject({ move: 'toDevice', moveAvailable: false });
    });

    it('shows where it is while no server is connected, with no move', () => {
      expect(conversationPlace('notes', input({ status: 'offline', entry: { readOnly: true }, handoff: { sent: { notes: SENT } } })))
        .toMatchObject({ location: 'cloud', move: null });
    });
  });
});

describe('cloudConversationOf', () => {
  it('names the cloud task a conversation sent, by the server conversation it is linked to', () => {
    expect(cloudConversationOf('notes', input({ cloudTasks: { links: { notes: { cloudId: 'task-1', serverId: 'server' } } } }))).toBe('task-1');
  });

  it('names nothing for the cloud task of another server, and nothing while no server is paired', () => {
    const cloudTasks = { links: { notes: { cloudId: 'task-1', serverId: 'former' } } };
    expect(cloudConversationOf('notes', input({ cloudTasks }))).toBeUndefined();
    expect(cloudConversationOf('notes', input({
      status: 'unpaired', server: null, cloudTasks: { links: { notes: { cloudId: 'task-1', serverId: 'server' } } },
    }))).toBeUndefined();
  });

  it('names a conversation moved to the paired server, by the id that server gave it or else its own', () => {
    expect(cloudConversationOf('notes', input({ handoff: { conversations: { notes: 'cloud' }, sent: { notes: SENT } } }))).toBe('notes');
    expect(cloudConversationOf('notes', input({ handoff: { sent: { notes: SENT } } }))).toBe('notes');
    expect(cloudConversationOf('notes', input({
      handoff: { sent: { notes: SENT }, serverConversations: { notes: { serverId: 'server', conversationId: 'task-1' } } },
    }))).toBe('task-1');
    expect(cloudConversationOf('notes', input({
      status: 'offline', handoff: { conversations: { notes: 'waitingForDeviceBoundary' }, sent: { notes: SENT } },
    }))).toBe('notes');
  });

  it('names none for a conversation on this computer, moving to the cloud, or sent to another server', () => {
    expect(cloudConversationOf('notes', input())).toBeUndefined();
    expect(cloudConversationOf('notes', input({ handoff: { conversations: { notes: 'device' }, sent: { notes: SENT } } }))).toBeUndefined();
    expect(cloudConversationOf('notes', input({ handoff: { conversations: { notes: 'uploading' } } }))).toBeUndefined();
    expect(cloudConversationOf('notes', input({ handoff: { sent: { notes: { ...SENT, serverId: 'other' } } } }))).toBeUndefined();
    expect(cloudConversationOf('notes', input({ server: null, handoff: { sent: { notes: SENT } } }))).toBeUndefined();
  });
});
