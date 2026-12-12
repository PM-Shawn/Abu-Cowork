import {
  accessSync, closeSync, constants, existsSync, fsyncSync, lstatSync, openSync, readdirSync,
  renameSync, rmSync, statfsSync, writeSync,
} from 'node:fs';
import { join } from 'node:path';
import type { EventLog } from '../link/events';
import type { MethodContext, MethodRouter } from '../link/session';
import { RpcErrorCode } from '@abu/protocol';
import { RpcFailure } from '../link/rpcFailure';
import type { Store } from '../store/store';
import { getSetting, setSetting } from '../store/settings';
import { environmentId, type EnvDriver } from '../env/driver';
import type { RunService } from './runs';
import { slotCount } from './queue';

const gib = 2 ** 30;
const reserveBytes = 256 * 2 ** 20;
const reserveName = 'disk-reserve';
type Conversation = { id: string; workspace_id: string | null; workspace_kind: string | null };

export function setAutoBackup(store: Store, copyToDeviceId: string | null): void {
  if (copyToDeviceId && (!getSetting(store, 'backupRecipient') || !getSetting(store, 'backupIdentityFile'))) {
    throw new RpcFailure(RpcErrorCode.invalidParams, '请先设置备份密码');
  }
  setSetting(store, 'autoBackup', JSON.stringify(copyToDeviceId ? { enabled: true, copyToDeviceId } : { enabled: false }));
}

export function autoCopyDevice(store: Store): string | undefined {
  const stored = getSetting(store, 'autoBackup');
  if (!stored) return undefined;
  const value = JSON.parse(stored);
  if (value.enabled && typeof value.copyToDeviceId !== 'string') throw new Error('Missing automatic backup destination');
  return value.enabled ? value.copyToDeviceId : undefined;
}

export function registerManagementSettings(router: MethodRouter, store: Store, cpus: number, memory: number) {
  const read = ({ device, session }: MethodContext) => {
    const local = store.db.prepare('SELECT value FROM settings WHERE key=? AND updated_by_device_id=?')
      .get('allowRemoteControl:' + device.deviceId, device.deviceId);
    return {
      concurrency: slotCount(store, cpus, memory), autoUpdate: getSetting(store, 'autoUpdate') === 'true',
      autoBackup: autoCopyDevice(store) !== undefined,
      allowRemoteControl: local ? local.value === 'true' : session.presence.allowRemoteControl,
    };
  };
  router.register('settings.get', (_params, context) => read(context));
  router.register('settings.patch', (params, context) => {
    const device = context.device.deviceId;
    if (params.concurrency !== undefined) setSetting(store, 'concurrency', String(params.concurrency), device);
    if (params.autoUpdate !== undefined) setSetting(store, 'autoUpdate', String(params.autoUpdate), device);
    if (params.autoBackup !== undefined) setAutoBackup(store, params.autoBackup ? device : null);
    if (params.allowRemoteControl !== undefined) {
      store.db.prepare(`INSERT INTO settings(key,value,updated_at,updated_by_device_id) VALUES(?,?,?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by_device_id=excluded.updated_by_device_id`)
        .run('allowRemoteControl:' + device, String(params.allowRemoteControl), store.now(), device);
    }
    return read(context);
  });
}

export function isUnreadableEntry(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error &&
    ['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ESTALE', 'ELOOP'].includes(String(error.code));
}

export function fileBytes(path: string, options: { entryOverhead?: number; required?: boolean; checkReadableFiles?: boolean } = {}): number {
  const overhead = options.entryOverhead ?? 0;
  function walk(current: string, required: boolean): number {
    const stat = required ? lstatSync(current) : lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return 0;
    if (stat.isFile()) {
      if (options.checkReadableFiles) accessSync(current, constants.R_OK);
      return overhead + stat.size;
    }
    if (!stat.isDirectory()) return overhead;
    return readdirSync(current).reduce((bytes, name) => bytes + walk(join(current, name), true), overhead);
  }
  return walk(path, options.required ?? false);
}

function children(data: string, scope: string): string[] {
  const path = join(data, scope);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Error('Invalid storage directory: ' + scope);
  return readdirSync(path);
}

