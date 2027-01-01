import { expect, it } from 'vitest';
import { methods } from '@abu/protocol';
import migration from '../../../protocol/fixtures/v1/migration.apply.request.json';
import response from '../../../protocol/fixtures/v1/migration.apply.response.json';
import upload from '../../../protocol/fixtures/v1/library.files.put.request.json';
import pulled from '../../../protocol/fixtures/v1/settings.pull.response.json';
import { testStore } from '../testing/fixtures';
import { TransferRegistry } from '../link/transfers';
import { registerDevice } from '../store/devices';
import { createLibrary } from './library';
import { createMigration, pullSettingChanges, readMigratedPreferences, readMigratedProviders } from './migration';

it('accepts the v1 upload offer, the selected settings and the preferences from the migration fixture', async () => {
  const fixture = testStore();
  try {
    const library = createLibrary(fixture.store, new TransferRegistry(fixture.clock), () => 0);
    const offer = methods['library.files.put'].params.parse(upload.params);
    const request = methods['migration.apply'].params.parse(migration.params);
    const owner = request.providers![0].hlc.deviceId;
    const device = registerDevice(fixture.store, { name: 'Fixture', type: 'desktop', publicKey: owner, protocolVersion: 1, appVersion: '1' });
    fixture.store.db.prepare('UPDATE devices SET id = ? WHERE id = ?').run(owner, device.deviceId);
    const header = library.offer(owner, offer);
    expect(library.offer(owner, offer)).toEqual(header);
    expect(methods['library.files.put'].result.parse(header)).toMatchObject({ offset: 0 });
    const migrate = createMigration(fixture.store, async () => ({ status: 'ready' }), library);
    const result = await migrate(owner, request);
    expect(methods['migration.apply'].result.parse(result).items).toContainEqual({
      category: 'memory', item: { path: request.memory![0].path }, status: 'failed', reason: 'unconfirmedUpload',
    });
    expect(readMigratedProviders(fixture.store).map(entry => entry.id)).toEqual(request.selection!.providers);
    const acknowledged = methods['migration.apply'].result.parse(response.result).items.find(item => item.category === 'preferences');
    expect(result.items).toContainEqual(acknowledged);
    expect(readMigratedPreferences(fixture.store)).toEqual(request.preferences!.values);
    const { id, hlc } = pulled.result.changes[0];
    await migrate(owner, { clientRequestId: request.clientRequestId, providers: [{ id, hlc, deleted: true }] });
    expect(pullSettingChanges(fixture.store, 1)).toEqual(pulled.result);
  } finally {
    fixture.dispose();
  }
});
