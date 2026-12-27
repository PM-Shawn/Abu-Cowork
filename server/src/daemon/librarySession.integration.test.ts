// @vitest-environment happy-dom
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { memoryIdentity } from '@/core/memdir/privateMemory';
import type { LinkConnection } from '@abu/link-native';
import { CloudClient, type CloudEvent, type CloudTransport } from '@/core/cloud/client';
import { CloudConnection } from '@/core/cloud/connection';
import { localCursorStorage } from '@/core/cloud/bridge';
import { confirmMigration, installDesktopLibrarySync, readMigrationSources, readTaskPreferences, syncMigrationSettings } from '@/core/cloud/migrationManifest';
import { createHlc } from '@/core/cloud/hlc';
import { useSettingsStore } from '@/stores/settingsStore';
import { useMCPStore } from '@/stores/mcpStore';
import { createEventLog } from '../link/events';
import { IdempotencyCache } from '../link/idempotency';
import { MethodRouter, Session, SessionRegistry, type SessionDeps } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import { registerDevice, type Device } from '../store/devices';
import { createServerIdentity } from '../store/identity';
import { testStore } from '../testing/fixtures';
import { createLibrary } from './library';
import { openFileSession } from './testing/fileServer';
import {
  readMigratedConnectors, readMigratedPreferences, readMigratedProviders, readMigratedSitePermissions, registerMigrationMethods,
} from './migration';

function sessionTransport(device: Device, deps: SessionDeps) {
  const serving: Promise<void>[] = [];
  let disconnect: () => void;
  const transport: CloudTransport = { open: async () => {
    const requests = new PassThrough({ objectMode: true });
    const responses = new PassThrough({ objectMode: true });
    const input = requests[Symbol.asyncIterator]();
    const output = responses[Symbol.asyncIterator]();
    const stream = {
      read: async () => (await input.next()).value ?? null,
      write: async (bytes: Uint8Array) => { responses.write(Buffer.from(bytes).toString()); },
    };
    const session = new Session({ acceptBi: async () => stream } as unknown as LinkConnection, device, deps);
    serving.push(session.run().finally(() => session.dispose()));
    disconnect = () => { requests.end(); responses.end(); };
    return {
      send: async line => { requests.write(Buffer.from(line)); },
      read: async () => { const next = await output.next(); return next.done ? { closeCode: null } : [next.value as string]; },
      close: disconnect,
    };
  } };
  return { transport, serving, disconnect: () => disconnect() };
}

