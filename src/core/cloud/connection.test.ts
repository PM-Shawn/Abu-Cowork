import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudHostError } from './bridge';
import { CLOSE_REMOVED, CloudClient, type CloudLink, type PairedServer } from './client';
import { useHandoffStore } from './handoffStore';
import hello from '../../../protocol/fixtures/v1/session.hello.response.json';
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
  });

  afterEach(() => {
    vi.useRealTimers();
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
      await connected.call('tasks.stop', { conversationId: 'notes', clientRequestId: '00000000-0000-4000-8000-000000000006' });
      expect(getQueuedInputs('notes')).toEqual(replies);
      expect(isUserInputQueuePaused('notes')).toBe(true);
    } finally { clearInputQueue('notes'); connected.stop(); }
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
      await expect(connected.call('tasks.send', { conversationId: 'notes', message: 'Hi', clientRequestId: '00000000-0000-4000-8000-000000000006' }))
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
});
