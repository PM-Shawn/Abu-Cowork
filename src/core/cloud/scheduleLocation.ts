import { methods } from '@abu/protocol';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useTriggerStore } from '@/stores/triggerStore';
import type { AutomationHandover, AutomationLocation, ScheduledTask } from '@/types/schedule';
import type { Trigger, TriggerSourceType } from '@/types/trigger';
import { CloudRpcError, type CloudClient } from './client';

export interface AutomationSession {
  serverId: string;
  call: CloudClient['call'];
}

export function scheduleLocation({ connected, existing, workspacePath }: {
  connected: boolean;
  existing?: AutomationLocation;
  workspacePath?: string;
}): AutomationLocation {
  return workspacePath ? 'device' : existing ?? (connected ? 'cloud' : 'device');
}

export function triggerLocation({ connected, existing, workspacePath, source, cloudFolderId }: {
  connected: boolean;
  existing?: AutomationLocation;
  workspacePath?: string;
  source: TriggerSourceType;
  cloudFolderId?: string;
}): AutomationLocation {
  if (source === 'im') return 'device';
  if (source === 'file') return cloudFolderId ? 'cloud' : 'device';
  if (source === 'http') return existing ?? (connected ? 'cloud' : 'device');
  return scheduleLocation({ connected, existing, workspacePath });
}

export function automationTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * One kind of automation (schedules or triggers) as this computer and the server hold it.
 * A handover is persisted before its request is sent, so a lost response is resolved by the
 * next reconciliation: the server's `location` decides which copy remains.
 */
interface AutomationKind<T extends { id: string; location?: AutomationLocation }> {
  device(): Record<string, T>;
  pendingAdoptions(): Record<string, AutomationHandover<T>>;
  pendingReleases(): Record<string, AutomationHandover<T>>;
  beginAdoption(handover: AutomationHandover<T>): void;
  finishAdoption(id: string): void;
  beginRelease(handover: AutomationHandover<T>): void;
  finishRelease(id: string): void;
  /** Stores the server's copy and moves a device copy with the same id into this computer's history. */
  receiveCloud(item: T): void;
  /** Writes the device copy and gives it back the history kept on this computer. */
  receiveDevice(item: T): void;
  replaceCloud(items: T[]): void;
  removeCloud(id: string): void;
  setCloudStatus(id: string, paused: boolean): void;
  cloudDefinition(draft: T): T;
  list(session: AutomationSession): Promise<T[]>;
  upsert(session: AutomationSession, definition: T, clientRequestId: string): Promise<T>;
  adopt(session: AutomationSession, definition: T, clientRequestId: string): Promise<T>;
  release(session: AutomationSession, id: string, clientRequestId: string): Promise<void>;
  remove(session: AutomationSession, id: string, releasedOnly: boolean): Promise<void>;
  pause(session: AutomationSession, id: string, paused: boolean): Promise<void>;
}

const requestId = () => crypto.randomUUID();

const schedules: AutomationKind<ScheduledTask> = {
  device: () => useScheduleStore.getState().tasks,
  pendingAdoptions: () => useScheduleStore.getState().pendingAdoptions,
  pendingReleases: () => useScheduleStore.getState().pendingReleases,
  beginAdoption: (handover) => useScheduleStore.getState().beginAdoption(handover),
  finishAdoption: (id) => useScheduleStore.getState().finishAdoption(id),
  beginRelease: (handover) => useScheduleStore.getState().beginRelease(handover),
  finishRelease: (id) => useScheduleStore.getState().finishRelease(id),
  receiveCloud: (item) => useScheduleStore.getState().receiveCloudTask(item),
  receiveDevice: (item) => useScheduleStore.getState().receiveDeviceTask(item),
  replaceCloud: (items) => useScheduleStore.setState({ cloudTasks: Object.fromEntries(items.map((item) => [item.id, item])) }),
  removeCloud: (id) => useScheduleStore.setState((state) => {
    const cloudTasks = { ...state.cloudTasks };
    delete cloudTasks[id];
    return { cloudTasks, selectedTaskId: state.selectedTaskId === id ? null : state.selectedTaskId };
  }),
  setCloudStatus: (id, paused) => {
    const task = useScheduleStore.getState().cloudTasks[id];
    if (task) useScheduleStore.getState().receiveCloudTask({ ...task, status: paused ? 'paused' : 'active' });
  },
  cloudDefinition: (draft) => {
    const { catchupPending: _catchup, ...fields } = draft;
    return methods['schedules.upsert'].params.shape.schedule.parse({
      ...fields, location: 'cloud', timezone: draft.timezone ?? automationTimezone(),
      outputChannelId: undefined, outputChatIds: undefined, outputUserIds: undefined,
      runs: [], totalRuns: 0, lastRunAt: undefined, nextRunAt: undefined,
    }) as ScheduledTask;
  },
  list: async (session) => (await session.call('schedules.list', {})).items,
  upsert: async (session, schedule, clientRequestId) =>
    (await session.call('schedules.upsert', { schedule: schedule as never, clientRequestId })).schedule,
  adopt: async (session, schedule, clientRequestId) =>
    (await session.call('schedules.adopt', { schedule: schedule as never, clientRequestId })).schedule,
  release: async (session, scheduleId, clientRequestId) => {
    await session.call('schedules.release', { scheduleId, clientRequestId });
  },
  remove: async (session, scheduleId, releasedOnly) => {
    await session.call('schedules.delete', { scheduleId, ...(releasedOnly ? { releasedOnly } : {}), clientRequestId: requestId() });
  },
  pause: async (session, scheduleId, paused) => {
    await session.call('schedules.pause', { scheduleId, paused, clientRequestId: requestId() });
  },
};

