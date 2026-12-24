import { existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as native from '@abu/link-native';
import { PROTOCOL_VERSION } from '@abu/protocol';
import {
  forgetPairedServer,
  ipcTransport,
  loadPairedServer,
  registerServer,
} from '@/core/cloud/bridge';
import { CloudClient } from '@/core/cloud/client';
import { CloudConnection, type CloudStatus } from '@/core/cloud/connection';
import { listDevices } from '../store/devices';
import { defaultVersions } from '../link/services';
import type { ServerVersions } from '../link/session';
import { testDir, type TestDir } from '../testing/fixtures';
import { memoryCursor, newRequestId, pairTestDevice } from '../testing/linkFixture';
import { startDaemon, type Daemon } from './main';

const require = createRequire(import.meta.url);

interface CloudHost {
  dispatch(action: string, request?: Record<string, unknown>): Promise<unknown>;
  dispose(): Promise<void>;
}

const { cloudReply, createCloudHost } = require('../../../electron/cloud/linkHost.cjs') as {
  createCloudHost(options: {
    native: typeof native;
    appVersion: string;
    dataDir: string;
    secrets: { get(key: string): string | null; set(key: string, value: string): void; delete(key: string): void; unreadable(key: string): boolean };
  }): CloudHost;
  cloudReply(host: CloudHost, payload: unknown): Promise<unknown>;
};

const PORT = 27970;
const NOTHING_LISTENING = 27979;

function waitFor(connection: CloudConnection, status: CloudStatus, ms = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (connection.getSnapshot().status === status) return resolve();
    const timer = setTimeout(() => {
      stop();
      reject(new Error(`still ${connection.getSnapshot().status} after ${ms} ms, expected ${status}`));
    }, ms);
    const stop = connection.subscribe(() => {
      if (connection.getSnapshot().status !== status) return;
      clearTimeout(timer);
      stop();
      resolve();
    });
  });
}

/**
 * The desktop's real pairing and connection path: the renderer's CloudConnection calls the main
 * process's cloud host through the same request shape as the `abu:cloud` IPC channel, and the
 * host dials a running daemon over TCP and iroh on loopback.
 */
