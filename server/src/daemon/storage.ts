import { createHash } from 'node:crypto';
import {
  accessSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readdirSync,
  renameSync, rmSync, statfsSync, writeSync, type Stats,
} from 'node:fs';
import { join } from 'node:path';
import type { EventLog } from '../link/events';
import type { LiveViewers } from '../link/liveOutput';
import { requireDesktop } from '../link/requireDesktop';
import type { MethodContext, MethodRouter } from '../link/session';
import { RpcErrorCode } from '@abu/protocol';
import { RpcFailure } from '../link/rpcFailure';
import { fatal, StorageFailure, type Store } from '../store/store';
import { getSetting, setSetting } from '../store/settings';
import { environmentId, type EnvDriver } from '../env/driver';
import { EnvctlFailure } from '../env/runscDriver';
import { grantTaskFolder } from '../env/taskFolders';
import { removeFromSearch } from './conversationSearch';
import type { RunService } from './runs';
import { slotCount } from './queue';
import { undoPoint } from '../backup/undo';
import { backupBusy } from '../backup/operation';
import { recordBackupChange } from '../backup/changes';
import { rejectReservedConversationId } from './workspaces';
import { abandonedTask, DELETED_AT_SQL } from './createRequests';
import { Conclusion } from './commandAnswers';
import { conversationNow, isDeleted, markDeleted } from './conversationNow';
import { registerInputRevocation } from './inputMethods';
import { undeliveredInputs } from './inputs';
import { keepOnlyMessageFiles } from './messageFiles';

const gib = 2 ** 30;
const reserveBytes = 256 * 2 ** 20;
const reserveName = 'disk-reserve';
type Conversation = { id: string; workspace_id: string | null; workspace_kind: string | null };

export function setAutoBackup(store: Store, copyToDeviceId: string | null): void {
  if (copyToDeviceId && (!getSetting(store, 'backupRecipient') || !getSetting(store, 'backupIdentityFile'))) {
    throw new RpcFailure(RpcErrorCode.invalidParams, '请先设置备份密码');
  }
  const previous = autoCopyDevice(store);
  setSetting(store, 'autoBackup', JSON.stringify(copyToDeviceId ? { enabled: true, copyToDeviceId } : { enabled: false }));
  // The other computers are told once that automatic backups now go to this computer.
  if (copyToDeviceId && previous !== copyToDeviceId) recordBackupChange(store, 'autoBackupLocation', copyToDeviceId);
}

export function autoCopyDevice(store: Store): string | undefined {
  const stored = getSetting(store, 'autoBackup');
  if (!stored) return undefined;
  const value = JSON.parse(stored);
  if (value.enabled && typeof value.copyToDeviceId !== 'string') throw new Error('Missing automatic backup destination');
  return value.enabled ? value.copyToDeviceId : undefined;
}

