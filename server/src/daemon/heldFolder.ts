import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { RpcErrorCode } from '@abu/protocol';
import { shareEntry } from '../env/taskAccess';
import { RpcFailure } from '../link/rpcFailure';
import { nameKey } from './workspaces';

/** The process's own working folder, to which every held folder returns: no task can move it. */
let home = process.cwd();

/** Makes `folder`, an absolute path, the process's own working folder; the daemon's data folder. */
export function holdWorkingFolder(folder: string): void {
  if (!isAbsolute(folder)) throw new Error('The working folder is named by an absolute path');
  process.chdir(folder);
  home = process.cwd();
}

/** `name` is the name of one entry of a folder: joined to the folder, it leads nowhere else. */
export function requireEntryName(name: string): void {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\u0000')) {
    throw new RpcFailure(RpcErrorCode.invalidParams, `${name} is not the name of a file or folder`);
  }
}

/**
 * Runs `work` with the process's working folder held on the folder `folders` names below
 * `root`, so a name `work` uses alone acts in that folder even when a task moves it or puts a
 * link in its place meanwhile: the working folder is a handle on the folder itself, as a
 * directory descriptor is for `openat`, which Node does not offer. Each step is checked after it
 * is taken: the folder entered is the one at the expected place inside `root`, never a folder a
 * link led to. `work` is synchronous and names entries by their single name only; no other
 * code of the process runs while the folder is held, and every path the daemon uses elsewhere
 * is absolute. A task's folder is mounted into its environment, so the folder can be moved
 * inside it and never out of it. `entering` runs in each folder on the way, held, with the name
 * of the next one, before that name is looked up or made.
 */
export function inFolder<T>(root: string, folders: readonly string[], work: () => T,
  options: { create?: boolean; unavailable?: () => T; entering?: (name: string) => void } = {}): T {
  if (!isAbsolute(root)) throw new Error('A held folder is named from an absolute root');
  if (options.unavailable && !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return options.unavailable();
  try {
    process.chdir(root);
    let expected = realpathSync(root);
    if (process.cwd() !== expected) throw new Error('The root folder moved while it was used');
    for (const name of folders) {
      requireEntryName(name);
      options.entering?.(name);
      let stat = lstatSync(name, { throwIfNoEntry: false });
      if (!stat && options.create) {
        mkdirSync(name, { mode: 0o770 });
        shareEntry(name);
        stat = lstatSync(name);
      }
      if (options.unavailable && !stat?.isDirectory()) return options.unavailable();
      if (!stat) throw new RpcFailure(RpcErrorCode.notFound, 'File not found');
      if (!stat.isDirectory()) throw new RpcFailure(RpcErrorCode.invalidParams, `${name} is not inside a folder`);
      process.chdir(name);
      expected = join(expected, name);
      // A link put in place between the check and the step leads elsewhere.
      if (nameKey(process.cwd()) !== nameKey(expected)) {
        if (options.unavailable) return options.unavailable();
        throw new RpcFailure(RpcErrorCode.invalidParams, `${name} changed while it was used`);
      }
    }
    const result = work();
    if (result instanceof Promise) throw new Error('Work in a held folder is synchronous');
    return result;
  } finally {
    process.chdir(home);
  }
}
