import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { FsDirEntry, FsStat } from '@/core/tools/fsBridge';
import { FileOperationDenied } from '@/core/tools/fileOperation';

/**
 * The folder where a run keeps the full text of results too long for the conversation
 * (`writeToolResultFile`). It is on the server's disk, outside the task environment; the file tools
 * read this one folder, of this conversation, and change nothing in it.
 */
export interface SavedResults {
  /** Whether a path is the folder or lies in it. */
  holds(target: string): boolean;
  exists(target: string): boolean;
  stat(target: string): Promise<FsStat>;
  list(target: string): Promise<FsDirEntry[]>;
  read(target: string): Promise<Uint8Array>;
}

export function createSavedResults(directory: string): SavedResults {
  const root = path.resolve(directory);
  const holds = (target: string) => {
    const resolved = path.resolve(target);
    return resolved === root || resolved.startsWith(root + path.sep);
  };
  /** The real path of an entry of the folder; a link in it opens nothing. */
  async function entry(target: string): Promise<string> {
    if (!holds(target)) throw new FileOperationDenied('The path is outside the saved results of this conversation');
    const resolved = path.resolve(target);
    const [realRoot, real] = await Promise.all([fs.realpath(root), fs.realpath(resolved)]);
    if (real !== path.join(realRoot, path.relative(root, resolved))) throw new FileOperationDenied('A saved result cannot be a link');
    return real;
  }
  return {
    holds,
    exists: target => holds(target) && existsSync(target),
    async stat(target) {
      const info = await fs.lstat(await entry(target));
      return { isFile: info.isFile(), isDirectory: info.isDirectory(), isSymlink: false, size: info.size, mtime: info.mtime };
    },
    async list(target) {
      return (await fs.readdir(await entry(target), { withFileTypes: true })).map(item => ({
        name: item.name, isFile: item.isFile(), isDirectory: item.isDirectory(), isSymlink: item.isSymbolicLink(),
      }));
    },
    async read(target) { return fs.readFile(await entry(target)); },
  };
}
