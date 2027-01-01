import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { withTaskLogEntry, type TaskLogEntry } from '@/core/agent/taskLogEntry';
import type { Store } from '../store/store';

export function taskLogFile(store: Store): string {
  return join(store.dataDir, 'home', '.abu', 'task-log.json');
}

/**
 * Adds the task to the log every cloud task's `recall` reads. The daemon writes it because tasks
 * run side by side; an entry already there is the same step running again.
 */
export function appendTaskLog(store: Store, entry: Omit<TaskLogEntry, 'timestamp'>): void {
  const file = taskLogFile(store);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  let entries: TaskLogEntry[] = [];
  try {
    entries = JSON.parse(readFileSync(file, 'utf8')) as TaskLogEntry[];
  } catch (error) {
    // The first task of this server.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (entries.some(({ id }) => id === entry.id)) return;
  writeFileSync(`${file}.next`, JSON.stringify(withTaskLogEntry(entries, { ...entry, timestamp: store.now() }), null, 2), { mode: 0o600 });
  renameSync(`${file}.next`, file);
}
