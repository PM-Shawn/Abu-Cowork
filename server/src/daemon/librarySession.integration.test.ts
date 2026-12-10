import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import type { LinkConnection } from '@abu/link-native';
import { CloudClient, type CloudEvent } from '@/core/cloud/client';
import { createEventLog } from '../link/events';
import { IdempotencyCache } from '../link/idempotency';
import { MethodRouter, Session, SessionRegistry } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import { registerDevice } from '../store/devices';
import { createServerIdentity } from '../store/identity';
import { testStore } from '../testing/fixtures';
import { registerMigrationMethods } from './migration';

it('subscribes without offline library notifications and pulls the missed file', async () => {
  const fixture = testStore();
  const { store, clock } = fixture;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(clock());
  const identity = createServerIdentity(store, 'Cloud');
  const device = registerDevice(store, { type: 'desktop', publicKey: 'desktop', name: 'Desktop', appVersion: '1', protocolVersion: 1 });
  const events = createEventLog(store);
  const router = new MethodRouter();
  const registry = new SessionRegistry();
  const transfers = new TransferRegistry(clock);
  const scan = registerMigrationMethods(store, { endpointId: identity.endpointId, events, router, registry, transfers, stop: async () => {} });
  const requests = new PassThrough({ objectMode: true });
  const responses = new PassThrough({ objectMode: true });
  const input = requests[Symbol.asyncIterator]();
  const output = responses[Symbol.asyncIterator]();
  const stream = {
    read: async () => (await input.next()).value ?? null,
    write: async (bytes: Uint8Array) => { responses.write(Buffer.from(bytes).toString()); },
  };
  const session = new Session({ acceptBi: async () => stream } as unknown as LinkConnection, device, {
    store, identity, events, router, registry, idempotency: new IdempotencyCache(clock),
    versions: { serverVersion: '1', protocolVersion: 1, minClientProtocol: 1, capabilities: ['library'] },
  });
  const serving = session.run();
  const client = new CloudClient({
    server: { serverId: identity.serverId, serverEndpointId: identity.endpointId, serverName: 'Cloud', deviceId: device.deviceId },
    appVersion: '1', platform: 'darwin', onReset: () => {}, cursor: { load: () => null, save: () => {} },
    transport: { open: async () => ({
      send: async line => { requests.write(Buffer.from(line)); },
      read: async () => { const next = await output.next(); return next.done ? { closeCode: null } : [next.value as string]; },
      close: () => { requests.end(); responses.end(); },
    }) },
  });
  try {
    const root = join(store.dataDir, 'home', '.abu', 'memory');
    mkdirSync(root);
    writeFileSync(join(root, 'offline.md'), 'offline');
    scan();
    expect(await client.connect()).toBe('connected');
    const seen: CloudEvent[] = [];
    await client.subscribe(0, event => { seen.push(event); });
    const pull = await client.call('library.pull', { since: null });
    expect(pull.changes.map(change => change.path)).toEqual(['memory/offline.md']);
    expect(seen).toEqual([]);
    writeFileSync(join(root, 'online.md'), 'online');
    scan();
    await client.call('library.pull', { since: pull.cursor });
    expect(seen.map(event => event.type)).toEqual(['library.changed']);
    expect(events.currentSeq()).toBe(0);
  } finally {
    client.close();
    requests.end();
    responses.end();
    await serving;
    session.dispose();
    fixture.dispose();
    vi.useRealTimers();
  }
});
