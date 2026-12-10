import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { immer } from 'zustand/middleware/immer';
import type {
  AutomationHandover,
  ScheduledTask,
  ScheduledTaskRun,
  ScheduleConfig,
  ScheduledTaskStatus,
} from '../types/schedule';
import type { PermissionMode } from '../core/permissions/permissionMode';
import { applyCatchup, computeTaskNextRunAt } from '@/core/scheduler/nextRun';

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
}

const MAX_RUNS_PER_TASK = 20;

export function computeNextRunAt(
  schedule: ScheduleConfig,
  status: ScheduledTaskStatus,
  fromTime = Date.now(),
): number | undefined {
  return computeTaskNextRunAt({ schedule, status }, fromTime);
}

export function applyCatchupOnRehydrate(
  tasks: Record<string, ScheduledTask>,
  now: number,
): void {
  const keys = Object.keys(tasks);
  applyCatchup(Object.values(tasks), now).forEach((task, index) => {
    tasks[keys[index]] = task;
  });
}

function updateRunRecord(task: ScheduledTask, runId: string, patch: Partial<ScheduledTaskRun>, now: number): void {
  const run = task.runs.find((item) => item.id === runId);
  if (run) Object.assign(run, patch);
  if (patch.status === 'completed' || patch.status === 'error') {
    task.nextRunAt = computeTaskNextRunAt(task, now);
    task.updatedAt = now;
  }
}

// --- Store types ---

interface ScheduleState {
  tasks: Record<string, ScheduledTask>;
  cloudTasks: Record<string, ScheduledTask>;
  desktopHistory: Record<string, ScheduledTask>;
  pendingAdoptions: Record<string, AutomationHandover<ScheduledTask>>;
  pendingReleases: Record<string, AutomationHandover<ScheduledTask>>;
  // UI state (not persisted)
  activeTaskId: string | null;
  selectedTaskId: string | null;
  showEditor: boolean;
  editingTaskId: string | null;
}

interface ScheduleActions {
  // CRUD
  createTask: (data: {
    name: string;
    description?: string;
    prompt: string;
    schedule: ScheduleConfig;
    skillName?: string;
    workspacePath?: string;
    projectId?: string;
    outputChannelId?: string;
    outputChatIds?: string;
    outputUserIds?: string;
    /** Hand `prompt` to this team as a task goal (labs 团队 executor). */
    teamId?: string;
    /** undefined = follow the global settings permission mode (default). */
    permissionMode?: PermissionMode;
  }) => string;
  /**
   * Partial update. A key that is absent or `undefined` leaves the field as it
   * is. The optional string fields (`description`, `skillName`,
   * `workspacePath`, `projectId`, `outputChannelId`, `outputChatIds`,
   * `outputUserIds`, `teamId`) take `null` to remove the field from the task.
   */
  updateTask: (
    id: string,
    data: Partial<{
      name: string;
      description: string | null;
      prompt: string;
      schedule: ScheduleConfig;
      skillName: string | null;
      workspacePath: string | null;
      projectId: string | null;
      outputChannelId: string | null;
      outputChatIds: string | null;
      outputUserIds: string | null;
      teamId: string | null;
      /** undefined = follow the global settings permission mode. Distinct
       *  from the key being omitted — see the `'permissionMode' in data`
       *  check in the implementation below, which lets a caller explicitly
       *  reset a task back to "follow settings". */
      permissionMode: PermissionMode | undefined;
    }>
  ) => void;
  deleteTask: (id: string) => void;
  upsertTask: (task: ScheduledTask) => void;
  beginAdoption: (handover: AutomationHandover<ScheduledTask>) => void;
  finishAdoption: (id: string) => void;
  receiveCloudTask: (task: ScheduledTask) => void;
  beginRelease: (handover: AutomationHandover<ScheduledTask>) => void;
  finishRelease: (id: string) => void;
  receiveDeviceTask: (task: ScheduledTask) => void;

  // Control
  pauseTask: (id: string) => void;
  resumeTask: (id: string) => void;

  // Run tracking
  startRun: (taskId: string, conversationId: string) => string;
  appendRun: (run: ScheduledTaskRun) => void;
  updateRun: (runId: string, patch: Partial<ScheduledTaskRun>) => void;
  completeRun: (taskId: string, runId: string) => void;
  errorRun: (taskId: string, runId: string, error: string) => void;
  removeRun: (taskId: string, runId: string) => void;

  // Query
  getDueTasks: (now: number) => ScheduledTask[];
  getActiveTaskCount: () => number;

  // UI state
  setActiveTaskId: (id: string | null) => void;
  setSelectedTaskId: (id: string | null) => void;
  openEditor: (taskId?: string) => void;
  closeEditor: () => void;
}

export type ScheduleStore = ScheduleState & ScheduleActions;

