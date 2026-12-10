import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { heldAnswer, startRunFixture, until, toolResults, type RunFixture } from '../daemon/testing/runFixture';
import { AutomationService } from './timer';
import type { ScheduledTask } from '@/types/schedule';
import type { Trigger } from '@/types/trigger';

const scratch = join(process.cwd(), '.agent', 'automation-tests');
const workerPath = join(scratch, 'worker.mjs');
let fixture: RunFixture;
let service: AutomationService;
beforeAll(async () => {
  await mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-03-05T00:59:30Z'));
});
afterEach(async () => {
  service?.stop();
  await fixture?.close();
  vi.useRealTimers();
});

function connect() {
  service = new AutomationService(fixture.store, fixture.service);
}
const task: ScheduledTask = {
  id: 'daily', name: 'Report', status: 'active', location: 'cloud', timezone: 'Asia/Shanghai',
  schedule: { frequency: 'daily', time: { hour: 9, minute: 0 } }, prompt: 'Report',
  createdAt: 1, updatedAt: 1, totalRuns: 0, runs: [],
};
const trigger: Trigger = {
  id: 'web', name: 'Alert', status: 'active', location: 'cloud', timezone: 'UTC', source: { type: 'http' },
  action: { prompt: 'Read $EVENT_DATA', capability: 'read_tools' }, filter: { type: 'always' },
  debounce: { enabled: true, windowSeconds: 30 }, createdAt: 1, updatedAt: 1, runs: [], totalRuns: 0,
};

it('keeps released history on the server and grants only the requesting computer the device copy', async () => {
  fixture = await startRunFixture({ workerPath, scratch, answer: () => 'Ready' });
  connect();
  service.schedules.upsert(task, 'office');
  service.start();
  await vi.advanceTimersByTimeAsync(30_000);
  await until(fixture, () => service.schedules.get(task.id)?.runs[0]?.status === 'completed');
  const run = service.schedules.require(task.id).runs[0];
  expect(service.schedules.release(task.id, 'office')).toMatchObject({ location: 'device', totalRuns: 0, runs: [] });
  expect(service.schedules.list('laptop')).toEqual([]);
  expect(service.schedules.list('office')[0].location).toBe('device');
  service.schedules.remove(task.id);
  expect(fixture.store.db.prepare('SELECT run_id FROM schedule_runs WHERE schedule_id=?').get(task.id)?.run_id).toBe(run.id);
  service.schedules.upsert(task, 'office');
  expect(service.schedules.require(task.id).runs).toEqual([run]);
}, 60_000);

it('delivers a scheduled approval through the W8 notification router while the desktop is offline', async () => {
  fixture = await startRunFixture({ workerPath, scratch, answer: () => ({ calls: [
    { name: 'run_command', id: 'review', input: { command: 'rm -f note.txt' } },
  ] }) });
  connect();
  service.schedules.upsert(task);
  service.start();
  await vi.advanceTimersByTimeAsync(30_000);
  await until(fixture, () => fixture.published.some(event => event.type === 'notification'));
  const record = service.schedules.require(task.id).runs[0];
  expect(fixture.store.db.prepare('SELECT state,waiting_for FROM runs WHERE id=?').get(record.id))
    .toEqual({ state: 'waiting', waiting_for: 'approval' });
  expect(fixture.published.find(event => event.type === 'notification')?.payload).toMatchObject({ kind: 'action', conversationId: record.conversationId });
}, 60_000);

it('records filtered and debounced callbacks without creating conversations', async () => {
  fixture = await startRunFixture({ workerPath, scratch, answer: () => 'Ready' });
  connect();
  service.triggers.upsert({ ...trigger, filter: { type: 'keyword', field: 'message', keywords: ['Alarm'] } });
  service.dispatch(trigger.id, { message: 'OK' });
  service.dispatch(trigger.id, { message: 'Alarm' });
  service.dispatch(trigger.id, { message: 'Alarm' });
  const records = service.triggers.require(trigger.id).runs;
  expect(records.map(run => run.status)).toEqual(['debounced', 'running', 'filtered']);
  expect([records[0].conversationId, records[2].conversationId]).toEqual(['', '']);
  expect(fixture.store.db.prepare('SELECT count(*) AS count FROM conversations').get()?.count).toBe(1);
});

