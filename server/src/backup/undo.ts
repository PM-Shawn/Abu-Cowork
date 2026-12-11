import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from '../store/store';

const undoKeepMs = 30 * 86_400_000;
const undoName = /^(\d+)\.tar\.gz$/u;

export const undoDirectory = (store: Store) => join(store.dataDir, 'backups/undo');

// The undo point is the data just before the latest restore, named by the time it was taken.
export function latestUndo(store: Store): number | undefined {
  const dir = undoDirectory(store);
  if (!existsSync(dir)) return undefined;
  const times = readdirSync(dir).flatMap(name => undoName.exec(name)?.slice(1).map(Number) ?? []);
  return times.length ? Math.max(...times) : undefined;
}

/** When the undo point was taken, while it can still be used. */
export function undoPoint(store: Store): number | undefined {
  const createdAt = latestUndo(store);
  return createdAt !== undefined && store.now() - createdAt < undoKeepMs ? createdAt : undefined;
}
