import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { Script } from 'node:vm';
import { z } from 'zod';
import { computeTaskNextRunAt, applyCatchup } from '@/core/scheduler/nextRun';
import { installScheduleStore } from '@/core/scheduler/scheduleStorePort';
import { installTeamReader } from '@/core/scheduler/teamReaderPort';
import { installTriggerStore } from '@/core/trigger/triggerStorePort';
import { installChannelReader } from '@/core/trigger/channelReaderPort';
import { matchesEventFilter, withinQuietHours } from '@/core/trigger/eventFilter';
import { buildTriggerRunPermissionCeiling, type RunPermissionCeiling } from '@/core/permissions/runPermissionCeiling';
import type { ScheduledTask } from '@/types/schedule';
import type { Trigger, TriggerRun } from '@/types/trigger';
import { SETTINGS_NOT_SYNCED, type RunFailureReason, type RunService } from '../daemon/runs';
import { readTeam } from '../daemon/teams';
import { workspaceDirectory } from '../daemon/workspaces';
import type { EventLog } from '../link/events';
import { DATA_EPOCH_SQL } from '../store/settings';
import type { Store } from '../store/store';
import { SqliteSchedules, SqliteTriggers } from './stores';
import { pauseFailingTeamSchedule } from './teamSchedules';
import { TriggerSources } from './triggers';

const modelSelection = z.object({ providerId: z.string().min(1), modelId: z.string().min(1) });
const permissionMode = z.enum(['standard', 'smart', 'autonomous']);

type RunStart = { settings: Record<string, unknown>; model: z.output<typeof modelSelection> };

/** The synced settings name no model to run with. */
const NO_MODEL_CONFIGURED: RunFailureReason = 'noModelConfigured';

/**
 * The most characters of event data a run's prompt takes for `$EVENT_DATA`, as written there
 * (indented JSON). 64 KiB is about 16k tokens: it leaves the model room for the instructions
 * and the work, and covers the callbacks of common services; a larger event is refused.
 */
export const MAX_EVENT_DATA_CHARS = 64 * 1024;
/**
 * The deepest nesting of event data. Serializing recurses once per level and the indented
 * text grows with the depth on every line, so the depth is checked before the data is written.
 */
const MAX_EVENT_DEPTH = 64;
/** The desktop's limits (`triggerEngine.ts`): runs at once over all triggers, and retries of a waiting event. */
const MAX_RUNNING_TRIGGERS = 5;
const MAX_EVENT_RETRIES = 3;
const RETRY_STEP_MS = 5_000;
/** Events of one trigger that wait for its run or for a free place at once; later ones are refused. */
export const MAX_WAITING_EVENTS = 10;

/** A trigger's pattern can take exponential time on some event, and every task of the server waits meanwhile. */
const PATTERN_TIMEOUT_MS = 100;
const patternTest = new Script('new RegExp(pattern).test(text)');
const testPattern = (pattern: string, text: string) =>
  patternTest.runInNewContext({ pattern, text }, { timeout: PATTERN_TIMEOUT_MS }) as boolean;

function deeperThan(data: unknown, limit: number): boolean {
  const pending: Array<[unknown, number]> = [[data, 1]];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [value, depth] = next;
    if (typeof value !== 'object' || value === null) continue;
    if (depth > limit) return true;
    for (const child of Object.values(value)) pending.push([child, depth + 1]);
  }
  return false;
}

/** The event data as the prompt and the history take it, or nothing when it is too large. */
function eventText(data: unknown): { compact: string; indented: string } | undefined {
  if (deeperThan(data, MAX_EVENT_DEPTH)) return undefined;
  const compact = JSON.stringify(data);
  if (compact.length > MAX_EVENT_DATA_CHARS) return undefined;
  const indented = JSON.stringify(data, null, 2);
  return indented.length > MAX_EVENT_DATA_CHARS ? undefined : { compact, indented };
}

// Binary search skips long offline periods without iterating over every missed hour.
function latestDue(task: ScheduledTask, first: number, now: number) {
  let low = first;
  let high = now;
  while (low < high) {
    const mid = low + Math.ceil((high - low) / 2);
    const occurrence = computeTaskNextRunAt(task, mid - 1)!;
    if (occurrence <= now) low = occurrence;
    else high = mid - 1;
  }
  return low;
}

export class AutomationService {
  readonly schedules: SqliteSchedules;
  readonly triggers: SqliteTriggers;
  readonly sources: TriggerSources;
  private timer?: NodeJS.Timeout;
  /** The retry timers of each trigger's waiting events. */
  private readonly waiting = new Map<string, Set<NodeJS.Timeout>>();