it('runs on Shanghai time and coalesces three missed days into one labelled catch-up conversation', async () => {
  fixture = await startRunFixture({ workerPath, scratch, answer: () => 'Ready' });
  connect();
  service.schedules.upsert(task);
  service.start();
  expect(service.schedules.get(task.id)?.nextRunAt).toBe(Date.parse('2026-03-05T01:00:00Z'));
  await vi.advanceTimersByTimeAsync(30_000);
  const finished = () => service.schedules.get(task.id)?.runs[0]?.status === 'completed';
  await until(fixture, finished);
  service.stop();
  vi.setSystemTime(new Date('2026-03-08T02:00:00Z'));
  await fixture.restart();
  connect();
  service.start();
  await until(fixture, () => service.schedules.get(task.id)?.runs.length === 2 && finished());
  const records = service.schedules.get(task.id)!.runs;
  expect(records[0].catchup).toBe(true);
  expect(records[0].conversationId).not.toBe(records[1].conversationId);
  const notices = fixture.store.db.prepare("SELECT * FROM notifications WHERE kind = 'scheduleDone' ORDER BY rowid").all();
  expect(notices).toHaveLength(2);
  expect(fixture.published.filter(event => event.type === 'notification').at(-1)?.payload).toMatchObject({
    text: expect.stringContaining('catch-up'), kind: 'scheduleDone',
  });
  expect(fixture.store.db.prepare('SELECT scheduled_for FROM schedule_runs WHERE catchup=1').get()?.scheduled_for)
    .toBe(Date.parse('2026-03-08T01:00:00Z'));
}, 60_000);

it('runs one labelled catch-up when the server was off before the first run of a new task', async () => {
  fixture = await startRunFixture({ workerPath, scratch, answer: () => 'Ready' });
  connect();
  service.schedules.upsert(task);
  vi.setSystemTime(new Date('2026-03-08T02:00:00Z'));
  await fixture.restart();
  connect();
  service.start();
  await until(fixture, () => service.schedules.get(task.id)?.runs[0]?.status === 'completed');
  const records = service.schedules.get(task.id)!.runs;
  expect(records).toHaveLength(1);
  expect(records[0].catchup).toBe(true);
  expect(fixture.store.db.prepare('SELECT scheduled_for FROM schedule_runs WHERE schedule_id=?').all(task.id))
    .toEqual([{ scheduled_for: Date.parse('2026-03-08T01:00:00Z') }]);
  expect(service.schedules.get(task.id)?.nextRunAt).toBe(Date.parse('2026-03-09T01:00:00Z'));
}, 60_000);

it('schedules the first available instant at the spring DST gap', async () => {
  fixture = await startRunFixture({ workerPath, scratch, answer: () => 'ready' });
  connect();
  vi.setSystemTime(new Date('2026-03-08T06:00:00Z'));
  service.schedules.upsert({ ...task, timezone: 'America/New_York', schedule: { frequency: 'daily', time: { hour: 2, minute: 30 } } });
  expect(service.schedules.get(task.id)?.nextRunAt).toBe(Date.parse('2026-03-08T07:00:00Z'));
});

it('refuses write_file on a read_tools trigger and retains the ceiling after worker recovery', async () => {
  const held = heldAnswer();
  const write = (id: string) => ({ calls: [{ id, name: 'write_file', input: { path: 'forbidden.txt', content: 'no' } }] });
  const replies = [write('first-write'), held.promise, write('second-write'), 'Ready'];
  fixture = await startRunFixture({ workerPath, scratch, answer: (_call, index) => replies[index] });
  connect();
  service.triggers.upsert(trigger);
  service.dispatch(trigger.id, { message: 'Alarm' });
  await until(fixture, () => fixture.model.calls.length === 2);
  const refused = /denied|not allowed|outside|unavailable|not available|not found|not permitted/i;
  expect(toolResults(fixture.model.calls[1]).write_file).toMatch(refused);
  expect(fixture.model.calls[0].tools?.map(tool => tool.function.name)).not.toContain('write_file');
  const record = service.triggers.get(trigger.id)!.runs[0];
  await fixture.restart();
  held.release('Original attempt stopped');
  connect();
  await until(fixture, () => service.triggers.get(trigger.id)?.runs[0].status === 'completed');
  expect(fixture.model.calls[2].tools?.map(tool => tool.function.name)).not.toContain('write_file');
  expect(toolResults(fixture.model.calls[3]).write_file).toMatch(refused);
  expect(existsSync(join(fixture.root, 'env', record.conversationId, 'workspace', 'forbidden.txt'))).toBe(false);
}, 60_000);
