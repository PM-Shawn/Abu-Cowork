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
});
