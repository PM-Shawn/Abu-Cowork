import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { libraryCategory, MAX_LIBRARY_FILE_BYTES, methods } from '@abu/protocol';
import type { z } from 'zod';
import { compareHlc, createHlc, type Hlc } from '../../../src/core/cloud/hlc';
import { formatMemoryIndex, MAX_MEMORY_FILES, MEMORY_INDEX_FILENAME, parseBoolField, parseMemoryFile, recordMemoryAccess } from '../../../src/core/memdir/types';
import type { EventLog } from '../link/events';
import type { TransferRegistry } from '../link/transfers';
import type { Store } from '../store/store';
import type { DaemonParams } from '../worker/daemonChannel';
import { memoryTarget, validMemoryFilename } from '../../../sidecar/src/memoryTarget';
import { clockAheadReason } from './clockAhead';

type FileOffer = Pick<z.output<typeof methods['library.files.put']['params']>, 'path' | 'sha256' | 'size'>;
type PullResult = z.output<typeof methods['library.pull']['result']>;
type Change = z.output<typeof methods['library.push']['params']>['changes'][number];
type InitialFile = FileOffer & { transferId: string };
interface UploadReceipt extends FileOffer {
  hlc: Hlc;
  status: 'applied' | 'unchanged';
}

interface Entry {
  path: string;
  sha256: string | null;
  size: number;
  hlc: string;
  deleted: number;
}

function clientFailure(reason: string) {
  return { status: 'failed' as const, reason };
}

