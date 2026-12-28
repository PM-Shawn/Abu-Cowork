import { closeSync, constants, existsSync, fchmodSync, fchownSync, fstatSync, lstatSync, openSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { RpcErrorCode } from '@abu/protocol';
import { RetryableRpcFailure } from '../link/rpcFailure';
import { environmentId } from './driver';
import { EnvctlFailure } from './runscDriver';

type Root = 'workspaces' | 'cloud-folders';
export type TaskFolderGrant = (dataDir: string, root: Root, id: string) => Promise<void>;

/** A task changing or closing a task folder refuses this one operation; another attempt can succeed. */
export const taskFolderConflict = '任务正在修改文件夹，请稍后重试';

/**
 * With the runsc driver, environments write their folders as uid 1000 and may close them to every
 * other account, while the daemon runs as abu without capabilities. Before the daemon reads, packs,
 * replaces or deletes a task, cloud or connector folder, envctl gives the abu group what the task account has
 * there. The daemon sets this when using the runsc driver; with Docker it runs as root and with
 * the local test driver it writes the folders itself, so nothing is set.
 */
let grant: TaskFolderGrant | undefined;

export function setTaskFolderGrant(next: TaskFolderGrant | undefined): void { grant = next; }

/** Whether tasks may close their folders to the server, so it asks envctl for access first. */
export function hasTaskFolderGrant(): boolean { return grant !== undefined; }

async function granted(dataDir: string, root: Root, id: string): Promise<void> {
  try { await grant!(dataDir, root, environmentId(id)); } catch (error) {
    if (error instanceof EnvctlFailure && error.retryable) throw new RetryableRpcFailure(RpcErrorCode.conversationBusy, taskFolderConflict);
    throw error;
  }
}

function folders(dataDir: string, root: Root): string[] {
  const path = join(dataDir, root);
  if (!existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
}

export async function grantTaskFolder(dataDir: string, root: Root, id: string): Promise<void> {
  if (grant && lstatSync(join(dataDir, root, environmentId(id)), { throwIfNoEntry: false })?.isDirectory()) await granted(dataDir, root, id);
}

/** Every task and cloud folder, as a backup or a restore reads and replaces them all. */
export async function grantTaskFolders(dataDir: string): Promise<void> {
  if (!grant) return;
  for (const root of ['workspaces', 'cloud-folders'] as const) {
    for (const id of folders(dataDir, root)) await granted(dataDir, root, id);
  }
}

/**
 * An upload and a restore write task and cloud folders as the daemon's account, and a task may
 * change modes and times only of what it owns. The daemon sets how such a folder goes to the task
 * account: through envctl with runsc, by itself with Docker, where it runs as root; the local test
 * driver runs tasks as the daemon's own account, so nothing is set.
 */
let restoredOwner: TaskFolderGrant | undefined;

export function setRestoredFolderOwner(next: TaskFolderGrant | undefined): void { restoredOwner = next; }

/** An unprivileged Docker host keeps the same owner as newly created and uploaded folders. */
export function dockerRestoredFolderOwner(uid: number | undefined): TaskFolderGrant | undefined {
  if (uid !== 0) return undefined;
  return async (dataDir, root, id) => handRestoredFolder(join(dataDir, root, id), uid, 1000, 1000);
}

/** Hands a folder the daemon has just put in place to the task account. */
export async function handToTaskAccount(dataDir: string, root: Root, id: string): Promise<void> {
  await restoredOwner?.(dataDir, root, environmentId(id));
}

/** Hands every restored task and cloud folder to the task account, once the restore put them in place. */
export async function adoptRestoredFolders(dataDir: string): Promise<void> {
  if (!restoredOwner) return;
  for (const root of ['workspaces', 'cloud-folders'] as const) {
    for (const id of folders(dataDir, root)) await restoredOwner(dataDir, root, environmentId(id));
  }
}

/**
 * Gives every directory and regular file under `path` that `serverUid` owns to `taskUid`:`gid`,
 * modes as they are. Entries are changed through descriptors opened with O_NOFOLLOW, directories
 * are read through their descriptor, and links, FIFOs, sockets and devices are left alone.
 */
export function handRestoredFolder(path: string, serverUid: number, taskUid: number, gid: number): void {
  // On Linux a name resolves from the directory the walk holds open; elsewhere it is the plain path (development only).
  const child = (fd: number, shown: string, name: string) => join(process.platform === 'linux' ? '/proc/self/fd/' + fd : shown, name);
  const visit = (current: string, shown: string) => {
    const seen = lstatSync(current);
    if (!seen.isDirectory() && !seen.isFile()) return;
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (seen.isDirectory() ? constants.O_DIRECTORY : 0);
    const fd = openSync(current, flags);
    try {
      const stat = fstatSync(fd);
      if (stat.dev !== seen.dev || stat.ino !== seen.ino) throw new Error('Restored entry changed while it was handed over: ' + shown);
      if (stat.uid === serverUid) {
        fchownSync(fd, taskUid, gid);
        // A change of owner can clear setuid and setgid bits; the mode stays as restored.
        fchmodSync(fd, stat.mode & 0o7777);
      }
      if (stat.isDirectory()) for (const name of readdirSync(child(fd, shown, ''))) visit(child(fd, shown, name), join(shown, name));
    } finally { closeSync(fd); }
  };
  visit(path, path);
}
