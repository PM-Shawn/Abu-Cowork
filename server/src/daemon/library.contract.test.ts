import { expect, it } from 'vitest';
import { methods } from '@abu/protocol';
import migration from '../../../protocol/fixtures/v1/migration.apply.request.json';
import upload from '../../../protocol/fixtures/v1/library.files.put.request.json';
import { testStore } from '../testing/fixtures';
import { TransferRegistry } from '../link/transfers';
import { registerDevice } from '../store/devices';
import { createLibrary } from './library';
import { createMigration, readMigratedProviders } from './migration';

it('accepts the v1 upload offer and the selected settings from the migration fixture', async () => {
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
    const result = await createMigration(fixture.store, async () => ({ status: 'ready' }), library)(owner, request);
    expect(methods['migration.apply'].result.parse(result).items).toContainEqual({
      category: 'memory', item: { path: request.memory![0].path }, status: 'failed', reason: 'unconfirmedUpload',
    });
    expect(readMigratedProviders(fixture.store).map(entry => entry.id)).toEqual(request.selection!.providers);
  } finally {
    fixture.dispose();
  }
});
