// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { loadIndex } from '@/core/session/conversationStorage';
import { format, getI18n } from '@/i18n';
import { getComposerDraftKey, readComposerDraft, updateComposerDraft } from '@/stores/composerDraftStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { ID, openCloudHome } from '@/test/cloudHome';
import { sendFollowUp } from './cloudFollowUp';
import { cancelDeletion, deleteCloudConversation } from './conversationDeletion';
import { invokeCloud } from './bridge';
import { useHandoffStore } from './handoffStore';
import { moveBackToThisComputer } from './moveBack';
import type { LocalOffer } from './operations';

const disk = await vi.hoisted(async () => (await import('@/test/cloudDeskFiles')).newDesk());
vi.mock('./connection', async (original) => {
  const actual = await original<typeof import('./connection')>();
  const { deskConnection } = await import('@/test/cloudDeskFiles');
  return { ...actual, cloudConnection: deskConnection(disk, actual.CloudConnection) };
});
vi.mock('@/core/session/conversationFsRenderer', async () => ({ rendererConversationFs: (await import('@/test/cloudDeskFiles')).deskFiles(disk) }));
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));

/** The message field of the conversation. */
const FIELD = getComposerDraftKey(ID);

/** Through the server's methods and this computer's records. Only the worker and the agent loop are stand-ins. */
describe('a conversation in the cloud that is deleted', { timeout: 60_000 }, () => {
  let home: Awaited<ReturnType<typeof openCloudHome>>;
  /** The background commands stopped, each with whether the server had deleted the conversation by then. */
  let stopped: [string, boolean][];

  beforeEach(async () => {
    vi.mocked(runAgentLoopDispatched).mockReset().mockResolvedValue({ reason: 'completed', messageTaken: true } as never);
    home = await openCloudHome(disk);
    stopped = [];
    vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'background_command_stop_conversation') {
        stopped.push([(args as { conversationId: string }).conversationId, home.place()!.deleted === 1]);
      }
      return null;
    });
  });
  afterEach(async () => {
    vi.mocked(invoke).mockReset();
    await home.close();
  });

  const deletion = () => useCloudTaskStore.getState().deletions[ID];
  const offers = () => invokeCloud<LocalOffer[]>('operations.offers');
  const goneHere = async () => {
    expect(home.entry()).toBeUndefined();
    expect((await loadIndex()).entries[ID]).toBeUndefined();
    expect(useHandoffStore.getState().conversations[ID]).toBeUndefined();
    expect(await offers()).toEqual([]);
  };
  /** A follow-up on its way; the main process has it. */
  async function followUp(text: string) {
    const messageId = randomUUID();
    await sendFollowUp({
      cloudId: ID, line: home.line, messageId,
      local: { conversationId: ID, content: text, timestamp: 1, text, imagePaths: [], filePaths: [], folderPath: null },
    });
    return messageId;
  }
  const deletedElsewhere = () => home.office.client.call('conversations.delete', { id: ID, clientRequestId: randomUUID() });
  /** Nothing is asked of the server for it any more, and it is written here. */
  const keptHere = () => vi.waitFor(() => {
    expect(home.desk.list()).toEqual([]);
    expect(home.entry()).toMatchObject({ readOnly: false });
  }, { timeout: 15_000 });

  // First: the message field of a conversation that was deleted here takes no words any more.
  it('stays here while its message field holds words, when another computer deletes it', async () => {
    updateComposerDraft(FIELD, draft => ({ ...draft, text: 'half a sentence' }));
    await deletedElsewhere();
    home.network.cut();
    await keptHere();
    expect(readComposerDraft(FIELD).text).toBe('half a sentence');
  });

  it('goes from the server first, and then from this computer with its commands and its draft', async () => {
    updateComposerDraft(FIELD, draft => ({ ...draft, text: 'half a sentence' }));
    await expect(deleteCloudConversation(ID, home.line)).resolves.toBe('deleted');
    expect(home.place()).toMatchObject({ deleted: 1 });
    expect(stopped).toEqual([[ID, true]]);
    await goneHere();
    expect(readComposerDraft(FIELD).text).toBe('');
    expect(home.notices()).toEqual([]);
    expect(home.desk.list()).toEqual([]);
  });

  it('is asked for once when it is chosen twice', async () => {
    const held = Promise.withResolvers<void>();
    home.network.before['conversations.delete'] = () => held.promise;
    const first = deleteCloudConversation(ID, home.line);
    await vi.waitFor(() => expect(deletion()).toMatchObject({ asked: true }));
    const second = deleteCloudConversation(ID, home.line);
    held.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual(['deleted', 'deleted']);
    expect(home.network.asked.filter(method => method === 'conversations.delete')).toHaveLength(1);
  });

  it('goes after a lost answer, once the connection is back', async () => {
    home.network.lost = 'conversations.delete';
    await expect(deleteCloudConversation(ID, home.line)).resolves.toBe('deleted');
    expect(home.network.lost).toBeNull();
    await goneHere();
  });

  it('goes when the application quit after the request was sent', async () => {
    home.network.lost = 'conversations.delete';
    void deleteCloudConversation(ID, home.line);
    await vi.waitFor(() => {
      home.network.reachable = false;
      expect(home.network.lost).toBeNull();
    });
    await home.reopen();
    // Offline, the conversation is here and says that it is being deleted.
    expect(home.entry()).toBeDefined();
    expect(deletion()).toMatchObject({ asked: true });
    await home.online();
    await home.noRecords();
    await goneHere();
    expect(home.notices()).toEqual([]);
  });

  it('stays while the server is offline, and nothing is recorded', async () => {
    home.offline();
    await vi.waitFor(() => expect(disk.connection.getSnapshot().status).not.toBe('connected'));
    await expect(deleteCloudConversation(ID, home.line)).resolves.toBe('unreachable');
    expect(home.desk.list()).toEqual([]);
    expect(home.entry()).toBeDefined();
    expect(home.notices()).toEqual([getI18n().cloud.deleteConversationUnreachable]);
  });

  it('stays when it is on another computer by now, and the notice names it', async () => {
    home.cloud.store.db.prepare("UPDATE conversations SET location = 'device', device_id = ? WHERE id = ?").run(home.office.device.deviceId, ID);
    await expect(deleteCloudConversation(ID, home.line)).resolves.toBe('refused');
    expect(home.place()).toMatchObject({ deleted: 0 });
    expect(stopped).toEqual([]);
    expect(home.entry()).toBeDefined();
    expect(home.notices()).toEqual([format(getI18n().cloud.deleteConversationElsewhere, { deviceName: 'Office' })]);
  });

  it('goes here when another computer deleted it first', async () => {
    await deletedElsewhere();
    await expect(deleteCloudConversation(ID, home.line)).resolves.toBe('deleted');
    await goneHere();
  });

  it('stays when the server took a restored backup before the answer', async () => {
    home.network.lost = 'conversations.delete';
    void deleteCloudConversation(ID, home.line);
    await vi.waitFor(() => {
      home.network.reachable = false;
      expect(home.network.lost).toBeNull();
    });
    await home.reopen();
    home.cloud.store.db.prepare('UPDATE conversations SET deleted_at = NULL WHERE id = ?').run(ID);
    home.replaceData();
    await home.online();
    await home.noRecords();
    expect(home.entry()).toBeDefined();
    expect(stopped).toEqual([]);
    expect(home.notices()).toContain(getI18n().cloud.deleteConversationUnreachable);
  });

  describe('while it moves back to this computer', () => {
    /** The server is about to hear that the move is taken back. */
    let release: () => void;
    beforeEach(async () => {
      const held = Promise.withResolvers<void>();
      release = held.resolve;
      home.network.before['handoff.toDevice.revoke'] = () => held.promise;
      home.network.before['handoff.pending.read'] = () => new Promise(() => {});
      await moveBackToThisComputer(ID);
      await vi.waitFor(() => expect(home.desk.list()).toMatchObject([{ kind: 'toDevice' }]));
    });

    it('takes the move back first, and nothing of it begins here', async () => {
      const outcome = deleteCloudConversation(ID, home.line);
      await vi.waitFor(() => expect(deletion()).toMatchObject({ asked: false }));
      release();
      await expect(outcome).resolves.toBe('deleted');
      expect(home.network.asked.indexOf('handoff.toDevice.revoke')).toBeLessThan(home.network.asked.indexOf('conversations.delete'));
      await goneHere();
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
      expect(home.notices()).toEqual([]);
    });

    it('stays when the person cancels the delete before its request goes out', async () => {
      const outcome = deleteCloudConversation(ID, home.line);
      await vi.waitFor(() => expect(deletion()).toMatchObject({ asked: false }));
      await cancelDeletion(ID);
      await expect(outcome).resolves.toBe('kept');
      release();
      await home.noRecords();
      expect(home.place()).toMatchObject({ location: 'cloud', deleted: 0 });
      expect(home.entry()).toBeDefined();
      expect(deletion()).toBeUndefined();
      expect(home.network.asked).not.toContain('conversations.delete');
    });
  });

  it('takes a message on its way back first, and the message goes with it', async () => {
    const held = Promise.withResolvers<void>();
    home.network.before['tasks.send'] = () => held.promise;
    const messageId = await followUp('Go on');
    await vi.waitFor(() => expect(home.network.asked).toContain('tasks.send'));
    const outcome = deleteCloudConversation(ID, home.line);
    await expect(outcome).resolves.toBe('deleted');
    expect(home.network.asked.indexOf('inputs.revoke')).toBeLessThan(home.network.asked.indexOf('conversations.delete'));
    await goneHere();
    held.resolve();
    await disk.connection.on(home.line).call('conversations.list', {});
    expect(home.onServer(messageId)).toBeUndefined();
  });

  describe('by another computer', () => {
    it('goes from this one, too', async () => {
      await deletedElsewhere();
      home.network.cut();
      await vi.waitFor(goneHere, { timeout: 15_000 });
      expect(stopped).toEqual([[ID, true]]);
    });

    it('goes once, with no notice, when it is deleted here while the commands of the copy stop', async () => {
      // The first stop is that of the copy; it answers once the delete of this computer is done.
      const firstStop = Promise.withResolvers<null>();
      let stops = 0;
      vi.mocked(invoke).mockImplementation(async (command: string) =>
        (command === 'background_command_stop_conversation' && (stops += 1) === 1 ? firstStop.promise : null));
      await deletedElsewhere();
      home.network.cut();
      await vi.waitFor(() => expect(stops).toBe(1), { timeout: 15_000 });
      await expect(deleteCloudConversation(ID, home.line)).resolves.toBe('deleted');
      expect(home.entry()).toBeUndefined();
      firstStop.resolve(null);
      await vi.waitFor(goneHere);
      expect(stops).toBe(2);
      expect(home.notices()).toEqual([]);
    });

    it('stays with a message the server had taken and this computer had not seen', async () => {
      home.network.lost = 'tasks.send';
      await followUp('Go on');
      await vi.waitFor(() => {
        home.network.reachable = false;
        expect(home.network.lost).toBeNull();
      });
      await deletedElsewhere();
      await home.online();
      await keptHere();
      const kept = await offers();
      expect(kept).toMatchObject([{ task: { conversationId: ID, text: 'Go on' } }]);
      expect(kept[0]).not.toHaveProperty('accepted');
      expect(kept[0].task.record).toMatchObject({ fact: 'mayHaveRun', ranIn: ID });
      expect(stopped).toEqual([]);
      expect(home.notices()).toEqual([getI18n().cloud.handedOverThenDeleted]);
    });
  });
});