it('keeps the initial copy clock and serializes pushes with a cloud memory change', async () => {
  const fixture = testStore();
  const { store, clock } = fixture;
  vi.useFakeTimers({ toFake: ['Date'], now: clock() });
  const registry = new SessionRegistry();
  const session = await openFileSession(store, { registry });
  const { device, identity, events, router, client } = session;
  const transfers = new TransferRegistry(clock);
  const library = createLibrary(store, transfers, events.publishEvent);
  try {
    await library.start();
    registerMigrationMethods(store, { endpointId: identity.endpointId, events, router, registry, transfers, stop: async () => {} },
      () => {}, undefined, undefined, library);
    const path = 'memory/offline.md';
    const transferId = 'pending';
    const content = '---\nname: notes\n---\n\npending\n';
    const hlc = { deviceId: device.deviceId, time: 0, counter: 0 };
    const file = { path, transferId, hlc, size: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') };
    writeFileSync(join(store.dataDir, transferId), content);
    transfers.offerFinishedUpload(device.deviceId, transferId, store.dataDir, file);
    const applied = await client.call('migration.apply', { clientRequestId: 'a6f6639b-2a72-4477-af5f-f01cf0c72745', memory: [file] });
    expect(applied.items).toEqual([{ category: 'memory', item: { path }, status: 'applied' }]);
    const first = await client.call('library.pull', { since: null });
    expect(first.changes).toMatchObject([{ path, hlc }]);
    const release = await library.acquire();
    const push = client.call('library.push', { clientRequestId: 'a6f6639b-2a72-4477-af5f-f01cf0c72746',
      changes: [{ path, deleted: true, expected: { hlc, sha256: file.sha256 }, hlc: { ...hlc, time: 10 } }] });
    try {
      const identity = memoryIdentity(lstatSync(join(store.dataDir, 'home', '.abu', path), { bigint: true }));
      expect(await library.commitMemory(null, { action: 'edit', changes: [{ path, sha256: file.sha256, identity, content: content + 'cloud' }] }))
        .toEqual({ committed: true });
    } finally { release(); }
    expect(await push).toEqual({ ok: true });
    expect((await client.call('library.pull', { since: first.cursor })).changes)
      .toMatchObject([{ path, deleted: false, hlc: { deviceId: 'server' } }]);
  } finally {
    await session.close();
    fixture.dispose();
    vi.useRealTimers();
  }
});

it('subscribes without offline library notifications and pulls the missed file', async () => {
  const fixture = testStore();
  const { store, clock } = fixture;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(clock());
  const identity = createServerIdentity(store, 'Cloud');
  const device = registerDevice(store, { type: 'desktop', publicKey: 'desktop', name: 'Desktop', appVersion: '1', protocolVersion: 2 });
  const events = createEventLog(store);
  const router = new MethodRouter();
  const registry = new SessionRegistry();
  const transfers = new TransferRegistry(clock);
  const scan = registerMigrationMethods(store, { endpointId: identity.endpointId, events, router, registry, transfers, stop: async () => {} }, () => {}, undefined);
  const { transport, serving } = sessionTransport(device, {
    store, identity, events, router, registry, idempotency: new IdempotencyCache(store),
    versions: { serverVersion: '1', protocolVersion: 2, minClientProtocol: 2, capabilities: ['inputs', 'library'] },
  });
  const client = new CloudClient({
    server: { serverId: identity.serverId, serverEndpointId: identity.endpointId, serverName: 'Cloud', deviceId: device.deviceId },
    appVersion: '1', platform: 'darwin', onReset: () => {}, cursor: { load: () => null, save: () => {} },
    transport,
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
    await Promise.all(serving);
    fixture.dispose();
    vi.useRealTimers();
  }
});

it.each(['online', 'after reconnect'] as const)('applies shared setting deletions %s and preserves device-only and excluded items', async mode => {
  const fixture = testStore();
  const { store, clock } = fixture;
  vi.useFakeTimers();
  vi.setSystemTime(clock());
  const identity = createServerIdentity(store);
  const events = createEventLog(store);
  const deps = { store, identity, events, router: new MethodRouter(), registry: new SessionRegistry(),
    idempotency: new IdempotencyCache(store),
    versions: { serverVersion: '1', protocolVersion: 2, minClientProtocol: 2, capabilities: ['inputs', 'library', 'images', 'conversationTools'] } };
  let preferencesApplied = 0;
  let permissionsSent = 0;
  registerMigrationMethods(store, { ...deps, endpointId: identity.endpointId, transfers: new TransferRegistry(clock), stop: async () => {} },
    () => { preferencesApplied++; }, undefined, async () => { permissionsSent++; });
  const desktop = (name: string) => {
    const device = registerDevice(store, { type: 'desktop', name, publicKey: name, appVersion: '1', protocolVersion: 2 });
    const server = { serverId: identity.serverId, serverEndpointId: identity.endpointId, serverName: 'Cloud', deviceId: device.deviceId };
    const link = sessionTransport(device, deps);
    const connection = new CloudConnection({
      transport: link.transport, loadServer: async () => server, forgetServer: async () => null,
      register: async () => { throw new Error('This test pairs no device'); },
      cursor: () => localCursorStorage(name), zones: { cn: null, global: null }, appVersion: '1', platform: () => 'linux',
      newRequestId: () => crypto.randomUUID(),
    });
    return { connection, device, serving: link.serving, disconnect: link.disconnect };
  };
  const a = desktop('A');
  const b = desktop('B');
  const settings = useSettingsStore.getState();
  const mcp = useMCPStore.getState();
  const site = 'https://site.example';
  const edited = 'https://edited.example';
  const editedTwice = 'https://twice.example';
  const errors: Error[] = [];
  const keyringWrite = Promise.withResolvers<void>();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'secret_get' && (args as { key: string }).key === 'provider:shared') return 'previous-test-key';
    if (command === 'secret_set') await keyringWrite.promise;
    return null;
  });
  vi.stubGlobal('reportError', (error: Error) => errors.push(error));
  vi.stubGlobal('navigator', { locks: { request: (_name: string, work: () => unknown) => Promise.resolve(work()) } });
  vi.stubGlobal('__ABU_SHELL__', { cloud: async (action: string) => {
    if (action === 'library.snapshot') return { ok: true, value: { files: [], projects: [], transfers: [] } };
    if (action === 'migration.read' || action === 'migration.save') return { ok: true, value: null };
    throw new Error('Unexpected host request ' + action);
  } });
  let stopSync: (() => Promise<void>) | undefined;
  try {
    await a.connection.start();
    await b.connection.start();
    stopSync = installDesktopLibrarySync(b.connection);
    await confirmMigration(b.connection, await readMigrationSources(), { providers: ['excluded'], connectors: ['excluded-mcp'] });
    expect(readMigratedPreferences(store)).toEqual(readTaskPreferences(useSettingsStore.getState()));
    // Running tasks receive the stored website permissions before the desktop hears the reply.
    expect(permissionsSent).toBe(1);
    await vi.waitFor(() => expect(preferencesApplied).toBe(1));
    const provider ={ ...settings.providers[0], id: 'shared', name: 'Shared', source: 'custom' as const };
    useSettingsStore.setState({ providers: [...settings.providers, provider, { ...provider, id: 'excluded' }] });
    mcp.addServer({ transport: 'http', name: 'shared-mcp', url: 'https://8.8.8.8' });
    mcp.addServer({ transport: 'http', name: 'excluded-mcp', url: 'https://8.8.8.8' });
    mcp.addServer({ transport: 'http', name: 'private', url: 'http://localhost' });
    settings.setBrowserSitePermission(site, 'allowed');
    settings.setBrowserSitePermission(edited, 'allowed');
    settings.setBrowserSitePermission(editedTwice, 'allowed');
    await vi.waitFor(() => {
      expect(errors).toEqual([]);
      expect(readMigratedProviders(store).map(value => value.id)).toContain('shared');
      expect(readMigratedConnectors(store).map(value => value.id)).toEqual(['shared-mcp']);
      expect(readMigratedSitePermissions(store)[edited]).toBe('allowed');
    });
    settings.updateProvider('shared', { name: 'Edited model', apiKey: 'edited-test-key' });
    mcp.updateServer('shared-mcp', { url: 'https://1.1.1.1' });
    settings.setBrowserSitePermission(site, 'denied');
    settings.setMaxOutputTokens(4096);
    await vi.waitFor(() => {
      expect(readMigratedPreferences(store)).toMatchObject({ maxOutputTokens: 4096 });
      expect(preferencesApplied).toBe(2);
      expect(permissionsSent).toBe(2);
      expect(readMigratedProviders(store).find(value => value.id === 'shared')?.config.name).toBe('Edited model');
      expect(readMigratedProviders(store).find(value => value.id === 'shared')?.secrets.apiKey).toBe('edited-test-key');
      expect(readMigratedConnectors(store)[0].connector).toMatchObject({ url: 'https://1.1.1.1' });
      expect(readMigratedSitePermissions(store)[site]).toBe('denied');
    });
    const aClock = createHlc(a.device.deviceId, clock);
    const { call } = a.connection.on(a.connection.currentLine());
    const aPort: Parameters<typeof syncMigrationSettings>[4] = {
      send: params => call('migration.apply', { ...params, clientRequestId: crypto.randomUUID() }),
      probe: connector => call('connectors.probe', { connector, clientRequestId: crypto.randomUUID() }),
    };
    const included = { providers: [], connectors: [] };
    const aSources = await readMigrationSources();
    // The same connector ID refers to a public service on A and a local service on B.
    const connectors = aSources.connectors.map(entry => entry.id === 'private'
      ? { ...entry, definition: { transport: 'http' as const, name: 'private', url: 'https://1.1.1.1' } } : entry);
    const aPreferences = readTaskPreferences(useSettingsStore.getState());
    const copied = await syncMigrationSettings({ ...aSources, connectors, preferences: aPreferences }, included, {}, aClock.tick, aPort);
    expect(useMCPStore.getState().servers.private.config.url).toBe('http://localhost');
    const beforeDelete = await call('settings.pull', { since: null });
    const bState = `abu-cloud-library:${identity.serverId}:${b.device.deviceId}`;
    await vi.waitFor(() => expect(JSON.parse(localStorage.getItem(bState)!).settingsCursor).toBe(beforeDelete.cursor));
    const seen: CloudEvent[] = [];
    b.connection.onEvent(event => seen.push(event));
    if (mode === 'after reconnect') {
      b.disconnect();
      await vi.waitFor(() => expect(b.connection.getSnapshot().status).toBe('offline'));
      settings.updateProvider('shared', { name: 'Earlier offline edit' });
    }
    clock.advance(10_000);
    vi.setSystemTime(clock());
    await syncMigrationSettings({ providers: [], connectors: [], sitePermissions: {}, preferences: aPreferences }, included, copied.ledger, aClock.tick, aPort);
    const deletion = await call('settings.pull', { since: beforeDelete.cursor });
    expect(deletion.changes).toContainEqual(expect.objectContaining({
      category: 'providers', id: 'shared', deleted: true, ownerDeviceId: a.device.deviceId,
      hlc: expect.objectContaining({ time: clock(), deviceId: a.device.deviceId }),
    }));
    if (mode === 'after reconnect') {
      expect(useSettingsStore.getState().browserSitePermissions[site]).toBe('denied');
      clock.advance(10);
      vi.setSystemTime(clock());
      settings.setBrowserSitePermission(edited, 'denied');
      settings.setBrowserSitePermission(editedTwice, 'denied');
      settings.setBrowserSitePermission(editedTwice, 'allowed');
      clock.advance(1_000);
      vi.setSystemTime(clock());
      await b.connection.connect();
    }
    await vi.waitFor(() => {
      expect(useSettingsStore.getState().providers.map(entry => entry.id)).not.toContain('shared');
      expect(useMCPStore.getState().servers['shared-mcp']).toBeUndefined();
      expect(useSettingsStore.getState().browserSitePermissions[site]).toBeUndefined();
      expect(useSettingsStore.getState().browserSitePermissions[edited]).toBe(mode === 'online' ? undefined : 'denied');
      expect(readMigratedSitePermissions(store)[edited]).toBe(mode === 'online' ? undefined : 'denied');
      expect(readMigratedSitePermissions(store)[editedTwice]).toBe(mode === 'online' ? undefined : 'allowed');
    });
    expect(useSettingsStore.getState().providers.map(entry => entry.id)).toContain('excluded');
    expect(Object.keys(useMCPStore.getState().servers)).toEqual(expect.arrayContaining(['private', 'excluded-mcp']));
    expect(useMCPStore.getState().servers.private.config.url).toBe('http://localhost');
    expect(store.db.prepare('SELECT owner_device_id FROM device_connectors WHERE connector_id = ?').get('private'))
      .toMatchObject({ owner_device_id: b.device.deviceId });
    expect(events.since(0)).toEqual([]);
    expect(seen.some(event => event.type === 'settings.changed' && (event.payload as { cursor: number }).cursor === deletion.cursor))
      .toBe(mode === 'online');
    const final = await call('settings.pull', { since: null });
    expect(final.changes.find(change => change.category === 'providers' && change.id === 'shared')).toMatchObject({
      deleted: true, ownerDeviceId: a.device.deviceId,
    });
    expect(errors).toEqual([]);
  } finally {
    keyringWrite.resolve();
    await stopSync?.();
    a.connection.stop();
    b.connection.stop();
    await Promise.all([...a.serving, ...b.serving]);
    localStorage.clear();
    useSettingsStore.setState(settings);
    useMCPStore.setState(mcp);
    vi.unstubAllGlobals();
    vi.mocked(invoke).mockReset();
    vi.useRealTimers();
    fixture.dispose();
  }
});
