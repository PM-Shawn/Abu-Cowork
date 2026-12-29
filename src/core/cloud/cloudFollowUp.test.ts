// @vitest-environment happy-dom
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RpcErrorCode, type InputRecord } from '@abu/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { installDesktopGoalPorts } from '@/core/goal/desktopPorts';
import { format, getI18n } from '@/i18n';
import { clearAllComposerDrafts, getComposerDraftKey, readComposerDraft, updateComposerDraft } from '@/stores/composerDraftStore';
import { useChatStore, waitForConversationPersistence } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudMessage } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { cloudImageEdit } from '@/test/cloudImageEdit';
import { scriptedConnection, scriptedServer, type ScriptedReply } from '@/test/cloudLink';
import { LINE, nowOf, uuid } from '@/test/cloudOperations';
import { createMemoryConversationFs } from '@/test/conversationWriterMemoryFs';
import { operationDesk } from '@/test/operationDesk';
import {
  continueCloud, decideInput, dropMessage, pauseCloudGoal, resumeCloudGoal, returnMessage, retryMessage, retryNow, runMessageHere,
  sendFollowUp, sendGoal, stopCloudRun,
} from './cloudFollowUp';
import { watchSends } from './cloudSend';
import { cloudConnection } from './connection';
import { useHandoffStore } from './handoffStore';
import { editOffer, sendEdited } from './messageEdits';
import { operationHandlers } from './operationHandlers';
import { refreshOperations, RETRY_MS, startRound } from './operationRounds';
import type { LocalOffer, LocalTask } from './operations';
import { AWAY_MS } from './sendRecords';

const disk = await vi.hoisted(async () => (await import('@/test/cloudDeskFiles')).newDesk());
vi.mock('@/core/session/conversationFsRenderer', async () => ({ rendererConversationFs: (await import('@/test/cloudDeskFiles')).deskFiles(disk) }));
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));

const realTimeout = setTimeout;
const SERVER = { serverId: LINE.serverId, deviceId: LINE.deviceId, serverName: 'Office', serverEndpointId: 'endpoint' };
const CLOUD = 'cloud-notes';
type Script = (method: string, params: Record<string, unknown>) => ScriptedReply | Promise<ScriptedReply>;
const refused = (code: number): ScriptedReply => ({ error: { code, message: 'Refused' } });
const answered = (result: object, now = {}): ScriptedReply => ({ result: { ...result, replayed: false, now: nowOf(now) } });
const revoked = (input: 'neverReceived' | 'withdrawn' | 'committed') => answered({ outcome: 'accepted', input, conversation: 'none' });

const goal = (id: string, objective: string, phase: 'active' | 'paused' = 'active') => ({
  state: { id, revision: 1, objective, phase, maxRounds: 20, roundsStarted: 0, consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 1 },
  activation: phase === 'active' ? { goalId: id, armed: true, armedAt: 1 } : { goalId: id, armed: false, disarmReason: 'inactive' as const },
});

const listed = (more = {}) => ({
  id: CLOUD, title: 'Notes', location: 'cloud' as const, locationCurrent: true, status: 'finished' as const, updatedAt: 1, contentRevision: 1,
  workspaceKind: 'upload' as const, ...more,
});

/** The answers of a server that takes everything. */
function working(method: string, params: Record<string, unknown>): ScriptedReply {
  switch (method) {
    case 'uploads.begin': return { result: {
      uploadId: 'upload-1', missing: [...new Set((params.files as { chunks?: string[] }[]).flatMap(({ chunks = [] }) => chunks))],
      freeBytes: 2 ** 40, capacityKind: 'disk',
    } };
    case 'uploads.put': return { result: { transferId: 'transfer-1', kind: 'upload', offset: 0 } };
    case 'uploads.commit': return { result: { workspaceId: 'workspace-1' } };
    case 'uploads.release': return { result: { state: 'released' } };
    case 'cloudFolders.files.put': return { result: { transferId: 'transfer-2', kind: 'upload', offset: 0 } };
    case 'tasks.send': return answered({ ok: true, input: 'queued' });
    case 'tasks.stop': return answered({ ok: true, stopped: true });
    case 'tasks.continue':
    case 'inputs.decide': return answered({ outcome: 'accepted' });
    case 'goals.pause':
    case 'goals.resume': return { result: { ok: true, goal: goal(String(params.goalId), 'Sort them all', method === 'goals.pause' ? 'paused' : 'active') } };
    case 'handoff.pending': return { result: { items: [], nextAfter: null } };
    case 'conversations.snapshot': return refused(RpcErrorCode.notFound);
    case 'conversations.list': return { result: { items: [listed()], deletedIds: [], deletedCursor: 0 } };
    default: throw new Error(`Unexpected request ${method}`);
  }
}