export function registerManagementSettings(router: MethodRouter, store: Store, cpus: number, memory: number) {
  const read = (context: MethodContext) => {
    const device = requireDesktop(context);
    const local = store.db.prepare('SELECT value FROM settings WHERE key=? AND updated_by_device_id=?')
      .get('allowRemoteControl:' + device, device);
    return {
      concurrency: slotCount(store, cpus, memory), autoUpdate: getSetting(store, 'autoUpdate') === 'true',
      autoBackup: autoCopyDevice(store) !== undefined,
      backupKeySet: getSetting(store, 'backupRecipient') !== undefined,
      allowRemoteControl: local ? local.value === 'true' : context.session.presence.allowRemoteControl,
      undoRestoreAt: undoPoint(store),
    };
  };
  router.register('settings.get', (_params, context) => read(context));
  router.register('settings.patch', (params, context) => {
    const device = requireDesktop(context);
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

export const isMissing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

/**
 * A task removed the entry, or replaced it with an entry of another type, while a walk read it.
 * Opening a link with O_NOFOLLOW fails with ELOOP, and with O_DIRECTORY also with ENOTDIR.
 */
export function isChangedEntry(error: unknown): boolean {
  return error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(String(error.code));
}

/**
 * Names an entry through the directory the walk holds open. On Linux the name resolves from that
 * directory, so a task that swaps one of its directories for a link never moves the walk outside
 * the tree. Other systems have no such path; there it is the plain path (development only).
 */
export function openedChild(fd: number, path: string, name: string): string {
  return join(process.platform === 'linux' ? '/proc/self/fd/' + fd : path, name);
}

/**
 * Allocated bytes under a path, counting each inode once. `content` counts the file contents a
 * copy would read instead (each path at its full length), which is what a backup has to store.
 * Directories are opened with O_NOFOLLOW and read through their descriptor; links are never
 * followed and FIFOs, sockets and devices never opened. An entry a task removes or replaces with
 * another type meanwhile is skipped.
 */
export function fileBytes(path: string, options: {
  entryOverhead?: number; required?: boolean; checkReadableFiles?: boolean; content?: boolean;
} = {}): number {
  const overhead = options.entryOverhead ?? 0;
  const seen = new Set<string>();
  function count(stat: Stats): number {
    const inode = stat.dev + ':' + stat.ino;
    const own = options.content ? (stat.isFile() ? stat.size : 0) : seen.has(inode) ? 0 : stat.blocks * 512;
    seen.add(inode);
    return overhead + own;
  }
  function measure(current: string, shown: string): number {
    try { return measureEntry(current, shown); } catch (error) {
      // Callers name the entry that failed by its path in the tree, never by the descriptor the walk reached it through.
      if (error instanceof Error && 'path' in error && String(error.path).startsWith('/proc/self/fd/')) error.path = shown;
      throw error;
    }
  }
  function measureEntry(current: string, shown: string): number {
    const stat = lstatSync(current);
    if (stat.isFile() && options.checkReadableFiles) {
      // access(2) answers for the daemon's account without opening the file. It follows a link
      // a task put in the file's place meanwhile, so a refusal counts only for a file still there.
      try { accessSync(current, constants.R_OK); } catch (error) {
        if (!lstatSync(current, { throwIfNoEntry: false })?.isFile()) return 0;
        throw error;
      }
    }
    if (!stat.isDirectory()) return count(stat);
    const fd = openSync(current, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      let bytes = count(fstatSync(fd));
      for (const name of readdirSync(openedChild(fd, shown, ''))) {
        try { bytes += measure(openedChild(fd, shown, name), join(shown, name)); } catch (error) {
          if (!isChangedEntry(error)) throw error;
        }
      }
      return bytes;
    } finally { closeSync(fd); }
  }
  try { return measure(path, path); } catch (error) {
    if (options.required || !isMissing(error)) throw error;
    return 0;
  }
}

/**
 * Allocated bytes of a conversation environment's writable layer. With project quotas these also
 * cover the environment's task folder (`includesWorkspace`), which is then not measured again, and
 * `initialWorkspaceBytes` is what that folder held when the environment was created. A project
 * quota (`projectQuota`) also charges files a task deleted and keeps open; a walk of the folders
 * cannot see them.
 */
export type EnvironmentUsage = { bytes: number; includesWorkspace: boolean; initialWorkspaceBytes: number; projectQuota: boolean };

/** Measures the folders a task writes in. Drivers whose tasks write as another account measure as root. */
export interface SpaceMeter {
  environmentBytes(conversationId: string): Promise<EnvironmentUsage>;
  workspaceBytes(root: 'workspaces' | 'cloud-folders', id: string): Promise<number>;
}

/** The free and the total bytes of the disk that holds the data directory. */
export interface DiskSpace {
  freeBytes: number;
  totalBytes: number;
}

/** Reads the disk that holds `dataDir`. */
export function localDiskSpace(dataDir: string): DiskSpace {
  const disk = statfsSync(dataDir);
  return { freeBytes: disk.bavail * disk.bsize, totalBytes: disk.blocks * disk.bsize };
}

/** envctl found the tree changed by a task while it read it; the next measurement reads it again. */
const changedWhileRead = (error: unknown) => error instanceof EnvctlFailure && error.retryable;

export function localSpaceMeter(dataDir: string): SpaceMeter {
  return {
    environmentBytes: async id => ({ bytes: fileBytes(join(dataDir, 'envs', environmentId(id), 'upper')), includesWorkspace: false, initialWorkspaceBytes: 0, projectQuota: false }),
    workspaceBytes: async (root, id) => fileBytes(join(dataDir, root, environmentId(id)), { required: true }),
  };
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

async function conversationBytes(data: string, row: Conversation, meter: SpaceMeter) {
  const id = environmentId(row.id);
  const workspaceId = environmentId(row.workspace_id ?? id);
  const hasEnvironment = lstatSync(join(data, 'envs', id, 'upper'), { throwIfNoEntry: false })?.isDirectory();
  const hasWorkspace = row.workspace_kind !== 'cloudFolder' && lstatSync(join(data, 'workspaces', workspaceId), { throwIfNoEntry: false });
  const environment = hasEnvironment ? await meter.environmentBytes(id) : { bytes: 0, includesWorkspace: false, initialWorkspaceBytes: 0, projectQuota: false };
  return {
    upperBytes: environment.bytes,
    workspaceBytes: hasWorkspace && !environment.includesWorkspace ? await meter.workspaceBytes('workspaces', workspaceId) : 0,
    ledgerBytes: fileBytes(join(data, 'conversations', id)),
  };
}

export async function storageUsage(store: Store, meter: SpaceMeter) {
  const { dataDir, db } = store;
  // A deleted conversation is listed for as long as the server has not removed its files: they still take space.
  const listed = db.prepare('SELECT id, title, workspace_kind, workspace_id FROM conversations WHERE deleted_at IS NULL OR files_deleted_at IS NULL ORDER BY id');
  const rows = listed.all() as (Conversation & { title: string })[];
  async function measured(scope: string, id: string, read: () => Promise<number>): Promise<number | undefined> {
    try { return await read(); } catch (error) {
      if (!isUnreadableEntry(error) && !changedWhileRead(error)) throw error;
      const last = db.prepare('SELECT bytes FROM storage_usage WHERE scope=? AND scope_id=?').get(scope, id);
      return last && Number(last.bytes);
    }
  }
  const measurements: { conversationId: string; title: string; bytes: number }[] = [];
  for (const row of rows) {
    const bytes = await measured('conversation', row.id, async () => {
      const size = await conversationBytes(dataDir, row, meter);
      return size.ledgerBytes + size.upperBytes + size.workspaceBytes;
    });
    if (bytes !== undefined) measurements.push({ conversationId: row.id, title: row.title, bytes });
  }
  const folders: { id: string; bytes: number }[] = [];
  for (const id of children(dataDir, 'cloud-folders')) {
    const bytes = await measured('cloudFolder', id, () => meter.workspaceBytes('cloud-folders', id));
    if (bytes !== undefined) folders.push({ id, bytes });
  }
  const backups = children(dataDir, 'backups').map(id => ({ id, bytes: fileBytes(join(dataDir, 'backups', id)) }));
  let conversations = measurements;
  store.transaction(() => {
    // The measuring waited on each folder, and a cleanup may have removed the files and the record
    // of a deleted conversation meanwhile: the conversations are read again, and only those that
    // still hold files are recorded and answered.
    const holding = new Set((listed.all() as Conversation[]).map(row => row.id));
    conversations = measurements.filter(item => holding.has(item.conversationId));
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

/**
 * Called after RunService has released this conversation's environment. The words and the files of
 * the messages a computer still has to fetch stay until it has them: false while there are some.
 */
export function deleteConversationFiles(store: Store, id: string, driver: EnvDriver): boolean {
  rejectReservedConversationId(id);
  environmentId(id);
  const { db, dataDir } = store;
  const row = db.prepare('SELECT id, workspace_kind, workspace_id FROM conversations WHERE id=?').get(id) as Conversation | undefined;
  if (!row) throw new Error('Unknown conversation');
  if (db.prepare('SELECT 1 FROM task_environments WHERE conversation_id=?').get(id) || db.prepare(`SELECT 1 FROM runs WHERE conversation_id=?
    AND (state IN ('running','queued','waiting','retrying','uploading') OR env_state != 'none')`).get(id)) {
    throw new Error('Release the conversation environment before deleting its files');
  }
  const workspace = environmentId(row.workspace_id ?? id);
  const shared = db.prepare('SELECT 1 FROM conversations WHERE id != ? AND deleted_at IS NULL AND COALESCE(workspace_id,id)=?').get(id, workspace);
  const removeWorkspace = row.workspace_kind !== 'cloudFolder' && !shared;
  const hashes = db.prepare('SELECT token_hash FROM shares WHERE conversation_id=?').all(id);
  const undelivered = undeliveredInputs(store, id);
  const paths = [['conversations', id]];
  if (removeWorkspace && !undelivered.length) paths.push(['workspaces', workspace]);
  for (const { token_hash: hash } of hashes) {
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/u.test(hash)) throw new Error('Invalid share token hash');
    paths.push(['shares', hash]);
  }
  for (const [scope] of paths) {
    const root = lstatSync(join(dataDir, scope), { throwIfNoEntry: false });
    if (root && !root.isDirectory()) throw new Error('Invalid storage directory: ' + scope);
  }
  db.prepare(`UPDATE conversations SET deleted_at=${DELETED_AT_SQL} WHERE id=?`).run(store.now(), id);
  driver.removeConversationDirectory?.(row.id);
  // Keep the share paths in SQLite until all file removals have succeeded.
  for (const [scope, name] of paths) rmSync(join(dataDir, scope, name), { recursive: true, force: true });
  if (removeWorkspace && undelivered.length) keepOnlyMessageFiles(store, join(dataDir, 'workspaces', workspace), undelivered);
  removeFromSearch(dataDir, id);
  store.transaction(() => {
    if (!undelivered.length) db.prepare('UPDATE conversations SET files_deleted_at=? WHERE id=?').run(store.now(), id);
    db.prepare('DELETE FROM shares WHERE conversation_id=?').run(id);
    db.prepare('DELETE FROM conversation_mirrors WHERE conversation_id=?').run(id);
    db.prepare('DELETE FROM mirror_chunks WHERE conversation_id=?').run(id);
    db.prepare("UPDATE inputs SET body=NULL WHERE conversation_id=? AND NOT (state='handed' AND received_at IS NULL)").run(id);
    // The commands stay and answer a repeated request; the messages and the goals in their results go.
    // What is left still has the form of the method's result, which for `goals.set` names a goal.
    db.prepare(`UPDATE commands SET outcome=CASE kind WHEN 'create' THEN json_remove(outcome,'$.result.goal')
      WHEN 'goal.set' THEN json_replace(outcome,'$.result.goal.state.objective','-')
      ELSE json_replace(json_remove(outcome,'$.result.queuedInputs'),'$.result.goal',NULL) END WHERE conversation_id=?`).run(id);
    db.prepare('DELETE FROM rerun_restores WHERE conversation_id=?').run(id);
    db.prepare("DELETE FROM storage_usage WHERE scope='conversation' AND scope_id=?").run(id);
    if (removeWorkspace) db.prepare('DELETE FROM file_manifests WHERE workspace_id=?').run(workspace);
  });
  return !undelivered.length;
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

export function notifyLowSpace(store: Store, events: EventLog, freeBytes: number, totalBytes?: number): void {
  if (totalBytes !== undefined && freeBytes >= 10 * gib && freeBytes >= totalBytes * 0.1) return;
  store.transaction(() => {
    const now = store.now();
    const claim = store.db.prepare(`INSERT INTO settings(key,value,updated_at) VALUES('storageLowNotifiedAt',?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
      WHERE settings.updated_at <= ?`).run(String(now), now, now - 86_400_000);
    if (claim.changes) events.publishEvent('storage.low', null, { freeBytes });
  });
}

/**
 * `upperBytes` is the writable layer; with a project quota (`projectQuota`) it also holds the task
 * folder, and `initialWorkspaceBytes` what that folder held when the environment was created.
 * `startedAt` is when the run started.
 */
type Sample = { runId: string; upperBytes: number; workspaceBytes: number; initialWorkspaceBytes: number; startedAt: number; projectQuota: boolean };
export type DiskFailureReason = 'writableLimit' | 'lowSpace' | 'workspaceUnreadable';
/**
 * `stopEnvironment`: the run's environment stops with it (envctl `stop`, writable layer kept), so
 * the files its processes deleted and keep open give their space back at once.
 */
type DiskFailure = { runId: string; reason: DiskFailureReason; stopEnvironment: boolean };

/** Below this much free space the storage check stops runs. */
const lowSpaceBytes = 5 * gib;

/** Measurements in a row that found a run's tree changed before the run stops (about five minutes). */
const changedMeasurementLimit = 10;

/** A deleted conversation that could not be cleaned is tried again after this, then twice as long each time. */
const cleanupRetryMs = 30_000;
const cleanupRetryLimitMs = 60 * 60_000;
/** How long `storage.usage` waits for the cleanup of conversations deleted just before it. */
export const CLEANUP_WAIT_MS = 30_000;
/** Both cleanup paths share the last log time, including after a daemon restart. */
const cleanupLogMs = 60 * 60_000;
const cleanupLogPrefix = 'cleanup:logged:';

/**
 * Runs to stop: those above their writable limit and, while less than 5 GiB remains, the one that
 * grew most since the last check. When no run measured any growth, the most recently started run
 * without a project quota stops, one per check while space stays low: without a quota a task can
 * hide what it writes in files it deleted and keeps open, which no walk measures. Only a run that
 * had started by `lowSince`, the check that found space low first, can be that run: one started
 * later did not make space low. A run without a project quota stops with its environment.
 */
export function diskPressureFailures(current: Sample[], previous: ReadonlyMap<string, number>, freeBytes: number, lowSince: number | undefined): DiskFailure[] {
  const failures: DiskFailure[] = [];
  let largestGrowth = 0;
  let growingRun: Sample | undefined;
  for (const run of current) {
    // The same room envctl gives the project quota: the writable layer's limit on top of what the
    // task folder held when the environment was created.
    if (run.upperBytes > 20 * gib + run.initialWorkspaceBytes) {
      failures.push({ runId: run.runId, reason: 'writableLimit', stopEnvironment: false });
      continue;
    }
    const before = previous.get(run.runId);
    if (before === undefined) continue;
    const growth = run.upperBytes + run.workspaceBytes - before;
    if (growth > largestGrowth) {
      largestGrowth = growth;
      growingRun = run;
    }
  }
  if (freeBytes >= lowSpaceBytes) return failures;
  if (lowSince === undefined) throw new Error('Low disk space has no time it began');
  const newest = current
    .filter(run => !run.projectQuota && run.startedAt <= lowSince && !failures.some(failure => failure.runId === run.runId))
    .reduce<Sample | undefined>((found, run) => !found || run.startedAt > found.startedAt ? run : found, undefined);
  const stopped = growingRun ?? newest;
  if (stopped) failures.push({ runId: stopped.runId, reason: 'lowSpace', stopEnvironment: !stopped.projectQuota });
  return failures;
}

/**
 * The storage check's choice of runs to stop across checks. A low-space episode lasts from the
 * check that finds less than 5 GiB free until one finds 5 GiB again; an episode in which no run is
 * left to stop is logged once.
 */
export function lowSpaceWatch(now: () => number) {
  let lowSince: number | undefined;
  let reported = false;
  return (current: Sample[], previous: ReadonlyMap<string, number>, freeBytes: number): DiskFailure[] => {
    if (freeBytes >= lowSpaceBytes) {
      lowSince = undefined;
      reported = false;
    } else lowSince ??= now();
    const failures = diskPressureFailures(current, previous, freeBytes, lowSince);
    if (lowSince !== undefined && !reported && !failures.some(failure => failure.reason === 'lowSpace')) {
      reported = true;
      console.warn(`Disk space is low (${freeBytes} bytes free) and no run that started before it ran low is left to stop`);
    }
    return failures;
  };
}

function expireCleanupLogs(store: Store, now: number): void {
  store.db.prepare('DELETE FROM settings WHERE key GLOB ? AND updated_at<=?').run(cleanupLogPrefix + '*', now - cleanupLogMs);
}

function shouldLogCleanupError(store: Store, id: string, error: unknown, now: number): boolean {
  const key = cleanupLogPrefix + createHash('sha256').update(JSON.stringify([id, String(error)])).digest('hex');
  return store.transaction(() => {
    expireCleanupLogs(store, now);
    return !!store.db.prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,'true',?) ON CONFLICT(key) DO NOTHING").run(key, now).changes;
  });
}

/** The storage sweep retries deleted conversations. Idle environments schedule their own checks. */
export function cleanupWithRetry(
  store: Store, message: string, retry?: (id: string) => void, interval: 'fixed' | 'exponential' = 'exponential',
) {
  const failures = new Map<string, {
    attempts: number; next: number; timer?: ReturnType<typeof setTimeout>;
  }>();
  function forget(id: string) {
    clearTimeout(failures.get(id)?.timer);
    failures.delete(id);
  }
  async function run(id: string, remove: (id: string) => Promise<void>, beforeStart = false): Promise<boolean> {
    const failed = failures.get(id);
    if (failed && !beforeStart && (retry ? failed.timer !== undefined : store.now() < failed.next)) return false;
    clearTimeout(failed?.timer);
    try {
      await remove(id);
      forget(id);
      return true;
    } catch (error) {
      defer(id, error);
      return false;
    }
  }
  function defer(id: string, error: unknown) {
    if (error instanceof StorageFailure) throw error;
    const now = store.now();
    const failed = failures.get(id);
    clearTimeout(failed?.timer);
    const attempts = (failed?.attempts ?? 0) + 1;
    if (shouldLogCleanupError(store, id, error, now)) {
      const legacy = store.db.prepare("SELECT 1 FROM settings WHERE key=? AND value='true'").get('run:remove-environment:' + id);
      const guidance = legacy
        ? '. The legacy flag lacks the original environment parameters. Manually verify ownership against the data directory, conversation and workspace before removing only the confirmed environment. Cleanup will retry.'
        : '';
      console.error(message + guidance, id, error);
    }
    const delay = interval === 'fixed' ? cleanupRetryMs : Math.min(cleanupRetryMs * 2 ** (attempts - 1), cleanupRetryLimitMs);
    failures.set(id, {
      attempts, next: now + delay,
      timer: retry && setTimeout(() => {
        failures.get(id)!.timer = undefined;
        retry(id);
      }, delay),
    });
  }
  return { run, defer, forget, stop: () => { for (const id of failures.keys()) forget(id); } };
}

/**
 * A committed tombstone prevents new runs. Cleanup can resume on the next daemon sweep.
 *
 * `startCleanup` starts a sweep now and answers whether it did (the storage monitor's
 * `cleanDeletedNow`). With it, a delete has its conversation cleaned as soon as the delete has
 * committed and the conversation's run and worker have gone, and `storage.usage` measures only
 * once the cleanups such deletes wait for have been tried, so the computer that deleted a
 * conversation reads the space its files gave back.
 */
export function registerStorageMethods(
  router: MethodRouter, store: Store, service: RunService | (() => RunService), driver: EnvDriver, meter: SpaceMeter,
  startCleanup?: () => boolean,
  viewers?: LiveViewers,
) {
  const currentService = typeof service === 'function' ? service : () => service;
  // Deleted conversations whose cleanup has been asked for and not tried yet.
  const awaited = new Map<string, PromiseWithResolvers<void>>();
  const tried = (id: string) => {
    awaited.get(id)?.resolve();
    awaited.delete(id);
  };
  const cleanSoon = (id: string, start: () => boolean) => {
    if (!awaited.has(id)) awaited.set(id, Promise.withResolvers<void>());
    const runs = currentService();
    let off = () => {};
    const check = () => {
      if (runs.activeRun(id) || runs.hasLiveAttempt(id)) return;
      off();
      // A monitor that has stopped cleans nothing more: the next daemon start does.
      if (!start()) tried(id);
    };
    off = runs.onChange(check);
    check();
  };
  router.register('storage.usage', async (_params, context) => {
    requireDesktop(context);
    if (awaited.size) {
      // The wait has an end: a cleanup that has not been tried by then leaves its files in the measurement.
      const waited = Promise.withResolvers<void>();
      const timer = setTimeout(waited.resolve, CLEANUP_WAIT_MS);
      try {
        await Promise.race([Promise.all([...awaited.values()].map(cleanup => cleanup.promise)), waited.promise]);
      } finally { clearTimeout(timer); }
    }
    return storageUsage(store, meter);
  });
  // Any paired device deletes a conversation that is in the cloud. One that is on a computer is
  // deleted by that computer only: the server's record of it is that computer's mirror.
  /** Deletes the conversation `id` for the device `deviceId` names, read only for a conversation on a computer. */
  const deleteConversation = (id: string, deviceId: () => string) => {
    rejectReservedConversationId(id);
    const row = store.db.prepare('SELECT location, device_id, files_deleted_at FROM conversations WHERE id=?').get(id) as
      { location: string; device_id: string | null; files_deleted_at: number | null } | undefined;
    if (!row) throw new RpcFailure(RpcErrorCode.notFound, 'Unknown conversation');
    if (row.location !== 'cloud' && row.device_id !== deviceId()) {
      throw new RpcFailure(RpcErrorCode.invalidParams, 'This device cannot delete that conversation');
    }
    environmentId(id);
    store.db.prepare(`UPDATE conversations SET deleted_at=${DELETED_AT_SQL} WHERE id=?`).run(store.now(), id);
    markDeleted(store, id);
    currentService().deleteConversation(id, deviceId());
    if (viewers) store.afterCommit(() => viewers.end(id));
    if (startCleanup && row.files_deleted_at === null) store.afterCommit(() => cleanSoon(id, startCleanup));
  };
  router.registerCommand('conversations.delete', ({ id }) => ({ conversationId: id, kind: 'delete' }), ({ id, expectNow }, context) => {
    if (!expectNow) {
      deleteConversation(id, () => context.device.deviceId);
      return { ok: true };
    }
    const { deviceId } = context.device;
    rejectReservedConversationId(id);
    environmentId(id);
    if (isDeleted(store, id)) return new Conclusion({ result: 'alreadyDeleted' });
    const { writer } = conversationNow(store, deviceId, id);
    if (writer === 'none') {
      markDeleted(store, id);
      return new Conclusion({ result: 'notHeld' });
    }
    if (writer !== 'cloud' && writer !== 'caller') return new Conclusion({ result: 'refused' });
    deleteConversation(id, () => deviceId);
    return new Conclusion({ result: 'deleted' });
  });
  registerInputRevocation(router, store, currentService, deleteConversation);
  // The computer gave up a task it asked for: the request creates none from now on, also sent
  // again after it made one, and a task it made is deleted as `conversations.delete` deletes one,
  // unless the task is on another computer now. A restore keeps both (`deleteAbandonedTasks`).
  // A request that made no task is recorded under its own id.
  router.registerCommand('tasks.abandonCreate', ({ createRequestId }, { device }) => ({
    conversationId: abandonedTask(store, device.deviceId, createRequestId) ?? createRequestId, kind: 'abandonCreate',
  }), ({ createRequestId }, context) => {
    const deviceId = requireDesktop(context);
    store.db.prepare('INSERT OR IGNORE INTO abandoned_task_creates (device_id, request_id, abandoned_at) VALUES (?, ?, ?)')
      .run(deviceId, createRequestId, store.now());
    const made = abandonedTask(store, deviceId, createRequestId);
    if (made) deleteConversation(made, () => deviceId);
    return { ok: true };
  });
  const cleaning = new Set<string>();
  // Conversations with files that a backup which started meanwhile still reads, or that a computer still has to fetch: a later sweep removes them.
  const deferred = new Set<string>();
  const remove = async (id: string) => {
    const runs = currentService();
    await runs.detachEnvironment(id);
    await runs.destroyEnvironment(id, driver);
    const row = store.db.prepare('SELECT id, workspace_kind, workspace_id FROM conversations WHERE id=?').get(id) as Conversation;
    if (row.workspace_kind !== 'cloudFolder') await grantTaskFolder(store.dataDir, 'workspaces', row.workspace_id ?? id);
    if (backupBusy(store)) {
      deferred.add(id);
      return;
    }
    if (!deleteConversationFiles(store, id, driver)) deferred.add(id);
  };
  const cleanup = cleanupWithRetry(store, 'Removing deleted conversation failed');
  /** One sweep of the deleted conversations; resolves to how many of them it removed the files of. */
  return async (): Promise<number> => {
    const deleted = store.db.prepare('SELECT id FROM conversations WHERE deleted_at IS NOT NULL AND files_deleted_at IS NULL ORDER BY rowid').all() as { id: string }[];
    const removed = await Promise.all(deleted.map(async ({ id }) => {
      if (cleaning.has(id)) return false;
      const runs = currentService();
      if (runs.activeRun(id)) {
        runs.stopConversation(id);
        return false;
      }
      if (runs.hasLiveAttempt(id)) return false;
      // The database copy of a backup in progress may still list this conversation and its files.
      if (backupBusy(store)) return false;
      // All that is left are the files of messages a computer still has to fetch.
      if (!existsSync(join(store.dataDir, 'conversations', id)) && undeliveredInputs(store, id).length) return false;
      cleaning.add(id);
      try {
        return await cleanup.run(id, remove) && !deferred.delete(id);
      } finally {
        cleaning.delete(id);
        // A try that failed waits for its next one; the measurement goes on and counts the files still there.
        tried(id);
      }
    }));
    return removed.filter(Boolean).length;
  };
}

export function startStorageMonitor(store: Store, events: EventLog, options: {
  meter: SpaceMeter;
  /** The disk of the data directory, read at every check (`localDiskSpace`). */
  diskSpace(): DiskSpace;
  failRun(runId: string, reason: DiskFailure['reason'], stopEnvironment: boolean): Promise<void>;
  /** Resolves to how many deleted conversations it removed the files of. */
  cleanDeleted(): Promise<number | void>;
}) {
  let previous = new Map<string, number>();
  const pressureFailures = lowSpaceWatch(() => store.now());
  // Runs whose last measurements in a row found their tree changed, with how many there were.
  let changed = new Map<string, number>();
  let lastScan: number | undefined;
  let pending: Promise<void> | undefined;
  const sweeps = new Set<Promise<void>>();
  const failed = (error: unknown) => {
    if (error instanceof StorageFailure) fatal(error);
    else console.error('Storage monitor check failed', error);
  };
  let stopped = false;
  const startSweep = () => {
    // Paired computers that show the storage read it again once files have gone.
    const sweep: Promise<void> = options.cleanDeleted().then((removed) => {
      if (removed) events.publishEvent('storage.changed', null, {});
    }).finally(() => { sweeps.delete(sweep); });
    sweeps.add(sweep);
    void sweep.then(undefined, failed);
  };
  const tick = async () => {
    expireCleanupLogs(store, store.now());
    const { freeBytes, totalBytes } = options.diskSpace();
    checkDiskSpace(store, events, freeBytes, totalBytes);
    // Only runs with a running environment are measured. Every driver mounts the workspace
    // folder and creates no environment without it, so a folder missing here was removed
    // after the environment was created.
    const rows = store.db.prepare(`
      SELECT r.id AS runId,COALESCE(r.started_at,?) AS startedAt,c.id,c.workspace_kind,c.workspace_id FROM runs r
      JOIN conversations c ON c.id=r.conversation_id WHERE r.state='running' AND r.env_state='running' ORDER BY r.id
    `).all(store.now()) as (Conversation & { runId: string; startedAt: number })[];
    const samples: Sample[] = [];
    const kept = new Map<string, number>();
    const changing = new Map<string, number>();
    for (const row of rows) {
      const root = row.workspace_kind === 'cloudFolder' ? 'cloud-folders' : 'workspaces';
      let sample: Sample;
      try {
        const environment = await options.meter.environmentBytes(row.id);
        const workspaceBytes = environment.includesWorkspace ? 0 : await options.meter.workspaceBytes(root, row.workspace_id ?? row.id);
        sample = {
          runId: row.runId, workspaceBytes, upperBytes: environment.bytes, initialWorkspaceBytes: environment.initialWorkspaceBytes,
          startedAt: row.startedAt, projectQuota: environment.projectQuota,
        };
      } catch (error) {
        // The next check measures again; until then the run keeps its last known size. A run whose
        // tree keeps changing under every measurement leaves its disk use unknown, so it stops.
        if (changedWhileRead(error)) {
          const count = (changed.get(row.runId) ?? 0) + 1;
          if (count < changedMeasurementLimit) {
            changing.set(row.runId, count);
            const before = previous.get(row.runId);
            if (before !== undefined) kept.set(row.runId, before);
            continue;
          }
        }
        // A failed measurement leaves the run's disk use unknown, so the run stops at its next step.
        console.error('Storage measurement failed for run', row.runId, error);
        if (store.db.prepare("SELECT 1 FROM runs WHERE id=? AND state='running'").get(row.runId)) {
          await options.failRun(row.runId, 'workspaceUnreadable', false);
        }
        continue;
      }
      samples.push(sample);
    }
    for (const failure of pressureFailures(samples, previous, freeBytes)) {
      if (store.db.prepare("SELECT 1 FROM runs WHERE id=? AND state='running'").get(failure.runId)) {
        await options.failRun(failure.runId, failure.reason, failure.stopEnvironment);
      }
    }
    previous = new Map([...kept, ...samples.map(run => [run.runId, run.upperBytes + run.workspaceBytes] as const)]);
    changed = changing;
    startSweep();
    const day = new Date(store.now()).setHours(0, 0, 0, 0);
    if (lastScan !== day) {
      await storageUsage(store, options.meter);
      lastScan = day;
    }
  };
  const poll = () => pending ??= tick().finally(() => { pending = undefined; });
  const scheduled = () => { void poll().then(undefined, failed); };
  const timer = setInterval(scheduled, 30_000);
  timer.unref();
  scheduled();
  const stop = async () => {
    stopped = true;
    clearInterval(timer);
    await pending;
    await Promise.all(sweeps);
  };
  return Object.assign(stop, {
    /**
     * Cleans the deleted conversations now, between two checks, and answers whether it started:
     * a monitor that has stopped starts nothing. `stop` waits for the cleanup it started.
     */
    cleanDeletedNow: (): boolean => {
      if (stopped) return false;
      startSweep();
      return true;
    },
  });
}
