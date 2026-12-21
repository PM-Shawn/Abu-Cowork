import { isDeepStrictEqual } from 'node:util';
import { libraryCategory, methods, RpcErrorCode, taskPreferences, type RpcMethod } from '@abu/protocol';
import type { z } from 'zod';
import { compareHlc, type Hlc } from '../../../src/core/cloud/hlc';
import type { LinkServices } from '../link/services';
import type { MethodContext } from '../link/session';
import { RpcFailure } from '../link/rpcFailure';
import type { Store } from '../store/store';
import { clockAheadReason } from './clockAhead';
import { replaceDeviceTools, serverConnectorProbe, type Connector, type ConnectorProbe } from './connectors';
import { createLibrary, type Library } from './library';

type Params<M extends RpcMethod> = z.output<(typeof methods)[M]['params']>;
type MigrationParams = Params<'migration.apply'>;
type Item = z.output<typeof methods['migration.apply']['result']>['items'][number];
type FileCategory = 'memory' | 'skills' | 'agents';
type ProviderEntry = Extract<NonNullable<MigrationParams['providers']>[number], { config: unknown }>;
type ProviderData = Pick<ProviderEntry, 'config' | 'secrets'>;
type SettingCategory = 'providers' | 'connectors' | 'sitePermissions';
type Selection = NonNullable<MigrationParams['selection']>;
type ProbedConnector = {
  entry: NonNullable<MigrationParams['connectors']>[number];
  outcome: Awaited<ReturnType<ConnectorProbe>> | undefined;
};

interface SettingValue {
  migrationId?: string;
  revision?: number;
  hlc: Hlc;
  deleted?: true;
  secretRef?: string;
  site?: string;
  verdict?: 'allowed' | 'denied';
}