export const useScheduleStore = create<ScheduleStore>()(
  persist(
    immer((set, get) => ({
      tasks: {},
      cloudTasks: {},
      desktopHistory: {},
      pendingAdoptions: {},
      pendingReleases: {},
      activeTaskId: null,
      selectedTaskId: null,
      showEditor: false,
      editingTaskId: null,

      // CRUD
      createTask: (data) => {
        const id = generateId();
        const now = Date.now();
        const task: ScheduledTask = {
          id,
          name: data.name,
          description: data.description,
          prompt: data.prompt,
          schedule: data.schedule,
          timezone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
          status: 'active',
          skillName: data.skillName,
          workspacePath: data.workspacePath,
          projectId: data.projectId,
          outputChannelId: data.outputChannelId,
          outputChatIds: data.outputChatIds,
          outputUserIds: data.outputUserIds,
          teamId: data.teamId,
          // undefined = follow the global settings permission mode (default) —
          // NOT the strictest tier. See PermissionMode's doc comment.
          permissionMode: data.permissionMode,
          createdAt: now,
          updatedAt: now,
          runs: [],
          totalRuns: 0,
        };
        task.nextRunAt = computeTaskNextRunAt(task, now);
        set((state) => {
          state.tasks[id] = task;
        });
        return id;
      },

      updateTask: (id, data) => {
        set((state) => {
          const task = state.tasks[id];
          if (!task) return;
          if (data.name !== undefined) task.name = data.name;
          if (data.prompt !== undefined) task.prompt = data.prompt;

          if (data.description === null) delete task.description;
          else if (data.description !== undefined) task.description = data.description;

          if (data.skillName === null) delete task.skillName;
          else if (data.skillName !== undefined) task.skillName = data.skillName;

          if (data.workspacePath === null) delete task.workspacePath;
          else if (data.workspacePath !== undefined) task.workspacePath = data.workspacePath;

          if (data.projectId === null) delete task.projectId;
          else if (data.projectId !== undefined) task.projectId = data.projectId;

          if (data.outputChannelId === null) delete task.outputChannelId;
          else if (data.outputChannelId !== undefined) task.outputChannelId = data.outputChannelId;

          if (data.outputChatIds === null) delete task.outputChatIds;
          else if (data.outputChatIds !== undefined) task.outputChatIds = data.outputChatIds;

          if (data.outputUserIds === null) delete task.outputUserIds;
          else if (data.outputUserIds !== undefined) task.outputUserIds = data.outputUserIds;

          if (data.teamId === null) delete task.teamId;
          else if (data.teamId !== undefined) task.teamId = data.teamId;

          // 'permissionMode' in data (not `!== undefined`): a caller must be
          // able to explicitly reset a task back to "follow settings"
          // (undefined) — the key being *provided* is what matters, not
          // whether its value happens to be undefined.
          if ('permissionMode' in data) task.permissionMode = data.permissionMode;
          if (data.schedule !== undefined) {
            task.schedule = data.schedule;
            task.nextRunAt = computeTaskNextRunAt(task, Date.now());
            delete task.catchupPending;
          }
          task.updatedAt = Date.now();
        });
      },

      upsertTask: (task) => {
        set((state) => { state.tasks[task.id] = task; });
      },

      beginAdoption: (handover) => set((state) => { state.pendingAdoptions[handover.definition.id] = handover; }),
      finishAdoption: (id) => set((state) => { delete state.pendingAdoptions[id]; }),
      receiveCloudTask: (task) => set((state) => {
        const desktop = state.tasks[task.id];
        if (desktop) state.desktopHistory[task.id] = desktop;
        delete state.tasks[task.id];
        delete state.pendingAdoptions[task.id];
        state.cloudTasks[task.id] = task;
      }),
      beginRelease: (handover) => set((state) => { state.pendingReleases[handover.definition.id] = handover; }),
      finishRelease: (id) => set((state) => { delete state.pendingReleases[id]; }),
      receiveDeviceTask: (task) => set((state) => {
        const history = state.desktopHistory[task.id];
        state.tasks[task.id] = {
          ...task,
          nextRunAt: task.status === 'active' ? computeTaskNextRunAt(task, Date.now()) : undefined,
          runs: history?.runs ?? [],
          totalRuns: history?.totalRuns ?? 0,
          lastRunAt: history?.lastRunAt,
          catchupPending: undefined,
        };
        delete state.desktopHistory[task.id];
        delete state.cloudTasks[task.id];
      }),

      deleteTask: (id) => {
        set((state) => {
          delete state.tasks[id];
          if (state.activeTaskId === id) {
            state.activeTaskId = null;
          }
          if (state.selectedTaskId === id) {
            state.selectedTaskId = null;
          }
        });
      },

      // Control
      pauseTask: (id) => {
        set((state) => {
          const task = state.tasks[id];
          if (task) {
            task.status = 'paused';
            task.nextRunAt = undefined;
            delete task.catchupPending;
            task.updatedAt = Date.now();
          }
        });
      },

      resumeTask: (id) => {
        set((state) => {
          const task = state.tasks[id];
          if (task) {
            task.status = 'active';
            task.nextRunAt = computeTaskNextRunAt(task, Date.now());
            delete task.catchupPending;
            task.updatedAt = Date.now();
          }
        });
      },

      // Run tracking
      startRun: (taskId, conversationId) => {
        const runId = generateId();
        get().appendRun({
          id: runId,
          scheduledTaskId: taskId,
          conversationId,
          startedAt: Date.now(),
          status: 'running',
        });
        return runId;
      },

      appendRun: (run) => {
        set((state) => {
          const task = state.tasks[run.scheduledTaskId] ?? state.desktopHistory[run.scheduledTaskId];
          if (!task) return;
          task.runs.unshift(run);
          // Keep only last MAX_RUNS_PER_TASK
          if (task.runs.length > MAX_RUNS_PER_TASK) {
            task.runs = task.runs.slice(0, MAX_RUNS_PER_TASK);
          }
          task.totalRuns += 1;
          task.lastRunAt = run.startedAt;
          delete task.catchupPending;
        });
      },

      updateRun: (runId, patch) => {
        set((state) => {
          const task = Object.values(state.tasks).find((item) => item.runs.some((run) => run.id === runId))
            ?? Object.values(state.desktopHistory).find((item) => item.runs.some((run) => run.id === runId));
          if (task) updateRunRecord(task, runId, patch, patch.completedAt ?? Date.now());
        });
      },

      completeRun: (taskId, runId) => {
        set((state) => {
          const task = state.tasks[taskId];
          if (!task) return;
          const completedAt = Date.now();
          updateRunRecord(task, runId, { status: 'completed', completedAt }, completedAt);
        });
      },

      errorRun: (taskId, runId, error) => {
        set((state) => {
          const task = state.tasks[taskId];
          if (!task) return;
          const completedAt = Date.now();
          updateRunRecord(task, runId, { status: 'error', completedAt, error }, completedAt);
        });
      },

      removeRun: (taskId, runId) => {
        set((state) => {
          const task = state.tasks[taskId];
          if (!task) return;
          task.runs = task.runs.filter((r) => r.id !== runId);
          task.updatedAt = Date.now();
        });
      },

      // Query
      getDueTasks: (now) => {
        const { tasks, pendingAdoptions } = get();
        return Object.values(tasks).filter(
          (t) => !pendingAdoptions[t.id] && t.status === 'active' && t.nextRunAt != null && t.nextRunAt <= now
        );
      },

      getActiveTaskCount: () => {
        const { tasks } = get();
        return Object.values(tasks).filter((t) => t.status === 'active').length;
      },

      // UI state
      setActiveTaskId: (id) => {
        set((state) => {
          state.activeTaskId = id;
        });
      },

      setSelectedTaskId: (id) => {
        set((state) => {
          state.selectedTaskId = id;
        });
      },

      openEditor: (taskId) => {
        set((state) => {
          state.showEditor = true;
          state.editingTaskId = taskId ?? null;
        });
      },

      closeEditor: () => {
        set((state) => {
          state.showEditor = false;
          state.editingTaskId = null;
        });
      },
    })),
    {
      name: 'abu-schedule',
      version: 8,
      migrate(persisted: unknown, version: number) {
        if (version < 8) {
          const state = persisted as Partial<ScheduleState>;
          state.desktopHistory ??= {};
          state.pendingAdoptions ??= {};
          state.pendingReleases ??= {};
        }
        // v6→v7: Existing schedules keep process time. Catchup flags are optional.
        if (version < 7) { /* no transform needed */ }
        // v5→v6: ScheduledTask.teamId added (optional; a team-pinned scheduled
        // conversation). No data transform needed.
        if (version < 6) { /* no transform needed */ }
        if (version < 2) {
          // v1→v2 added optional IM output fields (outputChannelId, outputChatIds, outputUserIds).
          // These default to undefined, so no data transform needed — just pass through.
        }
        if (version < 3) {
          // v2→v3 added optional projectId field. No data transform needed.
        }
        if (version < 4) {
          // v3→v4 added permissionMode, at the time using TriggerCapability's
          // read_tools/safe_tools/full vocabulary. Superseded by v5 below —
          // no transform needed here, the v<5 step resets the field
          // regardless of whatever v4 wrote into it.
        }
        if (version < 5) {
          // v4→v5: permissionMode's vocabulary changed from TriggerCapability
          // (read_tools/safe_tools/full/custom) to chat's own PermissionMode
          // (standard/smart/autonomous) — the two are not the same axis, so
          // there is no sound value-preserving translation between them.
          // Reset every task back to undefined ("follow the global settings
          // permission mode"), the same value a brand-new task gets — not
          // the strictest tier, and not a guessed mapping.
          const state = persisted as { tasks?: Record<string, { permissionMode?: unknown }> };
          if (state?.tasks) {
            for (const task of Object.values(state.tasks)) {
              if (task) task.permissionMode = undefined;
            }
          }
        }
        return persisted as Record<string, unknown>;
      },
      partialize: (state) => ({
        tasks: state.tasks,
        desktopHistory: state.desktopHistory,
        pendingAdoptions: state.pendingAdoptions,
        pendingReleases: state.pendingReleases,
      }),
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        // Reset UI state
        state.activeTaskId = null;
        state.selectedTaskId = null;
        state.showEditor = false;
        state.editingTaskId = null;
        // Recalculate nextRunAt for all tasks, with cold-start catchup.
        applyCatchupOnRehydrate(state.tasks, Date.now());
      },
    }
  )
);
