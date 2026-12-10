// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCloudHost, cloudReply } from '../../../electron/cloud/linkHost.cjs';
import { createMigration, readMigratedProviders } from '../../../server/src/daemon/migration';
import { registerDevice } from '../../../server/src/store/devices';
import { testStore } from '../../../server/src/testing/fixtures';
import { TransferRegistry } from '../../../server/src/link/transfers';
import { IdempotencyCache } from '../../../server/src/link/idempotency';
import { createLibrary } from '../../../server/src/daemon/library';
import type { BulkHeader } from '@abu/protocol';
import { cloudConnection } from './connection';
import { confirmMigration, readMigrationExclusions, uploadLibraryFile } from './migrationManifest';

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('sends each file byte once across a broken bulk connection and starts changed content at zero', async () => {
  const fixture = testStore();
  try {
    const transfers = new TransferRegistry(fixture.clock);
    const cache = new IdempotencyCache(fixture.store);
    const library = createLibrary(fixture.store, transfers, () => 0);
    const server = { deviceId: 'desktop', serverId: 'server', serverEndpointId: 'endpoint', serverName: 'Review' };
    const disconnected = new Error('Connection interrupted');
    const closed = new Error('Connection finished');
    const headers: BulkHeader[] = [];
    const received: Buffer[] = [];
    let interrupt = true;
    const native = { LinkEndpoint: { bind: async () => ({
      close: async () => {},
      connect: async () => ({ close: () => {}, openBi: async () => {
        const chunks: Buffer[] = [];
        const replies: Buffer[] = [];
        return {
          write: async (chunk: Uint8Array) => { chunks.push(Buffer.from(chunk)); },
          finish: async () => {
            const header = chunks.shift()!;
            headers.push(JSON.parse(header.toString()));
            const cut = interrupt;
            interrupt = false;
            const body = cut ? chunks.slice(0, 1) : chunks;
            received.push(...body);
            const network = [header, ...body];
            let accepted = false;
            const served = transfers.serve({
              close: () => {},
              acceptBi: async () => {
                if (accepted) throw closed;
                accepted = true;
                return {
                  read: async () => {
                    if (!network.length && cut) throw disconnected;
                    return network.shift() ?? null;
                  },
                  write: async chunk => { replies.push(Buffer.from(chunk)); },
                  finish: async () => {},
                };
              },
            }, server.deviceId, () => {});
            if (cut) return served;
            await expect(served).rejects.toBe(closed);
          },
          read: async () => replies.shift() ?? null,
        };
      } }),
    }) } };
    const libraryRoot = join(fixture.dir.path, 'desktop-library');
    mkdirSync(join(libraryRoot, 'skills'), { recursive: true });
    const host = createCloudHost({ native, libraryRoot, dataDir: fixture.dir.path,
      secrets: { get: () => Buffer.alloc(32).toString('base64'), unreadable: () => false } });
    writeFileSync(join(fixture.dir.path, 'server.json'), JSON.stringify(server));
    vi.stubGlobal('__ABU_SHELL__', { cloud: (action: string, request: unknown) => cloudReply(host, { action, request }) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({ server, status: 'connected', revision: 1 });
    vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({
      correction: 0, hello: { dataEpoch: 'epoch' } as NonNullable<ReturnType<typeof cloudConnection.connectionClock>>['hello'],
    });
    vi.spyOn(cloudConnection, 'call').mockImplementation(async (method, params) => {
      if (method !== 'library.files.put') throw new Error('Unexpected request');
      const file = params as Parameters<typeof library.offer>[1];
      return cache.run(server.deviceId, method, file, () => library.offer(server.deviceId, file));
    });
    const bytes = Buffer.concat([Buffer.alloc(65536, 23), Buffer.alloc(65536, 19)]);
    const file = { path: 'skills/note', sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
    writeFileSync(join(libraryRoot, file.path), bytes);
    await expect(uploadLibraryFile(cloudConnection, file)).rejects.toMatchObject({ code: 'libraryFileError' });
    const transferId = await uploadLibraryFile(cloudConnection, file);
    expect(headers.map(({ offset }) => offset)).toEqual([0, 65536]);
    expect(headers[0].transferId).toBe(transferId);
    expect(Buffer.concat(received)).toEqual(bytes);
    expect(readFileSync(transfers.confirmedUpload(server.deviceId, transferId, file)!)).toEqual(bytes);
    bytes.fill(42);
    writeFileSync(join(libraryRoot, file.path), bytes);
    const changed = await uploadLibraryFile(cloudConnection, { ...file, sha256: createHash('sha256').update(bytes).digest('hex') });
    expect(changed).not.toBe(transferId);
    expect(headers.at(-1)?.offset).toBe(0);
  } finally {
    fixture.dispose();
  }
});

it('reopens the paired migration after a lost reply and withdraws the deselected model', async () => {
  const fixture = testStore();
  try {
    vi.useFakeTimers();
    vi.setSystemTime(fixture.clock());
    const device = registerDevice(fixture.store, {
      type: 'desktop', name: 'Review', publicKey: 'test-device', appVersion: '1', protocolVersion: 1,
    });
    const server = { deviceId: device.deviceId, serverId: 'server', serverEndpointId: 'endpoint', serverName: 'Review' };
    const open = () => createCloudHost({ dataDir: fixture.dir.path, native: {}, secrets: {} });
    let host = open();
    writeFileSync(join(fixture.dir.path, 'server.json'), JSON.stringify(server));
    vi.stubGlobal('__ABU_SHELL__', { cloud: (action: string, request: unknown) => cloudReply(host, { action, request }) });
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({ server, status: 'connected', revision: 1 });
    vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({
      correction: 0, hello: { dataEpoch: 'epoch' } as NonNullable<ReturnType<typeof cloudConnection.connectionClock>>['hello'],
    });
    const migrate = createMigration(fixture.store, async () => ({ status: 'ready' }));
    let drop = true;
    vi.spyOn(cloudConnection, 'call').mockImplementation(async (method, params) => {
      if (method !== 'migration.apply') throw new Error('Unexpected request');
      const result = await migrate(server.deviceId, params as Parameters<typeof migrate>[1]);
      if (drop) { drop = false; throw new Error('Lost reply'); }
      return result;
    });
    const sources = { files: [], providers: [{ id: 'model', name: 'Model', config: {}, secrets: { apiKey: 'fixture' } }],
      connectors: [], sitePermissions: {} };
    await expect(confirmMigration(cloudConnection, sources, { providers: [], connectors: [] })).rejects.toThrow('Lost reply');
    expect(readMigratedProviders(fixture.store)).toHaveLength(1);
    host = open();
    await confirmMigration(cloudConnection, sources, { providers: ['model'], connectors: [] });
    expect(await readMigrationExclusions(cloudConnection)).toEqual({ providers: ['model'], connectors: [] });
    expect(readMigratedProviders(fixture.store)).toEqual([]);
    expect(fixture.store.db.prepare('SELECT id FROM secrets').all()).toEqual([]);
  } finally {
    fixture.dispose();
  }
});