interface ConnectorRow {
  status: string;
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

const preferencesPrefix = 'migration:preferences:';

/** Each problem `taskPreferences` found, as `key: message`, a key the server does not take included. */
function preferenceIssues(error: z.ZodError): string {
  return error.issues.map((issue) => {
    const keys = issue.code === 'unrecognized_keys' ? issue.keys : [issue.path.join('.')];
    return `${keys.join(', ')}: ${issue.message}`;
  }).join('; ');
}
/** The one item a desktop's preferences are acknowledged as in `migration.apply`. */
const preferencesItem = { id: 'values' };

/**
 * One desktop's copy of its preferences: the time of the copy, and each item with the time
 * this desktop last changed it. An item the desktop unset keeps its time and has no value.
 */
interface PreferencesCopy {
  hlc: Hlc;
  items: Record<string, { hlc: Hlc; value?: unknown }>;
}

/**
 * The copy `values` makes of a desktop's preferences: an item that changed from `previous`,
 * or was unset since, takes `hlc`; an item that did not change keeps its time. A desktop's
 * first copy takes `hlc` for every item.
 */
function nextPreferencesCopy(previous: PreferencesCopy | undefined, hlc: Hlc, values: Record<string, unknown>): PreferencesCopy {
  const items: PreferencesCopy['items'] = {};
  for (const [key, value] of Object.entries(values)) {
    const before = previous?.items[key];
    items[key] = before && 'value' in before && isDeepStrictEqual(before.value, value) ? before : { hlc, value };
  }
  for (const [key, before] of Object.entries(previous?.items ?? {})) {
    if (!(key in values)) items[key] = 'value' in before ? { hlc } : before;
  }
  return { hlc, items };
}

/**
 * The preferences runs take: each item from the paired desktop that changed it last. Each
 * desktop keeps its own copy, and a removed desktop's copy no longer counts. Undefined until
 * a desktop sent one.
 */
export function readMigratedPreferences(store: Store): Record<string, unknown> | undefined {
  const rows = store.db.prepare(`
    SELECT settings.value FROM settings JOIN devices ON settings.key = ? || devices.id
    WHERE devices.removed_at IS NULL
  `).all(preferencesPrefix) as { value: string }[];
  if (!rows.length) return undefined;
  const latest = new Map<string, { hlc: Hlc; value?: unknown }>();
  for (const row of rows) {
    for (const [key, item] of Object.entries((JSON.parse(row.value) as PreferencesCopy).items)) {
      const other = latest.get(key);
      if (!other || compareHlc(item.hlc, other.hlc) > 0) latest.set(key, item);
    }
  }
  return Object.fromEntries([...latest].flatMap(([key, item]) => ('value' in item ? [[key, item.value]] : [])));
}

const cursorKey = 'migration:settingsCursor';

export function settingsCursor(store: Store): number {
  return Number(store.db.prepare('SELECT value FROM settings WHERE key = ?').get(cursorKey)?.value ?? 0);
}

export function pullSettingChanges(store: Store, since: number | null): z.output<typeof methods['settings.pull']['result']> {
  return store.transaction(() => {
    // Revision zero includes settings written before incremental pulls were introduced.
    const after = since ?? -1;
    const changes: z.output<typeof methods['settings.pull']['result']>['changes'] = [];
    for (const category of ['providers', 'sitePermissions'] as const) {
      const prefix = `migration:${category}:`;
      for (const row of store.db.prepare(`
        SELECT key, value, updated_by_device_id FROM settings
        WHERE key GLOB ? AND coalesce(json_extract(value, '$.revision'), 0) > ? ORDER BY key
      `).all(prefix + '*', after)) {
        const value = JSON.parse(String(row.value)) as SettingValue;
        changes.push({ category, id: String(row.key).slice(prefix.length), hlc: value.hlc,
          ownerDeviceId: String(row.updated_by_device_id), deleted: value.deleted === true });
      }
    }
    for (const row of store.db.prepare(`
      SELECT id, hlc, owner_device_id, deleted FROM connectors
      WHERE status = 'ready' AND coalesce(json_extract(definition, '$.revision'), 0) > ?
        AND json_extract(definition, '$.deviceOnly') IS NOT 1
        AND NOT (deleted = 1 AND json_extract(definition, '$.revision') IS NULL AND EXISTS (
          SELECT 1 FROM device_connectors AS local
          WHERE local.connector_id = connectors.id AND local.owner_device_id = connectors.owner_device_id
        ))
      ORDER BY id
    `).all(after)) {
      changes.push({ category: 'connectors', id: String(row.id), hlc: JSON.parse(String(row.hlc)) as Hlc,
        ownerDeviceId: String(row.owner_device_id), deleted: row.deleted === 1 });
    }
    return { changes, cursor: settingsCursor(store) };
  });
}

export function createMigration(store: Store, probe: ConnectorProbe, library?: Library, publish?: (cursor: number) => void) {
  const putSetting = store.db.prepare(`
    INSERT INTO settings (key, value, updated_at, updated_by_device_id) VALUES (?, ?, ?, ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at,
      updated_by_device_id = excluded.updated_by_device_id
  `);
  const getSetting = store.db.prepare('SELECT value FROM settings WHERE key = ?');
  const getConnector = store.db.prepare('SELECT hlc, secret_ref, status, owner_device_id FROM connectors WHERE id = ?');
  const putConnector = store.db.prepare(`
    INSERT INTO connectors (id, definition, transport, status, reason, secret_ref, owner_device_id, hlc, deleted, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET definition = excluded.definition, transport = excluded.transport,
      status = excluded.status, reason = excluded.reason, tools = NULL, secret_ref = excluded.secret_ref,
      owner_device_id = excluded.owner_device_id, hlc = excluded.hlc, deleted = excluded.deleted,
      updated_at = excluded.updated_at
  `);
  const seal = (kind: string, value: unknown) => store.secrets.put(kind, Buffer.from(JSON.stringify(value)));

  // An initial migration can be revised after a lost receipt. Keep the preceding
  // owner's row and secret reference together until that choice has been resolved.
  type Columns = Record<string, string | number | null>;
  interface PriorVersion {
    category: SettingCategory; id: string; owner: string; migrationId?: string;
    hlc: Hlc; secretRef?: string; columns: Columns;
  }
  const previousVersions = store.db.prepare("SELECT key, value FROM settings WHERE key LIKE 'migrationHistory:%'");
  const eraseVersion = store.db.prepare('DELETE FROM settings WHERE key = ?');
  const restoreSetting = store.db.prepare('INSERT INTO settings (key, value, updated_at, updated_by_device_id) VALUES ($key, $value, $updated_at, $updated_by_device_id)');
  const restoreConnector = store.db.prepare(`
    INSERT INTO connectors (id, definition, transport, status, reason, tools, secret_ref, owner_device_id, hlc, deleted, updated_at)
    VALUES ($id, $definition, $transport, $status, $reason, $tools, $secret_ref, $owner_device_id, $hlc, $deleted, $updated_at)
  `);

  function retainPrevious(category: SettingCategory, id: string, deviceId: string, selection?: Selection) {
    if (!selection) return false;
    const connector = category === 'connectors';
    const columns = (connector
      ? store.db.prepare('SELECT * FROM connectors WHERE id = ?').get(id)
      : store.db.prepare('SELECT * FROM settings WHERE key = ?').get(`migration:${category}:${id}`)) as Columns | undefined;
    if (!columns) return false;
    const value = JSON.parse(String(connector ? columns.definition : columns.value)) as SettingValue;
    const hlc: Hlc = connector ? JSON.parse(String(columns.hlc)) : value.hlc;
    if (hlc.deviceId === deviceId && value.migrationId === selection.migrationId) return false;
    const secretRef = connector ? columns.secret_ref as string | null : value.secretRef;
    const version: PriorVersion = { category, id, owner: hlc.deviceId, migrationId: value.migrationId, hlc, secretRef: secretRef ?? undefined, columns };
    const key = 'migrationHistory:' + JSON.stringify([category, id, hlc.deviceId, value.migrationId]);
    const previous = getSetting.get(key);
    if (previous) {
      const replaced = JSON.parse(String(previous.value)) as PriorVersion;
      if (replaced.secretRef && replaced.secretRef !== secretRef) store.secrets.delete(replaced.secretRef);
    }
    putSetting.run(key, JSON.stringify(version), store.now(), hlc.deviceId);
    return true;
  }

  function withdraw(deviceId: string, selection: Selection, revision: () => number) {
    const key = `migration:revision:${deviceId}:${selection.migrationId}`;
    const saved = getSetting.get(key);
    if (saved && Number(saved.value) > selection.revision) throw new Error('Migration selection was superseded');
    putSetting.run(key, String(selection.revision), store.now(), deviceId);
    const retained = new Map<string, { key: string; value: PriorVersion }>();
    for (const row of previousVersions.all()) {
      const value = JSON.parse(String(row.value)) as PriorVersion;
      if (value.owner === deviceId && value.migrationId === selection.migrationId && !selection[value.category].includes(value.id)) {
        eraseVersion.run(row.key);
        if (value.secretRef) store.secrets.delete(value.secretRef);
        continue;
      }
      const itemKey = JSON.stringify([value.category, value.id]);
      const other = retained.get(itemKey);
      if (!other || compareHlc(value.hlc, other.value.hlc) > 0) retained.set(itemKey, { key: String(row.key), value });
    }
    const restore = (category: SettingCategory, id: string) => {
      const prior = retained.get(JSON.stringify([category, id]));
      if (!prior) return;
      const column = category === 'connectors' ? 'definition' : 'value';
      const metadata = JSON.parse(String(prior.value.columns[column])) as SettingValue;
      prior.value.columns[column] = JSON.stringify({ ...metadata, revision: revision() });
      (category === 'connectors' ? restoreConnector : restoreSetting).run(prior.value.columns);
      eraseVersion.run(prior.key);
    };
    for (const category of ['providers', 'sitePermissions'] as const) {
      const prefix = `migration:${category}:`;
      const removed = store.db.prepare(`
        DELETE FROM settings WHERE updated_by_device_id = ? AND key LIKE ?
          AND json_extract(value, '$.migrationId') = ?
          AND substr(key, ?) NOT IN (SELECT value FROM json_each(?))
        RETURNING key, value
      `).all(deviceId, prefix + '%', selection.migrationId, prefix.length + 1, JSON.stringify(selection[category]));
      for (const row of removed) {
        const { secretRef } = JSON.parse(String(row.value)) as SettingValue;
        if (secretRef) store.secrets.delete(secretRef);
        restore(category, String(row.key).slice(prefix.length));
      }
    }
    const removed = store.db.prepare(`
      DELETE FROM connectors WHERE owner_device_id = ? AND json_extract(definition, '$.migrationId') = ?
        AND id NOT IN (SELECT value FROM json_each(?)) RETURNING id, secret_ref
    `).all(deviceId, selection.migrationId, JSON.stringify(selection.connectors));
    for (const row of removed) {
      if (typeof row.secret_ref === 'string') store.secrets.delete(row.secret_ref);
      restore('connectors', String(row.id));
    }
  }

  /** Probes the migrated connectors; this changes nothing on the server. */
  async function prepare(params: MigrationParams): Promise<ProbedConnector[]> {
    return Promise.all((params.connectors ?? []).map(async entry => ({
      entry, outcome: entry.deleted ? undefined : await probe(entry.connector),
    })));
  }

  /** Applies the migration from the probe outcomes, synchronously, inside the caller's transaction. */
  function commit(deviceId: string, params: MigrationParams, connectors: ProbedConnector[]) {
    const items: Item[] = [];
    let projects: MigrationParams['projects'];
    if (params.projects) {
      if (!library) throw new Error('Library is required for project assignments');
      projects = library.exchange(params.projects, []).projects;
    }
    for (const category of ['memory', 'skills', 'agents'] as const satisfies readonly FileCategory[]) {
      for (const file of params[category] ?? []) {
        if (!library) throw new Error('Library is required for file migration');
        const outcome = libraryCategory(file.path) === category
          ? library.apply(deviceId, file) : { status: 'failed' as const, reason: 'invalidLibraryPath' };
        items.push({ category, item: { path: file.path }, ...outcome });
      }
    }

    let changed: number | undefined;
    store.transaction(() => {
      // Delivery order belongs to the server. An offline edit can arrive with an older HLC
      // than the last change pulled for an unrelated item.
      const revision = () => changed ??= settingsCursor(store) + 1;
      const selection = params.selection;
      if (selection) withdraw(deviceId, selection, revision);
      for (const category of ['providers', 'sitePermissions'] as const) {
        for (const entry of params[category] ?? []) {
          if (selection && !selection[category].includes(entry.id)) throw new Error('Unselected migration item');
          const item = { id: entry.id };
          if (entry.hlc.deviceId !== deviceId) {
            items.push({ category, item, status: 'failed', reason: 'invalidClockOwner' });
            continue;
          }
          const ahead = clockAheadReason(entry.hlc, store.now());
          if (ahead) {
            items.push({ category, item, status: 'failed', reason: ahead });
            continue;
          }
          const key = `migration:${category}:${entry.id}`;
          const row = getSetting.get(key) as { value: string } | undefined;
          const old = row ? JSON.parse(row.value) as SettingValue : undefined;
          if (old && compareHlc(entry.hlc, old.hlc) <= 0) {
            items.push({ category, item, status: 'unchanged' });
            continue;
          }
          const value: SettingValue = { hlc: entry.hlc, migrationId: selection?.migrationId, revision: revision() };
          if (entry.deleted) value.deleted = true;
          else if ('config' in entry) value.secretRef = seal('provider', { config: entry.config, secrets: entry.secrets });
          else { value.site = entry.site; value.verdict = entry.verdict; }
          const retained = old && retainPrevious(category, entry.id, deviceId, selection);
          putSetting.run(key, JSON.stringify(value), store.now(), deviceId);
          if (!retained && old?.secretRef) store.secrets.delete(old.secretRef);
          items.push({ category, item, status: 'applied' });
        }
      }
      for (const { entry, outcome } of connectors) {
        if (selection && !selection.connectors.includes(entry.id)) throw new Error('Unselected migration connector');
        const category = 'connectors';
        const item = { id: entry.id };
        if (entry.hlc.deviceId !== deviceId) {
          items.push({ category, item, status: 'failed', reason: 'invalidClockOwner' });
          continue;
        }
        const ahead = clockAheadReason(entry.hlc, store.now());
        if (ahead) {
          items.push({ category, item, status: 'failed', reason: ahead });
          continue;
        }
        const old = getConnector.get(entry.id) as unknown as ConnectorRow | undefined;
        if (old && ((old.status === 'localOnly' && old.owner_device_id !== deviceId)
          || compareHlc(entry.hlc, JSON.parse(old.hlc) as Hlc) <= 0)) {
          items.push({ category, item, status: 'unchanged' });
          continue;
        }
        if (outcome?.status === 'localOnly') {
          items.push({ category, item, ...outcome });
          continue;
        }
        const connector: Connector | undefined = entry.deleted ? undefined : entry.connector;
        const retained = old && retainPrevious(category, entry.id, deviceId, selection);
        putConnector.run(
          entry.id, JSON.stringify({ name: connector?.name, enabled: connector?.enabled, migrationId: selection?.migrationId, revision: revision() }),
          connector?.transport ?? '', 'ready', null, connector ? seal('connector', connector) : null,
          deviceId, JSON.stringify(entry.hlc), Number(entry.deleted === true), store.now(),
        );
        if (!retained && old?.secret_ref) store.secrets.delete(old.secret_ref);
        items.push({ category, item, status: outcome?.status ?? 'applied' });
      }
      if (params.deviceTools) {
        replaceDeviceTools(store, deviceId, params.deviceTools);
        for (const entry of params.deviceTools) {
          if (selection) continue;
          const hosted = getConnector.get(entry.connectorId) as unknown as ConnectorRow | undefined;
          if (hosted?.owner_device_id !== deviceId || !hosted.secret_ref) continue;
          putConnector.run(entry.connectorId, '{"deviceOnly":true}', '', 'ready', null, null, deviceId, hosted.hlc, 1, store.now());
          store.secrets.delete(hosted.secret_ref);
        }
      }
      if (params.preferences) {
        // Each desktop's copy is its own; runs take each item from the desktop that changed it
        // last, so nothing is pulled back.
        const { hlc, values } = params.preferences;
        const key = preferencesPrefix + deviceId;
        const row = getSetting.get(key) as { value: string } | undefined;
        const checked = taskPreferences.safeParse(values);
        const ahead = clockAheadReason(hlc, store.now());
        if (hlc.deviceId !== deviceId) {
          items.push({ category: 'preferences', item: preferencesItem, status: 'failed', reason: 'invalidClockOwner' });
        } else if (ahead) {
          items.push({ category: 'preferences', item: preferencesItem, status: 'failed', reason: ahead });
        } else if (!checked.success) {
          items.push({ category: 'preferences', item: preferencesItem, status: 'failed', reason: `invalidPreferences: ${preferenceIssues(checked.error)}` });
        } else if (row && compareHlc(hlc, (JSON.parse(row.value) as PreferencesCopy).hlc) <= 0) {
          items.push({ category: 'preferences', item: preferencesItem, status: 'unchanged' });
        } else {
          const previous = row ? JSON.parse(row.value) as PreferencesCopy : undefined;
          putSetting.run(key, JSON.stringify(nextPreferencesCopy(previous, hlc, checked.data)), store.now(), deviceId);
          items.push({ category: 'preferences', item: preferencesItem, status: 'applied' });
        }
      }
      if (changed !== undefined) putSetting.run(cursorKey, String(changed), store.now(), deviceId);
    });
    if (changed !== undefined) publish?.(changed);
    const files = [...params.memory ?? [], ...params.skills ?? [], ...params.agents ?? []];
    return { items, ...(projects && { projects }), ...(files.length && library ? { versions: library.versions(files) } : {}) };
  }

  const migrate = async (deviceId: string, params: MigrationParams) =>
    commit(deviceId, params, await prepare(params));
  return Object.assign(migrate, { prepare, commit });
}

/**
 * `preferencesApplied` runs after the reply to a `migration.apply` that stored a desktop's
 * preferences, so work held until a desktop synced its settings goes on. `imageVersion` is the
 * version of the daemon's environment images, undefined for a daemon started without task environments.
 */
export function registerMigrationMethods(store: Store, link: LinkServices, preferencesApplied: () => void, imageVersion: string | undefined,
  syncBrowserPermissions?: () => Promise<void>, library = createLibrary(store, link.transfers, link.events.publishEvent)): () => void {
  const probe = serverConnectorProbe(store, imageVersion);
  const migrate = createMigration(store, probe, library, cursor => link.events.publishEvent('settings.changed', null, { cursor }));
  const desktop = ({ device }: MethodContext) => {
    if (device.type !== 'desktop') throw new RpcFailure(RpcErrorCode.invalidRequest, 'Library access requires a paired desktop');
    return device.deviceId;
  };
  link.router.registerPrepared('connectors.probe', (params, context) => {
    desktop(context);
    return probe(params.connector);
  }, (_params, _context, outcome) => outcome);
  link.router.registerPrepared('migration.apply', async (params, context) => {
    desktop(context);
    const probed = await migrate.prepare(params);
    if (params.memory?.length || params.skills?.length || params.agents?.length) context.afterTransaction?.(await library.acquire());
    return probed;
  }, (params, context, probed) => {
    const deviceId = desktop(context);
    if (params.memory?.length || params.skills?.length || params.agents?.length) library.scan();
    const result = migrate.commit(deviceId, params, probed);
    if (result.items.some(({ category, status }) => category === 'preferences' && status === 'applied')) context.afterReply(preferencesApplied);
    return result;
  }, async (params, result) => {
    if (params.preferences && result.items.some(item => item.category === 'preferences' && item.status === 'applied')) {
      await syncBrowserPermissions?.();
    }
  });
  link.router.register('settings.pull', ({ since }, context) => {
    desktop(context);
    return pullSettingChanges(store, since);
  });
  link.router.register('library.files.put', (params, context) => library.offer(desktop(context), params));
  link.router.register('library.pull', (params, context) => {
    const deviceId = desktop(context);
    return library.exclusive(() => {
      library.scan();
      return library.pull(deviceId, params.since);
    });
  });
  link.router.registerPrepared('library.push', async (_params, context) => {
    desktop(context);
    context.afterTransaction?.(await library.acquire());
  }, (params, context) => {
    const deviceId = desktop(context);
    library.scan();
    const failed = params.changes.flatMap(change => {
      const outcome = library.apply(deviceId, change);
      return outcome.status === 'failed' ? [{ path: change.path, status: outcome.status, reason: outcome.reason }] : [];
    });
    const assignments = params.projects || params.origins ? library.exchange(params.projects ?? [], params.origins ?? []) : {};
    const versions = library.versions(params.changes);
    return { ok: true, ...assignments, ...(params.changes.some(change => !change.deleted) && { versions }), ...(failed.length && { failed }) };
  });
  return library.scanWhenIdle;
}
