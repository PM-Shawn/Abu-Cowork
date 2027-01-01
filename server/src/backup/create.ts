import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, copyFileSync, createReadStream, createWriteStream, existsSync, fsyncSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { createGzip } from 'node:zlib';
import { bech32 } from '@scure/base';
import { RpcErrorCode } from '@abu/protocol';
import { create as createTar, Pack } from 'tar';
import { RpcFailure } from '../link/rpcFailure';
import { environmentId } from '../env/driver';
import { grantTaskFolders } from '../env/taskFolders';
import { isChangedEntry, isMissing } from '../daemon/storage';
import { handoffCheckpoint, stagedLedger, type HeldRun } from '../daemon/heldRuns';
import { leaveOutUnfinishedUploads } from '../daemon/uploads';
import { getSetting, setSetting } from '../store/settings';
import { SCHEMA_VERSION, type Store } from '../store/store';
import {
  allowedMember, backupReadFailure, checkLink, dataSize, diskAvailable, entryOverhead, hashFile, inTaskFolder, verifyResolvedLink,
  measureBackupUsage, outerMembers, payloadRoots, requireSpace, sha256, specialType, stagingMarker, tarMember,
  type Member, type Skipped,
} from './format';
import { backupBusy, withBackupOperation } from './operation';
import { IDEMPOTENCY_TTL_MS } from '../link/idempotency';
import { version } from '../../../package.json';

export interface BackupOptions {
  productVersion?: string;
  availableBytes?: (dir: string) => number;
  /** The computer that asked for a manual backup: the one allowed to download it and report it saved. */
  deviceId?: string;
  /** Runs in the transaction that records the backup, finished at `completedAt`. */
  onRecorded?: (backup: BackupRecord, completedAt: number) => void;
}
type BackupKind = 'auto' | 'manual';
/** `sequence` grows with each backup (`backupSequence`): the highest is the newest, whatever the clock says. */
export interface BackupRecord { id: string; kind: BackupKind; path: string; size: number; sha256: string; createdAt: number; sequence: number }
const fields = 'id, kind, path, bytes AS size, file_sha256 AS sha256, created_at AS createdAt, sequence';

/** The stored downloads of the archives (`TransferRegistry.offerStoredDownload`), by backup id. */
export interface BackupDownloads {
  storedInUse(id: string): boolean;
  readingStored(id: string): boolean;
  withdrawStored(id: string): void;
}

export function setBackupKey(store: Store, recipient: string, identityFile: string): void {
  const key = bech32.decodeUnsafe(recipient);
  if (key?.prefix !== 'age' || bech32.fromWordsUnsafe(key.words)?.length !== 32) throw new RpcFailure(RpcErrorCode.invalidParams, 'Expected an age X25519 recipient');
  const envelope = Buffer.from(identityFile, 'base64');
  const prefix = Buffer.from('age-encryption.org/v1\n-> scrypt ');
  if (envelope.length > 16_384 || !envelope.subarray(0, prefix.length).equals(prefix)
    || envelope.includes('AGE-SECRET-KEY-1')) throw new RpcFailure(RpcErrorCode.invalidParams, 'Expected a password-encrypted age identity');
  store.transaction(() => {
    setSetting(store, 'backupRecipient', recipient);
    setSetting(store, 'backupIdentityFile', identityFile);
  });
}

export function listBackups(store: Store): BackupRecord[] {
  return store.db.prepare(`SELECT ${fields} FROM backups WHERE kind='auto' ORDER BY sequence DESC`).all() as unknown as BackupRecord[];
}

export function getBackup(store: Store, id: string): BackupRecord {
  const row = store.db.prepare(`SELECT ${fields} FROM backups WHERE id=? AND kind IN ('manual','auto')`).get(id) as unknown as BackupRecord | undefined;
  if (!row) throw new RpcFailure(RpcErrorCode.notFound, 'Unknown backup');
  const expected = backupPath(store, row.kind, row.id);
  if (row.path !== expected) throw new Error('Invalid backup path');
  return row;
}

