import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { RpcErrorCode } from '@abu/protocol';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { MethodRouter } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import { newRequestId } from '../testing/linkFixture';
import { registerHandoffMethods } from './handoff';
import { inputText, openInputs } from './inputs';
import { packageVersion } from './moves';
import { createResults, registerResultMethods } from './results';
import { registerRunMethods } from './runs';
import { localSpaceMeter, registerStorageMethods } from './storage';
import { openFileSession, type FileSession } from './testing/fileServer';
import { goalParams, newTaskIds, sendParams, stopParams } from './testing/requests';
import { runOf, script, startRunFixture, stateIs, until, type RunFixture } from './testing/runFixture';
import { pendingItems } from './waits';
import { createTasks, registerTaskMethods } from './workspaces';

// The commands a cloud task leaves, with the real methods, the real RunService and real workers.

const DAY = 24 * 60 * 60_000;
const scratch = path.join(process.cwd(), '.agent', 'command-log-tests');
const workerPath = path.join(scratch, 'worker.mjs');
/** A step that asks before it runs. */
const REMOVE = (name: string) => ({ id: 'call-' + name, name: 'run_command', input: { command: `rm -f ${name}.txt` } });

let fixture: RunFixture;
let desk: FileSession;
let sweep: () => Promise<unknown>;

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-12-10T08:00:00Z'));
  resetGoalDriverForTest();
  fixture = await startRunFixture({ workerPath, scratch, mountWorkspaces: true, answer: script({
    TASK_A: [{ calls: [REMOVE('first')] }, { calls: [REMOVE('second')] }, 'Done.', 'Done again.'],
  }) });
  const router = new MethodRouter();
  const runs = () => fixture.service;
  const results = createResults(fixture.store, new TransferRegistry(() => Date.now(), () => 64 * 1024 ** 3));
  registerTaskMethods(router, createTasks(fixture.store, runs));
  registerRunMethods(router, runs);
  registerResultMethods(router, results);
  registerHandoffMethods(router, fixture.store, runs, fixture.events, async id => (await results.changes(id)).changes);
  sweep = registerStorageMethods(router, fixture.store, fixture.service, fixture.env, localSpaceMeter(fixture.store.dataDir), () => true, fixture.events.viewers);
  desk = await openFileSession(fixture.store, { router, events: fixture.events });
});

afterEach(async () => {
  await desk.close();
  await fixture.close();
  vi.useRealTimers();
});

const create = () => desk.client.call('tasks.create', {
  message: 'TASK_A', permissionMode: 'standard', model: { providerId: 'test-provider', modelId: 'test-model' }, workspace: { kind: 'empty' },
  origin: { deviceId: desk.device.deviceId }, ...newTaskIds(),
});
const commands = (id: string) => fixture.store.db.prepare('SELECT seq,kind FROM commands WHERE conversation_id=? ORDER BY seq').all(id);
/** The kinds of the commands after `from`; the numbers run on without a gap. */
function kinds(id: string, from = 0): unknown[] {
  const all = commands(id);
  expect(all.map(row => row.seq)).toEqual(all.map((_, index) => index + 1));
  return all.slice(from).map(row => row.kind);
}
const wait = (id: string) => pendingItems(fixture.store, runOf(fixture, id).id)[0];
const waiting = (id: string) => until(fixture, stateIs(fixture, id, 'waiting'));
const allow = (item: { id: string; revision: number }, clientRequestId = newRequestId(), choice = true) =>
  desk.client.call('approvals.decide', { approvalId: item.id, revision: item.revision, allow: choice, clientRequestId });

it('numbers what a computer asks and what the server does, from the creation to the move back', async () => {
  const { conversationId: id } = await create();
  await waiting(id);
  expect(kinds(id)).toEqual(['create', 'input.running', 'input.waiting']);

  const first = wait(id);
  await allow(first);
  await until(fixture, () => runOf(fixture, id).state === 'waiting' && wait(id).id !== first.id);
  expect(kinds(id, 3)).toEqual(['approval.decide', 'input.requeued', 'input.running', 'input.waiting']);
  await allow(wait(id));
  await until(fixture, stateIs(fixture, id, 'finished'));
  expect(kinds(id, 7)).toEqual(['approval.decide', 'input.requeued', 'input.running', 'input.ended']);

  await desk.client.call('tasks.configure', { conversationId: id, permissionMode: 'smart', clientRequestId: newRequestId() });
  await desk.client.call('tasks.send', sendParams(id, 'TASK_A'));
  await until(fixture, stateIs(fixture, id, 'finished'));
  expect(kinds(id, 11)).toEqual(['configure', 'send', 'input.running', 'input.ended']);
  const listed = (await desk.client.call('conversations.list', {})).items.find(item => item.id === id);
  expect(listed).toMatchObject({ seq: 15 });

  const ready = Promise.withResolvers<void>();
  const off = fixture.events.listen(event => { if (event.type === 'handoff.pendingChanged') ready.resolve(); });
  const requestId = newRequestId();
  await desk.client.call('handoff.toDevice.request', { conversationId: id, deviceId: desk.device.deviceId, locationRevision: 0, clientRequestId: requestId });
  await ready.promise;
  off();
  const complete = { conversationId: id, requestId, packageVersion: packageVersion(fixture.store, id)!, clientRequestId: newRequestId() };
  await desk.client.call('handoff.toDevice.complete', complete);
  expect(kinds(id, 15)).toEqual(['moveBack.request', 'move.ready', 'moveBack.complete']);
  // The same completion under its id or a new one changes nothing more.
  expect(await desk.client.call('handoff.toDevice.complete', complete)).toMatchObject({ ok: true, move: 'completed', replayed: true });
  expect(await desk.client.call('handoff.toDevice.complete', { ...complete, clientRequestId: newRequestId() })).toMatchObject({ ok: true, move: 'completed' });
  expect(commands(id)).toHaveLength(18);
}, 60_000);

