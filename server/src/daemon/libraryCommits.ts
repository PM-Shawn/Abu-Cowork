import { randomUUID } from 'node:crypto';
import {
  closeSync, copyFileSync, constants, fsyncSync, lstatSync, openSync, readdirSync, renameSync, rmdirSync, rmSync,
} from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { libraryCategory, MAX_LIBRARY_FILE_BYTES } from '@abu/protocol';
import { isPlainPathSegment, portablePathKey } from '@abu/protocol/library-files';
import { z } from 'zod';
import type { Store } from '../store/store';
import type { DaemonParams } from '../worker/daemonChannel';
import { makeDirectory, syncDirectory } from './runState';

/**
 * What the tools of a run write into the skills, the experts and the personality: all of it or
 * nothing. The write is saved in the database before the first file changes, so a daemon that
 * stops half way finishes it at its next start and the step that asked keeps its one result.
 */

export interface LibraryFiles {
  /** The absolute path; throws for a path through a link. */
  localPath(path: string): string;
  /** Undefined for a file over the size limit. */
  digest(file: string): { hash: string; size: number } | undefined;
  /** The file is now what the library holds under `path`; null for a deletion. */
  register(path: string, sha256: string | null, size: number): void;
  requireSpace(directory: string, size: number): void;
}

const savedChanges = z.array(z.strictObject({
  path: z.string(), before: z.string().nullable(), after: z.string().nullable(), size: z.int().nonnegative(),
}));
type SavedChange = z.output<typeof savedChanges>[number];

interface CommitRow { tool_use_id: string; run_id: string; input_digest: string; changes: string; result: string; state: 'started' | 'completed' }

export interface CommitOwner { runId: string; conversationId: string; projectKey: string | null }

export function libraryCommitDirectory(store: Store): string {
  return join(store.dataDir, 'library-staging');
}

/** The folder whose skills or experts `path` belongs to; undefined for a path no tool may write. */
function scopeOf(path: string, projectKey: string | null): string | undefined {
  if (path === 'SOUL.md') return '';
  if (!path.split('/').every(isPlainPathSegment)) return undefined;
  const scope = ['skills', 'agents', ...(projectKey ? [`projects/${projectKey}/skills`] : [])].find(folder => path.startsWith(folder + '/'));
  // A file belongs to a skill or an expert, which is a folder.
  return scope !== undefined && path.slice(scope.length + 1).includes('/') ? scope : undefined;
}