/** Writers call this in their metadata transaction after measuring the size change. */
export function recordStorageChange(store: Store, scope: 'conversation' | 'cloudFolder' | 'backup', scopeId: string, delta: number): void {
  if (!Number.isSafeInteger(delta)) throw new RangeError('Invalid storage size change');
  store.transaction(() => {
    const row = store.db.prepare('SELECT bytes FROM storage_usage WHERE scope=? AND scope_id=?').get(scope, scopeId);
    const bytes = Number(row?.bytes ?? 0) + delta;
    if (bytes < 0 || !Number.isSafeInteger(bytes)) throw new RangeError('Invalid storage total');
    store.db.prepare(`INSERT INTO storage_usage(scope,scope_id,bytes,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(scope,scope_id) DO UPDATE SET bytes=excluded.bytes,updated_at=excluded.updated_at`)
      .run(scope, scopeId, bytes, store.now());
  });
}

function conversationBytes(data: string, row: Conversation) {
  const id = environmentId(row.id);
  const workspaceId = environmentId(row.workspace_id ?? id);
  const upper = join(data, 'envs', id);
  const hasEnvironment = lstatSync(upper, { throwIfNoEntry: false })?.isDirectory();
  return {
    upperBytes: hasEnvironment ? fileBytes(join(upper, 'upper')) : 0,
    workspaceBytes: row.workspace_kind === 'cloudFolder' ? 0 : fileBytes(join(data, 'workspaces', workspaceId), { checkReadableFiles: true }),
    ledgerBytes: fileBytes(join(data, 'conversations', id)),
  };
}

export function storageUsage(store: Store) {
  const { dataDir, db } = store;
  const rows = db.prepare('SELECT id, workspace_kind, workspace_id FROM conversations WHERE deleted_at IS NULL ORDER BY id').all() as Conversation[];
  function measured(scope: string, id: string, read: () => number): number | undefined {
    try { return read(); } catch (error) {
      if (!isUnreadableEntry(error)) throw error;
      const last = db.prepare('SELECT bytes FROM storage_usage WHERE scope=? AND scope_id=?').get(scope, id);
      return last && Number(last.bytes);
    }
  }
  const conversations = rows.flatMap(row => {
    const bytes = measured('conversation', row.id, () => {
      const size = conversationBytes(dataDir, row);
      return size.ledgerBytes + size.upperBytes + size.workspaceBytes;
    });
    return bytes === undefined ? [] : [{ conversationId: row.id, bytes }];
  });
  const folders = children(dataDir, 'cloud-folders').flatMap(id => {
    const bytes = measured('cloudFolder', id, () => fileBytes(join(dataDir, 'cloud-folders', id), { required: true, checkReadableFiles: true }));
    return bytes === undefined ? [] : [{ id, bytes }];
  });
  const backups = children(dataDir, 'backups').map(id => ({ id, bytes: fileBytes(join(dataDir, 'backups', id)) }));
  store.transaction(() => {
    db.exec('DELETE FROM storage_usage');
    const insert = db.prepare('INSERT INTO storage_usage(scope,scope_id,bytes,updated_at) VALUES(?,?,?,?)');
    const now = store.now();
    for (const item of conversations) insert.run('conversation', item.conversationId, item.bytes, now);
    for (const item of folders) insert.run('cloudFolder', item.id, item.bytes, now);
    for (const item of backups) insert.run('backup', item.id, item.bytes, now);
  });
  const fs = statfsSync(dataDir);
  return {
    conversations, cloudFolders: folders.reduce((n, item) => n + item.bytes, 0),
    backups: backups.reduce((n, item) => n + item.bytes, 0),
    totalBytes: fs.blocks * fs.bsize, freeBytes: fs.bavail * fs.bsize, capacityKind: 'disk' as const,
  };
}

