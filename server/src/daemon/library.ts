import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { methods } from '@abu/protocol';
import type { z } from 'zod';
import { compareHlc, createHlc, type Hlc } from '../../../src/core/cloud/hlc';
import { formatMemoryIndex, MAX_MEMORY_FILES, MEMORY_INDEX_FILENAME, parseBoolField, parseFrontmatter } from '../../../src/core/memdir/types';
import type { EventLog } from '../link/events';
import type { TransferRegistry } from '../link/transfers';
import type { Store } from '../store/store';

type FileOffer = Pick<z.output<typeof methods['library.files.put']['params']>, 'path' | 'sha256' | 'size'>;
type PullResult = z.output<typeof methods['library.pull']['result']>;
type Change = z.output<typeof methods['library.push']['params']>['changes'][number];
type InitialFile = FileOffer & { transferId: string };

interface Entry {
  path: string;
  sha256: string | null;
  size: number;
  hlc: string;
  deleted: number;
}

export function libraryCategory(path: string): 'memory' | 'skills' | 'agents' | undefined {
  const parts = path.split('/');
  if (parts.some(part => !part || /[\\:\0]|[. ]$/u.test(part)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) return;
  const category = parts[0] === 'projects' && parts.length >= 4 ? parts[2] : parts[0];
  if (parts.length < 2 || (parts[0] === 'projects' && category === 'agents')) return;
  if (category === 'memory' && parts.at(-1)?.toUpperCase() !== 'MEMORY.MD') return category;
  if (category === 'skills' || category === 'agents') return category;
}

function clientFailure(reason: string) {
  return { status: 'failed' as const, reason };
}

function digestFile(file: string): { hash: string; size: number } {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    let size = 0;
    for (let count = readSync(fd, buffer); count > 0; count = readSync(fd, buffer)) {
      hash.update(buffer.subarray(0, count));
      size += count;
    }
    return { hash: hash.digest('hex'), size };
  } finally {
    closeSync(fd);
  }
}