const triggers: AutomationKind<Trigger> = {
  device: () => useTriggerStore.getState().triggers,
  pendingAdoptions: () => useTriggerStore.getState().pendingAdoptions,
  pendingReleases: () => useTriggerStore.getState().pendingReleases,
  beginAdoption: (handover) => useTriggerStore.getState().beginAdoption(handover),
  finishAdoption: (id) => useTriggerStore.getState().finishAdoption(id),
  beginRelease: (handover) => useTriggerStore.getState().beginRelease(handover),
  finishRelease: (id) => useTriggerStore.getState().finishRelease(id),
  receiveCloud: (item) => useTriggerStore.getState().receiveCloudTrigger(item),
  receiveDevice: (item) => useTriggerStore.getState().receiveDeviceTrigger(item),
  replaceCloud: (items) => useTriggerStore.setState({ cloudTriggers: Object.fromEntries(items.map((item) => [item.id, item])) }),
  removeCloud: (id) => useTriggerStore.setState((state) => {
    const cloudTriggers = { ...state.cloudTriggers };
    delete cloudTriggers[id];
    return { cloudTriggers, selectedTriggerId: state.selectedTriggerId === id ? null : state.selectedTriggerId };
  }),
  setCloudStatus: (id, paused) => {
    const trigger = useTriggerStore.getState().cloudTriggers[id];
    if (trigger) useTriggerStore.getState().receiveCloudTrigger({ ...trigger, status: paused ? 'paused' : 'active' });
  },
  cloudDefinition: (draft) => methods['triggers.upsert'].params.shape.trigger.parse({
    ...draft, location: 'cloud', timezone: draft.timezone ?? automationTimezone(),
    output: undefined, runs: [], totalRuns: 0, lastTriggeredAt: undefined,
  }) as Trigger,
  list: async (session) => (await session.call('triggers.list', {})).items,
  upsert: async (session, trigger, clientRequestId) =>
    (await session.call('triggers.upsert', { trigger: trigger as never, clientRequestId })).trigger,
  adopt: async (session, trigger, clientRequestId) =>
    (await session.call('triggers.adopt', { trigger: trigger as never, clientRequestId })).trigger,
  release: async (session, triggerId, clientRequestId) => {
    await session.call('triggers.release', { triggerId, clientRequestId });
  },
  remove: async (session, triggerId, releasedOnly) => {
    await session.call('triggers.delete', { triggerId, ...(releasedOnly ? { releasedOnly } : {}), clientRequestId: requestId() });
  },
  pause: async (session, triggerId, paused) => {
    await session.call('triggers.pause', { triggerId, paused, clientRequestId: requestId() });
  },
};

// Keep list snapshots and mutations in order on this computer.
let previousOperation: Promise<unknown> = Promise.resolve();

function ordered<T>(operation: () => Promise<T>): Promise<T> {
  const result = previousOperation.then(operation, operation);
  previousOperation = result;
  return result;
}

/** A refusal from the server ends the handover; a lost connection leaves it for reconciliation. */
async function handover<T>(send: () => Promise<T>, refused: () => void): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (error instanceof CloudRpcError) refused();
    throw error;
  }
}

async function adopt<T extends { id: string; location?: AutomationLocation }>(
  kind: AutomationKind<T>, session: AutomationSession, pending: AutomationHandover<T>,
): Promise<void> {
  const { id } = pending.definition;
  const adopted = await handover(() => kind.adopt(session, pending.definition, pending.clientRequestId), () => kind.finishAdoption(id));
  kind.receiveCloud(adopted);
}