function digestFile(file: string): { hash: string; size: number } | undefined {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    let size = 0;
    for (let count = readSync(fd, buffer); count > 0; count = readSync(fd, buffer)) {
      size += count;
      if (size > MAX_LIBRARY_FILE_BYTES) return;
      hash.update(buffer.subarray(0, count));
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
  const receipt = store.db.prepare('SELECT value FROM settings WHERE key = ? AND updated_by_device_id = ?');
  const saveReceipt = store.db.prepare('INSERT INTO settings (key, value, updated_at, updated_by_device_id) VALUES (?, ?, ?, ?)');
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
      .filter(entry => entry.isFile() && !entry.name.startsWith('.abu-sync-') && entry.name.endsWith('.md') && entry.name !== MEMORY_INDEX_FILENAME)
      .slice(0, MAX_MEMORY_FILES);
    const headers = files.flatMap(({ name: filename }) => {
      const file = localPath(`${directory}/${filename}`);
      const fields = parseMemoryFile(readFileSync(file, 'utf8'))?.fields;
      return fields ? [{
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
        if (st.size > MAX_LIBRARY_FILE_BYTES) {
          prior.delete(path);
          continue;
        }
        const previous = hashes.get(path);
        const current = previous && previous.ino === st.ino && previous.size === st.size
          && previous.ctime === st.ctimeMs && previous.mtime === st.mtimeMs
          ? previous : digestFile(file);
        if (!current) {
          prior.delete(path);
          continue;
        }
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

  function memoryFile(key: string | null, paths: Set<string>, path: string) {
    const home = dirname(root);
    const file = join(root, path);
    const index = join(dirname(file), MEMORY_INDEX_FILENAME);
    if (paths.has(path) || !validMemoryFilename(posix.basename(path)) || libraryCategory(path) !== 'memory'
      || posix.normalize(path) !== path || !memoryTarget(home, key, file) || !memoryTarget(home, key, index)) {
      throw new Error('Invalid memory path');
    }
    paths.add(path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && stat.size > MAX_LIBRARY_FILE_BYTES) throw new Error('Memory file is too large');
    return { file, stat };
  }

  function commitMemory(key: string | null, { changes }: DaemonParams<'memory.commit'>) {
    const paths = new Set<string>();
    const batch = changes.map(({ path, content, sha256 }) => {
      if (content === null && sha256 === null) throw new Error('Invalid memory path');
      const { file, stat } = memoryFile(key, paths, path);
      const size = content === null ? 0 : Buffer.byteLength(content);
      if (size > MAX_LIBRARY_FILE_BYTES) throw new Error('Memory file is too large');
      const current = stat ? digestFile(file) : null;
      if (current === undefined) throw new Error('Memory file is too large');
      return { path, file, content, size, sha256, current };
    });
    const modified = new Map<string, string>();
    const register = (path: string, hash: string | null, size: number) => {
      record(path, hash, size, localClock.tick(), null);
      hashes.delete(path);
      modified.set(posix.dirname(path), path);
    };
    for (const { path, current } of batch) {
      const prior = get.get(path) as unknown as Entry | undefined;
      if ((prior?.sha256 ?? null) !== (current?.hash ?? null)) {
        register(path, current?.hash ?? null, current?.size ?? 0);
      }
    }
    // Compare every file before changing any of them, including evictions and clears.
    const committed = batch.every(({ sha256, current }) => sha256 === (current?.hash ?? null));
    if (committed) {
      for (const { path, file, content, size } of batch) {
        if (content === null) continue;
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        register(path, saveMemory(file, content, size), size);
      }
      for (const { path, file, content } of batch) {
        if (content !== null) continue;
        rmSync(file);
        register(path, null, 0);
      }
    }
    for (const path of modified.values()) rebuildMemoryIndex(path);
    if (modified.size) notify();
    return { committed };
  }

  function saveMemory(file: string, content: string, size: number) {
    const folder = dirname(file);
    transfers.requireSpace(folder, size);
    const temporary = join(folder, `.abu-sync-${randomUUID()}`);
    try {
      writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
      renameSync(temporary, file);
    } finally {
      rmSync(temporary, { force: true });
    }
    return createHash('sha256').update(content).digest('hex');
  }

  function touchMemory(key: string | null, { paths }: DaemonParams<'memory.touch'>) {
    const seen = new Set<string>();
    const batch = paths.flatMap(path => {
      const { file, stat } = memoryFile(key, seen, path);
      if (!stat) return [];
      const raw = readFileSync(file, 'utf8');
      const parsed = parseMemoryFile(raw);
      if (!parsed) return [];
      const content = recordMemoryAccess(raw, parsed, store.now());
      const size = Buffer.byteLength(content);
      if (size > MAX_LIBRARY_FILE_BYTES) throw new Error('Memory file is too large');
      return [{ path, file, content, size }];
    });
    const modified = new Map<string, string>();
    for (const { path, file, content, size } of batch) {
      record(path, saveMemory(file, content, size), size, localClock.tick(), null);
      hashes.delete(path);
      modified.set(posix.dirname(path), path);
    }
    for (const path of modified.values()) rebuildMemoryIndex(path);
    if (modified.size) notify();
    return { ok: true as const };
  }

  return {
    scan, commitMemory, touchMemory,
    offer(deviceId: string, file: FileOffer & { clientRequestId?: string }) {
      if (!libraryCategory(file.path)) throw new Error('Path is outside the synced library');
      const transferId = transfers.offerUpload(deviceId, staging, file, file.clientRequestId);
      return {
        transferId, kind: 'upload' as const, offset: transfers.uploadOffset(transferId),
      };
    },
    apply(deviceId: string, change: Change | InitialFile) {
      if (!libraryCategory(change.path)) return clientFailure('invalidLibraryPath');
      if ('hlc' in change && change.hlc.deviceId !== deviceId) return clientFailure('invalidClockOwner');
      const ahead = 'hlc' in change ? clockAheadReason(change.hlc, store.now()) : undefined;
      if (ahead) return clientFailure(ahead);
      const key = 'transferId' in change ? 'library:receipt:' + change.transferId : undefined;
      if (key && 'transferId' in change) {
        const saved = receipt.get(key, deviceId);
        if (saved) {
          const value = JSON.parse(String(saved.value)) as UploadReceipt;
          if (value.path !== change.path || value.size !== change.size || value.sha256 !== change.sha256.toLowerCase()) {
            return clientFailure('unconfirmedUpload');
          }
          return { status: value.status };
        }
      }
      const deleted = 'deleted' in change && change.deleted;
      const staged = 'transferId' in change
        ? transfers.confirmedUpload(deviceId, change.transferId, change) : undefined;
      if (!deleted && !staged) return clientFailure('unconfirmedUpload');
      const prior = get.get(change.path) as unknown as Entry | undefined;
      const incoming = 'hlc' in change ? change.hlc : localClock.tick();
      const sameContent = !('hlc' in change) && prior?.sha256 === change.sha256.toLowerCase();
      const remember = (status: 'applied' | 'unchanged', hlc: Hlc) => {
        if (key && 'transferId' in change) {
          const value: UploadReceipt = { path: change.path, size: change.size, hlc, sha256: change.sha256.toLowerCase(), status };
          saveReceipt.run(key, JSON.stringify(value), store.now(), deviceId);
        }
        return { status };
      };
      if (prior && (sameContent || compareHlc(incoming, JSON.parse(prior.hlc) as Hlc) <= 0)) {
        return remember('unchanged', JSON.parse(prior.hlc) as Hlc);
      }
      const target = localPath(change.path);
      if (!('transferId' in change)) {
        rmSync(target, { force: true });
      } else {
        const temporary = join(dirname(target), `.abu-sync-${randomUUID()}`);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        try {
          if (!staged) throw new Error('Library upload was not staged');
          transfers.requireSpace(dirname(target), change.size);
          copyFileSync(staged, temporary);
          renameSync(temporary, target);
        } finally {
          rmSync(temporary, { force: true });
        }
      }
      const result = store.transaction(() => {
        const file = 'transferId' in change ? change : null;
        record(change.path, file?.sha256.toLowerCase() ?? null, file?.size ?? 0, incoming, deviceId);
        return remember('applied', incoming);
      });
      rebuildMemoryIndex(change.path);
      notify();
      return result;
    },
    pull(deviceId: string, after: Hlc | null): PullResult {
      const rows = since.all(after?.time ?? 0) as unknown as Entry[];
      const result: PullResult = { changes: [], cursor: cursor(), transfers: [] };
      let offered = false;
      try {
        for (const row of rows) {
          const hlc = JSON.parse(row.hlc) as Hlc;
          if (row.sha256 === null) {
            result.changes.push({ path: row.path, hlc, deleted: true });
            continue;
          }
          const source = localPath(row.path);
          const size = lstatSync(source).size;
          if (size > MAX_LIBRARY_FILE_BYTES) continue;
          mkdirSync(staging, { recursive: true, mode: 0o700 });
          transfers.requireSpace(staging, size);
          const snapshot = join(staging, randomUUID());
          const transferId = transfers.offerFileDownload(deviceId, snapshot);
          result.transfers.push({ transferId, kind: 'download', offset: 0 });
          copyFileSync(source, snapshot, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
          if (lstatSync(snapshot).size !== row.size) throw new Error('Library file changed during snapshot');
          result.changes.push({ path: row.path, hlc, deleted: false, sha256: row.sha256, size: row.size, transferId });
        }
        offered = true;
        return result;
      } finally {
        if (!offered) for (const { transferId } of result.transfers) transfers.cancelFileDownload(deviceId, transferId);
      }
    },
  };
}

export type Library = ReturnType<typeof createLibrary>;

export function libraryStagingDirectory(store: Store): string {
  return join(store.dataDir, 'library-transfers');
}
