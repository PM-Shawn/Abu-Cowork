import { methods, RpcErrorCode, type RpcMethod } from '@abu/protocol';
import type { z } from 'zod';
import { compareHlc, type Hlc } from '../../../src/core/cloud/hlc';
import type { LinkServices } from '../link/services';
import type { MethodContext } from '../link/session';
import { RpcFailure } from '../link/rpcFailure';
import type { Store } from '../store/store';
import { replaceDeviceTools, serverConnectorProbe, type Connector, type ConnectorProbe } from './connectors';
import { createLibrary, libraryCategory, type Library } from './library';

type Params<M extends RpcMethod> = z.output<(typeof methods)[M]['params']>;
type MigrationParams = Params<'migration.apply'>;
type Item = z.output<typeof methods['migration.apply']['result']>['items'][number];
type FileCategory = 'memory' | 'skills' | 'agents';
type ProviderEntry = Extract<NonNullable<MigrationParams['providers']>[number], { config: unknown }>;
type ProviderData = Pick<ProviderEntry, 'config' | 'secrets'>;

interface SettingValue {
  hlc: Hlc;
  deleted?: true;
  secretRef?: string;
  site?: string;
  verdict?: 'allowed' | 'denied';
}

interface ConnectorRow {
  hlc: string;
  secret_ref: string | null;
  owner_device_id: string | null;
}

export function readMigratedProviders(store: Store): ({ id: string } & ProviderData)[] {
  const prefix = 'migration:providers:';
  const rows = store.db.prepare('SELECT key, value FROM settings WHERE key LIKE ? ORDER BY key')
    .all(prefix + '%') as { key: string; value: string }[];
  return rows.flatMap(row => {
    const value = JSON.parse(row.value) as SettingValue;
    if (value.deleted || !value.secretRef) return [];
    const provider = JSON.parse(Buffer.from(store.secrets.get(value.secretRef)).toString('utf8')) as ProviderData;
    return [{ id: row.key.slice(prefix.length), ...provider }];
  });
}

export function readMigratedSitePermissions(store: Store): Record<string, 'allowed' | 'denied'> {
  const rows = store.db.prepare("SELECT value FROM settings WHERE key LIKE 'migration:sitePermissions:%'").all() as { value: string }[];
  return Object.fromEntries(rows.flatMap(row => {
    const { site, verdict, deleted } = JSON.parse(row.value) as SettingValue;
    return !deleted && site && verdict ? [[site, verdict]] : [];
  }));
}

export function readMigratedConnectors(store: Store): { id: string; connector: Connector }[] {
  const rows = store.db.prepare("SELECT id, secret_ref FROM connectors WHERE deleted = 0 AND status = 'ready' AND secret_ref IS NOT NULL ORDER BY id")
    .all() as unknown as { id: string; secret_ref: string }[];
  return rows.map(row => ({
    id: row.id, connector: JSON.parse(Buffer.from(store.secrets.get(row.secret_ref)).toString('utf8')) as Connector,
  }));
}

