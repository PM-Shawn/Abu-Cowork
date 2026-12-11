import { methods, RpcErrorCode } from '@abu/protocol';
import type { z } from 'zod';
import { RpcFailure } from '../link/rpcFailure';
import type { MethodContext, MethodRouter } from '../link/session';
import type { FileSource } from '@/types/trigger';
import type { SqliteSchedules, SqliteTriggers } from './stores';

interface AutomationMethods {
  schedules: SqliteSchedules;
  triggers: SqliteTriggers;
  origin(): string;
  ensureCertificate(): Promise<void>;
  sourcesChanged(): void;
  /** Refuses a file source the server could not watch. */
  checkSource(source: FileSource): Promise<void>;
}

type ScheduleInput = z.output<typeof methods['schedules.upsert']['params']>;
type TriggerInput = z.output<typeof methods['triggers.upsert']['params']>;

/** The protocol checks a time zone's form; the server's time zone data decides whether it exists. */
function requireTimezone(timezone: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new RpcFailure(RpcErrorCode.invalidParams, `Unknown time zone ${timezone}`);
  }
}

export function registerAutomationMethods(router: MethodRouter, services: AutomationMethods) {
  const { schedules, triggers } = services;
  router.register('cloudFolders.list', () => methods['cloudFolders.list'].result.parse({
    items: schedules.store.db.prepare('SELECT id,name,created_at AS createdAt FROM cloud_folders WHERE deleted_at IS NULL ORDER BY name,id').all(),
  }));
  function requireFolder(id?: string) {
    if (id && !schedules.store.db.prepare('SELECT id FROM cloud_folders WHERE id=? AND deleted_at IS NULL').get(id)) {
      throw new RpcFailure(RpcErrorCode.notFound, 'Cloud folder not found');
    }
  }
  function saveSchedule({ schedule }: ScheduleInput, { device }: MethodContext) {
    requireTimezone(schedule.timezone);
    requireFolder(schedule.cloudFolderId);
    schedules.upsert(schedule, device.deviceId);
    return methods['schedules.upsert'].result.parse({ schedule: schedules.require(schedule.id) });
  }
  router.register('schedules.upsert', saveSchedule);
  router.register('schedules.adopt', saveSchedule);
  router.register('schedules.list', (_, { device }) =>
    methods['schedules.list'].result.parse({ items: schedules.list(device.deviceId) }));
  router.register('schedules.release', ({ scheduleId }, { device }) =>
    methods['schedules.release'].result.parse({ schedule: schedules.release(scheduleId, device.deviceId) }));
  router.register('schedules.pause', ({ scheduleId, paused }, { device }) => {
    const task = schedules.require(scheduleId);
    schedules.upsert({ ...task, status: paused ? 'paused' : 'active' }, device.deviceId);
    return { ok: true };
  });
  router.register('schedules.delete', ({ scheduleId, releasedOnly }, { device }) => {
    schedules.deleteFor(scheduleId, device.deviceId, releasedOnly === true);
    return { ok: true };
  });

  async function prepare({ trigger }: TriggerInput) {
    requireTimezone(trigger.timezone);
    requireFolder(trigger.action.cloudFolderId);
    if (trigger.source.type === 'file') {
      requireFolder(trigger.source.cloudFolderId);
      await services.checkSource(trigger.source);
    }
    if (trigger.source.type === 'http') await services.ensureCertificate();
  }
  function saveTrigger({ trigger }: TriggerInput, { device, afterReply }: MethodContext) {
    requireTimezone(trigger.timezone);
    requireFolder(trigger.action.cloudFolderId);
    if (trigger.source.type === 'file') requireFolder(trigger.source.cloudFolderId);
    triggers.upsert(trigger, device.deviceId);
    afterReply(services.sourcesChanged);
    return methods['triggers.upsert'].result.parse({ trigger: triggers.require(trigger.id) });
  }
  router.registerPrepared('triggers.upsert', prepare, saveTrigger);
  router.registerPrepared('triggers.adopt', prepare, saveTrigger);
  router.register('triggers.list', (_, { device }) =>
    methods['triggers.list'].result.parse({ items: triggers.list(device.deviceId) }));
  router.register('triggers.release', ({ triggerId }, { device, afterReply }) => {
    const trigger = triggers.release(triggerId, device.deviceId);
    afterReply(services.sourcesChanged);
    return methods['triggers.release'].result.parse({ trigger });
  });
  router.register('triggers.pause', ({ triggerId, paused }, { device, afterReply }) => {
    const trigger = triggers.require(triggerId);
    triggers.upsert({ ...trigger, status: paused ? 'paused' : 'active' }, device.deviceId);
    afterReply(services.sourcesChanged);
    return { ok: true };
  });
  router.register('triggers.delete', ({ triggerId, releasedOnly }, { device, afterReply }) => {
    triggers.deleteFor(triggerId, device.deviceId, releasedOnly === true);
    afterReply(services.sourcesChanged);
    return { ok: true };
  });
  router.register('triggers.webhookUrl', ({ triggerId }) => ({ url: triggers.webhookUrl(triggerId, services.origin()) }));
}
