// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { methods } from '@abu/protocol';
import response from '../../../protocol/fixtures/v1/library.files.put.response.json';
import request from '../../../protocol/fixtures/v1/library.files.put.request.json';
import pulled from '../../../protocol/fixtures/v1/settings.pull.response.json';
import migration from '../../../protocol/fixtures/v1/migration.apply.request.json';
import { useSettingsStore } from '@/stores/settingsStore';
import { cloudConnection } from './connection';
import { applySettingDeletion, readTaskPreferences, uploadLibraryFile } from './migrationManifest';

it('applies the v1 pulled deletion to the matching desktop model and its migration ledger', async () => {
  const original = useSettingsStore.getState();
  const change = methods['settings.pull'].result.parse(pulled.result).changes[0];
  const provider = { ...original.providers[0], source: 'custom' as const, id: change.id };
  const ledger = { providers: { [provider.id]: 'prior-hash' } };
  try {
    useSettingsStore.setState({ providers: [...original.providers, provider] });
    await applySettingDeletion(change, ledger, { providers: [], connectors: [] });
    expect(useSettingsStore.getState().providers).toEqual(original.providers);
    expect(ledger.providers).toEqual({});
  } finally {
    useSettingsStore.setState(original);
  }
});

it('sends preferences of the v1 migration shape, with the fields of the fixture, to a server without later capabilities', () => {
  const values = readTaskPreferences(useSettingsStore.getState(), []);
  const { preferences } = methods['migration.apply'].params.parse({ ...migration.params, preferences: { hlc: migration.params.preferences.hlc, values } });
  expect(preferences!.values).toEqual(values);
  expect(Object.keys(values).sort()).toEqual(Object.keys(migration.params.preferences.values).sort());
});

it('passes the v1 server resume offset into the desktop bulk request', async () => {
  const server = { serverId: 'server', serverEndpointId: 'endpoint', serverName: 'Cloud', deviceId: 'desktop' };
  const header = methods['library.files.put'].result.parse(response.result);
  const cloud = vi.fn(async () => ({ ok: true, value: { ok: true } }));
  vi.stubGlobal('__ABU_SHELL__', { cloud });
  vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({ server, status: 'connected', revision: 1 });
  vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({
    correction: 0, hello: { dataEpoch: 'epoch' } as NonNullable<ReturnType<typeof cloudConnection.connectionClock>>['hello'],
  });
  vi.spyOn(cloudConnection, 'call').mockResolvedValue(header);
  try {
    await expect(uploadLibraryFile(cloudConnection, request.params)).resolves.toBe(header.transferId);
    expect(cloud).toHaveBeenCalledWith('bulk.upload', { serverId: server.serverId, path: request.params.path, header });
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  }
});