export function createMigration(store: Store, probe: ConnectorProbe, library?: Library) {
  const putSetting = store.db.prepare(`
    INSERT INTO settings (key, value, updated_at, updated_by_device_id) VALUES (?, ?, ?, ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at,
      updated_by_device_id = excluded.updated_by_device_id
  `);
  const getSetting = store.db.prepare('SELECT value FROM settings WHERE key = ?');
  const getConnector = store.db.prepare('SELECT hlc, secret_ref, owner_device_id FROM connectors WHERE id = ?');
  const putConnector = store.db.prepare(`
    INSERT INTO connectors (id, definition, transport, status, reason, secret_ref, owner_device_id, hlc, deleted, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET definition = excluded.definition, transport = excluded.transport,
      status = excluded.status, reason = excluded.reason, tools = NULL, secret_ref = excluded.secret_ref,
      owner_device_id = excluded.owner_device_id, hlc = excluded.hlc, deleted = excluded.deleted,
      updated_at = excluded.updated_at
  `);
  const seal = (kind: string, value: unknown) => store.secrets.put(kind, Buffer.from(JSON.stringify(value)));

  return async (deviceId: string, params: MigrationParams): Promise<{ items: Item[] }> => {
    const items: Item[] = [];
    for (const category of ['memory', 'skills', 'agents'] as const satisfies readonly FileCategory[]) {
      for (const file of params[category] ?? []) {
        if (!library) throw new Error('Library is required for file migration');
        const outcome = libraryCategory(file.path) === category
          ? library.apply(deviceId, file) : { status: 'failed' as const, reason: 'invalidLibraryPath' };
        items.push({ category, item: { path: file.path }, ...outcome });
      }
    }
    const connectors = await Promise.all((params.connectors ?? []).map(async entry => ({
      entry, outcome: entry.deleted ? undefined : await probe(entry.connector),
    })));

    store.transaction(() => {
      for (const category of ['providers', 'sitePermissions'] as const) {
        for (const entry of params[category] ?? []) {
          const item = { id: entry.id };
          if (entry.hlc.deviceId !== deviceId) {
            items.push({ category, item, status: 'failed', reason: 'invalidClockOwner' });
            continue;
          }
          const key = `migration:${category}:${entry.id}`;
          const row = getSetting.get(key) as { value: string } | undefined;
          const old = row ? JSON.parse(row.value) as SettingValue : undefined;
          if (old && compareHlc(entry.hlc, old.hlc) <= 0) {
            items.push({ category, item, status: 'unchanged' });
            continue;
          }
          const value: SettingValue = { hlc: entry.hlc };
          if (entry.deleted) value.deleted = true;
          else if ('config' in entry) value.secretRef = seal('provider', { config: entry.config, secrets: entry.secrets });
          else { value.site = entry.site; value.verdict = entry.verdict; }
          putSetting.run(key, JSON.stringify(value), store.now(), deviceId);
          if (old?.secretRef) store.secrets.delete(old.secretRef);
          items.push({ category, item, status: 'applied' });
        }
      }
      for (const { entry, outcome } of connectors) {
        const category = 'connectors';
        const item = { id: entry.id };
        if (entry.hlc.deviceId !== deviceId) {
          items.push({ category, item, status: 'failed', reason: 'invalidClockOwner' });
          continue;
        }
        const old = getConnector.get(entry.id) as unknown as ConnectorRow | undefined;
        if (old && compareHlc(entry.hlc, JSON.parse(old.hlc) as Hlc) <= 0) {
          items.push({ category, item, status: 'unchanged' });
          continue;
        }
        if (outcome?.status === 'localOnly') {
          items.push({ category, item, ...outcome });
          continue;
        }
        const connector: Connector | undefined = entry.deleted ? undefined : entry.connector;
        putConnector.run(
          entry.id, JSON.stringify(connector ? { name: connector.name, enabled: connector.enabled } : {}),
          connector?.transport ?? '', 'ready', null, connector ? seal('connector', connector) : null,
          deviceId, JSON.stringify(entry.hlc), Number(entry.deleted === true), store.now(),
        );
        if (old?.secret_ref) store.secrets.delete(old.secret_ref);
        items.push({ category, item, status: outcome?.status ?? 'applied' });
      }
      if (params.deviceTools) {
        replaceDeviceTools(store, deviceId, params.deviceTools);
        for (const entry of params.deviceTools) {
          const hosted = getConnector.get(entry.connectorId) as unknown as ConnectorRow | undefined;
          if (hosted?.owner_device_id !== deviceId || !hosted.secret_ref) continue;
          putConnector.run(entry.connectorId, '{}', '', 'ready', null, null, deviceId, hosted.hlc, 1, store.now());
          store.secrets.delete(hosted.secret_ref);
        }
      }
    });
    return { items };
  };
}

export function registerMigrationMethods(store: Store, link: LinkServices): () => void {
  const library = createLibrary(store, link.transfers, link.events.publishEvent);
  const probe = serverConnectorProbe(store);
  const migrate = createMigration(store, probe, library);
  const desktop = ({ device }: MethodContext) => {
    if (device.type !== 'desktop') throw new RpcFailure(RpcErrorCode.invalidRequest, 'Library access requires a paired desktop');
    return device.deviceId;
  };
  link.router.register('connectors.probe', (params, context) => {
    desktop(context);
    return probe(params.connector);
  });
  link.router.register('migration.apply', (params, context) => {
    const deviceId = desktop(context);
    if (params.memory?.length || params.skills?.length || params.agents?.length) library.scan();
    return migrate(deviceId, params);
  });
  link.router.register('library.files.put', (params, context) => library.offer(desktop(context), params));
  link.router.register('library.pull', (params, context) => {
    const deviceId = desktop(context);
    library.scan();
    return library.pull(deviceId, params.since);
  });
  link.router.register('library.push', (params, context) => {
    const deviceId = desktop(context);
    library.scan();
    const failed = params.changes.flatMap(change => {
      const outcome = library.apply(deviceId, change);
      return outcome.status === 'failed' ? [{ path: change.path, status: outcome.status, reason: outcome.reason }] : [];
    });
    return failed.length ? { ok: true, failed } : { ok: true };
  });
  return library.scan;
}
