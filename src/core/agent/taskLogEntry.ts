/** One finished task in `~/.abu/task-log.json`. */

const MAX_LOG_ENTRIES = 500;

export const TASK_CATEGORIES = [
  'translation', 'coding', 'research', 'writing', 'data-processing', 'file-management', 'communication', 'other',
] as const;

export type TaskCategory = (typeof TASK_CATEGORIES)[number];

export interface TaskLogEntry {
  id: string;
  summary: string;
  category: TaskCategory;
  toolsUsed: string[];
  skillUsed: string | null;
  agentUsed: string | null;
  success: boolean;
  timestamp: number;
}

/** The log with `entry` as its newest line; the oldest lines leave once it is full. */
export function withTaskLogEntry(entries: readonly TaskLogEntry[], entry: TaskLogEntry): TaskLogEntry[] {
  return [...entries, entry].slice(-MAX_LOG_ENTRIES);
}