function backupPath(store: Store, kind: BackupKind, id: string): string {
  if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new Error('Invalid backup identifier');
  return join(store.dataDir, 'backups', kind === 'auto' ? 'auto' : 'staging', id + '.abubackup');
}

export function removeBackup(store: Store, id: string, kind: BackupKind): void {
  const row = getBackup(store, id);
  if (row.kind !== kind) throw new Error('Unexpected backup kind');
  rmSync(row.path, { force: true });
  store.transaction(() => {
    store.db.prepare('DELETE FROM backups WHERE id=?').run(id);
    measureBackupUsage(store, kind === 'auto' ? 'auto' : 'staging');
  });
}

export function removeManualBackup(store: Store, id: string): void { removeBackup(store, id, 'manual'); }

/**
 * A computer saved the manual backup `id` where its user chose: the archive is removed now, or
 * by `pruneManualBackups` once no download reads it and no backup or restore runs. Saying so
 * again changes nothing.
 */
export function markManualBackupSaved(store: Store, downloads: BackupDownloads, id: string): void {
  store.db.prepare("UPDATE backups SET saved_at=? WHERE id=? AND kind='manual' AND saved_at IS NULL").run(store.now(), id);
  downloads.withdrawStored(id);
  if (!backupBusy(store) && !downloads.readingStored(id)) removeManualBackup(store, id);
}

/**
 * Removes the manual backups a computer saved, once no download reads them, and those whose
 * archive was finished as long ago as a `backup.create` answer is kept (`IDEMPOTENCY_TTL_MS`),
 * once no offer of them is open: no computer can ask for them after it.
 */
export function pruneManualBackups(store: Store, downloads: BackupDownloads): void {
  if (backupBusy(store)) return;
  const done = store.db.prepare("SELECT id, saved_at AS savedAt FROM backups WHERE kind='manual' AND (saved_at IS NOT NULL OR completed_at <= ?)")
    .all(store.now() - IDEMPOTENCY_TTL_MS) as { id: string; savedAt: number | null }[];
  for (const { id, savedAt } of done) {
    if (savedAt === null ? downloads.storedInUse(id) : downloads.readingStored(id)) continue;
    downloads.withdrawStored(id);
    removeManualBackup(store, id);
  }
}

/** How many automatic backups are kept; the newest by `sequence`. */
export const AUTO_BACKUPS_KEPT = 7;

/**
 * Removes the automatic backups past the newest `AUTO_BACKUPS_KEPT` once no download of them is
 * open or reading; one still in use stays for a later round.
 */
export function pruneAutoBackups(store: Store, downloads: BackupDownloads): void {
  if (backupBusy(store)) return;
  for (const old of listBackups(store).slice(AUTO_BACKUPS_KEPT)) {
    if (!downloads.storedInUse(old.id)) removeBackup(store, old.id, 'auto');
  }
}

/** The name `writeBackup` gives an archive: its backup id, a random UUID. */
const ARCHIVE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.abubackup$/;

/**
 * Called at startup, before any backup runs. An archive is renamed into place before its record
 * is written and removed before its record is deleted, so a stop in between leaves an archive
 * without a record or a record without an archive. Only a regular file with the name of an
 * archive is taken for one; anything else in the folder was put there by someone else and stays.
 */
export function reconcileBackups(store: Store): void {
  for (const kind of ['auto', 'manual'] as const) {
    const area = join(store.dataDir, 'backups', kind === 'auto' ? 'auto' : 'staging');
    const rows = store.db.prepare('SELECT id, path FROM backups WHERE kind=?').all(kind) as { id: string; path: string }[];
    for (const row of rows) {
      if (row.path !== backupPath(store, kind, row.id)) throw new Error('Invalid backup path');
      if (!existsSync(row.path)) store.db.prepare('DELETE FROM backups WHERE id=?').run(row.id);
    }
    const recorded = new Set(rows.map(row => row.path));
    if (existsSync(area)) {
      for (const name of readdirSync(area)) {
        const path = join(area, name);
        if (recorded.has(path)) continue;
        if (ARCHIVE_NAME.test(name) && lstatSync(path).isFile()) rmSync(path);
        else console.warn(`[backup] kept ${path}: the server did not make it`);
      }
    }
    measureBackupUsage(store, kind === 'auto' ? 'auto' : 'staging');
  }
}

