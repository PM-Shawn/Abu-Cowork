import type { ToolDefinition } from '../../../types';
import { useScheduleStore } from '../../../stores/scheduleStore';
import { registerProject } from '@/core/memdir/projectAccess';
import { useTriggerStore } from '../../../stores/triggerStore';
import { triggerEngine } from '../../trigger/triggerEngine';
import { addWatchRule, removeWatchRule, toggleWatchRule, listWatchRules, type FileWatchRule } from '../../agent/fileWatcher';
import { TOOL_NAMES } from '../toolNames';
import { getI18n, format } from '../../../i18n';
import { createManageScheduledTaskTool, type AutomationFolders } from './manageScheduledTask';
import { createManageTriggerTool } from './manageTrigger';

/** A folder an automation works in is a project of this computer. */
async function registerFolders({ workspacePath, watchedPath }: AutomationFolders): Promise<null> {
  const workspace = workspacePath || watchedPath;
  if (workspace) await registerProject(workspace);
  return null;
}

export const manageScheduledTaskTool: ToolDefinition = createManageScheduledTaskTool({
  list: async () => Object.values(useScheduleStore.getState().tasks),
  prepareFolders: registerFolders,
  async create(draft) {
    const id = useScheduleStore.getState().createTask(draft);
    return { saved: useScheduleStore.getState().tasks[id] };
  },
  async update({ id }, changes) {
    useScheduleStore.getState().updateTask(id, changes);
    return { saved: useScheduleStore.getState().tasks[id] };
  },
  async remove(id) { useScheduleStore.getState().deleteTask(id); },
  async setPaused(id, paused) {
    const { pauseTask, resumeTask } = useScheduleStore.getState();
    (paused ? pauseTask : resumeTask)(id);
    return useScheduleStore.getState().tasks[id];
  },
});

export const manageTriggerTool: ToolDefinition = createManageTriggerTool({
  httpEndpoint: id => `http://localhost:${triggerEngine.getServerPort() ?? 18080}/trigger/${id}`,
  list: async () => Object.values(useTriggerStore.getState().triggers),
  prepareFolders: registerFolders,
  async create(draft) {
    const id = useTriggerStore.getState().createTrigger(draft);
    return { saved: useTriggerStore.getState().triggers[id] };
  },
  async update({ id }, changes) {
    useTriggerStore.getState().updateTrigger(id, changes);
    return { saved: useTriggerStore.getState().triggers[id] };
  },
  async remove(id) { useTriggerStore.getState().deleteTrigger(id); },
  async setPaused(id, paused) {
    useTriggerStore.getState().setTriggerStatus(id, paused ? 'paused' : 'active');
    return useTriggerStore.getState().triggers[id];
  },
});

export const manageFileWatchTool: ToolDefinition = {
  name: TOOL_NAMES.MANAGE_FILE_WATCH,
  description: 'Manage file watch rules. Automatically triggers background tasks when file changes are detected in a directory.',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        description: 'Operation type',
        enum: ['add', 'remove', 'toggle', 'list'],
      },
      // For 'add'
      path: { type: 'string', description: 'Directory path to watch (required for add)' },
      pattern: { type: 'string', description: 'Filename filter, e.g. "*.pdf", "*.xlsx" (optional)' },
      event: { type: 'string', description: 'Event type to listen for: create / modify / any (default: any)', enum: ['create', 'modify', 'any'] },
      prompt: { type: 'string', description: 'Prompt to run on trigger. Supports {filePath} and {fileName} placeholders (required for add)' },
      skill_name: { type: 'string', description: 'Skill name to use when triggered (optional)' },
      // For 'remove' / 'toggle'
      rule_id: { type: 'string', description: 'Rule ID (required for remove/toggle)' },
    },
    required: ['action'],
  },
  execute: async (input) => {
    const action = input.action as string;
    const t = getI18n().toolResult.automation;

    try {
      switch (action) {
        case 'list': {
          const rules = await listWatchRules();
          if (rules.length === 0) return t.fwListEmpty;
          const lines = rules.map((r) => {
            const status = r.enabled ? (r.active ? t.fwStatusRunning : t.fwStatusEnabled) : t.fwStatusDisabled;
            const patternStr = r.pattern ? ` (${r.pattern})` : '';
            return format(t.fwListItem, {
              status,
              id: r.id,
              path: r.path,
              pattern: patternStr,
              event: r.event,
              prompt: r.prompt,
            });
          });
          return format(t.fwListHeader, { count: rules.length, lines: lines.join('\n') });
        }
        case 'add': {
          const path = input.path as string;
          const prompt = input.prompt as string;
          if (!path || !prompt) return t.fwErrAddNeeds;
          const rule: FileWatchRule = {
            id: Date.now().toString(36) + Math.random().toString(36).substring(2, 8),
            path,
            pattern: input.pattern as string | undefined,
            event: (input.event as FileWatchRule['event']) ?? 'any',
            prompt,
            skillName: input.skill_name as string | undefined,
            enabled: true,
          };
          await addWatchRule(rule);
          return format(t.fwRuleCreated, { id: rule.id, path });
        }
        case 'remove': {
          const ruleId = input.rule_id as string;
          if (!ruleId) return t.fwErrRemoveNeeds;
          await removeWatchRule(ruleId);
          return format(t.fwRuleRemoved, { id: ruleId });
        }
        case 'toggle': {
          const ruleId = input.rule_id as string;
          if (!ruleId) return t.fwErrToggleNeeds;
          await toggleWatchRule(ruleId);
          return format(t.fwRuleToggled, { id: ruleId });
        }
        default:
          return format(t.fwUnknownAction, { action });
      }
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
  isConcurrencySafe: false,
};