describe('a conversation in the cloud', () => {
  let desk: ReturnType<typeof operationDesk>;
  let server: ReturnType<typeof scriptedServer>;
  let connection: ReturnType<typeof scriptedConnection>;
  let sends: ReturnType<typeof watchSends>;
  let localId: string;
  let script: Script;
  let sent = 0;
  const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  const shown = () => useCloudTaskStore.getState().messages[localId] ?? [];
  const asking = () => (useCloudTaskStore.getState().asking[CLOUD] ?? []).map(({ kind }) => kind);
  const notices = () => useToastStore.getState().toasts.map(({ title }) => title);
  const draft = () => readComposerDraft(getComposerDraftKey(localId));
  const t = () => getI18n();

  async function until(check: () => unknown): Promise<void> {
    for (let turn = 0; turn < 600; turn += 1) {
      if (check()) return;
      await settle(5);
      await new Promise(resolve => { realTimeout(resolve, 1); });
    }
    throw new Error(`Never happened: ${check}; shown ${JSON.stringify(shown())}; records ${JSON.stringify(desk.list())}; sent ${server.requests.map(({ method }) => method)}`);
  }

  async function during(work: Promise<unknown>): Promise<void> {
    let over = false;
    const end = work.finally(() => { over = true; });
    end.catch(() => {});
    await until(() => over);
    await end;
  }

  const list = (more = {}) => useCloudTaskStore.getState().setConversations([listed(more)], connection.getSnapshot(), [], LINE.dataEpoch);

  function open() {
    connection = scriptedConnection(SERVER, desk.transport(server.transport), {
      onConnected: (client, paired) => startRound(client, paired, {
        onEvent: listener => connection.onEvent(listener), handlers: operationHandlers, prepareRuns: async () => {},
      }),
    });
    vi.spyOn(cloudConnection, 'getSnapshot').mockImplementation(() => connection.getSnapshot());
    vi.spyOn(cloudConnection, 'subscribe').mockImplementation(listener => connection.subscribe(listener));
    vi.spyOn(cloudConnection, 'on').mockImplementation(line => connection.on(line));
    vi.spyOn(cloudConnection, 'connectionClock').mockImplementation(() => connection.connectionClock());
    connection.start();
    sends = watchSends();
  }

  const online = () => until(() => connection.getSnapshot().status === 'connected');
  async function offline() {
    server.setReachable(false);
    server.drop();
    await until(() => connection.getSnapshot().status !== 'connected');
  }

  /** A message with an id of its own; the writer of conversations knows each id once. */
  function message(text: string, more: Partial<LocalTask> = {}) {
    sent += 1;
    return {
      cloudId: CLOUD, line: LINE, messageId: uuid(sent),
      local: { conversationId: localId, content: text, timestamp: sent, text, imagePaths: [], filePaths: [], folderPath: null, ...more },
    };
  }
  const send = (text: string, more?: Partial<LocalTask>) => during(sendFollowUp(message(text, more)));

  function attached(name = 'table.txt') {
    const path = join(desk.folder('Desktop'), name);
    writeFileSync(path, 'a,b');
    return path;
  }

  /** The state of the only message shown. */
  async function becomes(state: CloudMessage['state'], more: Partial<CloudMessage> = {}): Promise<CloudMessage> {
    await until(() => shown().length === 1 && shown()[0].state === state && Object.keys(more).every(key => shown()[0][key as 'busy'] !== undefined));
    expect(shown()).toMatchObject([{ state, ...more }]);
    return shown()[0];
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    vi.mocked(runAgentLoopDispatched).mockReset().mockResolvedValue({ reason: 'completed' } as never);
    installDesktopGoalPorts();
    useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null });
    useHandoffStore.setState({ conversations: {}, sent: {}, serverConversations: {}, writableOn: {} });
    useCloudTaskStore.setState({ links: {}, conversations: {}, goals: {}, sends: {}, offers: {}, messages: {}, asking: {}, listedUnder: undefined });
    useToastStore.setState({ toasts: [] });
    disk.fs = createMemoryConversationFs();
    localId = useChatStore.getState().createConversation();
    await during(waitForConversationPersistence(localId));
    desk = operationDesk(LINE);
    server = scriptedServer(SERVER);
    server.restore(LINE.dataEpoch);
    script = working;
    server.answerWith((method, params) => script(method, params));
    open();
    await online();
    useCloudTaskStore.getState().link(localId, CLOUD, SERVER.serverId);
    list();
  });

  afterEach(async () => {
    sends.stop();
    connection.stop();
    await during(waitForConversationPersistence(localId));
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearAllComposerDrafts();
  });

  describe('sending', () => {
    it('shows the message from its record until the conversation has it', async () => {
      await send('And the April ones');
      const { messageId } = await becomes('accepted');
      const [params] = server.sent('tasks.send');
      expect(params).toMatchObject({ conversationId: CLOUD, message: 'And the April ones', record: { messageId, body: { content: 'And the April ones' }, attachments: [], fact: 'never' } });
      expect(params.clientRequestId).not.toBe(messageId);
      expect(desk.list()).toEqual([]);

      list({ status: 'running', activeInputId: messageId });
      expect(shown()).toHaveLength(1);
      useChatStore.getState().addMessage(localId, { id: messageId, role: 'user', content: 'And the April ones', timestamp: 1 });
      expect(shown()).toEqual([]);
    });

    it('leaves the message to the queue of the server once that lists it', async () => {
      await send('And the April ones');
      const { messageId } = await becomes('accepted');
      list({ status: 'running', queuedInputs: [{ id: messageId, text: 'And the April ones', timestamp: 1 }] });
      expect(shown()).toEqual([]);
    });

    it('sends the same request again after its answer was lost with the connection', async () => {
      script = (method, params) => {
        if (method !== 'tasks.send') return working(method, params);
        script = working;
        server.drop();
        return undefined;
      };
      await send('And the April ones');
      await becomes('accepted');
      const asked = server.sent('tasks.send');
      expect(asked).toHaveLength(2);
      expect(asked[1]).toEqual(asked[0]);
    });

    it('says while the server is away whether it may have the message, and goes on after a restart', async () => {
      script = (method, params) => (method === 'tasks.send' ? undefined : working(method, params));
      await send('First');
      await until(() => server.sent('tasks.send').length === 1);
      await offline();
      await send('Second');
      await settle(AWAY_MS + 50);
      await until(() => shown().length === 2 && shown().every(({ failure }) => failure));
      expect(shown().map(({ failure }) => failure)).toEqual([{ kind: 'waiting', asked: true }, { kind: 'waiting', asked: false }]);

      sends.stop();
      connection.stop();
      await desk.restart();
      useCloudTaskStore.setState({ messages: {} });
      script = working;
      server.setReachable(true);
      open();
      await until(() => shown().length === 2 && shown().every(({ state }) => state === 'accepted'));
      expect(server.sent('tasks.send').map(({ message: text }) => text)).toEqual(['First', 'First', 'Second']);
      expect(server.sent('tasks.send')[1]).toEqual(server.sent('tasks.send')[0]);
    });

    it('is offered to the person, also without the server, once another message of the same origin has run', async () => {
      await offline();
      await send('And the April ones');
      desk.act('operations.ran', { runs: [{ root: { conversationId: CLOUD, messageId: uuid(sent) }, messageId: uuid(900), ranIn: 'elsewhere' }] });
      sends.stop();
      connection.stop();
      await desk.restart();
      useCloudTaskStore.setState({ messages: {} });
      open();
      const held = await becomes('offered');
      expect(held.task.record).toMatchObject({ fact: 'mayHaveRun', ranIn: 'elsewhere' });
      server.setReachable(true);
      await online();
      await settle(50);
      expect(server.sent('tasks.send')).toEqual([]);
      expect(desk.list()).toEqual([]);
    });

    it('waits while the conversation is busy, and sends once it is free', async () => {
      script = (method, params) => (method === 'tasks.send' ? refused(RpcErrorCode.conversationBusy) : working(method, params));
      await send('And the April ones');
      await becomes('sending', { busy: true });
      script = working;
      await settle(RETRY_MS * 20);
      await becomes('accepted');
    });

    it('puts attachments into the folder of the task, and uploads them anew when the server no longer has them', async () => {
      let gone = true;
      script = (method, params) => {
        if (method !== 'tasks.send' || !gone) return working(method, params);
        gone = false;
        return refused(RpcErrorCode.attachmentsGone);
      };
      await send('Add this', { filePaths: [attached()] });
      const { messageId } = await becomes('accepted');
      const begun = server.sent('uploads.begin');
      expect(begun).toHaveLength(2);
      for (const params of begun) expect(params).toMatchObject({ conversationId: CLOUD, files: [{ path: `.abu-attachments/${messageId}/table.txt` }] });
      expect(begun[1].clientRequestId).not.toBe(begun[0].clientRequestId);
      expect(server.sent('tasks.send').at(-1)).toMatchObject({ attachments: [`.abu-attachments/${messageId}/table.txt`], record: { attachments: [{ name: 'table.txt', size: 3 }] } });
    });

    it('puts attachments into the cloud folder the conversation works in', async () => {
      list({ workspaceKind: 'cloudFolder', cloudFolderId: 'shared' });
      await send('Add this', { filePaths: [attached()] });
      const { messageId } = await becomes('accepted');
      expect(server.sent('uploads.begin')).toEqual([]);
      expect(server.sent('cloudFolders.files.put')).toMatchObject([{ folderId: 'shared', path: `.abu-attachments/${messageId}/table.txt`, conversationId: CLOUD, messageId }]);
    });

    it('says that the server has no room, and tries again on a press', async () => {
      script = (method, params) => (method === 'uploads.begin' ? { result: { noSpace: true, neededBytes: 9, freeBytes: 1, capacityKind: 'disk' } } : working(method, params));
      await send('Add this', { filePaths: [attached()] });
      const blocked = await becomes('sending', { problem: 'noSpace', space: { neededBytes: 9, freeBytes: 1 } });
      expect(server.sent('tasks.send')).toEqual([]);
      script = working;
      await during(retryMessage(blocked));
      await becomes('accepted');
    });

    it('sends nothing of a message for other server data', async () => {
      await during(sendFollowUp({ ...message('For the old server'), line: { ...LINE, dataEpoch: 'data-0' } }));
      await becomes('sending', { failure: { kind: 'otherServer' } });
      expect(server.sent('tasks.send')).toEqual([]);
    });
  });

  describe('taking a message back', () => {
    /** A message the server does not answer about. */
    async function asked() {
      script = (method, params) => (method === 'tasks.send' ? undefined : working(method, params));
      await send('And the April ones');
      await until(() => server.sent('tasks.send').length === 1);
      return becomes('sending');
    }
    const answering = (reply: ScriptedReply) => {
      script = (method, params) => (method === 'inputs.revoke' ? reply : method === 'tasks.send' ? undefined : working(method, params));
    };

    it('puts a message that never left into the message field, without the server', async () => {
      await offline();
      await send('And the April ones', { filePaths: [attached()] });
      await during(returnMessage(await becomes('sending')));
      await until(() => draft().text);
      expect(draft()).toMatchObject({ text: 'And the April ones', files: [{ name: 'table.txt' }] });
      expect(shown()).toEqual([]);
      server.setReachable(true);
      await online();
      await settle(RETRY_MS * 20);
      expect(server.sent('tasks.send')).toEqual([]);
      expect(desk.list()).toEqual([]);
    });

    it.each(['neverReceived', 'withdrawn'] as const)('puts it into the message field once the server answers %s', async input => {
      const one = await asked();
      answering(revoked(input));
      await during(returnMessage(one));
      await until(() => draft().text === 'And the April ones');
      const [{ clientRequestId }] = server.sent('tasks.send');
      expect(server.sent('inputs.revoke')).toMatchObject([{ conversationId: CLOUD, messageId: one.messageId, sourceKind: 'send', sourceRequestId: clientRequestId, mode: 'ifNotCommitted' }]);
      await until(() => shown().length === 0);
      expect(desk.act('operations.offers')).toMatchObject([{ editing: true, aside: true, task: { text: 'And the April ones' } }]);
    });

    it('leaves it to the cloud, which has it already, and says so', async () => {
      const one = await asked();
      answering(revoked('committed'));
      await during(returnMessage(one));
      await becomes('accepted');
      expect(notices()).toEqual([t().cloud.messageReceived]);
      expect(draft().text).toBe('');
    });

    it('waits in the conversation while the message field holds other words', async () => {
      const one = await asked();
      updateComposerDraft(getComposerDraftKey(localId), before => ({ ...before, text: 'Something else' }));
      answering(revoked('withdrawn'));
      await during(returnMessage(one));
      const offered = await becomes('offered');
      expect(draft().text).toBe('Something else');
      await during(editOffer(localId, offered.opId));
      expect(draft().text).toBe('And the April ones');
      expect(await becomes('offered')).toMatchObject({ aside: true, origin: { conversationId: CLOUD }, task: { text: 'Something else' } });
    });

    it('offers a message the server refused: it goes again under a new id, or is deleted', async () => {
      script = (method, params) => (method === 'tasks.send' ? refused(RpcErrorCode.notFound) : working(method, params));
      await send('And the April ones');
      const offered = await becomes('offered');
      expect(notices()).toEqual([t().cloud.taskLeftCloud]);
      script = working;
      const again = message('And the April ones');
      await during(sendFollowUp({ ...again, replaces: offered.opId }));
      await becomes('accepted');
      expect(shown()[0].messageId).toBe(again.messageId);
      expect(desk.act('operations.offers')).toMatchObject([{ messageId: again.messageId, accepted: { conversationId: 'cloud-notes' } }]);
      await expect(sendFollowUp({ ...message('And the April ones'), replaces: offered.opId })).rejects.toThrow('decided about already');
    });

    it('keeps an offer over a restart, and runs it here once the conversation is back', async () => {
      const one = await asked();
      answering(revoked('withdrawn'));
      updateComposerDraft(getComposerDraftKey(localId), before => ({ ...before, text: 'Something else' }));
      await during(returnMessage(one));
      await becomes('offered');
      sends.stop();
      await desk.restart();
      useCloudTaskStore.setState({ messages: {} });
      sends = watchSends();
      const offered = await becomes('offered');
      useCloudTaskStore.getState().unlink(localId);
      await during(Promise.all([runMessageHere(offered), runMessageHere(offered)]));
      await until(() => vi.mocked(runAgentLoopDispatched).mock.calls.length > 0);
      expect(runAgentLoopDispatched).toHaveBeenCalledExactlyOnceWith(localId, 'And the April ones', expect.objectContaining({ handoffMessageId: one.messageId }));
      await until(() => shown().length === 0);
    });

    it('runs an image edit here as an edit, whose picture is no file of the message', async () => {
      script = (method, params) => (method === 'tasks.send' ? refused(RpcErrorCode.notFound) : working(method, params));
      const picture = attached('image-edit-source.png');
      const next = message('Make it green', { filePaths: [picture, attached()] });
      const edit = cloudImageEdit(next.messageId, 'a'.repeat(64), { folder: dirname(picture) });
      edit.attachmentRefs[0].fileRef.originalPath = picture;
      await during(sendFollowUp({ ...next, local: { ...next.local, imageEdit: edit as never } }));
      const offered = await becomes('offered');
      useCloudTaskStore.getState().unlink(localId);
      await during(runMessageHere(offered));
      await until(() => vi.mocked(runAgentLoopDispatched).mock.calls.length > 0);
      const [, text, options] = vi.mocked(runAgentLoopDispatched).mock.calls[0];
      expect(options).toMatchObject({ handoffMessageId: next.messageId, imageEditRequest: { id: next.messageId, messageId: next.messageId } });
      expect(text).toContain('table.txt');
      expect(text).not.toContain('image-edit-source.png');
    });

    it('deletes an offer on a press, and one whose conversation is gone by itself', async () => {
      script = (method, params) => (method === 'tasks.send' ? refused(RpcErrorCode.notFound) : working(method, params));
      await send('One');
      await during(dropMessage(localId, await becomes('offered')));
      await until(() => shown().length === 0);
      expect(desk.act('operations.offers')).toEqual([]);

      await send('Two');
      await becomes('offered');
      await during(Promise.resolve(useChatStore.getState().deleteConversation(localId)));
      await until(() => (desk.act('operations.offers') as unknown[]).length === 0);
    });
  });

  describe('Stop', () => {
    it('takes back every message on its way and stops the run the person saw', async () => {
      list({ status: 'running', activeInputId: 'seen' });
      script = (method, params) => (method === 'tasks.send' ? refused(RpcErrorCode.conversationBusy)
        : method === 'inputs.revoke' ? revoked('withdrawn') : working(method, params));
      await send('One');
      await send('Two');
      await until(() => shown().length === 2);
      await during(stopCloudRun(CLOUD, LINE));
      await until(() => shown().length === 2 && shown().every(({ state }) => state === 'offered'));
      await until(() => asking().length === 0);
      // The second message waited behind the first and never left this computer.
      expect(server.sent('inputs.revoke').map(({ messageId }) => messageId)).toEqual([shown()[0].messageId]);
      expect(server.sent('tasks.stop')).toMatchObject([{ conversationId: CLOUD, seen: 'seen' }]);
      expect(notices()).toEqual([]);
    });

    it('stays under way over a restart, and a second press sends the same request', async () => {
      list({ status: 'running', activeInputId: 'seen' });
      script = (method, params) => (method === 'tasks.stop' ? undefined : working(method, params));
      await during(stopCloudRun(CLOUD, LINE));
      await until(() => server.sent('tasks.stop').length === 1 && asking().includes('stopTask'));
      await during(stopCloudRun(CLOUD, LINE));
      await until(() => server.sent('tasks.stop').length === 2);
      sends.stop();
      connection.stop();
      await desk.restart();
      useCloudTaskStore.setState({ asking: {} });
      open();
      await until(() => asking().includes('stopTask'));
      script = working;
      await until(() => server.sent('tasks.stop').length === 3);
      const asked = server.sent('tasks.stop');
      expect(new Set(asked.map(({ clientRequestId }) => clientRequestId)).size).toBe(1);
    });

    it('tells that the run had ended when the cloud works on the next message', async () => {
      list({ status: 'running', activeInputId: 'seen' });
      script = (method, params) => (method === 'tasks.stop' ? answered({ ok: true, stopped: false }) : working(method, params));
      await during(stopCloudRun(CLOUD, LINE));
      await until(() => notices().length > 0);
      expect(notices()).toEqual([t().cloud.stoppedRunHadEnded]);
    });
  });

  describe('the queue', () => {
    it('sends the confirmed messages again and goes on, with the goal the person saw', async () => {
      useCloudTaskStore.getState().applyGoal(CLOUD, goal('goal-1', 'Sort them all', 'paused'));
      await during(continueCloud(CLOUD, LINE, ['maybe']));
      await until(() => server.sent('tasks.continue').length === 1 && desk.list().length === 0);
      expect(server.sent('inputs.decide')).toMatchObject([{ messageId: 'maybe', seenFact: 'mayHaveRun', decision: 'send', newMessageId: expect.any(String) }]);
      expect(server.sent('tasks.continue')).toMatchObject([{ conversationId: CLOUD, goalId: 'goal-1' }]);
      expect(server.requests.map(({ method }) => method).filter(method => /decide|continue/.test(method))).toEqual(['inputs.decide', 'tasks.continue']);
    });

    it('asks once to drop a message, and reads the queue again when it is another state', async () => {
      let answer!: (reply: ScriptedReply) => void;
      script = (method, params) => (method === 'inputs.decide' ? new Promise(resolve => { answer = resolve; }) : working(method, params));
      await during(decideInput(CLOUD, LINE, { id: 'waiting' }, 'drop', localId));
      await until(() => asking().length === 1 && server.sent('inputs.decide').length === 1);
      await during(decideInput(CLOUD, LINE, { id: 'waiting' }, 'drop', localId));
      server.requests.length = 0;
      answer(answered({ outcome: 'refused' }));
      await until(() => asking().length === 0 && desk.list().length === 0);
      expect(server.sent('inputs.decide')).toEqual([]);
      expect(server.sent('conversations.list').length).toBeGreaterThan(0);
      expect(notices()).toEqual([t().cloud.messageStateChanged]);
    });
  });

  describe('one message of the queue', () => {
    const table = Buffer.from('a,b');
    const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
    const recordOf = (more: Partial<InputRecord> = {}): InputRecord => ({
      conversationId: CLOUD, messageId: 'waiting', origin: [], source: 'user', hidden: false, digest: sha256('words'),
      body: { content: 'Check it', timestamp: 7 }, attachments: [], fact: 'never', ...more,
    });
    const mayHaveRun = { fact: 'mayHaveRun', ranIn: CLOUD } as const;
    const withTable = { attachments: [{ name: 'table.txt', size: table.length, sha256: sha256(table) }] };
    const decide = (record: InputRecord, decision: 'send' | 'return' | 'drop') => during(decideInput(CLOUD, LINE, { id: record.messageId, record }, decision, localId));
    /** The server gives the file of the message in two parts. */
    const givesTable: Script = (method, params) => {
      if (method !== 'inputs.attachments.get') return working(method, params);
      const offset = Number(params.offset);
      const data = table.subarray(offset, offset + 2);
      const next = offset + data.length;
      return { result: { files: [{ name: 'table.txt', offset, data: data.toString('base64') }], nextOffset: next < table.length ? next : null, now: nowOf() } };
    };

    it('goes again under its own id when it never ran, and under a new one when it may have', async () => {
      await decide(recordOf(), 'send');
      await until(() => desk.list().length === 0);
      await decide(recordOf(mayHaveRun), 'send');
      await until(() => desk.list().length === 0);
      const [first, second] = server.sent('inputs.decide');
      expect(first).toMatchObject({ messageId: 'waiting', seenFact: 'never', decision: 'send' });
      expect(first).not.toHaveProperty('newMessageId');
      expect(second).toMatchObject({ messageId: 'waiting', seenFact: 'mayHaveRun', decision: 'send', newMessageId: expect.any(String) });
    });

    it('comes back into the message field with its file, which is here before the server is asked', async () => {
      script = givesTable;
      const record = recordOf({ ...mayHaveRun, ...withTable, body: { content: 'Check it\n\n[Attachment: `/workspace/.abu-attachments/waiting/table.txt`]', timestamp: 7 } });
      await decide(record, 'return');
      await until(() => draft().text === 'Check it' && desk.list().length === 0);
      expect(draft().files).toMatchObject([{ name: 'table.txt' }]);
      expect(readFileSync(draft().files[0].path, 'utf8')).toBe('a,b');
      expect(server.requests.map(({ method }) => method).filter(method => method.startsWith('inputs.'))).toEqual(['inputs.attachments.get', 'inputs.attachments.get', 'inputs.decide']);
      expect(server.sent('inputs.decide')).toMatchObject([{ seenFact: 'mayHaveRun', decision: 'return' }]);
      expect(shown()).toEqual([]);
    });

    it('waits in the conversation while the message field holds something else, and is sent with its origin', async () => {
      updateComposerDraft(getComposerDraftKey(localId), before => ({ ...before, text: 'Half a thought' }));
      await decide(recordOf({ ...mayHaveRun, origin: [{ conversationId: 'before', messageId: 'first' }] }), 'return');
      const { task, opId } = await becomes('offered');
      expect(draft().text).toBe('Half a thought');
      await during(sendFollowUp({ cloudId: CLOUD, line: LINE, messageId: uuid(900), local: task, replaces: opId }));
      await until(() => server.sent('tasks.send').length === 1);
      expect(server.sent('tasks.send')).toMatchObject([{
        message: 'Check it', seenFact: 'mayHaveRun',
        record: { messageId: uuid(900), fact: 'never', origin: [{ conversationId: 'before', messageId: 'first' }, { conversationId: CLOUD, messageId: 'waiting' }] },
      }]);
    });

    it('is still on the server, and asked about nothing, when its file does not arrive', async () => {
      script = (method, params) => (method === 'inputs.attachments.get' ? refused(RpcErrorCode.attachmentsGone) : working(method, params));
      await expect(decide(recordOf(withTable), 'return')).rejects.toMatchObject({ code: RpcErrorCode.attachmentsGone });
      expect(desk.list()).toEqual([]);
      expect(server.sent('inputs.decide')).toEqual([]);
      expect(draft().text).toBe('');
    });

    it('stays out of the message field when the server refuses to give it back', async () => {
      script = (method, params) => (method === 'inputs.decide' ? answered({ outcome: 'refused' }) : working(method, params));
      await decide(recordOf(), 'return');
      await until(() => desk.list().length === 0);
      expect(draft().text).toBe('');
      expect(shown()).toEqual([]);
      expect(notices()).toEqual([t().cloud.messageStateChanged]);
    });

    it.each([
      [{ messageId: 'waiting', attempt: 2 }],
      [{ goalId: 'goal-1', round: 3, attempt: 1 }],
    ])('starts before its next time when the person says so: %o', async wait => {
      script = (method, params) => (method === 'tasks.retryNow' ? answered({ retried: true, preparation: {} }) : working(method, params));
      await during(retryNow(CLOUD, LINE, wait));
      await until(() => server.sent('tasks.retryNow').length === 1 && desk.list().length === 0);
      expect(server.sent('tasks.retryNow')).toMatchObject([{ conversationId: CLOUD, ...wait }]);
    });
  });

  describe('a message in the message field', () => {
    const key = () => getComposerDraftKey(localId);
    const kept = () => desk.act<LocalOffer[]>('operations.offers');
    const type = (text: string) => updateComposerDraft(key(), before => ({ ...before, text }));
    /** Refused by the server, and then edited. */
    async function edited(text: string, more?: Partial<LocalTask>): Promise<LocalOffer> {
      script = (method, params) => (method === 'tasks.send' ? refused(RpcErrorCode.notFound) : working(method, params));
      await send(text, more);
      await during(editOffer(localId, (await becomes('offered')).opId));
      await until(() => shown().length === 0);
      return draft().editing!;
    }
    async function reopened(typed = ''): Promise<void> {
      sends.stop();
      clearAllComposerDrafts();
      if (typed) type(typed);
      await desk.restart();
      sends = watchSends();
      await during(sends.ready);
    }

    it('comes back after a restart as it was edited, with its files', async () => {
      const path = attached();
      const { opId } = await edited('One', { filePaths: [path] });
      type('One, and two');
      await until(() => kept()[0].task.text === 'One, and two');
      await reopened('One, and t');
      await until(() => draft().editing);
      expect(draft()).toMatchObject({ text: 'One, and two', files: [{ path, name: 'table.txt' }], editing: { opId } });
      expect(shown()).toEqual([]);
    });

    it('waits in the conversation when other words are in the field after a restart', async () => {
      await edited('One');
      sends.stop();
      clearAllComposerDrafts();
      await desk.restart();
      sends = watchSends();
      type('Two');
      await becomes('offered');
      expect(draft()).toMatchObject({ text: 'Two' });
      expect(draft().editing).toBeUndefined();
    });

    it('is dropped once the person has emptied the field', async () => {
      await edited('One');
      type('');
      await until(() => kept().length === 0);
      expect(draft().editing).toBeUndefined();
      expect(shown()).toEqual([]);
    });

    it('makes room for another one and waits in the conversation as it was edited', async () => {
      await edited('One');
      type('One more');
      await send('Two');
      const other = await becomes('offered');
      await during(editOffer(localId, other.opId));
      await until(() => shown().length === 1 && shown()[0].task.text === 'One more');
      expect(draft().text).toBe('Two');
      expect(kept().filter(({ editing }) => editing).map(({ opId }) => opId)).toEqual([other.opId]);
    });

    it('leaves the field when the server holds other data, and stays on this computer', async () => {
      await edited('One');
      const now = connection.getSnapshot();
      vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({ ...now, dataEpoch: 'data-2' });
      await during(refreshOperations());
      await until(() => draft().text === '');
      expect(draft().editing).toBeUndefined();
      await settle(1000);
      expect(kept()).toMatchObject([{ task: { text: 'One' } }]);
    });

    it('waits no longer once it was sent, and stays when it was not', async () => {
      const one = await edited('One');
      await during(sendEdited(one, async () => false));
      expect(kept()).toHaveLength(1);
      expect(draft().editing?.opId).toBe(one.opId);
      await during(sendEdited(one, async accepted => { accepted(); type('Next'); }));
      expect(kept()).toEqual([]);
      expect(draft()).toMatchObject({ text: 'Next' });
      expect(draft().editing).toBeUndefined();
    });

    it('is closed on reading when a run of this computer has it already', async () => {
      const { messageId } = await edited('One');
      useChatStore.getState().addMessage(localId, { id: messageId, role: 'user', content: 'One', timestamp: 1, runId: 'run', runState: 'completed' });
      await during(refreshOperations());
      await until(() => kept().length === 0);
    });
  });

  describe('the goal', () => {
    const setGoal = () => during(sendGoal(message('Sort them all', { goalObjective: 'Sort them all' }), 'goal-0'));

    it('goes as a message that names the goal, which the bar then shows', async () => {
      script = (method, params) => (method === 'goals.set'
        ? answered({ ok: true, input: 'queued', objectiveSent: true, goal: goal(String((params.record as { goalId: string }).goalId), 'Sort them all') }) : working(method, params));
      await setGoal();
      await becomes('accepted');
      const [{ record, ...params }] = server.sent('goals.set');
      expect(params).toMatchObject({ objective: 'Sort them all', replacesGoalId: 'goal-0' });
      expect(useCloudTaskStore.getState().goals[CLOUD]?.state).toMatchObject({ id: (record as { goalId: string }).goalId, phase: 'active' });
      expect(notices()).toEqual([format(t().chat.goal.created, { objective: 'Sort them all' })]);
    });

    it('waits for the person when another goal is there meanwhile, and shows that one', async () => {
      script = (method, params) => (method === 'goals.set'
        ? answered({ ok: false, error: 'stale-revision', goal: goal('goal-9', 'Of another computer') }) : working(method, params));
      await setGoal();
      const offered = await becomes('offered');
      expect(useCloudTaskStore.getState().goals[CLOUD]?.state.id).toBe('goal-9');
      expect(notices()).toEqual([t().chat.goal.staleRevision]);
      await during(editOffer(localId, offered.opId));
      expect(draft().text).toBe('/goal Sort them all');
    });

    it('tells the end of a command, and nothing of a press on the bar', async () => {
      useCloudTaskStore.getState().applyGoal(CLOUD, goal('goal-1', 'Sort them all'));
      const phase = () => useCloudTaskStore.getState().goals[CLOUD]?.state.phase;
      script = (method, params) => (method === 'goals.pause' ? answered({ ok: true, goal: goal('goal-1', 'Sort them all', 'paused') }) : working(method, params));
      await during(pauseCloudGoal(CLOUD, LINE, 'goal-1'));
      await until(() => phase() === 'paused' && desk.list().length === 0);
      expect(notices()).toEqual([]);
      await during(resumeCloudGoal(CLOUD, LINE, 'goal-1', undefined, true));
      await until(() => phase() === 'active' && desk.list().length === 0);
      expect(notices()).toEqual([t().chat.goal.resumed]);
      await during(pauseCloudGoal(CLOUD, LINE, 'goal-1', true));
      await until(() => phase() === 'paused' && desk.list().length === 0);
      expect(notices()).toEqual(expect.arrayContaining([t().chat.goal.resumed, t().chat.goal.paused]));
    });
  });
});
