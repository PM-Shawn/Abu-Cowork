import { randomBytes } from 'node:crypto';
import { RpcErrorCode } from '@abu/protocol';
import { computeTaskNextRunAt } from '@/core/scheduler/nextRun';
import type { ScheduleStore } from '@/core/scheduler/scheduleStorePort';
import type { TriggerStore } from '@/core/trigger/triggerStorePort';
import type { ScheduledTask, ScheduledTaskRun } from '@/types/schedule';
import type { Trigger, TriggerRun } from '@/types/trigger';
import { RpcFailure } from '../link/rpcFailure';
import type { Store } from '../store/store';
import { hashWebhookToken } from './webhooks';

type Definition = ScheduledTask | Trigger;
type History = ScheduledTaskRun | TriggerRun;

abstract class Definitions<T extends Definition, R extends History> {
  readonly store: Store;
  readonly table: 'schedules' | 'triggers';
  readonly history: 'schedule_runs' | 'trigger_runs';
  readonly owner: 'schedule_id' | 'trigger_id';
  constructor(store: Store, table: 'schedules' | 'triggers', history: 'schedule_runs' | 'trigger_runs', owner: 'schedule_id' | 'trigger_id') {
    this.store = store;
    this.table = table;
    this.history = history;
    this.owner = owner;
  }

  get(id: string): T | undefined {
    const row = this.store.db.prepare(`SELECT definition, location FROM ${this.table} WHERE id=?`).get(id);
    if (!row) return undefined;
    const definition: T = JSON.parse(String(row.definition));
    const records = this.store.db.prepare(`SELECT record FROM ${this.history} WHERE ${this.owner}=? ORDER BY started_at DESC, rowid DESC LIMIT 20`).all(id);
    return { ...definition, location: row.location, runs: records.map(r => JSON.parse(String(r.record))) };
  }

  require(id: string, deviceId?: string): T {
    const item = this.get(id);
    if (!item || (item.location === 'device' && this.releaseOwner(id) !== deviceId)) {
      throw new RpcFailure(RpcErrorCode.notFound, 'Automation not found');
    }
    return item;
  }

  private releaseOwner(id: string) {
    return this.store.db.prepare(`SELECT release_device_id FROM ${this.table} WHERE id=?`).get(id)?.release_device_id;
  }

  list(deviceId?: string): T[] {
    return this.store.db.prepare(`SELECT id FROM ${this.table} WHERE location='cloud' OR release_device_id=?`)
      .all(deviceId ?? null).map(row => this.get(String(row.id))!);
  }

  release(id: string, deviceId: string): T {
    const item = this.require(id, deviceId);
    this.store.db.prepare(`UPDATE ${this.table} SET location='device', release_device_id=?, updated_at=? WHERE id=?`).run(deviceId, this.store.now(), id);
    return { ...item, location: 'device', runs: [], totalRuns: 0 };
  }

  remove(id: string) {
    this.store.db.prepare(`DELETE FROM ${this.table} WHERE id=?`).run(id);
  }

  deleteFor(id: string, deviceId: string, releasedOnly: boolean) {
    const item = this.get(id);
    if (!item) return;
    if (releasedOnly && item.location !== 'device') throw new RpcFailure(RpcErrorCode.requestConflict, 'The automation runs in the cloud');
    this.require(id, deviceId);
    this.remove(id);
  }

  updateRun(id: string, patch: Partial<R>) {
    const row = this.store.db.prepare(`SELECT record FROM ${this.history} WHERE id=?`).get(id);
    if (!row) throw new Error('Run history not found');
    const record: R = { ...JSON.parse(String(row.record)), ...patch };
    this.store.db.prepare(`UPDATE ${this.history} SET record=?, outcome=? WHERE id=?`).run(JSON.stringify(record), record.status, id);
  }
}

export class SqliteSchedules extends Definitions<ScheduledTask, ScheduledTaskRun> implements ScheduleStore {
  constructor(store: Store) { super(store, 'schedules', 'schedule_runs', 'schedule_id'); }

  upsert(task: ScheduledTask, deviceId?: string) {
    const existing = this.get(task.id);
    if (existing) this.require(task.id, deviceId);
    const now = this.store.now();
    const keepNext = existing?.status === task.status && existing.location === 'cloud' && existing.timezone === task.timezone
      && JSON.stringify(existing.schedule) === JSON.stringify(task.schedule);
    const nextRunAt = keepNext ? existing.nextRunAt : computeTaskNextRunAt(task, now);
    const stats = this.store.db.prepare('SELECT count(*) AS count, max(started_at) AS last FROM schedule_runs WHERE schedule_id=?').get(task.id)!;
    const definition: ScheduledTask = { ...task, location: 'cloud', runs: [], totalRuns: Number(stats.count),
      lastRunAt: stats.last === null ? undefined : Number(stats.last), updatedAt: now, nextRunAt };
    this.store.db.prepare(`INSERT INTO schedules (id, definition, timezone, location, next_run_at, paused, created_by_device_id, updated_at)
      VALUES (?, ?, ?, 'cloud', ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET definition=excluded.definition, timezone=excluded.timezone,
      location='cloud', release_device_id=NULL, next_run_at=excluded.next_run_at, paused=excluded.paused, updated_at=excluded.updated_at`)
      .run(task.id, JSON.stringify(definition), task.timezone!, nextRunAt ?? null, Number(task.status === 'paused'), deviceId ?? null, now);
  }

