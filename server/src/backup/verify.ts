import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { FileHandle } from 'node:fs/promises';
import {
  chmodSync, closeSync, constants, createReadStream, existsSync, fchmodSync, fsyncSync, mkdirSync, openSync, rmSync, symlinkSync, writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { addAbortSignal, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { createGunzip } from 'node:zlib';
import { Header, Parser, type ReadEntry } from 'tar';
import { taskFolderMode } from '../env/taskAccess';
import { addressLabelOf, unpackKey } from '../link/keys';
import { createSecretBox } from '../store/secrets';
import { migratedSchemaObjects, SCHEMA_VERSION, schemaObjects } from '../store/store';
import {
  allowedMember, backupFormat, backupManifest, checkLink, entryOverhead, entryType, inTaskFolder, outerMembers, payloadRoots, sha256,
  verifyResolvedLink,
  type Format, type Manifest, type Member,
} from './format';

type VerificationReason = 'Invalid backup archive' | 'Backup archive SHA-256 mismatch'
  | 'Unsupported database schema version' | 'Database integrity_check failed';

/** The diagnostic may contain a private path. Only the fixed reason goes to the desktop. */
export class BackupVerificationError extends Error {
  readonly reason: VerificationReason;

  constructor(message: string, reason: VerificationReason = 'Invalid backup archive') {
    super(message);
    this.reason = reason;
  }
}

// The parser delivers bytes only to the current member. Its drain signal propagates the
// decryptor's backpressure all the way to the encrypted archive on disk.
async function visitArchive(source: Readable, visit: (entry: ReadEntry) => void, gzip = false, signal?: AbortSignal, observe?: (bytes: Buffer) => void): Promise<void> {
  let eof = false;
  const parser = new Parser({ strict: true, onReadEntry: visit });
  parser.on('ignoredEntry', () => { throw new BackupVerificationError('Unsupported tar member'); });
  parser.on('eof', () => { eof = true; });
  const consume = async (chunks: AsyncIterable<Buffer>) => {
    let first: Buffer | undefined = Buffer.alloc(0);
    // Let pipeline propagate the parser's error before disposing of the inflater.
    const iterator = chunks instanceof Readable ? chunks.iterator({ destroyOnReturn: false }) : chunks;
    for await (let bytes of iterator) {
      observe?.(bytes);
      if (first) {
        bytes = first.length ? Buffer.concat([first, bytes]) : bytes;
        if (bytes.length < 512) { first = bytes; continue; }
        if (!new Header(bytes).cksumValid) throw new BackupVerificationError('Invalid tar header');
        first = undefined;
      }
      if (!parser.write(bytes)) await once(parser, 'drain', { signal });
    }
    const done = once(parser, 'end', { signal });
    parser.end();
    await done;
  };
  if (gzip) await pipeline(source, createGunzip(), consume, { signal });
  else await consume(source);
  if (!eof) throw new BackupVerificationError('Truncated tar archive');
}

function metadata(entry: ReadEntry, limit: number, consume: (bytes: Buffer) => void): void {
  if (entry.type !== 'File' || entry.size > limit) throw new BackupVerificationError('Invalid archive metadata: ' + entry.path);
  const chunks: Buffer[] = [];
  entry.on('data', chunk => chunks.push(chunk));
  entry.on('end', () => consume(Buffer.concat(chunks)));
  entry.resume();
}

function checkDatabase(staging: string, schemaVersion: number, portable: boolean): void {
  if (schemaVersion > SCHEMA_VERSION) {
    throw new BackupVerificationError('Unsupported database schema version: ' + schemaVersion, 'Unsupported database schema version');
  }
  const invalidDatabase = (message: string) => new BackupVerificationError(message, 'Database integrity_check failed');
  const db = new DatabaseSync(join(staging, 'abu.db'), { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    if (db.prepare('PRAGMA user_version').get()?.user_version !== schemaVersion) throw invalidDatabase('Database schema version mismatch');
    const rows = db.prepare('PRAGMA integrity_check').all();
    if (rows.length !== 1 || rows[0].integrity_check !== 'ok') throw invalidDatabase('Database integrity_check failed');
    // Only the triggers and views the migrations of this schema version create.
    if (JSON.stringify(schemaObjects(db)) !== JSON.stringify(migratedSchemaObjects(schemaVersion))) throw invalidDatabase('Unexpected database schema object');
    if (db.prepare('PRAGMA foreign_key_check').get()) throw invalidDatabase('Broken database reference in backup');
    if (portable) {
      for (const name of ['server_identity', 'pairing_codes', 'push_registrations', 'events', 'gate_operations', 'request_results', 'backups']) {
        if (db.prepare('SELECT 1 FROM ' + name + ' LIMIT 1').get()) throw invalidDatabase('Unexpected server-local backup data: ' + name);
      }
      if (db.prepare("SELECT 1 FROM secrets WHERE kind IN ('endpointKey','pairPassword')").get()) throw invalidDatabase('Unexpected server identity in backup');
      const address = db.prepare("SELECT a.address_label, s.id FROM backup_server_address a JOIN secrets s ON a.address_key_ref=s.id WHERE a.id=1 AND s.kind='addressKey'").get();
      if (!address) throw invalidDatabase('Missing backup address key');
      const key = unpackKey(createSecretBox(db, staging, () => 0).get(String(address.id)));
      if (addressLabelOf(key.publicKey) !== address.address_label) throw invalidDatabase('Backup address key mismatch');
    } else if (!db.prepare('SELECT address_key_ref FROM server_identity WHERE id=1').get()) throw invalidDatabase('Missing server identity');
  } finally { db.close(); }
}

export async function unpackPayload(input: Readable, staging: string, maxSize: number, portable = true, entryCount?: number): Promise<Manifest> {
  const found = new Map<string, Member>();
  const links: Member[] = [];
  let manifest: Manifest | undefined, fd: number | undefined, total = 0, count = 0;
  try {
    await visitArchive(input, entry => {
      if (manifest) throw new BackupVerificationError('Backup manifest must be last');
      if (++count > (entryCount ?? Math.floor(maxSize / entryOverhead))) throw new BackupVerificationError('Backup exceeds its entry count');
      if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new BackupVerificationError('Invalid member size');
      total += entryOverhead + entry.size;
      if (!Number.isSafeInteger(total) || total > maxSize) throw new BackupVerificationError('Backup exceeds its declared size');
      if (entry.path === 'manifest.json') {
        metadata(entry, 128 * 1024 * 1024, bytes => { manifest = backupManifest.parse(JSON.parse(bytes.toString())); });
        return;
      }
      const path = entry.path.replace(/\/$/, '');
      if (!allowedMember(path) || found.has(path)) throw new BackupVerificationError('Invalid or duplicate backup member: ' + path);
      const type = entryType(entry);
      if (!payloadRoots.some(root => root === path) && found.get(dirname(path))?.type !== 'Directory') throw new BackupVerificationError('Missing backup parent directory');
      const m: Member = { path, type, size: entry.size, sha256: sha256('') };
      found.set(path, m);
      if (type !== 'File' && entry.size !== 0) throw new BackupVerificationError('Invalid member size');
      const target = join(staging, path);
      const taskFolder = inTaskFolder(path, true);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      if (type === 'Directory') {
        mkdirSync(target, { mode: 0o700 });
        if (taskFolder) chmodSync(target, taskFolderMode('Directory', false));
      } else if (type === 'SymbolicLink') {
        if (!entry.linkpath) throw new BackupVerificationError('Unsupported backup symbolic link: ' + path);
        if (!taskFolder) checkLink(path, entry.linkpath);
        m.link = entry.linkpath;
        m.sha256 = sha256(m.link);
        links.push(m);
      } else {
        const digest = createHash('sha256');
        const executable = path !== 'secrets/master.key' && ((entry.mode ?? 0) & 0o100) !== 0;
        fd = openSync(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, executable ? 0o700 : 0o600);
        if (taskFolder) fchmodSync(fd, taskFolderMode('File', executable));
        entry.on('data', (chunk: Buffer) => {
          let offset = 0;
          while (offset < chunk.length) offset += writeSync(fd!, chunk, offset);
          digest.update(chunk);
        });
        entry.on('end', () => { fsyncSync(fd!); closeSync(fd!); fd = undefined; m.sha256 = digest.digest('hex'); });
      }
      entry.resume();
    }, true);
    if (!manifest || manifest.members.length !== found.size) throw new BackupVerificationError('Incomplete backup manifest');
    if (portable && total !== maxSize) throw new BackupVerificationError('Backup original size mismatch');
    if (entryCount !== undefined && count !== entryCount) throw new BackupVerificationError('Backup entry count mismatch');
    for (const [index, m] of Array.from(found.values()).entries()) {
      const expected = manifest.members[index];
      if (expected.path !== m.path || expected.type !== m.type || expected.size !== m.size || expected.sha256 !== m.sha256 || expected.link !== m.link)
        throw new BackupVerificationError('Backup manifest SHA-256 or member mismatch: ' + m.path, 'Backup archive SHA-256 mismatch');
    }
    if (found.get('abu.db')?.type !== 'File' || found.get('secrets/master.key')?.size !== 32) throw new BackupVerificationError('Missing backup database or master key');
    checkDatabase(staging, manifest.schemaVersion, portable);
    for (const link of links) symlinkSync(link.link!, join(staging, link.path));
    for (const link of links) if (!inTaskFolder(link.path)) verifyResolvedLink(staging, link.path);
    return manifest;
  } finally { if (fd !== undefined) closeSync(fd); }
}

export async function verifyBackup(file: string | FileHandle, identity: string, staging: string, checkFormat?: (format: Format) => void) {
  mkdirSync(staging, { mode: 0o700 });
  let valid = false;
  const input = typeof file === 'string' ? createReadStream(file) : file.createReadStream({ start: 0, autoClose: false });
  try {
    let format: Format | undefined, count = 0;
    const { Decrypter } = await import('age-encryption');
    const decrypt = new Decrypter();
    decrypt.addIdentity(identity);
    const controller = new AbortController();
    const digest = createHash('sha256');
    const offered = Promise.withResolvers<ReadEntry | undefined>();
    const outerEntry = (entry: ReadEntry) => {
      if (entry.path !== outerMembers[count++] || entry.type !== 'File') throw new BackupVerificationError('Invalid backup member order');
      switch (entry.path) {
        case 'format.json':
          metadata(entry, 16_384, bytes => {
            format = backupFormat.parse(JSON.parse(bytes.toString()));
            checkFormat?.(format);
          });
          break;
        case 'identity.age':
          if (entry.size > 16_384) throw new BackupVerificationError('Invalid encrypted backup identity');
          entry.resume();
          break;
        case 'payload.age': offered.resolve(entry); break;
      }
    };
    const parse = async () => {
      try { await visitArchive(input, outerEntry, false, controller.signal, bytes => digest.update(bytes)); }
      finally { offered.resolve(undefined); }
    };
    const unpack = async () => {
      const entry = await offered.promise;
      if (!entry || !format) throw new BackupVerificationError('Missing encrypted backup payload');
      const encrypted = addAbortSignal(controller.signal, Readable.from(entry, { objectMode: false }));
      try {
        const plain = await decrypt.decrypt(Readable.toWeb(encrypted) as ReadableStream<Uint8Array>);
        return await unpackPayload(Readable.fromWeb(plain as NodeReadableStream<Uint8Array>), staging, format.originalSize, true, format.entryCount);
      } finally { encrypted.destroy(); entry.resume(); }
    };
    const work = [parse(), unpack()] as const;
    try {
      const [, manifest] = await Promise.all(work);
      if (count !== 3 || !format) throw new BackupVerificationError('Incomplete backup');
      if (manifest.backupId !== format.backupId) throw new BackupVerificationError('Backup identifier mismatch');
      valid = true;
      return { format, manifest, sha256: digest.digest('hex') };
    } finally { controller.abort(); input.destroy(); await Promise.allSettled(work); }
  } finally {
    input.destroy();
    if (!valid && existsSync(staging)) rmSync(staging, { recursive: true, force: true });
  }
}
