import { countLeadingErrorRuns, TEAM_SCHEDULE_MAX_FAILURES } from '@/core/scheduler/errorStreak';
import { readTeam } from '../daemon/teams';
import type { Store } from '../store/store';
import { SqliteSchedules } from './stores';

/** The desktop's two rules for schedules that name a team (`scheduler.ts`), for the runs of the server. */

/** Pauses the schedule once its last two runs failed. Its history has the last run's outcome already. */
export function pauseFailingTeamSchedule(store: Store, scheduleId: string): boolean {
  const schedules = new SqliteSchedules(store);
  const task = schedules.get(scheduleId);
  if (!task?.teamId || task.location !== 'cloud' || task.status !== 'active') return false;
  if (countLeadingErrorRuns(task.runs) < TEAM_SCHEDULE_MAX_FAILURES) return false;
  schedules.upsert({ ...task, status: 'paused', catchupPending: undefined });
  return true;
}

export type TeamScheduleEnd = { kind: 'paused'; name: string } | { kind: 'unconfirmed'; name: string; team: string };

/**
 * What the end of a scheduled run means for a schedule with a team: two failures in a row pause it,
 * and a team that confirms its split first worked without anyone confirming.
 */
export function endTeamScheduleRun(store: Store, runId: string, finished: boolean): TeamScheduleEnd | undefined {
  const row = store.db.prepare('SELECT schedule_id FROM schedule_runs WHERE run_id = ?').get(runId);
  if (!row) return undefined;
  const scheduleId = String(row.schedule_id);
  const task = new SqliteSchedules(store).get(scheduleId);
  if (!task?.teamId) return undefined;
  if (!finished) return pauseFailingTeamSchedule(store, scheduleId) ? { kind: 'paused', name: task.name } : undefined;
  const team = readTeam(store, task.teamId);
  return team?.requirePlanApproval ? { kind: 'unconfirmed', name: task.name, team: team.name } : undefined;
}