describe('desktop and daemon', () => {
  let dir: TestDir;
  let daemon: Daemon | null;
  let host: CloudHost;
  let secrets: Map<string, string>;
  let connection: CloudConnection;

  const start = async (versions: ServerVersions = defaultVersions('0.63.0')) => {
    daemon = await startDaemon({ dataDir: join(dir.path, 'server'), adminSocket: join(dir.path, 'admin.sock'), adminGroup: execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim(), port: PORT, versions });
    return daemon;
  };
  const code = () => daemon!.services().pairing.currentCode()!.code;

  it('makes no request without the server data the request is about', () => {
    // @ts-expect-error Requests are made through `connection.on(line)`; `tsc -b` checks this file.
    expect(connection.call).toBeUndefined();
    // @ts-expect-error As above.
    expect(connection.prepareCall).toBeUndefined();
  });

  it('resumes a computer ledger by line and makes it readable on a second computer', async () => {
    const running = await start();
    await connection.start();
    await connection.pair(code(), `127.0.0.1:${PORT}`);
    const { store, identity } = running.services();
    const firstId = connection.getSnapshot().server!.deviceId;
    const createdAt = listDevices(store).find(device => device.deviceId === firstId)!.pairedAt + 1;
    const id = 'office-notes';
    const index = { version: 1, entries: { [id]: { id, title: 'Office notes', createdAt, updatedAt: createdAt, messageCount: 2 } } };
    const line = (number: number) => ({ id: `note-${number}`, role: 'user' as const, content: String(number), timestamp: createdAt });
    const { call } = connection.on(connection.currentLine());
    const send = (ledgerFromLine: number, number: number) => call('conversations.mirror', {
      id, index, ledgerFromLine, lines: [line(number)], checkpoint: null, clientRequestId: newRequestId(),
    });
    await expect(send(1, 2)).rejects.toMatchObject({ code: -32602 });
    await send(0, 1);
    await send(0, 1);
    await send(1, 2);
    const other = pairTestDevice(store, identity, PORT, 'Laptop');
    const laptop = new CloudClient({ transport: other.transport, server: other.server, appVersion: '1', platform: 'darwin', cursor: memoryCursor(), onReset: () => {} });
    try {
      await laptop.connect();
      expect((await laptop.call('conversations.read', { id })).lines).toEqual([line(1), line(2)]);
      await expect(laptop.call('conversations.mirror', {
        id, index, ledgerFromLine: 2, lines: [line(3)], checkpoint: null, clientRequestId: newRequestId(),
      })).rejects.toMatchObject({ code: -32602 });
      const old = { ...index.entries[id], createdAt: createdAt - 2 };
      await expect(call('conversations.mirror', {
        id: 'old', index: { version: 1, entries: { old: { ...old, id: 'old' } } }, ledgerFromLine: 0,
        lines: [line(1)], checkpoint: null, clientRequestId: newRequestId(),
      })).rejects.toMatchObject({ code: -32602 });
    } finally {
      laptop.close();
      await other.host.closeAll();
    }
  });

  beforeEach(() => {
    dir = testDir();
    secrets = new Map();
    host = createCloudHost({
      native,
      appVersion: '0.63.0',
      dataDir: join(dir.path, 'desktop'),
      secrets: {
        get: (key) => secrets.get(key) ?? null,
        set: (key, value) => { secrets.set(key, value); },
        delete: (key) => { secrets.delete(key); },
        unreadable: () => false,
      },
    });
    (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = {
      cloud: (action: string, request: Record<string, unknown>) => cloudReply(host, { action, request }),
    };
    connection = new CloudConnection({
      register: registerServer,
      loadServer: loadPairedServer,
      forgetServer: forgetPairedServer,
      transport: ipcTransport,
      cursor: () => memoryCursor(),
      zones: { cn: null, global: null },
      appVersion: '0.63.0',
      platform: () => 'darwin',
      newRequestId,
    });
    daemon = null;
  });

  afterEach(async () => {
    connection.stop();
    await host.dispose();
    await daemon?.stop();
    delete (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__;
    dir.remove();
  });

  it('pairs with the code over the server\'s own address and connects', async () => {
    await start();
    await connection.start();
    expect(connection.getSnapshot().status).toBe('unpaired');

    expect(await connection.pair(code().toLowerCase(), `127.0.0.1:${PORT}`)).toEqual({ kind: 'paired' });

    const { server, status } = connection.getSnapshot();
    expect(status).toBe('connected');
    expect(server).toMatchObject({ serverName: expect.any(String), ownAddress: `127.0.0.1:${PORT}` });
    const record = join(dir.path, 'desktop', 'server.json');
    expect(statSync(record).mode & 0o777).toBe(0o600);
    expect(secrets.has('cloud:deviceKey')).toBe(true);
    const devices = await connection.listDevices(connection.currentLine());
    expect(devices).toEqual([expect.objectContaining({ deviceId: server!.deviceId, type: 'desktop' })]);
    // The code is used up.
    expect(daemon!.services().pairing.currentCode()).toBeUndefined();
  });

  it('says the code expired when it was already used, and rejects a malformed code or address', async () => {
    await start();
    await connection.start();
    const used = code();
    expect(await connection.pair(used, `127.0.0.1:${PORT}`)).toEqual({ kind: 'paired' });
    expect(await connection.pair(used, `127.0.0.1:${PORT}`)).toEqual({ kind: 'expired' });
    expect(await connection.pair('K7M2-9QX', `127.0.0.1:${PORT}`)).toEqual({ kind: 'invalidCode' });
    expect(await connection.pair(used, 'http://example.test/')).toEqual({ kind: 'invalidAddress' });
  });

  it('says the server is not online when nothing answers at the address', async () => {
    await connection.start();
    expect(await connection.pair('K7M2-9QXA-P4TB', `127.0.0.1:${NOTHING_LISTENING}`)).toEqual({ kind: 'offline' });
  });

  it('pairs with a server that needs a newer desktop and shows it as such', async () => {
    await start({ ...defaultVersions('0.70.0'), protocolVersion: PROTOCOL_VERSION + 1, minClientProtocol: PROTOCOL_VERSION + 1 });
    await connection.start();
    expect(await connection.pair(code(), `127.0.0.1:${PORT}`)).toEqual({ kind: 'clientTooOld' });
    expect(connection.getSnapshot().status).toBe('clientTooOld');
  });

  it('forgets the server within a second when another device removes this computer', async () => {
    const running = await start();
    await connection.start();
    await connection.pair(code(), `127.0.0.1:${PORT}`);
    const thisDevice = connection.getSnapshot().server!.deviceId;
    const { store, identity } = running.services();
    const other = pairTestDevice(store, identity, PORT, 'Laptop');
    const laptop = new CloudClient({ transport: other.transport, server: other.server, appVersion: '0.63.0', platform: 'darwin', cursor: memoryCursor(), onReset: () => {} });
    await laptop.connect();

    await laptop.call('devices.remove', { deviceId: thisDevice, clientRequestId: newRequestId() });

    await waitFor(connection, 'unpaired', 1000);
    expect(existsSync(join(dir.path, 'desktop', 'server.json'))).toBe(false);
    expect(secrets.has('cloud:deviceKey')).toBe(true);
    laptop.close();
    await other.host.closeAll();
  });

  it('keeps this computer when it removes every other device, and forgets the server when it removes itself', async () => {
    const running = await start();
    await connection.start();
    await connection.pair(code(), `127.0.0.1:${PORT}`);
    const { store, identity } = running.services();
    pairTestDevice(store, identity, PORT, 'Laptop');
    expect(await connection.listDevices(connection.currentLine())).toHaveLength(2);

    await connection.removeOtherDevices(connection.currentLine());
    const thisDevice = connection.getSnapshot().server!.deviceId;
    expect((await connection.listDevices(connection.currentLine())).map((device) => device.deviceId)).toEqual([thisDevice]);

    await connection.removeDevice(connection.currentLine(), thisDevice);
    expect(connection.getSnapshot().status).toBe('unpaired');
    expect(listDevices(store)).toEqual([]);
  });

  it('goes offline when the server stops and connects again when asked after it is back', async () => {
    await start();
    await connection.start();
    await connection.pair(code(), `127.0.0.1:${PORT}`);
    await daemon!.stop();
    daemon = null;
    await waitFor(connection, 'offline');

    await start();
    await connection.connect();
    expect(connection.getSnapshot().status).toBe('connected');
  });

  it('reads the paired server again at start and connects to it', async () => {
    await start();
    await connection.start();
    await connection.pair(code(), `127.0.0.1:${PORT}`);
    connection.stop();

    const again = new CloudConnection({
      register: registerServer, loadServer: loadPairedServer, forgetServer: forgetPairedServer,
      transport: ipcTransport, cursor: () => memoryCursor(), zones: { cn: null, global: null },
      appVersion: '0.63.0', platform: () => 'darwin', newRequestId,
    });
    await again.start();
    expect(again.getSnapshot().status).toBe('connected');
    again.stop();
  });
});
