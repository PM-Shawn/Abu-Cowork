import { mkdir } from 'node:fs/promises';
import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { heldAnswer, startRunFixture, until, toolResults, type RunFixture } from '../daemon/testing/runFixture';
import { AutomationService, MAX_EVENT_DATA_CHARS, MAX_WAITING_EVENTS } from './timer';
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
  service = new AutomationService(fixture.store, fixture.service, () => fixture.events);
}
function failures() {
  return fixture.published.filter(event => event.type === 'automation.failed').map(event => event.payload);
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

it('gives a scheduled conversation its own task folder before its environment is created', async () => {
  fixture = await startRunFixture({ workerPath, scratch, answer: () => 'Ready', mountWorkspaces: true });
  connect();
  service.schedules.upsert(task);
  service.start();
  await vi.advanceTimersByTimeAsync(30_000);
  await until(fixture, () => ['completed', 'error'].includes(service.schedules.get(task.id)?.runs[0]?.status ?? 'running'));
  const record = service.schedules.require(task.id).runs[0];
  expect(record.status).toBe('completed');
  expect(existsSync(join(fixture.store.dataDir, 'workspaces', record.conversationId))).toBe(true);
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

it('gives up on a pattern that takes too long and goes on serving', async () => {
  fixture = await startRunFixture({ workerPath, scratch, answer: () => 'Ready' });
  connect();
  service.triggers.upsert({ ...trigger, filter: { type: 'regex', field: 'message', pattern: '(a+)+$' } });
  // Without a limit this takes longer than any test: the time doubles with every letter.
  service.dispatch(trigger.id, { message: `${'a'.repeat(60)}!` });
  service.dispatch(trigger.id, { message: 'aaa' });
  expect(service.triggers.require(trigger.id).runs.map(run => run.status)).toEqual(['running', 'filtered']);
});

it('refuses an event too large or too deeply nested for the prompt without a conversation, and tells the desktop', async () => {
  fixture = await startRunFixture({ workerPath, scratch, answer: () => 'Ready' });
  connect();
  service.triggers.upsert({ ...trigger, debounce: { enabled: false, windowSeconds: 0 } });
  let nested: unknown = 'leaf';
  for (let depth = 0; depth < 20_000; depth += 1) nested = [nested];
  // Short in compact form; the indentation of the prompt text makes it larger than the limit.
  let indented: unknown = Array.from({ length: 1_000 }, () => 1);
  for (let depth = 0; depth < 50; depth += 1) indented = [indented];
  service.dispatch(trigger.id, nested);
  service.dispatch(trigger.id, { message: 'a'.repeat(MAX_EVENT_DATA_CHARS) });
  service.dispatch(trigger.id, indented);
  const refused = { status: 'error', error: 'eventTooLarge', conversationId: '' };
  expect(service.triggers.require(trigger.id).runs).toEqual([
    expect.objectContaining(refused), expect.objectContaining(refused), expect.objectContaining(refused),
  ]);
  expect(fixture.store.db.prepare('SELECT count(*) AS count FROM conversations').get()?.count).toBe(0);
  expect(failures()).toEqual(Array(3).fill({ kind: 'trigger', automationId: trigger.id, name: trigger.name, reason: 'eventTooLarge' }));

  service.dispatch(trigger.id, { message: 'Alarm' });
  expect(service.triggers.require(trigger.id).runs[0].status).toBe('running');
});

it('runs one event of a trigger and five triggers at once, retrying a waiting event after 5, 10 and 15 seconds as the desktop does', async () => {
  const held = heldAnswer();
  fixture = await startRunFixture({ workerPath, scratch, answer: () => held.promise });
  connect();
  const ids = ['t1', 't2', 't3', 't4', 't5', 't6'];
  for (const id of ids) service.triggers.upsert({ ...trigger, id, debounce: { enabled: false, windowSeconds: 0 } });
  for (const id of ids) service.dispatch(id, { message: id });
  for (let index = 0; index < MAX_WAITING_EVENTS; index += 1) service.dispatch('t1', { message: `again ${index}` });
  service.dispatch('t1', { message: 'one too many' });
  const outcomes = () => ids.map(id => service.triggers.require(id).runs.map(run => run.error ?? run.status));
  expect(outcomes()).toEqual([['eventQueueFull', 'running'], ['running'], ['running'], ['running'], ['running'], []]);
  expect(failures()).toEqual([{ kind: 'trigger', automationId: 't1', name: trigger.name, reason: 'eventQueueFull' }]);

  fixture.service.stopConversation(service.triggers.require('t2').runs[0].conversationId);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(outcomes()[5]).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(outcomes()[5]).toEqual(['running']);

  // The events of t1 wait through three retries while its run goes on, then are dropped.
  await vi.advanceTimersByTimeAsync(10_000 + 15_000);
  expect(outcomes()[0]).toEqual(['eventQueueFull', 'running']);
  for (let index = 0; index < MAX_WAITING_EVENTS; index += 1) service.dispatch('t1', { message: `later ${index}` });
  expect(outcomes()[0]).toEqual(['eventQueueFull', 'running']);
  held.release('Ready');
}, 60_000);

// A folder's mode refuses no reader on Windows, nor root anywhere.
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'starts with a watched folder the server may not read, and records that trigger as failed and tells the desktop', async () => {
    fixture = await startRunFixture({ workerPath, scratch, answer: () => 'Ready' });
    const folder = join(fixture.store.dataDir, 'cloud-folders', 'private');
    await mkdir(folder, { recursive: true });
    fixture.store.db.prepare('INSERT INTO cloud_folders (id,name,created_at) VALUES (?,?,?)').run('private', 'Private', 1);
    connect();
    const watched: Trigger = { ...trigger, id: 'watch', source: { type: 'file', cloudFolderId: 'private', path: '.', events: ['create'] } };
    service.triggers.upsert(watched);
    service.schedules.upsert(task);
    chmodSync(folder, 0o000);
    try {
      service.start();
      await vi.advanceTimersByTimeAsync(30_000);
    } finally {
      chmodSync(folder, 0o755);
    }
    expect(service.triggers.require('watch').runs).toEqual([expect.objectContaining({ status: 'error', error: 'watchPermissionDenied', conversationId: '' })]);
    expect(failures()).toEqual([{ kind: 'trigger', automationId: 'watch', name: trigger.name, reason: 'watchPermissionDenied' }]);
    expect(service.schedules.require(task.id).runs[0]?.status).toBe('running');
  }, 60_000);

it('records due occurrences as failed without a conversation while no desktop synced its settings or no model is chosen, and goes on', async () => {
  let state: 'notSynced' | 'noModel' | 'ready' = 'notSynced';
  fixture = await startRunFixture({
    workerPath, scratch, answer: () => 'Ready',
    settings: synced => state === 'notSynced' ? undefined : state === 'ready' ? synced
      : { ...synced, settings: { ...synced.settings, activeModel: { providerId: 'test-provider', modelId: '' } } },
  });
  connect();
  service.schedules.upsert(task);
  service.triggers.upsert({ ...trigger, debounce: { enabled: false, windowSeconds: 0 } });
  service.start();
  await vi.advanceTimersByTimeAsync(30_000);
  service.dispatch(trigger.id, { message: 'Alarm' });
  state = 'noModel';
  service.dispatch(trigger.id, { message: 'Alarm' });
  const refused = (reason: string) => expect.objectContaining({ status: 'error', error: reason, conversationId: '' });
  expect(service.schedules.require(task.id).runs).toEqual([refused('settingsNotSynced')]);
  expect(service.schedules.require(task.id).nextRunAt).toBe(Date.parse('2026-03-06T01:00:00Z'));
  expect(service.triggers.require(trigger.id).runs).toEqual([refused('noModelConfigured'), refused('settingsNotSynced')]);
  expect(failures()).toEqual([
    { kind: 'schedule', automationId: task.id, name: task.name, reason: 'settingsNotSynced' },
    { kind: 'trigger', automationId: trigger.id, name: trigger.name, reason: 'settingsNotSynced' },
    { kind: 'trigger', automationId: trigger.id, name: trigger.name, reason: 'noModelConfigured' },
  ]);
  expect(fixture.store.db.prepare('SELECT count(*) AS count FROM conversations').get()?.count).toBe(0);

  state = 'ready';
  service.dispatch(trigger.id, { message: 'Alarm' });
  await until(fixture, () => service.triggers.require(trigger.id).runs[0].status === 'completed');
}, 60_000);

it('records an occurrence in a deleted cloud folder as failed without a conversation, as a folder that cannot be read', async () => {
  fixture = await startRunFixture({ workerPath, scratch, answer: () => 'Ready' });
  fixture.store.db.prepare("INSERT INTO cloud_folders (id,name,created_at,deleted_at) VALUES ('gone','Reports',1,2)").run();
  connect();
  service.schedules.upsert({ ...task, cloudFolderId: 'gone' });
  service.triggers.upsert({ ...trigger, action: { ...trigger.action, cloudFolderId: 'gone' }, debounce: { enabled: false, windowSeconds: 0 } });
  service.start();
  await vi.advanceTimersByTimeAsync(30_000);
  service.dispatch(trigger.id, { message: 'Alarm' });
  const refused = expect.objectContaining({ status: 'error', error: 'workspaceUnreadable', conversationId: '' });
  expect(service.schedules.require(task.id).runs).toEqual([refused]);
  expect(service.triggers.require(trigger.id).runs).toEqual([refused]);
  expect(fixture.store.db.prepare('SELECT count(*) AS count FROM conversations').get()?.count).toBe(0);
}, 60_000);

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
