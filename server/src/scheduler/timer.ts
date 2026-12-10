import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { computeTaskNextRunAt, applyCatchup } from '@/core/scheduler/nextRun';
import { installScheduleStore } from '@/core/scheduler/scheduleStorePort';
import { installTeamReader } from '@/core/scheduler/teamReaderPort';
import { installTriggerStore } from '@/core/trigger/triggerStorePort';
import { installChannelReader } from '@/core/trigger/channelReaderPort';
import { matchesEventFilter, withinQuietHours } from '@/core/trigger/eventFilter';
import { buildTriggerRunPermissionCeiling, type RunPermissionCeiling } from '@/core/permissions/runPermissionCeiling';
import type { ScheduledTask } from '@/types/schedule';
import type { TriggerRun } from '@/types/trigger';
import type { RunService } from '../daemon/runs';
import type { Store } from '../store/store';
import { SqliteSchedules, SqliteTriggers } from './stores';
import { TriggerSources } from './triggers';

const modelSelection = z.object({ providerId: z.string().min(1), modelId: z.string().min(1) });
const permissionMode = z.enum(['standard', 'smart', 'autonomous']);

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

  private readonly store: Store;
  private readonly runs: RunService;

  constructor(store: Store, runs: RunService) {
    this.store = store;
    this.runs = runs;
    this.schedules = new SqliteSchedules(store);
    this.triggers = new SqliteTriggers(store);
    this.sources = new TriggerSources(store, this.triggers, (id, data) => this.dispatch(id, data));
  }

  start() {
    if (this.timer) return;
    installScheduleStore(this.schedules);
    installTriggerStore(this.triggers);
    installTeamReader({ get: () => undefined });
    installChannelReader({ get: () => undefined, resolveApprovalTarget: () => null });
    this.tick(true);
    this.timer = setInterval(() => this.tick(false), 30_000);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.sources.stop();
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
      const conversationId = randomUUID();
      this.enqueue({
        conversationId, name: task.name, source: 'schedule', prompt: task.skillName ? '/' + task.skillName + ' ' + task.prompt : task.prompt,
        cloudFolderId: task.cloudFolderId, mode: task.permissionMode, ceiling: this.runs.scheduledPermissionCeiling(), catchup: caught,
      }, runId => this.schedules.appendRun({ id: runId, scheduledTaskId: task.id, conversationId, startedAt: now, status: 'running', catchup: caught }, scheduledFor));
    }
  }

  dispatch(id: string, data: unknown) {
    const trigger = this.triggers.get(id);
    if (!trigger || trigger.location !== 'cloud' || trigger.status !== 'active') return;
    const now = this.store.now();
    if (trigger.quietHours?.enabled) {
      const time = new Intl.DateTimeFormat('en-GB', { timeZone: trigger.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
      if (withinQuietHours(trigger.quietHours, Number(time.replace(':', '')))) return;
    }
    const serialized = JSON.stringify(data);
    const digest = createHash('sha256').update(serialized).digest('hex');
    const base = { triggerId: id, startedAt: now, eventSummary: serialized.slice(0, 200) };
    let skip: TriggerRun['status'] | undefined;
    if (!matchesEventFilter(trigger, data)) skip = 'filtered';
    else if (trigger.debounce.enabled && this.store.db.prepare(`SELECT 1 FROM trigger_runs WHERE trigger_id=? AND event_digest=?
      AND run_id IS NOT NULL AND started_at>? LIMIT 1`).get(id, digest, now - trigger.debounce.windowSeconds * 1000)) skip = 'debounced';
    if (skip) {
      this.triggers.appendRun({ ...base, id: randomUUID(), conversationId: '', completedAt: now, status: skip }, digest);
      return;
    }
    const conversationId = randomUUID();
    const action = trigger.action;
    const message = action.prompt.replaceAll('$EVENT_DATA', () => JSON.stringify(data, null, 2));
    this.enqueue({
      conversationId, name: trigger.name, source: 'trigger', prompt: action.skillName ? '/' + action.skillName + ' ' + message : message,
      cloudFolderId: action.cloudFolderId ?? (trigger.source.type === 'file' ? trigger.source.cloudFolderId : undefined),
      ceiling: buildTriggerRunPermissionCeiling(action),
    }, runId => this.triggers.appendRun({ ...base, id: runId, conversationId, status: 'running' }, digest));
  }

  private enqueue(input: {
    conversationId: string; name: string; source: 'schedule' | 'trigger'; prompt: string; cloudFolderId?: string;
    mode?: string; ceiling: RunPermissionCeiling; catchup?: boolean;
  }, record: (id: string) => void) {
    const settings = this.runs.automationSettings();
    const model = modelSelection.parse(settings.activeModel);
    const mode = permissionMode.parse(input.mode ?? settings.permissionMode);
    const now = this.store.now();
    this.runs.enqueue({
      conversationId: input.conversationId, source: input.source, message: input.prompt, hidden: input.source === 'trigger',
      runPermissionCeiling: input.ceiling, catchup: input.catchup,
    }, runId => {
      this.store.db.prepare(`INSERT INTO conversations (id,title,location,workspace_kind,workspace_id,permission_mode,model,status,created_at,updated_at)
        VALUES (?,?,'cloud',?,?,?,?,'queued',?,?)`).run(input.conversationId, input.name, input.cloudFolderId ? 'cloudFolder' : 'empty',
          input.cloudFolderId ?? null, mode, JSON.stringify(model), now, now);
      record(runId);
    });
  }
}