  appendRun(run: ScheduledTaskRun, scheduledFor = run.startedAt) {
    const task = this.require(run.scheduledTaskId);
    const next = computeTaskNextRunAt(task, run.startedAt);
    this.store.transaction(() => {
      this.store.db.prepare(`INSERT INTO schedule_runs (id,schedule_id,run_id,scheduled_for,catchup,started_at,outcome,record)
        VALUES (?,?,?,?,?,?,?,?)`).run(run.id, task.id, run.id, scheduledFor, Number(run.catchup === true), run.startedAt, run.status, JSON.stringify(run));
      const definition = { ...task, runs: [], totalRuns: task.totalRuns + 1, nextRunAt: next, lastRunAt: run.startedAt };
      this.store.db.prepare('UPDATE schedules SET definition=?, next_run_at=? WHERE id=?').run(JSON.stringify(definition), next ?? null, task.id);
    });
  }
}

export class SqliteTriggers extends Definitions<Trigger, TriggerRun> implements TriggerStore {
  constructor(store: Store) { super(store, 'triggers', 'trigger_runs', 'trigger_id'); }

  upsert(trigger: Trigger, deviceId?: string) {
    const existing = this.get(trigger.id);
    if (existing) this.require(trigger.id, deviceId);
    const stats = this.store.db.prepare('SELECT count(*) AS count, max(started_at) AS last FROM trigger_runs WHERE trigger_id=?').get(trigger.id)!;
    const definition: Trigger = { ...trigger, location: 'cloud', runs: [], totalRuns: Number(stats.count),
      lastTriggeredAt: stats.last === null ? undefined : Number(stats.last), updatedAt: this.store.now() };
    const previous = this.secretId(trigger.id);
    this.store.transaction(() => {
      this.store.db.prepare(`INSERT INTO triggers (id,definition,location,created_by_device_id,updated_at) VALUES (?,?,'cloud',?,?)
        ON CONFLICT(id) DO UPDATE SET definition=excluded.definition,location='cloud',release_device_id=NULL,updated_at=excluded.updated_at`)
        .run(trigger.id, JSON.stringify(definition), deviceId ?? null, definition.updatedAt);
      if (trigger.source.type === 'http' && !previous) {
        const token = randomBytes(32).toString('base64url');
        const secret = this.store.secrets.put('webhook', Buffer.from(token));
        this.store.db.prepare('UPDATE triggers SET webhook_token_hash=?,webhook_secret_id=? WHERE id=?').run(hashWebhookToken(token), secret, trigger.id);
      } else if (trigger.source.type !== 'http' && previous) {
        this.store.db.prepare('UPDATE triggers SET webhook_token_hash=NULL,webhook_secret_id=NULL WHERE id=?').run(trigger.id);
        this.store.secrets.delete(previous);
      }
    });
  }

  private secretId(id: string) {
    return this.store.db.prepare('SELECT webhook_secret_id FROM triggers WHERE id=?').get(id)?.webhook_secret_id as string | undefined;
  }

  override remove(id: string) {
    const secret = this.secretId(id);
    this.store.transaction(() => {
      super.remove(id);
      if (secret) this.store.secrets.delete(secret);
    });
  }

  tokenHash(id: string): string | undefined {
    const row = this.store.db.prepare("SELECT webhook_token_hash FROM triggers WHERE id=? AND location='cloud' AND json_extract(definition,'$.status')='active'")
      .get(id);
    return typeof row?.webhook_token_hash === 'string' ? row.webhook_token_hash : undefined;
  }

  webhookUrl(id: string, origin: string) {
    this.require(id);
    const secret = this.secretId(id);
    if (!secret) throw new RpcFailure(RpcErrorCode.invalidParams, 'This trigger has no webhook');
    return new URL('/hooks/' + encodeURIComponent(id) + '/' + Buffer.from(this.store.secrets.get(secret)).toString(), origin).href;
  }

  appendRun(run: TriggerRun, digest?: string) {
    const trigger = this.require(run.triggerId);
    this.store.transaction(() => {
      this.store.db.prepare(`INSERT INTO trigger_runs (id,trigger_id,run_id,event_digest,started_at,outcome,record)
        VALUES (?,?,?,?,?,?,?)`).run(run.id, trigger.id, run.conversationId ? run.id : null, digest ?? null, run.startedAt, run.status, JSON.stringify(run));
      this.store.db.prepare('UPDATE triggers SET definition=? WHERE id=?').run(JSON.stringify({
        ...trigger, runs: [], totalRuns: trigger.totalRuns + 1, lastTriggeredAt: run.startedAt,
      }), trigger.id);
    });
  }
}