/** Called after RunService has released this conversation's environment. */
export function deleteConversationFiles(store: Store, id: string): void {
  environmentId(id);
  const { db, dataDir } = store;
  const row = db.prepare('SELECT id, workspace_kind, workspace_id FROM conversations WHERE id=?').get(id) as Conversation | undefined;
  if (!row) throw new Error('Unknown conversation');
  if (db.prepare("SELECT 1 FROM runs WHERE conversation_id=? AND (state IN ('running','queued','waiting','retrying','uploading') OR env_state != 'none')").get(id)) {
    throw new Error('Release the conversation environment before deleting its files');
  }
  const workspace = environmentId(row.workspace_id ?? id);
  const shared = db.prepare('SELECT 1 FROM conversations WHERE id != ? AND deleted_at IS NULL AND COALESCE(workspace_id,id)=?').get(id, workspace);
  const removeWorkspace = row.workspace_kind !== 'cloudFolder' && !shared;
  const hashes = db.prepare('SELECT token_hash FROM shares WHERE conversation_id=?').all(id);
  const paths = [['conversations', id]];
  if (removeWorkspace) paths.push(['workspaces', workspace]);
  for (const { token_hash: hash } of hashes) {
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/u.test(hash)) throw new Error('Invalid share token hash');
    paths.push(['shares', hash]);
  }
  for (const [scope] of paths) {
    const root = lstatSync(join(dataDir, scope), { throwIfNoEntry: false });
    if (root && !root.isDirectory()) throw new Error('Invalid storage directory: ' + scope);
  }
  db.prepare('UPDATE conversations SET deleted_at=COALESCE(deleted_at,?) WHERE id=?').run(store.now(), id);
  // Keep the share paths in SQLite until all file removals have succeeded.
  for (const [scope, name] of paths) rmSync(join(dataDir, scope, name), { recursive: true, force: true });
  store.transaction(() => {
    db.prepare('DELETE FROM shares WHERE conversation_id=?').run(id);
    db.prepare('DELETE FROM conversation_mirrors WHERE conversation_id=?').run(id);
    db.prepare('DELETE FROM mirror_chunks WHERE conversation_id=?').run(id);
    db.prepare("DELETE FROM storage_usage WHERE scope='conversation' AND scope_id=?").run(id);
    if (removeWorkspace) db.prepare('DELETE FROM file_manifests WHERE workspace_id=?').run(workspace);
    db.prepare('UPDATE conversations SET files_deleted_at=? WHERE id=?').run(store.now(), id);
  });
}

export function reserveSpace(data: string): string {
  const path = join(data, reserveName);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isFile() && stat.size === reserveBytes && stat.blocks * 512 >= reserveBytes) return path;
  const stage = path + '.partial';
  rmSync(stage, { force: true });
  const fd = openSync(stage, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    const block = Buffer.alloc(2 ** 20);
    let written = 0;
    while (written < reserveBytes) written += writeSync(fd, block, 0, Math.min(block.length, reserveBytes - written));
    fsyncSync(fd);
    renameSync(stage, path);
  } finally {
    closeSync(fd);
    rmSync(stage, { force: true });
  }
  return path;
}

export function checkDiskSpace(store: Store, events: EventLog, freeBytes: number, totalBytes: number): void {
  const path = join(store.dataDir, reserveName);
  if (freeBytes < reserveBytes) rmSync(path, { force: true });
  else if (freeBytes >= 5 * gib + reserveBytes && !existsSync(path)) reserveSpace(store.dataDir);
  notifyLowSpace(store, events, freeBytes, totalBytes);
}

export function notifyLowSpace(store: Store, events: EventLog, freeBytes: number, totalBytes: number): void {
  if (freeBytes >= 10 * gib && freeBytes >= totalBytes * 0.1) return;
  store.transaction(() => {
    const now = store.now();
    const claim = store.db.prepare(`INSERT INTO settings(key,value,updated_at) VALUES('storageLowNotifiedAt',?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
      WHERE settings.updated_at <= ?`).run(String(now), now, now - 86_400_000);
    if (claim.changes) events.publishEvent('storage.low', null, { freeBytes });
  });
}

type Sample = { runId: string; upperBytes: number; workspaceBytes: number };
type DiskFailure = { runId: string; reason: 'writableLimit' | 'lowSpace' | '任务文件夹里有无法读取的内容' };

export function diskPressureFailures(current: Sample[], previous: ReadonlyMap<string, number>, freeBytes: number): DiskFailure[] {
  const failures: DiskFailure[] = [];
  let largestGrowth = 0;
  let growingRun: string | undefined;
  for (const run of current) {
    if (run.upperBytes > 20 * gib) {
      failures.push({ runId: run.runId, reason: 'writableLimit' });
      continue;
    }
    const before = previous.get(run.runId);
    if (before === undefined) continue;
    const growth = run.upperBytes + run.workspaceBytes - before;
    if (growth > largestGrowth) {
      largestGrowth = growth;
      growingRun = run.runId;
    }
  }
  if (freeBytes < 5 * gib && growingRun) failures.push({ runId: growingRun, reason: 'lowSpace' });
  return failures;
}