it('does not take an approval that comes again days later for the next one the task waits for', async () => {
  const { conversationId: id } = await create();
  await waiting(id);
  const first = wait(id);
  const requestId = newRequestId();
  await allow(first, requestId);
  await until(fixture, () => runOf(fixture, id).state === 'waiting' && wait(id).id !== first.id);
  const second = wait(id);
  const recorded = commands(id).length;

  vi.setSystemTime(Date.now() + 3 * DAY);
  expect(await allow(first, requestId)).toEqual({ ok: true });
  expect(wait(id)).toMatchObject({ id: second.id, revision: second.revision });
  await expect(allow(second, requestId)).rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
  await expect(allow(first)).rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
  expect(wait(id)).toMatchObject({ id: second.id });
  expect(runOf(fixture, id).state).toBe('waiting');
  // Only the refusal of the new request is a new command.
  expect(kinds(id, recorded)).toEqual(['approval.decide']);

  // An approval the server never had is about no conversation.
  await expect(allow({ id: 'missing', revision: 0 })).rejects.toMatchObject({ code: RpcErrorCode.notFound });
  expect(fixture.store.db.prepare('SELECT count(DISTINCT conversation_id) AS n FROM commands').get()).toEqual({ n: 1 });
}, 60_000);

it('keeps the commands of a deleted conversation and drops the messages and goals in their results', async () => {
  const { conversationId: id } = await create();
  await waiting(id);
  await desk.client.call('tasks.send', sendParams(id, 'A private message'));
  const stop = stopParams(fixture.service, id);
  expect(await desk.client.call('tasks.stop', stop)).toMatchObject({ ok: true, stopped: true, now: { hold: 'user' } });
  await until(fixture, stateIs(fixture, id, 'stopped'));
  const goal = goalParams(id, 'TASK_A with a private goal');
  await desk.client.call('goals.set', goal);
  await desk.client.call('tasks.send', sendParams(id, 'Another private message'));
  const pause = { conversationId: id, goalId: goal.record.goalId, expectNow: true as const, clientRequestId: newRequestId() };
  expect(await desk.client.call('goals.pause', pause)).toMatchObject({ ok: true, goal: { state: { phase: 'paused' } }, now: { hold: 'user' } });
  expect(openInputs(fixture.store, id).map(inputText)).toEqual(['A private message', goal.objective, 'Another private message']);
  await until(fixture, stateIs(fixture, id, 'stopped'));
  const remove = { id, clientRequestId: newRequestId() };
  await desk.client.call('conversations.delete', remove);
  await sweep();
  expect(fixture.store.db.prepare('SELECT files_deleted_at FROM conversations WHERE id=?').get(id)?.files_deleted_at).not.toBeNull();

  expect(kinds(id).filter(kind => !String(kind).startsWith('input.'))).toEqual(['create', 'send', 'stop', 'goal.set', 'send', 'goal.pause', 'delete']);
  expect(JSON.stringify(fixture.store.db.prepare('SELECT outcome FROM commands').all())).not.toContain('private');
  expect(await desk.client.call('conversations.delete', remove)).toEqual({ ok: true });
  expect(await desk.client.call('goals.set', goal)).toMatchObject({ ok: true, goal: { state: { id: pause.goalId, objective: '-' } } });
  expect(await desk.client.call('goals.pause', pause)).toMatchObject({ ok: true, goal: null, replayed: true, now: { deleted: true } });
  expect(await desk.client.call('commands.result', { requestId: stop.clientRequestId })).toMatchObject({ known: true, kind: 'stop', result: { ok: true } });
}, 60_000);
