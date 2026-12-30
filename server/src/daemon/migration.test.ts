import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testStore } from '../testing/fixtures';
import { registerDevice, removeDevices } from '../store/devices';
import { listDeviceTools, resolveDeviceToolName } from './connectors';
import {
  createMigration, pullSettingChanges, readMigratedConnectors, readMigratedPreferences, readMigratedProviders, readMigratedSitePermissions,
} from './migration';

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

  it('withdraws only this migration’s unselected entries and credentials after a lost reply', async () => {
    const migrationId = '00000000-0000-4000-8000-000000000002';
    const hlc = { time: fixture.clock(), counter: 0, deviceId: a };
    const selected = { providers: ['mine', 'shared'], connectors: ['mcp'], sitePermissions: ['site'] };
    const provider = { id: 'mine', hlc, config: {}, secrets: { apiKey: testCredential } };
    await migration(a, {
      clientRequestId, selection: { migrationId, revision: 1, ...selected }, providers: [provider, { ...provider, id: 'shared' }],
      connectors: [{ id: 'mcp', hlc, connector }],
      sitePermissions: [{ id: 'site', hlc, site: 'example.org', verdict: 'allowed' }],
    });
    await migration(b, { clientRequestId, providers: [
      { ...provider, id: 'shared', hlc: { ...hlc, deviceId: b, counter: 1 }, secrets: { apiKey: 'other' } },
    ] });
    await migration(a, { clientRequestId, selection: { migrationId, revision: 2, providers: [], connectors: [], sitePermissions: [] } });
    expect(readMigratedProviders(fixture.store)).toEqual([{ id: 'shared', config: {}, secrets: { apiKey: 'other' } }]);
    expect(fixture.store.db.prepare('SELECT id FROM connectors WHERE deleted = 0').all()).toEqual([]);
    expect(fixture.store.db.prepare("SELECT key FROM settings WHERE key LIKE 'migration:sitePermissions:%'").all()).toEqual([]);
    expect(fixture.store.db.prepare('SELECT id FROM secrets').all()).toHaveLength(1);
  });

  it('preserves the latest selection when an earlier probe finishes after the retry', async () => {
    const pending = Promise.withResolvers<{ status: 'ready' }>();
    migration = createMigration(fixture.store, () => pending.promise);
    const selection = { migrationId: clientRequestId, revision: 1, connectors: ['mcp'], providers: [], sitePermissions: [] };
    const first = migration(a, { selection, clientRequestId, connectors: [
      { id: 'mcp', hlc: { time: fixture.clock(), deviceId: a, counter: 0 }, connector },
    ] });
    await migration(a, { clientRequestId, selection: { ...selection, revision: 2, connectors: [] } });
    pending.resolve({ status: 'ready' });
    await expect(first).rejects.toThrow('superseded');
    expect(fixture.store.db.prepare('SELECT id FROM connectors').all()).toEqual([]);
    expect(fixture.store.db.prepare('SELECT id FROM secrets').all()).toEqual([]);
  });

  it('restores another device’s existing same-name entries when a newer migration withdraws', async () => {
    const selection = { migrationId: clientRequestId, revision: 1, providers: ['model'], connectors: ['mcp'], sitePermissions: ['site'] };
    for (const [device, counter] of [[b, 1], [a, 2]] as const) {
      const hlc = { deviceId: device, time: fixture.clock(), counter };
      await migration(device, { clientRequestId, selection,
        providers: [{ id: 'model', config: {}, secrets: { apiKey: device }, hlc }],
        connectors: [{ id: 'mcp', connector: { ...connector, name: device }, hlc }],
        sitePermissions: [{ id: 'site', site: 'example.org', verdict: device === b ? 'denied' : 'allowed', hlc }],
      });
    }
    expect(readMigratedProviders(fixture.store)[0].secrets.apiKey).toBe(a);
    await migration(a, { clientRequestId, selection: { ...selection, revision: 2, providers: [], connectors: [], sitePermissions: [] } });
    expect(readMigratedProviders(fixture.store)[0]?.secrets.apiKey).toBe(b);
    expect(readMigratedConnectors(fixture.store)[0]?.connector.name).toBe(b);
    expect(readMigratedSitePermissions(fixture.store)).toEqual({ 'example.org': 'denied' });
    expect(fixture.store.db.prepare('SELECT id FROM secrets').all()).toHaveLength(2);
  });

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

  it('delivers a newly received deletion behind another item’s HLC exactly once per cursor', async () => {
    const hlc = { time: fixture.clock(), counter: 0, deviceId: a };
    await migration(b, { clientRequestId, providers: [{ id: 'other', hlc: { ...hlc, time: hlc.time + 100, deviceId: b },
      config: {}, secrets: {} }] });
    const initial = pullSettingChanges(fixture.store, null);
    await migration(a, { clientRequestId, sitePermissions: [{ id: 'older', hlc, deleted: true }] });
    const pull = pullSettingChanges(fixture.store, initial.cursor);
    expect(pull.changes).toEqual([{ category: 'sitePermissions', id: 'older', hlc, ownerDeviceId: a, deleted: true }]);
    await migration(a, { clientRequestId, sitePermissions: [{ id: 'older', hlc, site: 'older', verdict: 'allowed' }] });
    expect(pullSettingChanges(fixture.store, pull.cursor)).toEqual({ cursor: pull.cursor, changes: [] });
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

  it('preserves a device-owned localOnly connector row across another desktop’s update and deletion', async () => {
    const hlc = { time: fixture.clock(), deviceId: a, counter: 0 };
    fixture.store.db.prepare(`
      INSERT INTO connectors (id, definition, transport, status, owner_device_id, hlc, updated_at)
      VALUES ('private', '{}', 'stdio', 'localOnly', ?, ?, ?)
    `).run(a, JSON.stringify(hlc), hlc.time);
    const row = () => fixture.store.db.prepare("SELECT * FROM connectors WHERE id = 'private'").get();
    const original = row();
    for (const change of [{ connector }, { deleted: true as const }]) {
      await migration(b, { clientRequestId, connectors: [{ id: 'private', hlc: { ...hlc, deviceId: b, counter: 1 }, ...change }] });
      expect(row()).toEqual(original);
    }
  });

  it('omits an existing device-only placement from the first settings pull', async () => {
    const hlc = { time: fixture.clock(), deviceId: a, counter: 0 };
    await migration(a, { clientRequestId, deviceTools: [{ connectorId: 'private', name: 'Local', reason: 'localOnly', tools: [] }] });
    // Earlier migrations retired the shared copy with an empty definition.
    fixture.store.db.prepare(`
      INSERT INTO connectors (id, definition, transport, status, owner_device_id, hlc, deleted, updated_at)
      VALUES (?, '{}', '', 'ready', ?, ?, 1, ?)
    `).run('private', a, JSON.stringify(hlc), hlc.time);
    expect(pullSettingChanges(fixture.store, null).changes).toEqual([]);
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

  it('fails a setting, a connector and preferences stamped more than an hour after the server time, and keeps what it holds', async () => {
    const now = fixture.clock();
    const hour = 60 * 60 * 1000;
    const honest = { time: now, counter: 0, deviceId: a };
    const ahead = { time: now + hour + 1, counter: 0, deviceId: a };
    await migration(a, {
      clientRequestId,
      providers: [{ id: 'p', hlc: honest, config: { name: 'Kept' }, secrets: {} }],
      sitePermissions: [{ id: 's', hlc: honest, site: 's', verdict: 'allowed' }],
      connectors: [{ id: 'c', hlc: honest, connector }],
      preferences: { hlc: honest, values: { language: 'zh-CN' } },
    });
    const result = await migration(a, {
      clientRequestId,
      providers: [{ id: 'p', hlc: ahead, deleted: true }],
      sitePermissions: [{ id: 's', hlc: ahead, site: 's', verdict: 'denied' }],
      connectors: [{ id: 'c', hlc: ahead, deleted: true }],
      preferences: { hlc: ahead, values: { language: 'en-US' } },
    });
    expect(result.items.map(({ category, status }) => [category, status])).toEqual([
      ['providers', 'failed'], ['sitePermissions', 'failed'], ['connectors', 'failed'], ['preferences', 'failed'],
    ]);
    for (const item of result.items) expect(item).toMatchObject({ reason: expect.stringMatching(/^clockAhead: /) });
    expect(readMigratedProviders(fixture.store).map(({ id }) => id)).toEqual(['p']);
    expect(readMigratedSitePermissions(fixture.store)).toEqual({ s: 'allowed' });
    expect(readMigratedConnectors(fixture.store).map(({ id }) => id)).toEqual(['c']);
    expect(readMigratedPreferences(fixture.store)).toEqual({ language: 'zh-CN' });

    const atLimit = { time: now + hour, counter: 0, deviceId: a };
    const accepted = await migration(a, { clientRequestId, preferences: { hlc: atLimit, values: { language: 'en-US' } } });
    expect(accepted.items).toEqual([{ category: 'preferences', item: { id: 'values' }, status: 'applied' }]);
  });

  describe('preferences', () => {
    const values = {
      language: 'zh-CN', activeModel: { providerId: 'p', modelId: 'm' }, maxOutputTokens: 2048, contextWindowSize: 64000,
      agentMaxTurns: 10, disabledSkills: ['s'], disabledAgents: [], labs: { x: true }, permissionMode: 'standard',
      soul: { proactivity: 'companion' }, soulInitialized: true, safety: { enableContentGuard: true, bypass: [] },
    };

    it('stores the preferences of every key the server takes, with only the language required', async () => {
      const time = fixture.clock();
      const full = await migration(a, { clientRequestId, preferences: { hlc: { time, counter: 0, deviceId: a }, values } });
      expect(full.items).toEqual([{ category: 'preferences', item: { id: 'values' }, status: 'applied' }]);
      expect(readMigratedPreferences(fixture.store)).toEqual(values);
      const bare = await migration(a, { clientRequestId, preferences: { hlc: { time, counter: 1, deviceId: a }, values: { language: 'en-US' } } });
      expect(bare.items).toEqual([{ category: 'preferences', item: { id: 'values' }, status: 'applied' }]);
    });

    it.each([
      ['a key the server does not take', { ...values, anything: { nested: [1, 2] } }, 'anything'],
      ['a language other than the two the server speaks', { ...values, language: 'fr-FR' }, 'language'],
      ['no language', { ...values, language: undefined }, 'language'],
      ['an unknown permission mode', { ...values, permissionMode: 'no-such-mode' }, 'permissionMode'],
      ['a content check setting of another shape', { ...values, safety: 'x' }, 'safety'],
      ['a turn limit that is no number', { ...values, agentMaxTurns: '10' }, 'agentMaxTurns'],
    ])('fails preferences with %s and keeps the copy it has', async (_case, invalid, key) => {
      const time = fixture.clock();
      await migration(a, { clientRequestId, preferences: { hlc: { time, counter: 0, deviceId: a }, values } });
      const result = await migration(a, { clientRequestId, preferences: {
        hlc: { time, counter: 1, deviceId: a }, values: JSON.parse(JSON.stringify(invalid)) as Record<string, never>,
      } });
      expect(result.items).toEqual([{ category: 'preferences', item: { id: 'values' }, status: 'failed', reason: expect.stringContaining(key) }]);
      expect(result.items[0]).toMatchObject({ reason: expect.stringMatching(/^invalidPreferences: /) });
      expect(readMigratedPreferences(fixture.store)).toEqual(values);
    });

    describe('taken item by item from the desktop that changed each one last', () => {
      const send = (deviceId: string, time: number, sent: Record<string, unknown>) =>
        migration(deviceId, { clientRequestId, preferences: { hlc: { time, counter: 0, deviceId }, values: sent as Record<string, never> } });

      it('keeps the content check desktop A turned off when desktop B then changes only the model', async () => {
        const time = fixture.clock();
        await send(a, time, values);
        await send(b, time + 1, values);
        await send(a, time + 2, { ...values, safety: { enableContentGuard: false, bypass: [] } });
        // Desktop B still holds the content check it had; only its model changed.
        await send(b, time + 3, { ...values, activeModel: { providerId: 'p', modelId: 'other' } });
        expect(readMigratedPreferences(fixture.store)).toEqual({
          ...values, safety: { enableContentGuard: false, bypass: [] }, activeModel: { providerId: 'p', modelId: 'other' },
        });
      });

      it('takes a whole first copy at its own time, so a desktop paired later sets every item', async () => {
        const time = fixture.clock();
        await send(a, time, { ...values, safety: { enableContentGuard: false, bypass: [] } });
        await send(b, time + 1, values);
        expect(readMigratedPreferences(fixture.store)).toEqual(values);
      });

      it('leaves out an item the desktop that changed it last unset, and counts a removed desktop no longer', async () => {
        const time = fixture.clock();
        await send(a, time, values);
        await send(b, time + 1, { ...values, agentMaxTurns: 50, maxOutputTokens: 4096 });
        const { agentMaxTurns: _unset, ...withoutTurns } = values;
        await send(a, time + 2, withoutTurns);
        expect(readMigratedPreferences(fixture.store)).toEqual({ ...withoutTurns, maxOutputTokens: 4096 });
        removeDevices(fixture.store, [b]);
        expect(readMigratedPreferences(fixture.store)).toEqual(withoutTurns);
      });

      it('answers a copy no newer than the one it holds as unchanged and changes nothing', async () => {
        const time = fixture.clock();
        await send(a, time + 5, values);
        const stale = await send(a, time + 4, { ...values, maxOutputTokens: 1 });
        expect(stale.items).toEqual([{ category: 'preferences', item: { id: 'values' }, status: 'unchanged' }]);
        expect(readMigratedPreferences(fixture.store)).toEqual(values);
      });
    });
  });
});