/** A committed tombstone prevents new runs. Cleanup can resume on the next daemon sweep. */
export function registerStorageMethods(router: MethodRouter, store: Store, runs: RunService, driver: EnvDriver) {
  router.register('storage.usage', () => storageUsage(store));
  router.register('conversations.delete', ({ id }) => {
    environmentId(id);
    const result = store.db.prepare('UPDATE conversations SET deleted_at=COALESCE(deleted_at,?) WHERE id=?').run(store.now(), id);
    if (!result.changes) throw new Error('Unknown conversation');
    runs.deleteConversation(id);
    return { ok: true };
  });
  let cleaning: Promise<void> | undefined;
  const cleanOne = async (id: string) => {
    if (runs.activeRun(id)) {
      runs.stopConversation(id);
      return;
    }
    await runs.detachEnvironment(id);
    const environment = store.db.prepare("SELECT 1 FROM runs WHERE conversation_id=? AND env_state!='none' LIMIT 1").get(id);
    if (environment) {
      if (driver.remove) await driver.remove(id, runs.environmentOptions(id));
      else await (await driver.open(id)).destroy();
      store.db.prepare("UPDATE runs SET env_state='none' WHERE conversation_id=?").run(id);
    }
    deleteConversationFiles(store, id);
  };
  const clean = async () => {
    const deleted = store.db.prepare(`
      SELECT id FROM conversations WHERE deleted_at IS NOT NULL AND files_deleted_at IS NULL ORDER BY rowid
    `).all() as { id: string }[];
    const failures: Error[] = [];
    for (const { id } of deleted) {
      const [result] = await Promise.allSettled([cleanOne(id)]);
      if (result.status === 'rejected') failures.push(new Error('Cleanup failed for ' + id, { cause: result.reason }));
    }
    if (failures.length) {
      const single = failures.length === 1 && failures[0].cause;
      throw new AggregateError(failures, single instanceof Error ? single.message : 'Conversation cleanup failed');
    }
  };
  return () => cleaning ??= clean().finally(() => { cleaning = undefined; });
}

export function startStorageMonitor(store: Store, events: EventLog, options: {
  upperBytes(conversationId: string): Promise<number>;
  failRun(runId: string, reason: DiskFailure['reason']): Promise<void>;
  cleanDeleted(): Promise<void>;
}) {
  let previous = new Map<string, number>();
  let lastScan: number | undefined;
  let pending: Promise<void> | undefined;
  const tick = async () => {
    const disk = statfsSync(store.dataDir);
    const freeBytes = disk.bavail * disk.bsize;
    checkDiskSpace(store, events, freeBytes, disk.blocks * disk.bsize);
    const rows = store.db.prepare(`
      SELECT r.id AS runId,c.id,c.workspace_kind,c.workspace_id FROM runs r
      JOIN conversations c ON c.id=r.conversation_id WHERE r.state='running' ORDER BY r.id
    `).all() as (Conversation & { runId: string })[];
    const samples: Sample[] = [];
    for (const row of rows) {
      const root = row.workspace_kind === 'cloudFolder' ? 'cloud-folders' : 'workspaces';
      const path = join(store.dataDir, root, environmentId(row.workspace_id ?? row.id));
      try {
        const workspaceBytes = fileBytes(path, { required: true, checkReadableFiles: true });
        samples.push({ runId: row.runId, workspaceBytes, upperBytes: await options.upperBytes(row.id) });
      } catch (error) {
        if (!isUnreadableEntry(error)) throw error;
        if (store.db.prepare("SELECT 1 FROM runs WHERE id=? AND state='running'").get(row.runId)) {
          await options.failRun(row.runId, '任务文件夹里有无法读取的内容');
        }
      }
    }
    for (const failure of diskPressureFailures(samples, previous, freeBytes)) {
      if (store.db.prepare("SELECT 1 FROM runs WHERE id=? AND state='running'").get(failure.runId)) {
        await options.failRun(failure.runId, failure.reason);
      }
    }
    previous = new Map(samples.map(run => [run.runId, run.upperBytes + run.workspaceBytes]));
    await options.cleanDeleted();
    const day = new Date(store.now()).setHours(0, 0, 0, 0);
    if (lastScan !== day) {
      storageUsage(store);
      lastScan = day;
    }
  };
  const poll = () => pending ??= tick().finally(() => { pending = undefined; });
  const scheduled = () => { void poll().catch(error => console.error('Storage monitor check failed', error)); };
  const timer = setInterval(scheduled, 30_000);
  timer.unref();
  scheduled();
  return async () => { clearInterval(timer); await pending; };
}
