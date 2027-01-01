import { expect, it } from 'vitest';
import { methods } from '@abu/protocol';
import { readTaskPreferences } from '@/core/cloud/migrationManifest';
import { createBrowserPermissionConfig, resolveBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import { useSettingsStore } from '@/stores/settingsStore';
import { registerDevice } from '../store/devices';
import { testStore } from '../testing/fixtures';
import { createMigration, readMigratedPreferences } from './migration';

it('uses the last desktop edit to the complete website rules, including embedded uploads', async () => {
  const fixture = testStore();
  try {
    const { store } = fixture;
    const register = (name: string) => registerDevice(store, { name, publicKey: name, type: 'desktop',
      appVersion: '1.0.0', protocolVersion: 1 }).deviceId;
    const a = register('desktop-a');
    const b = register('desktop-b');
    const migrate = createMigration(store, async () => ({ status: 'ready' }));
    const host = 'https://work.example';
    const frame = 'https://form.example';
    const config = createBrowserPermissionConfig();
    config.defaults.upload = 'allow';
    config.embeddedSites[host] = { [frame]: { browse: 'inherit', upload: 'deny', script: 'ask' } };
    const values = readTaskPreferences({ ...useSettingsStore.getState(), browserPermissionConfigV2: config });
    expect(values.browserPermissionConfigV2).toEqual(config);
    const send = async (deviceId: string, counter: number, prefs: unknown) => migrate(deviceId,
      methods['migration.apply'].params.parse({ clientRequestId: '00000000-0000-4000-8000-000000000016',
        preferences: { hlc: { time: fixture.clock(), counter, deviceId }, values: prefs } }));
    await send(a, 0, values);
    const allowed = structuredClone(config);
    allowed.embeddedSites[host][frame].upload = 'allow';
    await send(b, 1, { ...values, browserPermissionConfigV2: allowed });
    await send(a, 2, { ...values, language: 'en-US', agentMaxTurns: 17 });
    const received = readMigratedPreferences(store)!.browserPermissionConfigV2;
    expect(resolveBrowserPermissionConfig(received, 'upload', [{ origin: frame, embeddedIn: host }]).decision).toBe('allow');
    const bad = await send(a, 3, { ...values, browserPermissionConfigV2: { ...allowed,
      embeddedSites: { [host]: { [frame]: { upload: 'yes' } } } } });
    expect(bad.items).toContainEqual(expect.objectContaining({ category: 'preferences', status: 'failed' }));
    expect(readMigratedPreferences(store)!.browserPermissionConfigV2).toEqual(allowed);
  } finally {
    fixture.dispose();
  }
});
