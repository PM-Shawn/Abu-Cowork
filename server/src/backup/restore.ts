import { randomUUID } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import {
  closeSync, createReadStream, createWriteStream, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { z } from 'zod';
import { appendEvent } from '../daemon/conversationLog';
import { deleteAbandonedTasks } from '../daemon/createRequests';
import { applyFileOps } from '../daemon/fileOps';
import { revokeAllHandoffs } from '../daemon/handoff';
import { settleRestoredWork } from '../daemon/restoredWork';
import { packKey } from '../link/keys';
import { listDevices, removeDevices } from '../store/devices';
import { createServerIdentity } from '../store/identity';
import { deleteSetting, getSetting, keepThroughRestore, setSetting } from '../store/settings';
import { openStore, type Store } from '../store/store';
import { createPayload } from './create';
import { mergeSnapshotDevices } from './devices';
import { RpcErrorCode } from '@abu/protocol';
import { RpcFailure } from '../link/rpcFailure';
import { adoptRestoredFolders, grantTaskFolders } from '../env/taskFolders';
import { dataSize, diskAvailable, measureBackupUsage, payloadRoots, requireSpace, stagingMarker } from './format';
import { backupBusy, withBackupOperation } from './operation';
import { mergeRevocations } from './revocations';
import { latestUndo, undoDirectory, undoPoint } from './undo';
import { BackupVerificationError, unpackPayload, verifyBackup } from './verify';
import { version } from '../../../package.json';

export interface RestoreLifecycle {
  stopRuns(): Promise<void>;
  restart(): void | Promise<void>;
  onPrepared?(target: Store, dataEpoch: string): void;
}

export function checkRestoreSpace(store: Store, size: number, originalSize: number, availableBytes = diskAvailable): void {
  if (!Number.isSafeInteger(size) || !Number.isSafeInteger(originalSize) || size <= 0 || originalSize < 0) throw new Error('Invalid restore size');
  requireSpace(availableBytes(store.dataDir), size + Math.max(3 * size, originalSize) + dataSize(store));
}

// The undo point is replaced with the data, so a restore that does not commit keeps the one before it.
const switchRoots = [...payloadRoots, 'abu.db-wal', 'abu.db-shm', 'backups/undo'] as const;
const pendingName = 'restore-pending.json';
const previousName = 'restore-previous';

function syncDir(dir: string): void {
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function move(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  renameSync(from, to);
  syncDir(dirname(to));
  syncDir(dirname(from));
}

// Each old member can be returned independently after a power loss.
function recoverPendingRestore(dataDir: string): void {
  const pending = join(dataDir, pendingName);
  const previous = join(dataDir, previousName);
  if (existsSync(pending)) {
    const old = z.array(z.enum(switchRoots)).parse(JSON.parse(readFileSync(pending, 'utf8')));
    for (const root of switchRoots) {
      const live = join(dataDir, root), saved = join(previous, root);
      if (existsSync(saved)) {
        rmSync(live, { recursive: true, force: true });
        move(saved, live);
      } else if (!old.includes(root)) rmSync(live, { recursive: true, force: true });
    }
    rmSync(pending);
    syncDir(dataDir);
  }
  rmSync(previous, { recursive: true, force: true });
}

/** Called at startup before opening abu.db or serving requests. */
export function recoverRestore(dataDir: string): void {
  recoverPendingRestore(dataDir);
  const dir = join(dataDir, 'restore-staging');
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && /^(?:restore-|\.creating-)/.test(entry.name) && lstatSync(join(path, stagingMarker), { throwIfNoEntry: false })?.isFile()) {
        rmSync(path, { recursive: true });
      }
    }
  }
}

/**
 * Puts the staged data in place and keeps the pending marker: until `commit`, a power loss
 * returns the data from before the restore at the next start. `recover` returns it now.
 */
