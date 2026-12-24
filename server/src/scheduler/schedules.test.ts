import { RpcErrorCode } from '@abu/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ScheduledTask } from '@/types/schedule';
import type { Trigger } from '@/types/trigger';
import { syncTeams } from '../daemon/teams';
import { MethodRouter, type MethodContext } from '../link/session';
import { registerDevice } from '../store/devices';
import { testStore } from '../testing/fixtures';
import { registerAutomationMethods } from './schedules';
import { SqliteSchedules, SqliteTriggers } from './stores';

const requestId = '00000000-0000-4000-8000-000000000001';
const context = { device: { deviceId: 'office' }, afterReply: () => {} } as unknown as MethodContext;
const task: ScheduledTask = {
  id: 'daily', name: 'Report', status: 'active', location: 'cloud', timezone: 'Asia/Shanghai',
  schedule: { frequency: 'daily', time: { hour: 9, minute: 0 } }, prompt: 'Report',
  createdAt: 1, updatedAt: 1, totalRuns: 0, runs: [],
};
const trigger: Trigger = {
  id: 'web', name: 'Alert', status: 'active', location: 'cloud', timezone: 'UTC', source: { type: 'http' },
  action: { prompt: 'Read $EVENT_DATA' }, filter: { type: 'always' }, debounce: { enabled: false, windowSeconds: 0 },
  createdAt: 1, updatedAt: 1, runs: [], totalRuns: 0,
};

let fixture: ReturnType<typeof testStore>;
let router: MethodRouter;
let orders: number;

beforeEach(() => {
  fixture = testStore();
  router = new MethodRouter();
  orders = 0;
  registerAutomationMethods(router, {
    schedules: new SqliteSchedules(fixture.store), triggers: new SqliteTriggers(fixture.store), origin: () => 'https://example.test',
    ensureCertificate: async () => { orders += 1; }, sourcesChanged: () => {}, checkSource: async () => {},
  });
});

afterEach(() => fixture.dispose());

async function refusal(work: () => unknown): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  return undefined;
}

async function saveTrigger(method: 'triggers.upsert' | 'triggers.adopt', value: Trigger) {
  const params = { trigger: value, clientRequestId: requestId };
  context.prepared = await router.preparation(method)!(params as never, context);
  return router.get(method)!(params as never, context);
}

it('saves a schedule with a team it has, and lets one whose team is gone be edited', async () => {
  const save = (method: 'schedules.upsert' | 'schedules.adopt', changed: Partial<ScheduledTask>) =>
    refusal(() => router.get(method)!({ schedule: { ...task, ...changed }, clientRequestId: requestId } as never, context));
  const saved = () => new SqliteSchedules(fixture.store).list().map(({ name, teamId }) => ({ name, teamId }));
  for (const method of ['schedules.upsert', 'schedules.adopt'] as const) {
    expect(await save(method, { teamId: 'reports' })).toMatchObject({ code: RpcErrorCode.invalidParams });
  }
  expect(saved()).toEqual([]);
  const { deviceId } = registerDevice(fixture.store, { publicKey: 'Office', name: 'Office', type: 'desktop', appVersion: '0.63.0', protocolVersion: 2 });
  syncTeams(fixture.store, deviceId, [{ id: 'reports', name: 'Reports', leader: 'lead', members: [], missingMembers: 0, requirePlanApproval: false }]);
  expect(await save('schedules.upsert', { teamId: 'reports' })).toBeUndefined();
  syncTeams(fixture.store, deviceId, []);
  expect(await save('schedules.upsert', { name: 'Weekly', teamId: 'reports' })).toBeUndefined();
  expect(saved()).toEqual([{ name: 'Weekly', teamId: 'reports' }]);
  expect(await save('schedules.upsert', { teamId: 'another' })).toMatchObject({ code: RpcErrorCode.invalidParams });
  expect(await save('schedules.upsert', { id: 'second', teamId: 'reports' })).toMatchObject({ code: RpcErrorCode.invalidParams });
});

it('refuses a time zone the server cannot use, for paused and manual schedules too, and keeps valid ones', async () => {
  const invalid = { code: RpcErrorCode.invalidParams, message: 'Unknown time zone Abc/Def' };
  for (const method of ['schedules.upsert', 'schedules.adopt'] as const) {
    for (const changed of [{}, { status: 'paused' }, { schedule: { frequency: 'manual' } }] as const) {
      const schedule = { ...task, ...changed, timezone: 'Abc/Def' };
      expect(await refusal(() => router.get(method)!({ schedule, clientRequestId: requestId } as never, context))).toMatchObject(invalid);
    }
  }
  for (const method of ['triggers.upsert', 'triggers.adopt'] as const) {
    expect(await refusal(() => saveTrigger(method, { ...trigger, timezone: 'Abc/Def' }))).toMatchObject(invalid);
    expect(await refusal(() => router.get(method)!({ trigger: { ...trigger, timezone: 'Abc/Def' }, clientRequestId: requestId } as never, context)))
      .toMatchObject(invalid);
  }
  expect(orders).toBe(0);
  expect(new SqliteSchedules(fixture.store).list()).toEqual([]);
  expect(new SqliteTriggers(fixture.store).list()).toEqual([]);

  router.get('schedules.upsert')!({ schedule: { ...task, status: 'paused' }, clientRequestId: requestId } as never, context);
  await saveTrigger('triggers.upsert', trigger);
  expect(orders).toBe(1);
  expect(new SqliteSchedules(fixture.store).list().map(item => item.timezone)).toEqual(['Asia/Shanghai']);
  expect(new SqliteTriggers(fixture.store).list().map(item => item.timezone)).toEqual(['UTC']);
});
