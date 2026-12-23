import type { ToolDefinition } from '../../../types';
import type { ScheduleConfig, ScheduledTask, ScheduleFrequency } from '../../../types/schedule';
import { TOOL_NAMES } from '../toolNames';
import { getI18n, getLocale, format } from '../../../i18n';

/** A moment as the person reads it, in this computer's time zone unless `timeZone` names another. */
export const automationTime = (time: number, timeZone?: string): string =>
  new Date(time).toLocaleString(getLocale() === 'zh-CN' ? 'zh-CN' : 'en-US', { timeZone });

/** The folders a new or changed automation names, as the model gave them. */
export interface AutomationFolders {
  workspacePath?: string;
  watchedPath?: string;
}

/** Where the automations of one kind are kept: this computer's store, or the server. */
export interface AutomationPort<Item, Draft> {
  list(): Promise<Item[]>;
  /** Makes the named folders ready before a save; the text of a refusal when they cannot be used there. */
  prepareFolders(folders: AutomationFolders): Promise<string | null>;
  create(draft: Draft): Promise<{ saved: Item } | { refused: string }>;
  update(existing: Item, changes: Partial<Draft>): Promise<{ saved: Item } | { refused: string }>;
  remove(id: string): Promise<void>;
  setPaused(id: string, paused: boolean): Promise<Item | undefined>;
  /** The time zone to state an item's times in, where it can differ from the one of the running program. */
  timeZoneOf?(item: Item): string | undefined;
}

export type ScheduledTaskDraft = Pick<ScheduledTask, 'name' | 'description' | 'prompt' | 'schedule' | 'skillName' | 'workspacePath'>;
export type ScheduledTaskPort = AutomationPort<ScheduledTask, ScheduledTaskDraft>;