export function createLibrary(store: Store, transfers: TransferRegistry, publish: EventLog['publishEvent']) {
  const root = join(store.dataDir, 'home', '.abu');
  const staging = libraryStagingDirectory(store);
  const hashes = new Map<string, { ctime: number; mtime: number; size: number; ino: number; hash: string }>();
  const localClock = createHlc('server', store.now);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const get = store.db.prepare('SELECT path, sha256, size, hlc, deleted FROM library_entries WHERE path = ?');
  const all = store.db.prepare('SELECT path, sha256, size, hlc, deleted FROM library_entries ORDER BY change_cursor');
  const since = store.db.prepare('SELECT path, sha256, size, hlc, deleted FROM library_entries WHERE change_cursor > ? ORDER BY change_cursor');
  const latest = store.db.prepare('SELECT MAX(change_cursor) AS cursor FROM library_entries');
  const write = store.db.prepare(`
    INSERT INTO library_entries (path, sha256, size, hlc, change_cursor, deleted, updated_by_device_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (path) DO UPDATE SET sha256 = excluded.sha256, size = excluded.size, hlc = excluded.hlc,
      change_cursor = excluded.change_cursor, deleted = excluded.deleted, updated_by_device_id = excluded.updated_by_device_id
  `);
  for (const entry of all.all() as unknown as Entry[]) localClock.observe(JSON.parse(entry.hlc) as Hlc);

  function localPath(path: string): string {
    let current = root;
    for (const part of path.split('/')) {
      current = join(current, part);
      if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error('Library paths cannot traverse symbolic links');
      }
    }
    return current;
  }

  function position(): number {
    return (latest.get() as { cursor: number | null }).cursor ?? 0;
  }

  function cursor(): Hlc | null {
    const time = position();
    return time === 0 ? null : { time, counter: 0, deviceId: 'server' };
  }

  function record(path: string, sha256: string | null, size: number, hlc: Hlc, deviceId: string | null) {
    localClock.observe(hlc);
    write.run(path, sha256, size, JSON.stringify(hlc), Math.max(store.now(), position() + 1), Number(sha256 === null), deviceId);
  }

  function notify() {
    const changed = cursor();
    if (changed) publish('library.changed', null, { cursor: changed });
  }

  function rebuildMemoryIndex(path: string) {
    if (libraryCategory(path) !== 'memory') return;
    const directory = posix.dirname(path);
    const folder = localPath(directory);
    if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return;
    const files = readdirSync(folder, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.md') && entry.name !== MEMORY_INDEX_FILENAME)
      .slice(0, MAX_MEMORY_FILES);
    const headers = files.flatMap(({ name: filename }) => {
      const file = localPath(`${directory}/${filename}`);
      const fields = parseFrontmatter(readFileSync(file, 'utf8').slice(0, 1024));
      return fields.name ? [{
        filename, description: fields.description || fields.name, private: parseBoolField(fields.private),
        updated: Number(fields.updated) || lstatSync(file).mtimeMs,
      }] : [];
    }).sort((a, b) => b.updated - a.updated);
    const temporary = join(folder, `.abu-sync-${randomUUID()}`);
    try {
      writeFileSync(temporary, formatMemoryIndex(headers), { mode: 0o600, flag: 'wx' });
      renameSync(temporary, join(folder, MEMORY_INDEX_FILENAME));
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  function scan() {
    transfers.sweep();
    const prior = new Map((all.all() as unknown as Entry[]).map(entry => [entry.path, entry]));
    const seen = new Set<string>();
    let changed = false;
    function walk(prefix: string) {
      const directory = join(root, prefix);
      if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
      for (const child of readdirSync(directory, { withFileTypes: true })) {
        if (child.name.startsWith('.abu-sync-')) continue;
        const path = `${prefix}/${child.name}`;
        if (child.isDirectory()) walk(path);
        if (!child.isFile() || !libraryCategory(path)) continue;
        const file = join(root, path);
        const st = lstatSync(file, { throwIfNoEntry: false });
        if (!st?.isFile()) continue;
        const previous = hashes.get(path);
        const current = previous && previous.ino === st.ino && previous.size === st.size
          && previous.ctime === st.ctimeMs && previous.mtime === st.mtimeMs
          ? previous : digestFile(file);
        hashes.set(path, { ctime: st.ctimeMs, mtime: st.mtimeMs, size: current.size, ino: st.ino, hash: current.hash });
        seen.add(path);
        if (prior.get(path)?.sha256 !== current.hash) {
          record(path, current.hash, current.size, localClock.tick(), null);
          changed = true;
        }
        prior.delete(path);
      }
    }
    for (const category of ['memory', 'skills', 'agents']) walk(category);
    const projects = join(root, 'projects');
    if (lstatSync(projects, { throwIfNoEntry: false })?.isDirectory()) {
      for (const project of readdirSync(projects, { withFileTypes: true })) {
        if (!project.isDirectory()) continue;
        for (const category of ['memory', 'skills']) walk(`projects/${project.name}/${category}`);
      }
    }
    for (const entry of prior.values()) {
      if (entry.deleted) continue;
      record(entry.path, null, 0, localClock.tick(), null);
      changed = true;
    }
    for (const path of hashes.keys()) if (!seen.has(path)) hashes.delete(path);
    if (changed) notify();
  }

  return {
    scan,
    offer(deviceId: string, file: FileOffer) {
      if (!libraryCategory(file.path)) throw new Error('Path is outside the synced library');
      return {
        transferId: transfers.offerUpload(deviceId, staging, file),
        kind: 'upload' as const, offset: 0,
      };
    },
    apply(deviceId: string, change: Change | InitialFile) {
      if (!libraryCategory(change.path)) return clientFailure('invalidLibraryPath');
      if ('hlc' in change && change.hlc.deviceId !== deviceId) return clientFailure('invalidClockOwner');
      const deleted = 'deleted' in change && change.deleted;
      const staged = 'transferId' in change
        ? transfers.confirmedUpload(deviceId, change.transferId, change) : undefined;
      if (!deleted && !staged) return clientFailure('unconfirmedUpload');
      const prior = get.get(change.path) as unknown as Entry | undefined;
      if (!('hlc' in change) && prior?.sha256 === change.sha256.toLowerCase()) return { status: 'unchanged' as const };
      const incoming = 'hlc' in change ? change.hlc : localClock.tick();
      if (prior && compareHlc(incoming, JSON.parse(prior.hlc) as Hlc) <= 0) return { status: 'unchanged' as const };
      const target = localPath(change.path);
      if (!('transferId' in change)) {
        rmSync(target, { force: true });
        record(change.path, null, 0, incoming, deviceId);
      } else {
        const temporary = join(dirname(target), `.abu-sync-${randomUUID()}`);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        try {
          if (!staged) throw new Error('Library upload was not staged');
          copyFileSync(staged, temporary);
          renameSync(temporary, target);
        } finally {
          rmSync(temporary, { force: true });
        }
        record(change.path, change.sha256.toLowerCase(), change.size, incoming, deviceId);
      }
      rebuildMemoryIndex(change.path);
      notify();
      return { status: 'applied' as const };
    },
    pull(deviceId: string, after: Hlc | null): PullResult {
      const rows = since.all(after?.time ?? 0) as unknown as Entry[];
      const result: PullResult = { changes: [], cursor: cursor(), transfers: [] };
      for (const row of rows) {
        const hlc = JSON.parse(row.hlc) as Hlc;
        if (row.sha256 === null) {
          result.changes.push({ path: row.path, hlc, deleted: true });
        } else {
          mkdirSync(staging, { recursive: true, mode: 0o700 });
          const snapshot = join(staging, randomUUID());
          copyFileSync(localPath(row.path), snapshot, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
          const transferId = transfers.offerFileDownload(deviceId, snapshot);
          result.transfers.push({ transferId, kind: 'download', offset: 0 });
          result.changes.push({ path: row.path, hlc, deleted: false, sha256: row.sha256, size: row.size, transferId });
        }
      }
      return result;
    },
  };
}

export type Library = ReturnType<typeof createLibrary>;

export function libraryStagingDirectory(store: Store): string {
  return join(store.dataDir, 'library-transfers');
}
