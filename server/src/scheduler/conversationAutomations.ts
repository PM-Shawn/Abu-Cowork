import { createHash } from 'node:crypto';
import { methods } from '@abu/protocol';
import type { workerAutomationMethods, WorkerScheduleDraft, WorkerScheduleItem, WorkerTriggerDraft, WorkerTriggerItem } from '@abu/protocol/worker-automations';
import type { ScheduledTask } from '@/types/schedule';
import type { Trigger } from '@/types/trigger';
import { RpcFailure } from '../link/rpcFailure';
import type { DaemonParams as Params } from '../worker/daemonChannel';
import type { AutomationChecks } from './schedules';
import type { SqliteSchedules, SqliteTriggers } from './stores';

/** The automations a conversation makes and changes. The person sees the same ones on the automation page. */

export interface ConversationAutomationOptions {
  schedules: SqliteSchedules;
  triggers: SqliteTriggers;
  checks: AutomationChecks;
  sourcesChanged(): void;
  /** The person's time zone. */
  timezone(): string;
  /** The computer a run belongs to, which an automation made in it belongs to as well. */
  computer(runId: string): string | undefined;
  changed(kind: AutomationKind): void;
}

export type AutomationKind = 'schedule' | 'trigger';

export interface AutomationOwner { conversationId: string; runId: string }

function idFor({ conversationId, runId }: AutomationOwner, toolUseId: string): string {
  return 'a_' + createHash('sha256').update(JSON.stringify([conversationId, runId, toolUseId])).digest('hex').slice(0, 32);
}

function scheduleItem({ id, name, description, prompt, schedule, skillName, status, timezone, totalRuns, nextRunAt }: ScheduledTask): WorkerScheduleItem {
  return { id, name, prompt, schedule, status, totalRuns, ...(description !== undefined && { description }), ...(skillName !== undefined && { skillName }),
    ...(timezone !== undefined && { timezone }), ...(nextRunAt !== undefined && { nextRunAt }) };
}

function triggerItem({ id, name, description, source, filter, action, debounce, status, timezone, totalRuns, lastTriggeredAt }: Trigger): WorkerTriggerItem {
  if (source.type === 'im') throw new Error('A cloud trigger cannot listen to a chat');
  return { id, name, filter, debounce, status, totalRuns,
    source: source.type === 'file'
      ? { type: 'file', path: source.path, events: source.events, ...(source.pattern !== undefined && { pattern: source.pattern }) } : source,
    action: { prompt: action.prompt, ...(action.skillName !== undefined && { skillName: action.skillName }) },
    ...(description !== undefined && { description }), ...(timezone !== undefined && { timezone }), ...(lastTriggeredAt !== undefined && { lastTriggeredAt }) };
}

/** What the server refuses is for the model to read; anything else ends the run. */
async function refusable<T>(work: () => Promise<T>): Promise<T | { refused: string }> {
  return work().then(undefined, (error: unknown) => {
    if (error instanceof RpcFailure) return { refused: error.message };
    throw error;
  });
}

