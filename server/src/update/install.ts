import { randomUUID } from 'node:crypto';
import {
  closeSync, copyFileSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import gt from 'semver/functions/gt.js';
import { z } from 'zod';
import type { Store } from '../store/store';
import { mergeSnapshotDevices } from '../backup/devices';
import { keepThroughRestore } from '../store/settings';
import { methods } from '@abu/protocol';

const rollbackSchema = methods['update.status'].result.shape.lastRollback.unwrap();

const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[.-][a-zA-Z0-9.-]+)?$/u;

export function versionId(id: string): string {
  if (!VERSION.test(id)) throw new Error('Invalid update version');
  return id;
}

export function syncFile(path: string): void {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function waitingForTasks(store: Store): boolean {
  return Boolean(store.db.prepare("SELECT 1 FROM runs WHERE state='running' LIMIT 1").get());
}

export function pruneOldVersions(install: string, healthyAt: number, now: number): void {
  if (now - healthyAt < 7 * 86_400_000) return;
  const versions = realpathSync(join(install, 'versions'));
  const current = realpathSync(join(install, 'current'));
  const previous = realpathSync(join(install, 'previous'));
  if (dirname(current) !== versions || dirname(previous) !== versions) throw new Error('Unexpected version directory');
  for (const entry of readdirSync(versions, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (gt(basename(current), entry.name) && gt(basename(previous), entry.name)) {
      rmSync(join(versions, entry.name), { recursive: true });
    }
  }
}

/**
 * Removes the data snapshots of updates the supervisor committed. A snapshot is needed only while
 * an update is `activating` or `pending`: until then a rollback restores it. `updateSnapshot`
 * writes the snapshot and the marker in one synchronous step, so no snapshot in use is seen here
 * without its marker. Only what `updateSnapshot` and `markPendingUpdate` make is removed: a
 * directory `snapshot-<version>` whose `release.json` names that version, and their staging
 * directories (`mkdtemp`). Another entry named like them was put there by someone else and stays.
 */
export function pruneUpdateSnapshots(data: string): void {
  const update = join(data, 'update');
  if (!existsSync(update) || existsSync(join(update, 'pending')) || existsSync(join(update, 'activating'))) return;
  for (const entry of readdirSync(update, { withFileTypes: true })) {
    if (!/^(?:\.?snapshot|\.pending)-/u.test(entry.name)) continue;
    const path = join(update, entry.name);
    if (entry.isDirectory() && (/^\.(?:snapshot|pending)-[A-Za-z0-9]{6}$/u.test(entry.name) || madeSnapshot(path, entry.name))) {
      rmSync(path, { recursive: true });
    } else console.warn(`[update] kept ${path}: the server did not make it`);
  }
}

/** The part of the `release.json` `updateSnapshot` writes that names the snapshot's version. */
const snapshotRelease = z.object({ from: z.string() });

/**
 * Whether `updateSnapshot` made the directory `path`: its `release.json` names the version in
 * its name. A file that is no JSON, or JSON of another shape, was not written by it.
 */
function madeSnapshot(path: string, name: string): boolean {
  const from = /^snapshot-(.+)$/u.exec(name)?.[1];
  if (from === undefined || !VERSION.test(from)) return false;
  const release = join(path, 'release.json');
  if (!lstatSync(release, { throwIfNoEntry: false })?.isFile()) return false;
  let content: unknown;
  try {
    content = JSON.parse(readFileSync(release, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  const parsed = snapshotRelease.safeParse(content);
  return parsed.success && parsed.data.from === from;
}

/** The daemon has stopped dispatching runs before taking this snapshot. */
export function updateSnapshot(store: Store, from: string, to: string): string {
  versionId(from);
  versionId(to);
  if (from === to || waitingForTasks(store)) throw new Error('Cannot snapshot this update while tasks are running or versions match');
  const update = join(store.dataDir, 'update');
  mkdirSync(update, { recursive: true, mode: 0o700 });
  if (existsSync(join(update, 'pending')) || existsSync(join(update, 'activating'))) throw new Error('An update is already pending');
  const stage = mkdtempSync(join(update, '.snapshot-'));
  const snapshot = join(update, 'snapshot-' + from);
  try {
    store.db.prepare('VACUUM INTO ?').run(join(stage, 'abu.db'));
    syncFile(join(stage, 'abu.db'));
    const key = join(store.dataDir, 'secrets/master.key');
    if (existsSync(key)) {
      copyFileSync(key, join(stage, 'master.key'));
      syncFile(join(stage, 'master.key'));
    }
    writeFileSync(join(stage, 'release.json'), JSON.stringify({ from, to }), { mode: 0o600, flush: true });
    syncFile(stage);
    rmSync(snapshot, { recursive: true, force: true });
    renameSync(stage, snapshot);
    syncFile(update);
    return snapshot;
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

function replaceLink(root: string, stage: string, name: string, version: string): void {
  const path = join(stage, name);
  symlinkSync(join('versions', version), path);
  renameSync(path, join(root, name));
  syncFile(root);
}

/** The daemon owns this marker and its snapshot across systemd restarts. */
export function markPendingUpdate(data: string, from: string, to: string, marker: 'pending' | 'activating' = 'pending'): void {
  versionId(from);
  versionId(to);
  const update = join(data, 'update');
  const release = JSON.parse(readFileSync(join(update, 'snapshot-' + from, 'release.json'), 'utf8'));
  if (release.from !== from || release.to !== to) throw new Error('Snapshot belongs to a different update');
  const stage = mkdtempSync(join(update, '.pending-'));
  try {
    writeFileSync(join(stage, 'marker'), JSON.stringify({ from, to }), { mode: 0o600, flush: true });
    linkSync(join(stage, 'marker'), join(update, marker));
    syncFile(update);
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

/** The update helper refused the update before it changed anything, so no supervisor recovery is due. */
export function clearRefusedUpdate(data: string, from: string, to: string): void {
  const activating = join(data, 'update', 'activating');
  const marker = JSON.parse(readFileSync(activating, 'utf8'));
  if (marker.from !== from || marker.to !== to) throw new Error('Update marker belongs to a different update');
  unlinkSync(activating);
  syncFile(dirname(activating));
}

export function markActivated(data: string) {
  const update = join(data, 'update');
  renameSync(join(update, 'activating'), join(update, 'pending'));
  syncFile(update);
}

/** The privileged helper only changes names inside the root-owned installation directory. */
export function activateUpdate(install: string, from: string, to: string): void {
  versionId(from);
  versionId(to);
  if (!gt(to, from)) throw new Error('Update must install a newer version');
  const versions = realpathSync(join(install, 'versions'));
  const current = realpathSync(join(install, 'current'));
  if (current !== join(versions, from) || realpathSync(join(versions, to)) !== join(versions, to)) throw new Error('Unexpected installed version');
  const stage = mkdtempSync(join(install, '.activate-'));
  try {
    replaceLink(install, stage, 'previous', from);
    replaceLink(install, stage, 'current', to);
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

/** Runs as the service user after all processes using the trial database have stopped. */
export function restoreUpdateSnapshot(install: string, data: string): void {
  const marker = readFileSync(join(data, 'update/pending'), 'utf8');
  // The root installation command uses an empty marker for its own trial.
  if (marker.length === 0) return;
  const { from, to } = JSON.parse(marker);
  versionId(from);
  versionId(to);
  const current = realpathSync(join(install, 'current'));
  if (basename(current) !== from || dirname(current) !== realpathSync(join(install, 'versions'))) throw new Error('Update snapshot version mismatch');
  restoreSnapshotData(data, from, to);
}

export function restoreSnapshotData(data: string, from: string, to: string) {
  versionId(from);
  versionId(to);
  const marker = JSON.parse(readFileSync(join(data, 'update/pending'), 'utf8'));
  if (marker.from !== from || marker.to !== to) throw new Error('Update snapshot version mismatch');
  const snapshot = join(data, 'update', 'snapshot-' + from);
  const stage = mkdtempSync(join(data, '.restore-update-'));
  try {
    const restored = join(stage, 'abu.db');
    copyFileSync(join(snapshot, 'abu.db'), restored);
    const db = new DatabaseSync(restored);
    try {
      db.exec('PRAGMA journal_mode=DELETE');
      db.exec('PRAGMA synchronous=FULL');
      const now = Date.now();
      const error = 'healthCheckFailed';
      db.exec('BEGIN IMMEDIATE');
      // The new number comes first, so `mergeSnapshotDevices` sees snapshot places as preceding the rollback.
      db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('dataEpoch',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
        .run(randomUUID(), now);
      const rollbackIn = (database: DatabaseSync) => {
        const value = database.prepare("SELECT value FROM settings WHERE key='lastRollback'").get()?.value;
        return value === undefined ? undefined : rollbackSchema.parse(JSON.parse(String(value)));
      };
      const beforeTrial = rollbackIn(db);
      const live = new DatabaseSync(join(data, 'abu.db'));
      try {
        // A retry after a power loss must still see revocations from the trial's WAL.
        if (live.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') throw new Error('Could not checkpoint the trial database');
        mergeSnapshotDevices(live, db);
        keepThroughRestore(live, db);
      } finally { live.close(); }
      // Numbered after every rollback before it, whatever the clock says, so each computer tells it once.
      // A live rollback numbered past the snapshot's is this one, recorded before a power loss
      // stopped the restore: it keeps its number and time.
      const kept = rollbackIn(db);
      const replayed = kept !== undefined && kept.seq > (beforeTrial?.seq ?? 0);
      if (replayed && (kept.fromVersion !== from || kept.toVersion !== to)) throw new Error('The recorded rollback belongs to another update');
      const lastRollback = replayed ? kept : { fromVersion: from, toVersion: to, at: now, seq: (kept?.seq ?? 0) + 1 };
      db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('lastRollback',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
        .run(JSON.stringify(lastRollback), lastRollback.at);
      const status = { state: 'rolledBack', fromVersion: from, toVersion: to, error, lastRollback };
      db.prepare('INSERT INTO updates(id,from_version,to_version,state,started_at,finished_at,error) VALUES(?,?,?,?,?,?,?)')
        .run(randomUUID(), from, to, status.state, lastRollback.at, lastRollback.at, error);
      db.prepare("INSERT INTO events(type,payload,created_at) VALUES('update.status',?,?)").run(JSON.stringify(status), now);
      db.exec('COMMIT');
    } finally { db.close(); }
    const key = join(snapshot, 'master.key');
    const secrets = join(data, 'secrets');
    if (existsSync(key)) {
      mkdirSync(secrets, { recursive: true, mode: 0o700 });
      copyFileSync(key, join(stage, 'master.key'));
      syncFile(join(stage, 'master.key'));
      renameSync(join(stage, 'master.key'), join(secrets, 'master.key'));
      syncFile(secrets);
    } else if (existsSync(secrets)) {
      rmSync(join(secrets, 'master.key'), { force: true });
      syncFile(secrets);
    }
    for (const suffix of ['-wal','-shm','-journal']) rmSync(join(data, 'abu.db' + suffix), { force: true });
    renameSync(restored, join(data, 'abu.db'));
    syncFile(data);
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
