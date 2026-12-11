import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudHostError } from './bridge';
import type { CloudLink, PairedServer } from './client';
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
              protocolVersion: 1, minClientProtocol: 1, dataEpoch: 'e1', serverTime: 1_796_860_800_000,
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
          } else if (msg.method === 'browser.takeover.input' || msg.method === 'browser.takeover.done') {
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
        expect(await connection.listBrowserLogins()).toEqual([{ site: 'shop.example', updatedAt: 1_796_860_000_000 }]);
        await connection.deleteBrowserLogin('shop.example');
        expect(await connection.openBrowserTakeover('conv-1')).toEqual({ transferId: 'screen-1', kind: 'screencast', offset: 0 });
        await connection.sendBrowserTakeoverInput('conv-1', 'screen-1', { kind: 'frameAck', frameId: 1 });
        await connection.completeBrowserTakeover('conv-1', 'screen-1');

        const methodsCalled = sent.map((m) => m.method);
        expect(methodsCalled).toContain('browserLogins.list');
        expect(methodsCalled).toContain('browserLogins.delete');
        expect(methodsCalled).toContain('browser.takeover.open');
        expect(methodsCalled).toContain('browser.takeover.input');
        expect(methodsCalled).toContain('browser.takeover.done');
      } finally {
        connection.stop();
      }
    });
  });
});