export function createManageScheduledTaskTool(port: ScheduledTaskPort): ToolDefinition {
  const nextRunOf = (task: ScheduledTask | undefined): string => task?.nextRunAt
    ? automationTime(task.nextRunAt, port.timeZoneOf?.(task)) : getI18n().toolResult.valueNone;
  return {
    name: TOOL_NAMES.MANAGE_SCHEDULED_TASK,
    description: 'Create, list, update, delete, pause, or resume scheduled tasks. Use when the user needs an operation to run automatically on a recurring or timed schedule.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'list', 'update', 'delete', 'pause', 'resume'],
          description: 'Operation type',
        },
        name: { type: 'string', description: 'Task name (used for create/update)' },
        description: { type: 'string', description: 'Task description (optional)' },
        prompt: { type: 'string', description: 'Instruction to execute each time the task runs (used for create/update)' },
        frequency: {
          type: 'string',
          enum: ['hourly', 'daily', 'weekly', 'weekdays', 'manual'],
          description: 'Execution frequency',
        },
        time_hour: { type: 'number', description: 'Hour 0-23' },
        time_minute: { type: 'number', description: 'Minute 0-59' },
        day_of_week: { type: 'number', description: 'Day of week: 0=Sunday … 6=Saturday (used when frequency=weekly)' },
        skill_name: { type: 'string', description: 'Skill name to bind (optional)' },
        workspace_path: { type: 'string', description: 'Workspace path (optional)' },
        task_id: { type: 'string', description: 'Task ID (required for update/delete/pause/resume)' },
        status_filter: {
          type: 'string',
          enum: ['active', 'paused', 'all'],
          description: 'List filter (used with list action, default: all)',
        },
      },
      required: ['action'],
    },
    execute: async (input) => {
      const action = input.action as string;
      const tasks = await port.list();
      const tr = getI18n().toolResult;
      const t = tr.automation;

      switch (action) {
        case 'create': {
          const name = input.name as string | undefined;
          const prompt = input.prompt as string | undefined;
          const frequency = input.frequency as ScheduleFrequency | undefined;

          if (!name) return t.errMissingTaskName;
          if (!prompt) return t.errMissingPrompt;
          if (!frequency) return t.errMissingFrequency;

          // Duplicate name check — prevent LLM from creating redundant tasks
          const duplicate = tasks.find((task) => task.name === name && task.status === 'active');
          if (duplicate) {
            return format(t.errDuplicateTask, { name, id: duplicate.id });
          }

          // Build time config with defaults
          const timeHour = input.time_hour as number | undefined;
          const timeMinute = input.time_minute as number | undefined;
          const dayOfWeek = input.day_of_week as number | undefined;

          // Validate ranges
          if (timeHour !== undefined && (timeHour < 0 || timeHour > 23)) {
            return t.errTimeHourRange;
          }
          if (timeMinute !== undefined && (timeMinute < 0 || timeMinute > 59)) {
            return t.errTimeMinuteRange;
          }
          if (dayOfWeek !== undefined && (dayOfWeek < 0 || dayOfWeek > 6)) {
            return t.errDayOfWeekRange;
          }

          // Default time: 9:00 for daily/weekly/weekdays, 0 minute for hourly
          const schedule: ScheduleConfig = { frequency };
          if (frequency === 'hourly') {
            schedule.time = { hour: 0, minute: timeMinute ?? 0 };
          } else if (frequency !== 'manual') {
            schedule.time = { hour: timeHour ?? 9, minute: timeMinute ?? 0 };
          }
          if (frequency === 'weekly') {
            schedule.dayOfWeek = dayOfWeek ?? 1; // default Monday
          }

          const workspacePath = input.workspace_path as string | undefined;
          const refusal = await port.prepareFolders({ workspacePath });
          if (refusal !== null) return refusal;
          const outcome = await port.create({
            name,
            description: input.description as string | undefined,
            prompt,
            schedule,
            skillName: input.skill_name as string | undefined,
            workspacePath,
          });
          if ('refused' in outcome) return outcome.refused;

          return format(t.taskCreated, { name, id: outcome.saved.id, frequency, nextRun: nextRunOf(outcome.saved) });
        }

        case 'list': {
          const filter = (input.status_filter as string) || 'all';
          const filtered = filter === 'all'
            ? tasks
            : tasks.filter((task) => task.status === filter);

          if (filtered.length === 0) {
            return filter === 'all'
              ? t.listEmptyAll
              : format(t.listEmptyFiltered, { status: filter === 'active' ? tr.statusActive : tr.statusPaused });
          }

          const lines = filtered.map((task) => {
            return format(t.listItem, {
              icon: task.status === 'active' ? '✅' : '⏸️',
              name: task.name,
              id: task.id,
              frequency: task.schedule.frequency,
              nextRun: nextRunOf(task),
              runs: task.totalRuns,
            });
          });

          return format(t.listHeader, { count: filtered.length, lines: lines.join('\n') });
        }

        case 'update': {
          const taskId = input.task_id as string | undefined;
          if (!taskId) return t.errMissingTaskId;

          const existing = tasks.find((task) => task.id === taskId);
          if (!existing) return format(t.errTaskNotFound, { id: taskId });

          const changes: Partial<ScheduledTaskDraft> = {};
          if (input.name !== undefined) changes.name = input.name as string;
          if (input.description !== undefined) changes.description = input.description as string;
          if (input.prompt !== undefined) changes.prompt = input.prompt as string;
          if (input.skill_name !== undefined) changes.skillName = input.skill_name as string;
          if (input.workspace_path !== undefined) changes.workspacePath = input.workspace_path as string;

          // Build schedule update if any schedule field changed
          const frequency = input.frequency as ScheduleFrequency | undefined;
          const timeHour = input.time_hour as number | undefined;
          const timeMinute = input.time_minute as number | undefined;
          const dayOfWeek = input.day_of_week as number | undefined;

          if (frequency || timeHour !== undefined || timeMinute !== undefined || dayOfWeek !== undefined) {
            const newSchedule: ScheduleConfig = {
              frequency: frequency || existing.schedule.frequency,
              time: {
                hour: timeHour ?? existing.schedule.time?.hour ?? 9,
                minute: timeMinute ?? existing.schedule.time?.minute ?? 0,
              },
            };
            if (newSchedule.frequency === 'weekly') {
              newSchedule.dayOfWeek = dayOfWeek ?? existing.schedule.dayOfWeek ?? 1;
            }
            changes.schedule = newSchedule;
          }

          const refusal = await port.prepareFolders({ workspacePath: changes.workspacePath });
          if (refusal !== null) return refusal;
          const outcome = await port.update(existing, changes);
          if ('refused' in outcome) return outcome.refused;

          return format(t.taskUpdated, { name: (input.name as string) || existing.name, id: taskId });
        }

        case 'delete': {
          const taskId = input.task_id as string | undefined;
          if (!taskId) return t.errMissingTaskId;

          const existing = tasks.find((task) => task.id === taskId);
          if (!existing) return format(t.errTaskNotFound, { id: taskId });

          await port.remove(taskId);
          return format(t.taskDeleted, { name: existing.name, id: taskId });
        }

        case 'pause': {
          const taskId = input.task_id as string | undefined;
          if (!taskId) return t.errMissingTaskId;

          const existing = tasks.find((task) => task.id === taskId);
          if (!existing) return format(t.errTaskNotFound, { id: taskId });
          if (existing.status === 'paused') return format(t.taskAlreadyPaused, { name: existing.name });

          await port.setPaused(taskId, true);
          return format(t.taskPaused, { name: existing.name, id: taskId });
        }

        case 'resume': {
          const taskId = input.task_id as string | undefined;
          if (!taskId) return t.errMissingTaskId;

          const existing = tasks.find((task) => task.id === taskId);
          if (!existing) return format(t.errTaskNotFound, { id: taskId });
          if (existing.status === 'active') return format(t.taskAlreadyActive, { name: existing.name });

          const resumed = await port.setPaused(taskId, false);
          return format(t.taskResumed, { name: existing.name, id: taskId, nextRun: nextRunOf(resumed) });
        }

        default:
          return format(t.errUnknownAction, { action });
      }
    },
    isConcurrencySafe: false,
  };
}
