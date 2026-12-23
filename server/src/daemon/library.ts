import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { libraryCategory, MAX_LIBRARY_FILE_BYTES, methods } from '@abu/protocol';
import { daemonMethods } from '@abu/protocol/worker';
import type { z } from 'zod';
import { compareHlc, createHlc, type Hlc } from '../../../src/core/cloud/hlc';
import { createProjectHost } from '../../../electron/projectHost.cjs';
import { makePrivate } from '../../../electron/privateMemory.cjs';
import { projectKey } from '@/core/memdir/projectKey';
import { sanitizePath } from '@/core/memdir/legacyProjectKey';
import { isPrivateFilename, memoryHash, memoryIdentity, memorySyncHash, privateContent, privateFilename } from '@/core/memdir/privateMemory';
import { createLibraryCommits, type CommitOwner } from './libraryCommits';
import { createLibraryProjects } from './libraryProjects';
import { formatMemoryIndex, isMemoryType, MAX_MEMORY_FILES, MEMORY_INDEX_FILENAME, recordMemoryAccess } from '@/core/memdir/types';
import { parseMemoryEntry } from '@/core/memdir/memoryEntry';
import { getSetting, setSetting } from '../store/settings';
import type { EventLog } from '../link/events';
import type { TransferRegistry } from '../link/transfers';
import type { Store } from '../store/store';
import type { DaemonParams } from '../worker/daemonChannel';
import { memoryTarget, validMemoryFilename } from '../../../sidecar/src/memoryTarget';
import { clockAheadReason } from './clockAhead';

type FileOffer = Pick<z.output<typeof methods['library.files.put']['params']>, 'path' | 'sha256' | 'size'>;
type PullResult = z.output<typeof methods['library.pull']['result']>;
type Change = z.output<typeof methods['library.push']['params']>['changes'][number];
type InitialFile = NonNullable<z.output<typeof methods['migration.apply']['params']>['memory']>[number];
type Origin = NonNullable<InitialFile['origin']>;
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

function isLegacyProjectFile(path: string) {
  return /^projects\/[a-zA-Z0-9-]+\//.test(path);
}

