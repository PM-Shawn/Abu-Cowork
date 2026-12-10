import type { ScheduleConfig, ScheduledTask } from '@/types/schedule';

export type ScheduleSpec = Omit<ScheduleConfig, 'frequency'> & {
  frequency: Exclude<ScheduleConfig['frequency'], 'manual'>;
};
export type CatchupResult = ScheduledTask[];

const DAY_MS = 24 * 60 * 60 * 1000;

function computeLocalNextRunAt(schedule: ScheduleSpec, after: number): number {
  const next = new Date(after);
  const { hour = 0, minute = 0 } = schedule.time ?? {};

  switch (schedule.frequency) {
    case 'hourly':
      next.setMinutes(minute, 0, 0);
      if (next.getTime() <= after) next.setHours(next.getHours() + 1);
      return next.getTime();
    case 'daily':
      next.setHours(hour, minute, 0, 0);
      if (next.getTime() <= after) next.setDate(next.getDate() + 1);
      return next.getTime();
    case 'weekly': {
      next.setHours(hour, minute, 0, 0);
      let daysUntil = (schedule.dayOfWeek ?? 1) - next.getDay();
      if (daysUntil < 0) daysUntil += 7;
      if (daysUntil === 0 && next.getTime() <= after) daysUntil = 7;
      next.setDate(next.getDate() + daysUntil);
      return next.getTime();
    }
    case 'weekdays':
      next.setHours(hour, minute, 0, 0);
      if (next.getTime() <= after) next.setDate(next.getDate() + 1);
      while (next.getDay() === 0 || next.getDay() === 6) next.setDate(next.getDate() + 1);
      return next.getTime();
  }
}

/** Encode the selected zone's wall time on a UTC calendar for calendar arithmetic. */
function wallTimeAt(formatter: Intl.DateTimeFormat, instant: number): number {
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

function resolveWallTime(formatter: Intl.DateTimeFormat, wallTime: number): number {
  // The offsets on either side span a transition, including a skipped day.
  const before = wallTime - 2 * DAY_MS;
  const after = wallTime + 2 * DAY_MS;
  const beforeOffset = wallTimeAt(formatter, before) - before;
  const afterOffset = wallTimeAt(formatter, after) - after;
  const earlier = wallTime - Math.max(beforeOffset, afterOffset);
  const later = wallTime - Math.min(beforeOffset, afterOffset);
  if (wallTimeAt(formatter, earlier) === wallTime) return earlier;
  if (wallTimeAt(formatter, later) === wallTime) return later;

  // Within a forward gap, find the first valid instant after the clock advances.
  let low = earlier;
  let high = later;
  while (high - low > 1000) {
    const mid = low + Math.floor((high - low) / 2000) * 1000;
    if (wallTimeAt(formatter, mid) < wallTime) low = mid;
    else high = mid;
  }
  return high;
}

/** The next timed occurrence strictly after `after`. */
export function computeNextRunAt(schedule: ScheduleSpec, after: number, timezone?: string): number {
  if (!Number.isFinite(new Date(after).getTime())) throw new RangeError('Invalid schedule reference time');
  const { hour = 0, minute = 0 } = schedule.time ?? {};
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new RangeError('Invalid schedule time');
  }
  const dayOfWeek = schedule.dayOfWeek ?? 1;
  if (schedule.frequency === 'weekly' && (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6)) {
    throw new RangeError('Invalid schedule weekday');
  }
  if (timezone === undefined) return computeLocalNextRunAt(schedule, after);

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    calendar: 'iso8601',
    numberingSystem: 'latn',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hourCycle: 'h23',
  });
  const next = new Date(wallTimeAt(formatter, after));
  const hourly = schedule.frequency === 'hourly';
  const weekly = schedule.frequency === 'weekly';
  if (hourly) next.setUTCMinutes(minute, 0, 0);
  else next.setUTCHours(hour, minute, 0, 0);
  if (weekly) {
    const daysUntil = (dayOfWeek - next.getUTCDay() + 7) % 7;
    next.setUTCDate(next.getUTCDate() + daysUntil);
  }

  for (;;) {
    if (schedule.frequency !== 'weekdays' || (next.getUTCDay() > 0 && next.getUTCDay() < 6)) {
      const instant = resolveWallTime(formatter, next.getTime());
      if (instant > after) return instant;
    }
    if (hourly) next.setUTCHours(next.getUTCHours() + 1);
    else next.setUTCDate(next.getUTCDate() + (weekly ? 7 : 1));
  }
}

export function computeTaskNextRunAt(
  task: Pick<ScheduledTask, 'schedule' | 'status' | 'timezone'>,
  after: number,
): number | undefined {
  const { schedule, status, timezone } = task;
  if (status === 'paused' || schedule.frequency === 'manual') return undefined;
  return computeNextRunAt({ ...schedule, frequency: schedule.frequency }, after, timezone);
}

/** Collapse missed slots into one immediate run and close interrupted history entries. */
export function applyCatchup(tasks: ScheduledTask[], now: number): CatchupResult {
  return tasks.map((task) => {
    const expected = task.nextRunAt ?? (task.lastRunAt === undefined ? undefined : computeTaskNextRunAt(task, task.lastRunAt));
    const missed = task.status === 'active' && task.schedule.frequency !== 'manual' && expected !== undefined && expected < now;
    return {
      ...task,
      nextRunAt: missed ? now : computeTaskNextRunAt(task, now),
      catchupPending: missed ? true : undefined,
      runs: task.runs.map((run) => run.status === 'running'
        ? { ...run, status: 'error', completedAt: now, error: 'App restarted during execution' }
        : run),
    };
  });
}
