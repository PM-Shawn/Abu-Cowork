// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useTriggerStore } from '@/stores/triggerStore';
import type { ScheduledTask } from '@/types/schedule';
import type { Trigger } from '@/types/trigger';
import { CloudDisconnectedError, CloudRpcError } from './client';
import { reconcileScheduleLocations, saveCloudSchedule, saveCloudTrigger, scheduleLocation, triggerLocation } from './scheduleLocation';

const local: ScheduledTask = {
  id: 'weekly', name: 'Weekly report', prompt: 'Summarize', schedule: { frequency: 'daily' },
  timezone: 'Asia/Shanghai', status: 'active', createdAt: 1, updatedAt: 2, totalRuns: 1,
  runs: [{ id: 'desktop-run', scheduledTaskId: 'weekly', conversationId: 'desktop-chat', startedAt: 2, status: 'completed' }],
};
const cloudSchedule: ScheduledTask = { ...local, location: 'cloud', runs: [], totalRuns: 0 };
const trigger: Trigger = {
  id: 'file-listener', name: 'Watch folder', status: 'active', location: 'cloud', timezone: 'Asia/Shanghai',
  source: { type: 'file', path: '.', cloudFolderId: 'shared', events: ['create'] },
  action: { prompt: 'Summarize' }, filter: { type: 'always' }, debounce: { enabled: false, windowSeconds: 0 },
  runs: [], totalRuns: 0, createdAt: 1, updatedAt: 2,
};