function captureRunFiles(store: Store, db: DatabaseSync, directory: string): void {
  const copy = (file: string) => {
    const src = join(store.dataDir, file), dest = join(directory, file);
    if (!lstatSync(src).isFile()) throw new Error('Invalid run file: ' + file);
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    copyFileSync(src, dest, constants.COPYFILE_FICLONE);
  };
  const copyState = (base: string, run: string, revision: unknown) => {
    const file = join(base, 'run-state.json');
    const saved = join(store.dataDir, file);
    if (!existsSync(saved) && !revision) return;
    const state = JSON.parse(readFileSync(saved, 'utf8'));
    if (state.runId !== run && !revision) return;
    const expected = Number(revision ?? 0);
    if (state.runId !== run || (state.revision !== expected && state.revision !== expected + 1)) throw new Error('Backup run revision mismatch: ' + run);
    copy(file);
  };
  // The state a run saved at the step boundary where a move back stopped it: a run whose move
  // the restore cancels continues from it.
  const copyBoundary = (base: string, run: string) => {
    const boundary = join(base, 'runs', run + '.boundary');
    if (existsSync(join(store.dataDir, boundary))) copy(boundary);
  };
  const active = db.prepare("SELECT id, conversation_id, state, state_revision FROM runs WHERE state IN ('queued','running','waiting','retrying','uploading')").all();
  for (const row of active) {
    const run = environmentId(String(row.id)), conversation = environmentId(String(row.conversation_id));
    const base = join('conversations', conversation);
    const start = join(base, 'runs', run + '.json');
    if (row.state !== 'uploading' || existsSync(join(store.dataDir, start))) copy(start);
    copyState(base, run, row.state_revision);
    copyBoundary(base, run);
  }
  // A run held for an unfinished move back: restoring the backup cancels the move, and the
  // run continues from these files.
  const held = db.prepare(`SELECT r.id, r.conversation_id, r.state_revision, h.value AS held FROM runs r
    JOIN settings h ON h.key = 'handoff:held-run:' || r.conversation_id
    JOIN settings p ON p.key = 'handoff:pending:' || r.conversation_id WHERE r.state = 'stoppedForHandoff'`).all();
  for (const row of held) {
    const run = environmentId(String(row.id)), conversation = environmentId(String(row.conversation_id));
    const { runId, requestId, state } = JSON.parse(String(row.held)) as HeldRun;
    if (runId !== run) throw new Error('Backup held run mismatch: ' + run);
    const base = join('conversations', conversation);
    copy(join(base, 'runs', run + '.json'));
    if (state === 'running') copy(join(base, handoffCheckpoint(environmentId(requestId))));
    else copyState(base, run, row.state_revision);
    copyBoundary(base, run);
    const staged = join(base, stagedLedger(environmentId(requestId)));
    if (existsSync(join(store.dataDir, staged))) copy(staged);
  }
}