/** The device copy is written before the server's copy is deleted, so one copy always remains. */
async function completeRelease<T extends { id: string; location?: AutomationLocation }>(
  kind: AutomationKind<T>, session: AutomationSession, deviceCopy: T,
): Promise<void> {
  if (!kind.device()[deviceCopy.id]) kind.receiveDevice(deviceCopy);
  await kind.remove(session, deviceCopy.id, true);
  kind.finishRelease(deviceCopy.id);
}

function save<T extends { id: string; location?: AutomationLocation }>(
  kind: AutomationKind<T>, session: AutomationSession, draft: T,
): Promise<void> {
  return ordered(async () => {
    const { id } = draft;
    if (draft.location === 'device') {
      const pending = { serverId: session.serverId, clientRequestId: requestId(), definition: draft };
      kind.beginRelease(pending);
      await handover(() => kind.release(session, id, pending.clientRequestId), () => kind.finishRelease(id));
      await completeRelease(kind, session, draft);
      return;
    }
    const definition = kind.cloudDefinition(draft);
    if (kind.device()[id]) {
      const pending = { serverId: session.serverId, clientRequestId: requestId(), definition };
      kind.beginAdoption(pending);
      await adopt(kind, session, pending);
      return;
    }
    kind.receiveCloud(await kind.upsert(session, definition, requestId()));
  });
}

async function reconcile<T extends { id: string; location?: AutomationLocation }>(
  kind: AutomationKind<T>, session: AutomationSession,
): Promise<void> {
  const items = await kind.list(session);
  const onServer = new Map(items.map((item) => [item.id, item]));
  kind.replaceCloud(items.filter((item) => item.location === 'cloud'));
  for (const item of items) {
    if (item.location === 'cloud') {
      kind.receiveCloud(item);
      continue;
    }
    // Released to this computer and not yet deleted on the server.
    const pending = kind.pendingReleases()[item.id];
    const deviceCopy = pending?.serverId === session.serverId ? pending.definition : kind.device()[item.id] ?? item;
    await completeRelease(kind, session, deviceCopy);
  }
  for (const pending of Object.values(kind.pendingReleases())) {
    if (pending.serverId === session.serverId && onServer.get(pending.definition.id)?.location !== 'device') {
      kind.finishRelease(pending.definition.id);
    }
  }
  for (const pending of Object.values(kind.pendingAdoptions())) {
    if (pending.serverId !== session.serverId) continue;
    const { id } = pending.definition;
    // The server has no copy: the adoption never arrived, or is still being prepared. The same
    // request id makes the server answer it once.
    if (!onServer.has(id) && kind.device()[id]) await adopt(kind, session, pending);
    else if (onServer.get(id)?.location !== 'cloud') kind.finishAdoption(id);
  }
}

export function saveCloudSchedule(session: AutomationSession, draft: ScheduledTask): Promise<void> {
  return save(schedules, session, draft);
}

export function saveCloudTrigger(session: AutomationSession, draft: Trigger): Promise<void> {
  return save(triggers, session, draft);
}

export function pauseCloudSchedule(session: AutomationSession, scheduleId: string, paused: boolean): Promise<void> {
  return ordered(async () => {
    await schedules.pause(session, scheduleId, paused);
    schedules.setCloudStatus(scheduleId, paused);
  });
}

export function pauseCloudTrigger(session: AutomationSession, triggerId: string, paused: boolean): Promise<void> {
  return ordered(async () => {
    await triggers.pause(session, triggerId, paused);
    triggers.setCloudStatus(triggerId, paused);
  });
}

export function deleteCloudSchedule(session: AutomationSession, scheduleId: string): Promise<void> {
  return ordered(async () => {
    await schedules.remove(session, scheduleId, false);
    schedules.removeCloud(scheduleId);
  });
}

export function deleteCloudTrigger(session: AutomationSession, triggerId: string): Promise<void> {
  return ordered(async () => {
    await triggers.remove(session, triggerId, false);
    triggers.removeCloud(triggerId);
  });
}

/** Runs when the computer connects: the server's `location` decides which copy remains. */
export function reconcileScheduleLocations(session: AutomationSession, capabilities: readonly string[] = ['schedules', 'triggers']): Promise<void> {
  return ordered(async () => {
    if (capabilities.includes('schedules')) await reconcile(schedules, session);
    if (capabilities.includes('triggers')) await reconcile(triggers, session);
  });
}
