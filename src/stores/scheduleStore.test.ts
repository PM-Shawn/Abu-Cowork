// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useScheduleStore, computeNextRunAt, applyCatchupOnRehydrate } from './scheduleStore';
import type { ScheduleConfig, ScheduledTask } from '../types/schedule';

// Filler timestamp (TESTING.md §3) — getDueTasks(now) is a pure function of the
// passed `now`, so any fixed value works; the relative ordering below (nextRunAt
// before/after FIXED_NOW) is what actually matters.
const FIXED_NOW = 1_700_000_000_000;

describe('scheduleStore', () => {
  beforeEach(() => {
    useScheduleStore.setState({
      tasks: {},
      activeTaskId: null,
      selectedTaskId: null,
      showEditor: false,
      editingTaskId: null,
    });
  });

  // ── computeNextRunAt ──
  describe('computeNextRunAt', () => {
    it('returns undefined for paused tasks', () => {
      const config: ScheduleConfig = { frequency: 'daily', time: { hour: 9, minute: 0 } };
      expect(computeNextRunAt(config, 'paused')).toBeUndefined();
    });

    it('returns undefined for manual tasks', () => {
      const config: ScheduleConfig = { frequency: 'manual' };
      expect(computeNextRunAt(config, 'active')).toBeUndefined();
    });

    it('computes next hourly run', () => {
      const now = new Date(2026, 2, 2, 10, 15, 0).getTime(); // 10:15
      const config: ScheduleConfig = { frequency: 'hourly', time: { hour: 0, minute: 30 } };
      const next = computeNextRunAt(config, 'active', now)!;
      const nextDate = new Date(next);
      expect(nextDate.getMinutes()).toBe(30);
      expect(next).toBeGreaterThan(now);
    });

    it('computes next daily run', () => {
      const now = new Date(2026, 2, 2, 10, 0, 0).getTime(); // 10:00
      const config: ScheduleConfig = { frequency: 'daily', time: { hour: 9, minute: 0 } };
      const next = computeNextRunAt(config, 'active', now)!;
      // 9:00 has passed today, so next is tomorrow at 9:00
      const nextDate = new Date(next);
      expect(nextDate.getDate()).toBe(3);
      expect(nextDate.getHours()).toBe(9);
    });

    it('computes next daily run (same day, not yet passed)', () => {
      const now = new Date(2026, 2, 2, 8, 0, 0).getTime(); // 08:00
      const config: ScheduleConfig = { frequency: 'daily', time: { hour: 9, minute: 0 } };
      const next = computeNextRunAt(config, 'active', now)!;
      const nextDate = new Date(next);
      expect(nextDate.getDate()).toBe(2); // Same day
      expect(nextDate.getHours()).toBe(9);
    });

    it('computes next weekly run', () => {
      // 2026-03-02 is a Monday
      const now = new Date(2026, 2, 2, 10, 0, 0).getTime();
      const config: ScheduleConfig = { frequency: 'weekly', dayOfWeek: 3, time: { hour: 9, minute: 0 } }; // Wednesday
      const next = computeNextRunAt(config, 'active', now)!;
      const nextDate = new Date(next);
      expect(nextDate.getDay()).toBe(3); // Wednesday
    });

    it('computes next weekday run (skips weekends)', () => {
      // 2026-03-06 is a Friday
      const now = new Date(2026, 2, 6, 18, 0, 0).getTime(); // Friday 18:00
      const config: ScheduleConfig = { frequency: 'weekdays', time: { hour: 9, minute: 0 } };
      const next = computeNextRunAt(config, 'active', now)!;
      const nextDate = new Date(next);
      // Next weekday after Friday 18:00 → Monday
      expect(nextDate.getDay()).toBe(1); // Monday
    });
  });

  // ── createTask ──
  describe('createTask', () => {
    it('creates a task with correct fields', () => {
      const id = useScheduleStore.getState().createTask({
        name: 'Daily Report',
        prompt: 'Generate daily report',
        schedule: { frequency: 'daily', time: { hour: 9, minute: 0 } },
      });
      const task = useScheduleStore.getState().tasks[id];
      expect(task).toBeDefined();
      expect(task.name).toBe('Daily Report');
      expect(task.status).toBe('active');
      expect(task.runs).toHaveLength(0);
      expect(task.totalRuns).toBe(0);
      expect(task.nextRunAt).toBeDefined();
    });

    // undefined = "follow the global settings permission mode", the default —
    // not the strictest tier, and not a scheduler-only vocabulary.
    it('defaults new tasks to follow the global settings permission mode', () => {
      const id = useScheduleStore.getState().createTask({
        name: 'Daily Report',
        prompt: 'Generate daily report',
        schedule: { frequency: 'daily' },
      });
      expect(useScheduleStore.getState().tasks[id].permissionMode).toBeUndefined();
    });

    it('honours an explicitly chosen mode', () => {
      const id = useScheduleStore.getState().createTask({
        name: 'Build', prompt: 'build', schedule: { frequency: 'daily' },
        permissionMode: 'autonomous',
      });
      expect(useScheduleStore.getState().tasks[id].permissionMode).toBe('autonomous');
    });
  });

  // ── persist migration ──
  describe('v4 → v5 migration', () => {
    it('resets a v4 TriggerCapability-vocabulary value back to undefined (follow settings)', () => {
      const migrate = useScheduleStore.persist.getOptions().migrate;
      expect(migrate).toBeDefined();

      const migrated = migrate?.(
        {
          tasks: {
            a: { id: 'a', name: 'legacy', permissionMode: 'read_tools' },
            b: { id: 'b', name: 'legacy 2', permissionMode: 'full' },
          },
        },
        4,
      ) as { tasks: Record<string, { permissionMode?: string }> };

      expect(migrated.tasks.a.permissionMode).toBeUndefined();
      expect(migrated.tasks.b.permissionMode).toBeUndefined();
    });

    it('also resets a task that predates the field entirely (pre-v4)', () => {
      const migrate = useScheduleStore.persist.getOptions().migrate;
      const migrated = migrate?.(
        { tasks: { a: { id: 'a', name: 'ancient' } } },
        3,
      ) as { tasks: Record<string, { permissionMode?: string }> };

      expect(migrated.tasks.a.permissionMode).toBeUndefined();
    });

    it('survives persisted state with no tasks map', () => {
      const migrate = useScheduleStore.persist.getOptions().migrate;
      expect(() => migrate?.({}, 3)).not.toThrow();
      expect(() => migrate?.({}, 4)).not.toThrow();
    });
  });

  // ── updateTask ──
  describe('updateTask', () => {
    it('updates task fields', () => {
      const id = useScheduleStore.getState().createTask({
        name: 'Old Name', prompt: 'test', schedule: { frequency: 'daily' },
      });
      useScheduleStore.getState().updateTask(id, { name: 'New Name', prompt: 'updated' });
      const task = useScheduleStore.getState().tasks[id];
      expect(task.name).toBe('New Name');
      expect(task.prompt).toBe('updated');
    });

    it('recalculates nextRunAt when schedule changes', () => {
      const id = useScheduleStore.getState().createTask({
        name: 'Task', prompt: 'test', schedule: { frequency: 'daily', time: { hour: 9, minute: 0 } },
      });
      const before = useScheduleStore.getState().tasks[id].nextRunAt;
      useScheduleStore.getState().updateTask(id, {
        schedule: { frequency: 'hourly', time: { hour: 0, minute: 30 } },
      });
      const after = useScheduleStore.getState().tasks[id].nextRunAt;
      // nextRunAt should change
      expect(after).not.toBe(before);
    });

    function createFullTask(): string {
      return useScheduleStore.getState().createTask({
        name: 'Full task',
        description: 'Daily digest',
        prompt: 'summarize',
        schedule: { frequency: 'daily', time: { hour: 9, minute: 0 } },
        skillName: 'report',
        workspacePath: '/workspace/alpha',
        projectId: 'project-1',
        outputChannelId: 'channel-1',
        outputChatIds: 'chat-1',
        outputUserIds: 'user-1',
        teamId: 'team-1',
      });
    }

    it('removes optional fields that are passed as null', () => {
      const id = createFullTask();

      useScheduleStore.getState().updateTask(id, {
        description: null,
        skillName: null,
        workspacePath: null,
        projectId: null,
        outputChannelId: null,
        outputChatIds: null,
        outputUserIds: null,
        teamId: null,
      });

      const task = useScheduleStore.getState().tasks[id];
      expect('description' in task).toBe(false);
      expect('skillName' in task).toBe(false);
      expect('workspacePath' in task).toBe(false);
      expect('projectId' in task).toBe(false);
      expect('outputChannelId' in task).toBe(false);
      expect('outputChatIds' in task).toBe(false);
      expect('outputUserIds' in task).toBe(false);
      expect('teamId' in task).toBe(false);
    });

    it('keeps fields that a partial update does not mention', () => {
      const id = createFullTask();

      useScheduleStore.getState().updateTask(id, { name: 'Renamed' });

      const task = useScheduleStore.getState().tasks[id];
      expect(task.name).toBe('Renamed');
      expect(task.description).toBe('Daily digest');
      expect(task.skillName).toBe('report');
      expect(task.workspacePath).toBe('/workspace/alpha');
      expect(task.projectId).toBe('project-1');
      expect(task.outputChannelId).toBe('channel-1');
      expect(task.outputChatIds).toBe('chat-1');
      expect(task.outputUserIds).toBe('user-1');
      expect(task.teamId).toBe('team-1');
    });

    it('keeps fields whose value is undefined', () => {
      const id = createFullTask();

      useScheduleStore.getState().updateTask(id, {
        description: undefined,
        skillName: undefined,
        workspacePath: undefined,
        projectId: undefined,
        outputChannelId: undefined,
        outputChatIds: undefined,
        outputUserIds: undefined,
        teamId: undefined,
      });

      const task = useScheduleStore.getState().tasks[id];
      expect(task.description).toBe('Daily digest');
      expect(task.skillName).toBe('report');
      expect(task.workspacePath).toBe('/workspace/alpha');
      expect(task.projectId).toBe('project-1');
      expect(task.outputChannelId).toBe('channel-1');
      expect(task.outputChatIds).toBe('chat-1');
      expect(task.outputUserIds).toBe('user-1');
      expect(task.teamId).toBe('team-1');
    });
  });

  // ── deleteTask ──
  describe('deleteTask', () => {
    it('removes a task', () => {
      const id = useScheduleStore.getState().createTask({
        name: 'Task', prompt: 'test', schedule: { frequency: 'manual' },
      });
      useScheduleStore.getState().deleteTask(id);
      expect(useScheduleStore.getState().tasks[id]).toBeUndefined();
    });

    it('clears activeTaskId if deleted', () => {
      const id = useScheduleStore.getState().createTask({
        name: 'Task', prompt: 'test', schedule: { frequency: 'manual' },
      });
      useScheduleStore.getState().setActiveTaskId(id);
      useScheduleStore.getState().deleteTask(id);
      expect(useScheduleStore.getState().activeTaskId).toBeNull();
    });
  });

  // ── pauseTask / resumeTask ──
  describe('pauseTask / resumeTask', () => {
    it('pauses and clears nextRunAt', () => {
      const id = useScheduleStore.getState().createTask({
        name: 'Task', prompt: 'test', schedule: { frequency: 'daily', time: { hour: 9, minute: 0 } },
      });
      useScheduleStore.getState().pauseTask(id);
      const task = useScheduleStore.getState().tasks[id];
      expect(task.status).toBe('paused');
      expect(task.nextRunAt).toBeUndefined();
    });

    it('resumes and recalculates nextRunAt', () => {
      const id = useScheduleStore.getState().createTask({
        name: 'Task', prompt: 'test', schedule: { frequency: 'daily', time: { hour: 9, minute: 0 } },
      });
      useScheduleStore.getState().pauseTask(id);
      useScheduleStore.getState().resumeTask(id);
      const task = useScheduleStore.getState().tasks[id];
      expect(task.status).toBe('active');
      expect(task.nextRunAt).toBeDefined();
    });
  });

  // ── Run tracking ──
  describe('run tracking', () => {
    it('starts a run', () => {
      const id = useScheduleStore.getState().createTask({
        name: 'Task', prompt: 'test', schedule: { frequency: 'manual' },
      });
      useScheduleStore.getState().startRun(id, 'conv1');
      const task = useScheduleStore.getState().tasks[id];
      expect(task.runs).toHaveLength(1);
      expect(task.runs[0].status).toBe('running');
      expect(task.runs[0].conversationId).toBe('conv1');
      expect(task.totalRuns).toBe(1);
      expect(task.lastRunAt).toBeDefined();
    });

    it('completes a run', () => {
      const id = useScheduleStore.getState().createTask({
        name: 'Task', prompt: 'test', schedule: { frequency: 'manual' },
      });
      const runId = useScheduleStore.getState().startRun(id, 'conv1');
      useScheduleStore.getState().completeRun(id, runId);
      const run = useScheduleStore.getState().tasks[id].runs[0];
      expect(run.status).toBe('completed');
      expect(run.completedAt).toBeDefined();
    });

    it('records error run', () => {
      const id = useScheduleStore.getState().createTask({
        name: 'Task', prompt: 'test', schedule: { frequency: 'manual' },
      });
      const runId = useScheduleStore.getState().startRun(id, 'conv1');
      useScheduleStore.getState().errorRun(id, runId, 'API failed');
      const run = useScheduleStore.getState().tasks[id].runs[0];
      expect(run.status).toBe('error');
      expect(run.error).toBe('API failed');
    });

    it('keeps max 20 runs', () => {
      const id = useScheduleStore.getState().createTask({
        name: 'Task', prompt: 'test', schedule: { frequency: 'manual' },
      });
      for (let i = 0; i < 25; i++) {
        useScheduleStore.getState().startRun(id, `conv${i}`);
      }
      expect(useScheduleStore.getState().tasks[id].runs.length).toBeLessThanOrEqual(20);
    });
  });

  // ── getDueTasks ──
  describe('getDueTasks', () => {
    it('returns tasks past their nextRunAt', () => {
      const id = useScheduleStore.getState().createTask({
        name: 'Task', prompt: 'test', schedule: { frequency: 'daily', time: { hour: 0, minute: 0 } },
      });
      // Force nextRunAt to past
      useScheduleStore.setState((state) => {
        state.tasks[id].nextRunAt = FIXED_NOW - 1000;
      });
      const due = useScheduleStore.getState().getDueTasks(FIXED_NOW);
      expect(due.some((t) => t.id === id)).toBe(true);
    });

    it('excludes paused tasks', () => {
      const id = useScheduleStore.getState().createTask({
        name: 'Task', prompt: 'test', schedule: { frequency: 'daily', time: { hour: 0, minute: 0 } },
      });
      useScheduleStore.getState().pauseTask(id);
      const due = useScheduleStore.getState().getDueTasks(FIXED_NOW);
      expect(due.some((t) => t.id === id)).toBe(false);
    });
  });

  // ── getActiveTaskCount ──
  describe('getActiveTaskCount', () => {
    it('counts active tasks', () => {
      useScheduleStore.getState().createTask({
        name: 'A', prompt: 'test', schedule: { frequency: 'manual' },
      });
      const id2 = useScheduleStore.getState().createTask({
        name: 'B', prompt: 'test', schedule: { frequency: 'manual' },
      });
      useScheduleStore.getState().pauseTask(id2);
      expect(useScheduleStore.getState().getActiveTaskCount()).toBe(1);
    });
  });

  // ── UI state ──
  describe('UI state', () => {
    it('opens/closes editor', () => {
      useScheduleStore.getState().openEditor('task1');
      const state = useScheduleStore.getState();
      expect(state.showEditor).toBe(true);
      expect(state.editingTaskId).toBe('task1');
      useScheduleStore.getState().closeEditor();
      expect(useScheduleStore.getState().showEditor).toBe(false);
    });
  });

  // ── applyCatchupOnRehydrate (cold-start catchup) ──
  describe('applyCatchupOnRehydrate', () => {
    // Pin wall clock to 14:00 UTC so daily/weekly boundary calculations
    // never coincide with the test's "now", preventing flaky failures
    // when CI runs between 09:00–10:00 UTC (the default schedule hour).
    const PINNED_NOW = new Date('2026-01-15T14:00:00.000Z').getTime();
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(PINNED_NOW);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // Local helper: build only the fields the catchup logic touches. The
    // rest of ScheduledTask is filled with safe defaults via the cast —
    // the test would fail loudly if applyCatchupOnRehydrate started
    // reading a field we're not providing.
    function mkTask(overrides: Partial<ScheduledTask>): ScheduledTask {
      return {
        id: 'task-1',
        name: 'test',
        prompt: 'do something',
        schedule: { frequency: 'daily', time: { hour: 9, minute: 0 } },
        status: 'active',
        createdAt: 0,
        updatedAt: 0,
        runs: [],
        totalRuns: 0,
        workspacePath: null,
        ...overrides,
      } as ScheduledTask;
    }

    const DAY = 24 * 60 * 60 * 1000;
    const HOUR = 60 * 60 * 1000;

    it('triggers an immediate catchup when a daily task missed its window', () => {
      // App was closed for 3 days. The "next expected" run (24h after
      // lastRunAt) is now ~2 days in the past — this is the signal to
      // collapse the gap into a single immediate run on boot.
      const now = PINNED_NOW;
      const tasks: Record<string, ScheduledTask> = {
        t1: mkTask({ id: 't1', lastRunAt: now - 3 * DAY }),
      };
      applyCatchupOnRehydrate(tasks, now);
      expect(tasks.t1.nextRunAt).toBe(now);
      expect(tasks.t1.catchupPending).toBe(true);
    });

    it('picks the natural next slot when no run has been missed', () => {
      // Ran 1 hour ago. The "next expected" is at most 1 day out,
      // still in the future, so no catchup fires and we fall through
      // to the normal schedule.
      const now = PINNED_NOW;
      const tasks: Record<string, ScheduledTask> = {
        t1: mkTask({ id: 't1', lastRunAt: now - 1 * HOUR }),
      };
      applyCatchupOnRehydrate(tasks, now);
      expect(tasks.t1.nextRunAt).not.toBe(now);
      expect(tasks.t1.nextRunAt).toBeGreaterThan(now);
    });

    it('never catches up a task that has never run', () => {
      // lastRunAt undefined → expectedIfCaughtUp undefined → catchup
      // branch short-circuits. Fresh tasks follow their natural
      // schedule; they do NOT fire on boot just because they exist.
      const now = PINNED_NOW;
      const tasks: Record<string, ScheduledTask> = {
        t1: mkTask({ id: 't1', lastRunAt: undefined }),
      };
      applyCatchupOnRehydrate(tasks, now);
      expect(tasks.t1.nextRunAt).not.toBe(now);
    });

    it('skips catchup for paused tasks (nextRunAt stays undefined)', () => {
      // computeNextRunAt returns undefined for paused — both
      // expectedIfCaughtUp and naturalNext are undefined, so neither
      // path fires. Paused tasks must never trigger on rehydrate.
      const now = PINNED_NOW;
      const tasks: Record<string, ScheduledTask> = {
        t1: mkTask({ id: 't1', status: 'paused', lastRunAt: now - 7 * DAY }),
      };
      applyCatchupOnRehydrate(tasks, now);
      expect(tasks.t1.nextRunAt).toBeUndefined();
    });

    it('skips catchup for manual-frequency tasks', () => {
      // Manual-frequency tasks are user-triggered. Same undefined-return
      // path as paused — catchup math never kicks in.
      const now = PINNED_NOW;
      const tasks: Record<string, ScheduledTask> = {
        t1: mkTask({
          id: 't1',
          schedule: { frequency: 'manual' },
          lastRunAt: now - 7 * DAY,
        }),
      };
      applyCatchupOnRehydrate(tasks, now);
      expect(tasks.t1.nextRunAt).toBeUndefined();
    });

    it('resets stuck "running" runs to error on rehydrate', () => {
      // The app crashed mid-execution; the persisted run was left in
      // `running` state and would otherwise show a permanent spinner
      // in the UI forever. Rehydrate must flip these to error.
      const now = PINNED_NOW;
      const tasks: Record<string, ScheduledTask> = {
        t1: mkTask({
          id: 't1',
          runs: [
            {
              id: 'r1',
              scheduledTaskId: 't1',
              conversationId: 'c1',
              startedAt: now - 10 * 60 * 1000,
              status: 'running',
            },
          ],
        }),
      };
      applyCatchupOnRehydrate(tasks, now);
      expect(tasks.t1.runs[0].status).toBe('error');
      expect(tasks.t1.runs[0].completedAt).toBe(now);
      expect(tasks.t1.runs[0].error).toContain('restarted');
    });

    it('handles multiple tasks independently in one pass', () => {
      // Mixed fleet; each task follows its own state without bleeding
      // into the others. Guards against accidental shared-state bugs
      // in future rewrites of the loop.
      const now = PINNED_NOW;
      const tasks: Record<string, ScheduledTask> = {
        missed: mkTask({ id: 'missed', lastRunAt: now - 3 * DAY }),
        onTime: mkTask({ id: 'onTime', lastRunAt: now - 1 * HOUR }),
        paused: mkTask({ id: 'paused', status: 'paused', lastRunAt: now - 7 * DAY }),
      };
      applyCatchupOnRehydrate(tasks, now);
      expect(tasks.missed.nextRunAt).toBe(now);
      expect(tasks.onTime.nextRunAt).toBeGreaterThan(now);
      expect(tasks.paused.nextRunAt).toBeUndefined();
    });
  });
});