/** Copies the database to `path`; returns the task folder paths the backup leaves out (`leaveOutUnfinishedUploads`). */
function snapshotDatabase(store: Store, path: string, portable: boolean, runsDir: string): string[] {
  store.db.prepare('VACUUM INTO ?').run(path);
  const copy = new DatabaseSync(path);
  try {
    captureRunFiles(store, copy, runsDir);
    const leftOut = leaveOutUnfinishedUploads(store, copy);
    if (!portable) return leftOut;
    copy.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=DELETE;
      PRAGMA secure_delete=ON;
      BEGIN;
      CREATE TABLE backup_server_address AS SELECT id,address_key_ref,address_label,name,created_at FROM server_identity;
      CREATE TEMP TABLE excluded_secrets AS SELECT endpoint_secret_ref AS id FROM server_identity
        UNION SELECT password_ref FROM pairing_codes UNION SELECT notify_key_ref FROM push_registrations;
      DELETE FROM server_identity;
      DELETE FROM pairing_codes; DELETE FROM push_registrations; DELETE FROM events;
      DELETE FROM secrets WHERE id IN (SELECT id FROM excluded_secrets) OR kind IN ('endpointKey','pairPassword');
      DELETE FROM gate_operations; DELETE FROM request_results; DELETE FROM backups;
      DELETE FROM settings WHERE key IN ('eventsPrunedThrough','autoBackup','backupAutoAttemptDay','storageLowNotifiedAt','addressRegistrationPending','backupChanges','lastRollback','backupSequence')
        OR key GLOB 'backup:changes-seen:*';
      COMMIT;
      VACUUM;
    `);
    if (copy.prepare('PRAGMA foreign_key_check').get()) throw new Error('Broken database reference in backup');
    return leftOut;
  } finally { copy.close(); }
}

// A private file gives the tar header a final length even when a task truncates its open file.
// Undefined when a task replaced the file with another type of entry after it was listed.
async function snapshotFile(path: string, output: string, ledger: boolean): Promise<number | undefined> {
  const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await source.stat();
    if (!stat.isFile()) return undefined;
    const sink = await open(output, 'wx', 0o600);
    try {
      let size = 0, complete = 0;
      const buffer = Buffer.allocUnsafe(64 * 1024);
      while (size < stat.size) {
        const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, stat.size - size), size);
        if (bytesRead === 0) break;
        const bytes = buffer.subarray(0, bytesRead);
        await sink.writeFile(bytes);
        const newline = ledger ? bytes.lastIndexOf(10) : -1;
        if (newline >= 0) complete = size + newline + 1;
        size += bytesRead;
      }
      if (ledger) await sink.truncate(complete);
      return ledger ? complete : size;
    } finally { await sink.close(); }
  } finally { await source.close(); }
}

export interface PayloadInfo { originalSize: number; manifestSha256: string; entryCount?: number }

export function createPayload(store: Store, scratch: string, portable: boolean, productVersion: string, info: PayloadInfo, backupId?: string): Readable {
  const database = join(scratch, 'abu.db');
  const runsDir = join(scratch, 'run-files');
  const leftOut = new Set(snapshotDatabase(store, database, portable, runsDir));
  const members: Member[] = [];
  const skipped: Skipped[] = [];
  async function* member(path: string, absolute: string, optional = false): AsyncGenerator<Buffer> {
    if (!allowedMember(path)) throw new Error('Unsupported backup path: ' + path);
    if (leftOut.has(path)) return;
    const pinned = join(runsDir, path);
    const runFile = /^conversations\/[^/]+\/(?:run-state\.json(?:\.[^/]+\.tmp)?$|runs(?:\/|$))/.test(path);
    if (runFile || (!existsSync(absolute) && existsSync(pinned))) absolute = pinned;
    const stat = optional || runFile ? lstatSync(absolute, { throwIfNoEntry: false }) : lstatSync(absolute);
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      // A task's links are saved as written, wherever they point; the daemon never follows them.
      let target: string;
      try { target = readlinkSync(absolute); } catch (error) {
        // EINVAL: a task replaced the link with another type of entry after lstat saw it.
        if (inTaskFolder(path) && error instanceof Error && 'code' in error && error.code === 'EINVAL') return;
        throw error;
      }
      if (!inTaskFolder(path)) {
        checkLink(path, target);
        verifyResolvedLink(store.dataDir, path);
      }
      members.push({ path, type: 'SymbolicLink', size: 0, sha256: sha256(target), link: target });
      yield* tarMember({ path, type: 'SymbolicLink', size: 0, mode: 0o700, linkpath: target });
    } else if (stat.isDirectory()) {
      if (path === 'abu.db' || path === 'secrets/master.key') throw new Error('Expected a regular backup file: ' + path);
      const dir = await open(absolute, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
      try {
        const parent = process.platform === 'linux' ? '/proc/self/fd/' + dir.fd : absolute;
        members.push({ path, type: 'Directory', size: 0, sha256: sha256('') });
        yield* tarMember({ path, type: 'Directory', size: 0, mode: 0o700 });
        const names = new Set(readdirSync(parent));
        if (!runFile && existsSync(pinned)) for (const child of readdirSync(pinned)) names.add(child);
        for (const child of Array.from(names).sort()) {
          const childPath = path + '/' + child;
          try { yield* member(childPath, join(parent, child)); }
          catch (error) {
            // Inside a task folder, a task removed the entry or replaced it with another type after
            // the directory was listed. Elsewhere only an entry that is gone is skipped, so a link
            // that points nowhere fails the backup.
            if (inTaskFolder(childPath) ? isChangedEntry(error) : isMissing(error) && !lstatSync(join(parent, child), { throwIfNoEntry: false })) continue;
            backupReadFailure(store, childPath, error);
          }
        }
      } finally { await dir.close(); }
    } else if (stat.isFile()) {
      const isCopy = path === 'abu.db';
      const copy = isCopy ? database : join(scratch, 'member');
      const ledger = portable && /^conversations\/[^/]+\/messages\.jsonl$/.test(path);
      const size = isCopy ? stat.size : await snapshotFile(absolute, copy, ledger);
      if (size === undefined) return;
      try {
        const digest = createHash('sha256');
        async function* contents() {
          for await (const bytes of createReadStream(copy)) {
            digest.update(bytes);
            yield bytes;
          }
        }
        yield* tarMember({ path, type: 'File', size, mode: stat.mode & 0o100 ? 0o700 : 0o600 }, contents());
        members.push({ path, type: 'File', size, sha256: digest.digest('hex') });
        info.originalSize += size;
      } finally { rmSync(copy, { force: true }); }
    } else if (inTaskFolder(path)) skipped.push({ path, type: specialType(stat) });
    else throw new Error('Unsupported backup file: ' + path);
  }
  async function* archive() {
    for (const root of payloadRoots) yield* member(root, root === 'abu.db' ? database : join(store.dataDir, root), true);
    // Resolve the exact captured topology even if the live workspace has since changed.
    const links = members.filter(m => m.type === 'SymbolicLink' && !inTaskFolder(m.path));
    if (links.length) {
      const tree = join(scratch, 'link-check');
      for (const m of members) {
        const dest = join(tree, m.path);
        mkdirSync(dirname(dest), { recursive: true });
        if (m.type === 'Directory') mkdirSync(dest);
        else if (m.type === 'File') writeFileSync(dest, '', { flag: 'wx' });
      }
      for (const m of links) symlinkSync(m.link!, join(tree, m.path));
      for (const m of links) {
        try { verifyResolvedLink(tree, m.path); }
        catch (error) { backupReadFailure(store, m.path, error); }
      }
    }
    const manifest = Buffer.from(JSON.stringify({ backupId, productVersion, schemaVersion: SCHEMA_VERSION, members, skipped }));
    info.entryCount = members.length + 1;
    info.originalSize += info.entryCount * entryOverhead + manifest.length;
    info.manifestSha256 = sha256(manifest);
    yield* tarMember({ path: 'manifest.json', type: 'File', size: manifest.length, mode: 0o600 }, [manifest]);
    yield* new Pack().end();
  }
  return Readable.from(archive(), { objectMode: false });
}

export function backupEstimate(store: Store): number {
  // One output archive, one consistent SQLite snapshot and at most one mutable file being captured.
  return 2 * dataSize(store) + 64 * 1024;
}

export function createBackup(store: Store, kind: BackupKind, options: BackupOptions = {}): Promise<BackupRecord> {
  return withBackupOperation(store, () => writeBackup(store, kind, options));
}

async function writeBackup(store: Store, kind: BackupKind, options: BackupOptions): Promise<BackupRecord> {
  const recipient = getSetting(store, 'backupRecipient'), identityFile = getSetting(store, 'backupIdentityFile');
  if (!recipient || !identityFile) throw new RpcFailure(RpcErrorCode.invalidParams, '请先设置备份密码');
  const serverId = store.db.prepare('SELECT endpoint_id FROM server_identity WHERE id=1').get()?.endpoint_id;
  if (typeof serverId !== 'string' || !serverId) throw new Error('Missing server identity');
  await grantTaskFolders(store.dataDir);
  requireSpace((options.availableBytes ?? diskAvailable)(store.dataDir), backupEstimate(store));
  const id = randomUUID(), createdAt = store.now();
  const path = backupPath(store, kind, id);
  const area = join(store.dataDir, 'backups', kind === 'auto' ? 'auto' : 'staging');
  mkdirSync(area, { recursive: true, mode: 0o700 });
  const building = join(store.dataDir, 'restore-staging');
  mkdirSync(building, { recursive: true, mode: 0o700 });
  const scratch = mkdtempSync(join(building, '.creating-'));
  try {
    writeFileSync(join(scratch, stagingMarker), '', { mode: 0o600 });
    const pending = join(scratch, 'archive');
    const info: PayloadInfo = { originalSize: 0, manifestSha256: '' };
    const { Encrypter } = await import('age-encryption');
    const encrypt = new Encrypter();
    encrypt.addRecipient(recipient);
    const input = createPayload(store, scratch, true, options.productVersion ?? version, info, id);
    const writeEncrypted = async (stream: AsyncIterable<Buffer>) => {
      const encrypted = await encrypt.encrypt(Readable.toWeb(Readable.from(stream, { objectMode: false })) as ReadableStream<Uint8Array>);
      await pipeline(Readable.fromWeb(encrypted as NodeReadableStream<Uint8Array>), createWriteStream(join(scratch, 'payload.age'), { flags: 'wx', mode: 0o600 }));
    };
    await pipeline(input, createGzip(), writeEncrypted);
    writeFileSync(join(scratch, 'format.json'), JSON.stringify({
      version: 2, backupId: id, createdAt, serverId, originalSize: info.originalSize, entryCount: info.entryCount,
    }), { mode: 0o600 });
    writeFileSync(join(scratch, 'identity.age'), Buffer.from(identityFile, 'base64'), { mode: 0o600 });
    const archive = createTar({ cwd: scratch, portable: true, noMtime: true, strict: true }, [...outerMembers]);
    await pipeline(Readable.fromWeb(archive as NodeReadableStream<Uint8Array>),
      createWriteStream(pending, { flags: 'wx', mode: 0o600, flush: true }));
    const size = statSync(pending).size, digest = await hashFile(pending);
    renameSync(pending, path);
    const dirFd = openSync(area, 'r');
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    let recorded: BackupRecord | undefined;
    try {
      store.transaction(() => {
        // The seven automatic backups kept and the one the computer copies are chosen by this
        // number, which grows across removed backups and a clock set back.
        const sequence = Number(getSetting(store, 'backupSequence') ?? 0) + 1;
        setSetting(store, 'backupSequence', String(sequence));
        const completedAt = store.now();
        store.db.prepare(`INSERT INTO backups(id,kind,path,bytes,file_sha256,manifest_sha256,created_at,completed_at,sequence,device_id)
          VALUES(?,?,?,?,?,?,?,?,?,?)`)
          .run(id, kind, path, size, digest, info.manifestSha256, createdAt, completedAt, sequence, options.deviceId ?? null);
        measureBackupUsage(store, kind === 'auto' ? 'auto' : 'staging');
        const result = { id, kind, path, size, sha256: digest, createdAt, sequence };
        options.onRecorded?.(result, completedAt);
        recorded = result;
      });
    } finally { if (!recorded && existsSync(path)) rmSync(path); }
    return recorded!;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
