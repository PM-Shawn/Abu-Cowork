import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { environmentId } from './driver';

type Root = 'workspaces' | 'cloud-folders';
export type TaskFolderGrant = (dataDir: string, root: Root, id: string) => Promise<void>;

/**
 * With the runsc driver, environments write their folders as uid 1000 and may close them to every
 * other account, while the daemon runs as abu without capabilities. Before the daemon reads or
 * deletes a folder written by an environment, envctl gives the abu group what the task account has
 * there. The daemon sets this when using the runsc driver; with Docker it runs as root and with
 * the local test driver it writes the folders itself, so nothing is set.
 */
let grant: TaskFolderGrant | undefined;

export function setTaskFolderGrant(next: TaskFolderGrant | undefined): void { grant = next; }

export async function grantTaskFolder(dataDir: string, root: Root, id: string): Promise<void> {
  if (grant && lstatSync(join(dataDir, root, environmentId(id)), { throwIfNoEntry: false })?.isDirectory()) {
    await grant(dataDir, root, environmentId(id));
  }
}
