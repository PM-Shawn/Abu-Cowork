import type { ScheduledTask, ScheduledTaskRun } from '@/types/schedule';

export type ScheduleRunRecord = ScheduledTaskRun;

export interface ScheduleStore {
  list(): ScheduledTask[];
  get(id: string): ScheduledTask | undefined;
  upsert(task: ScheduledTask): void;
  remove(id: string): void;
  /** Record the run and consume the task's pending occurrence together. */
  appendRun(run: ScheduleRunRecord): void;
  /** A terminal patch also advances the schedule using the current task definition. */
  updateRun(id: string, patch: Partial<ScheduleRunRecord>): void;
}

let store: ScheduleStore | undefined;

export function getScheduleStore(): ScheduleStore {
  if (!store) throw new Error('ScheduleStore is not installed');
  return store;
}

export function installScheduleStore(impl: ScheduleStore): void {
  store = impl;
}