  private readonly store: Store;
  private readonly runs: RunService;
  private readonly events: () => EventLog;

  constructor(store: Store, runs: RunService, events: () => EventLog) {
    this.store = store;
    this.runs = runs;
    this.events = events;
    this.schedules = new SqliteSchedules(store);
    this.triggers = new SqliteTriggers(store);
    this.sources = new TriggerSources(store, this.triggers, (id, data) => this.dispatch(id, data),
      (id, reason) => this.refuseTrigger(this.triggers.get(id)!, reason));
  }

  start() {
    if (this.timer) return;
    installScheduleStore(this.schedules);
    installTriggerStore(this.triggers);
    installTeamReader({ get: id => readTeam(this.store, id) });
    installChannelReader({ get: () => undefined, resolveApprovalTarget: () => null });
    this.tick(true);
    this.timer = setInterval(() => this.tick(false), 30_000);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.sources.stop();
    for (const timers of this.waiting.values()) for (const timer of timers) clearTimeout(timer);
    this.waiting.clear();
  }

  private tick(startup: boolean) {
    this.sources.refresh();
    const now = this.store.now();
    const due = this.store.db.prepare("SELECT id,next_run_at FROM schedules WHERE location='cloud' AND paused=0 AND next_run_at<=?").all(now);
    for (const row of due) {
      const task = this.schedules.require(String(row.id));
      const first = Number(row.next_run_at);
      const caught = startup && applyCatchup([task], now)[0].catchupPending === true;
      const scheduledFor = caught ? latestDue(task, first, now) : first;
      const start = this.runStart(task.cloudFolderId, task.teamId);
      if (typeof start === 'string') {
        // The occurrence is recorded as failed, which also moves the schedule to its next time.
        this.schedules.appendRun({
          id: randomUUID(), scheduledTaskId: task.id, conversationId: '', startedAt: now, completedAt: now, status: 'error', error: start, catchup: caught,
        }, scheduledFor);
        const paused = pauseFailingTeamSchedule(this.store, task.id);
        this.events().publishEvent('automation.failed', null, {
          kind: 'schedule', automationId: task.id, name: task.name, reason: start, ...(paused && { paused }),
        });
        continue;
      }
      const conversationId = randomUUID();
      this.enqueue(start, {
        conversationId, name: task.name, source: 'schedule', prompt: task.skillName ? '/' + task.skillName + ' ' + task.prompt : task.prompt,
        cloudFolderId: task.cloudFolderId, teamId: task.teamId, mode: task.permissionMode, ceiling: this.runs.scheduledPermissionCeiling(), catchup: caught,
      }, runId => this.schedules.appendRun({ id: runId, scheduledTaskId: task.id, conversationId, startedAt: now, status: 'running', catchup: caught }, scheduledFor));
    }
  }

  /**
   * The synced settings and model a run starts with, or why no run can start. A run in a cloud
   * folder that was deleted has no folder to work in, and one with a team that is gone has nobody.
   */
  private runStart(cloudFolderId: string | undefined, teamId?: string): RunStart | RunFailureReason {
    if (teamId !== undefined && !readTeam(this.store, teamId)) return 'teamUnavailable';
    if (cloudFolderId !== undefined && !this.store.db.prepare('SELECT 1 FROM cloud_folders WHERE id=? AND deleted_at IS NULL').get(cloudFolderId)) {
      return 'workspaceUnreadable';
    }
    const settings = this.runs.automationSettings();
    if (!settings) return SETTINGS_NOT_SYNCED;
    const model = modelSelection.safeParse(settings.activeModel);
    return model.success ? { settings, model: model.data } : NO_MODEL_CONFIGURED;
  }

  dispatch(id: string, data: unknown) {
    this.handle(id, data, 0);
  }