export function createConversationAutomations(options: ConversationAutomationOptions) {
  const { schedules, triggers, checks } = options;
  const { store } = schedules;

  function cloudFolder(conversationId: string): string | undefined {
    const row = store.db.prepare("SELECT workspace_id FROM conversations WHERE id = ? AND workspace_kind = 'cloudFolder'").get(conversationId);
    return typeof row?.workspace_id === 'string' ? row.workspace_id : undefined;
  }

  async function saveSchedule(task: ScheduledTask, computer?: string): Promise<WorkerScheduleItem> {
    const { schedule } = methods['schedules.upsert'].params.shape;
    const parsed = schedule.parse(task);
    checks.schedule(parsed);
    schedules.upsert(parsed, computer);
    options.changed('schedule');
    return scheduleItem(schedules.require(task.id));
  }

  async function saveTrigger(value: Trigger, computer?: string): Promise<WorkerTriggerItem> {
    const { trigger } = methods['triggers.upsert'].params.shape;
    const parsed = trigger.parse(value);
    await checks.prepareTrigger(parsed);
    checks.trigger(parsed);
    triggers.upsert(parsed, computer);
    options.sourcesChanged();
    options.changed('trigger');
    return triggerItem(triggers.require(value.id));
  }

  const created = () => ({ location: 'cloud' as const, status: 'active' as const, timezone: options.timezone(),
    createdAt: store.now(), updatedAt: store.now(), totalRuns: 0, runs: [] });

  return {
    folder: (conversationId: string) => ({ cloudFolder: cloudFolder(conversationId) !== undefined }),
    listSchedules: (owner: AutomationOwner, { except }: { except?: string }) => {
      const own = except === undefined ? undefined : idFor(owner, except);
      return schedules.list().filter(item => item.id !== own).map(scheduleItem);
    },
    listTriggers: (owner: AutomationOwner, { except }: { except?: string }) => {
      const own = except === undefined ? undefined : idFor(owner, except);
      return triggers.list().filter(item => item.id !== own).map(triggerItem);
    },
    createSchedule: (owner: AutomationOwner, { toolUseId, draft }: { toolUseId: string; draft: WorkerScheduleDraft }) => refusable(async () => {
      const id = idFor(owner, toolUseId);
      const saved = schedules.get(id);
      if (saved) return scheduleItem(saved);
      const cloudFolderId = cloudFolder(owner.conversationId);
      return saveSchedule({ ...draft, ...created(), id, ...(cloudFolderId && { cloudFolderId }) }, options.computer(owner.runId));
    }),
    createTrigger: (owner: AutomationOwner, { toolUseId, draft }: { toolUseId: string; draft: WorkerTriggerDraft }) => refusable(async () => {
      const id = idFor(owner, toolUseId);
      const saved = triggers.get(id);
      if (saved) return triggerItem(saved);
      const cloudFolderId = cloudFolder(owner.conversationId);
      const { source } = draft;
      return saveTrigger({
        ...draft, ...created(), id,
        source: source.type === 'file' ? { ...source, ...(cloudFolderId && { cloudFolderId }) } : source,
        action: { ...draft.action, ...(cloudFolderId && { cloudFolderId }) },
      }, options.computer(owner.runId));
    }),
    updateSchedule: ({ id, changes }: { id: string; changes: Partial<WorkerScheduleDraft> }) => refusable(async () =>
      saveSchedule({ ...schedules.require(id), ...changes })),
    updateTrigger: ({ id, changes }: { id: string; changes: Partial<WorkerTriggerDraft> }) => refusable(async () => {
      const existing = triggers.require(id);
      const { source, action, ...rest } = changes;
      return saveTrigger({
        ...existing, ...rest,
        // The authority a trigger runs with and its folder stay as the person set them.
        ...(action && { action: { ...existing.action, ...action } }),
        ...(source && { source: source.type === 'file' && existing.source.type === 'file'
          ? { ...source, cloudFolderId: existing.source.cloudFolderId } : source }),
      });
    }),
    remove({ kind, id }: { kind: AutomationKind; id: string }) {
      const definitions = kind === 'schedule' ? schedules : triggers;
      // A step that runs again finds it gone.
      if (!definitions.get(id)) return { ok: true as const };
      definitions.require(id);
      definitions.remove(id);
      if (kind === 'trigger') options.sourcesChanged();
      options.changed(kind);
      return { ok: true as const };
    },
    pause({ kind, id, paused }: { kind: AutomationKind; id: string; paused: boolean }) {
      const status = paused ? 'paused' as const : 'active' as const;
      if (kind === 'schedule') schedules.upsert({ ...schedules.require(id), status });
      else {
        triggers.upsert({ ...triggers.require(id), status });
        options.sourcesChanged();
      }
      options.changed(kind);
      return { ok: true as const };
    },
  };
}

export type ConversationAutomations = ReturnType<typeof createConversationAutomations>;

/** Answers a worker's request; the worker protocol has checked `params`. */
export function answerAutomationRequest(automations: ConversationAutomations, owner: AutomationOwner,
  method: keyof typeof workerAutomationMethods, params: unknown): unknown {
  switch (method) {
    case 'automations.folder': return automations.folder(owner.conversationId);
    case 'automations.schedules': return automations.listSchedules(owner, params as Params<typeof method>);
    case 'automations.triggers': return automations.listTriggers(owner, params as Params<typeof method>);
    case 'automations.createSchedule': return automations.createSchedule(owner, params as Params<typeof method>);
    case 'automations.createTrigger': return automations.createTrigger(owner, params as Params<typeof method>);
    case 'automations.updateSchedule': return automations.updateSchedule(params as Params<typeof method>);
    case 'automations.updateTrigger': return automations.updateTrigger(params as Params<typeof method>);
    case 'automations.remove': return automations.remove(params as Params<typeof method>);
    case 'automations.pause': return automations.pause(params as Params<typeof method>);
  }
}
