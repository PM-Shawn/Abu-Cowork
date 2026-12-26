import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { operationDesk } from '@/test/operationDesk';
import { createCloudFolders, registerCloudFolderMethods } from '../../../server/src/daemon/cloudFolders';
import { ID, openConversation } from '../../../server/src/daemon/testing/conversationFixture';
import { fileTransport, memoryBulk } from '../../../server/src/daemon/testing/fileServer';
import { createUploads, registerUploadMethods } from '../../../server/src/daemon/uploads';
import { workspaceDirectory } from '../../../server/src/daemon/workspaces';
import { TransferRegistry } from '../../../server/src/link/transfers';
import { markTemporary } from '../../../server/src/env/temporaryErrors';
import { getSetting } from '../../../server/src/store/settings';
import { CloudClient, type CloudTransport } from './client';
import { continueCloud, decideInput, pauseCloudGoal, resumeCloudGoal, retryNow, sendFollowUp, sendGoal, stopCloudRun } from './cloudFollowUp';
import { cloudConnection } from './connection';
import { readSnapshot } from './copyRead';
import { invokeCloud } from './bridge';
import type { DataLine } from './dataLine';
import { operationHandlers } from './operationHandlers';
import { OperationRound, releaseUpload, type OperationEnd, type OperationHandler, type OperationHandlers } from './operationRounds';
import type { LocalTask, Operation } from './operations';
import { revokeFor } from './endingRequests';

vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));

