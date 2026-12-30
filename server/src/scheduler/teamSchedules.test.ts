import { afterEach, beforeEach, expect, it } from 'vitest';
import type { TeamDefinition } from '@abu/protocol';
import type { ScheduledTask } from '@/types/schedule';
import { syncTeams } from '../daemon/teams';
import { registerDevice } from '../store/devices';
import { testStore } from '../testing/fixtures';
import { SqliteSchedules } from './stores';
import { endTeamScheduleRun, pauseFailingTeamSchedule } from './teamSchedules';

const team: TeamDefinition = { id: 'reports', name: 'Reports', leader: 'lead', members: ['reader'], missingMembers: 0, requirePlanApproval: false };
const task: ScheduledTask = {
  id: 'daily', name: 'Report', status: 'active', location: 'cloud', timezone: 'Asia/Shanghai', teamId: 'reports',
  schedule: { frequency: 'daily', time: { hour: 9, minute: 0 } }, prompt: 'Report', createdAt: 1, updatedAt: 1, totalRuns: 0, runs: [],
};

let fixture: ReturnType<typeof testStore>;
let schedules: SqliteSchedules;
let device: string;
let started: number;

beforeEach(() => {
  fixture = testStore();
  schedules = new SqliteSchedules(fixture.store);
  device = registerDevice(fixture.store, { publicKey: 'a'.repeat(64), name: 'Office', type: 'desktop', appVersion: '0.63.0', protocolVersion: 2 }).deviceId;
  started = 0;
});
afterEach(() => fixture.dispose());

/** Records a run of the schedule that ended this way and returns its id. */
function ended(...statuses: Array<'completed' | 'error'>): string {
  let id = '';
  for (const status of statuses) {
    started += 1;
    id = `run-${started}`;
    schedules.appendRun({ id, scheduledTaskId: task.id, conversationId: `c-${started}`, startedAt: started, completedAt: started, status });
  }
  return id;
}

it('pauses a schedule with a team after two failures in a row, once', () => {
  schedules.upsert(task);
  expect(endTeamScheduleRun(fixture.store, ended('error'), false)).toBeUndefined();
  expect(endTeamScheduleRun(fixture.store, ended('completed', 'error'), false)).toBeUndefined();
  expect(schedules.require(task.id).status).toBe('active');
  expect(endTeamScheduleRun(fixture.store, ended('error'), false)).toEqual({ kind: 'paused', name: 'Report' });
  expect(schedules.require(task.id)).toMatchObject({ status: 'paused', teamId: 'reports' });
  expect(schedules.require(task.id).nextRunAt).toBeUndefined();
  expect(endTeamScheduleRun(fixture.store, ended('error'), false)).toBeUndefined();
});

it('counts anew once the user has switched the schedule on and a run succeeded', () => {
  schedules.upsert(task);
  ended('error', 'error');
  expect(pauseFailingTeamSchedule(fixture.store, task.id)).toBe(true);
  schedules.upsert({ ...schedules.require(task.id), status: 'active' });
  expect(endTeamScheduleRun(fixture.store, ended('completed'), true)).toBeUndefined();
  expect(endTeamScheduleRun(fixture.store, ended('error'), false)).toBeUndefined();
  expect(schedules.require(task.id).status).toBe('active');
});

it('leaves a schedule without a team, and one that went back to a computer, as they are', () => {
  schedules.upsert({ ...task, teamId: undefined });
  expect(endTeamScheduleRun(fixture.store, ended('error', 'error'), false)).toBeUndefined();
  expect(schedules.require(task.id).status).toBe('active');
  schedules.upsert(task, device);
  schedules.release(task.id, device);
  expect(pauseFailingTeamSchedule(fixture.store, task.id)).toBe(false);
  expect(endTeamScheduleRun(fixture.store, 'run-of-a-conversation', false)).toBeUndefined();
});

it('says after a run that the team worked without a confirmed split, for a team that confirms it first', () => {
  schedules.upsert(task);
  syncTeams(fixture.store, device, [team]);
  expect(endTeamScheduleRun(fixture.store, ended('completed'), true)).toBeUndefined();
  syncTeams(fixture.store, device, [{ ...team, requirePlanApproval: true }]);
  expect(endTeamScheduleRun(fixture.store, ended('completed'), true)).toEqual({ kind: 'unconfirmed', name: 'Report', team: 'Reports' });
});
