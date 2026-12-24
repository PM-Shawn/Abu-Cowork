import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudHostError } from './bridge';
import { pendingDatabase } from '@/test/pendingDatabase';
import {
  CLOSE_REMOVED, CloudClient, CloudDataChangedError, CloudDisconnectedError, CloudRequestTimeoutError, CloudRequestWithdrawnError, COPY_REQUEST_TIMEOUT_MS, type CloudLink, type PairedServer,
} from './client';
import { scriptedConnection, scriptedServer, type ScriptedReply } from '@/test/cloudLink';
import type { DataLine } from './dataLine';
import { useHandoffStore } from './handoffStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import hello from '../../../protocol/fixtures/v2/session.hello.response.json';
import toCloud from '../../../protocol/fixtures/v1/handoff.toCloud.request.json';
import { methods, RpcErrorCode } from '@abu/protocol';
import { clearInputQueue, getQueuedInputs, isUserInputQueuePaused } from '@/core/agent/userInputQueue';
import { getLanguageSetting, setLanguage } from '@/i18n';
import { useToastStore } from '@/stores/toastStore';
import { CloudConnection, RECONNECT_DELAYS_MS, type CloudConnectionDeps } from './connection';

const SERVER: PairedServer = { deviceId: 'd1', serverId: 's1', serverName: 'Office', serverEndpointId: 'e1', ownAddress: '127.0.0.1' };

function deps(overrides: Partial<CloudConnectionDeps> = {}): CloudConnectionDeps {
  return {
    register: async () => ({ kind: 'offline' }),
    loadServer: async () => SERVER,
    forgetServer: async () => null,
    transport: { open: async () => { throw new CloudHostError('unreachable', 'no route'); } },
    cursor: () => ({ load: () => null, save: () => {} }),
    zones: { cn: null, global: null },
    appVersion: '0.63.0',
    platform: () => 'darwin',
    newRequestId: () => '7d1f0a2e-3c4b-4d5e-8f60-718293a4b5c6',
    ...overrides,
  };
}

