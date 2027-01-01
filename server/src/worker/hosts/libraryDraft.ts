import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { isPlainPathSegment } from '@abu/protocol/library-files';

/**
 * The skills, experts and personality a tool changes in a cloud task. The
 * changes stay in memory while the tool runs and go to the daemon together
 * (`library.commit`), so a tool that fails half way changes nothing.
 */

/** Installers build a skill here before they move it into place. It never reaches the disk. */
const STAGING = 'skill-staging';

export interface LibraryChange {
  /** Relative to `~/.abu`, with `/` between its parts. */
  path: string;
  /** SHA-256 of the file on disk when the tool first used it; null when there was none. */
  expected: string | null;
  /** Null deletes the file. */
  content: Uint8Array | null;
}

interface Entry { name: string; isFile: boolean; isDirectory: boolean; isSymlink: boolean }
interface EntryStat { isFile: boolean; isDirectory: boolean; isSymlink: boolean; size: number; mtime: Date | null }

function failure(code: string, target: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${target}`), { code });
}

function hashOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function createLibraryDraft(homeDir: string, projectKey: string | null) {
  const root = path.join(homeDir, '.abu');
  const scopes = ['skills', 'agents', STAGING, ...(projectKey ? [`projects/${projectKey}/skills`] : [])];
  /** The content of a file after the changes; null once it is deleted. */
  const files = new Map<string, Uint8Array | null>();
  /** Whether a folder the tool made or removed is there. */
  const folders = new Map<string, boolean>();
  const expected = new Map<string, string | null>();

  function relative(target: string): string | undefined {
    const inside = path.relative(root, path.resolve(target)).split(path.sep).join('/');
    return inside === 'SOUL.md' || scopes.some(scope => inside === scope || inside.startsWith(scope + '/')) ? inside : undefined;
  }

  function own(target: string): string {
    const inside = relative(target);
    if (!inside || !inside.split('/').every(isPlainPathSegment)) throw new Error(`This tool cannot write here: ${target}`);
    return inside;
  }

  /** The entry on disk. A link is never followed: the daemon keeps none in the library. */
  async function onDisk(inside: string) {
    if (inside === STAGING || inside.startsWith(STAGING + '/')) return undefined;
    let current = root;
    let info: Stats | undefined;
    for (const part of inside.split('/')) {
      if (info?.isSymbolicLink()) throw new Error('Library paths cannot traverse symbolic links');
      if (info && !info.isDirectory()) return undefined;
      current = path.join(current, part);
      info = await fs.lstat(current).then(undefined, (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!info) return undefined;
    }
    return info;
  }

  /** Deleting the files of a skill on another device leaves its folders behind; they hold no skill. */
  async function holdsFile(folder: string): Promise<boolean> {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      if (!entry.isDirectory() || await holdsFile(path.join(folder, entry.name))) return true;
    }
    return false;
  }

  async function diskBytes(inside: string): Promise<Uint8Array | undefined> {
    const info = await onDisk(inside);
    if (!info) {
      if (!expected.has(inside)) expected.set(inside, null);
      return undefined;
    }
    if (!info.isFile()) throw failure(info.isDirectory() ? 'EISDIR' : 'EINVAL', inside);
    const bytes = await fs.readFile(path.join(root, inside));
    if (!expected.has(inside)) expected.set(inside, hashOf(bytes));
    return bytes;
  }

  async function find(inside: string): Promise<EntryStat | undefined> {
    if (files.has(inside)) {
      const content = files.get(inside);
      if (content) return { isFile: true, isDirectory: false, isSymlink: false, size: content.byteLength, mtime: null };
    }
    const folder = folders.get(inside);
    if (folder) return { isFile: false, isDirectory: true, isSymlink: false, size: 0, mtime: null };
    if (folder === false || files.has(inside)) return undefined;
    const info = await onDisk(inside);
    if (!info) {
      if (!expected.has(inside)) expected.set(inside, null);
      return undefined;
    }
    if (info.isDirectory() && !scopes.includes(inside) && !(await holdsFile(path.join(root, inside)))) return undefined;
    return { isFile: info.isFile(), isDirectory: info.isDirectory(), isSymlink: info.isSymbolicLink(), size: info.size, mtime: info.mtime };
  }

  async function children(inside: string): Promise<Entry[]> {
    const names = new Set<string>();
    if ((await onDisk(inside))?.isDirectory()) for (const name of await fs.readdir(path.join(root, inside))) names.add(name);
    for (const known of [...files.keys(), ...folders.keys()]) {
      if (known.startsWith(inside + '/')) names.add(known.slice(inside.length + 1).split('/')[0]);
    }
    const found: Entry[] = [];
    for (const name of [...names].sort()) {
      const entry = await find(`${inside}/${name}`);
      if (entry) found.push({ name, isFile: entry.isFile, isDirectory: entry.isDirectory, isSymlink: entry.isSymlink });
    }
    return found;
  }

  async function read(inside: string): Promise<Uint8Array> {
    const changed = files.get(inside);
    if (changed) return changed;
    if (files.has(inside)) throw failure('ENOENT', inside);
    if (folders.get(inside)) throw failure('EISDIR', inside);
    const bytes = await diskBytes(inside);
    if (!bytes) throw failure('ENOENT', inside);
    return bytes;
  }

  async function makeFolder(inside: string): Promise<void> {
    const parts = inside.split('/');
    for (let end = 1; end <= parts.length; end++) {
      const folder = parts.slice(0, end).join('/');
      if (!relative(path.join(root, folder))) continue;
      const entry = await find(folder);
      if (entry && !entry.isDirectory) throw failure('ENOTDIR', folder);
      if (!entry) folders.set(folder, true);
    }
  }

  async function write(inside: string, bytes: Uint8Array): Promise<void> {
    const entry = await find(inside);
    if (entry && !entry.isFile) throw failure(entry.isDirectory ? 'EISDIR' : 'EINVAL', inside);
    if (!files.has(inside)) await diskBytes(inside);
    if (inside.includes('/')) await makeFolder(path.posix.dirname(inside));
    files.set(inside, bytes);
  }

  async function erase(inside: string, recursive: boolean): Promise<void> {
    const entry = await find(inside);
    if (!entry) throw failure('ENOENT', inside);
    if (entry.isFile) {
      if (!files.has(inside)) await diskBytes(inside);
      files.set(inside, null);
      return;
    }
    if (!entry.isDirectory) throw failure('EINVAL', inside);
    const held = await children(inside);
    if (held.length && !recursive) throw failure('ENOTEMPTY', inside);
    for (const { name } of held) await erase(`${inside}/${name}`, true);
    folders.set(inside, false);
  }

  async function move(source: string, target: string): Promise<void> {
    const entry = await find(source);
    if (!entry) throw failure('ENOENT', source);
    if (entry.isFile) {
      await write(target, await read(source));
      await erase(source, false);
      return;
    }
    if (!entry.isDirectory) throw failure('EINVAL', source);
    if (target.startsWith(source + '/')) throw failure('EINVAL', target);
    if (await find(target)) throw failure('EEXIST', target);
    await makeFolder(target);
    for (const { name } of await children(source)) await move(`${source}/${name}`, `${target}/${name}`);
    await erase(source, true);
  }

  return {
    /** Whether `target` belongs to what a tool may change here; every other file is read as before. */
    holds: (target: string) => relative(target) !== undefined,
    exists: async (target: string) => (await find(own(target))) !== undefined,
    readDir: async (target: string) => {
      const inside = own(target);
      if (!(await find(inside))?.isDirectory) throw failure('ENOENT', inside);
      return children(inside);
    },
    stat: async (target: string) => {
      const inside = own(target);
      const entry = await find(inside);
      if (!entry) throw failure('ENOENT', inside);
      return entry;
    },
    readFile: async (target: string) => read(own(target)),
    mkdir: async (target: string, recursive = false) => {
      const inside = own(target);
      if (!recursive && await find(inside)) throw failure('EEXIST', inside);
      await makeFolder(inside);
    },
    writeFile: async (target: string, bytes: Uint8Array, createNew = false) => {
      const inside = own(target);
      if (createNew && await find(inside)) throw failure('EEXIST', inside);
      await write(inside, bytes);
    },
    remove: async (target: string, recursive = false) => erase(own(target), recursive),
    rename: async (source: string, target: string) => move(own(source), own(target)),
    /** What the daemon has to write, in the order of the paths. */
    changes(): LibraryChange[] {
      return [...files].flatMap(([inside, content]) => {
        if (inside.startsWith(STAGING + '/')) return [];
        const before = expected.get(inside);
        if (before === undefined) throw new Error(`Unknown previous content: ${inside}`);
        return (content === null ? null : hashOf(content)) === before ? [] : [{ path: inside, expected: before, content }];
      }).sort((a, b) => a.path < b.path ? -1 : 1);
    },
  };
}

export type LibraryDraft = ReturnType<typeof createLibraryDraft>;

const current = new AsyncLocalStorage<LibraryDraft>();

/** The changes of the tool that runs now; undefined outside a tool that writes to the library. */
export function currentLibraryDraft(): LibraryDraft | undefined {
  return current.getStore();
}

export function runWithLibraryDraft<T>(draft: LibraryDraft, work: () => Promise<T>): Promise<T> {
  return current.run(draft, work);
}

function textOf(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') throw new Error(`Invalid library request: ${key}`);
  return value;
}

/** The writes of `src/utils/atomicFs.ts`, which the desktop carries out in `electron/fsHost.cjs`. */
export async function runDraftCommand(draft: LibraryDraft, command: string, args: Record<string, unknown>): Promise<unknown> {
  if (command === 'restore_from_backup') {
    await draft.rename(textOf(args, 'backup'), textOf(args, 'target'));
    return null;
  }
  const target = textOf(args, 'path');
  const content = new TextEncoder().encode(textOf(args, 'content'));
  if (command === 'atomic_write_text') {
    await draft.writeFile(target, content);
    return null;
  }
  if (command !== 'atomic_write_with_backup') throw new Error(`Native capability is unavailable in a worker: ${command}`);
  let backup: string | null = null;
  if (await draft.exists(target)) {
    const { dir, base } = path.parse(target);
    let time = Date.now();
    do backup = path.join(dir, `.${base}.backup.${time++}`); while (await draft.exists(backup));
    await draft.writeFile(backup, await draft.readFile(target));
  }
  await draft.writeFile(target, content);
  return { wrote: true, backup_path: backup };
}