  /** The desktop's order (`triggerEngine.handleEvent`): quiet hours, filter, debounce, then the run limits. */
  private handle(id: string, data: unknown, attempt: number) {
    const trigger = this.triggers.get(id);
    if (!trigger || trigger.location !== 'cloud' || trigger.status !== 'active') return;
    const now = this.store.now();
    if (trigger.quietHours?.enabled) {
      const time = new Intl.DateTimeFormat('en-GB', { timeZone: trigger.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
      if (withinQuietHours(trigger.quietHours, Number(time.replace(':', '')))) return;
    }
    const text = eventText(data);
    if (!text) return this.refuseTrigger(trigger, 'eventTooLarge');
    const digest = createHash('sha256').update(text.compact).digest('hex');
    const base = { triggerId: id, startedAt: now, eventSummary: text.compact.slice(0, 200) };
    let skip: TriggerRun['status'] | undefined;
    if (!matchesEventFilter(trigger, data, testPattern)) skip = 'filtered';
    else if (trigger.debounce.enabled && this.store.db.prepare(`SELECT 1 FROM trigger_runs WHERE trigger_id=? AND event_digest=?
      AND run_id IS NOT NULL AND started_at>? LIMIT 1`).get(id, digest, now - trigger.debounce.windowSeconds * 1000)) skip = 'debounced';
    if (skip) {
      this.triggers.appendRun({ ...base, id: randomUUID(), conversationId: '', completedAt: now, status: skip }, digest);
      return;
    }
    // A trigger runs one event at a time and at most five triggers run at once; an event that
    // finds no place is handled again after 5, 10 and 15 seconds and then dropped, as on the desktop.
    const running = this.store.db.prepare("SELECT DISTINCT trigger_id AS id FROM trigger_runs WHERE outcome='running'").all().map(row => String(row.id));
    if (running.includes(id) || running.length >= MAX_RUNNING_TRIGGERS) {
      if (attempt >= MAX_EVENT_RETRIES) return;
      const timers = this.waiting.get(id) ?? new Set<NodeJS.Timeout>();
      if (attempt === 0 && timers.size >= MAX_WAITING_EVENTS) return this.refuseTrigger(trigger, 'eventQueueFull', text.compact);
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (timers.size === 0) this.waiting.delete(id);
        this.handle(id, data, attempt + 1);
      }, RETRY_STEP_MS * (attempt + 1));
      timer.unref();
      timers.add(timer);
      this.waiting.set(id, timers);
      return;
    }
    const action = trigger.action;
    const cloudFolderId = action.cloudFolderId ?? (trigger.source.type === 'file' ? trigger.source.cloudFolderId : undefined);
    const start = this.runStart(cloudFolderId);
    if (typeof start === 'string') return this.refuseTrigger(trigger, start, text.compact);
    const conversationId = randomUUID();
    const message = action.prompt.replaceAll('$EVENT_DATA', () => text.indented);
    this.enqueue(start, {
      conversationId, name: trigger.name, source: 'trigger', prompt: action.skillName ? '/' + action.skillName + ' ' + message : message,
      cloudFolderId,
      ceiling: buildTriggerRunPermissionCeiling(action),
    }, runId => this.triggers.appendRun({ ...base, id: runId, conversationId, status: 'running' }, digest));
  }

  /** An event that cannot run, or a source that stopped: recorded with its reason and no conversation, and the desktop is told. */
  private refuseTrigger(trigger: Trigger, reason: RunFailureReason, summary?: string) {
    const now = this.store.now();
    this.triggers.appendRun({
      id: randomUUID(), triggerId: trigger.id, conversationId: '', startedAt: now, completedAt: now, status: 'error', error: reason,
      ...(summary === undefined ? {} : { eventSummary: summary.slice(0, 200) }),
    });
    this.events().publishEvent('automation.failed', null, { kind: 'trigger', automationId: trigger.id, name: trigger.name, reason });
  }

  private enqueue({ settings, model }: RunStart, input: {
    conversationId: string; name: string; source: 'schedule' | 'trigger'; prompt: string; cloudFolderId?: string; teamId?: string;
    mode?: string; ceiling: RunPermissionCeiling; catchup?: boolean;
  }, record: (id: string) => void) {
    const mode = permissionMode.parse(input.mode ?? settings.permissionMode);
    const now = this.store.now();
    this.runs.enqueue({
      conversationId: input.conversationId, source: input.source, message: input.prompt, hidden: input.source === 'trigger',
      runPermissionCeiling: input.ceiling, catchup: input.catchup,
    }, runId => {
      // Every driver mounts the task folder and none creates it: a cloud folder exists already, an empty one is made here.
      if (!input.cloudFolderId) mkdirSync(workspaceDirectory(this.store.dataDir, 'empty', input.conversationId), { recursive: true, mode: 0o770 });
      this.store.db.prepare(`INSERT INTO conversations (id,title,location,location_epoch,workspace_kind,workspace_id,permission_mode,model,team_id,status,created_at,updated_at)
        VALUES (?,?,'cloud',${DATA_EPOCH_SQL},?,?,?,?,?,'queued',?,?)`).run(input.conversationId, input.name, input.cloudFolderId ? 'cloudFolder' : 'empty',
          input.cloudFolderId ?? null, mode, JSON.stringify(model), input.teamId ?? null, now, now);
      record(runId);
    });
  }
}