/** What the person does in a cloud conversation, as the desktop sends it and the server takes it. Only the worker is a stand-in. */
describe('a cloud conversation, from this computer to the server', () => {
  let cloud: Awaited<ReturnType<typeof openConversation>>;
  let served: ReturnType<typeof fileTransport>;
  let desk: ReturnType<typeof operationDesk>;
  let line: DataLine;
  let client: CloudClient;
  let ends: OperationEnd[];
  /** While set, requests of this method leave this computer and do not arrive. */
  let held: { method: string; texts: string[] } | null;
  const network: CloudTransport = {
    async open(server) {
      const link = await served.transport.open(server);
      return { ...link, async send(text) {
        if (held && JSON.parse(text).method === held.method) held.texts.push(text);
        else await link.send(text);
      } };
    },
  };

  beforeEach(async () => {
    cloud = await openConversation();
    const space = () => 64 * 1024 ** 3;
    const transfers = new TransferRegistry(cloud.clock, space);
    registerUploadMethods(cloud.router, createUploads(cloud.store, transfers, space));
    registerCloudFolderMethods(cloud.router, createCloudFolders(cloud.store, transfers, id => cloud.service.hasLiveAttempt(id)));
    served = fileTransport(cloud.store, { router: cloud.router, registry: cloud.registry, events: cloud.events, name: 'Laptop' });
    line = { serverId: served.identity.serverId, deviceId: served.device.deviceId, dataEpoch: getSetting(cloud.store, 'dataEpoch')! };
    desk = operationDesk(line, () => memoryBulk(transfers, line.deviceId));
    ends = [];
    held = null;
    useCloudTaskStore.setState({ conversations: {}, goals: {}, messages: {}, asking: {} });
    await connect();
  });

  afterEach(async () => {
    client.close();
    await Promise.all(served.serving);
    await cloud.close();
    vi.restoreAllMocks();
  });

  async function connect() {
    client = new CloudClient({
      server: { serverId: line.serverId, serverEndpointId: served.identity.endpointId, serverName: 'Cloud', deviceId: line.deviceId },
      appVersion: '1', platform: 'darwin', onReset: () => {}, cursor: { load: () => null, save: () => {} }, transport: desk.transport(network),
    });
    expect(await client.connect()).toBe('connected');
  }

  /** The app's own requests, without what an answer changes in the app. */
  function round() {
    const settle = async (end: OperationEnd) => { ends.push(end); return undefined; };
    const handlers: OperationHandlers = Object.fromEntries(Object.entries(operationHandlers)
      .map(([kind, handler]) => [kind, { step: (handler as OperationHandler).step, settle }]));
    return new OperationRound(client, line, { ...handlers, releaseUpload });
  }
  const drive = () => round().drive(ID);
  const answers = () => ends.map(({ outcome }) => outcome!.answer);

  function message(text: string, more: Partial<LocalTask> = {}) {
    return {
      cloudId: ID, line, messageId: randomUUID(),
      local: { conversationId: 'here', content: text, timestamp: 1, text, imagePaths: [], filePaths: [], folderPath: null, ...more },
    };
  }
  async function send(text: string, files: string[] = []): Promise<string> {
    const one = message(text, { filePaths: files });
    await sendFollowUp(one);
    await drive();
    return one.messageId;
  }

  /** Reads the conversation as the list gives it now. */
  async function read() {
    const { items } = await client.call('conversations.list', {});
    const item = items.find(({ id }) => id === ID)!;
    useCloudTaskStore.setState({ conversations: { [ID]: { ...item, listOrigin: line } as never }, goals: { [ID]: item.goal as never } });
    return item;
  }
  const running = () => vi.waitFor(async () => {
    const item = await read();
    expect(item.activeInputId).toBeDefined();
    expect(cloud.workers).toHaveLength(1);
    return item;
  });
  const queue = async () => (await read()).queuedInputs?.map(({ id, paused }) => ({ id, paused: !!paused })) ?? [];
  const rows = () => cloud.store.db.prepare('SELECT message_id AS id, state, fact FROM inputs WHERE conversation_id = ? ORDER BY rowid').all(ID);

  function table() {
    const path = join(desk.folder('Desktop'), 'table.txt');
    writeFileSync(path, 'a,b');
    return path;
  }

  it('starts a message, and the conversation names it as the one it works on', async () => {
    const messageId = await send('Go on');
    expect(ends).toMatchObject([{ outcome: { accepted: true, answer: { ok: true, replayed: false }, now: { writer: 'cloud' } } }]);
    expect((await running()).activeInputId).toBe(messageId);
    expect(desk.list()).toEqual([]);
  });

  it('puts attachments under the id of the message, in the folder of the task and in a cloud folder', async () => {
    const kept = (kind: 'upload' | 'cloudFolder' | 'empty', id: string, messageId: string) =>
      readFileSync(join(workspaceDirectory(cloud.store.dataDir, kind, id), '.abu-attachments', messageId, 'table.txt'), 'utf8');
    await read();
    const own = await send('Read this', [table()]);
    expect(answers()).toMatchObject([{ ok: true }]);
    const { workspace_kind: kind, workspace_id: workspace } = cloud.store.db.prepare('SELECT workspace_kind, workspace_id FROM conversations WHERE id = ?').get(ID)!;
    expect(kept(kind as 'upload', String(workspace), own)).toBe('a,b');

    const { folderId } = await client.call('cloudFolders.create', { name: 'Shared', clientRequestId: randomUUID() });
    cloud.store.db.prepare("UPDATE conversations SET workspace_kind = 'cloudFolder', workspace_id = ? WHERE id = ?").run(folderId, ID);
    await read();
    const shared = await send('And this', [table()]);
    expect(answers()[1]).toMatchObject({ ok: true });
    expect(kept('cloudFolder', folderId, shared)).toBe('a,b');
  });

  it('takes a message once when its answer was lost and it is sent again after a restart', async () => {
    const one = message('Go on');
    await sendFollowUp(one);
    const first = round();
    const ask = client.callRecorded.bind(client);
    vi.spyOn(client, 'callRecorded').mockImplementation(async (step, method, params, options) => {
      const reply = await ask(step, method, params, options);
      if (method !== 'tasks.send') return reply;
      first.end();
      return new Promise(() => {});
    });
    void first.drive(ID);
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    client.close();
    await desk.restart();
    await connect();
    await drive();
    expect(answers()).toMatchObject([{ ok: true, replayed: true }]);
    expect(rows()).toMatchObject([{ id: one.messageId }]);
  });

  describe('taking a message back', () => {
    const takeBack = async (op: Operation) => {
      await invokeCloud('operations.open', { operations: [revokeFor(op, 'ifNotCommitted', 'return')] });
      await drive();
      return answers().at(-1);
    };

    it('refuses the message that had not arrived, when it arrives later', async () => {
      held = { method: 'tasks.send', texts: [] };
      await sendFollowUp(message('Go on'));
      const lost = round();
      void lost.drive(ID);
      await vi.waitFor(() => expect(held!.texts).toHaveLength(1));
      held = null;
      lost.end();
      client.close();
      await connect();
      const [op] = desk.list();
      expect(await takeBack(op)).toMatchObject({ outcome: 'accepted', input: 'neverReceived' });
      await expect(client.call('tasks.send', op.params as never)).rejects.toThrow();
      expect(rows()).toEqual([]);
      expect(desk.list()).toEqual([]);
    });

    /** A message the server took and whose answer did not come. */
    async function unanswered(text: string): Promise<Operation> {
      await sendFollowUp(message(text));
      const lost = round();
      const before = rows().length;
      const spy = vi.spyOn(client, 'callRecorded').mockImplementation(async (step, method, params, options) => {
        await CloudClient.prototype.callRecorded.call(client, step, method, params, options);
        lost.end();
        return new Promise(() => {});
      });
      void lost.drive(ID);
      await vi.waitFor(() => expect(rows()).toHaveLength(before + 1));
      spy.mockRestore();
      client.close();
      await connect();
      return desk.list()[0];
    }

    it('withdraws one that waits behind the run', async () => {
      await send('First');
      await running();
      const waiting = await unanswered('Second');
      expect(await takeBack(waiting)).toMatchObject({ outcome: 'accepted', input: 'withdrawn' });
      expect(await queue()).toEqual([]);
    });

    it('leaves the message the cloud works on', async () => {
      const op = await unanswered('First');
      await running();
      expect(await takeBack(op)).toMatchObject({ outcome: 'accepted', input: 'committed' });
      expect((await read()).activeInputId).toBe((op.params.record as { messageId: string }).messageId);
    });
  });

  describe('Stop and what waits behind it', () => {
    /** One message runs and two wait. */
    async function busy() {
      await send('First');
      await running();
      const waiting = [await send('Second'), await send('Third')];
      ends = [];
      await read();
      return waiting;
    }

    it('stops the run the person saw, keeps the queue, and goes on with it in order', async () => {
      const [second, third] = await busy();
      await stopCloudRun(ID, line);
      await drive();
      expect(answers()).toMatchObject([{ ok: true, stopped: true }]);
      cloud.workers[0].exit.resolve(0);
      await vi.waitFor(async () => expect((await read()).activeInputId).toBeUndefined());
      expect(await queue()).toEqual([{ id: second, paused: true }, { id: third, paused: true }]);

      await decideInput(ID, line, { id: third }, 'drop', 'here');
      await drive();
      expect(await queue()).toEqual([{ id: second, paused: true }]);
      await continueCloud(ID, line, []);
      await drive();
      expect(answers().slice(1)).toMatchObject([{ outcome: 'accepted' }, { outcome: 'accepted' }]);
      await vi.waitFor(async () => expect((await read()).activeInputId).toBe(second));
    });

    it('stops nothing when the run the person saw is over, and stops once when its answer was lost', async () => {
      await busy();
      useCloudTaskStore.setState(({ conversations }) => ({ conversations: { [ID]: { ...conversations[ID], activeInputId: 'an earlier message' } } }));
      await stopCloudRun(ID, line);
      await drive();
      expect(answers()).toMatchObject([{ ok: true, stopped: false }]);
      expect((await read()).status).toBe('running');

      await stopCloudRun(ID, line);
      const lost = round();
      let stopped: unknown;
      const spy = vi.spyOn(client, 'callRecorded').mockImplementation(async (step, method, params, options) => {
        stopped = await CloudClient.prototype.callRecorded.call(client, step, method, params, options);
        lost.end();
        return new Promise(() => {});
      });
      void lost.drive(ID);
      await vi.waitFor(() => expect(stopped).toBeDefined());
      spy.mockRestore();
      client.close();
      await connect();
      await drive();
      expect(answers()[1]).toMatchObject({ ok: true, stopped: true, replayed: true });
    });
  });

  describe('one waiting message', () => {
    async function snapshot() {
      const read = await readSnapshot(((method, params, options) => client.call(method, params, options)) as CloudClient['call'], ID);
      if (read === null || read === 'gone') throw new Error('The conversation is in the cloud');
      return read;
    }
    const recordOf = async (messageId: string) => (await snapshot()).records.find(record => record.messageId === messageId)!;
    const decide = async (id: string, decision: 'send' | 'return' | 'drop') => decideInput(ID, line, { id, record: await recordOf(id) }, decision, 'here');

    /** Two messages wait after the person stopped the run before them; the second one has a file. */
    async function waiting() {
      await send('First');
      await running();
      const ids = [await send('Second'), await send('Third', [table()])];
      await read();
      await stopCloudRun(ID, line);
      await drive();
      cloud.workers[0].exit.resolve(0);
      await vi.waitFor(async () => expect((await read()).activeInputId).toBeUndefined());
      ends = [];
      return ids;
    }
    /** The queue gave it back to the person: its run could not start, or it broke off. */
    const givenBack = (id: string, fact: 'never' | 'mayHaveRun') => cloud.store.db
      .prepare("UPDATE inputs SET state = 'waiting', fact = ?, ran_in = ? WHERE message_id = ?").run(fact, fact === 'never' ? null : ID, id);

    it('is sent under its own id when it never ran, and once when its answer was lost', async () => {
      const [second, third] = await waiting();
      givenBack(second, 'never');
      await decide(second, 'send');
      const lost = round();
      let decided: unknown;
      const spy = vi.spyOn(client, 'callRecorded').mockImplementation(async (step, method, params, options) => {
        decided = await CloudClient.prototype.callRecorded.call(client, step, method, params, options);
        lost.end();
        return new Promise(() => {});
      });
      void lost.drive(ID);
      await vi.waitFor(() => expect(decided).toBeDefined());
      spy.mockRestore();
      client.close();
      await connect();
      await drive();
      expect(answers()).toMatchObject([{ outcome: 'accepted', replayed: true }]);
      // It goes to the end of the queue, which goes on.
      await vi.waitFor(async () => expect((await read()).activeInputId).toBe(third));
      expect(await queue()).toEqual([{ id: second, paused: false }]);
    });

    it('starts under a new id, with its file, when it may have run', async () => {
      const [, third] = await waiting();
      givenBack(third, 'mayHaveRun');
      await decide(third, 'send');
      const { newMessageId } = desk.list()[0].params as { newMessageId: string };
      await drive();
      expect(answers()).toMatchObject([{ outcome: 'accepted' }]);
      expect((await recordOf(newMessageId))).toMatchObject({
        fact: expect.stringMatching(/never|mayHaveRun/), attachments: [{ name: 'table.txt' }], origin: [{ conversationId: ID, messageId: third }],
      });
      expect(rows()).toContainEqual({ id: third, state: 'ended', fact: 'mayHaveRun' });
    });

    it('comes back with its file, and is no longer on the server', async () => {
      const [second, third] = await waiting();
      vi.spyOn(cloudConnection, 'on').mockReturnValue({ call: client.call.bind(client) } as never);
      await decide(third, 'return');
      const { filePaths, text } = desk.list()[0].local!;
      expect(text).toBe('Third');
      expect(filePaths.map(path => readFileSync(path, 'utf8'))).toEqual(['a,b']);
      await drive();
      expect(answers()).toMatchObject([{ outcome: 'accepted' }]);
      expect(await queue()).toEqual([{ id: second, paused: true }]);
    });

    it('is left alone when it has changed since the person saw it', async () => {
      const [second] = await waiting();
      const seen = await recordOf(second);
      givenBack(second, 'mayHaveRun');
      await decideInput(ID, line, { id: second, record: seen }, 'drop', 'here');
      await drive();
      expect(answers()).toMatchObject([{ outcome: 'factChanged', record: { fact: 'mayHaveRun' } }]);
      expect(await queue()).toHaveLength(2);
    });

    it('starts at once instead of at its next time when the person says so', async () => {
      const failure = new Error('The service of this machine did not answer');
      markTemporary(failure);
      vi.spyOn(cloud.driver, 'create').mockRejectedValueOnce(failure);
      const messageId = await send('First');
      const wait = await vi.waitFor(async () => {
        const { message: next } = (await snapshot()).preparation;
        expect(next).toMatchObject({ messageId, attempt: 1, retryAt: expect.any(Number) });
        return next!;
      });
      expect(cloud.workers).toHaveLength(0);
      await retryNow(ID, line, { messageId, attempt: wait.attempt });
      await drive();
      expect(answers().at(-1)).toMatchObject({ retried: true });
      expect((await running()).activeInputId).toBe(messageId);
      expect((await snapshot()).preparation).toEqual({});
    });
  });

  describe('the goal', () => {
    async function set(objective: string, replaces?: string) {
      await sendGoal(message(objective, { goalObjective: objective }), replaces);
      await drive();
      return ends.at(-1)!;
    }

    it('starts with its message, is not replaced unasked, and is replaced once the person agreed', async () => {
      const first = await set('Sort them all');
      expect(first.outcome).toMatchObject({ accepted: true, answer: { ok: true, goal: { state: { objective: 'Sort them all' } } } });
      const { id } = (await read()).goal!.state;
      expect((await set('Something else')).outcome).toMatchObject({ accepted: false, answer: { ok: false, goal: { state: { id } } } });
      expect((await set('Something else', id)).outcome).toMatchObject({ accepted: true });
      expect((await read()).goal!.state.objective).toBe('Something else');
    });

    it('pauses with the run, keeps the messages that wait, and resumes', async () => {
      await set('Sort them all');
      await running();
      const waiting = await send('And the rest');
      const { id } = (await read()).goal!.state;
      await pauseCloudGoal(ID, line, id);
      await drive();
      expect(ends.at(-1)!.outcome).toMatchObject({ accepted: true, answer: { ok: true, goal: { state: { phase: 'paused' } } }, now: { hold: 'user' } });
      cloud.workers[0].exit.resolve(0);
      await vi.waitFor(async () => expect((await read()).activeInputId).toBeUndefined());
      expect(await queue()).toEqual([{ id: waiting, paused: true }]);
      await resumeCloudGoal(ID, line, id);
      await drive();
      expect(ends.at(-1)!.outcome).toMatchObject({ accepted: true, answer: { ok: true } });
      expect((await read()).goal!.state.phase).toBe('active');
    });
  });
});
