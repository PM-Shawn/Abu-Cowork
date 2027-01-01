import path from 'node:path';
import { daemonMethods, type DaemonMethod } from '@abu/protocol/worker';
import type { WorkerScheduleItem, WorkerTriggerItem } from '@abu/protocol/worker-automations';
import { createManageScheduledTaskTool, type AutomationFolders, type ScheduledTaskPort } from '@/core/tools/definitions/manageScheduledTask';
import { createManageTriggerTool, type TriggerPort } from '@/core/tools/definitions/manageTrigger';
import type { ToolDefinition } from '@/types';
import type { ScheduledTask } from '@/types/schedule';
import type { Trigger } from '@/types/trigger';
import { getI18n } from '@/i18n';
import type { DaemonChannel, DaemonParams } from '../daemonChannel';
import { ENV_WORKSPACE } from './envFiles';

type Refusal = { refused: string };

const task = (item: WorkerScheduleItem): ScheduledTask => ({ ...item, createdAt: 0, updatedAt: 0, runs: [] });
const trigger = (item: WorkerTriggerItem): Trigger => ({ ...item, createdAt: 0, updatedAt: 0, runs: [] });

/** Why the server cannot take what the model stated; undefined when it can. */
function invalid(method: DaemonMethod, params: unknown): Refusal | undefined {
  const parsed = daemonMethods[method].params.safeParse(params);
  if (parsed.success) return undefined;
  const { path: field, message } = parsed.error.issues[0];
  return { refused: `Error: ${field.slice(1).join('.')}: ${message}` };
}

/** `/workspace/inbox` and `inbox` are the same folder; undefined for a path outside the conversation's folder. */
function inWorkspace(target: string): string | undefined {
  const relative = path.posix.relative(ENV_WORKSPACE, path.posix.resolve(ENV_WORKSPACE, target));
  if (relative === '') return '.';
  return relative === '..' || relative.startsWith('../') ? undefined : relative;
}

/** The tools that make and change automations on the server. */
export function createWorkerAutomationTools(daemon: Pick<DaemonChannel, 'request'>): ToolDefinition[] {
  async function refuseFolders({ workspacePath, watchedPath }: AutomationFolders): Promise<string | null> {
    const t = getI18n().toolResult.automation;
    if (workspacePath) return t.cloudFolderOnly;
    if (watchedPath === undefined) return null;
    if (typeof watchedPath !== 'string' || inWorkspace(watchedPath) === undefined) return t.cloudFolderOnly;
    return (await daemon.request('automations.folder', {})).cloudFolder ? null : t.cloudFolderOnly;
  }

  function schedulePort(toolUseId: string): ScheduledTaskPort {
    return {
      timeZoneOf: item => item.timezone,
      // One this very step made before the worker started again is the step's own result.
      list: async () => (await daemon.request('automations.schedules', { except: toolUseId })).map(task),
      prepareFolders: refuseFolders,
      async create({ workspacePath: _workspacePath, ...draft }) {
        const params = { toolUseId, draft };
        const answer = invalid('automations.createSchedule', params) ?? await daemon.request('automations.createSchedule', params);
        return 'refused' in answer ? answer : { saved: task(answer) };
      },
      async update(existing, { workspacePath: _workspacePath, ...changes }) {
        const params = { id: existing.id, changes };
        const answer = invalid('automations.updateSchedule', params) ?? await daemon.request('automations.updateSchedule', params);
        return 'refused' in answer ? answer : { saved: task(answer) };
      },
      remove: async id => { await daemon.request('automations.remove', { kind: 'schedule', id }); },
      async setPaused(id, paused) {
        await daemon.request('automations.pause', { kind: 'schedule', id, paused });
        return (await daemon.request('automations.schedules', {})).map(task).find(item => item.id === id);
      },
    };
  }

  function triggerPort(toolUseId: string): TriggerPort {
    /** The definition as the server takes it: no folder of a computer and no authority. */
    function stated({ source, action, ...rest }: Partial<Pick<Trigger, 'name' | 'description' | 'source' | 'filter' | 'action' | 'debounce'>>) {
      return {
        ...rest,
        ...(source && { source: source.type === 'file' ? { ...source, path: inWorkspace(source.path) } : source }),
        ...(action && { action: { prompt: action.prompt, skillName: action.skillName } }),
      };
    }
    return {
      timeZoneOf: item => item.timezone,
      list: async () => (await daemon.request('automations.triggers', { except: toolUseId })).map(trigger),
      prepareFolders: refuseFolders,
      httpEndpoint: () => null,
      async create(draft) {
        const params = { toolUseId, draft: stated(draft) };
        const answer = invalid('automations.createTrigger', params)
          ?? await daemon.request('automations.createTrigger', params as DaemonParams<'automations.createTrigger'>);
        return 'refused' in answer ? answer : { saved: trigger(answer) };
      },
      async update(existing, changes) {
        const params = { id: existing.id, changes: stated(changes) };
        const answer = invalid('automations.updateTrigger', params)
          ?? await daemon.request('automations.updateTrigger', params as DaemonParams<'automations.updateTrigger'>);
        return 'refused' in answer ? answer : { saved: trigger(answer) };
      },
      remove: async id => { await daemon.request('automations.remove', { kind: 'trigger', id }); },
      async setPaused(id, paused) {
        await daemon.request('automations.pause', { kind: 'trigger', id, paused });
        return (await daemon.request('automations.triggers', {})).map(trigger).find(item => item.id === id);
      },
    };
  }

  function bound(make: (toolUseId: string) => ToolDefinition): ToolDefinition {
    return {
      ...make(''), location: 'server', externalEffect: 'none',
      execute(input, context) {
        const toolUseId = context?.toolCallId;
        if (!toolUseId) throw new Error('An automation tool requires a tool call identity');
        return make(toolUseId).execute(input, context);
      },
    };
  }
  return [
    bound(toolUseId => createManageScheduledTaskTool(schedulePort(toolUseId))),
    bound(toolUseId => createManageTriggerTool(triggerPort(toolUseId))),
  ];
}
