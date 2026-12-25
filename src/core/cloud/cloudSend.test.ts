// @vitest-environment happy-dom
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RpcErrorCode } from '@abu/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { installDesktopGoalPorts } from '@/core/goal/desktopPorts';
import { format, getI18n } from '@/i18n';
import { clearAllComposerDrafts, getComposerDraftKey, readComposerDraft } from '@/stores/composerDraftStore';
import { useChatStore, waitForConversationPersistence } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useRunLocationStore } from '@/stores/runLocationStore';
import { useToastStore } from '@/stores/toastStore';
import { scriptedConnection, scriptedServer, type ScriptedReply } from '@/test/cloudLink';
import { LINE, nowOf, uuid } from '@/test/cloudOperations';
import { createMemoryConversationFs } from '@/test/conversationWriterMemoryFs';
import { operationDesk } from '@/test/operationDesk';
import {
  putOfferBack, retrySend, runOfferHere, runSendHere, sendNewTask, stopSend, watchSends, type NewCloudTask,
} from './cloudSend';
import { cloudConnection } from './connection';
import { useHandoffStore } from './handoffStore';
import { holdUntilSendsRead } from './localDispatchHandoff';
import { operationHandlers } from './operationHandlers';
import { RETRY_MS, startRound } from './operationRounds';
import type { Operation } from './operations';
import { AWAY_MS, BUSY_MS } from './sendRecords';

const disk = await vi.hoisted(async () => (await import('@/test/cloudDeskFiles')).newDesk());
vi.mock('@/core/session/conversationFsRenderer', async () => ({ rendererConversationFs: (await import('@/test/cloudDeskFiles')).deskFiles(disk) }));
vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));

const realTimeout = setTimeout;
const SERVER = { serverId: LINE.serverId, deviceId: LINE.deviceId, serverName: 'Office', serverEndpointId: 'endpoint' };
type Script = (method: string, params: Record<string, unknown>) => ScriptedReply | Promise<ScriptedReply>;
const refused = (code: number): ScriptedReply => ({ error: { code, message: 'Refused' } });
const revoked = (input: 'neverReceived' | 'withdrawn' | 'committed', conversation: 'none' | 'removed' | 'kept' = 'none', now = {}): ScriptedReply =>
  ({ result: { outcome: 'accepted', input, conversation, replayed: false, now: nowOf(now) } });

/** The conversations of the tasks the server has taken. */
const created = new Set<string>();

/** The answers of a server that has room and starts every task. */
function working(method: string, params: Record<string, unknown>): ScriptedReply {
  if (method === 'tasks.create') created.add(params.conversationId as string);
  switch (method) {
    case 'uploads.begin': return { result: {
      uploadId: 'upload-1', missing: [...new Set((params.files as { chunks?: string[] }[]).flatMap(({ chunks = [] }) => chunks))],
      freeBytes: 2 ** 40, capacityKind: 'disk',
    } };
    case 'uploads.put': return { result: { transferId: 'transfer-1', kind: 'upload', offset: 0 } };
    case 'uploads.commit': return { result: { workspaceId: 'workspace-1' } };
    case 'uploads.release': return { result: { state: 'released' } };
    case 'cloudFolders.files.put': return { result: { transferId: 'transfer-2', kind: 'upload', offset: 0 } };
    case 'tasks.create': return { result: {
      conversationId: params.conversationId, input: 'queued', replayed: false, now: nowOf(), queuePosition: 0,
      record: {
        conversationId: params.conversationId, messageId: params.messageId, origin: [], source: 'user', hidden: false, digest: params.attachmentsDigest,
        body: { content: params.message, timestamp: 1 }, attachments: [], fact: 'never',
      },
    } };
    case 'handoff.pending': return { result: { items: [], nextAfter: null } };
    case 'conversations.snapshot':
    case 'handoff.readCopy': return refused(RpcErrorCode.notFound);
    case 'conversations.list': return { result: {
      items: [...created].map(id => ({
        id, title: 'Task', location: 'cloud', locationCurrent: true, status: 'queued', updatedAt: 1, contentRevision: 1, workspaceKind: 'upload',
      })), deletedIds: [], deletedCursor: 0,
    } };
    default: throw new Error(`Unexpected request ${method}`);
  }
}