function syncFile(file: string): void {
  const fd = openSync(file, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function createLibraryCommits(store: Store, files: LibraryFiles) {
  const byToolUse = store.db.prepare('SELECT tool_use_id, run_id, input_digest, changes, result, state FROM library_commits WHERE tool_use_id = ?');
  const unfinished = store.db.prepare("SELECT 1 FROM library_commits WHERE run_id = ? AND state = 'started' LIMIT 1");
  const directoryOf = (runId: string) => join(libraryCommitDirectory(store), runId);

  /** The contents stay as long as a write of the run that was accepted still needs them. */
  function dropStaged(runId: string): void {
    if (!unfinished.get(runId)) rmSync(directoryOf(runId), { recursive: true, force: true });
  }

  /** An accepted write is finished from these contents, after a loss of power too: they are whole and on the disk first. */
  function keepStaged(changes: readonly SavedChange[], staged: string): void {
    for (const { path, after, size } of changes) {
      if (after === null) continue;
      const file = join(staged, after);
      const content = files.digest(file);
      if (content?.hash !== after || content.size !== size) throw new Error(`Staged library file changed: ${path}`);
      syncFile(file);
    }
    for (const directory of [staged, libraryCommitDirectory(store), store.dataDir]) syncDirectory(directory);
  }

  /** The library path of what stands where a folder of `path` belongs and is no folder. */
  function fileAbove(path: string): string | undefined {
    for (let end = path.indexOf('/'); end !== -1; end = path.indexOf('/', end + 1)) {
      const above = path.slice(0, end);
      const info = lstatSync(files.localPath(above), { throwIfNoEntry: false });
      if (!info) return undefined;
      if (!info.isDirectory()) return above;
    }
    return undefined;
  }

  /** The digest of the file `path`, null where nothing is, and undefined for anything no tool wrote: a folder, a file too large. */
  function onDisk(path: string): string | null | undefined {
    if (fileAbove(path) !== undefined) return undefined;
    const file = files.localPath(path);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return null;
    return info.isFile() ? files.digest(file)?.hash : undefined;
  }

  /** Deleting the last file of a skill leaves no folder behind that would hold its name. */
  function removeEmptyFolders(path: string): void {
    if (fileAbove(path) !== undefined) return;
    for (let folder = posix.dirname(path); folder.includes('/') && !/^projects\/[^/]+(\/skills)?$/.test(folder); folder = posix.dirname(folder)) {
      const directory = files.localPath(folder);
      if (!lstatSync(directory, { throwIfNoEntry: false })) continue;
      if (readdirSync(directory).length) return;
      rmdirSync(directory);
    }
  }

  /** The change is on the disk when this returns: the write is then recorded as finished and its contents go. */
  function write({ path, after, size }: SavedChange, staged: string): void {
    const file = files.localPath(path);
    const folder = dirname(file);
    if (after === null) {
      rmSync(file);
      syncDirectory(folder);
      return;
    }
    makeDirectory(folder, 0o700);
    const temporary = join(folder, `.abu-sync-${randomUUID()}`);
    try {
      copyFileSync(join(staged, after), temporary, constants.COPYFILE_EXCL);
      const copied = files.digest(temporary);
      if (copied?.hash !== after || copied.size !== size) throw new Error(`Staged library file changed: ${path}`);
      syncFile(temporary);
      renameSync(temporary, file);
    } finally {
      rmSync(temporary, { force: true });
    }
    syncDirectory(folder);
  }

  function finish(row: CommitRow): void {
    const changes = savedChanges.parse(JSON.parse(row.changes));
    const staged = directoryOf(row.run_id);
    // Deletions come first: a file can give way to a folder of the same name.
    for (const change of changes.toSorted((a, b) => Number(a.after !== null) - Number(b.after !== null))) {
      const current = onDisk(change.path);
      // Equal to neither: someone changed the file after an interrupted write, and theirs is newer.
      if (current !== change.after && current !== change.before) continue;
      if (current !== change.after) write(change, staged);
      if (libraryCategory(change.path)) files.register(change.path, change.after, change.size);
    }
    for (const change of changes) if (change.after === null) removeEmptyFolders(change.path);
    store.db.prepare("UPDATE library_commits SET state = 'completed' WHERE tool_use_id = ?").run(row.tool_use_id);
    dropStaged(row.run_id);
  }

  function find(runId: string, toolUseId: string, inputDigest: string): CommitRow | undefined {
    const row = byToolUse.get(toolUseId) as CommitRow | undefined;
    if (row && (row.run_id !== runId || row.input_digest !== inputDigest)) throw new Error('The library write belongs to another step');
    return row;
  }

  return {
    /** Finishes what a stopped daemon began. Returns whether a file was written. */
    recover(): boolean {
      const rows = store.db.prepare(`SELECT tool_use_id, run_id, input_digest, changes, result, state FROM library_commits
        WHERE state = 'started' ORDER BY created_at`).all() as unknown as CommitRow[];
      for (const row of rows) finish(row);
      // Contents a worker staged and never asked to write.
      rmSync(libraryCommitDirectory(store), { recursive: true, force: true });
      return rows.length > 0;
    },
    /** What the step answered when its write was accepted; null when it has written nothing. Call within `library.exclusive`. */
    result(runId: string, { toolUseId, inputDigest }: DaemonParams<'library.result'>): { result: string } | null {
      const row = find(runId, toolUseId, inputDigest);
      if (!row) return null;
      if (row.state === 'started') finish(row);
      return { result: row.result };
    },
    /** Call within `library.exclusive`, after a scan. */
    commit(owner: CommitOwner, { toolUseId, inputDigest, result, changes }: DaemonParams<'library.commit'>): { committed: boolean } {
      if (this.result(owner.runId, { toolUseId, inputDigest })) return { committed: true };
      const keys = new Set<string>();
      const deleted = new Set(changes.filter(change => change.staged === null).map(change => change.path));
      const saved: SavedChange[] = [];
      let unchanged = true;
      for (const { path, expected, staged: content } of changes) {
        const key = portablePathKey(path);
        if (scopeOf(path, owner.projectKey) === undefined || keys.has(key)) throw new Error('Invalid library path');
        keys.add(key);
        if (content === null && expected === null) throw new Error('A file that was not there cannot be deleted');
        if (content && content.size > MAX_LIBRARY_FILE_BYTES) throw new Error('Library file is too large');
        const above = fileAbove(path);
        // A file this write deletes gives way to the folder.
        const current = above !== undefined && deleted.has(above) ? null : onDisk(path);
        if (current !== expected) unchanged = false;
        saved.push({ path, before: expected, after: content?.sha256 ?? null, size: content?.size ?? 0 });
      }
      if (!unchanged) {
        dropStaged(owner.runId);
        return { committed: false };
      }
      files.requireSpace(store.dataDir, saved.reduce((sum, change) => sum + change.size, 0));
      if (saved.some(change => change.after !== null)) keepStaged(saved, directoryOf(owner.runId));
      store.transaction(() => {
        store.db.prepare("DELETE FROM library_commits WHERE conversation_id = ? AND run_id <> ? AND state = 'completed'")
          .run(owner.conversationId, owner.runId);
        store.db.prepare(`INSERT INTO library_commits (tool_use_id, run_id, conversation_id, input_digest, changes, result, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(toolUseId, owner.runId, owner.conversationId, inputDigest, JSON.stringify(saved), result, store.now());
      });
      finish(byToolUse.get(toolUseId) as unknown as CommitRow);
      return { committed: true };
    },
  };
}