describe('CloudConnection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    let database: ReturnType<typeof pendingDatabase> | undefined;
    vi.stubGlobal('__ABU_SHELL__', { cloud: async (action: string, request: Record<string, unknown>) =>
      ({ ok: true, value: (database ??= pendingDatabase()).dispatch(action, request) }) });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([[1, 'serverTooOld'], [3, 'clientTooOld']] as const)(
    'stops at hello and displays the update direction for protocol %i', async (version, expected) => {
      const reply = Promise.withResolvers<string[]>();
      const closed = Promise.withResolvers<{ closeCode: null }>();
      const sent: string[] = [];
      let greeting = true;
      const connection = new CloudConnection(deps({ transport: { open: async () => ({
        async send(line) {
          const { id, method, params } = JSON.parse(line);
          sent.push(method);
          expect(params).toMatchObject({ protocolVersion: 2, minServerProtocol: 2 });
          reply.resolve([JSON.stringify({ ...hello, id, result: {
            ...hello.result, serverId: SERVER.serverId, protocolVersion: version, minClientProtocol: version,
          } })]);
        },
        read() {
          if (!greeting) return closed.promise;
          greeting = false;
          return reply.promise;
        },
        close: () => closed.resolve({ closeCode: null }),
      }) } }));
      try {
        await connection.start();
        expect(connection.getSnapshot().status).toBe(expected);
        expect(sent).toEqual(['session.hello']);
      } finally {
        connection.stop();
      }
    });

  it('delivers live output without moving the saved event cursor and isolates malformed frames', async () => {
    const server = scriptedServer(SERVER);
    const save = vi.fn();
    const connection = scriptedConnection(SERVER, server.transport, { cursor: () => ({ load: () => null, save }) });
    const receive = vi.fn();
    const unsubscribe = connection.onOutput(receive);
    const ordinary = vi.fn();
    const stop = connection.onEvent(ordinary);
    try {
      await connection.start();
      save.mockClear();
      const payload = { conversationId: 'c', runId: 'r', attemptId: 'a', number: 1, frames: [] };
      server.emit('conversation.output', payload, 'c');
      server.emit('conversation.output', { ...payload, frames: [{ p: 'session' }] }, 'c');
      await vi.advanceTimersByTimeAsync(0);
      expect(receive.mock.calls.map(([event]) => event.payload)).toEqual([payload, null]);
      expect(ordinary).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(connection.getSnapshot().status).toBe('connected');
    } finally {
      unsubscribe();
      stop();
      connection.stop();
    }
  });

  it.each(['receipt timeout', 'send error'])('sends the measured request and closes the link after a handoff %s', async failure => {
    const helloReply = Promise.withResolvers<string[]>();
    const closed = Promise.withResolvers<{ closeCode: null }>();
    let greeted = false;
    const send = vi.fn(async (line: string) => {
      const request = JSON.parse(line);
      if (request.method === 'session.hello') helloReply.resolve([JSON.stringify({ ...hello, id: request.id })]);
      else if (failure === 'send error') throw new Error('Transport lost');
    });
    const client = new CloudClient({ server: SERVER, appVersion: '1', platform: 'darwin', onReset: () => {},
      cursor: { load: () => null, save: () => {} }, transport: { open: async () => ({
        send, read: () => { if (greeted) return closed.promise; greeted = true; return helloReply.promise; },
        close: () => closed.resolve({ closeCode: null }),
      }) } });
    await client.connect();
    const request = client.prepareCall('handoff.toCloud', methods['handoff.toCloud'].params.parse(toCloud.params));
    const receipt = expect(request.send()).rejects.toThrow();
    expect(send).toHaveBeenLastCalledWith(request.line);
    if (failure === 'receipt timeout') {
      await vi.advanceTimersByTimeAsync(59_999);
      expect(client.state).toBe('connected');
      await vi.advanceTimersByTimeAsync(1);
    }
    await receipt;
    expect(client.state).toBe('disconnected');
  });

  it('gives up a request whose caller withdraws it: the client keeps nothing of it and drops the answer that comes late', async () => {
    const server = scriptedServer(SERVER);
    const answers: Array<(reply: ScriptedReply) => void> = [];
    server.answerWith(() => new Promise<ScriptedReply>((resolve) => { answers.push(resolve); }));
    const connection = scriptedConnection(SERVER, server.transport);
    const inFlight = () => (connection as unknown as { client: { pending: Map<number, unknown> } }).client.pending.size;
    await connection.start();
    try {
      const { call } = connection.on(connection.currentLine());
      const caller = new AbortController();
      const withdrawn = expect(call('conversations.list', {}, { signal: caller.signal })).rejects.toBeInstanceOf(CloudRequestWithdrawnError);
      await vi.advanceTimersByTimeAsync(0);
      expect(server.sent('conversations.list')).toHaveLength(1);
      expect(inFlight()).toBe(1);

      caller.abort();
      await withdrawn;
      expect(inFlight()).toBe(0);
      answers[0]({ result: { items: [], deletedIds: [], deletedCursor: 0 } });
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.getSnapshot().status).toBe('connected');

      // A request withdrawn before it leaves is not sent.
      await expect(call('conversations.list', {}, { signal: caller.signal })).rejects.toBeInstanceOf(CloudRequestWithdrawnError);
      expect(server.sent('conversations.list')).toHaveLength(1);
      expect(inFlight()).toBe(0);

      // A request nobody withdraws is answered as before.
      const kept = call('conversations.list', {}, { signal: new AbortController().signal });
      await vi.advanceTimersByTimeAsync(0);
      answers[1]({ result: { items: [], deletedIds: ['gone'], deletedCursor: 1 } });
      await expect(kept).resolves.toEqual({ items: [], deletedIds: ['gone'], deletedCursor: 1 });
      expect(inFlight()).toBe(0);
    } finally { connection.stop(); }
  });

  describe('beforeRuns', () => {
    const ID = '00000000-0000-4000-8000-000000000104';
    const send = (connection: CloudConnection) => connection.on(connection.currentLine()).call('tasks.send', { conversationId: 'c1', message: 'Go on.', clientRequestId: ID });
    async function open() {
      const server = scriptedServer(SERVER);
      server.answerWith((method, { schedule }) => ({ result: method === 'schedules.upsert' ? { schedule } : { ok: true } }));
      const connection = scriptedConnection(SERVER, server.transport);
      const prepared = Promise.withResolvers<void>();
      const prepare = vi.fn(() => prepared.promise);
      const stopPreparing = connection.beforeRuns(prepare);
      await connection.start();
      return { server, connection, prepared, prepare, stopPreparing };
    }

    it('holds a message until the preparation has ended', async () => {
      const { server, connection, prepared, stopPreparing } = await open();
      try {
        const sending = send(connection);
        await vi.advanceTimersByTimeAsync(0);
        expect(server.sent('tasks.send')).toHaveLength(0);
        prepared.resolve();
        await expect(sending).resolves.toEqual({ ok: true });
        expect(server.sent('tasks.send')).toHaveLength(1);

        stopPreparing();
        await expect(send(connection)).resolves.toEqual({ ok: true });
      } finally { connection.stop(); }
    });

    it('prepares for a queue that goes on, and for no other change of the queue', async () => {
      const { connection, prepared, prepare } = await open();
      prepared.resolve();
      const change = (action: 'cancel' | 'defer' | 'resume') => connection.on(connection.currentLine()).call('tasks.queue', {
        conversationId: 'c1', clientRequestId: ID,
        change: action === 'resume' ? { action, inputIds: [ID] } : { action, inputId: ID },
      });
      try {
        await change('cancel');
        await change('defer');
        expect(prepare).not.toHaveBeenCalled();
        await change('resume');
        expect(prepare).toHaveBeenCalledOnce();
      } finally { connection.stop(); }
    });

    it('waits for every preparation, also for a schedule and for a team a conversation gets', async () => {
      const { server, connection, prepared, prepare } = await open();
      const other = Promise.withResolvers<void>();
      const stopOther = connection.beforeRuns(() => other.promise);
      const configure = (teamId: string | null) => connection.on(connection.currentLine())
        .call('tasks.configure', { conversationId: 'c1', clientRequestId: ID, teamId });
      try {
        const naming = configure('team-1');
        prepared.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(server.sent('tasks.configure')).toHaveLength(0);
        other.resolve();
        await naming;
        expect(prepare).toHaveBeenCalledTimes(1);
        await configure(null);
        expect(prepare).toHaveBeenCalledTimes(1);

        const { call } = connection.automationSession()!;
        await call('schedules.delete', { scheduleId: 's1', clientRequestId: ID });
        expect(prepare).toHaveBeenCalledTimes(1);
        await call('schedules.upsert', { schedule: {
          id: 's1', name: 'Report', prompt: 'Report', schedule: { frequency: 'manual' }, status: 'active', location: 'cloud',
          createdAt: 1, updatedAt: 1, totalRuns: 0, runs: [], timezone: 'UTC', teamId: 'team-1',
        }, clientRequestId: ID });
        expect(prepare).toHaveBeenCalledTimes(2);
        stopOther();
        await connection.prepareRuns();
        expect(prepare).toHaveBeenCalledTimes(3);
      } finally { connection.stop(); }
    });

    it('sends nothing over a connection the caller has not seen', async () => {
      const { server, connection, prepared } = await open();
      try {
        const sending = expect(send(connection)).rejects.toBeInstanceOf(CloudDisconnectedError);
        await vi.advanceTimersByTimeAsync(0);
        server.drop();
        await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]);
        expect(connection.getSnapshot().status).toBe('connected');
        prepared.resolve();
        await sending;
        expect(server.sent('tasks.send')).toHaveLength(0);
      } finally { connection.stop(); }
    });

    it('sends no message to a restored backup the server took meanwhile', async () => {
      const { server, connection, prepared } = await open();
      try {
        const sending = expect(send(connection)).rejects.toBeInstanceOf(CloudDataChangedError);
        await vi.advanceTimersByTimeAsync(0);
        server.restore('epoch-2');
        await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]);
        expect(connection.getSnapshot()).toMatchObject({ status: 'connected', dataEpoch: 'epoch-2' });
        prepared.resolve();
        await sending;
        expect(server.requests).toEqual([]);
      } finally { connection.stop(); }
    });
  });

  describe('requests about the server data they were decided on', () => {
    const ID = '00000000-0000-4000-8000-000000000105';
    async function open() {
      const server = scriptedServer(SERVER);
      server.answerWith(() => ({ result: { ok: true } }));
      const connection = scriptedConnection(SERVER, server.transport);
      await connection.start();
      return { server, connection, line: connection.currentLine() };
    }
    const remove = (connection: CloudConnection, line: DataLine) =>
      connection.on(line).call('conversations.delete', { id: 'c1', clientRequestId: ID });

    it('names the data in every request and goes on after a reconnection to the same data', async () => {
      const { server, connection, line } = await open();
      try {
        expect(line).toEqual({ serverId: SERVER.serverId, deviceId: SERVER.deviceId, dataEpoch: 'epoch-1' });
        await remove(connection,line);
        server.drop();
        await vi.advanceTimersByTimeAsync(0);
        await expect(remove(connection,line)).rejects.toBeInstanceOf(CloudDisconnectedError);
        await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]);
        await remove(connection,line);
        expect(server.requests.map(({ method, dataEpoch }) => [method, dataEpoch]))
          .toEqual([['conversations.delete', 'epoch-1'], ['conversations.delete', 'epoch-1']]);
      } finally { connection.stop(); }
    });

    it('sends nothing decided before a restored backup, and what is decided on the restored data', async () => {
      const { server, connection, line } = await open();
      try {
        server.restore('epoch-2');
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]);
        expect(connection.getSnapshot().status).toBe('connected');
        await expect(remove(connection,line)).rejects.toBeInstanceOf(CloudDataChangedError);
        expect(() => connection.on(line).prepareCall('conversations.list', {})).toThrow(CloudDataChangedError);
        await expect(connection.removeOtherDevices(line)).rejects.toBeInstanceOf(CloudDataChangedError);
        await expect(connection.stopViewedTask(line, 'c1')).rejects.toBeInstanceOf(CloudDataChangedError);
        expect(server.requests).toEqual([]);
        await remove(connection,connection.currentLine());
        expect(server.requests).toMatchObject([{ method: 'conversations.delete', dataEpoch: 'epoch-2' }]);
      } finally { connection.stop(); }
    });

    it.each([{ serverId: 's2' }, { deviceId: 'd2' }])('sends nothing decided under another pairing: %o', async (other) => {
      const { server, connection, line } = await open();
      try {
        await expect(remove(connection,{ ...line, ...other })).rejects.toBeInstanceOf(CloudDataChangedError);
        expect(server.requests).toEqual([]);
      } finally { connection.stop(); }
    });

    it('takes a refusal of the server for its replaced data as lost data', async () => {
      const { server, connection, line } = await open();
      try {
        server.answerWith(() => ({ error: { code: RpcErrorCode.dataEpochChanged, message: 'The server holds other data now' } }));
        await expect(remove(connection,line)).rejects.toBeInstanceOf(CloudDataChangedError);
      } finally { connection.stop(); }
    });
  });

  it('returns stopped cloud inputs to the paused desktop queue in order', async () => {
    const replies = [{ id: 'first', text: 'First', timestamp: 1 }, { id: 'second', text: 'Second', timestamp: 2 }];
    let next = Promise.withResolvers<string[]>();
    const transport = { open: async () => ({
      read: () => next.promise,
      send: async (line: string) => {
        const { method, id } = JSON.parse(line);
        const result = method === 'session.hello' ? hello.result : method === 'events.subscribe' ? { currentSeq: 0 } : { ok: true, queuedInputs: replies };
        const waiting = next;
        queueMicrotask(() => { next = Promise.withResolvers<string[]>(); waiting.resolve([JSON.stringify({ jsonrpc: '2.0', id, result })]); });
      },
      close: () => {},
    }) };
    const connected = new CloudConnection(deps({ transport }));
    try {
      await connected.start();
      await connected.stopViewedTask(connected.currentLine(), 'notes');
      expect(getQueuedInputs('notes')).toMatchObject(replies);
      expect(isUserInputQueuePaused('notes')).toBe(true);
    } finally { clearInputQueue('notes'); connected.stop(); }
  });

  describe('stopped inputs', () => {
    const inputs = [{ id: 'first', text: 'First', timestamp: 1 }];
    const result = { ok: true, queuedInputs: inputs };
    const link = { cloudId: 'remote', serverId: SERVER.serverId };
    afterEach(() => {
      for (const id of ['notes', 'remote', 'other']) clearInputQueue(id);
      useCloudTaskStore.setState({ links: {} });
      useHandoffStore.setState({ serverConversations: {} });
    });

    it.each(['links', 'serverConversations'])('returns them to the local conversation that shows the cloud task (%s)', async source => {
      if (source === 'links') useCloudTaskStore.setState({ links: { notes: link } });
      useHandoffStore.setState({ serverConversations: {
        [source === 'links' ? 'other' : 'notes']: { serverId: SERVER.serverId, conversationId: link.cloudId },
      } });
      const server = scriptedServer(SERVER);
      server.answerWith(() => ({ result }));
      const connection = scriptedConnection(SERVER, server.transport);
      try {
        await connection.start();
        await connection.stopViewedTask(connection.currentLine(), link.cloudId);
        expect(getQueuedInputs('notes')).toMatchObject(inputs);
        expect(isUserInputQueuePaused('notes')).toBe(true);
        expect(getQueuedInputs('remote')).toEqual([]);
        expect(getQueuedInputs('other')).toEqual([]);
      } finally { connection.stop(); }
    });

    it.each(['goals.pause', 'tasks.stop'] as const)('binds %s inputs to the original pairing, epoch and conversation', async method => {
      const server = scriptedServer(SERVER);
      server.answerWith(() => ({ result: method === 'goals.pause' ? { ...result, goal: null } : result }));
      const connection = scriptedConnection(SERVER, server.transport);
      try {
        await connection.start();
        const params = { conversationId: 'remote', clientRequestId: '00000000-0000-4000-8000-000000000107' };
        const { call } = connection.on(connection.currentLine());
        if (method === 'goals.pause') await call(method, { ...params, goalId: 'goal' });
        else await call(method, params);
        expect(getQueuedInputs('remote')).toEqual([{ ...inputs[0], cloudOrigin: {
          serverId: SERVER.serverId, deviceId: SERVER.deviceId, dataEpoch: 'epoch-1', conversationId: 'remote',
        } }]);
        expect(isUserInputQueuePaused('remote')).toBe(true);
      } finally { connection.stop(); }
    });

    it('does not restore a cancelled message twice when a stop reply is repeated', async () => {
      const server = scriptedServer(SERVER);
      server.answerWith(() => ({ result }));
      const connection = scriptedConnection(SERVER, server.transport);
      const request = '00000000-0000-4000-8000-000000000107';
      try {
        await connection.start();
        await connection.stopViewedTask(connection.currentLine(), 'remote', request);
        expect(getQueuedInputs('remote')).toMatchObject(inputs);
        clearInputQueue('remote');
        await connection.stopViewedTask(connection.currentLine(), 'remote', request);
        expect(getQueuedInputs('remote')).toEqual([]);
      } finally { connection.stop(); }
    });

    it('keeps them under the server conversation when this computer has no copy', async () => {
      const server = scriptedServer(SERVER);
      server.answerWith(() => ({ result }));
      const connection = scriptedConnection(SERVER, server.transport);
      try {
        await connection.start();
        await connection.stopViewedTask(connection.currentLine(), 'remote');
        expect(getQueuedInputs('remote')).toMatchObject(inputs);
        expect(isUserInputQueuePaused('remote')).toBe(true);
        server.drop();
        await vi.advanceTimersByTimeAsync(0);
        expect(connection.getSnapshot()).toMatchObject({ status: 'offline', dataEpoch: 'epoch-1' });
      } finally { connection.stop(); }
    });

    it('uses the server the stop was sent to when the pairing changes before the answer', async () => {
      useCloudTaskStore.setState({ links: { notes: link, other: { ...link, serverId: 's2' } } });
      const server = scriptedServer(SERVER);
      const answer = Promise.withResolvers<ScriptedReply>();
      server.answerWith(() => answer.promise);
      const connection = scriptedConnection(SERVER, server.transport);
      try {
        await connection.start();
        const stopping = connection.stopViewedTask(connection.currentLine(), 'remote');
        await vi.advanceTimersByTimeAsync(0);
        expect(server.sent('tasks.stop')).toHaveLength(1);
        Object.assign(connection.getSnapshot(), { server: { ...SERVER, serverId: 's2' } });
        answer.resolve({ result });
        await stopping;
        expect(getQueuedInputs('notes')).toMatchObject([{ ...inputs[0], cloudOrigin: { serverId: SERVER.serverId } }]);
        expect(getQueuedInputs('other')).toEqual([]);
        expect(getQueuedInputs('remote')).toEqual([]);
      } finally { connection.stop(); }
    });
  });

  it.each([
    ['zh-CN', '电脑上还没有选择模型，先在电脑上选好模型再发送'],
    ['en-US', 'No model is selected on your computer. Select a model on your computer before sending.'],
  ] as const)('shows a localized prompt when the server refuses a send because no model is configured (%s)', async (locale, expectedMessage) => {
    const previousLocale = getLanguageSetting();
    setLanguage(locale);
    useToastStore.setState({ toasts: [] });
    let next = Promise.withResolvers<string[]>();
    const transport = { open: async () => ({
      read: () => next.promise,
      send: async (line: string) => {
        const { method, id } = JSON.parse(line);
        const reply = method === 'session.hello' ? { jsonrpc: '2.0', id, result: hello.result }
          : method === 'events.subscribe' ? { jsonrpc: '2.0', id, result: { currentSeq: 0 } }
          : { jsonrpc: '2.0', id, error: { code: RpcErrorCode.noModelConfigured, message: 'No model is configured on the computer' } };
        const waiting = next;
        queueMicrotask(() => { next = Promise.withResolvers<string[]>(); waiting.resolve([JSON.stringify(reply)]); });
      },
      close: () => {},
    }) };
    const connected = new CloudConnection(deps({ transport }));
    try {
      await connected.start();
      await expect(connected.on(connected.currentLine()).call('tasks.send', { conversationId: 'notes', message: 'Hi', clientRequestId: '00000000-0000-4000-8000-000000000006' }))
        .rejects.toMatchObject({ code: RpcErrorCode.noModelConfigured, message: expectedMessage });
      expect(useToastStore.getState().toasts.map(toast => toast.title)).toContain(expectedMessage);
    } finally {
      connected.stop();
      useToastStore.setState({ toasts: [] });
      setLanguage(previousLocale);
    }
  });

  it('forgets the transfers to the cloud recorded with a server once the server removed this computer', async () => {
    const move = { deviceId: SERVER.deviceId, requestId: 'r1', queuedInputs: [], messageCount: 1 };
    useHandoffStore.setState({ sent: { notes: { ...move, serverId: SERVER.serverId }, plans: { ...move, serverId: 'another-server' } } });
    let greeted = false;
    const removed = Promise.withResolvers<{ closeCode: number }>();
    const helloReply = Promise.withResolvers<string[]>();
    const transport = { open: async () => ({
      read: () => { if (greeted) return removed.promise; greeted = true; return helloReply.promise; },
      send: async (line: string) => {
        const { id, method } = JSON.parse(line);
        if (method === 'session.hello') helloReply.resolve([JSON.stringify({ ...hello, id })]);
        else if (method === 'events.subscribe') removed.resolve({ closeCode: CLOSE_REMOVED });
      },
      close: () => {},
    }) };
    const connection = new CloudConnection(deps({ transport }));
    try {
      await connection.start();
      await vi.waitFor(() => expect(connection.getSnapshot().status).toBe('unpaired'));
      expect(useHandoffStore.getState().sent).toEqual({ plans: { ...move, serverId: 'another-server' } });
    } finally { connection.stop(); useHandoffStore.setState({ sent: {} }); }
  });

  it('ends a read of a conversation moving back that the server never answers after its wait, and keeps the connection', async () => {
    const helloReply = Promise.withResolvers<string[]>();
    const closed = Promise.withResolvers<{ closeCode: null }>();
    let greeted = false;
    const client = new CloudClient({ server: SERVER, appVersion: '1', platform: 'darwin', onReset: () => {},
      cursor: { load: () => null, save: () => {} }, transport: { open: async () => ({
        send: async (line: string) => {
          const request = JSON.parse(line);
          if (request.method === 'session.hello') helloReply.resolve([JSON.stringify({ ...hello, id: request.id })]);
        },
        read: () => { if (greeted) return closed.promise; greeted = true; return helloReply.promise; },
        close: () => closed.resolve({ closeCode: null }),
      }) } });
    await client.connect();
    const read = client.call('handoff.pending.read', { conversationId: 'c1', requestId: '00000000-0000-4000-8000-000000000001', offset: 0 })
      .then(() => undefined, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(COPY_REQUEST_TIMEOUT_MS - 1);
    expect(client.state).toBe('connected');
    await vi.advanceTimersByTimeAsync(1);
    expect(await read).toBeInstanceOf(CloudRequestTimeoutError);
    expect(client.state).toBe('connected');
    client.close();
  });

  it('rejects the pending caller when its reply fails schema validation', async () => {
    let next = Promise.withResolvers<string[]>();
    const transport = { open: async () => ({
      read: () => next.promise,
      send: async (line: string) => {
        const { id, method } = JSON.parse(line);
        const response = next;
        queueMicrotask(() => {
          next = Promise.withResolvers<string[]>();
          response.resolve([JSON.stringify({ jsonrpc: '2.0', id, result: method === 'session.hello' ? hello.result : { items: [] } })]);
        });
      },
      close: () => {},
    }) };
    const client = new CloudClient({ server: SERVER, appVersion: '1', platform: 'darwin', onReset: () => {},
      cursor: { load: () => null, save: () => {} }, transport });
    await client.connect();
    await expect(client.call('handoff.pending', {})).rejects.toThrow(/nextAfter/);
    expect(client.state).toBe('disconnected');
  });

  describe('while the server is offline', () => {
    it('tries again after 1, 2, 5 and 10 seconds, then every 30 seconds', async () => {
      const open = vi.fn(async (): Promise<CloudLink> => { throw new CloudHostError('unreachable', 'no route'); });
      const connection = new CloudConnection(deps({ transport: { open } }));
      await connection.start();
      expect(connection.getSnapshot().status).toBe('offline');
      expect(open).toHaveBeenCalledTimes(1);
      for (const [index, delay] of [...RECONNECT_DELAYS_MS, 30_000].entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(open).toHaveBeenCalledTimes(index + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(open).toHaveBeenCalledTimes(index + 2);
      }
      connection.stop();
    });

    it('connects at once when asked, without waiting for the next attempt', async () => {
      const open = vi.fn(async (): Promise<CloudLink> => { throw new CloudHostError('unreachable', 'no route'); });
      const connection = new CloudConnection(deps({ transport: { open } }));
      await connection.start();
      expect(connection.retrying).toBe(true);
      await connection.connect();
      expect(open).toHaveBeenCalledTimes(2);
      // The wait starts over from the attempt just made.
      await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[1] - 1);
      expect(open).toHaveBeenCalledTimes(2);
      connection.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(open).toHaveBeenCalledTimes(2);
    });
  });

  describe('whenAttemptEnds, for an action the user started', () => {
    /** A link whose `session.hello` reply waits for `answer`, and that answers every other call. */
    function linkAwaitingHello(answer: Promise<void>): CloudLink {
      let next = Promise.withResolvers<string[]>();
      return {
        read: () => next.promise,
        send: async (line: string) => {
          const { id, method } = JSON.parse(line);
          const result = method === 'session.hello' ? hello.result : { currentSeq: 0 };
          if (method === 'session.hello') await answer;
          const waiting = next;
          queueMicrotask(() => { next = Promise.withResolvers<string[]>(); waiting.resolve([JSON.stringify({ jsonrpc: '2.0', id, result })]); });
        },
        close: () => {},
      };
    }

    it('waits for the attempt under way and ends once the server answers', async () => {
      const greet = Promise.withResolvers<void>();
      const open = vi.fn(async (): Promise<CloudLink> => linkAwaitingHello(greet.promise));
      const connection = new CloudConnection(deps({ transport: { open } }));
      try {
        void connection.start();
        await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
        expect(connection.getSnapshot().status).toBe('connecting');
        let ended = false;
        const now = connection.whenAttemptEnds().then(() => { ended = true; });
        await vi.advanceTimersByTimeAsync(0);
        expect(ended).toBe(false);
        greet.resolve();
        await now;
        expect(connection.getSnapshot().status).toBe('connected');
        expect(connection.connectionClock()).not.toBeNull();
        expect(open).toHaveBeenCalledOnce();
      } finally { connection.stop(); }
    });

    it('ends offline when the attempt under way does not reach the server', async () => {
      const refuse = Promise.withResolvers<void>();
      const open = vi.fn(async (): Promise<CloudLink> => {
        await refuse.promise;
        throw new CloudHostError('unreachable', 'no route');
      });
      const connection = new CloudConnection(deps({ transport: { open } }));
      try {
        void connection.start();
        await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
        const now = connection.whenAttemptEnds();
        refuse.resolve();
        await now;
        expect(connection.getSnapshot().status).toBe('offline');
        expect(open).toHaveBeenCalledOnce();
      } finally { connection.stop(); }
    });

    it('ends at once while offline between attempts, without starting one', async () => {
      const open = vi.fn(async (): Promise<CloudLink> => { throw new CloudHostError('unreachable', 'no route'); });
      const connection = new CloudConnection(deps({ transport: { open } }));
      try {
        await connection.start();
        expect(connection.getSnapshot().status).toBe('offline');
        await connection.whenAttemptEnds();
        expect(open).toHaveBeenCalledOnce();
      } finally { connection.stop(); }
    });

    it('lets a fault of the attempt it waits for propagate', async () => {
      const fail = Promise.withResolvers<void>();
      const open = vi.fn(async (): Promise<CloudLink> => {
        await fail.promise;
        throw new CloudHostError('invalid', 'Server record lacks deviceId');
      });
      const connection = new CloudConnection(deps({ transport: { open } }));
      const started = connection.start();
      await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
      const now = connection.whenAttemptEnds();
      fail.resolve();
      await expect(now).rejects.toThrow('Server record lacks deviceId');
      await expect(started).rejects.toThrow('Server record lacks deviceId');
    });
  });

  it('lets a fault other than a lost connection propagate', async () => {
    const connection = new CloudConnection(deps({ transport: { open: async () => { throw new CloudHostError('invalid', 'Server record lacks deviceId'); } } }));
    await expect(connection.start()).rejects.toThrow('Server record lacks deviceId');
  });

  it('starts unpaired when no server was paired', async () => {
    const connection = new CloudConnection(deps({ loadServer: async () => null }));
    await connection.start();
    expect(connection.getSnapshot()).toEqual({ status: 'unpaired', server: null, revision: 0 });
  });

  it('exposes a stored device key failure when opening a paired server', async () => {
    const connection = new CloudConnection(deps({ transport: { open: async () => { throw new CloudHostError('unknown', 'System keychain is locked'); } } }));
    await connection.start();
    expect(connection.getSnapshot()).toMatchObject({ status: 'failed', reason: 'System keychain is locked' });
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('pair', () => {
    it('reports offline when registration succeeds and the session cannot connect', async () => {
      const connection = new CloudConnection(deps({
        register: async () => ({ kind: 'paired', server: SERVER, compatibility: 'ok' }),
      }));
      expect(await connection.pair('K7M2-9QXA-P4TB', '127.0.0.1')).toEqual({ kind: 'offline' });
      expect(connection.getSnapshot().server).toEqual(SERVER);
      connection.stop();
    });
    it('reads the code and the address before reaching the network', async () => {
      const register = vi.fn<CloudConnectionDeps['register']>();
      const connection = new CloudConnection(deps({ loadServer: async () => null, register }));
      expect(await connection.pair('K7M2-9QX', '127.0.0.1')).toEqual({ kind: 'invalidCode' });
      expect(await connection.pair('K7M2-9QXA-P4TB', 'http://server/')).toEqual({ kind: 'invalidAddress' });
      expect(register).not.toHaveBeenCalled();
    });

    it('refuses Abu\'s route while this build has no connection service for the code\'s group', async () => {
      const connection = new CloudConnection(deps({ loadServer: async () => null }));
      expect(await connection.pair('K7M2-9QXA-P4TB', null)).toEqual({ kind: 'routeUnavailable' });
    });
  });

  describe('browser takeover and saved logins', () => {
    it('forwards browser takeover and browserLogins RPC methods over the active session', async () => {
      const sent: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
      const incoming: string[] = [];
      let wakeRead: (() => void) | null = null;
      let closed = false;
      const pushReply = (id: number, result: unknown) => {
        incoming.push(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
        wakeRead?.();
        wakeRead = null;
      };
      const link: CloudLink = {
        send: async (line) => {
          const msg = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> };
          sent.push(msg);
          if (msg.method === 'session.hello') {
            pushReply(msg.id, {
              serverId: 's1', serverVersion: '0.63.0',
              protocolVersion: 2, minClientProtocol: 2, dataEpoch: 'e1', serverTime: 1_796_860_800_000,
              capabilities: ['browserTakeover'],
            });
          } else if (msg.method === 'events.subscribe') {
            pushReply(msg.id, { currentSeq: 0 });
          } else if (msg.method === 'browserLogins.list') {
            pushReply(msg.id, { items: [{ site: 'shop.example', updatedAt: 1_796_860_000_000 }] });
          } else if (msg.method === 'browserLogins.delete') {
            pushReply(msg.id, { ok: true });
          } else if (msg.method === 'browser.takeover.open') {
            pushReply(msg.id, { transferId: 'screen-1', kind: 'screencast', offset: 0 });
          } else if (msg.method === 'browserLogins.relogin.open') {
            pushReply(msg.id, { transferId: 'screen-3', kind: 'screencast', offset: 0 });
          } else if (['browser.takeover.input', 'browser.takeover.done', 'browser.takeover.cancel',
            'browserLogins.relogin.input', 'browserLogins.relogin.done'].includes(msg.method)) {
            pushReply(msg.id, { ok: true });
          }
        },
        read: async () => {
          while (incoming.length === 0 && !closed) {
            await new Promise<void>((resolve) => { wakeRead = resolve; });
          }
          if (incoming.length > 0) return incoming.splice(0);
          return { closeCode: 0 };
        },
        close: () => {
          closed = true;
          wakeRead?.();
        },
      };

      const connection = new CloudConnection(deps({ transport: { open: async () => link } }));
      await connection.start();
      try {
        const line = connection.currentLine();
        expect(await connection.listBrowserLogins(line)).toEqual([{ site: 'shop.example', updatedAt: 1_796_860_000_000 }]);
        await connection.deleteBrowserLogin(line, 'shop.example');
        expect(await connection.openBrowserTakeover(line, 'conv-1')).toEqual({ transferId: 'screen-1', kind: 'screencast', offset: 0 });
        await connection.sendBrowserTakeoverInput(line, 'conv-1', 'screen-1', { kind: 'frameAck', frameId: 1 });
        await connection.completeBrowserTakeover(line, 'conv-1', 'screen-1');
        await connection.cancelBrowserTakeover(line, 'screen-2');
        const cancel = sent.find((m) => m.method === 'browser.takeover.cancel');
        expect(Object.keys(cancel?.params ?? {}).sort()).toEqual(['clientRequestId', 'transferId']);
        expect(cancel?.params.transferId).toBe('screen-2');

        const methodsCalled = sent.map((m) => m.method);
        expect(methodsCalled).toContain('browserLogins.list');
        expect(methodsCalled).toContain('browserLogins.delete');
        expect(methodsCalled).toContain('browser.takeover.open');
        expect(methodsCalled).toContain('browser.takeover.input');
        expect(methodsCalled).toContain('browser.takeover.done');

        // 「重新登录」 names the site when it opens, and the screen it was given afterwards.
        expect(await connection.openBrowserRelogin(line, 'bank.example')).toEqual({ transferId: 'screen-3', kind: 'screencast', offset: 0 });
        await connection.sendBrowserReloginInput(line, 'screen-3', { kind: 'frameAck', frameId: 1 });
        await connection.completeBrowserRelogin(line, 'screen-3');
        const relogin = sent.filter((m) => m.method.startsWith('browserLogins.relogin.'));
        expect(relogin.map((m) => [m.method, Object.keys(m.params).sort()])).toEqual([
          ['browserLogins.relogin.open', ['clientRequestId', 'site']],
          ['browserLogins.relogin.input', ['clientRequestId', 'input', 'transferId']],
          ['browserLogins.relogin.done', ['clientRequestId', 'transferId']],
        ]);
        expect(relogin.map((m) => m.params.site ?? m.params.transferId)).toEqual(['bank.example', 'screen-3', 'screen-3']);
      } finally {
        connection.stop();
      }
    });
  });
});