describe('desktop automation location', () => {
  const original = useScheduleStore.getState();
  const originalTrigger = useTriggerStore.getState();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00Z'));
    useScheduleStore.setState({ tasks: { [local.id]: local }, cloudTasks: {}, desktopHistory: {}, pendingAdoptions: {}, pendingReleases: {} });
    useTriggerStore.setState({ triggers: {}, cloudTriggers: {}, desktopHistory: {}, pendingAdoptions: {}, pendingReleases: {} });
  });

  afterEach(() => {
    useScheduleStore.setState(original);
    useTriggerStore.setState(originalTrigger);
    vi.useRealTimers();
  });

  it('keeps an existing task on this computer and uses cloud only when the workspace permits it', () => {
    expect(scheduleLocation({ connected: true })).toBe('cloud');
    expect(scheduleLocation({ connected: true, existing: 'device' })).toBe('device');
    expect(scheduleLocation({ connected: true, workspacePath: '/local/work' })).toBe('device');
  });

  it('uses the server copy after an interrupted adoption and keeps desktop history on this computer', async () => {
    const call = vi.fn(async (method: string) => {
      if (method === 'schedules.adopt') {
        expect(useScheduleStore.getState().pendingAdoptions[local.id]).toMatchObject({ serverId: 'server', definition: { location: 'cloud' } });
        throw new CloudDisconnectedError();
      }
      if (method === 'schedules.list') return { items: [cloudSchedule] };
      if (method === 'triggers.list') return { items: [] };
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const session = { call: call as never, serverId: 'server' };
    await expect(saveCloudSchedule(session, cloudSchedule)).rejects.toBeInstanceOf(CloudDisconnectedError);
    expect(useScheduleStore.getState().tasks[local.id]).toEqual(local);
    await reconcileScheduleLocations(session);

    const result = useScheduleStore.getState();
    expect(result.tasks[local.id]).toBeUndefined();
    expect(result.cloudTasks[local.id]).toEqual(cloudSchedule);
    expect(result.desktopHistory[local.id].runs).toEqual(local.runs);
    expect(result.pendingAdoptions[local.id]).toBeUndefined();
  });

  it('writes the device copy and restores its own history before deleting the released schedule', async () => {
    useScheduleStore.getState().receiveCloudTask(cloudSchedule);
    const cloudRun = { ...local.runs[0], id: 'cloud-run', conversationId: 'cloud-chat' };
    const draft = { ...cloudSchedule, location: 'device', workspacePath: '/local/report' } as const;
    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === 'schedules.release') {
        expect(useScheduleStore.getState().tasks[local.id]).toBeUndefined();
        return { schedule: { ...cloudSchedule, location: 'device', runs: [cloudRun], totalRuns: 1 } };
      }
      if (method === 'schedules.delete') {
        expect(params).toMatchObject({ scheduleId: local.id, releasedOnly: true });
        const persisted = JSON.parse(localStorage.getItem('abu-schedule')!);
        expect(persisted.state.tasks[local.id]).toMatchObject({ location: 'device', workspacePath: '/local/report', runs: local.runs });
        return { ok: true };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });
    await saveCloudSchedule({ call: call as never, serverId: 'server' }, draft);
    expect(call.mock.calls.map(([method]) => method)).toEqual(['schedules.release', 'schedules.delete']);
    expect(useScheduleStore.getState().pendingReleases).toEqual({});
  });

  it('recovers the edited desktop folder after the release response is interrupted and the store reloads', async () => {
    useTriggerStore.getState().receiveCloudTrigger(trigger);
    const draft = { ...trigger, location: 'device', source: { type: 'file', path: '/local/watch', events: ['create'] } } satisfies Trigger;
    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === 'triggers.release') throw new CloudDisconnectedError();
      if (method === 'triggers.list') return { items: [{ ...trigger, location: 'device' }] };
      if (method === 'triggers.delete') {
        expect(params).toMatchObject({ triggerId: trigger.id, releasedOnly: true });
        expect(useTriggerStore.getState().triggers[trigger.id].source).toEqual(draft.source);
        return { ok: true };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });
    const session = { call: call as never, serverId: 'server' };
    await expect(saveCloudTrigger(session, draft)).rejects.toBeInstanceOf(CloudDisconnectedError);
    const stored = localStorage.getItem('abu-triggers')!;
    useTriggerStore.setState({ triggers: {}, cloudTriggers: {}, pendingReleases: {} });
    localStorage.setItem('abu-triggers', stored);
    await useTriggerStore.persist.rehydrate();
    await reconcileScheduleLocations(session, ['triggers']);
    expect(useTriggerStore.getState().triggers[trigger.id].source).toEqual(draft.source);
    expect(useTriggerStore.getState().pendingReleases).toEqual({});
  });

  it('keeps the computer copy active after an adoption is rejected by the server', async () => {
    const error = new CloudRpcError(-32602, 'Invalid folder');
    const call = vi.fn(async () => { throw error; });
    await expect(saveCloudSchedule({ call: call as never, serverId: 'server' }, cloudSchedule)).rejects.toBe(error);
    expect(useScheduleStore.getState().tasks[local.id]).toEqual(local);
    expect(useScheduleStore.getState().pendingAdoptions).toEqual({});
  });

  it('uses the trigger source to decide its execution location', () => {
    expect(triggerLocation({ connected: true, source: 'im', existing: 'cloud' })).toBe('device');
    expect(triggerLocation({ connected: true, source: 'http' })).toBe('cloud');
    expect(triggerLocation({ connected: true, source: 'http', existing: 'device' })).toBe('device');
    expect(triggerLocation({ connected: true, source: 'file', cloudFolderId: 'shared' })).toBe('cloud');
    expect(triggerLocation({ connected: true, source: 'file' })).toBe('device');
  });

  it('replays the persisted adoption with the same request ID while the old connection is still preparing it', async () => {
    const localHttp: Trigger = { ...trigger, location: 'device', source: { type: 'http' } };
    const cloudHttp: Trigger = { ...localHttp, location: 'cloud' };
    useTriggerStore.setState({ triggers: { [localHttp.id]: localHttp } });
    const certificate = Promise.withResolvers<void>();
    const oldCall = vi.fn(async (_method: string, _params: unknown) => { throw new CloudDisconnectedError(); });
    await expect(saveCloudTrigger({ call: oldCall as never, serverId: 'server' }, cloudHttp)).rejects.toBeInstanceOf(CloudDisconnectedError);
    const persisted = localStorage.getItem('abu-triggers')!;
    useTriggerStore.setState({ pendingAdoptions: {}, triggers: {} });
    localStorage.setItem('abu-triggers', persisted);
    await useTriggerStore.persist.rehydrate();

    const newCall = vi.fn(async (method: string, params: unknown) => {
      if (method === 'triggers.list') return { items: [] };
      if (method === 'triggers.adopt') {
        expect(useTriggerStore.getState().pendingAdoptions[localHttp.id]).toBeDefined();
        expect(params).toEqual(oldCall.mock.calls[0][1]);
        certificate.resolve();
        await certificate.promise;
        return { trigger: cloudHttp };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });
    await reconcileScheduleLocations({ call: newCall as never, serverId: 'server' }, ['triggers']);
    expect(newCall.mock.calls.map(([method]) => method)).toEqual(['triggers.list', 'triggers.adopt']);
    expect(useTriggerStore.getState().triggers[localHttp.id]).toBeUndefined();
    expect(useTriggerStore.getState().cloudTriggers[localHttp.id]).toEqual(cloudHttp);
  });
});