describe('a new cloud task, from its message to its place', () => {
  let desk: ReturnType<typeof operationDesk>;
  let server: ReturnType<typeof scriptedServer>;
  let connection: ReturnType<typeof scriptedConnection>;
  let sends: ReturnType<typeof watchSends>;
  let localId: string;
  /** The id of the message. The writer of conversations knows each id once. */
  let first: string;
  let sent = 0;
  let script: Script;
  const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  const shown = () => useCloudTaskStore.getState().sends[localId];
  const offer = () => useCloudTaskStore.getState().offers[localId];
  const messages = () => useChatStore.getState().conversations[localId]?.messages ?? [];
  const yes = async () => true;

  /** Waits until `check` holds; the files of a task are read on real threads. */
  async function until(check: () => unknown): Promise<void> {
    for (let turn = 0; turn < 600; turn += 1) {
      if (check()) return;
      await settle(5);
      await new Promise(resolve => { realTimeout(resolve, 1); });
    }
    throw new Error(`Never happened: ${check}; shown ${JSON.stringify(shown())}; records ${JSON.stringify(desk.list())}; sent ${server.requests.map(({ method }) => method)}`);
  }

  /** Lets `work` go on to its end: this computer writes its conversations on timers. */
  async function during(work: Promise<unknown>): Promise<void> {
    let over = false;
    const end = work.finally(() => { over = true; });
    end.catch(() => {});
    await until(() => over);
    await end;
  }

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
    sends = watchSends();
    holdUntilSendsRead(sends.ready);
    connection.start();
  }

  function task(more: Partial<NewCloudTask['local']> = {}, rest: Partial<NewCloudTask> = {}): NewCloudTask {
    return {
      messageId: first, task: { message: 'Sort the receipts', permissionMode: 'smart', model: { providerId: 'p', modelId: 'm' } },
      local: { conversationId: localId, content: 'Sort the receipts', timestamp: 1, text: 'Sort the receipts', imagePaths: [], filePaths: [], folderPath: null, ...more },
      ...rest,
    };
  }

  function receipts() {
    const folder = desk.folder('Receipts');
    writeFileSync(join(folder, 'march.txt'), '12 EUR');
    return folder;
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    vi.mocked(runAgentLoopDispatched).mockReset().mockResolvedValue({ reason: 'completed' } as never);
    useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null });
    useHandoffStore.setState({ conversations: {}, sent: {}, serverConversations: {}, writableOn: {} });
    useCloudTaskStore.setState({ links: {}, conversations: {}, goals: {}, sends: {}, offers: {}, uploadRequests: {} });
    useToastStore.setState({ toasts: [] });
    disk.fs = createMemoryConversationFs();
    first = uuid(++sent);
    localId = useChatStore.getState().createConversation();
    useChatStore.getState().addMessage(localId, { id: first, role: 'user', content: 'Sort the receipts', timestamp: 1 });
    await during(waitForConversationPersistence(localId));
    desk = operationDesk(LINE);
    server = scriptedServer(SERVER);
    server.restore(LINE.dataEpoch);
    created.clear();
    script = working;
    server.answerWith((method, params) => script(method, params));
    open();
    await until(() => connection.getSnapshot().status === 'connected');
  });

  afterEach(async () => {
    sends.stop();
    connection.stop();
    // What the conversation still writes is written on this test's clock.
    await during(waitForConversationPersistence(localId));
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearAllComposerDrafts();
  });

  it('sends the folder and creates one task, which the conversation then shows', async () => {
    await sendNewTask(task({ folderPath: receipts() }));
    await until(() => useCloudTaskStore.getState().links[localId]);
    const [create] = server.sent('tasks.create');
    expect(server.sent('tasks.create')).toHaveLength(1);
    expect(useCloudTaskStore.getState().links[localId]).toEqual({ cloudId: create.conversationId, serverId: SERVER.serverId });
    expect(shown()).toBeUndefined();
    await until(() => desk.list().length === 0);
    expect(messages().filter(({ role }) => role === 'user')).toHaveLength(1);
  });

  it('asks for the same task again after its answer was lost with the connection', async () => {
    script = (method, params) => {
      if (method !== 'tasks.create') return working(method, params);
      script = working;
      server.drop();
      return undefined;
    };
    await sendNewTask(task());
    await until(() => useCloudTaskStore.getState().links[localId]);
    const asked = server.sent('tasks.create');
    expect(asked).toHaveLength(2);
    expect(asked[1]).toEqual(asked[0]);
  });

  it('goes on after a restart, with a message the computer had not saved', async () => {
    server.setReachable(false);
    server.drop();
    await until(() => connection.getSnapshot().status !== 'connected');
    await sendNewTask(task({ folderPath: receipts() }));
    sends.stop();
    connection.stop();
    await desk.restart();
    useCloudTaskStore.setState({ sends: {}, offers: {} });
    disk.fs = createMemoryConversationFs();
    useChatStore.setState(state => ({ conversations: { ...state.conversations, [localId]: { ...state.conversations[localId], messages: [] } } }));
    server.setReachable(true);
    open();
    await during(sends.ready);
    expect(messages().map(({ id }) => id)).toEqual([first]);
    await until(() => useCloudTaskStore.getState().links[localId]);
    expect(server.sent('tasks.create')).toHaveLength(1);
  });

  it('says that it waits for the server only once the connection has been away for a while', async () => {
    server.setReachable(false);
    server.drop();
    await until(() => connection.getSnapshot().status !== 'connected');
    await sendNewTask(task());
    await until(() => shown()?.opId);
    await settle(AWAY_MS + 50);
    await until(() => shown()?.phase === 'failed');
    expect(shown()).toMatchObject({ failure: { kind: 'waiting', asked: false } });
  });

  it('keeps a refused task where it is until the person tries again', async () => {
    script = (method, params) => (method === 'tasks.create' ? refused(RpcErrorCode.noModelConfigured) : working(method, params));
    await sendNewTask(task());
    await until(() => shown()?.phase === 'failed');
    await settle(RETRY_MS * 20);
    expect(server.sent('tasks.create')).toHaveLength(1);
    script = working;
    await during(retrySend(localId));
    await until(() => useCloudTaskStore.getState().links[localId]);
    const asked = server.sent('tasks.create');
    expect(asked[1]).toEqual(asked[0]);
  });

  it('reads a folder again that changed before it was sent, and runs the task once', async () => {
    const folder = receipts();
    server.setReachable(false);
    server.drop();
    await until(() => connection.getSnapshot().status !== 'connected');
    await sendNewTask(task({ folderPath: folder }));
    writeFileSync(join(folder, 'march.txt'), '12 EUR and 30 EUR');
    script = (method, params) => (method === 'inputs.revoke' ? revoked('neverReceived') : working(method, params));
    server.setReachable(true);
    await until(() => shown()?.failure?.kind === 'sourceChanged');
    expect(server.sent('tasks.create')).toEqual([]);
    await during(retrySend(localId));
    await until(() => useCloudTaskStore.getState().links[localId]);
    expect(server.sent('tasks.create')).toHaveLength(1);
    await until(() => desk.list().length === 0);
  });

  describe('taking the task back', () => {
    /** A task whose request the server does not answer. */
    async function asked() {
      script = (method, params) => (method === 'tasks.create' ? undefined : working(method, params));
      await sendNewTask(task());
      await until(() => server.sent('tasks.create').length === 1 && shown()?.opId);
    }
    const answering = (reply: ScriptedReply) => {
      script = (method, params) => (method === 'inputs.revoke' ? reply : method === 'tasks.create' ? undefined : working(method, params));
    };

    it('runs the message here, in its place, once the server has not got it', async () => {
      await asked();
      answering(revoked('neverReceived'));
      await during(runSendHere(localId, yes));
      await until(() => vi.mocked(runAgentLoopDispatched).mock.calls.length === 1);
      expect(runAgentLoopDispatched).toHaveBeenCalledWith(localId, 'Sort the receipts', expect.objectContaining({ handoffMessageId: first, loopId: first }));
      expect(messages()).toMatchObject([{ id: first, runId: first }]);
      expect(shown()).toBeUndefined();
      expect(offer()).toBeUndefined();
      expect(desk.act('operations.offers')).toEqual([]);
      const [create] = server.sent('tasks.create');
      expect(server.sent('inputs.revoke')).toMatchObject([{
        conversationId: create.conversationId, messageId: first, sourceKind: 'create', sourceRequestId: create.clientRequestId, mode: 'ifNotCommitted',
      }]);
    });

    it('runs the message here, once, when another computer deleted its task before it began', async () => {
      await asked();
      answering(revoked('withdrawn', 'removed', { deleted: true, writer: 'none' }));
      await during(runSendHere(localId, yes));
      await until(() => vi.mocked(runAgentLoopDispatched).mock.calls.length === 1);
      await settle(RETRY_MS * 20);
      expect(runAgentLoopDispatched).toHaveBeenCalledOnce();
      expect(messages()).toMatchObject([{ id: first, runId: first }]);
      expect(useCloudTaskStore.getState().links[localId]).toBeUndefined();
    });

    it('sends nothing when the person thinks better of it', async () => {
      await asked();
      useRunLocationStore.getState().setLastRunLocation('cloud');
      await during(runSendHere(localId, async () => false));
      await settle(RETRY_MS);
      expect(useRunLocationStore.getState().lastRunLocation).toBe('cloud');
      expect(server.sent('inputs.revoke')).toEqual([]);
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
    });

    it('shows the task of the cloud when it had begun', async () => {
      await asked();
      answering(revoked('committed', 'kept'));
      await during(runSendHere(localId, yes));
      await until(() => useCloudTaskStore.getState().links[localId]);
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
    });

    it('offers the message after Stop: it runs here on a press, once', async () => {
      await asked();
      answering(revoked('withdrawn', 'removed'));
      await during(stopSend(localId));
      await until(() => offer());
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
      expect(shown()).toBeUndefined();
      await during(Promise.all([runOfferHere(localId), runOfferHere(localId)]));
      await until(() => vi.mocked(runAgentLoopDispatched).mock.calls.length > 0);
      expect(runAgentLoopDispatched).toHaveBeenCalledTimes(1);
      expect(offer()).toBeUndefined();
    });

    it('puts an offered message back into the message field with its files', async () => {
      const attached = join(desk.folder('Desktop'), 'table.txt');
      writeFileSync(attached, 'a,b');
      script = (method, params) => (method === 'tasks.create' ? undefined : method === 'inputs.revoke' ? revoked('neverReceived') : working(method, params));
      await sendNewTask(task({ filePaths: [attached] }));
      await until(() => server.sent('tasks.create').length === 1);
      await during(stopSend(localId));
      await until(() => offer());
      await during(putOfferBack(localId));
      const draft = readComposerDraft(getComposerDraftKey(localId));
      expect(draft).toMatchObject({ text: 'Sort the receipts', files: [{ path: attached, name: 'table.txt' }] });
      expect(messages()).toEqual([]);
      expect(desk.act('operations.offers')).toMatchObject([{ editing: true, aside: true, task: { text: 'Sort the receipts', filePaths: [attached] } }]);
    });

    it('keeps an offer over a restart and drops it once a run has the message', async () => {
      await asked();
      answering(revoked('neverReceived'));
      await during(stopSend(localId));
      await until(() => offer());
      sends.stop();
      useCloudTaskStore.setState({ offers: {} });
      sends = watchSends();
      await during(sends.ready);
      expect(offer()).toMatchObject({ messageId: first });
      sends.stop();
      useChatStore.getState().updateUserMessageRun(localId, first, { state: 'pending', runId: first });
      sends = watchSends();
      await during(sends.ready);
      expect(offer()).toBeUndefined();
      expect(desk.act('operations.offers')).toEqual([]);
    });

    it('runs a task here at once while nothing of it has left this computer', async () => {
      server.setReachable(false);
      server.drop();
      await until(() => connection.getSnapshot().status !== 'connected');
      await sendNewTask(task());
      const ask = vi.fn(yes);
      await during(runSendHere(localId, ask));
      await until(() => vi.mocked(runAgentLoopDispatched).mock.calls.length === 1);
      expect(ask).not.toHaveBeenCalled();
      expect(desk.list()).toEqual([]);
    });

    it('waits for the server when the task leaves this computer just as the person takes it back', async () => {
      server.setReachable(false);
      server.drop();
      await until(() => connection.getSnapshot().status !== 'connected');
      await sendNewTask(task());
      script = (method, params) => (method === 'inputs.revoke' || method === 'tasks.create' ? undefined : working(method, params));
      const [op] = desk.list();
      const shell = (globalThis as unknown as { __ABU_SHELL__: { cloud(action: string, request?: object): Promise<unknown> } }).__ABU_SHELL__;
      const host = shell.cloud;
      let reads = 0;
      // The connection returns, and the request is written, between the two reads of the record.
      shell.cloud = async (action, request) => {
        if (action === 'operations.list' && ++reads === 2) {
          shell.cloud = host;
          server.setReachable(true);
          await until(() => server.sent('tasks.create').length === 1);
        }
        return host(action, request);
      };
      const ask = vi.fn(yes);
      await during(runSendHere(localId, ask));
      await settle(RETRY_MS);
      expect(server.sent('tasks.create')).toHaveLength(1);
      expect(server.sent('inputs.revoke').length).toBeGreaterThan(0);
      expect(desk.list().map(({ opId }) => opId)).toContain(op.opId);
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
    });

    it('asks before it runs a task here that the server may have, and withdraws it once the server is back', async () => {
      await asked();
      server.setReachable(false);
      server.drop();
      await until(() => connection.getSnapshot().status !== 'connected');
      const ask = vi.fn(async () => false);
      await during(runSendHere(localId, ask));
      expect(ask).toHaveBeenCalledWith('repeat');
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
      expect(desk.list()).toHaveLength(1);

      await during(runSendHere(localId, yes));
      await until(() => vi.mocked(runAgentLoopDispatched).mock.calls.length === 1);
      expect(shown()).toBeUndefined();
      answering(revoked('withdrawn', 'removed'));
      server.setReachable(true);
      await until(() => desk.list().length === 0);
      expect(server.sent('inputs.revoke')).toMatchObject([{ mode: 'ifNotCommitted' }]);
      expect(runAgentLoopDispatched).toHaveBeenCalledTimes(1);
      expect(offer()).toBeUndefined();
    });

    it('starts nothing by itself when the answer comes after the person was told to wait', async () => {
      await asked();
      let answer!: (reply: ScriptedReply) => void;
      script = (method, params) => (method === 'inputs.revoke' ? new Promise(resolve => { answer = resolve; })
        : method === 'tasks.create' ? undefined : working(method, params));
      await during(runSendHere(localId, yes));
      await until(() => server.sent('inputs.revoke').length === 1);
      await settle(BUSY_MS + 50);
      await until(() => shown()?.phase === 'failed');
      expect(shown()).toMatchObject({ failure: { kind: 'unconfirmed', busy: true } });
      answer(revoked('neverReceived'));
      await until(() => offer());
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
    });

    it('takes back the task of a conversation that was deleted here, whatever became of it', async () => {
      await asked();
      answering(revoked('withdrawn', 'removed'));
      await during(Promise.resolve(useChatStore.getState().deleteConversation(localId)));
      await until(() => server.sent('inputs.revoke').length === 1);
      expect(server.sent('inputs.revoke')).toMatchObject([{ mode: 'always' }]);
      await until(() => desk.list().length === 0);
      expect(useCloudTaskStore.getState().sends).toEqual({});
      expect(useCloudTaskStore.getState().offers).toEqual({});
    });
  });

  it('sends attachments for a cloud folder into the folder of the message', async () => {
    const attached = join(desk.folder('Desktop'), 'table.txt');
    writeFileSync(attached, 'a,b');
    await sendNewTask(task({ filePaths: [attached] }, { cloudFolderId: 'folder-1' }));
    await until(() => useCloudTaskStore.getState().links[localId]);
    const [create] = server.sent('tasks.create');
    expect(server.sent('cloudFolders.files.put')).toMatchObject([{
      folderId: 'folder-1', path: `.abu-attachments/${first}/table.txt`, conversationId: create.conversationId, messageId: first,
    }]);
    expect(create).toMatchObject({ workspace: { kind: 'cloudFolder', cloudFolderId: 'folder-1' } });
  });

  it('sends the files again as a new upload once the server has released the one it no longer uses', async () => {
    let gone = true;
    script = (method, params) => {
      if (method === 'tasks.create' && gone) {
        gone = false;
        return refused(RpcErrorCode.uploadGone);
      }
      return working(method, params);
    };
    await sendNewTask(task({ folderPath: receipts() }));
    await until(() => useCloudTaskStore.getState().links[localId]);
    const [before, after] = server.sent('uploads.begin');
    expect(after.clientRequestId).not.toBe(before.clientRequestId);
    expect(server.sent('uploads.release')).toEqual([expect.objectContaining({ beginRequestId: before.clientRequestId })]);
    const methods = server.requests.map(({ method }) => method);
    expect(methods.indexOf('uploads.release')).toBeLessThan(methods.lastIndexOf('uploads.begin'));
    const [asked, again] = server.sent('tasks.create');
    expect([asked.conversationId, asked.messageId]).toEqual([again.conversationId, again.messageId]);
  });

  it('waits with the files while the server has no room, and sends them on a press', async () => {
    script = (method, params) => (method === 'uploads.begin'
      ? { result: { noSpace: true, neededBytes: 50, freeBytes: 10, capacityKind: 'disk' } } : working(method, params));
    await sendNewTask(task({ folderPath: receipts() }));
    await until(() => shown()?.phase === 'noSpace');
    expect(shown()).toMatchObject({ neededBytes: 50, freeBytes: 10 });
    script = working;
    await during(retrySend(localId));
    await until(() => useCloudTaskStore.getState().links[localId]);
  });

  it('keeps a task whose upload the server turns away for too many others, and sends it on a press', async () => {
    script = (method, params) => (method === 'uploads.begin' ? refused(RpcErrorCode.tooManyUploads) : working(method, params));
    await sendNewTask(task({ folderPath: receipts() }));
    await until(() => shown()?.phase === 'failed');
    expect(shown()).toMatchObject({ failure: { kind: 'tooManyUploads' } });
    script = working;
    await during(retrySend(localId));
    await until(() => useCloudTaskStore.getState().links[localId]);
    expect(server.sent('tasks.create')).toHaveLength(1);
  });

  it('takes back a task whose conversation was deleted while its files were read', async () => {
    script = (method, params) => (method === 'inputs.revoke' ? revoked('neverReceived') : working(method, params));
    const sending = sendNewTask(task({ folderPath: receipts() }));
    useChatStore.getState().deleteConversation(localId);
    await during(sending);
    await until(() => desk.list().length === 0);
    expect(useCloudTaskStore.getState().links).toEqual({});
    expect(useCloudTaskStore.getState().sends).toEqual({});
  });

  it('sends nothing to a server other than the one the task was meant for', async () => {
    server.setReachable(false);
    server.drop();
    await until(() => connection.getSnapshot().status !== 'connected');
    await sendNewTask(task());
    server.restore('data-2');
    server.setReachable(true);
    await until(() => shown()?.failure?.kind === 'otherServer');
    expect(server.sent('tasks.create')).toEqual([]);
    expect((desk.list() as Operation[])[0].state).toBe('prepared');
  });

  it('says why files could not be read, keeps the message, and reads them again on a press', async () => {
    const folder = join(desk.home, 'folders', 'Later');
    await sendNewTask(task({ folderPath: folder }));
    expect(shown()).toMatchObject({ phase: 'failed' });
    expect(shown()?.opId).toBeUndefined();
    expect(desk.list()).toEqual([]);
    writeFileSync(join(desk.folder('Later'), 'a.txt'), 'x');
    await during(retrySend(localId));
    await until(() => useCloudTaskStore.getState().links[localId]);
    expect(server.sent('tasks.create')).toHaveLength(1);
  });

  describe('with a goal', () => {
    const objective = 'Sort the receipts';
    const goalTask = (more: Partial<NewCloudTask['local']> = {}) => {
      const plain = task({ goalObjective: objective, ...more });
      return { ...plain, task: { ...plain.task, goal: { objective } } };
    };

    it('starts the goal of the task in the cloud, and says so once', async () => {
      script = (method, params) => {
        const answer = working(method, params);
        if (method !== 'tasks.create') return answer;
        const { goalId } = params.goal as { goalId: string };
        return { result: { ...(answer as { result: object }).result, goal: {
          state: {
            id: goalId, revision: 1, objective, phase: 'active', maxRounds: 256, roundsStarted: 0, consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 1,
          },
          activation: { goalId, armed: true, armedAt: 1, armedRevision: 1 },
        } } };
      };
      await sendNewTask(goalTask());
      await until(() => useCloudTaskStore.getState().links[localId]);
      expect(server.sent('tasks.create')).toMatchObject([{ message: objective, goal: { objective, goalId: expect.any(String) } }]);
      expect(useToastStore.getState().toasts).toMatchObject([{ type: 'success', title: format(getI18n().chat.goal.created, { objective }) }]);
      // The goal is the cloud's: this computer keeps none and drives none.
      expect(useChatStore.getState().conversations[localId].goal).toBeUndefined();
    });

    it('sets the goal on this computer when its task runs here, and names the files of its message', async () => {
      installDesktopGoalPorts();
      script = (method, params) => (method === 'inputs.revoke' ? revoked('neverReceived') : working(method, params));
      server.setReachable(false);
      server.drop();
      await until(() => connection.getSnapshot().status !== 'connected');
      const attached = join(desk.folder('Desktop'), 'table.txt');
      writeFileSync(attached, 'a,b');
      await sendNewTask(goalTask({ filePaths: [attached] }));
      await during(runSendHere(localId, yes));
      await until(() => vi.mocked(runAgentLoopDispatched).mock.calls.length > 0);
      expect(runAgentLoopDispatched).toHaveBeenCalledExactlyOnceWith(localId, expect.stringContaining('table.txt'), expect.objectContaining({ handoffMessageId: first }));
      expect(useChatStore.getState().conversations[localId].goal).toMatchObject({ objective, phase: 'active' });
      expect(messages().filter(({ role }) => role === 'user').map(({ content }) => content)).toEqual([objective]);
    });
  });

  it('does not try a task whose files could not be read on another server', async () => {
    await sendNewTask(task({ folderPath: join(desk.home, 'folders', 'Later') }));
    expect(shown()).toMatchObject({ phase: 'failed' });
    writeFileSync(join(desk.folder('Later'), 'a.txt'), 'x');
    const now = connection.getSnapshot();
    vi.spyOn(connection, 'getSnapshot').mockReturnValue({ ...now, dataEpoch: 'data-9', server: { ...now.server!, serverId: 'other', deviceId: 'other' } });
    await during(retrySend(localId));
    expect(shown()?.failure).toEqual({ kind: 'otherServer' });
    expect(desk.list()).toEqual([]);
  });
});
