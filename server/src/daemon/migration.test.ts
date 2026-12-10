import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testStore } from '../testing/fixtures';
import { registerDevice } from '../store/devices';
import { listDeviceTools, resolveDeviceToolName } from './connectors';
import { createMigration, readMigratedProviders } from './migration';

const clientRequestId = '00000000-0000-4000-8000-000000000001';
const connector = { transport: 'http' as const, name: 'Example', url: 'https://example.com' };
const testCredential = 'synthetic-test-credential';

describe('migration settings', () => {
  let fixture: ReturnType<typeof testStore>;
  let migration: ReturnType<typeof createMigration>;
  let a: string;
  let b: string;

  beforeEach(() => {
    fixture = testStore();
    const { store } = fixture;
    const desktop = { type: 'desktop' as const, appVersion: '1.0.0', protocolVersion: 1 };
    a = registerDevice(store, { ...desktop, name: 'Desktop A', publicKey: 'test-key-a' }).deviceId;
    b = registerDevice(store, { ...desktop, name: 'Desktop B', publicKey: 'test-key-b' }).deviceId;
    migration = createMigration(store, async () => ({ status: 'ready' }));
  });
  afterEach(() => { fixture.dispose(); vi.restoreAllMocks(); });

  it('encrypts provider secrets and connector credentials through the server secret box', async () => {
    const time = fixture.clock();
    await migration(a, {
      clientRequestId,
      providers: [{
        id: 'provider-a', hlc: { time, counter: 0, deviceId: a }, config: { name: 'Model' },
        secrets: { apiKey: testCredential },
      }],
      connectors: [{
        id: 'connector-a', hlc: { time, counter: 1, deviceId: a },
        connector: { ...connector, headers: { Authorization: testCredential } },
      }],
    });
    const rows = fixture.store.db.prepare('SELECT id, ciphertext FROM secrets').all() as { id: string; ciphertext: Uint8Array }[];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(Buffer.from(row.ciphertext).includes(testCredential)).toBe(false);
      expect(Buffer.from(fixture.store.secrets.get(row.id)).includes(testCredential)).toBe(true);
    }
    const setting = fixture.store.db.prepare("SELECT value FROM settings WHERE key = 'migration:providers:provider-a'").get();
    const definition = fixture.store.db.prepare("SELECT definition FROM connectors WHERE id = 'connector-a'").get();
    expect(JSON.stringify({ setting, definition }).includes(testCredential)).toBe(false);
  });

  it('keeps the newest shared connector and retains deletions against stale updates', async () => {
    const time = fixture.clock();
    await migration(a, { clientRequestId, connectors: [
      { id: 'shared', hlc: { time, counter: 2, deviceId: a }, connector },
    ] });
    await migration(b, { clientRequestId, connectors: [
      { id: 'shared', hlc: { time, counter: 1, deviceId: b }, connector: { ...connector, name: 'Older' } },
    ] });
    const row = () => fixture.store.db.prepare("SELECT owner_device_id, deleted FROM connectors WHERE id='shared'").get();
    expect(row()).toMatchObject({ owner_device_id: a, deleted: 0 });
    await migration(b, { clientRequestId, connectors: [
      { id: 'shared', hlc: { time, counter: 3, deviceId: b }, deleted: true },
    ] });
    await migration(a, { clientRequestId, connectors: [
      { id: 'shared', hlc: { time, counter: 2, deviceId: a }, connector },
    ] });
    expect(row()).toMatchObject({ owner_device_id: b, deleted: 1 });
  });

  it('replaces only the sending desktop’s local tools and returns device-targeted worker definitions', async () => {
    await migration(a, { clientRequestId, deviceTools: [{
      connectorId: 'local', name: 'Local', reason: 'userExcluded',
      tools: [{ name: 'local_read', description: 'Read locally', inputSchema: { type: 'object' } }],
    }] });
    await migration(b, { clientRequestId, deviceTools: [] });
    expect(fixture.store.db.prepare('SELECT owner_device_id, reason FROM device_connectors').all())
      .toEqual([{ owner_device_id: a, reason: 'userExcluded' }]);
    const tools = listDeviceTools(fixture.store);
    expect(tools).toEqual([{
      name: expect.stringMatching(/^device_local_read_/u), description: 'Read locally (Desktop A)', inputSchema: { type: 'object' },
      location: 'device', deviceId: a, externalEffect: 'always',
    }]);
    expect(resolveDeviceToolName(fixture.store, a, tools[0].name)).toBe('local_read');
    expect(resolveDeviceToolName(fixture.store, b, tools[0].name)).toBeUndefined();
    await migration(b, { clientRequestId, deviceTools: [{
      connectorId: 'local', name: 'Local', reason: 'localOnly',
      tools: [{ name: 'local_read', description: 'Read locally', inputSchema: { type: 'object' } }],
    }] });
    expect(new Set(listDeviceTools(fixture.store).map(tool => tool.name)).size).toBe(2);
    expect(listDeviceTools(fixture.store).find(tool => tool.deviceId === a)?.name).toBe(tools[0].name);
    await migration(b, { clientRequestId, deviceTools: [] });
    await migration(a, { clientRequestId, deviceTools: [] });
    expect(listDeviceTools(fixture.store)).toEqual([]);
  });

  it('exposes only migrated live model services to the cloud settings reader', async () => {
    const time = fixture.clock();
    await migration(a, { clientRequestId, providers: [
      { id: 'included', hlc: { time, counter: 1, deviceId: a }, config: { name: 'Included' }, secrets: {} },
      { id: 'removed', hlc: { time, counter: 2, deviceId: a }, config: { name: 'Removed' }, secrets: {} },
    ] });
    await migration(b, { clientRequestId, providers: [
      { id: 'removed', hlc: { time, counter: 3, deviceId: b }, deleted: true },
    ] });
    expect(readMigratedProviders(fixture.store).map(({ id }) => id)).toEqual(['included']);
  });
});