function switchData(dataDir: string, staged: string): { commit(): void; recover(): void } {
  const previous = join(dataDir, previousName);
  const pending = join(dataDir, pendingName);
  if (existsSync(pending)) throw new Error('A previous restore requires recovery');
  rmSync(previous, { recursive: true, force: true });
  mkdirSync(previous, { mode: 0o700 });
  const old = switchRoots.filter(root => existsSync(join(dataDir, root)));
  const marker = join(previous, 'pending');
  writeFileSync(marker, JSON.stringify(old), { mode: 0o600, flush: true });
  move(marker, pending);
  let complete = false;
  try {
    for (const root of switchRoots) {
      const live = join(dataDir, root), next = join(staged, root);
      if (old.includes(root)) move(live, join(previous, root));
      if (existsSync(next)) move(next, live);
    }
    complete = true;
  } finally {
    if (!complete) recoverPendingRestore(dataDir);
  }
  return {
    commit: () => {
      rmSync(pending);
      syncDir(dataDir);
    },
    recover: () => {
      if (!existsSync(pending)) {
        writeFileSync(marker, JSON.stringify(old), { mode: 0o600, flush: true });
        move(marker, pending);
      }
      recoverPendingRestore(dataDir);
    },
  };
}

function preserveServer(store: Store, staged: Store): void {
  const current = createServerIdentity(store);
  const endpoint = staged.secrets.put('endpointKey', packKey(current.endpointKey));
  staged.db.prepare(`INSERT INTO server_identity (id,endpoint_secret_ref,endpoint_id,address_key_ref,address_label,name,primary_relay,created_at)
    SELECT id,?,?,address_key_ref,address_label,name,?,created_at FROM backup_server_address WHERE id=1`)
    .run(endpoint, current.endpointId, current.primaryRelay ?? null);
  staged.db.exec('DROP TABLE backup_server_address');
  // A computer the backup shows that this server no longer pairs is removed, as unpairing it does.
  const paired = new Set(listDevices(store).map(device => device.deviceId));
  removeDevices(staged, listDevices(staged).map(device => device.deviceId).filter(id => !paired.has(id)));
  // The backup settings and the records of the backups are kept by `keepThroughRestore`, as an
  // undo and an update rollback keep them.
  const serverSettings = "key IN ('gateEndpointId','relayUrl','storageLowNotifiedAt')";
  staged.db.exec('DELETE FROM settings WHERE ' + serverSettings);
  for (const [table, condition] of [
    ['devices', 'removed_at IS NULL'], ['gate_operations', '1'],
    ['settings', serverSettings], ['push_registrations', '1'],
  ]) {
    const rows = store.db.prepare(`SELECT * FROM ${table} WHERE ${condition}`).all();
    if (!rows.length) continue;
    const columns = Object.keys(rows[0]);
    const update = table === 'devices' ? ` ON CONFLICT(id) DO UPDATE SET ${columns.filter(c => c !== 'id').map(c => c + '=excluded.' + c).join(',')}` : '';
    const insert = staged.db.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})${update}`);
    for (const row of rows) {
      if (table === 'devices') {
        // One public key can have been paired under a different ID on the source server.
        // Keep that historical device's name available to conversations referencing it.
        staged.db.prepare("UPDATE devices SET public_key='removed/' || id WHERE public_key=? AND id<>? AND removed_at IS NOT NULL").run(row.public_key, row.id);
        staged.db.prepare('DELETE FROM device_connectors WHERE owner_device_id=? AND EXISTS (SELECT 1 FROM devices WHERE id=? AND public_key<>?)').run(row.id, row.id, row.public_key);
      } else if (table === 'push_registrations') {
        const oldRef = String(row.notify_key_ref);
        const kind = store.db.prepare('SELECT kind FROM secrets WHERE id=?').get(oldRef)?.kind;
        if (typeof kind !== 'string') throw new Error('Missing registration secret');
        row.notify_key_ref = staged.secrets.put(kind, store.secrets.get(oldRef));
      }
      insert.run(...columns.map(column => row[column]));
    }
  }
}

export function prepareRestoreDatabase(store: Store, stagedDir: string, undo: boolean, onPrepared?: RestoreLifecycle['onPrepared']): string {
  const staged = openStore(join(stagedDir, 'abu.db'), store.now);
  try {
    staged.db.exec('PRAGMA trusted_schema=OFF');
    // The messages of a move that had committed are read from the files it brought.
    applyFileOps(staged);
    const epoch = randomUUID();
    staged.transaction(() => {
      // The new number comes first, so `removeDevices` finds the places on a removed computer to be the backup's.
      setSetting(staged, 'dataEpoch', epoch);
      if (undo) mergeSnapshotDevices(store.db, staged.db);
      else preserveServer(store, staged);
      keepThroughRestore(store.db, staged.db);
      staged.db.exec("UPDATE runs SET env_state='none' WHERE env_state!='none'");
      // Neither a backup nor an undo point carries the writable layers.
      staged.db.exec('DELETE FROM task_environments');
      staged.db.exec("DELETE FROM settings WHERE key GLOB 'run:remove-environment:*'");
      staged.db.exec('UPDATE conversations SET docker_legacy_name=0 WHERE docker_legacy_name=1');
      const generation = Math.max(Number(getSetting(store, 'addressGeneration')), Number(getSetting(staged, 'addressGeneration'))) + 1;
      if (!Number.isSafeInteger(generation)) throw new Error('Invalid server address generation');
      setSetting(staged, 'addressGeneration', String(generation));
      // The live value only grows, so older release manifests stay refused after the data changes.
      const issuedAt = getSetting(store, 'updateIssuedAt');
      if (issuedAt !== undefined) setSetting(staged, 'updateIssuedAt', issuedAt);
      if (getSetting(staged, 'relayUrl')) setSetting(staged, 'addressRegistrationPending', 'true');
      else deleteSetting(staged, 'addressRegistrationPending');
      revokeAllHandoffs(staged);
      staged.db.prepare("DELETE FROM storage_usage WHERE scope='backup'").run();
      // The undo point the restore puts in place is in the staged data.
      for (const bucket of ['auto', 'undo', 'staging'] as const) measureBackupUsage(staged, bucket, bucket === 'undo' ? stagedDir : store.dataDir);
      staged.db.exec('DELETE FROM request_results');
      const saveReceipt = staged.db.prepare(`INSERT INTO request_results(device_id,request_id,digest,result,created_at,method,upload_id)
        VALUES(?,?,?,?,?,?,?)`);
      // An upload is asked about again: the restored data can hold it as it was, or not at all.
      for (const row of store.db.prepare(`SELECT device_id,request_id,digest,result,created_at,method,upload_id FROM request_results
        WHERE method IS NULL OR substr(method,1,8)<>'uploads.'`).iterate()) {
        saveReceipt.run(row.device_id, row.request_id, row.digest, row.result, row.created_at, row.method, row.upload_id);
      }
      // What a computer gave up stays given up in the data that takes the place of this data: a
      // create request it abandoned deletes its task again, and an unfinished upload it abandoned
      // is removed by the first upload sweep of that data.
      const keepAbandoned = staged.db.prepare('INSERT OR IGNORE INTO abandoned_task_creates(device_id,request_id,abandoned_at) VALUES(?,?,?)');
      for (const row of store.db.prepare('SELECT device_id,request_id,abandoned_at FROM abandoned_task_creates').iterate()) {
        keepAbandoned.run(row.device_id, row.request_id, row.abandoned_at);
      }
      const keepAbandonedUpload = staged.db.prepare('INSERT OR IGNORE INTO abandoned_uploads(device_id,upload_id,abandoned_at) VALUES(?,?,?)');
      for (const row of store.db.prepare('SELECT device_id,upload_id,abandoned_at FROM abandoned_uploads').iterate()) {
        keepAbandonedUpload.run(row.device_id, row.upload_id, row.abandoned_at);
      }
      const keepAborted = staged.db.prepare('INSERT OR IGNORE INTO aborted_uploads(device_id,request_id,aborted_at) VALUES(?,?,?)');
      for (const row of store.db.prepare('SELECT device_id,request_id,aborted_at FROM aborted_uploads').iterate()) {
        keepAborted.run(row.device_id, row.request_id, row.aborted_at);
      }
      deleteAbandonedTasks(staged);
      mergeRevocations(staged, store);
      settleRestoredWork(staged, store);
      // The commands are those of the restored data; each conversation goes on from its last one.
      for (const { id } of staged.db.prepare('SELECT id FROM conversations WHERE deleted_at IS NULL').all()) appendEvent(staged, String(id), 'restore');
      if (staged.db.prepare('PRAGMA main.foreign_key_check').get()) throw new Error('Broken database reference in backup');
      createServerIdentity(staged);
      onPrepared?.(staged, epoch);
    });
    return epoch;
  } finally { staged.close(); }
}

/** Deletes an undo point 30 days after it was taken. */
export function expireUndoPoint(store: Store): void {
  if (backupBusy(store) || latestUndo(store) === undefined || undoPoint(store) !== undefined) return;
  const dir = undoDirectory(store);
  for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
  measureBackupUsage(store, 'undo');
}

/** The staged data's undo folder: `switchData` puts it in place of the current one. */
const stagedUndo = (staged: string) => join(staged, 'backups/undo');

/** Packs the current data as the undo point of this restore, into the staged data. */
async function saveUndo(store: Store, work: string, staged: string): Promise<void> {
  mkdirSync(stagedUndo(staged), { recursive: true, mode: 0o700 });
  const info = { originalSize: 0, manifestSha256: '' };
  await pipeline(createPayload(store, work, false, version, info), createGzip(),
    createWriteStream(join(stagedUndo(staged), store.now() + '.tar.gz'), { flags: 'wx', mode: 0o600, flush: true }));
}

async function restore(store: Store, lifecycle: RestoreLifecycle, archive?: { file: string; identity: string; handle?: FileHandle }): Promise<string> {
  const dir = store.dataDir;
  const base = join(dir, 'restore-staging');
  return withBackupOperation(store, async () => {
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const work = mkdtempSync(join(base, 'restore-'));
    try {
      writeFileSync(join(work, stagingMarker), '', { mode: 0o600 });
      const staged = join(work, 'data');
      await grantTaskFolders(dir);
      if (archive) {
        const size = archive.handle ? (await archive.handle.stat()).size : statSync(archive.file).size;
        const verified = await verifyBackup(archive.handle ?? archive.file, archive.identity, staged, format => {
          requireSpace(diskAvailable(dir), Math.max(size * 3, format.originalSize) + dataSize(store));
        });
        const records = store.db.prepare('SELECT file_sha256 FROM backups WHERE id=? OR path=?').all(verified.format.backupId, archive.file);
        if (records.some(record => record.file_sha256 !== verified.sha256)) {
          throw new BackupVerificationError('Backup archive SHA-256 mismatch', 'Backup archive SHA-256 mismatch');
        }
      } else {
        const createdAt = undoPoint(store);
        if (createdAt === undefined) throw new RpcFailure(RpcErrorCode.notFound, 'No restore to undo');
        mkdirSync(staged, { mode: 0o700 });
        const undoFile = join(undoDirectory(store), createdAt + '.tar.gz');
        await unpackPayload(createReadStream(undoFile), staged, diskAvailable(dir), false);
        // An undo keeps the undo point.
        mkdirSync(stagedUndo(staged), { recursive: true, mode: 0o700 });
        linkSync(undoFile, join(stagedUndo(staged), createdAt + '.tar.gz'));
      }
      await lifecycle.stopRuns();
      let epoch: string;
      let recover: (() => void) | undefined;
      try {
        // Tasks may have closed folders until they stopped; the current data is packed and replaced next.
        await grantTaskFolders(dir);
        if (archive) await saveUndo(store, work, staged);
        epoch = prepareRestoreDatabase(store, staged, !archive, lifecycle.onPrepared);
        store.close();
        const switched = switchData(dir, staged);
        // The restored task and cloud folders were written as the server account; tasks get them
        // back as their own. If that fails or the power goes meanwhile, the data from before the
        // restore returns.
        try { await adoptRestoredFolders(dir); } catch (error) {
          switched.recover();
          throw error;
        }
        switched.commit();
        recover = switched.recover;
      } finally {
        let restarted = false;
        try { await lifecycle.restart(); restarted = true; }
        finally {
          if (!restarted) recover?.();
          else if (recover) rmSync(join(dir, previousName), { recursive: true, force: true });
        }
      }
      return epoch;
    } finally { rmSync(work, { recursive: true, force: true }); }
  });
}

export function restoreBackup(store: Store, file: string, identity: string, lifecycle: RestoreLifecycle, handle?: FileHandle): Promise<string> {
  return restore(store, lifecycle, { file, identity, handle });
}
export function undoRestore(store: Store, lifecycle: RestoreLifecycle): Promise<string> { return restore(store, lifecycle); }