function readEntry(bytes: Buffer) {
  if (!isUtf8(bytes)) return;
  const entry = parseMemoryEntry(bytes.toString('utf8'));
  if (entry.status === 'present') return entry;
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
  const forget = store.db.prepare('DELETE FROM library_entries WHERE path = ?');
  const projects = createLibraryProjects(store);
  const copied = new Map<string, Origin>();
  const isNote = (path: string) => libraryCategory(path) === 'memory' && validMemoryFilename(posix.basename(path));
  function observedVersion(path: string, sha256: string) {
    const fd = openSync(localPath(path), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const bytes = readFileSync(fd);
      if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('Memory changed during scan');
      const entry = readEntry(bytes);
      return entry ? { sha256, syncHash: memorySyncHash(entry), created: entry.fields.created } : { sha256 };
    } finally { closeSync(fd); }
  }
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

  let modelEpoch = position();
  const updateAccess = store.db.prepare('UPDATE library_entries SET sha256 = ?, size = ? WHERE path = ? AND deleted = 0');
  function record(path: string, sha256: string | null, size: number, hlc: Hlc, deviceId: string | null, touch = false) {
    if (touch && sha256 && updateAccess.run(sha256, size, path).changes) {
      projects.observe(path, observedVersion(path, sha256));
      return;
    }
    localClock.observe(hlc);
    const next = Math.max(store.now(), position() + 1);
    write.run(path, sha256, size, JSON.stringify(hlc), next, Number(sha256 === null), deviceId);
    if (isNote(path)) projects.observe(path, sha256 ? observedVersion(path, sha256) : null);
    if (!touch && libraryCategory(path) === 'memory') modelEpoch = next;
  }

  const workspaces = new Map<string, string>();
  const entryAt = (path: string) => get.get(path) as unknown as Entry | undefined;
  const clockOf = (entry?: Entry): Hlc => entry ? JSON.parse(entry.hlc) : { time: 0, counter: 0, deviceId: 'server' };
  function matchesVersion(path: string, expected?: { sha256: string; hlc: Hlc }) {
    const prior = entryAt(path);
    return !!(expected && prior?.sha256 && compareHlc(expected.hlc, clockOf(prior)) === 0 &&
      (expected.sha256 === prior.sha256 || projects.matches(path, expected.sha256)) &&
      digestFile(localPath(path))?.hash === prior.sha256);
  }
  function retire(path: string, hlc: Hlc, device: string | null) {
    const prior = entryAt(path);
    const tombstone = { ...hlc, counter: hlc.counter + 1 };
    if (prior && compareHlc(tombstone, clockOf(prior)) <= 0) return;
    record(path, null, 0, tombstone, device);
  }

  const host = createProjectHost({
    home: dirname(root),
    verifyCopy(path, from) {
      const origin = projects.confirm(path);
      return origin && origin.folder === from.split('/')[1] && origin.filenameHash === memoryHash(posix.basename(from));
    },
    shouldCopy({ from, path }) {
      let original = entryAt(from);
      if (!original && libraryCategory(from)) {
        const source = digestFile(localPath(from));
        if (source) {
          record(from, source.hash, source.size, clockOf(), null);
          original = entryAt(from);
        }
      }
      const prior = entryAt(path);
      if (!prior) return true;
      if (compareHlc(clockOf(original), clockOf(prior)) > 0) return 'replace';
      // Identical desktop copies still need a source digest for later user deletions.
      return !prior.deleted && original?.sha256 === prior.sha256;
    },
    async onTransfer({ from, path, sha256, rename }) {
      if (!libraryCategory(path)) return;
      if (!rename && isNote(path) && isLegacyProjectFile(from)) {
        copied.set(path, { folder: from.split('/')[1], filenameHash: memoryHash(posix.basename(from)), sha256 });
      }
      const original = entryAt(from);
      const incoming = clockOf(original);
      if (rename && original?.deleted && incoming.counter > 0) incoming.counter--;
      const prior = entryAt(path);
      if (!prior || compareHlc(incoming, clockOf(prior)) > 0) {
        const saved = digestFile(localPath(path));
        if (saved?.hash !== sha256) throw new Error('Project copy verification failed');
        record(path, saved.hash, saved.size, incoming, null);
      } else if (prior.deleted) rmSync(localPath(path), { force: true });
      if (rename) {
        projects.rename(from, path);
        retire(from, incoming, null);
      }
    },
  });

  async function start() {
    const saved = getSetting(store, 'projectMigrationPaths');
    // Freeze ownership before the first new upload, including an empty upgrade.
    const paths: string[] = saved === undefined
      ? store.db.prepare(`SELECT DISTINCT origin_path FROM conversations
          WHERE workspace_kind = 'upload' AND origin_path IS NOT NULL AND origin_path <> ''`).all().map(row => String(row.origin_path))
      : JSON.parse(saved);
    for (const workspace of paths) workspaces.set(projectKey(workspace), workspace);
    await host.start(paths);
    await host.requireReady();
    projects.exchange(await host.projectAssignments(), []);
    if (saved === undefined) setSetting(store, 'projectMigrationPaths', JSON.stringify(paths));
    commits.recover();
    scan();
    for (const [path, origin] of copied) projects.confirm(path, origin);
    copied.clear();
  }

  const commits = createLibraryCommits(store, {
    localPath, digest: digestFile,
    register(path, sha256, size) {
      record(path, sha256, size, localClock.tick(), null);
      hashes.delete(path);
    },
    requireSpace: (directory, size) => transfers.requireSpace(directory, size),
  });

  // A project deletion can yield while it verifies the old and new files. Other
  // requests must wait outside their SQLite transactions until the pair is complete.
  let next = Promise.resolve();
  let busy = false;
  async function acquire() {
    const previous = next;
    const { promise, resolve } = Promise.withResolvers<void>();
    next = promise;
    await previous;
    busy = true;
    return () => { busy = false; resolve(); };
  }
  async function exclusive<T>(work: () => T | Promise<T>) {
    const release = await acquire();
    try { return await work(); } finally { release(); }
  }

  function notify() {
    const changed = cursor();
    if (changed) publish('library.changed', null, { cursor: changed });
  }

  function announced<T>(work: () => T): T {
    const before = position();
    const result = work();
    if (position() !== before) notify();
    return result;
  }

  function rebuildMemoryIndex(path: string) {
    if (libraryCategory(path) !== 'memory') return;
    const directory = posix.dirname(path);
    const folder = localPath(directory);
    if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return;
    const files = readdirSync(folder, { withFileTypes: true })
      .filter(entry => entry.isFile() && validMemoryFilename(entry.name));
    const headers = files.flatMap(({ name: filename }) => {
      const file = localPath(`${directory}/${filename}`);
      const entry = readEntry(readFileSync(file));
      if (!entry || (entry.isPrivate && !isPrivateFilename(filename))) return [];
      const { fields } = entry;
      return [{
        filename, description: fields.description || fields.name, private: entry.isPrivate,
        updated: Number(fields.updated) || lstatSync(file).mtimeMs,
      }];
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
    function look(path: string) {
      const file = join(root, path);
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (!st?.isFile()) return;
      if (st.size > MAX_LIBRARY_FILE_BYTES) {
        prior.delete(path);
        return;
      }
      const previous = hashes.get(path);
      const current = previous && previous.ino === st.ino && previous.size === st.size
        && previous.ctime === st.ctimeMs && previous.mtime === st.mtimeMs
        ? previous : digestFile(file);
      if (!current) {
        prior.delete(path);
        return;
      }
      hashes.set(path, { ctime: st.ctimeMs, mtime: st.mtimeMs, size: current.size, ino: st.ino, hash: current.hash });
      seen.add(path);
      if (prior.get(path)?.sha256 !== current.hash) {
        const previous = prior.get(path);
        const old = isNote(path) && previous?.sha256 ? projects.current(path) : undefined;
        const touch = !!old?.syncHash && old.syncHash === observedVersion(path, current.hash).syncHash;
        const hlc = touch || (!previous && isLegacyProjectFile(path)) ? clockOf(previous) : localClock.tick();
        record(path, current.hash, current.size, hlc, null, touch);
        if (!touch) changed = true;
      } else if (isNote(path) && !projects.current(path)) projects.observe(path, observedVersion(path, current.hash));
      prior.delete(path);
    }
    function walk(prefix: string) {
      const directory = join(root, prefix);
      if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
      for (const child of readdirSync(directory, { withFileTypes: true })) {
        if (child.name.startsWith('.abu-sync-')) continue;
        const path = `${prefix}/${child.name}`;
        if (child.isDirectory()) walk(path);
        if (child.isFile() && libraryCategory(path)) look(path);
      }
    }
    look('SOUL.md');
    for (const category of ['memory', 'skills', 'agents']) walk(category);
    const projectDir = join(root, 'projects');
    if (lstatSync(projectDir, { throwIfNoEntry: false })?.isDirectory()) {
      for (const project of readdirSync(projectDir, { withFileTypes: true })) {
        if (!project.isDirectory() || project.name.startsWith('.migrating-')) continue;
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

  async function commitMemory(key: string | null, params: DaemonParams<'memory.commit'>) {
    const parsed = daemonMethods['memory.commit'].params.safeParse(params);
    if (!parsed.success) throw new Error('Invalid memory commit');
    const { changes, action } = parsed.data;
    const paths = new Set<string>();
    const batch = changes.map(change => {
      const { path, content, sha256 } = change;
      const identity = change.sha256 === null ? undefined : change.identity;
      const { file, stat } = memoryFile(key, paths, path);
      const size = content === null ? 0 : Buffer.byteLength(content);
      if (size > MAX_LIBRARY_FILE_BYTES) throw new Error('Memory file is too large');
      const current = stat ? digestFile(file) : null;
      if (current === undefined) throw new Error('Memory file is too large');
      return { path, file, content, size, sha256, identity, current };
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
    const committed = batch.every(({ sha256, current, identity, file }) => sha256 === null
      ? current === null
      : current?.hash === sha256 && identity === memoryIdentity(lstatSync(file, { bigint: true })));
    if (committed) {
      for (const { file, content } of batch) {
        if (content !== null) {
          const entry = readEntry(Buffer.from(content));
          if (!entry || entry.raw !== content || (entry.fields.type !== undefined && !isMemoryType(entry.fields.type))
            || (entry.isPrivate && !isPrivateFilename(posix.basename(file)))) throw new Error('Invalid memory content');
        } else if (action === 'add') {
          const prior = readEntry(readFileSync(file));
          if (!prior || prior.isPrivate) throw new Error('Invalid memory eviction');
          const count = readdirSync(dirname(file), { withFileTypes: true })
            .filter(entry => entry.isFile() && validMemoryFilename(entry.name)).length;
          if (count < MAX_MEMORY_FILES) throw new Error('Memory capacity not reached');
        }
      }
      let workspacePath = key && workspaces.get(key);
      const project = key && batch.every(({ path }) => path.startsWith('projects/' + key + '/memory/'));
      if (project && (action === 'delete' || action === 'clear')) {
        const copies = batch.flatMap(({ path, current }) => {
          const origin = current && projects.confirm(path);
          return origin ? [{ filename: posix.basename(path), ...origin }] : [];
        });
        if (copies.length) {
          if (!workspacePath) {
            const rows = store.db.prepare(`SELECT DISTINCT origin_path FROM conversations
              WHERE workspace_kind = 'upload' AND origin_path IS NOT NULL`).iterate();
            for (const row of rows) {
              if (typeof row.origin_path === 'string' && projectKey(row.origin_path) === key) {
                workspacePath = row.origin_path;
                break;
              }
            }
          }
          if (!workspacePath) throw new Error('Unconfirmed uploaded workspace');
          const folder = sanitizePath(workspacePath);
          await host.bindCopies(workspacePath, copies.filter(item => item.folder === folder));
        }
      }
      if (workspacePath && project && (action === 'delete' || action === 'clear')) {
        const confirmed = [];
        for (const { path, sha256, identity } of batch) {
          const file = await host.memory('memory_snapshot', { workspacePath, filename: posix.basename(path) });
          if (!file || file.digest !== sha256 || identity !== file.identity) return { committed: false };
          confirmed.push(file);
        }
        const target = action === 'clear' ? 'memory' : 'memory/' + confirmed[0].filename;
        try {
          await host.delete({ workspacePath, target, confirmed });
        } finally {
          // The shared deletion also removes matching files from the original directory.
          scan();
        }
        return { committed: true };
      }
      if (action === 'edit' && batch.length === 2) {
        const [created, removed] = batch;
        const filename = posix.basename(removed.path);
        const original = readEntry(readFileSync(removed.file));
        const replacement = created.content && readEntry(Buffer.from(created.content));
        if (!original || !replacement || !replacement.isPrivate || removed.content !== null || !removed.sha256
          || dirname(created.file) !== dirname(removed.file) || isPrivateFilename(filename)) {
          throw new Error('Invalid private memory edit');
        }
        const content = privateContent(replacement);
        const hash = createHash('sha256').update(content).digest('hex');
        if (created.sha256 && (created.sha256 !== hash || created.content !== content)) throw new Error('Invalid private memory edit');
        const expected = privateFilename(filename, original.fields.created);
        const candidate = localPath(posix.join(posix.dirname(removed.path), expected));
        const present = lstatSync(candidate, { throwIfNoEntry: false });
        const name = present?.isFile() && digestFile(candidate)?.hash !== hash
          ? privateFilename(filename, original.fields.created, removed.sha256) : expected;
        if (name !== posix.basename(created.path)) throw new Error('Invalid private memory destination');
        if (!created.sha256) transfers.requireSpace(dirname(created.file), Buffer.byteLength(content));
        await makePrivate(dirname(dirname(removed.file)), filename, original, () => {}, async (from, to) => {
          if (to !== posix.basename(created.path)) throw new Error('Private memory target changed');
          if (project && workspacePath) await host.trackRename(workspacePath, from, to);
          const saved = digestFile(created.file);
          if (saved?.hash !== hash) throw new Error('Private memory verification failed');
          const stamp = localClock.tick();
          store.transaction(() => {
            projects.rename(removed.path, created.path);
            record(created.path, saved.hash, saved.size, stamp, null);
            retire(removed.path, stamp, null);
          });
        }, replacement, true);
        notify();
        return { committed: true };
      }
      for (const { path, file, content, size } of batch) {
        if (content === null) continue;
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        register(path, saveMemory(file, content, size), size);
      }
      for (const { path, file, content } of batch) {
        if (content !== null) continue;
        rmSync(file);
        if (action === 'add') {
          // Capacity eviction is local. There is no deletion to deliver to other devices.
          forget.run(path);
          projects.observe(path, null);
          hashes.delete(path);
        } else register(path, null, 0);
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
      if (readEntry(readFileSync(temporary))?.raw !== content) throw new Error('Memory verification failed');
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
      const parsed = readEntry(readFileSync(file));
      if (!parsed) return [];
      const content = recordMemoryAccess(parsed.raw, parsed, store.now());
      const size = Buffer.byteLength(content);
      if (size > MAX_LIBRARY_FILE_BYTES) throw new Error('Memory file is too large');
      return [{ path, file, content, size }];
    });
    const modified = new Map<string, string>();
    for (const { path, file, content, size } of batch) {
      record(path, saveMemory(file, content, size), size, clockOf(entryAt(path)), null, true);
      hashes.delete(path);
      modified.set(posix.dirname(path), path);
    }
    for (const path of modified.values()) rebuildMemoryIndex(path);
    return { ok: true as const };
  }

  return {
    start, scan, commitMemory, touchMemory, acquire, exclusive, exchange: projects.exchange,
    versions(files: { path: string; sha256?: string }[]) {
      return files.flatMap(({ path, sha256 }) => {
        const row = entryAt(path);
        if (!sha256 || !row?.sha256 || row.sha256 !== sha256) return [];
        return [{ path, sha256, hlc: clockOf(row), syncHash: projects.current(path)?.syncHash }];
      });
    },
    /** Both run within `exclusive`. */
    commitResult: (runId: string, params: DaemonParams<'library.result'>) => announced(() => commits.result(runId, params)),
    commitFiles(owner: CommitOwner, params: DaemonParams<'library.commit'>) {
      // A file someone changed since the last look is recorded before the write replaces it.
      scan();
      return announced(() => commits.commit(owner, params));
    },
    epoch: () => String(modelEpoch),
    scanWhenIdle() { if (!busy) scan(); },
    reconnect(registry: TransferRegistry, publishEvent: EventLog['publishEvent']) {
      transfers = registry;
      publish = publishEvent;
    },
    offer(deviceId: string, file: FileOffer & { clientRequestId?: string }) {
      if (!libraryCategory(file.path)) throw new Error('Path is outside the synced library');
      const transferId = transfers.offerUpload(deviceId, staging, file, file.clientRequestId);
      return {
        transferId, kind: 'upload' as const, offset: transfers.uploadOffset(transferId),
      };
    },
    apply(deviceId: string, change: Change | InitialFile) {
      if (!libraryCategory(change.path)) return clientFailure('invalidLibraryPath');
      const origin = 'origin' in change ? change.origin : undefined;
      if (origin && (!/^projects\/p2_[A-Za-z0-9-]{0,32}_[a-f0-9]{64}\/memory\/[^/]+$/.test(change.path)
        || !validMemoryFilename(posix.basename(change.path)))) return clientFailure('invalidLibraryPath');
      if (change.hlc && change.hlc.deviceId !== deviceId) return clientFailure('invalidClockOwner');
      const ahead = change.hlc ? clockAheadReason(change.hlc, store.now()) : undefined;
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
      const name = posix.basename(change.path);
      const entry = staged && libraryCategory(change.path) === 'memory' && validMemoryFilename(name)
        ? readEntry(readFileSync(staged)) : undefined;
      const secret = entry?.isPrivate ? privateContent(entry) : undefined;
      const path = secret && entry ? posix.join(posix.dirname(change.path), privateFilename(name, entry.fields.created)) : change.path;
      const prior = entryAt(path);
      if ('deleted' in change && change.deleted) {
        if (!matchesVersion(path, change.expected)) {
          return { status: 'unchanged' as const };
        }
      }
      const previous = entry && prior && projects.latestVersion(path);
      if (entry && previous && path === change.path && 'sha256' in change && previous.sha256 !== change.sha256
        && previous.syncHash === memorySyncHash(entry)) {
        projects.confirm(path, origin);
        return { status: 'unchanged' as const };
      }
      const migration = path !== change.path || origin || isLegacyProjectFile(path);
      const incoming = change.hlc ?? (migration ? { time: 0, counter: 0, deviceId } : localClock.tick());
      const sameContent = !change.hlc && 'transferId' in change && prior?.sha256 === change.sha256.toLowerCase();
      const remember = (status: 'applied' | 'unchanged', hlc: Hlc) => {
        if (key && 'transferId' in change) {
          const value: UploadReceipt = { path: change.path, size: change.size, hlc, sha256: change.sha256.toLowerCase(), status };
          saveReceipt.run(key, JSON.stringify(value), store.now(), deviceId);
        }
        return { status };
      };
      const former = entryAt(change.path);
      const retireFormer = path !== change.path && (!former || former.deleted ||
        ('former' in change && matchesVersion(change.path, change.former)));
      const removeFormerName = () => {
        if (!retireFormer) return;
        retire(change.path, incoming, deviceId);
        if (entryAt(change.path)?.deleted) rmSync(localPath(change.path), { force: true });
      };
      if (prior && (sameContent || compareHlc(incoming, clockOf(prior)) <= 0)) {
        const before = position();
        if (origin) projects.confirm(path, origin);
        removeFormerName();
        if (before !== position()) {
          rebuildMemoryIndex(path);
          notify();
        }
        return remember('unchanged', clockOf(prior));
      }
      const target = localPath(path);
      let sha256: string | null = null;
      let size = 0;
      if (!('transferId' in change)) {
        if (isNote(path) && projects.confirm(path)) {
          const publicEntry = readEntry(readFileSync(target));
          if (publicEntry && !publicEntry.isPrivate && prior?.sha256) {
            const expected = memoryHash(privateContent(publicEntry));
            for (const conflict of [prior.sha256, undefined]) {
              const name = privateFilename(posix.basename(path), publicEntry.fields.created, conflict);
              const replacement = posix.join(posix.dirname(path), name);
              if (entryAt(replacement)?.sha256 === expected) {
                projects.rename(path, replacement);
                break;
              }
            }
          }
        }
        rmSync(target, { force: true });
      } else if (secret !== undefined) {
        size = Buffer.byteLength(secret);
        if (size > MAX_LIBRARY_FILE_BYTES) return clientFailure('invalidLibrarySize');
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        sha256 = saveMemory(target, secret, size);
        if (digestFile(target)?.hash !== sha256) throw new Error('Private memory verification failed');
      } else {
        sha256 = change.sha256.toLowerCase();
        size = change.size;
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
        if (retireFormer) projects.rename(change.path, path);
        record(path, sha256, size, incoming, deviceId);
        if (origin) projects.confirm(path, origin);
        removeFormerName();
        return remember('applied', incoming);
      });
      rebuildMemoryIndex(path);
      notify();
      return result;
    },
    pull(deviceId: string, after: Hlc | null): PullResult {
      const rows = since.all(after?.time ?? 0) as unknown as Entry[];
      const result: PullResult = { changes: [], cursor: cursor(), transfers: [], projects: projects.projects() };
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
          const origin = projects.confirm(row.path);
          const syncHash = isNote(row.path) && projects.current(row.path)?.syncHash;
          result.changes.push({ path: row.path, hlc, deleted: false, sha256: row.sha256, size: row.size, transferId,
            ...(origin && { origin }), ...(syncHash && { syncHash }) });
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
