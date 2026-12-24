// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useInboxStore } from '@/stores/inboxStore';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useToastStore } from '@/stores/toastStore';
import { useTriggerStore } from '@/stores/triggerStore';
import type { ScheduledTask } from '@/types/schedule';
import { CloudDisconnectedError, CloudRpcError, type CloudEvent, type PairedServer } from './client';
import { cloudConnection, type CloudSnapshot } from './connection';

vi.mock('./bridge', async (importOriginal) => ({ ...(await importOriginal<typeof import('./bridge')>()), isCloudAvailable: () => true }));

const office: PairedServer = { deviceId: 'd1', serverId: 'office', serverName: 'Office', serverEndpointId: 'e1' };
const report: ScheduledTask = {
  id: 'report', name: 'Report', prompt: 'Summarize', status: 'active', location: 'cloud', timezone: 'Asia/Shanghai',
  schedule: { frequency: 'daily', time: { hour: 9, minute: 0 } }, createdAt: 1, updatedAt: 2, totalRuns: 0, runs: [],
};

describe('startAutomationConnection', () => {
  let snapshot: CloudSnapshot;
  let changed: () => void;
  let received: (event: CloudEvent) => void;
  let capabilities: string[];
  const call = vi.fn();

  function publish(next: CloudSnapshot) {
    snapshot = next;
    changed();
  }

  beforeEach(async () => {
    snapshot = { status: 'loading', server: null, revision: 0 };
    vi.spyOn(cloudConnection, 'start').mockResolvedValue();
    vi.spyOn(cloudConnection, 'getSnapshot').mockImplementation(() => snapshot);
    vi.spyOn(cloudConnection, 'subscribe').mockImplementation((listener) => { changed = listener; return () => {}; });
    vi.spyOn(cloudConnection, 'onEvent').mockImplementation((listener) => { received = listener; return () => {}; });
    vi.spyOn(cloudConnection, 'connectionClock').mockImplementation(() =>
      snapshot.status === 'connected' ? { hello: { dataEpoch: 'epoch-1' }, correction: 0 } as ReturnType<typeof cloudConnection.connectionClock> : null);
    vi.spyOn(cloudConnection, 'automationSession').mockImplementation(() =>
      snapshot.status === 'connected' ? { serverId: snapshot.server!.serverId, call, capabilities } : null);
    capabilities = ['schedules', 'triggers'];
    call.mockImplementation(async (method: string) => {
      if (method === 'schedules.list') return { items: [report] };
      if (method === 'triggers.list') return { items: [] };
      if (method === 'conversations.list') return { items: [], deletedIds: [], deletedCursor: 0 };
      throw new Error(`Unexpected RPC: ${method}`);
    });
    useScheduleStore.setState({ tasks: {}, cloudTasks: {}, desktopHistory: {}, pendingAdoptions: {}, pendingReleases: {} });
    useTriggerStore.setState({ triggers: {}, cloudTriggers: {}, desktopHistory: {}, pendingAdoptions: {}, pendingReleases: {} });
    useToastStore.setState({ toasts: [] });
    const { startAutomationConnection } = await import('./automationConnection');
    startAutomationConnection();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    call.mockReset();
  });

  it('reads the cloud automations and the conversations the server started once per connection and again after a run notification', async () => {
    const methods = () => call.mock.calls.map(([method]) => method).sort();
    publish({ status: 'connected', server: office, revision: 1 });
    await vi.waitFor(() => expect(useScheduleStore.getState().cloudTasks).toEqual({ report }));
    publish({ status: 'connected', server: office, revision: 1 });
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(3));
    expect(methods()).toEqual(['conversations.list', 'schedules.list', 'triggers.list']);

    received({ seq: 4, type: 'notification', payload: { kind: 'scheduleDone' } });
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(6));
    expect(methods()).toEqual(['conversations.list', 'conversations.list', 'schedules.list', 'schedules.list', 'triggers.list', 'triggers.list']);
  });

  it('reads the automations again when a cloud task made or changed one', async () => {
    publish({ status: 'connected', server: office, revision: 1 });
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(3));
    received({ seq: 4, type: 'automations.changed', payload: { kind: 'schedule' } });
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(6));
  });

  it('takes the to-dos of cloud tasks once connected and when one arrives, from a server that has them', async () => {
    useInboxStore.setState({ items: {} });
    capabilities.push('conversationTools');
    const answer = call.getMockImplementation()!;
    let waiting = [{ id: 't_1', conversationId: 'cloud-1', title: 'Book the venue', summary: 'Book the venue', createdAt: 1 }];
    call.mockImplementation(async (method: string) => {
      if (method === 'todos.pull') return { items: waiting };
      if (method !== 'todos.ack') return answer(method);
      waiting = [];
      return { ok: true };
    });
    publish({ status: 'connected', server: office, revision: 1 });
    await vi.waitFor(() => expect(Object.keys(useInboxStore.getState().items)).toEqual(['t_1']));
    await vi.waitFor(() => expect(waiting).toEqual([]));

    waiting = [{ id: 't_2', conversationId: 'cloud-1', title: 'Call Ann', summary: 'Call Ann', createdAt: 2 }];
    received({ seq: 5, type: 'todos.changed', payload: {} });
    await vi.waitFor(() => expect(Object.keys(useInboxStore.getState().items).sort()).toEqual(['t_1', 't_2']));
  });

  it('tells the person in the interface language why a cloud automation did not run, and reads the history again', async () => {
    publish({ status: 'connected', server: office, revision: 1 });
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(3));
    received({ seq: 5, type: 'automation.failed', payload: { kind: 'trigger', automationId: 'web', name: 'Alert', reason: 'eventTooLarge' } });
    received({ seq: 6, type: 'automation.failed', payload: { kind: 'schedule', automationId: 'report', name: 'Report', reason: 'eventQueueFull' } });
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(9));
    expect(useToastStore.getState().toasts.map(({ type, title, message }) => ({ type, title, message }))).toEqual([
      { type: 'error', title: 'Trigger "Alert" failed', message: 'The event carried too much data and did not run. Have the sender send only what the task needs.' },
      { type: 'error', title: 'Task "Report" failed', message: 'Too many events were waiting for the previous run to finish, so this one did not run.' },
    ]);
  });

  it('says that a schedule with a team was paused after its second failure', async () => {
    publish({ status: 'connected', server: office, revision: 1 });
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(3));
    received({ seq: 5, type: 'automation.failed', payload: { kind: 'schedule', automationId: 'report', name: 'Report', reason: 'teamUnavailable', paused: true } });
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(6));
    expect(useToastStore.getState().toasts.map(({ type, title }) => ({ type, title }))).toEqual([
      { type: 'error', title: 'Task "Report" failed' },
      { type: 'warning', title: 'Scheduled task "Report" failed twice in a row and was paused. Resume it in Automation once fixed.' },
    ]);
  });

  it('forgets the previous server\'s automations when another server is paired', async () => {
    publish({ status: 'connected', server: office, revision: 1 });
    await vi.waitFor(() => expect(useScheduleStore.getState().cloudTasks).toEqual({ report }));
    publish({ status: 'offline', server: { ...office, serverId: 'home' }, revision: 1 });
    expect(useScheduleStore.getState().cloudTasks).toEqual({});
  });

  it('shows a refusal from the server and stays quiet about a lost connection', async () => {
    const answer = call.getMockImplementation()!;
    let refusal: Error | undefined = new CloudRpcError(-32603, 'Server is busy');
    call.mockImplementation(async (method: string) => {
      const error = method === 'schedules.list' ? refusal : undefined;
      refusal = method === 'schedules.list' ? undefined : refusal;
      if (error) throw error;
      return answer(method);
    });
    const schedulesRead = () => call.mock.calls.filter(([method]) => method === 'schedules.list').length;
    publish({ status: 'connected', server: office, revision: 1 });
    await vi.waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    expect(useToastStore.getState().toasts[0]).toMatchObject({ type: 'error', title: 'Could not load cloud automations' });
    expect(JSON.stringify(useToastStore.getState().toasts)).not.toContain('Server is busy');

    refusal = new CloudDisconnectedError();
    publish({ status: 'connected', server: office, revision: 2 });
    await vi.waitFor(() => expect(schedulesRead()).toBe(2));
    refusal = new CloudRpcError(-32601, 'schedules.list is not available on this server');
    publish({ status: 'connected', server: office, revision: 3 });
    await vi.waitFor(() => expect(schedulesRead()).toBe(3));
    publish({ status: 'connected', server: office, revision: 4 });
    publish({ status: 'connected', server: office, revision: 4 });
    await vi.waitFor(() => expect(useScheduleStore.getState().cloudTasks).toEqual({ report }));
    expect(schedulesRead()).toBe(4);
    expect(useToastStore.getState().toasts).toHaveLength(1);
  });

  it('keeps RPC names out of save errors', async () => {
    const { reportAutomationError } = await import('./automationConnection');
    reportAutomationError(new CloudRpcError(-32603, 'schedules.save failed'));
    reportAutomationError(new CloudDisconnectedError());
    expect(useToastStore.getState().toasts.map(({ message }) => message).sort()).toEqual([
      'Check the server connection and try again.', 'The server did not complete this. Try again later.',
    ]);
  });
});
