import { existsSync, readdirSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { sha256Hex } from '@/core/session/turnUndoRecord';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import type { ModelAnswer } from '../worker/testing/fakeModelServer';
import { endedRun, heldAnswer, runOf, script, startRunFixture, stateIs, until, type RunFixture } from './testing/runFixture';
import { createTurnRecords } from './turnRecords';

// Real workers change files with the real file tools; the daemon keeps what each file held before.

const scratch = path.join(process.cwd(), '.agent', 'turn-record-tests');
const workerPath = path.join(scratch, 'worker.mjs');
let fixture: RunFixture;

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-12-10T08:00:00Z'));
  resetGoalDriverForTest();
});

afterEach(async () => {
  await fixture.close();
  vi.useRealTimers();
});

const call = (id: string, name: string, input: Record<string, unknown>) => ({ id, name, input });
const shaOf = (text: string) => sha256Hex(new TextEncoder().encode(text));
const folder = (...names: string[]) => path.join(fixture.store.dataDir, 'workspaces', 'a', ...names);
const changes = () => path.join(fixture.store.dataDir, 'conversations', 'a', 'changes');

async function open(steps: Array<ModelAnswer | (() => Promise<ModelAnswer>)>): Promise<void> {
  fixture = await startRunFixture({ workerPath, scratch, mountWorkspaces: true, answer: script({ TASK_A: steps }) });
  fixture.createConversation('a');
  fixture.store.db.prepare("UPDATE conversations SET permission_mode = 'autonomous' WHERE id = 'a'").run();
  await fs.mkdir(folder(), { recursive: true });
}

/** Starts the task and gives its run once it has ended and its end is published. */
async function runTask(meanwhile: () => Promise<void> = async () => {}): Promise<string> {
  fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
  await meanwhile();
  await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
  await until(fixture, () => endedRun(fixture.published, 'a') === runOf(fixture, 'a').id);
  expect(runOf(fixture, 'a')).toMatchObject({ state: 'finished' });
  return runOf(fixture, 'a').id;
}

it('keeps what the files held before the run, over a restart of the server', async () => {
  const held = heldAnswer();
  await open([
    { calls: [call('read', 'read_file', { path: 'plan.md' }), call('read-old', 'read_file', { path: 'old.md' })] },
    { calls: [call('write', 'write_file', { path: 'plan.md', content: 'two\n' }), call('make', 'write_file', { path: 'new.md', content: 'hello\n' })] },
    () => held.promise,
    { calls: [call('write-again', 'write_file', { path: 'plan.md', content: 'three\n' }), call('delete', 'delete_file', { path: 'old.md' })] },
    'Done.',
  ]);
  await fs.writeFile(folder('plan.md'), 'one\n');
  await fs.writeFile(folder('old.md'), 'gone\n');

  const runId = await runTask(async () => {
    await until(fixture, () => fixture.model.calls.length === 3);
    expect(await fs.readFile(folder('plan.md'), 'utf8')).toBe('two\n');
    await fixture.restart();
    held.release({ calls: [call('write-again', 'write_file', { path: 'plan.md', content: 'three\n' }), call('delete', 'delete_file', { path: 'old.md' })] });
  });

  expect(await fs.readFile(folder('plan.md'), 'utf8')).toBe('three\n');
  expect(existsSync(folder('old.md'))).toBe(false);
  const [turn] = await createTurnRecords(fixture.store).read('a', [runId]);
  expect(turn.files.map(({ display, status }) => ({ display, status }))).toEqual([
    { display: 'new.md', status: 'created' }, { display: 'old.md', status: 'deleted' }, { display: 'plan.md', status: 'modified' },
  ]);
  expect(turn.record?.entries).toMatchObject([
    { path: '/workspace/new.md', before: 'absent', afterSha256: await shaOf('hello\n') },
    { path: '/workspace/old.md', beforeSha256: await shaOf('gone\n'), after: 'absent' },
    { path: '/workspace/plan.md', beforeSha256: await shaOf('one\n'), afterSha256: await shaOf('three\n') },
  ]);
}, 60_000);

it('lists what a command changed and leaves no copies of it', async () => {
  await open([{ calls: [call('make', 'run_command', { command: 'printf made > chart.csv' })] }, 'Done.']);
  const runId = await runTask();
  const [turn] = await createTurnRecords(fixture.store).read('a', [runId]);
  expect(turn).toMatchObject({ files: [{ display: 'chart.csv', status: 'created' }], record: null });
  expect(readdirSync(changes()).sort()).toEqual([`${runId}.json`, 'index.json'].sort());
}, 60_000);

it('keeps nothing for a run that changes no file', async () => {
  await open(['Done.']);
  await runTask();
  expect(readdirSync(changes())).toEqual([]);
}, 60_000);
