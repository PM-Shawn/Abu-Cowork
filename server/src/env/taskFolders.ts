import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { RpcErrorCode } from '@abu/protocol';
import { RpcFailure } from '../link/rpcFailure';
import { environmentId } from './driver';
import { EnvctlFailure } from './runscDriver';

type Root = 'workspaces' | 'cloud-folders';
export type TaskFolderGrant = (dataDir: string, root: Root, id: string) => Promise<void>;

/**
 * With the runsc driver, tasks write their folders as uid 1000 and may close them to every other
 * account, and the daemon runs as abu without capabilities. Before the daemon itself reads, packs,
 * replaces or deletes a task or cloud folder, envctl gives the abu group what the task account has
 * there. The daemon sets this once it uses the runsc driver; with Docker it runs as root and with
 * the local test driver it writes the folders itself, so nothing is set.
 */
let grant: TaskFolderGrant | undefined;

export function setTaskFolderGrant(next: TaskFolderGrant | undefined): void { grant = next; }

/** A task changing the folder meanwhile refuses this one operation; another attempt can succeed. */
async function granted(dataDir: string, root: Root, id: string): Promise<void> {
  try { await grant!(dataDir, root, environmentId(id)); } catch (error) {
    if (error instanceof EnvctlFailure && error.retryable) throw new RpcFailure(RpcErrorCode.requestConflict, '任务正在修改文件夹，请稍后重试');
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
