import { describe, expect, it } from 'vitest';
import { applyCatchup, computeNextRunAt, type ScheduleSpec } from './nextRun';

describe('computeNextRunAt', () => {
  const shanghai = 'Asia/Shanghai';
  const newYork = 'America/New_York';

  it('recognizes a persisted first occurrence missed while the host was off', () => {
    const due = Date.parse('2026-03-05T01:00:00Z');
    const [task] = applyCatchup([{
      id: 'new', name: 'Report', prompt: 'Report', createdAt: due - 1, updatedAt: due - 1, status: 'active',
      timezone: shanghai, schedule: { frequency: 'daily', time: { hour: 9, minute: 0 } }, nextRunAt: due, runs: [], totalRuns: 0,
    }], due + 1);
    expect(task.catchupPending).toBe(true);
  });

  it('uses Shanghai calendar time when the process is in UTC', () => {
    const schedule: ScheduleSpec = { frequency: 'daily', time: { hour: 9, minute: 0 } };
    expect(computeNextRunAt(schedule, Date.parse('2026-01-15T00:00:00Z'), shanghai))
      .toBe(Date.parse('2026-01-15T01:00:00Z'));
  });

  it('runs at the first valid wall time after the spring gap', () => {
    const schedule: ScheduleSpec = { frequency: 'daily', time: { hour: 2, minute: 30 } };
    const gapEnd = Date.parse('2026-03-08T07:00:00Z');
    expect(computeNextRunAt(schedule, gapEnd - 1, newYork)).toBe(gapEnd);
    expect(computeNextRunAt(schedule, gapEnd, newYork)).toBe(Date.parse('2026-03-09T06:30:00Z'));
  });

  it('uses the first occurrence of a repeated fall wall time', () => {
    const schedule: ScheduleSpec = { frequency: 'daily', time: { hour: 1, minute: 30 } };
    const firstOccurrence = Date.parse('2026-11-01T05:30:00Z');
    expect(computeNextRunAt(schedule, firstOccurrence - 1, newYork)).toBe(firstOccurrence);
    expect(computeNextRunAt(schedule, firstOccurrence, newYork)).toBe(Date.parse('2026-11-02T06:30:00Z'));
    expect(computeNextRunAt(schedule, Date.parse('2026-11-01T06:20:00Z'), newYork))
      .toBe(Date.parse('2026-11-02T06:30:00Z'));
  });

  it('honors weekly and weekday dates in the selected zone', () => {
    const fridayEveningInShanghai = Date.parse('2026-03-06T15:00:00Z');
    for (const frequency of ['weekly', 'weekdays'] as const) {
      expect(computeNextRunAt({ frequency, dayOfWeek: 1, time: { hour: 9, minute: 0 } }, fridayEveningInShanghai, shanghai))
        .toBe(Date.parse('2026-03-09T01:00:00Z'));
    }
  });

  it('collapses skipped hourly slots at the gap boundary and skips duplicate fall slots', () => {
    const schedule: ScheduleSpec = { frequency: 'hourly', time: { hour: 0, minute: 30 } };
    expect(computeNextRunAt(schedule, Date.parse('2026-03-08T06:50:00Z'), newYork))
      .toBe(Date.parse('2026-03-08T07:00:00Z'));
    expect(computeNextRunAt(schedule, Date.parse('2026-11-01T05:30:00Z'), newYork))
      .toBe(Date.parse('2026-11-01T07:30:00Z'));
  });

  it('uses process calendar time when the schedule has no time zone', () => {
    const after = new Date(2026, 2, 6, 18).getTime();
    expect(computeNextRunAt({ frequency: 'weekdays', time: { hour: 9, minute: 0 } }, after))
      .toBe(new Date(2026, 2, 9, 9).getTime());
  });

  it('rejects invalid calendar values and time zones', () => {
    const after = Date.parse('2026-01-15T00:00:00Z');
    expect(() => computeNextRunAt({ frequency: 'daily' }, NaN, newYork)).toThrow(RangeError);
    expect(() => computeNextRunAt({ frequency: 'weekly', dayOfWeek: NaN }, after, newYork)).toThrow(RangeError);
    expect(() => computeNextRunAt({ frequency: 'hourly', time: { hour: 0, minute: 60 } }, after, newYork))
      .toThrow(RangeError);
    expect(() => computeNextRunAt({ frequency: 'daily' }, after, 'Invalid/Timezone')).toThrow(RangeError);
  });
});
