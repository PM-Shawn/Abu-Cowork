import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createWriteStream, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handoffPayload, methods, RpcErrorCode } from '@abu/protocol';
import { WORKER_ERROR_CODES, type DaemonMethod } from '@abu/protocol/worker';
import { BrowserLogins } from './browserLogins';
import { createBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import type { Message } from '@/types';
import { registerCoreMethods } from '../link/coreMethods';
import { createEventLog } from '../link/events';
import { TransferRegistry } from '../link/transfers';
import { markWriteBackPending } from './workspaces';
import { RunService } from './runs';
import { addInput, findInput, grantInput, inputText, openInputs, prepareInput } from './inputs';
import { packageVersion } from './moves';
import { registerWrite } from './conversationLog';
import { markTemporary } from '../env/temporaryErrors';
import type { ModelAnswer } from '../worker/testing/fakeModelServer';
import { LocalConnectorDriver } from './testing/localEnvDriver';
import { format, getI18n } from '@/i18n';
import { createConversationGoal } from '@/core/goal/goalService';
import { projectLedger } from '@/core/session/ledgerReader';
import { GOAL_BLOCK_AFTER_ROUNDS } from '@/core/goal/goalTypes';
import { kickGoalDriver, resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import type { EnvDriver, EnvHandle } from '../env/driver';
import { MethodRouter, SessionRegistry, type MethodContext } from '../link/session';
import { registerDevice, removeDevices } from '../store/devices';
import { StorageFailure } from '../store/store';
import { createLocalStepExecutor } from '@/core/cloud/localStepExecutor';
import { listDeviceTools, replaceDeviceTools } from './connectors';
import { openFileSession } from './testing/fileServer';
import { locationRevision } from './conversationNow';
import { registerHandoffMethods } from './handoff';
import { PENDING_MIRROR_PREFIX, registerMirrorMethods } from './mirrors';
import { getSetting, setSetting } from '../store/settings';
import { newRequestId } from '../testing/linkFixture';
import cloudPackage from '../../../protocol/fixtures/v1/handoff.toCloud.request.json';
import { RECOVERED_OUTPUT_BYTES } from './commandLog';
import { commandOutputPath } from './recovery';
import { REMINDER_DELAY_MS } from './reminders';
import { registerRunMethods } from './runs';
import { registerSnapshotMethod } from './snapshot';
import { digestOfPackage, versionOf, writtenRecord, type MovedPackage } from './testing/conversationMoves';
import { goalParams, sendParams, stopParams } from './testing/requests';
import { createTasks, registerTaskMethods } from './workspaces';
import { AutomationService } from '../scheduler/timer';
import { createPayload } from '../backup/create';
import { undoRestore } from '../backup/restore';
import * as workerProcess from './workerProcess';
import { LocalEnvDriver } from './testing/localEnvDriver';
import { completeOperation, pendingItems } from './waits';
import {
  endedRun, GIB, heldAnswer, PAGE_URL, runOf, runsOf, runStates, script, startRunFixture, stateIs, toolResults, until, waitForEnvironmentCleanup, type RunFixture,
} from './testing/runFixture';

// The daemon's run service with real worker processes, a local task environment and a
// loopback model. The clock is fake: reminders, goal retries and the time recorded in
// SQLite move only when a test advances it.

// A daemon that stops between a committed handoff change and its file changes: the rename
// onto `renameTarget` fails, the way it never happens when the process ends first. A read of
// `readTarget` fails the way a process out of file descriptors does.
const storageFault = vi.hoisted(() => ({ renameTarget: '', readTarget: '', startDirectory: '' }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
    if (storageFault.startDirectory && typeof args[0] === 'string' && path.dirname(args[0]) === storageFault.startDirectory) {
      throw Object.assign(new Error('The daemon stopped before writing the start file'), { code: 'EIO' });
    }
    fs.writeFileSync(...args);
  }, renameSync: (...args: Parameters<typeof fs.renameSync>) => {
    if (args[1] === storageFault.renameTarget) throw Object.assign(new Error('The daemon stopped'), { code: 'EIO' });
    fs.renameSync(...args);
  }, readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === storageFault.readTarget) throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
    return fs.readFileSync(...args);
  }) as typeof fs.readFileSync };
});

const scratch = path.join(process.cwd(), '.agent', 'daemon-run-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const START = new Date('2026-12-10T08:00:00Z');
const MINUTE = 60_000;
/** How long a stopped worker has to exit before the daemon ends its process. */
const STOP_EXIT_MS = 10_000;
const fixtures: RunFixture[] = [];

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(START);
  resetGoalDriverForTest();
});

afterEach(async () => {
  storageFault.renameTarget = '';
  storageFault.readTarget = '';
  storageFault.startDirectory = '';
  for (const fixture of fixtures.splice(0)) await fixture.close();
  vi.useRealTimers();
});

async function open(options: Omit<Parameters<typeof startRunFixture>[0], 'workerPath' | 'scratch'>): Promise<RunFixture> {
  const fixture = await startRunFixture({ workerPath, scratch, ...options });
  fixtures.push(fixture);
  return fixture;
}

/** The person's messages wait in the conversation, and the first one starts when it may. */
function queueInputs(fixture: RunFixture, conversationId: string, inputs: { id: string; text: string; timestamp: number }[]): void {
  fixture.store.transaction(() => {
    for (const { id, text, timestamp } of inputs) {
      addInput(fixture.store, conversationId, { messageId: id, source: 'user', hidden: false, content: text, timestamp });
    }
    fixture.service.inputsChanged(conversationId);
  });
}

/** The messages a move of the conversation `a` takes along. */
const moving = (fixture: RunFixture) => fixture.service.movingInputs('a')
  .map(row => ({ id: row.message_id, text: inputText(row), state: row.state, fact: row.fact }));

const cancelInput = (fixture: RunFixture, messageId: string) => fixture.service.withdrawInput('a', findInput(fixture.store, 'a', messageId)!);

/** The person lets the queue of the conversation go on. */
const continueQueue = (fixture: RunFixture, conversationId: string) => fixture.service.continueWork(conversationId, undefined, 'desktop');

/** The transfer of the shared fixture. */
const GIVEN = methods['handoff.toCloud'].params.parse(cloudPackage.params);
/** Its conversation in the middle of a turn, with no message and no goal. */
const MID_TURN: MovedPackage = { ...GIVEN.package, inputs: undefined, goal: null, unfinishedTurn: true };

const transferOf = (deviceId: string, packet: MovedPackage, more: { conversationId?: string; locationRevision?: number } = {}) => ({
  conversationId: GIVEN.conversationId, locationRevision: 0, clientRequestId: newRequestId(), origin: { deviceId }, ...more,
  package: packet, packageSha256: digestOfPackage(packet),
});

/** The computer completes the move `requestId` with the package the server has ready, or had last. */
const completion = (fixture: RunFixture, conversationId: string, requestId: string) =>
  ({ conversationId, requestId, packageVersion: packageVersion(fixture.store, conversationId) ?? 1, clientRequestId: newRequestId() });
const takeBack = (conversationId: string, targetRequestId: string) => ({ conversationId, targetRequestId, clientRequestId: newRequestId() });
/** What the server answers once a move was carried out, and once it was taken back. */
const COMPLETED = { ok: true, move: 'completed' }, TAKEN_BACK = { target: 'accepted', move: 'cancelled' };

/** A computer takes back a conversation whose place is from before a restore. */
const reclaim = (fixture: RunFixture, conversationId: string) =>
  ({ conversationId, version: versionOf(fixture.store, conversationId), clientRequestId: newRequestId() });

/**
 * The rejections nobody handled while `body` ran, which end the daemon's process. The test
 * runner's own listeners step aside meanwhile, so the rejection is the test's to read.
 */
async function endedDuring(body: () => Promise<void>): Promise<string[]> {
  const reasons: string[] = [];
  const record = (reason: unknown) => { reasons.push(reason instanceof Error ? reason.message : String(reason)); };
  const runner = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', record);
  try {
    await body();
    // A rejection is reported once the turn that settled it ends.
    for (let turn = 0; turn < 3 && !reasons.length; turn++) await new Promise(resolve => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', record);
    for (const listener of runner) process.on('unhandledRejection', listener);
  }
  return reasons;
}

function notifications(fixture: RunFixture, conversationId?: string) {
  return fixture.store.db.prepare('SELECT kind, target, state, created_at FROM notifications WHERE (? IS NULL OR conversation_id = ?) ORDER BY rowid')
    .all(conversationId ?? null, conversationId ?? null) as Array<{ kind: string; target: string; state: string; created_at: number }>;
}

function savedLines(fixture: RunFixture, conversationId: string): Message[] {
  const file = path.join(fixture.store.dataDir, 'conversations', conversationId, 'messages.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Message) : [];
}

function workspaceOf(fixture: RunFixture, conversationId: string): string {
  return path.join(fixture.root, 'env', conversationId, 'workspace');
}

function endPublished(fixture: RunFixture, id: string, ...states: string[]): boolean {
  const run = runOf(fixture, id);
  return !!run && states.includes(run.state) && endedRun(fixture.published, id) === run.id;
}

async function expectEnvironmentRemoved(fixture: RunFixture, id: string) {
  await until(fixture, () => endedRun(fixture.published, id) === runOf(fixture, id).id);
  await waitForEnvironmentCleanup(fixture.service, id);
  expect(runOf(fixture, id).env_state).toBe('none');
  expect(fixture.env.environments.has(id)).toBe(false);
}

const RM = { id: 'call-rm', name: 'run_command', input: { command: 'rm -f note.txt' } };
const WRITE = (content: string, file = 'note.txt') => ({ id: `call-write-${content}`, name: 'write_file', input: { path: file, content } });

describe('RunService', () => {
  it('records a worker memory in the synced library and publishes its change', async () => {
    const fixture = await open({ answer: script({ TASK_A: [
      { calls: [{ id: 'save', name: 'update_memory', input: { name: 'report', content: 'Group by month' } }] }, 'Done.',
    ] }) });
    fixture.createConversation('a');
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
    expect(runOf(fixture, 'a').state).toBe('finished');
    expect(fixture.store.db.prepare('SELECT path, deleted FROM library_entries').all()).toEqual([
      { path: 'memory/project_report.md', deleted: 0 },
    ]);
    expect(fixture.published.some(event => event.type === 'library.changed')).toBe(true);
    expect(await fs.readFile(path.join(fixture.store.dataDir, 'home/.abu/memory/MEMORY.md'), 'utf8')).toContain('project_report.md');
  });

  it('keeps the preloaded skill and command files together until the next run', async () => {
    const read = (id: string) => ({ calls: [
      { id: id + '-file', name: 'read_file', input: { path: '/opt/abu-skills/report/data.txt' } },
      // LocalEnvDriver mounts skills beside the command's working directory.
      { id, name: 'run_command', input: { command: 'cat ../skills/report/data.txt' } },
    ] });
    const fixture = await open({ answer: script({ TASK_A: [
      { calls: [RM] }, read('first'), 'Done.', read('second'), 'Done.',
    ] }) });
    const source = path.join(fixture.store.dataDir, 'home/.abu/skills/report');
    const main = path.join(source, '../main');
    await fs.mkdir(main, { recursive: true });
    await fs.writeFile(path.join(main, 'SKILL.md'), '---\nname: main\ncontext: fork\nskills: [report]\n---\nWrite a report.');
    const sync = async (version: string) => {
      await fs.writeFile(path.join(source, 'SKILL.md'), '---\nname: report\n---\nREPORT_BODY_' + version);
      await fs.writeFile(path.join(source, 'data.txt'), 'REPORT_DATA_' + version);
    };
    const system = () => fixture.model.calls.at(-1)!.messages.filter(message => message.role === 'system')
      .map(message => message.content).join('\n');
    // A skill disabled for automatic discovery can still be invoked explicitly.
    const builtin = path.join(fixture.root, 'resources/builtin-skills/theme-factory');
    await fs.mkdir(builtin);
    await fs.writeFile(path.join(builtin, 'SKILL.md'), '---\nname: theme-factory\n---\nThemes');
    await fs.mkdir(source, { recursive: true });
    await sync('A');
    fixture.createConversation('a');
    const start = () => fixture.service.enqueue({ conversationId: 'a', source: 'user', message: '/main TASK_A', hidden: false });
    start();
    await until(fixture, stateIs(fixture, 'a', 'waiting'));
    expect(system()).toContain('REPORT_BODY_A');
    const mounted = path.join(fixture.root, 'env/a/skills/report/data.txt');
    await sync('B');
    expect(await fs.readFile(mounted, 'utf8')).toBe('REPORT_DATA_A');
    expect(await fs.readFile(path.join(fixture.root, 'env/a/skills/theme-factory/SKILL.md'), 'utf8')).toContain('Themes');
    const [item] = pendingItems(fixture.store, runOf(fixture, 'a').id);
    fixture.service.decideApproval({ approvalId: item.id, revision: 0, allow: false, deviceId: 'laptop' });
    await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
    expect(system()).toContain('REPORT_BODY_A');
    expect(system()).not.toContain('REPORT_BODY_B');
    expect(toolResults(fixture.model.calls.at(-1)!)).toMatchObject({
      read_file: expect.stringContaining('REPORT_DATA_A'), run_command: expect.stringContaining('REPORT_DATA_A'),
    });
    await expectEnvironmentRemoved(fixture, 'a');
    start();
    await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
    expect(system()).toContain('REPORT_BODY_B');
    expect(system()).not.toContain('REPORT_BODY_A');
    expect(toolResults(fixture.model.calls.at(-1)!)).toMatchObject({
      read_file: expect.stringContaining('REPORT_DATA_B'), run_command: expect.stringContaining('REPORT_DATA_B'),
    });
  }, 60_000);

  it('starts no worker on a partial skill copy and can run again after the source is repaired', async () => {
    const fixture = await open({ answer: () => 'Done.' });
    const source = path.join(fixture.store.dataDir, 'home/.abu/skills/report');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'SKILL.md'), '---\nname: report\n---\nReport');
    await fs.symlink(fixture.store.dataDir, path.join(source, 'link'));
    fixture.createConversation('a');
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'First', hidden: false });
    await until(fixture, stateIs(fixture, 'a', 'failed'));
    expect(fixture.model.calls).toHaveLength(0);
    await fs.unlink(path.join(source, 'link'));
    continueQueue(fixture, 'a');
    await until(fixture, stateIs(fixture, 'a', 'finished'));
    expect(fixture.model.calls).toHaveLength(1);
  }, 60_000);

  it.each([['', false], [', also when the server restarts in between', true]] as const)(
    'names the first reply with the configured model and carries one proposal into the next turn%s', async (_, restarts) => {
    const fixture = await open({ answer: script({ '<first_message>': ['Model title'], TASK_A: [
      { calls: ['one', 'two', 'three', 'four', 'five'].map(name => WRITE(name, name + '.txt')) }, 'Done.', 'Next.',
    ] }) });
    fixture.createConversation('a', 'TASK_A');
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
    expect(runOf(fixture, 'a'), JSON.stringify(runOf(fixture, 'a'))).toMatchObject({ state: 'finished' });
    expect(fixture.model.calls.length).toBe(3);
    expect(fixture.store.db.prepare('SELECT title FROM conversations WHERE id=?').get('a')?.title).toBe('Model title');
    expect(runStates(fixture.published, 'a').at(-1)).toMatchObject({ state: 'finished', generatedTitle: 'Model title', proposal: { toolCallCount: 5, hadErrors: false } });
    if (restarts) await fixture.restart();
    const listed = () => createTasks(fixture.store, () => fixture.service).list()[0];
    expect(listed()).toMatchObject({ title: 'Model title', proposal: { toolCallCount: 5, hadErrors: false } });
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'NEXT', hidden: false });
    await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
    expect(listed()).not.toHaveProperty('proposal');
    expect(JSON.stringify(fixture.model.calls.at(-1)?.messages)).toContain('上一轮动作回顾');
    expect(runStates(fixture.published, 'a').at(-1)).not.toHaveProperty('proposal');
  }, 60_000);

  it('keeps the original title when the model supplies no usable title', async () => {
    const fixture = await open({ answer: script({ '<first_message>': ['x'.repeat(130)], TASK_A: ['Done.'] }) });
    fixture.createConversation('a', 'TASK_A');
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
    expect(fixture.model.calls).toHaveLength(2);
    expect(fixture.store.db.prepare('SELECT title FROM conversations WHERE id=?').get('a')?.title).toBe('TASK_A');
    expect(runStates(fixture.published, 'a').at(-1)).toMatchObject({ state: 'finished' });
  }, 60_000);

  it('stops before a worker reads the queue and resumes unread messages in order', async () => {
    const held = heldAnswer();
    const fixture = await open({ answer: script({ SECOND: ['Done.'], FIRST: ['Done.'], TASK_A: [() => held.promise] }) });
    fixture.createConversation('a');
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    await until(fixture, () => fixture.model.calls.length === 1);
    const tasks = createTasks(fixture.store, () => fixture.service);
    for (const message of ['FIRST', 'SECOND']) tasks.send('desktop', sendParams('a', message));
    fixture.service.stopConversation('a');
    held.release('Stopped.');
    await until(fixture, stateIs(fixture, 'a', 'stopped'));
    expect(fixture.service.queuedInputs('a').map(input => [input.text, input.paused])).toEqual([['FIRST', true], ['SECOND', true]]);
    continueQueue(fixture, 'a');
    await until(fixture, () => runsOf(fixture.store, 'a').length === 3 && stateIs(fixture, 'a', 'finished', 'failed')());
    expect(fixture.model.calls.map(call => JSON.stringify(call.messages).includes('SECOND'))).toEqual([false, false, true]);
    expect(fixture.service.queuedInputs('a')).toEqual([]);
  }, 60_000);

  it('never returns an appended follow-up after it becomes its own run and stops', async () => {
    const first = heldAnswer();
    const second = heldAnswer();
    const append = { calls: [{ id: 'append', name: 'run_command', input: { command: 'printf B >> appended.txt' } }] };
    const fixture = await open({ answer: script({
      TASK_C: ['Done.'], TASK_B: [append, () => second.promise, append, 'Again.'], TASK_A: [() => first.promise],
    }) });
    fixture.createConversation('a');
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    await until(fixture, () => fixture.model.calls.length === 1);
    const tasks = createTasks(fixture.store, () => fixture.service);
    tasks.send('desktop', sendParams('a', 'TASK_B'));
    first.release('Final.');
    await until(fixture, () => fixture.model.calls.length === 3);
    const file = path.join(workspaceOf(fixture, 'a'), 'appended.txt');
    expect(await fs.readFile(file, 'utf8')).toBe('B');
    tasks.send('desktop', sendParams('a', 'TASK_C'));
    const transfer = moving(fixture);
    fixture.service.stopConversation('a');
    const waiting = fixture.service.queuedInputs('a');
    second.release('Stopped.');
    await until(fixture, stateIs(fixture, 'a', 'stopped'));
    continueQueue(fixture, 'a');
    await until(fixture, () => fixture.service.queuedInputs('a').length === 0 && stateIs(fixture, 'a', 'finished')());
    expect.soft(transfer.map(input => input.text)).toEqual(['TASK_C']);
    expect.soft(waiting.map(input => input.text)).toEqual(['TASK_C']);
    expect.soft(runsOf(fixture.store, 'a')).toHaveLength(3);
    expect(await fs.readFile(file, 'utf8')).toBe('B');
  }, 60_000);

  it('runs a queue once when two devices let it go on', async () => {
    const fixture = await open({ answer: () => 'Done.' });
    fixture.createConversation('a');
    const source = path.join(fixture.store.dataDir, 'home/.abu/skills/report');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'SKILL.md'), '---\nname: report\n---\nReport');
    await fs.symlink(fixture.store.dataDir, path.join(source, 'link'));
    queueInputs(fixture, 'a', [{ id: 'B', text: 'Body', timestamp: 1 }]);
    await until(fixture, () => endPublished(fixture, 'a', 'failed'));
    expect(fixture.service.queuedInputs('a')).toMatchObject([{ id: 'B', paused: true }]);
    await fs.unlink(path.join(source, 'link'));
    continueQueue(fixture, 'a');
    await until(fixture, stateIs(fixture, 'a', 'finished'));
    continueQueue(fixture, 'a');
    expect(runsOf(fixture.store, 'a')).toHaveLength(2);
    expect(fixture.model.calls).toHaveLength(1);
    expect(fixture.service.queuedInputs('a')).toEqual([]);
  }, 60_000);

  it('recovers steering once when the worker exits before receiving the taken input', async () => {
    const held = heldAnswer();
    const spawn = workerProcess.spawnWorker;
    using _workers = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(launch => {
      const worker = spawn({ ...launch, handler: { ...launch.handler, async request(method, params) {
        const response = await launch.handler.request(method, params);
        if (method === 'input.takeSteering') await worker.kill();
        return response;
      } } });
      return worker;
    });
    const fixture = await open({ answer: script({ TASK_A: [() => held.promise] }) });
    fixture.createConversation('a');
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    await until(fixture, () => fixture.model.calls.length === 1);
    const message = { id: newRequestId(), text: 'Keep me', timestamp: 1 };
    fixture.service.queueFollowUp('a', message, true);
    held.release({ calls: [WRITE('FIRST')] });
    await until(fixture, () => endPublished(fixture, 'a', 'failed'));
    await fixture.restart();
    expect(fixture.service.queuedInputs('a')).toMatchObject([message]);
    expect(fixture.model.calls).toHaveLength(1);
    fixture.service.stopConversation('a');
    expect(fixture.service.queuedInputs('a')).toEqual([{ ...message, paused: true }]);
  }, 60_000);

  it('gives the turn of a queued message the device that sent it, also after the queue was paused', async () => {
    const held = heldAnswer();
    const fixture = await open({ answer: script({ TASK_A: [() => held.promise, 'Next done.', 'Last done.'] }) });
    fixture.createConversation('a');
    fixture.store.db.prepare("UPDATE conversations SET origin_device_id='office' WHERE id='a'").run();
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false, createdByDeviceId: 'office' });
    await until(fixture, () => fixture.model.calls.length === 1);
    // The next turn cannot be prepared, which pauses the queue.
    const source = path.join(fixture.store.dataDir, 'home/.abu/skills/report');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'SKILL.md'), '---\nname: report\n---\nReport');
    await fs.symlink(fixture.store.dataDir, path.join(source, 'link'));
    const inputs = ['NEXT', 'LAST'].map((text, timestamp) => ({ id: newRequestId(), text, timestamp }));
    fixture.service.queueFollowUp('a', { ...inputs[0], broughtBy: { deviceId: 'home', requestId: inputs[0].id, kind: 'send' } }, false);
    fixture.service.queueFollowUp('a', inputs[1], false);
    held.release('Done.');
    await until(fixture, () => endPublished(fixture, 'a', 'failed'));
    await fs.unlink(path.join(source, 'link'));
    continueQueue(fixture, 'a');
    await until(fixture, () => runsOf(fixture.store, 'a').length === 4 && stateIs(fixture, 'a', 'finished')());
    expect(fixture.store.db.prepare("SELECT created_by_device_id AS device FROM runs WHERE conversation_id='a' ORDER BY rowid").all().map(row => row.device))
      .toEqual(['office', 'home', 'home', 'office']);
  }, 60_000);

  it('recovers the committed queue head without a startup file', async () => {
    const fixture = await open({ answer: () => 'Done.' });
    fixture.createConversation('a');
    fixture.service.setUpdatePause(true);
    const inputs = ['First', 'Second'].map((text, timestamp) => ({ id: newRequestId(), text, timestamp }));
    storageFault.startDirectory = path.join(fixture.store.dataDir, 'conversations', 'a', 'runs');
    expect(() => queueInputs(fixture, 'a', inputs)).toThrow(StorageFailure);
    expect(runOf(fixture, 'a').state).toBe('queued');
    expect(existsSync(path.join(storageFault.startDirectory, `${runOf(fixture, 'a').id}.json`))).toBe(false);
    storageFault.startDirectory = '';
    await fixture.restart();
    // The start file is written again from the record of the message.
    await until(fixture, () => runsOf(fixture.store, 'a').length === 2 && stateIs(fixture, 'a', 'finished')());
    expect(fixture.model.calls).toHaveLength(2);
    expect(inputs.map(({ id }) => findInput(fixture.store, 'a', id)?.fact)).toEqual(['finished', 'finished']);
  }, 60_000);

  it('keeps preparation failures paused across a move and runs the saved queue once on resume', async () => {
    const fixture = await open({ answer: () => 'Done.' });
    const source = path.join(fixture.store.dataDir, 'home/.abu/skills/report');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'SKILL.md'), '---\nname: report\n---\nReport');
    await fs.symlink(fixture.store.dataDir, path.join(source, 'link'));
    fixture.createConversation('a');
    const inputs = ['First', 'Second'].map((text, timestamp) => ({ id: newRequestId(), text, timestamp }));
    queueInputs(fixture, 'a', inputs);
    await until(fixture, () => endPublished(fixture, 'a', 'failed'));
    expect(moving(fixture)).toMatchObject(inputs.map(({ id, text }) => ({ id, text, fact: 'never' })));
    expect(fixture.service.queuedInputs('a')).toEqual(inputs.map(input => ({ ...input, paused: true })));
    expect(fixture.model.calls).toHaveLength(0);
    await fs.unlink(path.join(source, 'link'));
    continueQueue(fixture, 'a');
    await until(fixture, () => runsOf(fixture.store, 'a').length === 3 && stateIs(fixture, 'a', 'finished')());
    expect(fixture.model.calls).toHaveLength(2);
    expect(fixture.service.queuedInputs('a')).toEqual([]);
  }, 60_000);

  describe('a message no worker has saved yet', () => {
    /**
     * The user messages a computer gets for the conversation in a page of `conversations.read`. Its
     * snapshot has the saved ones, and names the message of the run no worker has saved yet.
     */
    async function openCopies(fixture: RunFixture) {
      const registry = new SessionRegistry();
      const router = new MethodRouter();
      registerSnapshotMethod(router, fixture.store, () => fixture.service);
      registerCoreMethods(router, { store: fixture.store, registry, transfers: new TransferRegistry(fixture.store.now), gate: () => undefined });
      const desk = await openFileSession(fixture.store, { router, registry });
      const users = (messages: Message[]) => messages.filter(message => message.role === 'user')
        .map(({ id, content, loopId, runState }) => ({ id, content, loopId, runState }));
      return {
        close: () => desk.close(),
        async read(id: string) {
          const { files, run } = JSON.parse(Buffer.from((await desk.client.call('conversations.snapshot', { conversationId: id, offset: 0 })).data, 'base64').toString());
          const page = await desk.client.call('conversations.read', { id, fromLine: 0, limit: 50 });
          const copy = users(page.lines as unknown as Message[]);
          const pending = copy.filter(({ runState }) => runState === 'pending');
          expect(users(projectLedger({ ledgerText: files['messages.jsonl'] }).messages)).toEqual(copy.filter(message => !pending.includes(message)));
          expect(files['index.json'].entries[id].messageCount).toBe(page.totalLines - pending.length);
          if (pending.length) expect(pending.map(message => message.id)).toEqual([run]);
          return copy;
        },
      };
    }
    it('shows in the copies of a queued conversation, and once after its run', async () => {
      const fixture = await open({ answer: () => 'Done.' });
      const copies = await openCopies(fixture);
      try {
        fixture.createConversation('a');
        fixture.service.setUpdatePause(true);
        fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'Check the totals', hidden: false });
        const { id } = runOf(fixture, 'a');
        expect(runOf(fixture, 'a').state).toBe('queued');
        expect(await copies.read('a')).toEqual([{ id, content: 'Check the totals', loopId: id, runState: 'pending' }]);
        expect(savedLines(fixture, 'a')).toEqual([]);
        expect(moving(fixture)).toMatchObject([{ id, text: 'Check the totals' }]);

        fixture.service.setUpdatePause(false);
        await until(fixture, () => endPublished(fixture, 'a', 'finished'));
        expect(await copies.read('a')).toEqual([{ id, content: 'Check the totals', loopId: id, runState: 'completed' }]);
      } finally { await copies.close(); }
    }, 60_000);

    it('leaves the copies with a task stopped before it started, whose message went back to the person', async () => {
      const fixture = await open({ answer: () => 'Done.' });
      const copies = await openCopies(fixture);
      try {
        fixture.createConversation('a');
        fixture.service.setUpdatePause(true);
        fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'Check the totals', hidden: false });
        fixture.service.stopConversation('a');
        expect(fixture.service.queuedInputs('a')).toEqual([expect.objectContaining({ text: 'Check the totals', paused: true })]);
        expect(await copies.read('a')).toEqual([]);
        await until(fixture, () => endPublished(fixture, 'a', 'stopped'));
        expect(await copies.read('a')).toEqual([]);
      } finally { await copies.close(); }
    }, 60_000);

    it('waits for the person once its run could not start, after a restart as well', async () => {
      const fixture = await open({ answer: () => 'Done.' });
      const copies = await openCopies(fixture);
      try {
        using _create = vi.spyOn(fixture.env, 'create').mockRejectedValue(new Error('No environment'));
        fixture.createConversation('a');
        fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'Check the totals', hidden: false });
        await until(fixture, () => endPublished(fixture, 'a', 'failed'));
        const { id } = runOf(fixture, 'a');
        const waiting = () => {
          expect(savedLines(fixture, 'a')).toEqual([]);
          expect(moving(fixture)).toEqual([{ id, text: 'Check the totals', state: 'waiting', fact: 'never' }]);
          expect(findInput(fixture.store, 'a', id)).toMatchObject({
            state: 'waiting', fact: 'never', prep_reason: 'The run could not start: No environment',
          });
        };
        waiting();
        expect(await copies.read('a')).toEqual([]);
        await fixture.restart();
        waiting();
        expect(runsOf(fixture.store, 'a')).toHaveLength(1);
      } finally { await copies.close(); }
    }, 60_000);

    it('goes back to the person who stops its run while the environment opens', async () => {
      const fixture = await open({ answer: () => 'Done.' });
      const copies = await openCopies(fixture);
      try {
        const opening = Promise.withResolvers<void>();
        const create = fixture.env.create.bind(fixture.env);
        using creating = vi.spyOn(fixture.env, 'create').mockImplementation(async (...args) => { await opening.promise; return create(...args); });
        fixture.createConversation('a');
        fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'Check the totals', hidden: false });
        await vi.waitFor(() => expect(creating).toHaveBeenCalled());
        const { id } = runOf(fixture, 'a');
        expect(await copies.read('a')).toEqual([{ id, content: 'Check the totals', loopId: id, runState: 'pending' }]);
        fixture.service.stopConversation('a');
        expect(fixture.service.queuedInputs('a')).toEqual([expect.objectContaining({ id, text: 'Check the totals', paused: true })]);
        opening.resolve();
        await until(fixture, () => endPublished(fixture, 'a', 'stopped'));
        expect(await copies.read('a')).toEqual([]);
        expect(savedLines(fixture, 'a')).toEqual([]);
        expect(fixture.model.calls).toEqual([]);
      } finally { await copies.close(); }
    }, 60_000);

    it.each(['fails', 'is stopped'])('keeps the id it was sent with when the run of a follow-up %s while the environment opens', async end => {
      const fixture = await open({ answer: () => 'Done.' });
      const copies = await openCopies(fixture);
      try {
        const opening = Promise.withResolvers<never>();
        using creating = vi.spyOn(fixture.env, 'create').mockImplementation(() => opening.promise);
        fixture.createConversation('a');
        const messageId = newRequestId();
        createTasks(fixture.store, () => fixture.service).send('desk', sendParams('a', 'Then the chart', { messageId }));
        await vi.waitFor(() => expect(creating).toHaveBeenCalled());
        const { id: loopId } = runOf(fixture, 'a');
        const message = { id: messageId, content: 'Then the chart', loopId };
        expect(await copies.read('a')).toEqual([{ ...message, runState: 'pending' }]);
        if (end === 'is stopped') fixture.service.stopConversation('a');
        opening.reject(new Error('No environment'));
        await until(fixture, () => endPublished(fixture, 'a', end === 'fails' ? 'failed' : 'stopped'));
        expect(await copies.read('a')).toEqual([]);
        expect(savedLines(fixture, 'a')).toEqual([]);
        expect(fixture.service.queuedInputs('a')).toEqual([expect.objectContaining({ id: messageId, text: 'Then the chart', paused: true })]);
      } finally { await copies.close(); }
    }, 60_000);

    it('goes with a move, for the person to confirm, when its run went back to the queue after it started', async () => {
      const fixture = await open({ answer: () => 'Done.' });
      fixture.createConversation('a');
      fixture.service.setUpdatePause(true);
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'Check the totals', hidden: false });
      const { id } = runOf(fixture, 'a');
      fixture.store.db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(fixture.store.now(), id);
      prepareInput(fixture.store, id);
      grantInput(fixture.store, id);
      expect(moving(fixture)).toMatchObject([{ id, text: 'Check the totals', fact: 'mayHaveRun' }]);
      const directory = path.join(fixture.store.dataDir, 'conversations', 'a');
      await fs.writeFile(path.join(directory, 'messages.jsonl'), JSON.stringify({ id, role: 'user', content: 'Check the totals', timestamp: 1 }) + '\n');
      expect(moving(fixture)).toEqual([]);
    }, 60_000);

    it('stays out of the conversation when the person did not write it', async () => {
      const fixture = await open({ answer: () => 'Done.' });
      const copies = await openCopies(fixture);
      try {
        using _create = vi.spyOn(fixture.env, 'create').mockRejectedValue(new Error('No environment'));
        fixture.createConversation('a');
        fixture.service.setUpdatePause(true);
        fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'Continue', hidden: true });
        expect(await copies.read('a')).toEqual([]);
        fixture.service.setUpdatePause(false);
        await until(fixture, () => endPublished(fixture, 'a', 'failed'));
        expect(await copies.read('a')).toEqual([]);
        expect(savedLines(fixture, 'a')).toEqual([]);
      } finally { await copies.close(); }
    }, 60_000);
  });

  describe('a run that cannot start for a reason that passes', () => {
    const away = () => {
      const error = new Error('Docker is away');
      markTemporary(error);
      return error;
    };
    const input = (fixture: RunFixture) => findInput(fixture.store, 'a', runOf(fixture, 'a').id);
    const waits = (fixture: RunFixture, attempt: number) => () => input(fixture)?.prep_attempt === attempt && input(fixture)?.state === 'queued';

    it('starts again after a minute, leaves its slot to others meanwhile, and keeps the wait over a restart', async () => {
      const fixture = await open({ answer: script({ TASK_A: ['A done.'], TASK_B: ['B done.'] }) });
      const create = vi.spyOn(fixture.env, 'create').mockRejectedValueOnce(away());
      fixture.createConversation('a');
      fixture.createConversation('b');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, waits(fixture, 1));
      expect(runOf(fixture, 'a').state).toBe('queued');
      expect(runStates(fixture.published, 'a').at(-1)).toMatchObject({ state: 'queued', queuePosition: 0 });
      fixture.service.enqueue({ conversationId: 'b', source: 'user', message: 'TASK_B', hidden: false });
      await until(fixture, stateIs(fixture, 'b', 'finished'));
      await fixture.restart();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(runOf(fixture, 'a').state).toBe('queued');
      await vi.advanceTimersByTimeAsync(30_000);
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      expect(create).toHaveBeenCalledTimes(3);
      expect(runsOf(fixture.store, 'a')).toHaveLength(1);
      expect(input(fixture)).toMatchObject({ state: 'ended', fact: 'finished', prep_attempt: 0, prep_reason: null });
      expect(notifications(fixture, 'a').map(row => row.kind)).toEqual(['done']);
    }, 60_000);

    it('waits for the person after the fourth failure, and lets a later message go first', async () => {
      const fixture = await open({ answer: script({ TASK_C: ['C done.'], TASK_B: ['B done.'] }) });
      const create = vi.spyOn(fixture.env, 'create').mockImplementation(() => Promise.reject(away()));
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      const first = runOf(fixture, 'a').id;
      const tasks = createTasks(fixture.store, () => fixture.service);
      for (const [index, minutes] of [1, 5, 15].entries()) {
        await until(fixture, waits(fixture, index + 1));
        if (index === 0) tasks.send('desk', sendParams('a', 'TASK_B'));
        await vi.advanceTimersByTimeAsync(minutes * 60_000);
      }
      await until(fixture, () => endPublished(fixture, 'a', 'failed'));
      expect(create).toHaveBeenCalledTimes(4);
      expect(findInput(fixture.store, 'a', first)).toMatchObject({ state: 'waiting', fact: 'never', prep_reason: 'The run could not start: Docker is away' });
      expect(fixture.service.queuedInputs('a').map(item => [item.text, item.paused])).toEqual([['TASK_A', true], ['TASK_B', true]]);
      expect(notifications(fixture, 'a').map(row => row.kind)).toEqual(['failed']);

      create.mockRestore();
      tasks.send('desk', sendParams('a', 'TASK_C'));
      await until(fixture, () => runsOf(fixture.store, 'a').length === 3 && stateIs(fixture, 'a', 'finished')());
      expect(fixture.model.calls.map(call => JSON.stringify(call.messages.at(-1)))).toEqual([expect.stringContaining('TASK_B'), expect.stringContaining('TASK_C')]);
      expect(fixture.service.queuedInputs('a')).toEqual([expect.objectContaining({ id: first, paused: true })]);
    }, 60_000);

    it('goes back to the person who stops it while it waits', async () => {
      const fixture = await open({ answer: () => 'Done.' });
      const create = vi.spyOn(fixture.env, 'create').mockRejectedValue(away());
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, waits(fixture, 1));
      fixture.service.stopConversation('a');
      await until(fixture, () => endPublished(fixture, 'a', 'stopped'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(create).toHaveBeenCalledOnce();
      expect(fixture.service.queuedInputs('a')).toEqual([expect.objectContaining({ text: 'TASK_A', paused: true })]);
    }, 60_000);
  });

  it('knows which run writes the conversation, and that the copies are old after a worker died in a write', async () => {
    const held = heldAnswer();
    const writing: boolean[] = [];
    const spawn = workerProcess.spawnWorker;
    using workers = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(launch => spawn({ ...launch, handler: { ...launch.handler,
      async request(method, params) {
        const answered = await launch.handler.request(method, params);
        if (method.startsWith('ledger.')) writing.push(writer() !== null);
        return answered;
      } } }));
    const fixture = await open({ answer: script({ TASK_A: [() => held.promise] }) });
    const writer = () => fixture.store.db.prepare("SELECT writing_run_id AS run FROM conversation_heads WHERE conversation_id='a'").get()!.run;
    const revision = () => Number(fixture.store.db.prepare("SELECT content_revision AS revision FROM conversations WHERE id='a'").get()!.revision);
    fixture.createConversation('a');
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    await until(fixture, () => fixture.model.calls.length === 1);
    expect(writing.length).toBeGreaterThan(0);
    expect(writing).toEqual(writing.map((_, index) => index % 2 === 0));
    expect(writer()).toBeNull();

    registerWrite(fixture.store, 'a', runOf(fixture, 'a').id);
    const before = revision();
    await workers.mock.results[0].value.kill();
    await until(fixture, () => writer() === null);
    expect(revision()).toBeGreaterThan(before);
    held.release('Done.');
  }, 60_000);

  it('puts the preparing queue head back in its place when the stop comes before worker.start', async () => {
    const fixture = await open({ answer: script({}) });
    fixture.createConversation('a');
    const inputs = ['First', 'Second'].map((text, timestamp) => ({ id: newRequestId(), text, timestamp }));
    queueInputs(fixture, 'a', inputs);
    expect(runOf(fixture, 'a').state).toBe('running');
    fixture.service.stopConversation('a');
    await until(fixture, stateIs(fixture, 'a', 'stopped'));
    expect(fixture.service.queuedInputs('a')).toEqual(inputs.map(input => ({ ...input, paused: true })));
    expect(fixture.model.calls).toHaveLength(0);
  }, 60_000);

  it('saves the message of a stopped run whose worker never answered as interrupted', async () => {
    const spawn = workerProcess.spawnWorker;
    const started = Promise.withResolvers<void>();
    using _workers = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(launch => {
      const worker = spawn(launch);
      return { ...worker, request: async (method, params) => {
        if (method !== 'worker.start') return worker.request(method, params);
        started.resolve();
        return { ok: true };
      } };
    });
    const fixture = await open({ answer: script({}) });
    fixture.createConversation('a');
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    await started.promise;
    const { id } = runOf(fixture, 'a');
    await until(fixture, () => findInput(fixture.store, 'a', id)?.state === 'running');
    // A worker has the message, so it stays in the conversation.
    fixture.service.stopConversation('a');
    expect(fixture.service.queuedInputs('a')).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    await until(fixture, () => endPublished(fixture, 'a', 'stopped'));
    expect(savedLines(fixture, 'a')).toMatchObject([{ id, role: 'user', runState: 'interrupted' }]);
    expect(openInputs(fixture.store, 'a')).toEqual([]);
  }, 60_000);

  it('holds an unsaved input after worker.start until the user decides', async () => {
    const spawn = workerProcess.spawnWorker;
    using _workers = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(launch => {
      const worker = spawn(launch);
      return { ...worker, request: async (method, params) => {
        if (method === 'worker.start') {
          await worker.kill();
          return { ok: true };
        }
        return worker.request(method, params);
      } };
    });
    const fixture = await open({ answer: script({}) });
    fixture.createConversation('a');
    const item = { id: newRequestId(), text: 'Keep me', timestamp: 3 };
    queueInputs(fixture, 'a', [item]);
    await until(fixture, () => endPublished(fixture, 'a', 'failed'));
    expect(fixture.service.queuedInputs('a')).toEqual([{ ...item, paused: true, mayHaveRun: true }]);
    expect(findInput(fixture.store, 'a', item.id)).toMatchObject({ state: 'waiting', fact: 'mayHaveRun', ran_in: 'a', run_id: runOf(fixture, 'a').id });
    expect(runStates(fixture.published, 'a').at(-1)).toMatchObject({ inputId: item.id, runId: runOf(fixture, 'a').id });
    cancelInput(fixture, item.id);
    expect(fixture.service.queuedInputs('a')).toEqual([]);
    expect(openInputs(fixture.store, 'a')).toEqual([]);
    expect(findInput(fixture.store, 'a', item.id)).toMatchObject({ state: 'ended', fact: 'mayHaveRun', body: null });
  }, 60_000);

  it('takes an accepted follow-up exactly once at the next worker step and skips cancelled inputs', async () => {
    const held = heldAnswer();
    const fixture = await open({ answer: script({ LATER: ['Later done.'], TASK_A: [() => held.promise, 'Done.'] }) });
    fixture.createConversation('a');
    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    await until(fixture, () => fixture.model.calls.length === 1);
    const tasks = createTasks(fixture.store, () => fixture.service);
    const cancelled = newRequestId();
    try {
      tasks.send('desktop', sendParams('a', 'CANCELLED_INPUT', { messageId: cancelled }));
      tasks.send('desktop', sendParams('a', 'LATER'));
      cancelInput(fixture, cancelled);
      expect(fixture.service.queuedInputs('a').map(input => input.text)).toEqual(['LATER']);
    } finally {
      held.release({ calls: [WRITE('FIRST')] });
    }
    await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
    expect(runsOf(fixture.store, 'a').map(run => run.state)).toEqual(['finished']);
    expect(fixture.model.calls.map(call => JSON.stringify(call.messages).includes('LATER'))).toEqual([false, true]);
    expect(JSON.stringify(fixture.model.calls)).not.toContain('CANCELLED_INPUT');
    expect(fixture.service.queuedInputs('a')).toEqual([]);
  }, 60_000);

  it('ends a run with unreadable task files at its step boundary and allows queued work to proceed', async () => {
    const held = heldAnswer();
    const fixture = await open({ answer: script({ TASK_A: [() => held.promise], TASK_B: ['Finished.'] }) });
    fixture.createConversation('a');
    fixture.createConversation('b');
    const id = fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    await until(fixture, () => fixture.model.calls.length === 1);
    fixture.service.enqueue({ conversationId: 'b', source: 'user', message: 'TASK_B', hidden: false });
    await fixture.service.failForDisk(id, 'workspaceUnreadable', false);
    held.release({ calls: [WRITE('CURRENT_STEP')] });
    await until(fixture, () => endPublished(fixture, 'a', 'failed') && stateIs(fixture, 'b', 'finished')());
    expect(await fs.readFile(path.join(workspaceOf(fixture, 'a'), 'note.txt'), 'utf8')).toBe('CURRENT_STEP');
    expect(runOf(fixture, 'a')).toMatchObject({ state: 'failed', error: 'workspaceUnreadable' });
    expect(runStates(fixture.published, 'a').at(-1)).toMatchObject({ state: 'failed', reason: 'workspaceUnreadable' });
  }, 60_000);

  it.each(['lowSpace', 'writableLimit'] as const)('ends a run for %s at once, stopping its command and keeping the files it wrote', async reason => {
    const fixture = await open({ answer: script({
      TASK_A: [{ calls: [{ id: 'call-long', name: 'run_command', input: { command: 'echo partial > partial.txt; sleep 6013' } }] }, 'Not reached.'],
      TASK_B: ['Finished.'],
    }) });
    fixture.createConversation('a');
    fixture.createConversation('b');
    const id = fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    const partial = path.join(workspaceOf(fixture, 'a'), 'partial.txt');
    // The redirect creates the file before echo writes to it.
    while (!existsSync(partial) || readFileSync(partial, 'utf8') !== 'partial\n') await new Promise(resolve => setImmediate(resolve));
    fixture.service.enqueue({ conversationId: 'b', source: 'user', message: 'TASK_B', hidden: false });
    await fixture.service.failForDisk(id, reason, false);
    await until(fixture, () => endPublished(fixture, 'a', 'failed') && stateIs(fixture, 'b', 'finished')());
    expect(runOf(fixture, 'a')).toMatchObject({ state: 'failed', error: reason });
    expect(runStates(fixture.published, 'a').at(-1)).toMatchObject({ state: 'failed', reason });
    expect(await fs.readFile(partial, 'utf8')).toBe('partial\n');
    expect(fixture.model.calls.filter(call => JSON.stringify(call).includes('TASK_A'))).toHaveLength(1);
    expect(execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).split('\n').map(line => line.trim())).not.toContain('sleep 6013');
  }, 60_000);

  it.each(['lowSpace', 'writableLimit'] as const)('interrupts the background commands of a run that ends for %s and keeps what they printed', async reason => {
    const held = heldAnswer();
    const fixture = await open({ answer: script({ TASK_A: [
      { calls: [{ id: 'call-bg', name: 'run_command', input: { command: 'echo BG_MARKER; touch started; sleep 6029', background: true } }] },
      () => held.promise,
    ] }) });
    fixture.createConversation('a');
    const id = fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    const started = path.join(workspaceOf(fixture, 'a'), 'started');
    while (!existsSync(started)) await new Promise(resolve => setImmediate(resolve));
    await until(fixture, () => fixture.model.calls.length === 2);
    await fixture.service.failForDisk(id, reason, false);
    await until(fixture, stateIs(fixture, 'a', 'failed'));
    expect(runOf(fixture, 'a')).toMatchObject({ state: 'failed', error: reason });
    const records = (fixture.store.db.prepare("SELECT record FROM background_jobs WHERE conversation_id = 'a'").all() as Array<{ record: string }>)
      .map(row => JSON.parse(row.record) as Record<string, unknown>);
    // Some shells add a line of their own about the command that was ended.
    expect(records).toEqual([expect.objectContaining({ toolUseId: expect.stringMatching(/^abu_[a-f0-9]{36}$/), status: 'interrupted', interrupted: true, done: true, output: expect.stringMatching(/^BG_MARKER\n(Terminated\n)?$/) })]);
    await expectEnvironmentRemoved(fixture, 'a');
    expect(execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).split('\n').map(line => line.trim())).not.toContain('sleep 6029');
  }, 60_000);

  it('stops the environment of a run that ends for lowSpace without a project quota, keeps its files, and creates it again for the next run', async () => {
    const fixture = await open({ answer: script({
      TASK_A: [{ calls: [{ id: 'call-long', name: 'run_command', input: { command: 'echo partial > partial.txt; sleep 6047' } }] }, 'Not reached.'],
      TASK_NEXT: ['Finished.'],
    }) });
    fixture.createConversation('a');
    const id = fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
    const partial = path.join(workspaceOf(fixture, 'a'), 'partial.txt');
    // The redirect creates the file before echo writes to it.
    while (!existsSync(partial) || readFileSync(partial, 'utf8') !== 'partial\n') await new Promise(resolve => setImmediate(resolve));
    await fixture.service.failForDisk(id, 'lowSpace', true);
    await until(fixture, stateIs(fixture, 'a', 'failed'));
    // The stop ends every process of the environment, so files they deleted and kept open give their space back.
    expect(runOf(fixture, 'a')).toMatchObject({ state: 'failed', error: 'lowSpace' });
    await expectEnvironmentRemoved(fixture, 'a');
    expect(fixture.env.log.filter(entry => entry.endsWith(':a'))).toEqual(['create:a', 'reclaim:a']);
    expect(await fs.readFile(partial, 'utf8')).toBe('partial\n');

    fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_NEXT', hidden: false });
    await until(fixture, stateIs(fixture, 'a', 'finished'));
    expect(runsOf(fixture.store, 'a').map(run => run.state)).toEqual(['failed', 'finished']);
    expect(fixture.env.log.filter(entry => entry.endsWith(':a'))).toEqual(['create:a', 'reclaim:a', 'create:a', 'pause:a']);
    expect(await fs.readFile(partial, 'utf8')).toBe('partial\n');
  }, 60_000);

  it.each([false, true])('reserves the package at a running step boundary before stopping (disk full: %s)', async full => {
    const first = heldAnswer();
    const fixture = await open({ answer: (_call, index) => index === 0 ? first.promise : 'Finished after writing' });
    const router = new MethodRouter();
    registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
    const desk = await openFileSession(fixture.store, { router });
    const conversationId = 'writing';
    const requestId = newRequestId();
    const changed = Promise.withResolvers<void>();
    const off = fixture.events.listen(event => { if (event.type === 'handoff.pendingChanged') changed.resolve(); });
    try {
      fixture.createConversation(conversationId);
      fixture.service.enqueue({ conversationId, source: 'user', message: 'Write the note', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 1);
      if (full) {
        fixture.store.db.function('disk_full', () => { throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' }); });
        fixture.store.db.exec('CREATE TEMP TRIGGER full_stage BEFORE INSERT ON handoff_packages BEGIN SELECT disk_full(); END');
      }
      await desk.client.call('handoff.toDevice.request', { conversationId, deviceId: desk.device.deviceId, clientRequestId: requestId });
      first.release({ calls: [WRITE('complete')] });
      await changed.promise;
      if (full) {
        expect(await desk.client.call('handoff.pending', {})).toMatchObject({ items: [{ state: 'diskFull' }] });
        await until(fixture, stateIs(fixture, conversationId, 'finished'));
        expect(fixture.model.calls).toHaveLength(2);
      } else {
        const part = await desk.client.call('handoff.pending.read', { conversationId, requestId, offset: 0 });
        const returned = handoffPayload.parse(JSON.parse(Buffer.from(part.data, 'base64').toString()));
        const { messages } = projectLedger({ ledgerText: returned.package.files['messages.jsonl'] });
        const call = { ...WRITE('complete'), id: expect.stringMatching(/^abu_[a-f0-9]{36}$/) };
        expect(messages.at(-1)).toMatchObject({ toolCalls: [call], toolCallsForContext: [call] });
        expect(runOf(fixture, conversationId).state).toBe('stoppedForHandoff');
        expect(fixture.model.calls).toHaveLength(1);
      }
      expect(await fs.readFile(path.join(workspaceOf(fixture, conversationId), 'note.txt'), 'utf8')).toBe('complete');
    } finally { off(); first.release('Finished'); await desk.close(); }
  }, 60_000);
  it('keeps the messages in the queue for the person when stopping a waiting cloud conversation', async () => {
    const fixture = await open({ answer: () => 'Finished' });
    const router = new MethodRouter();
    registerRunMethods(router, () => fixture.service);
    const desk = await openFileSession(fixture.store, { router });
    try {
      const id = 'notes';
      fixture.createConversation(id);
      await fs.mkdir(path.join(fixture.store.dataDir, 'conversations', id), { recursive: true });
      fixture.store.db.exec("INSERT INTO runs(id,conversation_id,source,state,waiting_for,started_at) VALUES ('r','notes','user','waiting','question',1)");
      const remaining = [{ id: 'second', text: 'Check the totals', timestamp: 2 }];
      addInput(fixture.store, id, { messageId: 'second', source: 'user', hidden: false, content: 'Check the totals', timestamp: 2 });
      const stop = stopParams(fixture.service, id);
      expect(await desk.client.call('tasks.stop', stop)).toMatchObject({ ok: true, stopped: true, replayed: false, now: { hold: 'user' } });
      expect(await desk.client.call('tasks.stop', stop)).toMatchObject({ ok: true, stopped: true, replayed: true, now: { hold: 'user' } });
      expect(fixture.service.queuedInputs(id)).toEqual(remaining.map(input => ({ ...input, paused: true })));
      continueQueue(fixture, id);
      await until(fixture, stateIs(fixture, id, 'finished'));
    } finally { await desk.close(); }
  });
  it('resumes the saved worker boundary after final confirmation runs out of space', async () => {
    const first = heldAnswer();
    const fixture = await open({ answer: (_call, index) => index === 0 ? first.promise : 'Finished after writing' });
    const router = new MethodRouter();
    registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
    const desk = await openFileSession(fixture.store, { router });
    const conversationId = 'writing';
    const requestId = newRequestId();
    const ready = Promise.withResolvers<void>();
    const off = fixture.events.listen(event => { if (event.type === 'handoff.pendingChanged') ready.resolve(); });
    try {
      fixture.createConversation(conversationId);
      fixture.service.enqueue({ conversationId, source: 'user', message: 'Write the note', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 1);
      await desk.client.call('handoff.toDevice.request', { conversationId, deviceId: desk.device.deviceId, clientRequestId: requestId });
      first.release({ calls: [WRITE('complete')] });
      await ready.promise;
      fixture.store.db.function('disk_full', () => { throw Object.assign(new Error('Full'), { code: 'SQLITE_FULL' }); });
      fixture.store.db.exec('CREATE TEMP TRIGGER full_cursor BEFORE INSERT ON conversation_mirrors BEGIN SELECT disk_full(); END');
      expect(await desk.client.call('handoff.toDevice.complete', completion(fixture, conversationId, requestId)))
        .toMatchObject({ state: 'failed', moveCode: RpcErrorCode.diskFull });
      await until(fixture, stateIs(fixture, conversationId, 'finished'));
      expect(fixture.model.calls).toHaveLength(2);
      expect(await fs.readFile(path.join(workspaceOf(fixture, conversationId), 'note.txt'), 'utf8')).toBe('complete');
    } finally { off(); first.release('Finished'); await desk.close(); }
  }, 60_000);
  it.each([false, true])('preserves transferred follow-up order (move back before processing: %s)', async moveBack => {
    const held = heldAnswer();
    const fixture = await open({ answer: (_call, index) => moveBack && index === 0 ? held.promise : 'Done.' });
    const router = new MethodRouter();
    registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
    const desk = await openFileSession(fixture.store, { router, events: fixture.events });
    const { conversationId } = GIVEN;
    const records = ['first', 'second'].map(id => writtenRecord(id, {}, { conversationId }));
    const positions = records.map(({ messageId }, position) => ({ messageId, position, state: 'queued' as const }));
    if (moveBack) {
      fixture.createConversation('held');
      fixture.service.enqueue({ conversationId: 'held', source: 'user', message: 'Wait', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 1);
    }
    try {
      expect(await desk.client.call('handoff.toCloud', transferOf(desk.device.deviceId, { ...MID_TURN, inputs: { hold: 'none', records, positions } })))
        .toMatchObject({ ok: true });
      if (!moveBack) {
        await until(fixture, () => runsOf(fixture.store, conversationId).length === 3 && stateIs(fixture, conversationId, 'finished')());
        expect(fixture.model.calls.map(call => call.messages.filter(message => message.role === 'user' &&
          typeof message.content === 'string' && !message.content.startsWith('<runtime-context>')).at(-1)?.content)).toEqual([
          'The conversation has moved. Continue from the last completed step without repeating completed work.', 'Words of first', 'Words of second',
        ]);
        // Each transferred input is written under its own id, so the computer knows which ones the cloud took.
        const { messages } = projectLedger({ ledgerText: await fs.readFile(path.join(fixture.store.dataDir, 'conversations', conversationId, 'messages.jsonl'), 'utf8') });
        expect(messages.filter(message => message.role === 'user' && records.some(record => record.body!.content === message.content)).map(message => [message.id, message.content]))
          .toEqual([['first', 'Words of first'], ['second', 'Words of second']]);
        return;
      }
      expect(fixture.service.activeRun(conversationId)?.state).toBe('queued');
      const requestId = newRequestId();
      const ready = Promise.withResolvers<void>();
      const off = fixture.events.listen(event => { if (event.type === 'handoff.pendingChanged') ready.resolve(); });
      try {
        await desk.client.call('handoff.toDevice.request', { conversationId, clientRequestId: requestId, deviceId: desk.device.deviceId, locationRevision: 1 });
        await ready.promise;
        const chunk = await desk.client.call('handoff.pending.read', { conversationId, requestId, offset: 0 });
        const payload = handoffPayload.parse(JSON.parse(Buffer.from(chunk.data, 'base64').toString('utf8')));
        expect(payload.package.inputs!.records.map(({ messageId, body }) => [messageId, body?.content])).toEqual([['first', 'Words of first'], ['second', 'Words of second']]);
        expect(payload.package.inputs!.positions.map(({ messageId, state }) => [messageId, state])).toEqual([['first', 'queued'], ['second', 'queued']]);
        expect(await desk.client.call('handoff.toDevice.complete', completion(fixture, conversationId, requestId))).toMatchObject(COMPLETED);
        expect(fixture.service.queuedInputs(conversationId)).toEqual([]);
        expect(fixture.model.calls).toHaveLength(1);
      } finally { off(); }
    } finally { held.release('Done.'); await desk.close(); }
  }, 60_000);

  it('waits for move back before a computer tool can run, even with remote control enabled', async () => {
    const sessions = new SessionRegistry();
    const input = { action: 'list_windows' };
    const fixture = await open({ sessions, answer: script({ INSPECT_WINDOWS: [
      { calls: [{ id: 'call-computer', name: 'computer', input }] }, 'Done.',
    ] }) });
    const router = new MethodRouter();
    registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
    const office = await openFileSession(fixture.store, { name: 'Office', router, registry: sessions, events: fixture.events });
    const remoteStep = vi.fn(async () => ({ result: 'Remote windows' }));
    office.client.onDeviceRequest('localStep.run', remoteStep);
    const ready = Promise.withResolvers<unknown>();
    const off = fixture.events.listen(event => { if (event.type === 'handoff.pendingChanged') ready.resolve(event.payload); });
    try {
      await office.client.sendPresence(true, { description: 'Inspect a window', inputSchema: {
        type: 'object', properties: { action: { type: 'string' } }, required: ['action'],
      } });
      await office.client.call('session.hello', { deviceId: office.device.deviceId, appVersion: '1', platform: 'darwin',
        protocolVersion: 2, minServerProtocol: 2, capabilities: [] });
      expect(sessions.remoteSession(office.device.deviceId)).toBeDefined();
      const conversationId = 'inspect-windows';
      fixture.createConversation(conversationId);
      fixture.service.enqueue({ conversationId, source: 'user', message: 'INSPECT_WINDOWS', hidden: false });
      await until(fixture, stateIs(fixture, conversationId, 'waiting', 'finished', 'failed'));
      expect(remoteStep).not.toHaveBeenCalled();
      expect(runStates(fixture.published, conversationId).at(-1)).toMatchObject({ state: 'waiting', waitingFor: 'localStep',
        pending: { detail: { tool: 'computer', input, deviceId: office.device.deviceId, deviceName: 'Office' } } });
      const run = runOf(fixture, conversationId);
      expect(fixture.published).toContainEqual(expect.objectContaining({ type: 'notification', payload: expect.objectContaining({
        runId: run.id, kind: 'action', text: getI18n().cloudRun.notifyLocalStep.replace('{summary}', 'Run computer on the computer'),
      }) }));
      expect(fixture.store.db.prepare('SELECT state FROM external_ops WHERE run_id=?').all(run.id)).toEqual([]);
      const requestId = newRequestId();
      await office.client.call('handoff.toDevice.request', { conversationId, deviceId: office.device.deviceId, clientRequestId: requestId });
      expect(await ready.promise).toMatchObject({ conversationId, requestId });
      const chunk = await office.client.call('handoff.pending.read', { conversationId, requestId, offset: 0 });
      expect(JSON.parse(Buffer.from(chunk.data, 'base64').toString())).toMatchObject({ conversationId, requestId, package: { files: {
        'messages.jsonl': expect.stringContaining(getI18n().cloudRun.stepNotExecuted),
      } } });
      await office.client.call('handoff.toDevice.complete', completion(fixture, conversationId, requestId));
      expect(fixture.store.db.prepare('SELECT location, device_id FROM conversations WHERE id=?').get(conversationId))
        .toEqual({ location: 'device', device_id: office.device.deviceId });
      expect(pendingItems(fixture.store, run.id)).toEqual([]);
      expect(remoteStep).not.toHaveBeenCalled();
    } finally {
      off();
      await office.close();
    }
  }, 60_000);

  it.each([true, false])('resumes a device approval answered on a second computer (allow=%s)', async allow => {
    const sessions = new SessionRegistry();
    const fixture = await open({ sessions, answer: (_call, index) => index ? 'Done.' :
      { calls: [{ id: 'call-office', name: toolName, input: { note: 'Review' } }] } });
    const router = new MethodRouter();
    registerRunMethods(router, () => fixture.service);
    const office = await openFileSession(fixture.store, { name: 'Office', router, registry: sessions, events: fixture.events });
    const laptop = await openFileSession(fixture.store, { name: 'Laptop', router, registry: sessions, events: fixture.events });
    const writes: string[] = [];
    const closed: string[] = [];
    const denials: string[] = [];
    const ended = Promise.withResolvers<string>();
    replaceDeviceTools(fixture.store, office.device.deviceId, [{ connectorId: 'office', name: 'Office', reason: 'localOnly',
      tools: [{ name: 'notes__write', description: 'Write a note', inputSchema: { type: 'object', properties: { note: { type: 'string' } } } }] }]);
    const toolName = listDeviceTools(fixture.store)[0].name;
    const { openLocalStepRecords } = await import('../../../electron/cloud/localStepRecords.cjs');
    const journal = openLocalStepRecords(':memory:');
    const handler = createLocalStepExecutor({ serverId: office.identity.serverId, deviceId: office.device.deviceId,
      records: async (action, params) => journal.dispatch(action, params), allowed: () => true,
      execute: async (params, confirm, signal) => {
        signal.addEventListener('abort', () => closed.push(params.toolUseId));
        if (!await confirm('Write this note?')) return 'Declined';
        writes.push(String(params.input.note));
        return 'Note written';
      },
    });
    office.client.onDeviceRequest('localStep.run', handler.invoke);
    try {
      office.client.onDeviceStepDenied(params => { denials.push('Office'); return handler.deny(params); });
      laptop.client.onDeviceStepDenied(() => { denials.push('Laptop'); });
      office.client.onDeviceRunFinished(runId => { handler.releaseRun(runId); ended.resolve(runId); });
      await office.client.subscribe(null, () => {});
      await laptop.client.subscribe(null, () => {});
      await office.client.sendPresence(true);
      await office.client.call('session.hello', { deviceId: office.device.deviceId, appVersion: '1', platform: 'darwin', protocolVersion: 2, minServerProtocol: 2, capabilities: [] });
      fixture.createConversation('notes');
      fixture.service.enqueue({ conversationId: 'notes', source: 'user', message: 'Write the note', hidden: false });
      await until(fixture, stateIs(fixture, 'notes', 'waiting', 'failed'));
      const [item] = pendingItems(fixture.store, runOf(fixture, 'notes').id);
      expect(item).toMatchObject({ kind: 'approval', summary: 'Write this note?' });
      expect(writes).toEqual([]);
      await laptop.client.call('approvals.decide', { clientRequestId: newRequestId(), approvalId: item.id, revision: item.revision, allow });
      await until(fixture, stateIs(fixture, 'notes', 'finished', 'failed', 'waiting'));
      expect(runOf(fixture, 'notes').state).toBe('finished');
      expect(await ended.promise).toBe(runOf(fixture, 'notes').id);
      expect(denials).toEqual(allow ? [] : ['Office']);
      expect(closed).toEqual([expect.stringMatching(/^abu_[a-f0-9]{36}$/)]);
      expect(writes).toEqual(allow ? ['Review'] : []);
      expect(toolResults(fixture.model.calls[1])[toolName]).toContain(allow ? 'Office' : 'cancelled');
    } finally {
      handler.dispose();
      journal.close();
      await laptop.close();
      await office.close();
    }
  }, 60_000);
  it('moves a waiting approval once, closes its card and carries the unfinished tool result', async () => {
    const fixture = await open({ answer: script({ TASK_A: [{ calls: [RM] }] }) });
    fixture.createConversation('a');
    const router = new MethodRouter();
    registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
    const first = await openFileSession(fixture.store, { router, events: fixture.events, name: 'Office' });
    const second = await openFileSession(fixture.store, { router, events: fixture.events, name: 'Laptop' });
    const ready = Promise.withResolvers<Record<string, unknown>>();
    const off = fixture.events.listen(event => { if (event.type === 'handoff.pendingChanged') ready.resolve(event.payload as Record<string, unknown>); });
    try {
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, stateIs(fixture, 'a', 'waiting'));
      const requestId = newRequestId();
      await first.client.call('handoff.toDevice.request', { conversationId: 'a', deviceId: first.device.deviceId, clientRequestId: requestId });
      await expect(second.client.call('handoff.toDevice.request', { conversationId: 'a', deviceId: second.device.deviceId, clientRequestId: newRequestId() }))
        .rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
      expect(await ready.promise).toMatchObject({ requestId, deviceId: first.device.deviceId });
      const chunk = await first.client.call('handoff.pending.read', { conversationId: 'a', requestId, offset: 0 });
      const payload = JSON.parse(Buffer.from(chunk.data, 'base64').toString());
      expect(JSON.stringify(payload.package)).toContain(getI18n().cloudRun.stepNotExecuted);
      const id = fixture.store.db.prepare('SELECT tool_use_id FROM approvals WHERE run_id=?').get(runOf(fixture, 'a').id)!.tool_use_id;
      const call = { id, result: getI18n().cloudRun.stepNotExecuted };
      expect(projectLedger({ ledgerText: payload.package.files['messages.jsonl'] }).messages.at(-1))
        .toMatchObject({ toolCalls: [call], toolCallsForContext: [call] });
      expect(pendingItems(fixture.store, runOf(fixture, 'a').id)).toEqual([]);
      expect(await second.client.call('handoff.toDevice.complete', completion(fixture, 'a', requestId))).toMatchObject({ state: 'refused' });
      expect(await first.client.call('handoff.toDevice.complete', completion(fixture, 'a', requestId))).toMatchObject(COMPLETED);
      expect(fixture.store.db.prepare("SELECT location, device_id FROM conversations WHERE id='a'").get()).toMatchObject({ location: 'device', device_id: first.device.deviceId });
    } finally { off(); await first.close(); await second.close(); }
  }, 60_000);
  describe('a move to a computer or a stop of one expert while experts work', () => {
    const FETCH = (name: string) => ({ calls: [{ id: 'fetch', name: 'http_fetch', input: { url: `${PAGE_URL}/${name}`, extract: 'raw' } }] });
    const DELEGATE = { calls: [{ id: 'delegate', name: 'delegate_to_agent', input: { agent_name: 'reader', task: 'Read the figures' } }] };

    /**
     * A task whose experts `reader` and `checker` answer from their own lists; `main` answers the task itself. It is
     * ready once it waits, or once `waits` of its steps wait for the person.
     */
    async function openTask(message: string, main: ModelAnswer[], expert: (name: string) => (ModelAnswer | (() => Promise<ModelAnswer>))[],
      page: (url: string) => string | null = url => `BODY_OF_${url.split('/').at(-1)}`, waits?: number) {
      const used = new Map<string, number>();
      const fixture = await open({ page, answer: call => {
        const text = JSON.stringify(call.messages);
        if (text.includes('<first_message>')) return 'Title';
        const name = ['reader', 'checker'].find(item => text.includes(`Body of ${item}.`)) ?? 'main';
        const index = used.get(name) ?? 0;
        used.set(name, index + 1);
        const answer = (name === 'main' ? main : expert(name))[index];
        return typeof answer === 'function' ? answer() : answer;
      } });
      for (const name of ['reader', 'checker']) {
        const directory = path.join(fixture.store.dataDir, 'home', '.abu', 'agents', name);
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, 'AGENT.md'), `---\nname: ${name}\ndescription: Works as ${name}\n---\nBody of ${name}.`);
      }
      const router = new MethodRouter();
      registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
      registerRunMethods(router, () => fixture.service);
      const { client, device: { deviceId }, close } = await openFileSession(fixture.store, { router, events: fixture.events });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message, hidden: false });
      if (waits === undefined) {
        await until(fixture, stateIs(fixture, 'a', 'waiting', 'finished', 'failed'));
        expect(runOf(fixture, 'a')).toMatchObject({ state: 'waiting' });
        // No event tells of a wait while another expert works.
      } else await vi.waitFor(() => expect(pendingItems(fixture.store, runOf(fixture, 'a').id)).toHaveLength(waits), { timeout: 30_000, interval: 50 });
      const request = (requestId: string) => client.call('handoff.toDevice.request', { conversationId: 'a', deviceId, clientRequestId: requestId });
      return { fixture, client, deviceId, close, request, async move() {
        const ready = Promise.withResolvers<void>();
        const off = fixture.events.listen(event => { if (event.type === 'handoff.pendingChanged') ready.resolve(); });
        const requestId = newRequestId();
        await request(requestId);
        await ready.promise.finally(off);
        const chunk = await client.call('handoff.pending.read', { conversationId: 'a', requestId, offset: 0 });
        const bundle = JSON.parse(Buffer.from(chunk.data, 'base64').toString()).package;
        await client.call('handoff.toDevice.complete', completion(fixture, 'a', requestId));
        return { bundle, last: projectLedger({ ledgerText: bundle.files['messages.jsonl'] }).messages.at(-1)! };
      } };
    }

    it('carries what the expert finished, and the task goes on from it without a second request', async () => {
      const task = await openTask('TASK_A', [DELEGATE, 'Done.'], () => [FETCH('orders'), { calls: [RM] }]);
      const { fixture } = task;
      const { bundle, last } = await task.move();
      const t = getI18n().cloudRun;
      const result = last.toolCalls![0].result!;
      const [done, left] = result.split(t.expertStepsLeft);
      expect(done).toContain(t.expertUnfinished);
      expect(done).toContain(`- http_fetch {"url":"${PAGE_URL}/orders","extract":"raw"}\n`);
      expect(done).toContain('BODY_OF_orders');
      expect(left).toBe('\n- run_command {"command":"rm -f note.txt"}');
      expect(last.toolCallsForContext).toMatchObject([{ name: 'delegate_to_agent', result }]);

      await task.client.call('handoff.toCloud', transferOf(task.deviceId, { ...bundle, inputs: undefined, unfinishedTurn: true },
        { conversationId: 'a', locationRevision: locationRevision(fixture.store, 'a') }));
      await until(fixture, () => runsOf(fixture.store, 'a').length === 2 && stateIs(fixture, 'a', 'finished', 'failed', 'waiting')());
      expect(runOf(fixture, 'a').state).toBe('finished');
      expect(toolResults(fixture.model.calls.at(-1)!).delegate_to_agent).toContain('BODY_OF_orders');
      expect(fixture.model.pages).toHaveLength(1);
      await task.close();
    }, 60_000);

    it('keeps the steps of two experts of a batch apart', async () => {
      const batch = { calls: [{ id: 'batch', name: 'run_agent_batch', input: { concurrency: 2, tasks: [
        { agent_name: 'reader', task: 'Read the figures' }, { agent_name: 'checker', task: 'Check the figures' },
      ] } }] };
      const task = await openTask('TASK_A', [batch], name => [FETCH(name), { calls: [RM] }]);
      const { last } = await task.move();
      const sections = last.toolCalls![0].result!.split(/^### /mu).slice(1);
      expect(sections).toHaveLength(2);
      for (const [index, [name, other]] of [['reader', 'checker'], ['checker', 'reader']].entries()) {
        expect(sections[index]).toContain(`BODY_OF_${name}`);
        expect(sections[index]).not.toContain(`BODY_OF_${other}`);
        expect(sections[index]).toContain(getI18n().cloudRun.expertStepsLeft);
      }
      await task.close();
    }, 60_000);

    it('carries the reply an expert the message named was working on', async () => {
      const task = await openTask('@reader Read the figures', [], () => [FETCH('orders'), { calls: [RM] }]);
      const { last } = await task.move();
      expect(last).toMatchObject({ role: 'assistant', loopId: runOf(task.fixture, 'a').id, toolCalls: [
        { name: 'http_fetch', result: expect.stringContaining('BODY_OF_orders') },
        { name: 'run_command', result: getI18n().cloudRun.stepNotExecuted },
      ] });
      await task.close();
    }, 60_000);

    it('says that the call has not run while its expert has finished no step', async () => {
      const task = await openTask('TASK_A', [DELEGATE], () => [{ calls: [RM] }]);
      expect((await task.move()).last.toolCalls).toMatchObject([{ name: 'delegate_to_agent', result: getI18n().cloudRun.stepNotExecuted }]);
      await task.close();
    }, 60_000);

    it('stays while nobody has said whether a step of the expert took effect', async () => {
      const task = await openTask('TASK_A', [DELEGATE], () => [FETCH('orders')], () => null);
      await expect(task.request(newRequestId())).rejects.toMatchObject({ code: RpcErrorCode.outcomeUnknown, message: getI18n().cloudRun.deviceOutcomeUnknown });
      expect(runOf(task.fixture, 'a')).toMatchObject({ state: 'waiting', waiting_for: 'outcome' });
      await task.close();
    }, 60_000);

    const BATCH = { calls: [{ id: 'batch', name: 'run_agent_batch', input: { concurrency: 2, tasks: [
      { agent_name: 'reader', task: 'Read the figures' }, { agent_name: 'checker', task: 'Check the figures' },
    ] } }] };
    type Task = Awaited<ReturnType<typeof openTask>>;
    const waitsOf = ({ fixture }: Task) => pendingItems(fixture.store, runOf(fixture, 'a').id);
    /** The experts whose steps wait for the person, in the order of their tasks. */
    const waitingExperts = ({ fixture }: Task) => fixture.store.db.prepare("SELECT expert FROM approvals WHERE state = 'pending' ORDER BY expert")
      .all().map(row => String(row.expert));
    const stopExpert = ({ fixture, client }: Task, expert: string) => client.call('tasks.stopExpert',
      { conversationId: 'a', runId: runOf(fixture, 'a').id, expert, clientRequestId: newRequestId() });
    const allow = (task: Task) => {
      const [{ id, revision }] = waitsOf(task);
      task.fixture.service.decideApproval({ approvalId: id, revision, allow: true, deviceId: task.deviceId });
    };
    /** The sections of the two tasks in the result the task went on with. */
    const sections = ({ fixture }: Task) => toolResults(fixture.model.calls.at(-1)!).run_agent_batch.split(/^### /mu).slice(1);
    const interrupted = () => getI18n().toolResult.agent.stopReasonLabel.aborted;

    it('stops one expert at work, and the other one and the task go on', async () => {
      const held = heldAnswer();
      const task = await openTask('TASK_A', [BATCH, 'Done.'], name => name === 'reader' ? [() => held.promise] : [{ calls: [RM] }, 'Checked.'], undefined, 1);
      const { fixture } = task;
      const [checker] = waitingExperts(task);
      expect(checker).toMatch(/:1$/u);
      expect(await stopExpert(task, checker.replace(/1$/u, '0'))).toMatchObject({ ok: true, stopped: true });
      await until(fixture, stateIs(fixture, 'a', 'waiting', 'finished', 'failed'));
      expect(waitingExperts(task)).toEqual([checker]);
      allow(task);
      await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
      expect(runOf(fixture, 'a').state).toBe('finished');
      const [read, check] = sections(task);
      expect(read).toContain(interrupted());
      expect(check).toContain('Checked.');
      expect(check).not.toContain(interrupted());
      held.release('Late.');
      await task.close();
    }, 60_000);

    it('ends the command of an expert that is stopped, and the other expert goes on', async () => {
      const LONG = { calls: [{ id: 'call-long', name: 'run_command', input: { command: 'touch started; sleep 6067', timeout: 300 } }] };
      const task = await openTask('TASK_A', [BATCH, 'Done.'], name => [name === 'reader' ? LONG : { calls: [RM] }, 'Checked.'], undefined, 1);
      const { fixture } = task;
      const started = path.join(workspaceOf(fixture, 'a'), 'started');
      while (!existsSync(started)) await new Promise(resolve => setImmediate(resolve));
      const [checker] = waitingExperts(task);
      expect(await stopExpert(task, checker.replace(/1$/u, '0'))).toMatchObject({ ok: true, stopped: true });
      // The run waits for the person once no expert works any more.
      await until(fixture, stateIs(fixture, 'a', 'waiting', 'finished', 'failed'));
      expect(execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).split('\n').map(line => line.trim())).not.toContain('sleep 6067');
      expect(waitingExperts(task)).toEqual([checker]);
      allow(task);
      await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
      expect(runOf(fixture, 'a').state).toBe('finished');
      const [read, check] = sections(task);
      expect(read).toContain(interrupted());
      expect(check).toContain('Checked.');
      await task.close();
    }, 60_000);

    it('stops one expert that waits for the person, and leaves the wait of the other one', async () => {
      const held = heldAnswer();
      const task = await openTask('TASK_A', [BATCH, 'Done.'], name => [name === 'reader' ? () => held.promise : { calls: [RM] }, 'Checked.'], undefined, 1);
      const { fixture } = task;
      const [kept] = waitsOf(task);
      held.release({ calls: [RM] });
      await until(fixture, stateIs(fixture, 'a', 'waiting', 'finished', 'failed'));
      const [reader, checker] = waitingExperts(task);
      expect(await stopExpert(task, reader)).toMatchObject({ stopped: true });
      expect(waitingExperts(task)).toEqual([checker]);
      await until(fixture, () => runOf(fixture, 'a').state !== 'waiting');
      await until(fixture, stateIs(fixture, 'a', 'waiting', 'finished', 'failed'));
      expect(waitsOf(task)).toMatchObject([{ id: kept.id, revision: kept.revision }]);
      allow(task);
      await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
      const [read, check] = sections(task);
      expect(read).toContain(interrupted());
      expect(check).toContain('Checked.');
      expect(fixture.store.db.prepare('SELECT state FROM approvals WHERE expert = ?').get(reader)).toEqual({ state: 'denied' });
      expect(await stopExpert(task, checker)).toMatchObject({ stopped: false });
      await task.close();
    }, 60_000);

    it('keeps an expert stopped when the server restarts before it has ended', async () => {
      const held = heldAnswer();
      const task = await openTask('TASK_A', [BATCH, 'Done.'], name => name === 'reader' ? [() => held.promise, 'Read.'] : [{ calls: [RM] }, 'Checked.'], undefined, 1);
      const { fixture } = task;
      const [checker] = waitingExperts(task);
      await stopExpert(task, checker.replace(/1$/u, '0'));
      await fixture.restart();
      await until(fixture, stateIs(fixture, 'a', 'waiting', 'finished', 'failed'));
      allow(task);
      await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
      const [read, check] = sections(task);
      expect(read).toContain(interrupted());
      expect(read).not.toContain('Read.');
      expect(check).toContain('Checked.');
      held.release('Late.');
      await task.close();
    }, 60_000);

    it('tells the task that its only expert was stopped, and the task goes on', async () => {
      const task = await openTask('TASK_A', [DELEGATE, 'Done.'], () => [{ calls: [RM] }, 'Read.']);
      const { fixture } = task;
      const [reader] = waitingExperts(task);
      expect(reader).not.toContain(':');
      await stopExpert(task, reader);
      await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
      expect(runOf(fixture, 'a').state).toBe('finished');
      const { agent } = getI18n().toolResult;
      expect(toolResults(fixture.model.calls.at(-1)!).delegate_to_agent).toContain(format(agent.delegateStoppedNote, { reason: agent.stopReasonLabel.aborted }));
      await task.close();
    }, 60_000);

    it('stops an expert whose step may have taken effect without asking about it any more', async () => {
      const task = await openTask('TASK_A', [DELEGATE, 'Done.'], () => [FETCH('orders')], () => null);
      const { fixture } = task;
      const { expert } = fixture.store.db.prepare("SELECT expert FROM external_ops WHERE state = 'uncertain'").get()!;
      await stopExpert(task, String(expert));
      await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
      expect(runOf(fixture, 'a').state).toBe('finished');
      expect(fixture.store.db.prepare('SELECT state, resolution FROM external_ops').get()).toEqual({ state: 'resolved', resolution: 'stop' });
      await task.close();
    }, 60_000);

    it('refuses to stop an expert of a conversation that is moving to a computer', async () => {
      const task = await openTask('TASK_A', [DELEGATE], () => [{ calls: [RM] }]);
      const [reader] = waitingExperts(task);
      const ready = Promise.withResolvers<void>();
      const off = task.fixture.events.listen(event => { if (event.type === 'handoff.pendingChanged') ready.resolve(); });
      const { id: runId } = runOf(task.fixture, 'a');
      await task.request(newRequestId());
      await ready.promise.finally(off);
      await expect(task.client.call('tasks.stopExpert', { conversationId: 'a', runId, expert: reader, clientRequestId: newRequestId() }))
        .rejects.toMatchObject({ code: RpcErrorCode.conversationBusy });
      await task.close();
    }, 60_000);
  });

  it('continues a transferred ledger with a hidden message and cancels a move back during a step', async () => {
    const first = heldAnswer();
    const fixture = await open({ answer: script({ 'Collect the project notes.': [() => first.promise, 'Done.'] }) });
    const router = new MethodRouter();
    registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
    const session = await openFileSession(fixture.store, { router, events: fixture.events });
    const { conversationId } = GIVEN;
    const transfer = { ...structuredClone(MID_TURN), permissionMode: 'standard' as const };
    const { entries } = transfer.files['index.json'] as { entries: Record<string, object> };
    Object.assign(entries[conversationId], { model: { providerId: 'test-provider', modelId: 'test-model' } });
    const args = () => ({ conversationId, clientRequestId: newRequestId() });
    try {
      const accepted = transferOf(session.device.deviceId, transfer);
      await session.client.call('handoff.toCloud', accepted);
      expect(await session.client.call('handoff.toCloud.revoke', takeBack(conversationId, accepted.clientRequestId))).toMatchObject({ target: 'accepted' });
      await until(fixture, () => fixture.model.calls.length === 1);
      expect(fixture.model.calls[0].messages.some(message => message.content === 'Collect the project notes.')).toBe(true);
      await expect(session.client.call('handoff.toCloud', transferOf(session.device.deviceId, transfer)))
        .rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
      await expect(session.client.call('handoff.toDevice.request', { ...args(), deviceId: session.device.deviceId, locationRevision: 0 }))
        .rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
      const back = args();
      await session.client.call('handoff.toDevice.request', { ...back, deviceId: session.device.deviceId, locationRevision: 1 });
      expect(await session.client.call('handoff.toDevice.revoke', takeBack(conversationId, back.clientRequestId))).toMatchObject(TAKEN_BACK);
      first.release({ calls: [{ id: 'list', name: 'list_directory', input: { path: '/workspace' } }] });
      await until(fixture, () => endPublished(fixture, conversationId, 'finished', 'stoppedForHandoff', 'failed'));
      expect(runsOf(fixture.store, conversationId)).toMatchObject([{ state: 'finished', source: 'handoff' }]);
      expect(fixture.published.some(event => event.type === 'handoff.pendingChanged')).toBe(false);
    } finally {
      first.release('Done.');
      await session.close();
    }
  }, 60_000);
  it.each(['before its commit', 'after its commit and before its file changes'] as const)(
    'cancels and stops a move back held at a running step boundary after the daemon stopped %s', async when => {
      const first = heldAnswer();
      const second = heldAnswer();
      const blocker = heldAnswer();
      const fixture = await open({ answer: script({
        'Write the note': [() => first.promise, () => second.promise],
        'Hold the slot': [() => blocker.promise, () => blocker.promise],
      }) });
      const router = new MethodRouter();
      registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
      registerRunMethods(router, () => fixture.service);
      const registry = new SessionRegistry();
      const desk = await openFileSession(fixture.store, { router, registry });
      const id = 'writing';
      const requestId = newRequestId();
      const ready = Promise.withResolvers<void>();
      const off = fixture.events.listen(event => { if (event.type === 'handoff.pendingChanged') ready.resolve(); });
      const boundary = path.join(fixture.store.dataDir, 'conversations', id, `handoff-${requestId}.boundary`);
      const cancel = () => desk.client.call('handoff.toDevice.revoke', takeBack(id, requestId));
      try {
        fixture.createConversation(id);
        fixture.service.enqueue({ conversationId: id, source: 'user', message: 'Write the note', hidden: false });
        await until(fixture, () => fixture.model.calls.length === 1);
        await desk.client.call('handoff.toDevice.request', { conversationId: id, deviceId: desk.device.deviceId, clientRequestId: requestId });
        first.release({ calls: [WRITE('complete')] });
        await ready.promise;
        expect(runOf(fixture, id).state).toBe('stoppedForHandoff');
        expect(existsSync(boundary)).toBe(true);
        // Another task holds the only slot, so a restored run waits in the queue.
        fixture.createConversation('busy');
        fixture.service.enqueue({ conversationId: 'busy', source: 'user', message: 'Hold the slot', hidden: false });
        await until(fixture, () => fixture.model.calls.length === 2);
        if (when === 'before its commit') {
          fixture.store.db.exec("CREATE TEMP TRIGGER interrupt_reply BEFORE INSERT ON commands WHEN NEW.request_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'stopped before commit'); END");
          await expect(cancel()).rejects.toMatchObject({ code: RpcErrorCode.internalError });
          fixture.store.db.exec('DROP TRIGGER interrupt_reply');
          expect(runOf(fixture, id).state).toBe('stoppedForHandoff');
        } else {
          storageFault.renameTarget = fixture.runState(id);
          const finish = registry.beginActivity();
          await expect(registry.sessions()[0]['handleLine'](JSON.stringify({
            jsonrpc: '2.0', id: 71, method: 'handoff.toDevice.revoke', dataEpoch: getSetting(fixture.store, 'dataEpoch'), params: takeBack(id, requestId),
          }), finish).finally(finish)).rejects.toBeInstanceOf(StorageFailure);
          storageFault.renameTarget = '';
          expect(runOf(fixture, id).state).toBe('queued');
          expect(fixture.store.db.prepare('SELECT kind FROM handoff_file_ops ORDER BY id').all().map(row => row.kind)[0]).toBe('rename');
        }
        expect(existsSync(boundary)).toBe(true);
        await fixture.restart();
        expect(await cancel()).toMatchObject(TAKEN_BACK);
        expect(await desk.client.call('handoff.pending', {})).toEqual({ items: [], nextAfter: null });
        expect(existsSync(boundary)).toBe(false);
        expect(fixture.store.db.prepare('SELECT count(*) AS n FROM handoff_file_ops').get()).toEqual({ n: 0 });
        if (when !== 'before its commit') {
          // The restored run took the free slot first and continues from its boundary.
          await until(fixture, () => fixture.model.calls.length === 3);
          expect(toolResults(fixture.model.calls[2]).write_file).toBeDefined();
        }
        expect(await desk.client.call('tasks.stop', stopParams(fixture.service, id))).toMatchObject({ ok: true, stopped: true });
        second.release('Stopped anyway');
        await until(fixture, stateIs(fixture, id, 'stopped'));
      } finally {
        off();
        first.release('Finished');
        second.release('Finished');
        blocker.release('Released');
        await desk.close();
      }
    }, 60_000);
  it('moves back a conversation whose scheduled run waits in the queue after the run reaches its first step boundary', async () => {
    const blocker = heldAnswer();
    const fixture = await open({ answer: script({
      'Hold the only slot': [() => blocker.promise],
      'Send the weekly report': [{ calls: [WRITE('weekly')] }, 'Sent.'],
    }) });
    const automations = new AutomationService(fixture.store, fixture.service, () => fixture.events);
    const router = new MethodRouter();
    registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
    const desk = await openFileSession(fixture.store, { router });
    const requestId = newRequestId();
    const ready = Promise.withResolvers<void>();
    const off = fixture.events.listen(event => { if (event.type === 'handoff.pendingChanged') ready.resolve(); });
    try {
      fixture.createConversation('busy');
      fixture.service.enqueue({ conversationId: 'busy', source: 'user', message: 'Hold the only slot', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 1);
      automations.schedules.upsert({
        id: 'weekly', name: 'Weekly report', status: 'active', location: 'cloud', timezone: 'UTC',
        schedule: { frequency: 'daily', time: { hour: 8, minute: 1 } }, prompt: 'Send the weekly report',
        createdAt: 1, updatedAt: 1, totalRuns: 0, runs: [],
      });
      automations.start();
      await vi.advanceTimersByTimeAsync(90_000);
      const id = String(fixture.store.db.prepare("SELECT conversation_id FROM runs WHERE source='schedule'").get()!.conversation_id);
      expect(runOf(fixture, id).state).toBe('queued');
      await desk.client.call('handoff.toDevice.request', { conversationId: id, deviceId: desk.device.deviceId, clientRequestId: requestId });
      expect(await desk.client.call('handoff.pending', {})).toMatchObject({ items: [{ conversationId: id, state: 'preparing' }] });
      blocker.release('Released');
      await ready.promise;
      expect(runOf(fixture, id).state).toBe('stoppedForHandoff');
      const part = await desk.client.call('handoff.pending.read', { conversationId: id, requestId, offset: 0 });
      const returned = handoffPayload.parse(JSON.parse(Buffer.from(part.data, 'base64').toString()));
      expect(returned.package.files['messages.jsonl']).toContain('Send the weekly report');
      expect(await desk.client.call('handoff.toDevice.complete', completion(fixture, id, requestId))).toMatchObject(COMPLETED);
      await until(fixture, stateIs(fixture, id, 'stoppedForHandoff'));
      const runId = runOf(fixture, id).id;
      expect(automations.schedules.require('weekly')).toMatchObject({ totalRuns: 1, runs: [{ id: runId, conversationId: id, status: 'error' }] });
      expect(fixture.store.db.prepare('SELECT ended_at FROM schedule_runs WHERE run_id=?').get(runId)).toEqual({ ended_at: fixture.store.now() });
    } finally { off(); automations.stop(); blocker.release('Released'); await desk.close(); }
  }, 60_000);
  it('stops a restored run that waited for an answer, and its question goes', async () => {
    const question = { questions: [{ header: 'Scope', question: 'Which folder?', multiSelect: false, options: [{ label: 'reports' }, { label: 'drafts' }] }] };
    const fixture = await open({ answer: script({ 'Review the notes': [{ calls: [{ id: 'call-ask', name: 'ask_user_question', input: question }] }, 'Reviewed.'] }) });
    const serve = () => {
      const router = new MethodRouter();
      registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
      return openFileSession(fixture.store, { router });
    };
    let desk = await serve();
    const requestId = newRequestId();
    const ready = Promise.withResolvers<void>();
    const off = fixture.events.listen(event => { if (event.type === 'handoff.pendingChanged') ready.resolve(); });
    try {
      fixture.createConversation('notes');
      fixture.service.enqueue({ conversationId: 'notes', source: 'user', message: 'Review the notes', hidden: false });
      await until(fixture, stateIs(fixture, 'notes', 'waiting'));
      await desk.client.call('handoff.toDevice.request', { conversationId: 'notes', deviceId: desk.device.deviceId, clientRequestId: requestId });
      await ready.promise;
      expect(runOf(fixture, 'notes').state).toBe('stoppedForHandoff');
      const work = path.join(fixture.root, 'snapshot');
      const undo = path.join(fixture.store.dataDir, 'backups', 'undo');
      await fs.mkdir(work);
      await fs.mkdir(undo, { recursive: true });
      // The undo point is named by the time it was taken.
      await pipeline(createPayload(fixture.store, work, false, '1', { originalSize: 0, manifestSha256: '' }), createGzip(),
        createWriteStream(path.join(undo, `${fixture.store.now()}.tar.gz`)));
      await desk.close();
      // As the daemon does before a restore, the workers stop and their environments go.
      await undoRestore(fixture.store, {
        stopRuns: async () => { await fixture.service.halt(); await fixture.service.disposeRestoreEnvironments(); },
        restart: async () => { await fixture.reopen(); },
      });
      desk = await serve();
      // The restore ended the move back, and the computer that asked learns so.
      expect(await desk.client.call('handoff.pending', {})).toEqual({ items: [], nextAfter: null });
      expect(fixture.store.db.prepare("SELECT key FROM settings WHERE key LIKE 'handoff:%'").all()).toEqual([]);
      expect(runOf(fixture, 'notes').state).toBe('stopped');
      expect(await desk.client.call('handoff.toDevice.revoke', takeBack('notes', requestId))).toMatchObject({ target: 'accepted', move: 'superseded' });
      expect(await desk.client.call('handoff.toDevice.complete', completion(fixture, 'notes', requestId))).toMatchObject({ state: 'superseded' });
      expect(pendingItems(fixture.store, runOf(fixture, 'notes').id)).toEqual([]);
      expect(fixture.store.db.prepare('SELECT state FROM questions').all()).toEqual([{ state: 'cancelled' }]);
      expect(fixture.model.calls).toHaveLength(1);
    } finally { off(); await desk.close(); }
  }, 60_000);
  it('stops a restored run at its step boundary, and its move back has ended', async () => {
    const first = heldAnswer();
    const fixture = await open({ answer: script({ 'Write the note': [() => first.promise, 'Written.'] }) });
    const serve = () => {
      const router = new MethodRouter();
      registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
      return openFileSession(fixture.store, { router });
    };
    let desk = await serve();
    const requestId = newRequestId();
    const ready = Promise.withResolvers<void>();
    const off = fixture.events.listen(event => { if (event.type === 'handoff.pendingChanged') ready.resolve(); });
    try {
      fixture.createConversation('writing');
      fixture.service.enqueue({ conversationId: 'writing', source: 'user', message: 'Write the note', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 1);
      await desk.client.call('handoff.toDevice.request', { conversationId: 'writing', deviceId: desk.device.deviceId, clientRequestId: requestId });
      first.release({ calls: [WRITE('complete')] });
      await ready.promise;
      expect(runOf(fixture, 'writing').state).toBe('stoppedForHandoff');
      const work = path.join(fixture.root, 'snapshot');
      const undo = path.join(fixture.store.dataDir, 'backups', 'undo');
      await fs.mkdir(work);
      await fs.mkdir(undo, { recursive: true });
      await pipeline(createPayload(fixture.store, work, false, '1', { originalSize: 0, manifestSha256: '' }), createGzip(),
        createWriteStream(path.join(undo, `${fixture.store.now()}.tar.gz`)));
      await desk.close();
      await undoRestore(fixture.store, {
        stopRuns: async () => { await fixture.service.halt(); await fixture.service.disposeRestoreEnvironments(); },
        restart: async () => { await fixture.reopen(); },
      });
      desk = await serve();
      expect(await desk.client.call('handoff.toDevice.complete', completion(fixture, 'writing', requestId))).toMatchObject({ state: 'superseded' });
      expect(runOf(fixture, 'writing')).toMatchObject({ state: 'stopped', error: null });
      expect(fixture.model.calls).toHaveLength(1);
      expect(existsSync(path.join(fixture.store.dataDir, 'conversations', 'writing', `handoff-${requestId}.boundary`))).toBe(false);
    } finally { off(); first.release('Finished'); await desk.close(); }
  }, 60_000);
  it('continues a run whose move back is cancelled after its worker took the stop at a step boundary', async () => {
    const first = heldAnswer();
    const spawn = workerProcess.spawnWorker;
    let cancelAtExit: (() => Promise<unknown>) | undefined;
    // The cancel arrives once the worker has stopped at its boundary and before the daemon handles its exit.
    using workers = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(launch => {
      const worker = spawn(launch);
      return { ...worker, exited: worker.exited.then(async code => {
        const cancel = cancelAtExit;
        cancelAtExit = undefined;
        if (cancel) expect(await cancel()).toMatchObject(TAKEN_BACK);
        return code;
      }) };
    });
    const fixture = await open({ answer: script({ 'Write the note': [() => first.promise, 'Written.'] }) });
    const router = new MethodRouter();
    registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
    const desk = await openFileSession(fixture.store, { router });
    const id = 'writing';
    const requestId = newRequestId();
    try {
      fixture.createConversation(id);
      fixture.service.enqueue({ conversationId: id, source: 'user', message: 'Write the note', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 1);
      await desk.client.call('handoff.toDevice.request', { conversationId: id, deviceId: desk.device.deviceId, clientRequestId: requestId });
      cancelAtExit = () => desk.client.call('handoff.toDevice.revoke', takeBack(id, requestId));
      first.release({ calls: [WRITE('complete')] });
      await until(fixture, () => workers.mock.calls.length === 2 || stateIs(fixture, id, 'finished', 'stoppedForHandoff', 'failed')());
      expect(cancelAtExit).toBeUndefined();
      // The run went back to the queue and continues from its boundary in a second worker.
      await until(fixture, () => endPublished(fixture, id, 'finished', 'stoppedForHandoff', 'failed'));
      expect(runsOf(fixture.store, id)).toMatchObject([{ state: 'finished', error: null }]);
      expect(fixture.model.calls).toHaveLength(2);
      expect(toolResults(fixture.model.calls[1]).write_file).toBeDefined();
      expect(await desk.client.call('handoff.pending', {})).toEqual({ items: [], nextAfter: null });
      expect(fixture.published.some(event => event.type === 'handoff.pendingChanged')).toBe(false);
    } finally { first.release('Finished'); await desk.close(); }
  }, 60_000);

  it('continues from its boundary a run whose move back is cancelled after its worker took the stop and before the daemon was killed', async () => {
    const first = heldAnswer();
    const spawn = workerProcess.spawnWorker;
    const stopped = Promise.withResolvers<void>();
    let holdExit = true;
    // The daemon is killed after the worker stopped at its boundary and before it handles the exit.
    using workers = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(launch => {
      const worker = spawn(launch);
      if (!holdExit) return worker;
      holdExit = false;
      return { ...worker, exited: worker.exited.then(() => {
        stopped.resolve();
        return new Promise<number>(() => {});
      }) };
    });
    const fixture = await open({ answer: script({ 'Write the note': [() => first.promise, 'Written.'] }) });
    const router = new MethodRouter();
    registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
    const desk = await openFileSession(fixture.store, { router });
    const id = 'writing';
    const requestId = newRequestId();
    try {
      fixture.createConversation(id);
      fixture.service.enqueue({ conversationId: id, source: 'user', message: 'Write the note', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 1);
      await desk.client.call('handoff.toDevice.request', { conversationId: id, deviceId: desk.device.deviceId, clientRequestId: requestId });
      first.release({ calls: [WRITE('complete')] });
      await stopped.promise;
      expect(await desk.client.call('handoff.toDevice.revoke', takeBack(id, requestId))).toMatchObject(TAKEN_BACK);
      await fixture.restart();
      await until(fixture, stateIs(fixture, id, 'finished', 'stoppedForHandoff', 'failed', 'stopped'));
      expect(runsOf(fixture.store, id)).toMatchObject([{ state: 'finished', error: null }]);
      expect(workers.mock.calls).toHaveLength(2);
      expect(fixture.model.calls).toHaveLength(2);
      expect(toolResults(fixture.model.calls[1]).write_file).toBeDefined();
      expect(await desk.client.call('handoff.pending', {})).toEqual({ items: [], nextAfter: null });
    } finally { first.release('Finished'); await desk.close(); }
  }, 60_000);

  it('starts the run of a transfer to the cloud on the transferred ledger once the next start makes its file changes', async () => {
    const fixture = await open({ answer: script({ 'Collect the project notes.': ['Collected.', 'Checked.', 'Continued.'] }) });
    const router = new MethodRouter();
    registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
    const registry = new SessionRegistry();
    const desk = await openFileSession(fixture.store, { router, registry });
    const id = GIVEN.conversationId;
    try {
      const folder = path.join(fixture.store.dataDir, 'conversations', id);
      await fs.mkdir(folder, { recursive: true });
      writeFileSync(path.join(folder, 'messages.jsonl'), JSON.stringify({ id: 'mirrored', role: 'user', timestamp: 1, content: 'MIRRORED_LINE' }) + '\n');
      fixture.store.db.prepare("INSERT INTO conversations(id,title,location,device_id,status,created_at,updated_at) VALUES(?,'Notes','device',?,'idle',1,2)")
        .run(id, desk.device.deviceId);
      storageFault.renameTarget = path.join(folder, 'messages.jsonl');
      const finish = registry.beginActivity();
      await expect(registry.sessions()[0]['handleLine'](JSON.stringify({
        jsonrpc: '2.0', id: 72, method: 'handoff.toCloud', dataEpoch: getSetting(fixture.store, 'dataEpoch'),
        params: transferOf(desk.device.deviceId, { ...MID_TURN, inputs: GIVEN.package.inputs }),
      }), finish).finally(finish)).rejects.toBeInstanceOf(StorageFailure);
      storageFault.renameTarget = '';
      await vi.advanceTimersByTimeAsync(0);
      expect(runOf(fixture, id)).toMatchObject({ source: 'handoff', state: 'queued' });
      expect(fixture.model.calls).toHaveLength(0);
      await fixture.restart();
      await until(fixture, () => runsOf(fixture.store, id).length === 2 && stateIs(fixture, id, 'finished')());
      const history = JSON.stringify(fixture.model.calls[0].messages);
      expect(history).toContain('Collect the project notes.');
      expect(history).not.toContain('MIRRORED_LINE');
    } finally { await desk.close(); }
  }, 60_000);
  describe('queue', () => {
    it('resumes after an update from the completed step with its tool result', async () => {
      const held = heldAnswer();
      const fixture = await open({ answer: script({ TASK_A: [() => held.promise, 'Finished.'] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 1);
      fixture.service.setUpdatePause(true, true);
      held.release({ calls: [WRITE('REPORT')] });
      await until(fixture, stateIs(fixture, 'a', 'queued'));
      expect(fixture.model.calls).toHaveLength(1);
      await fixture.restart();
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      expect(fixture.model.calls).toHaveLength(2);
      expect(toolResults(fixture.model.calls[1]).write_file).toBeDefined();
    }, 60_000);
    it('runs one task at a time on 2 cores 4 GB, pushes queue positions as they change, and starts the next run while one waits', async () => {
      const first = heldAnswer();
      const fixture = await open({ answer: script({
        TASK_A: [() => first.promise, 'A done.'],
        TASK_B: ['B done.'],
        TASK_C: ['C done.'],
      }) });
      for (const id of ['a', 'b', 'c']) fixture.createConversation(id);
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 1);
      fixture.service.enqueue({ conversationId: 'b', source: 'user', message: 'TASK_B', hidden: false });
      fixture.service.enqueue({ conversationId: 'c', source: 'user', message: 'TASK_C', hidden: false });
      const runId = runOf(fixture, 'c').id;
      const runB = runOf(fixture, 'b').id;
      // A message sent without an id of its own has the id of its run.
      const activeInputId = runId;
      expect(runStates(fixture.published, 'b')).toEqual([{ conversationId: 'b', runId: runB, activeInputId: runB, state: 'queued', queuePosition: 0 }]);
      expect(runStates(fixture.published, 'c')).toEqual([{ conversationId: 'c', runId, activeInputId, state: 'queued', queuePosition: 1 }]);

      // A waits for approval: it holds no slot, so B starts and C moves up.
      first.release({ calls: [RM] });
      await until(fixture, () => endPublished(fixture, 'b', 'finished') && endPublished(fixture, 'c', 'finished'));
      expect(runOf(fixture, 'a').state).toBe('waiting');
      expect(runStates(fixture.published, 'b').map((payload) => payload.state)).toEqual(['queued', 'running', 'finished']);
      expect(runStates(fixture.published, 'c')).toEqual([
        { conversationId: 'c', runId, activeInputId, state: 'queued', queuePosition: 1 },
        { conversationId: 'c', runId, activeInputId, state: 'queued', queuePosition: 0 },
        { conversationId: 'c', runId, activeInputId, state: 'running' },
        { conversationId: 'c', runId, state: 'finished' },
      ]);
    }, 60_000);

    it('counts an environment admitted outside the queue as a running task, and admits none the memory has no room for', async () => {
      const first = heldAnswer();
      const fixture = await open({ answer: script({ TASK_A: [() => first.promise, 'A done.'] }) });
      fixture.createConversation('a');
      // 2 cores 4 GB: one environment at a time.
      const release = await fixture.service.admitEnvironment(new AbortController().signal);
      expect(release).toBeTypeOf('function');
      expect(await fixture.service.admitEnvironment(new AbortController().signal)).toBeUndefined();
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(runOf(fixture, 'a').state).toBe('queued');
      expect(fixture.env.log).toEqual([]);

      // Releasing it starts the queued run; releasing twice frees nothing more.
      release!();
      release!();
      await until(fixture, () => fixture.model.calls.length === 1);
      expect(runOf(fixture, 'a').state).toBe('running');
      expect(await fixture.service.admitEnvironment(new AbortController().signal)).toBeUndefined();
      first.release('A done.');
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      await expectEnvironmentRemoved(fixture, 'a');
      const again = await fixture.service.admitEnvironment(new AbortController().signal);
      expect(again).toBeTypeOf('function');
      again!();

      // A server that holds its queue for an update admits none either.
      fixture.service.setUpdatePause(true);
      expect(await fixture.service.admitEnvironment(new AbortController().signal)).toBeUndefined();
      fixture.service.setUpdatePause(false);
    }, 60_000);

    it('admits no environment outside the queue beyond the number of tasks set to run at once, whatever the memory', async () => {
      const first = heldAnswer();
      const fixture = await open({
        cpus: 8, totalMemoryBytes: 32 * GIB,
        answer: script({ TASK_A: [() => first.promise, 'A done.'] }),
      });
      fixture.store.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('concurrency', '2', 0)").run();
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 1);

      // One task runs and two may: one more environment fits, a second does not.
      const release = await fixture.service.admitEnvironment(new AbortController().signal);
      expect(release).toBeTypeOf('function');
      expect(await fixture.service.admitEnvironment(new AbortController().signal)).toBeUndefined();
      release!();
      fixture.store.db.prepare("UPDATE settings SET value = '1' WHERE key = 'concurrency'").run();
      expect(await fixture.service.admitEnvironment(new AbortController().signal)).toBeUndefined();
      first.release('A done.');
      await until(fixture, stateIs(fixture, 'a', 'finished'));
    }, 60_000);

    it('admits no environment outside the queue that the memory has no room for, with a place among the tasks free', async () => {
      const first = heldAnswer();
      // 8 GiB: one environment of 4 GiB fits beside the 0.5 GiB kept free, two do not.
      const fixture = await open({
        cpus: 8, totalMemoryBytes: 8 * GIB,
        answer: script({ TASK_A: [() => first.promise, 'A done.'] }),
      });
      fixture.store.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('concurrency', '2', 0)").run();
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 1);
      expect(fixture.service['freeSlots']()).toBe(1);
      expect(await fixture.service.admitEnvironment(new AbortController().signal)).toBeUndefined();
      expect(fixture.service['freeSlots']()).toBe(1);

      first.release('A done.');
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      await expectEnvironmentRemoved(fixture, 'a');
      const release = await fixture.service.admitEnvironment(new AbortController().signal);
      expect(release).toBeTypeOf('function');
      release!();
    }, 60_000);

    it('gives an expert no slot of its own when two environments fit in memory', async () => {
      const expert = heldAnswer();
      const second = heldAnswer();
      const fixture = await open({
        cpus: 4, totalMemoryBytes: 9 * GIB,
        answer: script({
          // The parent's later request carries the delegated task text as well.
          SUB_TASK: [() => expert.promise, 'A done.'],
          TASK_A: [{ calls: [{ id: 'call-delegate', name: 'delegate_to_agent', input: { type: 'writer', task: 'SUB_TASK Write the summary.' } }] }],
          TASK_B: [() => second.promise],
          TASK_C: ['C done.'],
        }),
      });
      for (const id of ['a', 'b', 'c']) fixture.createConversation(id);
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 2);
      fixture.service.enqueue({ conversationId: 'b', source: 'user', message: 'TASK_B', hidden: false });
      fixture.service.enqueue({ conversationId: 'c', source: 'user', message: 'TASK_C', hidden: false });
      await until(fixture, stateIs(fixture, 'b', 'running'));
      expect(runsOf(fixture.store, 'a').map((run) => run.state)).toEqual(['running']);
      const runId = runOf(fixture, 'c').id;
      expect(runStates(fixture.published, 'c').at(-1)).toEqual({ conversationId: 'c', runId, activeInputId: runId, state: 'queued', queuePosition: 0 });

      expert.release('Summary written.');
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      // Run c starts in a's slot as soon as a ends, so its request may come after a's last one.
      const delegated = fixture.model.calls.map((call) => toolResults(call).delegate_to_agent).filter((result) => result !== undefined);
      expect(delegated).toHaveLength(1);
      expect(delegated[0]).toContain('Summary written.');
      second.release('B done.');
      await until(fixture, stateIs(fixture, 'c', 'finished'));
    }, 60_000);
  });

  describe('waits', () => {
    it('resumes a legacy wait with its stored ids, rechecks the command and keeps the registered result', async () => {
      const fixture = await open({ answer: script({ TASK_A: [{ calls: [
        { id: 'fetch', name: 'http_fetch', input: { url: PAGE_URL, extract: 'raw' } }, RM,
      ] }, 'Done.'] }), page: () => 'LEGACY_RESULT' });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      const original = await nextWait(fixture);
      const db = fixture.store.db;
      const fetchId = String(db.prepare('SELECT tool_use_id FROM external_ops').get()!.tool_use_id);
      const commandId = String(db.prepare('SELECT tool_use_id FROM approvals').get()!.tool_use_id);
      const file = fixture.runState('a');
      const saved = JSON.parse(await fs.readFile(file, 'utf8'), (_key, value: unknown) =>
        value === commandId ? RM.id : value === fetchId ? 'fetch' : value);
      const records = saved.state.loop.turn.records;
      records[RM.id] = records[commandId];
      records.fetch = { input: records[fetchId].input };
      delete records[commandId];
      delete records[fetchId];
      await fs.writeFile(file, JSON.stringify(saved));
      db.prepare("UPDATE approvals SET tool_use_id = ?, detail = json_remove(detail, '$.inputDigest')").run(RM.id);
      db.prepare("UPDATE external_ops SET tool_use_id = 'fetch'").run();
      await fixture.restart();
      fixture.service.decideApproval({ approvalId: original.id, revision: original.revision, allow: true, deviceId: 'pc' });
      const renewed = await nextWait(fixture);
      expect(renewed.id).not.toBe(original.id);
      expect(renewed.detail.command).toBe(RM.input.command);
      expect(db.prepare('SELECT tool_use_id FROM approvals WHERE id = ?').get(renewed.id)).toEqual({ tool_use_id: RM.id });
      fixture.service.decideApproval({ approvalId: renewed.id, revision: renewed.revision, allow: true, deviceId: 'pc' });
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      expect(toolResults(fixture.model.calls[1]).http_fetch).toContain('LEGACY_RESULT');
      expect(fixture.model.pages).toHaveLength(1);
    }, 60_000);

    const command = (value: string) => ({ id: 'call_0', name: 'run_command',
      input: { command: `rm -f ${value}.txt && echo ${value} | tee -a executed` } });
    const nextWait = async (fixture: RunFixture) => {
      await until(fixture, stateIs(fixture, 'a', 'waiting', 'failed', 'finished'));
      const run = runOf(fixture, 'a');
      expect(run.state, run.error ?? '').toBe('waiting');
      return pendingItems(fixture.store, run.id)[0];
    };

    it.each(['separate turns', 'one message', 'one expert message'])('separates repeated provider ids in %s', async scenario => {
      const first = command('first');
      const second = command('second');
      const expert = scenario === 'one expert message';
      const fixture = await open({ answer: script({ TASK_A: [
        ...(expert ? [{ calls: [{ id: 'call_0', name: 'delegate_to_agent', input: { type: 'executor', task: 'Clean up.' } }] }] : []),
        ...(scenario === 'separate turns' ? [{ calls: [first] }, { calls: [second] }] : [{ calls: [first, second] }]),
        'Done.', 'Finished.',
      ] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      const output = path.join(workspaceOf(fixture, 'a'), 'executed');
      for (const call of [first, second]) {
        const item = await nextWait(fixture);
        expect(item.detail.command).toBe(call.input.command);
        expect(item.detail).not.toHaveProperty('inputDigest');
        const printed = existsSync(output) ? readFileSync(output, 'utf8') : '';
        expect(printed).not.toContain(call === first ? 'first' : 'second');
        if (!expert && call === second) expect(printed).toBe('first\n');
        fixture.service.decideApproval({ approvalId: item.id, revision: item.revision, allow: true, deviceId: 'laptop' });
      }
      await until(fixture, stateIs(fixture, 'a', 'finished', 'waiting', 'failed'));
      expect(runOf(fixture, 'a').state).toBe('finished');
      expect(readFileSync(output, 'utf8').trim().split('\n').sort()).toEqual(['first', 'second']);
      const history = fixture.model.calls.at(expert ? -2 : -1)!.messages;
      const ids = history.flatMap(m => m.tool_calls ?? []).map(call => call.id);
      expect(new Set(ids).size).toBe(2);
      expect(ids).toEqual(fixture.store.db.prepare("SELECT tool_use_id FROM approvals ORDER BY json_extract(detail, '$.command')").all().map(r => r.tool_use_id));
      for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{1,40}$/);
      expect(history.filter(m => m.role === 'tool')).toMatchObject([
        { tool_call_id: ids[0], content: expect.stringContaining('first') },
        { tool_call_id: ids[1], content: expect.stringContaining('second') },
      ]);
    }, 60_000);

    it('asks both questions with a repeated provider id', async () => {
      const ask = (question: string) => ({ calls: [{ id: 'call_0', name: 'ask_user_question',
        input: { questions: [{ header: 'Scope', question, multiSelect: false, options: [{ label: 'reports' }, { label: 'drafts' }] }] } }] });
      const fixture = await open({ answer: script({ TASK_A: [ask('Source?'), ask('Destination?'), 'Done.'] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      for (const [question, answer] of [['Source?', 'reports'], ['Destination?', 'drafts']]) {
        const item = await nextWait(fixture);
        expect(item.summary).toBe(question);
        fixture.service.answerQuestion({ questionId: item.id, revision: item.revision, answer, deviceId: 'laptop' });
      }
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      expect(fixture.model.calls[2].messages.filter(m => m.role === 'tool').map(m => m.content))
        .toEqual([expect.stringContaining('reports'), expect.stringContaining('drafts')]);
    }, 60_000);

    it('recovers independent external operations with a repeated provider id across conversations', async () => {
      const fetch = (name: string) => ({ calls: [{ id: 'call_0', name: 'http_fetch', input: { url: PAGE_URL + '/' + name, extract: 'raw' } }] });
      const held = heldAnswer();
      const fixture = await open({ answer: script({ TASK_A: [fetch('a'), 'Done.'], TASK_B: [fetch('b'), 'Done.'] }),
        page: url => url.endsWith('/a') ? 'RESULT_A' : held.promise.then(String) });
      for (const id of ['a', 'b']) {
        fixture.createConversation(id);
        fixture.service.enqueue({ conversationId: id, source: 'user', message: 'TASK_' + id.toUpperCase(), hidden: false });
        await until(fixture, () => stateIs(fixture, id, 'finished', 'failed')() || fixture.model.pages.length === 2);
      }
      await fixture.service.halt();
      held.release('RESULT_B');
      const ops = fixture.store.db.prepare('SELECT * FROM external_ops ORDER BY rowid').all();
      expect(ops).toMatchObject([{ conversation_id: 'a', state: 'completed' }, { conversation_id: 'b', state: 'started' }]);
      expect(ops[0].tool_use_id).not.toBe(ops[1].tool_use_id);
      completeOperation(fixture.store, { runId: String(ops[1].run_id), opId: String(ops[1].id), result: 'RESULT_B' });
      await fixture.restart();
      await until(fixture, stateIs(fixture, 'b', 'finished'));
      expect(toolResults(fixture.model.calls[1]).http_fetch).toContain('RESULT_A');
      expect(toolResults(fixture.model.calls[3]).http_fetch).toContain('RESULT_B');
      expect(fixture.model.pages).toHaveLength(2);
    }, 60_000);

    it('resumes an approved run in resume mode and runs the command once; a second device deciding the same approval is told it was handled', async () => {
      const fixture = await open({ answer: script({ TASK_A: [{ calls: [WRITE('NOTE_MARKER')] }, { calls: [RM] }, 'Removed.'] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, stateIs(fixture, 'a', 'waiting'));
      const [item] = pendingItems(fixture.store, runOf(fixture, 'a').id);
      expect(runStates(fixture.published, 'a').at(-1)).toMatchObject({
        state: 'waiting', waitingFor: 'approval', pending: { id: item.id, revision: 0, detail: { command: 'rm -f note.txt', summary: 'rm -f note.txt' } },
      });
      expect(existsSync(path.join(workspaceOf(fixture, 'a'), 'note.txt'))).toBe(true);

      fixture.service.decideApproval({ approvalId: item.id, revision: 0, allow: true, deviceId: 'laptop' });
      expect(() => fixture.service.decideApproval({ approvalId: item.id, revision: 0, allow: false, deviceId: 'desktop' }))
        .toThrow(expect.objectContaining({ code: RpcErrorCode.alreadyHandled }));
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      expect(existsSync(path.join(workspaceOf(fixture, 'a'), 'note.txt'))).toBe(false);
      // Three model requests: the resumed attempt did not repeat the write or its request.
      expect(fixture.model.calls).toHaveLength(3);
      expect(toolResults(fixture.model.calls[2]).run_command).toBeDefined();
      expect(runsOf(fixture.store, 'a')).toHaveLength(1);
      expect(existsSync(fixture.runState('a'))).toBe(false);
    }, 60_000);

    it.each([false, true])('gives the answer to the resumed run (restart after answer: %s)', async restart => {
      const question = { questions: [{ header: 'Scope', question: 'Which folder?', multiSelect: false, options: [{ label: 'reports' }, { label: 'drafts' }] }] };
      const fixture = await open({ answer: script({ TASK_A: [{ calls: [{ id: 'call-ask', name: 'ask_user_question', input: question }] }, 'Answered.'] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, stateIs(fixture, 'a', 'waiting'));
      const [item] = pendingItems(fixture.store, runOf(fixture, 'a').id);
      expect(item).toMatchObject({ kind: 'question', summary: 'Which folder?' });
      fixture.service.answerQuestion({ questionId: item.id, revision: 0, answer: 'reports', deviceId: 'laptop' });
      if (restart) {
        await until(fixture, stateIs(fixture, 'a', 'running'));
        await fixture.restart();
      }
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      expect(toolResults(fixture.model.calls[1]).ask_user_question).toContain('reports');
      expect(fixture.store.db.prepare('SELECT state FROM questions').all()).toEqual([{ state: 'answered' }]);
    }, 60_000);

    it('goes on after a question that was closed and one answered in the message field, and saves the answer with its step', async () => {
      const ask = (id: string) => ({ calls: [{ id, name: 'ask_user_question', input: {
        questions: [{ header: 'Scope', question: 'Which folder?', multiSelect: false, options: [{ label: 'reports' }, { label: 'drafts' }] }],
      } }] });
      const fixture = await open({ answer: script({ TASK_A: [ask('call-closed'), ask('call-written'), 'Done.'] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      const answers = [null, { chatReply: 'Use both' }];
      for (const [index, answer] of answers.entries()) {
        await until(fixture, () => pendingItems(fixture.store, runOf(fixture, 'a').id).length === 1 && fixture.model.calls.length === index + 1);
        const [item] = pendingItems(fixture.store, runOf(fixture, 'a').id);
        fixture.service.answerQuestion({ questionId: item.id, revision: 0, answer, deviceId: 'laptop' });
      }
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      const told = JSON.stringify(fixture.model.calls[2].messages);
      expect(told).toContain('Use both');
      expect(told).toContain('did not answer');
      const saved = readFileSync(path.join(fixture.store.dataDir, 'conversations', 'a', 'messages.jsonl'), 'utf8');
      expect(saved).toContain('"userQuestionAnswers":{"answers":[],"chatReply":"Use both"}');
    }, 60_000);

    it('ends a waiting run that the person stops, removes its continuation state and keeps the files it made', async () => {
      const fixture = await open({ answer: script({ TASK_A: [{ calls: [WRITE('KEPT_MARKER')] }, { calls: [RM] }] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, stateIs(fixture, 'a', 'waiting'));
      expect(existsSync(fixture.runState('a'))).toBe(true);
      fixture.service.stopConversation('a');
      // The stop is in SQLite when the call returns; the files and the event follow.
      expect(runOf(fixture, 'a').state).toBe('stopped');
      await until(fixture, () => runStates(fixture.published, 'a').at(-1)?.state === 'stopped');
      expect(existsSync(fixture.runState('a'))).toBe(false);
      expect(pendingItems(fixture.store, runOf(fixture, 'a').id)).toEqual([]);
      expect(await fs.readFile(path.join(workspaceOf(fixture, 'a'), 'note.txt'), 'utf8')).toBe('KEPT_MARKER');
      expect(runStates(fixture.published, 'a').at(-1)).toEqual({ conversationId: 'a', runId: runOf(fixture, 'a').id, state: 'stopped' });
    }, 60_000);

    it('stops a running run at its next step boundary and keeps the file it already wrote', async () => {
      const held = heldAnswer();
      const fixture = await open({ answer: script({ TASK_A: [{ calls: [WRITE('STEP_ONE')] }, () => held.promise] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 2);
      fixture.service.stopConversation('a');
      held.release('Too late.');
      await until(fixture, () => endPublished(fixture, 'a', 'stopped'));
      expect(existsSync(fixture.runState('a'))).toBe(false);
      expect(await fs.readFile(path.join(workspaceOf(fixture, 'a'), 'note.txt'), 'utf8')).toBe('STEP_ONE');
    }, 60_000);

    it('stops the run of a conversation a computer takes back at its step boundary, and takes the mirror of the computer only after the worker stopped', async () => {
      const held = heldAnswer();
      const fixture = await open({ answer: script({ TASK_A: [{ calls: [WRITE('ONE')] }, () => held.promise, 'Not reached.'] }) });
      const router = new MethodRouter();
      registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
      registerMirrorMethods(router, fixture.store, fixture.events);
      const desk = await openFileSession(fixture.store, { router });
      try {
        fixture.createConversation('a');
        fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
        await until(fixture, () => fixture.model.calls.length === 2);
        const ledger = path.join(fixture.store.dataDir, 'conversations', 'a', 'messages.jsonl');
        const lines = () => readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as { id: string; content?: unknown });
        const written = lines().length;
        // The server is restored from a backup; this computer continued the conversation after it.
        setSetting(fixture.store, 'dataEpoch', 'restored');
        await desk.reconnect();
        expect(await desk.client.call('handoff.reclaim', reclaim(fixture, 'a'))).toMatchObject({ place: 'taken' });
        const desk1 = { id: 'desk-1', role: 'user' as const, content: 'Written on the computer', timestamp: 9 };
        const mirror = () => desk.client.call('conversations.mirror', { id: 'a', index: { version: 1, entries: { a: { id: 'a', title: 'Report', createdAt: 1, updatedAt: Date.now() } } },
          ledgerFromLine: 0, lines: [desk1], checkpoint: null, clientRequestId: newRequestId() });
        await expect(mirror()).rejects.toMatchObject({ code: RpcErrorCode.requestConflict, message: expect.stringContaining('did not finish') });
        // The worker finishes its step and writes it into the conversation after the reclaim.
        held.release({ calls: [WRITE('TWO')] });
        await until(fixture, stateIs(fixture, 'a', 'stopped', 'failed', 'finished', 'stoppedForHandoff'));
        expect(runOf(fixture, 'a')).toMatchObject({ state: 'stopped', error: 'restoredElsewhere' });
        expect(lines().length).toBeGreaterThan(written);
        expect(await mirror()).toEqual({ ok: true });
        expect(lines()).toEqual([desk1]);
      } finally { await desk.close(); }
    }, 60_000);

    it('aborts the worker of a run a computer takes back 10 seconds after the stop, and ends its process 10 seconds later', async () => {
      const requests: string[] = [];
      let kills = 0;
      const spawn = workerProcess.spawnWorker;
      // A worker that takes neither the stop at its step boundary nor the abort.
      using workers = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(launch => {
        const worker = spawn(launch);
        return { ...worker,
          request: ((method, params) => {
            requests.push(method);
            return method === 'worker.stopAtStepBoundary' || method === 'worker.abort' ? Promise.resolve({ ok: true }) : worker.request(method, params);
          }) as typeof worker.request,
          kill: () => { kills++; return worker.kill(); } };
      });
      const held = heldAnswer();
      const fixture = await open({ answer: script({ TASK_A: [() => held.promise] }) });
      const router = new MethodRouter();
      registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
      const desk = await openFileSession(fixture.store, { router });
      try {
        fixture.createConversation('a');
        fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
        await until(fixture, () => fixture.model.calls.length === 1);
        expect(workers).toHaveBeenCalledTimes(1);
        setSetting(fixture.store, 'dataEpoch', 'restored');
        await desk.reconnect();
        expect(await desk.client.call('handoff.reclaim', reclaim(fixture, 'a'))).toMatchObject({ place: 'taken' });
        const stops = () => requests.filter(method => method === 'worker.stopAtStepBoundary' || method === 'worker.abort');
        await vi.advanceTimersByTimeAsync(0);
        expect(stops()).toEqual(['worker.stopAtStepBoundary']);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(stops()).toEqual(['worker.stopAtStepBoundary']);
        await vi.advanceTimersByTimeAsync(1);
        expect(stops()).toEqual(['worker.stopAtStepBoundary', 'worker.abort']);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(kills).toBe(0);
        await vi.advanceTimersByTimeAsync(1);
        expect(kills).toBe(1);
        await until(fixture, stateIs(fixture, 'a', 'stopped', 'failed', 'finished'));
        expect(runOf(fixture, 'a')).toMatchObject({ state: 'stopped', error: 'restoredElsewhere' });
      } finally {
        held.release('Too late.');
        await desk.close();
      }
    }, 60_000);

    it.each([
      ['while the model answers', false],
      ['with an external operation in flight', true],
    ])('ends as stopped the run of a conversation a computer took back whose worker dies while it stops, %s', async (_, external) => {
      const spawn = workerProcess.spawnWorker;
      // The worker's process ends when the reclaim asks it to stop.
      using workers = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(launch => {
        const worker = spawn(launch);
        return { ...worker,
          request: ((method, params) => {
            if (method !== 'worker.stopAtStepBoundary') return worker.request(method, params);
            return worker.kill().then(() => ({ ok: true }));
          }) as typeof worker.request };
      });
      const held = heldAnswer();
      const pageBody = heldAnswer();
      const fixture = await open(external
        ? { answer: script({ TASK_A: [{ calls: [{ id: 'call-fetch', name: 'http_fetch', input: { url: `${PAGE_URL}/orders`, extract: 'raw' } }] }, 'Done.'] }),
          page: () => pageBody.promise.then(String) }
        : { answer: script({ TASK_A: [() => held.promise] }) });
      const router = new MethodRouter();
      registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
      const desk = await openFileSession(fixture.store, { router });
      try {
        fixture.createConversation('a');
        fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
        await until(fixture, () => external ? fixture.model.pages.length === 1 : fixture.model.calls.length === 1);
        expect(workers).toHaveBeenCalledTimes(1);
        setSetting(fixture.store, 'dataEpoch', 'restored');
        await desk.reconnect();
        expect(await desk.client.call('handoff.reclaim', reclaim(fixture, 'a'))).toMatchObject({ place: 'taken' });
        await until(fixture, stateIs(fixture, 'a', 'stopped', 'failed', 'finished', 'waiting'));
        expect(runOf(fixture, 'a')).toMatchObject({ state: 'stopped', error: 'restoredElsewhere' });
        expect(pendingItems(fixture.store, runOf(fixture, 'a').id)).toEqual([]);
      } finally {
        held.release('Too late.');
        pageBody.release('PAGE_BODY_MARKER');
        await desk.close();
      }
    }, 60_000);

    /** A restored backup shows the conversation on a computer, where its mirror made it without run settings, and that computer is removed. */
    function releaseConversation(fixture: RunFixture): void {
      const { deviceId } = registerDevice(fixture.store, { publicKey: 'removed-key', name: 'Removed', type: 'desktop', appVersion: '1', protocolVersion: 2 });
      fixture.store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,status,created_at,updated_at)
        VALUES('a','Notes','device','epoch-of-the-backup',?,'finished',1,2)`).run(deviceId);
      removeDevices(fixture.store, [deviceId]);
    }

    it('runs a conversation that went to the cloud with the removal of its computer with the synced permission mode and model', async () => {
      const fixture = await open({ answer: script({ TASK_A: ['Done.'] }) });
      const router = new MethodRouter();
      registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
      registerTaskMethods(router, createTasks(fixture.store, () => fixture.service));
      const desk = await openFileSession(fixture.store, { router });
      try {
        releaseConversation(fixture);
        await desk.client.call('tasks.send', sendParams('a', 'TASK_A'));
        await until(fixture, stateIs(fixture, 'a', 'finished', 'failed', 'stopped'));
        expect(runOf(fixture, 'a')).toMatchObject({ state: 'finished', error: null });
        expect(fixture.model.calls).toHaveLength(1);
        expect(fixture.store.db.prepare("SELECT permission_mode,model FROM conversations WHERE id='a'").get())
          .toEqual({ permission_mode: 'standard', model: JSON.stringify({ providerId: 'test-provider', modelId: 'test-model' }) });
      } finally { await desk.close(); }
    }, 60_000);

    it('refuses tasks.send with noModelConfigured when a released conversation and synced settings have no model', async () => {
      const fixture = await open({
        answer: script({ TASK_A: ['Done.'] }),
        settings: synced => ({ ...synced, settings: { ...synced.settings, activeModel: { providerId: '', modelId: '' } } }),
      });
      const router = new MethodRouter();
      registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
      registerTaskMethods(router, createTasks(fixture.store, () => fixture.service));
      const desk = await openFileSession(fixture.store, { router });
      try {
        releaseConversation(fixture);
        await expect(desk.client.call('tasks.send', sendParams('a', 'TASK_A')))
          .rejects.toMatchObject({ code: RpcErrorCode.noModelConfigured });
        expect(fixture.store.db.prepare("SELECT location,location_epoch,model FROM conversations WHERE id='a'").get())
          .toEqual({ location: 'cloud', location_epoch: 'epoch-of-the-backup', model: null });
        expect(fixture.store.db.prepare("SELECT count(*) AS count FROM runs WHERE conversation_id='a'").get()).toEqual({ count: 0 });
      } finally { await desk.close(); }
    }, 60_000);

    it('ends the command a stopped run waits for, and the run ends at once', async () => {
      const fixture = await open({ answer: script({
        TASK_A: [{ calls: [{ id: 'call-long', name: 'run_command', input: { command: 'touch started; sleep 6053', timeout: 300 } }] }, 'Not reached.'],
      }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      const started = path.join(workspaceOf(fixture, 'a'), 'started');
      while (!existsSync(started)) await new Promise(resolve => setImmediate(resolve));
      const stopped = Date.now();
      fixture.service.stopConversation('a');
      // The clock stands still, so nothing here is the end of a worker that did not exit in time.
      await until(fixture, stateIs(fixture, 'a', 'stopped'));
      expect(fixture.store.db.prepare('SELECT ended_at FROM runs WHERE id = ?').get(runOf(fixture, 'a').id)).toEqual({ ended_at: stopped });
      expect(fixture.model.calls).toHaveLength(1);
      expect(execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).split('\n').map(line => line.trim())).not.toContain('sleep 6053');
    }, 60_000);

    it('ends the worker of a stopped run that has not exited 10 s after the stop, and the run ends as stopped', async () => {
      const held = heldAnswer();
      const fixture = await open({ answer: script({ TASK_A: [{ calls: [WRITE('STEP_ONE')] }, () => held.promise] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 2);
      // The worker hangs: it neither answers the stop nor exits.
      const [worker] = execFileSync('pgrep', ['-P', String(process.pid), '-f', workerPath], { encoding: 'utf8' }).trim().split('\n').map(Number);
      process.kill(worker, 'SIGSTOP');
      fixture.service.stopConversation('a');
      await vi.advanceTimersByTimeAsync(STOP_EXIT_MS - 1);
      expect(runOf(fixture, 'a').state).toBe('running');
      await vi.advanceTimersByTimeAsync(1);
      await until(fixture, stateIs(fixture, 'a', 'stopped'));
      expect(fixture.store.db.prepare('SELECT ended_at FROM runs WHERE id = ?').get(runOf(fixture, 'a').id))
        .toEqual({ ended_at: START.getTime() + STOP_EXIT_MS });
      held.release('Too late.');
    }, 60_000);

    it('notifies on entering the wait and again after two hours, never refuses by time, and keeps the reminder time across a restart at one hour', async () => {
      const fixture = await open({ answer: script({ TASK_A: [{ calls: [RM] }, 'Removed.'] }) });
      fixture.createConversation('a', 'Clean build');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, stateIs(fixture, 'a', 'waiting'));
      const entered = Date.now();
      expect(notifications(fixture, 'a')).toEqual([{ kind: 'action', target: 'desktopEvent', state: 'sent', created_at: entered }]);
      const notice = fixture.published.find((event) => event.type === 'notification');
      expect(notice?.payload).toMatchObject({ kind: 'action', text: 'Waiting for your approval: rm -f note.txt' });

      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      await fixture.restart();
      await vi.advanceTimersByTimeAsync(60 * MINUTE - 1);
      expect(notifications(fixture, 'a')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(notifications(fixture, 'a').map((row) => row.created_at)).toEqual([entered, entered + REMINDER_DELAY_MS]);

      await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
      expect(notifications(fixture, 'a')).toHaveLength(2);
      expect(runOf(fixture, 'a').state).toBe('waiting');
      const [item] = pendingItems(fixture.store, runOf(fixture, 'a').id);
      fixture.service.decideApproval({ approvalId: item.id, revision: 0, allow: true, deviceId: 'laptop' });
      await until(fixture, () => endPublished(fixture, 'a', 'finished'));
      expect(notifications(fixture, 'a').map((row) => row.kind)).toEqual(['action', 'action', 'done']);
    }, 60_000);
  });

  describe('memory reclaim', () => {
    it('on 2 cores 4 GB stops the environment paused longest before the next run, and the reclaimed run resumes with its files', async () => {
      const fixture = await open({
        environmentMemory: GIB,
        answer: script({ TASK_A: [{ calls: [WRITE('LAYER_MARKER')] }, { calls: [RM] }, 'A done.'], TASK_B: ['B done.'] }),
      });
      fixture.createConversation('a');
      fixture.createConversation('b');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, stateIs(fixture, 'a', 'waiting'));
      expect(runOf(fixture, 'a').env_state).toBe('paused');
      fixture.service.enqueue({ conversationId: 'b', source: 'user', message: 'TASK_B', hidden: false });
      await until(fixture, stateIs(fixture, 'b', 'finished'));
      expect(fixture.env.log).toContain('reclaim:a');
      expect(fixture.env.log.indexOf('reclaim:a')).toBeLessThan(fixture.env.log.indexOf('create:b'));
      expect(runOf(fixture, 'a').env_state).toBe('reclaimed');

      const [item] = pendingItems(fixture.store, runOf(fixture, 'a').id);
      fixture.service.decideApproval({ approvalId: item.id, revision: 0, allow: false, deviceId: 'laptop' });
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      await expectEnvironmentRemoved(fixture, 'a');
      expect(fixture.env.log.filter(entry => entry === 'create:a')).toHaveLength(2);
      expect(await fs.readFile(path.join(workspaceOf(fixture, 'a'), 'note.txt'), 'utf8')).toBe('LAYER_MARKER');
    }, 60_000);

    it('reclaims paused environments before admitting the next queued run', async () => {
      const fixture = await open({
        cpus: 4, totalMemoryBytes: 4 * GIB, environmentMemory: GIB,
        answer: script({ TASK_A: [{ calls: [RM] }], TASK_B: [{ calls: [RM] }], TASK_C: ['C done.'] }),
      });
      fixture.store.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('concurrency', '2', 0)").run();
      for (const id of ['a', 'b', 'c']) fixture.createConversation(id);
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      fixture.service.enqueue({ conversationId: 'b', source: 'user', message: 'TASK_B', hidden: false });
      await until(fixture, () => stateIs(fixture, 'a', 'waiting')() && stateIs(fixture, 'b', 'waiting')());
      fixture.service.enqueue({ conversationId: 'c', source: 'user', message: 'TASK_C', hidden: false });
      await until(fixture, stateIs(fixture, 'c', 'finished'));
      expect(fixture.env.log.filter((entry) => entry.startsWith('reclaim:')).sort()).toEqual(['reclaim:a', 'reclaim:b']);
    }, 60_000);
  });

  describe('restart', () => {
    it('sends the model request that a restart cut off again', async () => {
      const held = heldAnswer();
      const resumed = heldAnswer();
      const fixture = await open({ answer: script({ TASK_A: [{ calls: [WRITE('BEFORE_RESTART')] }, () => held.promise, () => resumed.promise] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 2 || stateIs(fixture, 'a', 'failed', 'waiting')());
      expect(runOf(fixture, 'a')).toMatchObject({ state: 'running', error: null });
      const before = fixture.events.viewers.join('a');
      const first = await before.snapshot;
      expect(first?.runId).toBe(runOf(fixture, 'a').id);
      before.leave();
      await fixture.restart();
      await until(fixture, () => fixture.model.calls.length === 3 || stateIs(fixture, 'a', 'failed', 'waiting')());
      expect(runOf(fixture, 'a')).toMatchObject({ state: 'running' });
      const after = fixture.events.viewers.join('a');
      const next = await after.snapshot;
      expect(next?.runId).toBe(first?.runId);
      expect(next?.attemptId).not.toBe(first?.attemptId);
      expect(next?.number).toBe(0);
      after.leave();
      resumed.release('Done after restart.');
      await until(fixture, stateIs(fixture, 'a', 'finished', 'failed'));
      expect(runOf(fixture, 'a')).toMatchObject({ state: 'finished' });
      expect(fixture.model.calls).toHaveLength(3);
      expect(toolResults(fixture.model.calls[2]).write_file).toBeDefined();
      expect(runsOf(fixture.store, 'a')).toHaveLength(1);
    }, 60_000);

    it('ends a scheduled run and restarts after the only synced settings were removed during the run', async () => {
      const first = heldAnswer();
      let synced = true;
      const fixture = await open({ answer: () => first.promise, settings: value => synced ? value : undefined });
      fixture.createConversation('weekly', 'Weekly report');
      fixture.service.enqueue({ conversationId: 'weekly', source: 'schedule', message: 'Send the weekly report', hidden: false,
        runPermissionCeiling: fixture.service.scheduledPermissionCeiling() });
      await until(fixture, () => fixture.model.calls.length === 1);
      synced = false;
      first.release('Finished');
      await until(fixture, () => endPublished(fixture, 'weekly', 'finished'));
      expect(fixture.published.filter(event => event.type === 'notification').map(event => event.payload))
        .toEqual([expect.objectContaining({ kind: 'scheduleDone', text: 'Task finished: Weekly report' })]);
      await fixture.restart();
      expect(runOf(fixture, 'weekly').state).toBe('finished');
    }, 60_000);

    it('ends a run whose recovery fails as failed and recovers the other runs', async () => {
      const held = heldAnswer();
      const fixture = await open({ cpus: 4, totalMemoryBytes: 9 * GIB,
        answer: script({ TASK_A: [() => held.promise, 'A done.'], TASK_B: [{ calls: [WRITE('B')] }, () => held.promise, 'B done.'] }) });
      for (const id of ['a', 'b']) fixture.createConversation(id);
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      fixture.service.enqueue({ conversationId: 'b', source: 'user', message: 'TASK_B', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 3);
      await fixture.service.halt();
      // The state file of b's run is gone while SQLite still names its revision.
      await fs.rm(fixture.runState('b'));
      held.release('Done.');
      await fixture.restart();
      await until(fixture, () => stateIs(fixture, 'a', 'finished')() && endPublished(fixture, 'b', 'failed'));
      expect(runOf(fixture, 'b').error).toContain('no state file');
      expect(runStates(fixture.published, 'b').at(-1)).toEqual({ conversationId: 'b', runId: runOf(fixture, 'b').id, inputId: runOf(fixture, 'b').id, state: 'failed' });
    }, 60_000);

    // What a power cut leaves of a start file that was being written, and one of another shape.
    const unreadable = [
      ['cut off', (file: string) => fs.writeFile(file, ''), 'Unexpected end of JSON input'],
      ['of another shape', (file: string) => fs.writeFile(file, JSON.stringify({ message: 5, hidden: false })), 'The start file does not match its schema'],
    ] as const;
    it.each((['schedule', 'user'] as const).flatMap(source => unreadable.map(([kind, change, error]) => [source, kind, change, error] as const)))(
      'starts and ends a %s run whose start file a restart finds %s as failed, with its end notice', async (source, _kind, change, error) => {
        const held = heldAnswer();
        const fixture = await open({ answer: script({ TASK: [{ calls: [WRITE('B')] }, () => held.promise, 'Done.'] }) });
        fixture.createConversation('weekly', 'Weekly report');
        fixture.service.enqueue({ conversationId: 'weekly', source, message: 'TASK', hidden: false,
          ...(source === 'schedule' ? { runPermissionCeiling: fixture.service.scheduledPermissionCeiling() } : {}) });
        await until(fixture, () => fixture.model.calls.length === 2);
        await fixture.service.halt();
        held.release('Done.');
        await change(path.join(fixture.store.dataDir, 'conversations', 'weekly', 'runs', `${runOf(fixture, 'weekly').id}.json`));
        await fixture.restart();
        const notices = () => fixture.published.filter(event => event.type === 'notification').map(event => event.payload);
        await until(fixture, () => stateIs(fixture, 'weekly', 'failed')() && notices().length > 0);
        expect(runOf(fixture, 'weekly').error).toContain(error);
        expect(notices()).toEqual([expect.objectContaining({ kind: 'failed', text: expect.stringContaining('Weekly report') })]);
      }, 60_000);

    it('ends the daemon when reading a start file fails for another reason, and leaves the run to the next start', async () => {
      const held = heldAnswer();
      const fixture = await open({ answer: script({ TASK: [{ calls: [WRITE('B')] }, () => held.promise, 'Done.'] }) });
      fixture.createConversation('weekly', 'Weekly report');
      fixture.service.enqueue({ conversationId: 'weekly', source: 'user', message: 'TASK', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 2);
      await fixture.service.halt();
      held.release('Done.');
      storageFault.readTarget = path.join(fixture.store.dataDir, 'conversations', 'weekly', 'runs', `${runOf(fixture, 'weekly').id}.json`);
      await expect(fixture.restart()).rejects.toMatchObject({ name: 'StorageFailure', cause: { code: 'EMFILE' } });
      expect(runOf(fixture, 'weekly')).toMatchObject({ state: 'queued', error: null });
      expect(await fs.readFile(storageFault.readTarget, 'utf8')).toContain('TASK');
      expect(fixture.published.filter(event => event.type === 'notification')).toEqual([]);
    }, 60_000);

    it('ends a schedule run that finds no synced settings when its turn comes, without ever running it', async () => {
      const fixture = await open({ answer: script({}), settings: () => undefined });
      fixture.createConversation('weekly', 'Weekly report');
      const unhandled = await endedDuring(async () => {
        fixture.service.enqueue({ conversationId: 'weekly', source: 'schedule', message: 'Send the weekly report', hidden: false,
          runPermissionCeiling: fixture.service.scheduledPermissionCeiling() });
        // The terminal event is published once the run's end work finishes, after the row commits.
        await until(fixture, () => runStates(fixture.published, 'weekly').some(state => state.state === 'failed'));
      });
      expect(unhandled).toEqual([]);
      expect(fixture.store.db.prepare('SELECT state,error,started_at,end_texts FROM runs WHERE id = ?').get(runOf(fixture, 'weekly').id))
        .toEqual({ state: 'failed', error: 'settingsNotSynced', started_at: null, end_texts: null });
      expect(runStates(fixture.published, 'weekly').map(state => state.state)).toEqual(['queued', 'failed']);
      expect(fixture.published.filter(event => event.type === 'notification')).toEqual([]);
      expect(fixture.model.calls).toEqual([]);
    }, 60_000);

    it('ends as failed, at the restart, a schedule run a previous daemon left running with no texts recorded', async () => {
      const fixture = await open({ answer: script({}) });
      fixture.createConversation('weekly', 'Weekly report');
      await fixture.service.halt();
      fixture.store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,started_at,state_revision) VALUES('left','weekly','schedule','running',1,3)").run();
      const runs = path.join(fixture.store.dataDir, 'conversations', 'weekly', 'runs');
      await fs.mkdir(runs, { recursive: true });
      await fs.writeFile(path.join(runs, 'left.json'), JSON.stringify({ message: 'Send the weekly report', hidden: false }));
      const unhandled = await endedDuring(async () => {
        await fixture.restart();
        await until(fixture, () => endPublished(fixture, 'weekly', 'failed'));
      });
      expect(unhandled).toEqual([]);
      expect(fixture.store.db.prepare("SELECT state,error FROM runs WHERE id='left'").get()).toEqual({ state: 'failed', error: 'settingsNotSynced' });
      expect(fixture.published.filter(event => event.type === 'notification')).toEqual([]);
    }, 60_000);

    it('writes "the server restarted, the command was interrupted" for a command that was running and goes on', async () => {
      const fixture = await open({ answer: script({ TASK_A: [{ calls: [{ id: 'call-sleep', name: 'run_command', input: { command: 'sleep 30' } }] }, 'Noted.'] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.env.environments.get('a')?.processes.size === 1);
      await fixture.restart();
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      expect(toolResults(fixture.model.calls[1]).run_command).toContain('The server restarted and this command was interrupted.');
      await expectEnvironmentRemoved(fixture, 'a');
    }, 60_000);

    it('makes the restart decision with no synced settings in the language its attempt started with', async () => {
      let synced = true;
      const fixture = await open({ settings: value => synced ? value : undefined,
        answer: script({ TASK_A: [{ calls: [{ id: 'call-sleep', name: 'run_command', input: { command: 'sleep 30' } }] }, 'Noted.'] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.env.environments.get('a')?.processes.size === 1);
      synced = false;
      await fixture.restart();
      // The decision is written and the run waits in the queue for settings to continue with.
      await until(fixture, stateIs(fixture, 'a', 'queued'));
      expect(JSON.stringify(JSON.parse(await fs.readFile(fixture.runState('a'), 'utf8'))))
        .toContain('The server restarted and this command was interrupted.');
      synced = true;
      fixture.service.settingsSynced();
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      expect(toolResults(fixture.model.calls[1]).run_command).toContain('The server restarted and this command was interrupted.');
      await expectEnvironmentRemoved(fixture, 'a');
    }, 60_000);

    it('reads a background command that a restart cut off as interrupted', async () => {
      const held = heldAnswer();
      const opened: { fixture?: RunFixture } = {};
      const jobId = () => /Background command id: (\S+)/.exec(toolResults(opened.fixture!.model.calls[1]).run_command)![1];
      const fixture = opened.fixture = await open({ answer: script({ TASK_A: [
        { calls: [{ id: 'call-bg', name: 'run_command', input: { command: 'echo BG_MARKER; sleep 30', background: true } }] },
        () => held.promise,
        () => ({ calls: [{ id: 'call-read', name: 'background_command_output', input: { id: jobId() } }] }),
        'Done.',
      ] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 2);
      expect(jobId()).toMatch(/^bg-/);
      await fixture.restart();
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      expect(toolResults(fixture.model.calls[3]).background_command_output).toContain('The server interrupted this command.');
      await expectEnvironmentRemoved(fixture, 'a');
    }, 60_000);

    describe('an external operation that started before the restart', () => {
      /** A run whose web request is held open by the page server until the test releases it. */
      async function heldFetch() {
        const pageBody = heldAnswer();
        const pageUrl = PAGE_URL;
        const fixture = await open({
          answer: script({ TASK_A: [{ calls: [{ id: 'call-fetch', name: 'http_fetch', input: { url: `${pageUrl}/orders`, extract: 'raw' } }] }, 'Done.'] }),
          page: () => pageBody.promise.then((answer) => String(answer)),
        });
        fixture.createConversation('a', 'Orders');
        fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
        await until(fixture, () => fixture.model.pages.length === 1);
        return { fixture, pageBody, pageUrl };
      }

      it('uses the stored result of an operation completed before the restart and does not run it again', async () => {
        const { fixture, pageBody } = await heldFetch();
        await fixture.service.halt();
        // The daemon recorded the completion and stopped before the worker saved the step.
        const op = fixture.store.db.prepare("SELECT id, run_id FROM external_ops WHERE run_id = ?").get(runOf(fixture, 'a').id) as { id: string; run_id: string };
        completeOperation(fixture.store, { runId: op.run_id, opId: op.id, result: 'STORED_RESULT_MARKER' });
        pageBody.release('PAGE_BODY_MARKER');
        await fixture.restart();
        await until(fixture, stateIs(fixture, 'a', 'finished'));
        expect(toolResults(fixture.model.calls[1]).http_fetch).toContain('STORED_RESULT_MARKER');
        expect(fixture.model.pages).toHaveLength(1);
      }, 60_000);

      it.each(['completed', 'retry', 'stop'] as const)('waits for the person and settles it with %s', async (choice) => {
        const { fixture, pageBody, pageUrl } = await heldFetch();
        await fixture.restart();
        await until(fixture, stateIs(fixture, 'a', 'waiting'));
        const [item] = pendingItems(fixture.store, runOf(fixture, 'a').id);
        expect(item).toMatchObject({ kind: 'outcome', summary: `GET ${pageUrl}/orders` });
        expect(notifications(fixture, 'a').map((row) => row.kind)).toEqual(['action']);
        pageBody.release('PAGE_BODY_MARKER');

        fixture.service.resolveOutcome({ opId: item.id, revision: item.revision, choice });
        if (choice === 'stop') {
          expect(runOf(fixture, 'a').state).toBe('stopped');
          await until(fixture, () => runStates(fixture.published, 'a').at(-1)?.state === 'stopped');
          expect(existsSync(fixture.runState('a'))).toBe(false);
          return;
        }
        await until(fixture, stateIs(fixture, 'a', 'finished'));
        const result = toolResults(fixture.model.calls[1]).http_fetch;
        if (choice === 'completed') {
          expect(result).toContain('The user confirmed that this step was completed.');
          expect(fixture.model.pages).toHaveLength(1);
        } else {
          expect(result).toContain('PAGE_BODY_MARKER');
          expect(fixture.model.pages).toHaveLength(2);
        }
      }, 60_000);
    });
  });

  describe('a web request whose answer never arrived', () => {
    it('waits for the person instead of sending it again, and goes on with what the person says', async () => {
      let answered = false;
      const fixture = await open({
        answer: script({ TASK_A: [{ calls: [{ id: 'call-pay', name: 'http_fetch', input: { url: `${PAGE_URL}/pay`, extract: 'raw' } }] }, 'Done.'] }),
        page: () => {
          if (answered) return 'SECOND_PAGE_MARKER';
          answered = true;
          return null;
        },
      });
      fixture.createConversation('a', 'Payment');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, stateIs(fixture, 'a', 'waiting'));
      const [item] = pendingItems(fixture.store, runOf(fixture, 'a').id);
      expect(item).toMatchObject({ kind: 'outcome', summary: `GET ${PAGE_URL}/pay` });
      expect(fixture.model.pages).toHaveLength(1);

      fixture.service.resolveOutcome({ opId: item.id, revision: item.revision, choice: 'completed' });
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      expect(toolResults(fixture.model.calls[1]).http_fetch).toContain('The user confirmed that this step was completed.');
      expect(fixture.model.pages).toHaveLength(1);
    }, 60_000);
  });

  describe('goals', () => {
    it('starts each goal round through the RunLauncher and goes on after a restart with its rounds and time carried over', async () => {
      const first = heldAnswer();
      const cut = heldAnswer();
      const resumed = heldAnswer();
      const fixture = await open({ answer: script({
        // Each round's hidden message is the goal round prompt.
        '<goal_round': [() => first.promise, 'Round one done.', () => cut.promise, () => resumed.promise, 'Round two done.', 'Idle.'],
      }) });
      const goalFile = path.join(fixture.root, 'data', 'conversations', 'g', 'goal.json');
      fixture.createConversation('g', 'Goal');
      expect(createConversationGoal('g', { objective: 'GOAL_OBJECTIVE', maxRounds: 3, by: 'person' }).ok).toBe(true);
      kickGoalDriver('g');
      await until(fixture, () => fixture.model.calls.length === 1);
      await vi.advanceTimersByTimeAsync(3 * MINUTE);
      first.release({ calls: [WRITE('ROUND_ONE')] });
      await until(fixture, () => fixture.model.calls.length === 3);
      expect(runsOf(fixture.store, 'g').map((run) => [run.source, run.state])).toEqual([['goal', 'finished'], ['goal', 'running']]);
      expect(JSON.parse(await fs.readFile(goalFile, 'utf8'))).toMatchObject({ roundsStarted: 2, elapsedMs: 3 * MINUTE });

      // The daemon is killed ten minutes into round two; that time was never saved.
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      await fixture.restart();
      await until(fixture, () => fixture.model.calls.length === 4);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      resumed.release({ calls: [WRITE('ROUND_TWO', 'round-two.txt')] });
      await until(fixture, () => {
        const row = fixture.store.db.prepare("SELECT armed FROM goal_state WHERE conversation_id = 'g'").get() as { armed: number };
        return row.armed === 0 && endPublished(fixture, 'g', 'finished');
      });
      const goal = JSON.parse(await fs.readFile(goalFile, 'utf8'));
      expect(goal).toMatchObject({ roundsStarted: 3, elapsedMs: 8 * MINUTE, phase: 'blocked' });
      expect(await fs.readFile(path.join(workspaceOf(fixture, 'g'), 'note.txt'), 'utf8')).toBe('ROUND_ONE');
      expect(await fs.readFile(path.join(workspaceOf(fixture, 'g'), 'round-two.txt'), 'utf8')).toBe('ROUND_TWO');
      expect(runsOf(fixture.store, 'g').map((run) => [run.source, run.state])).toEqual([['goal', 'finished'], ['goal', 'finished'], ['goal', 'finished']]);
      expect(notifications(fixture, 'g').map((row) => row.kind)).toEqual(['goalStopped']);
    }, 90_000);

    it('disarms a goal after a non-retryable model rejection', async () => {
      const fixture = await open({ answer: script({ '<goal_round': [{ status: 400 }] }) });
      fixture.createConversation('g', 'Goal');
      createConversationGoal('g', { objective: 'GOAL_OBJECTIVE', maxRounds: 20, by: 'person' });
      kickGoalDriver('g');
      await until(fixture, stateIs(fixture, 'g', 'failed'));
      await Promise.all(fixture.service['work']);
      expect(fixture.store.db.prepare("SELECT armed,next_retry_at FROM goal_state WHERE conversation_id='g'").get())
        .toEqual({ armed: 0, next_retry_at: null });
    }, 60_000);

    it('retries a failed round after 1, 5 and 15 minutes, then every 15 minutes, and notifies once when the 15-minute retries begin', async () => {
      const fixture = await open({ answer: () => ({ status: 500 }) });
      fixture.createConversation('g', 'Goal');
      createConversationGoal('g', { objective: 'GOAL_OBJECTIVE', maxRounds: 20, by: 'person' });
      kickGoalDriver('g');
      const failed = (count: number) => () => runStates(fixture.published, 'g').filter(run => run.state === 'failed').length === count;
      await until(fixture, failed(1));
      await Promise.all(fixture.service['work']);
      expect(fixture.store.db.prepare("SELECT retries_used FROM goal_state WHERE conversation_id='g'").get()).toEqual({ retries_used: 1 });
      for (const [index, delay] of [MINUTE, 5 * MINUTE, 15 * MINUTE, 15 * MINUTE, 15 * MINUTE].entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(runsOf(fixture.store, 'g')).toHaveLength(index + 1);
        await vi.advanceTimersByTimeAsync(1);
        await until(fixture, failed(index + 2));
      }
      expect(notifications(fixture, 'g').map((row) => row.kind)).toEqual(['retrying']);
      expect(fixture.published.filter((event) => event.type === 'notification').map((event) => (event.payload as { kind: string }).kind)).toEqual(['retrying']);
    }, 90_000);

    /** A session of a computer that calls the run methods, `/goal` among them. */
    async function goalSession(fixture: RunFixture) {
      const router = new MethodRouter();
      registerRunMethods(router, () => fixture.service);
      registerHandoffMethods(router, fixture.store, () => fixture.service, fixture.events, async () => []);
      const desk = await openFileSession(fixture.store, { router, events: fixture.events });
      return desk;
    }

    const goalOf = (fixture: RunFixture, conversationId: string) => {
      const file = path.join(fixture.root, 'data', 'conversations', conversationId, 'goal.json');
      return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> : undefined;
    };
    const goalChanges = (fixture: RunFixture, conversationId: string) => fixture.published
      .filter((event) => event.type === 'goal.changed' && event.conversationId === conversationId)
      .map((event) => (event.payload as { goal: { state: { phase: string }; activation: { armed: boolean } | null } | null }).goal);

    it('goals.set sends the objective as the person\'s message, then the cloud works on the goal round after round', async () => {
      const fixture = await open({ answer: script({
        '<goal_round': [{ calls: [WRITE('ROUND_ONE', 'round-one.txt')] }, 'Round one done.', 'Idle.'],
        SET_OBJECTIVE: [{ calls: [WRITE('ROUND_ZERO')] }, 'Started.'],
      }) });
      const desk = await goalSession(fixture);
      try {
        fixture.createConversation('g', 'Goal');
        const set = await desk.client.call('goals.set', goalParams('g', 'SET_OBJECTIVE', { maxRounds: 2 }));
        expect(set).toMatchObject({ ok: true, objectiveSent: true, goal: { state: { objective: 'SET_OBJECTIVE', phase: 'active' }, activation: { armed: true } } });
        await until(fixture, () => goalOf(fixture, 'g')?.phase === 'blocked' && endPublished(fixture, 'g', 'finished'));
        expect(runsOf(fixture.store, 'g').map((run) => [run.source, run.state])).toEqual([['user', 'finished'], ['goal', 'finished'], ['goal', 'finished']]);
        expect(fixture.model.calls[0].messages.filter((message) => message.role === 'user').map((message) => message.content))
          .toContainEqual('SET_OBJECTIVE');
        expect(goalOf(fixture, 'g')).toMatchObject({ roundsStarted: 2, blockedReason: { code: 'round-limit' } });
        expect(await fs.readFile(path.join(workspaceOf(fixture, 'g'), 'note.txt'), 'utf8')).toBe('ROUND_ZERO');
        expect(await fs.readFile(path.join(workspaceOf(fixture, 'g'), 'round-one.txt'), 'utf8')).toBe('ROUND_ONE');
        // The computers hear every change of the goal; the last one is the goal that stopped.
        expect(goalChanges(fixture, 'g').at(-1)).toMatchObject({ state: { phase: 'blocked' }, activation: { armed: false } });
      } finally { await desk.close(); }
    }, 90_000);

    it.each([true, false])('a round that cannot start waits for its next time or pauses the goal with one notice (passes: %s)', async passes => {
      const held = heldAnswer();
      const fixture = await open({ answer: script({ '<goal_round': ['Idle.'], START_OBJECTIVE: [() => held.promise] }) });
      const desk = await goalSession(fixture);
      try {
        fixture.createConversation('g', 'Goal');
        await desk.client.call('goals.set', goalParams('g', 'START_OBJECTIVE', { maxRounds: 2 }));
        await until(fixture, () => fixture.model.calls.length === 1);
        const error = new Error('No worker');
        if (passes) markTemporary(error);
        using _workers = vi.spyOn(workerProcess, 'spawnWorker').mockImplementationOnce(() => { throw error; });
        held.release('Started.');
        await until(fixture, () => runsOf(fixture.store, 'g').length === 2 && endPublished(fixture, 'g', 'failed'));
        expect(goalOf(fixture, 'g')).toMatchObject(passes ? { phase: 'active', roundsStarted: 1 } : { phase: 'paused', roundsStarted: 1 });
        const told = () => notifications(fixture, 'g').filter(row => row.kind === 'failed');
        expect(told()).toHaveLength(passes ? 0 : 1);
        await vi.advanceTimersByTimeAsync(60 * MINUTE);
        if (passes) await until(fixture, () => runsOf(fixture.store, 'g').length === 3 && endPublished(fixture, 'g', 'finished'));
        else expect(runsOf(fixture.store, 'g')).toHaveLength(2);
        expect(told()).toHaveLength(passes ? 0 : 1);
        expect(openInputs(fixture.store, 'g')).toEqual([]);
      } finally { await desk.close(); }
    }, 90_000);

    it('goals.pause stops the round in flight and starts no other; goals.resume goes on; goals.clear ends the goal', async () => {
      const first = heldAnswer();
      const second = heldAnswer();
      const fixture = await open({ answer: script({
        '<goal_round': [() => first.promise, () => second.promise],
        PAUSE_OBJECTIVE: ['Started.'],
      }) });
      const desk = await goalSession(fixture);
      const call = <M extends 'goals.set' | 'goals.pause' | 'goals.resume' | 'goals.clear'>(method: M, params: Record<string, unknown>) =>
        desk.client.call(method, { conversationId: 'g', ...params, clientRequestId: newRequestId() } as never);
      try {
        fixture.createConversation('g', 'Goal');
        const set = await call('goals.set', goalParams('g', 'PAUSE_OBJECTIVE')) as { goal: { state: { id: string } } };
        const goalId = set.goal.state.id;
        await until(fixture, () => fixture.model.calls.length === 2);
        expect(runOf(fixture, 'g').source).toBe('goal');

        const inputs = ['First', 'Second'].map((text, timestamp) => ({ id: newRequestId(), text, timestamp }));
        for (const item of inputs) fixture.service.queueFollowUp('g', item, false);
        expect(await call('goals.pause', { goalId, expectNow: true })).toMatchObject({ ok: true, goal: { state: { phase: 'paused' }, activation: { armed: false } }, now: { hold: 'user' } });
        expect(fixture.service.queuedInputs('g')).toEqual(inputs.map(input => ({ ...input, paused: true })));
        for (const { id } of inputs) fixture.service.withdrawInput('g', findInput(fixture.store, 'g', id)!);
        first.release('Not used.');
        await until(fixture, () => endPublished(fixture, 'g', 'stopped'));
        await vi.advanceTimersByTimeAsync(60 * MINUTE);
        expect(runsOf(fixture.store, 'g').map((run) => [run.source, run.state])).toEqual([['user', 'finished'], ['goal', 'stopped']]);
        expect(fixture.model.calls).toHaveLength(2);

        expect(await call('goals.resume', { goalId })).toMatchObject({ ok: true, goal: { state: { phase: 'active' }, activation: { armed: true } } });
        await until(fixture, () => fixture.model.calls.length === 3);
        expect(runOf(fixture, 'g')).toMatchObject({ source: 'goal', state: 'running' });

        expect(await call('goals.clear', { goalId })).toEqual({ ok: true, goal: null });
        second.release('Round done.');
        await until(fixture, () => endPublished(fixture, 'g', 'finished'));
        await vi.advanceTimersByTimeAsync(60 * MINUTE);
        expect(runsOf(fixture.store, 'g').map((run) => [run.source, run.state])).toEqual([['user', 'finished'], ['goal', 'stopped'], ['goal', 'finished']]);
        expect(goalOf(fixture, 'g')).toBeUndefined();
        expect(goalChanges(fixture, 'g').at(-1)).toBeNull();
      } finally { first.release('Not used.'); second.release('Not used.'); await desk.close(); }
    }, 90_000);

    /** Whether the model was shown `text` in the request it got at `index`. */
    const shown = (fixture: RunFixture, index: number, text: string) =>
      JSON.stringify(fixture.model.calls[index].messages).includes(JSON.stringify(text).slice(1, -1));
    const manageGoal = (id: string, input: Record<string, unknown>) => ({ id, name: 'manage_goal', input });

    it('the model completes the goal with manage_goal and its evidence: the goal is complete, no other round starts, and the computers hear it', async () => {
      const fixture = await open({ answer: script({
        '<goal_round': [
          { calls: [WRITE('DONE', 'done.txt'), manageGoal('call-complete-1', { action: 'complete', summary: 'All written.' })] },
          { calls: [manageGoal('call-complete-2', { action: 'complete', summary: 'All written.', evidence: ['done.txt holds DONE'] })] },
          'Goal done.',
          // Only for a goal that stayed active: two idle rounds stop it.
          'Idle.', 'Idle.',
        ],
        COMPLETE_OBJECTIVE: ['Started.'],
      }) });
      const desk = await goalSession(fixture);
      try {
        fixture.createConversation('g', 'Goal');
        await desk.client.call('goals.set', goalParams('g', 'COMPLETE_OBJECTIVE', { maxRounds: 5 }));
        await until(fixture, () => runsOf(fixture.store, 'g').length >= 2 && endPublished(fixture, 'g', 'finished'));
        await vi.advanceTimersByTimeAsync(60 * MINUTE);

        const t = getI18n().toolResult.goal;
        // The round's model sees the goal; after the completion it is asked for the closing note.
        expect(shown(fixture, 1, '## Active goal')).toBe(true);
        expect(shown(fixture, 1, 'Objective: COMPLETE_OBJECTIVE')).toBe(true);
        // A completion without evidence is refused; the one with evidence completes the goal.
        expect(shown(fixture, 2, t.missingEvidence)).toBe(true);
        expect(shown(fixture, 3, t.completed)).toBe(true);
        expect(shown(fixture, 3, '## Goal complete')).toBe(true);
        expect(goalOf(fixture, 'g')).toMatchObject({
          phase: 'complete', roundsStarted: 1, completion: { summary: 'All written.', evidence: ['done.txt holds DONE'] },
        });
        expect(fixture.model.calls).toHaveLength(4);
        expect(runsOf(fixture.store, 'g').map((run) => [run.source, run.state])).toEqual([['user', 'finished'], ['goal', 'finished']]);
        expect(await fs.readFile(path.join(workspaceOf(fixture, 'g'), 'done.txt'), 'utf8')).toBe('DONE');
        expect(goalChanges(fixture, 'g').at(-1)).toMatchObject({ state: { phase: 'complete' }, activation: { armed: false } });
      } finally { await desk.close(); }
    }, 90_000);

    it('manage_goal has the authority of its run: the person\'s message can set a goal, a goal round cannot pause it', async () => {
      const fixture = await open({ answer: script({
        '<goal_round': [
          { calls: [manageGoal('call-pause', { action: 'pause' })] },
          { calls: [manageGoal('call-complete', { action: 'complete', summary: 'Done.', evidence: ['nothing left'] })] },
          'Goal done.',
          'Idle.', 'Idle.',
        ],
        KEEP_GOING_UNTIL_DONE: [{ calls: [manageGoal('call-create', { action: 'create', objective: 'MODEL_OBJECTIVE' })] }, 'Goal set.'],
      }) });
      const desk = await goalSession(fixture);
      try {
        fixture.createConversation('g', 'Goal');
        fixture.service.enqueue({ conversationId: 'g', source: 'user', message: 'KEEP_GOING_UNTIL_DONE', hidden: false });
        await until(fixture, () => runsOf(fixture.store, 'g').length >= 2 && !fixture.service.activeRun('g'));

        const t = getI18n().toolResult.goal;
        expect(shown(fixture, 1, format(t.created, { objective: 'MODEL_OBJECTIVE' }))).toBe(true);
        expect(shown(fixture, 3, t.deniedNeedsHuman)).toBe(true);
        expect(goalOf(fixture, 'g')).toMatchObject({ objective: 'MODEL_OBJECTIVE', phase: 'complete', roundsStarted: 1 });
        expect(runsOf(fixture.store, 'g').map((run) => [run.source, run.state])).toEqual([['user', 'finished'], ['goal', 'finished']]);
      } finally { await desk.close(); }
    }, 90_000);

    it(`the model blocks the goal with manage_goal after ${GOAL_BLOCK_AFTER_ROUNDS} rounds, not before: the goal is blocked with its reason, no other round starts, and the computers hear it`, async () => {
      const block = (id: string) => manageGoal(id, { action: 'block', reason: 'The contract archive needs a password.' });
      const fixture = await open({ answer: script({
        '<goal_round': [
          { calls: [WRITE('ONE', 'one.txt'), block('call-block-1')] }, 'Round one done.',
          { calls: [WRITE('TWO', 'two.txt')] }, 'Round two done.',
          { calls: [block('call-block-3')] }, 'Blocked.',
          // Only for a goal that stayed active: two idle rounds stop it.
          'Idle.', 'Idle.',
        ],
        BLOCK_OBJECTIVE: ['Started.'],
      }) });
      const desk = await goalSession(fixture);
      try {
        fixture.createConversation('g', 'Goal');
        await desk.client.call('goals.set', goalParams('g', 'BLOCK_OBJECTIVE', { maxRounds: 10 }));
        await until(fixture, () => runsOf(fixture.store, 'g').length >= 4 && endPublished(fixture, 'g', 'finished'));
        await vi.advanceTimersByTimeAsync(60 * MINUTE);

        const t = getI18n().toolResult.goal;
        expect(shown(fixture, 2, format(t.deniedBlockTooEarly, { min: GOAL_BLOCK_AFTER_ROUNDS, rounds: 1 }))).toBe(true);
        expect(shown(fixture, 6, format(t.blocked, { reason: 'The contract archive needs a password.' }))).toBe(true);
        expect(goalOf(fixture, 'g')).toMatchObject({
          phase: 'blocked', roundsStarted: 3, blockedReason: { code: 'model-reported', message: 'The contract archive needs a password.' },
        });
        expect(fixture.model.calls).toHaveLength(7);
        expect(runsOf(fixture.store, 'g').map((run) => run.state)).toEqual(['finished', 'finished', 'finished', 'finished']);
        expect(goalChanges(fixture, 'g').at(-1)).toMatchObject({ state: { phase: 'blocked' }, activation: { armed: false } });
      } finally { await desk.close(); }
    }, 90_000);

    it('goals.resume while the round goals.pause stopped is still ending: the stopped round leaves the goal running and the next round starts', async () => {
      const first = heldAnswer();
      const second = heldAnswer();
      const fixture = await open({ answer: script({
        '<goal_round': [() => first.promise, () => second.promise],
        RESUME_OBJECTIVE: ['Started.'],
      }) });
      const desk = await goalSession(fixture);
      const call = <M extends 'goals.set' | 'goals.pause' | 'goals.resume' | 'goals.clear'>(method: M, params: Record<string, unknown>) =>
        desk.client.call(method, { conversationId: 'g', ...params, clientRequestId: newRequestId() } as never);
      try {
        fixture.createConversation('g', 'Goal');
        const set = await call('goals.set', goalParams('g', 'RESUME_OBJECTIVE')) as { goal: { state: { id: string } } };
        const goalId = set.goal.state.id;
        await until(fixture, () => fixture.model.calls.length === 2);

        // The model still holds the round's answer: the stopped round has not ended when the person resumes.
        expect(await call('goals.pause', { goalId, expectNow: true })).toMatchObject({ ok: true, goal: { state: { phase: 'paused' } } });
        expect(await call('goals.resume', { goalId })).toMatchObject({ ok: true, goal: { state: { phase: 'active' }, activation: { armed: true } } });
        expect(fixture.service.activeRun('g')).toBeDefined();
        first.release('Not used.');
        await until(fixture, () => fixture.model.calls.length === 3 || goalOf(fixture, 'g')?.phase !== 'active');

        expect(goalOf(fixture, 'g')).toMatchObject({ id: goalId, phase: 'active', roundsStarted: 2 });
        expect(runsOf(fixture.store, 'g').map((run) => [run.source, run.state])).toEqual([['user', 'finished'], ['goal', 'stopped'], ['goal', 'running']]);
        expect(goalChanges(fixture, 'g').at(-1)).toMatchObject({ state: { phase: 'active' }, activation: { armed: true } });
        expect(await call('goals.clear', { goalId })).toEqual({ ok: true, goal: null });
      } finally { first.release('Not used.'); second.release('Not used.'); await desk.close(); }
    }, 90_000);

    it('goals.set replacing the goal whose round goals.pause stopped: the message of the new goal and its first round follow once the stopped one ends', async () => {
      const first = heldAnswer();
      const next = heldAnswer();
      const fixture = await open({ answer: script({
        '<goal_round': [() => first.promise, 'Started next.', () => next.promise],
        FIRST_OBJECTIVE: ['Started.'],
      }) });
      const desk = await goalSession(fixture);
      const call = <M extends 'goals.set' | 'goals.pause' | 'goals.clear'>(method: M, params: Record<string, unknown>) =>
        desk.client.call(method, { conversationId: 'g', ...params, clientRequestId: newRequestId() } as never);
      try {
        fixture.createConversation('g', 'Goal');
        const set = await call('goals.set', goalParams('g', 'FIRST_OBJECTIVE')) as { goal: { state: { id: string } } };
        const firstId = set.goal.state.id;
        await until(fixture, () => fixture.model.calls.length === 2);

        expect(await call('goals.pause', { goalId: firstId, expectNow: true })).toMatchObject({ ok: true, goal: { state: { phase: 'paused' } } });
        const replaced = await call('goals.set', goalParams('g', 'NEXT_OBJECTIVE', { replacesGoalId: firstId })) as
          { ok: true; objectiveSent: boolean; goal: { state: { id: string } } };
        // The stopped round is still ending: the message of the new goal waits behind it.
        expect(replaced).toMatchObject({ ok: true, objectiveSent: true, input: 'queued', goal: { state: { objective: 'NEXT_OBJECTIVE', phase: 'active' } } });
        first.release('Not used.');
        await until(fixture, () => fixture.model.calls.length === 4 || goalOf(fixture, 'g')?.phase !== 'active');

        expect(goalOf(fixture, 'g')).toMatchObject({ id: replaced.goal.state.id, phase: 'active', roundsStarted: 1 });
        expect(JSON.stringify(fixture.model.calls[2].messages)).toContain('NEXT_OBJECTIVE');
        expect(runsOf(fixture.store, 'g').map((run) => [run.source, run.state]))
          .toEqual([['user', 'finished'], ['goal', 'stopped'], ['handoff', 'finished'], ['goal', 'running']]);
        expect(await call('goals.clear', { goalId: replaced.goal.state.id })).toEqual({ ok: true, goal: null });
      } finally { first.release('Not used.'); next.release('Not used.'); await desk.close(); }
    }, 90_000);

    it('goes on with the goal of a conversation handed to the cloud, and hands it back with its rounds when it moves back', async () => {
      const round = heldAnswer();
      const fixture = await open({ answer: script({
        '<goal_round': [{ calls: [WRITE('CLOUD_ROUND')] }, () => round.promise],
        'has moved': ['Continued.'],
      }) });
      const desk = await goalSession(fixture);
      const { conversationId, package: packet } = GIVEN;
      const ready = Promise.withResolvers<void>();
      const off = fixture.events.listen((event) => { if (event.type === 'handoff.pendingChanged') ready.resolve(); });
      try {
        // The computer set the goal and worked one round on it before handing the conversation over.
        expect(packet.goal).toMatchObject({ state: { id: 'goal-1', roundsStarted: 1, phase: 'active' }, armed: true });
        await desk.client.call('handoff.toCloud', transferOf(desk.device.deviceId, { ...MID_TURN, goal: packet.goal }));
        await until(fixture, () => fixture.model.calls.length === 3);
        expect(runsOf(fixture.store, conversationId).map((run) => run.source)).toEqual(['handoff', 'goal']);
        expect(goalOf(fixture, conversationId)).toMatchObject({ id: 'goal-1', roundsStarted: 2, phase: 'active' });

        const requestId = newRequestId();
        await desk.client.call('handoff.toDevice.request', { conversationId, deviceId: desk.device.deviceId, locationRevision: 1, clientRequestId: requestId });
        round.release('Round two done.');
        await ready.promise;
        const chunk = await desk.client.call('handoff.pending.read', { conversationId, requestId, offset: 0 });
        const payload = handoffPayload.parse(JSON.parse(Buffer.from(chunk.data, 'base64').toString('utf8')));
        expect(payload.package.goal).toMatchObject({ state: { id: 'goal-1', roundsStarted: 2, phase: 'active' }, armed: true });
        expect(await desk.client.call('handoff.toDevice.complete', completion(fixture, conversationId, requestId))).toMatchObject(COMPLETED);
        expect(fixture.store.db.prepare('SELECT count(*) AS n FROM goal_state').get()).toEqual({ n: 0 });
        expect(await fs.readFile(path.join(workspaceOf(fixture, conversationId), 'note.txt'), 'utf8')).toBe('CLOUD_ROUND');
      } finally { off(); round.release('Not used.'); await desk.close(); }
    }, 90_000);
  });

  describe('stops, failures and halts', () => {
    /** A local environment driver whose handles the test can change. */
    function localDriver(fixture: RunFixture, change: { create?: (envId: string, handle: EnvHandle) => EnvHandle | Promise<EnvHandle>; pause?: (handle: EnvHandle) => Promise<void> }): EnvDriver {
      const local = new LocalEnvDriver(path.join(fixture.root, 'own-env'));
      const wrap = (handle: EnvHandle): EnvHandle => ({ ...handle, pause: change.pause ? () => change.pause!(handle) : handle.pause });
      return {
        create: async (envId) => wrap(change.create ? await change.create(envId, await local.create(envId)) : await local.create(envId)),
        open: async (envId) => wrap(await local.open(envId)),
        status: local.status.bind(local),
        verifySkills: local.verifySkills.bind(local),
        destroy: envId => local.destroy(envId),
      };
    }

    /** Rejections nobody handled while `body` ran. */
    async function unhandledDuring(body: () => Promise<void>): Promise<string[]> {
      const reasons: string[] = [];
      const record = (reason: unknown) => { reasons.push(reason instanceof Error ? reason.message : String(reason)); };
      process.on('unhandledRejection', record);
      try {
        await body();
      } finally {
        process.off('unhandledRejection', record);
      }
      return reasons;
    }

    it('writes the stop of a running run before tasks.stop answers, so a restart right after ends the run as stopped', async () => {
      const held = heldAnswer();
      const fixture = await open({ answer: script({ TASK_A: [{ calls: [WRITE('ONE')] }, () => held.promise, 'Not reached.'] }) });
      const router = new MethodRouter();
      registerRunMethods(router, () => fixture.service);
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 2);

      expect(router.get('tasks.stop')!(stopParams(fixture.service, 'a') as never, STOP_CONTEXT)).toMatchObject({ result: { ok: true, stopped: true } });
      expect(fixture.store.db.prepare('SELECT stop_at_step_boundary FROM runs WHERE id = ?').get(runOf(fixture, 'a').id)).toEqual({ stop_at_step_boundary: 1 });
      // The daemon is killed right after it answered.
      await fixture.restart();
      await until(fixture, stateIs(fixture, 'a', 'stopped'));
      expect(fixture.model.calls).toHaveLength(2);
      expect(await fs.readFile(path.join(workspaceOf(fixture, 'a'), 'note.txt'), 'utf8')).toBe('ONE');
    }, 60_000);

    it('stops a run whose worker is still starting once the worker answers worker.start, with no rejection left unhandled', async () => {
      const opened: { fixture?: RunFixture; answered?: unknown } = {};
      const router = new MethodRouter();
      const fixture = opened.fixture = await open({
        answer: script({ TASK_A: ['A done.'] }),
        driver: {
          imageVersion: 'test-image',
          envDriver: {
            create: (envId, opts) => created.create(envId, opts), open: envId => created.open(envId), destroy: envId => created.destroy(envId),
            status: (id, expected) => created.status(id, expected),
            verifySkills: (id, runId) => created.verifySkills(id, runId),
          },
        },
      });
      // The worker is spawned right after the environment exists; the stop comes before it answers.
      const created = localDriver(fixture, {
        create: (_envId, handle) => {
          setImmediate(() => { opened.answered = router.get('tasks.stop')!(stopParams(fixture.service, 'a') as never, STOP_CONTEXT); });
          return handle;
        },
      });
      registerRunMethods(router, () => fixture.service);
      fixture.createConversation('a');
      const unhandled = await unhandledDuring(async () => {
        fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
        await until(fixture, stateIs(fixture, 'a', 'stopped', 'finished', 'failed'));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(opened.answered).toMatchObject({ result: { ok: true, stopped: true } });
      expect(fixture.service.queuedInputs('a')).toEqual([expect.objectContaining({ text: 'TASK_A', paused: true })]);
      expect(fixture.store.db.prepare('SELECT state, error FROM runs WHERE id = ?').get(runOf(fixture, 'a').id)).toEqual({ state: 'stopped', error: null });
      expect(unhandled).toEqual([]);
    }, 60_000);

    it('ends a run whose environment cannot be created as failed with the reason, and starts the next run in its slot', async () => {
      const opened: { driver?: EnvDriver } = {};
      const fixture = await open({
        answer: script({ TASK_B: ['B done.'] }),
        driver: { imageVersion: 'test-image', envDriver: {
          create: (envId, opts) => opened.driver!.create(envId, opts), open: envId => opened.driver!.open(envId), destroy: envId => opened.driver!.destroy(envId),
          status: (id, expected) => opened.driver!.status(id, expected),
          verifySkills: (id, runId) => opened.driver!.verifySkills(id, runId),
        } },
      });
      opened.driver = localDriver(fixture, {
        create: (envId, handle) => {
          if (envId === 'a') throw new Error('ENVIRONMENT_CREATE_FAILED');
          return handle;
        },
      });
      fixture.createConversation('a', 'Broken');
      fixture.createConversation('b');
      const unhandled = await unhandledDuring(async () => {
        fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
        fixture.service.enqueue({ conversationId: 'b', source: 'user', message: 'TASK_B', hidden: false });
        await until(fixture, () => endPublished(fixture, 'a', 'failed') && stateIs(fixture, 'b', 'finished')());
      });
      expect(unhandled).toEqual([]);
      expect(fixture.store.db.prepare('SELECT state, error FROM runs WHERE id = ?').get(runOf(fixture, 'a').id))
        .toEqual({ state: 'failed', error: 'The run could not start: ENVIRONMENT_CREATE_FAILED' });
      expect(notifications(fixture, 'a').map((row) => row.kind)).toEqual(['failed']);
    }, 60_000);

    it('waits for the person when the worker dies with an external operation in flight, and goes on with the answer', async () => {
      using workers = vi.spyOn(workerProcess, 'spawnWorker');
      const pageBody = heldAnswer();
      const fixture = await open({
        answer: script({ TASK_A: [{ calls: [{ id: 'call-fetch', name: 'http_fetch', input: { url: `${PAGE_URL}/orders`, extract: 'raw' } }] }, 'Done.'] }),
        page: () => pageBody.promise.then(String),
      });
      fixture.createConversation('a', 'Orders');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.model.pages.length === 1);
      expect(workers).toHaveBeenCalledTimes(1);
      await workers.mock.results[0].value.kill();
      await until(fixture, stateIs(fixture, 'a', 'waiting', 'failed'));
      const run = runOf(fixture, 'a');
      expect(run).toMatchObject({ state: 'waiting', waiting_for: 'outcome', error: null });
      expect(fixture.store.db.prepare("SELECT state FROM external_ops WHERE run_id = ?").get(runOf(fixture, 'a').id)).toEqual({ state: 'uncertain' });
      expect(existsSync(fixture.runState('a'))).toBe(true);
      pageBody.release('PAGE_BODY_MARKER');

      const [item] = pendingItems(fixture.store, run.id);
      fixture.service.resolveOutcome({ opId: item.id, revision: item.revision, choice: 'completed' });
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      expect(toolResults(fixture.model.calls[1]).http_fetch).toContain('The user confirmed that this step was completed.');
      expect(fixture.model.pages).toHaveLength(1);
    }, 60_000);

    it('ends a run whose worker dies with no external operation in flight as failed with the exit code', async () => {
      using workers = vi.spyOn(workerProcess, 'spawnWorker');
      const held = heldAnswer();
      const fixture = await open({ answer: script({ TASK_A: [() => held.promise] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 1);
      expect(workers).toHaveBeenCalledTimes(1);
      await workers.mock.results[0].value.kill();
      await until(fixture, stateIs(fixture, 'a', 'failed', 'waiting'));
      expect(runOf(fixture, 'a').error).toMatch(/^The worker exited with code -1/);
      held.release('Too late.');
    }, 60_000);

    it('resumes a run in its own paused environment on 2 cores 4 GB, with its background command still running', async () => {
      const opened: { fixture?: RunFixture } = {};
      const jobId = () => /Background command id: (\S+)/.exec(toolResults(opened.fixture!.model.calls[1]).run_command)![1];
      const fixture = opened.fixture = await open({
        environmentMemory: 0.75 * GIB,
        answer: script({ TASK_A: [
          { calls: [{ id: 'call-bg', name: 'run_command', input: { command: 'echo BG_MARKER; sleep 30', background: true } }] },
          { calls: [RM] },
          () => ({ calls: [{ id: 'call-read', name: 'background_command_output', input: { id: jobId() } }] }),
          'Done.',
        ] }),
      });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, stateIs(fixture, 'a', 'waiting'));
      const [item] = pendingItems(fixture.store, runOf(fixture, 'a').id);
      fixture.service.decideApproval({ approvalId: item.id, revision: 0, allow: true, deviceId: 'laptop' });
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      expect(fixture.env.log).toEqual(['create:a', 'pause:a', 'resume:a', 'pause:a']);
      const output = toolResults(fixture.model.calls[3]).background_command_output;
      expect(output).toContain('BG_MARKER');
      expect(output).not.toContain('The server interrupted this command.');
      await expectEnvironmentRemoved(fixture, 'a');
    }, 60_000);

    it('keeps only the last maxOutputBytes of what a command printed in its log', async () => {
      const held = heldAnswer();
      const fixture = await open({ answer: script({ TASK_A: [
        { calls: [{ id: 'call-big', name: 'run_command', input: { command: "head -c 6000000 /dev/zero | tr '\\0' a; printf END_MARKER" } }] },
        () => held.promise,
      ] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.model.calls.length === 2);
      const id = fixture.model.calls[1].messages.find(message => message.role === 'tool')!.tool_call_id!;
      const log = commandOutputPath(fixture.store.dataDir, 'a', id);
      // run_command asks for 1 MiB of output (server/src/worker/hosts/envJobs.ts).
      expect(statSync(log).size).toBe(1024 * 1024);
      expect((await fs.readFile(log, 'utf8')).endsWith('aaaEND_MARKER')).toBe(true);
      held.release('Done.');
      await until(fixture, stateIs(fixture, 'a', 'finished'));
    }, 60_000);

    it('starts after a restart over a command log larger than it reads back, and shows the end of it', async () => {
      const fixture = await open({ answer: script({ TASK_A: [{ calls: [{ id: 'call-long', name: 'run_command', input: { command: 'sleep 30' } }] }, 'Noted.'] }) });
      fixture.createConversation('a');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await until(fixture, () => fixture.env.environments.get('a')?.processes.size === 1);
      await fixture.service.halt();
      // A log three times what the restart reads back (as left by a daemon of another limit).
      const saved = JSON.parse(await fs.readFile(fixture.runState('a'), 'utf8'));
      const log = commandOutputPath(fixture.store.dataDir, 'a', saved.state.loop.turn.calls[0].id);
      writeFileSync(log, `START_MARKER${'b'.repeat(3 * RECOVERED_OUTPUT_BYTES)}TAIL_MARKER`);
      await fixture.restart();
      await until(fixture, stateIs(fixture, 'a', 'finished'));
      const result = toolResults(fixture.model.calls[1]).run_command;
      expect(result).toContain('The server restarted and this command was interrupted.');
      expect(result).toContain('TAIL_MARKER');
      expect(result).not.toContain('START_MARKER');
      await expectEnvironmentRemoved(fixture, 'a');
    }, 60_000);

    it('writes nothing about a run that settles while the service halts; the next service ends it', async () => {
      const gate = heldAnswer();
      const pausing: { started: boolean; driver?: EnvDriver } = { started: false };
      const fixture = await open({
        answer: script({ TASK_A: ['A done.'] }),
        driver: { imageVersion: 'test-image', envDriver: {
          create: (envId, opts) => pausing.driver!.create(envId, opts), open: envId => pausing.driver!.open(envId), destroy: envId => pausing.driver!.destroy(envId),
          status: (id, expected) => pausing.driver!.status(id, expected),
          verifySkills: (id, runId) => pausing.driver!.verifySkills(id, runId),
        } },
      });
      pausing.driver = localDriver(fixture, {
        pause: async (handle) => {
          pausing.started = true;
          await gate.promise;
          await handle.pause();
        },
      });
      fixture.createConversation('a', 'Report');
      fixture.service.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      const deadline = performance.now() + 30_000;
      while (!pausing.started && performance.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
      expect(pausing.started).toBe(true);

      const halting = fixture.service.halt();
      gate.release('go');
      await halting;
      expect(runOf(fixture, 'a').state).toBe('running');
      expect(notifications(fixture, 'a')).toEqual([]);
      expect(runStates(fixture.published, 'a').map((payload) => payload.state)).toEqual(['queued', 'running']);

      await fixture.restart();
      await until(fixture, () => endPublished(fixture, 'a', 'finished'));
      expect(notifications(fixture, 'a').map((row) => row.kind)).toEqual(['done']);
    }, 60_000);

    it('refuses mutating worker requests after stopping a browser wait, while still answering read-only requests', async () => {
      const fixture = await open({ answer: script({ TASK_A: ['Done.'] }) });
      const { store } = fixture;
      const logins = new BrowserLogins(store);
      const completeInitial = logins.beginTakeover('shop.example');
      completeInitial(
        {
          cookies: [{ name: 'sid', value: 'v1', domain: 'shop.example', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
          origins: [],
        },
        ['https://shop.example'],
      );
      const driver = new LocalEnvDriver(path.join(fixture.root, 'stop-env'), { dataDir: store.dataDir });
      const transport = new PassThrough();
      const create = driver.create.bind(driver);
      using _environment = vi.spyOn(driver, 'create').mockImplementationOnce(async (...args) => ({
        ...await create(...args), cdp: () => transport,
      }));
      const events = createEventLog(store);
      const config = createBrowserPermissionConfig();
      const workers: Array<{ handler: workerProcess.WorkerHandler; started: Promise<void>; exit(): void; alive: boolean }> = [];
      const firstSpawned = Promise.withResolvers<void>();

      using _spawn = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(({ handler }) => {
        const done = Promise.withResolvers<number>();
        const started = Promise.withResolvers<void>();
        const entry = {
          handler,
          started: started.promise,
          alive: true,
          exit() {
            entry.alive = false;
            done.resolve(0);
          },
        };
        workers.push(entry);
        firstSpawned.resolve();
        return {
          exited: done.promise,
          kill: async () => { entry.alive = false; done.resolve(137); return 137; },
          running: () => entry.alive,
          stderr: () => '',
          notify: () => {},
          request: async method => {
            if (method === 'worker.start') started.resolve();
            return { ok: true };
          },
        };
      });

      const service = await RunService.start({
        store,
        browserLogins: logins,
        events: () => events,
        envDriver: driver,
        imageVersion: 'fixture',
        cpus: 2,
        totalMemoryBytes: 4 * GIB,
        workerPath: '',
        resourceDir: fixture.root,
        settings: () => ({ revision: 1, settings: { language: 'en-US', browserPermissionConfigV2: structuredClone(config) } }),
        connectors: () => [],
        connectorDriver: async () => new LocalConnectorDriver(path.join(fixture.root, 'stop-conn')),
        deviceTools: () => [],
        egress: () => { throw new Error('Unexpected network request'); },
        onRunEnded: conversationId => markWriteBackPending(store, conversationId),
      });

      try {
        const desk = registerDevice(store, { type: 'desktop', name: 'Desk', publicKey: 'pk-stop', appVersion: '1', protocolVersion: 1 });
        const conversationId = 'conv-stop-write';
        const workspaceDir = path.join(store.dataDir, 'workspaces', conversationId);
        await fs.mkdir(workspaceDir, { recursive: true });
        writeFileSync(path.join(workspaceDir, 'existing.txt'), 'before-stop');
        store.db.prepare(`INSERT INTO conversations (id,title,location,status,workspace_kind,workspace_id,origin_device_id,permission_mode,model,created_at,updated_at)
          VALUES (?,?,'cloud','idle','upload',?,?, 'standard','{}',0,0)`).run(conversationId, 'Task', conversationId, desk.deviceId);

        const runId = service.enqueue({ conversationId, source: 'user', message: 'go', hidden: false });
        await firstSpawned.promise;
        const worker = workers[0];
        await worker.started;

        const command = { op: 'write', data: Buffer.from('{}\0').toString('base64') };
        await expect(worker.handler.request('env.cdp', command)).resolves.toEqual({ ok: true });
        await worker.handler.request('browser.login.load', { url: 'https://shop.example/account' });
        const job = await worker.handler.request('env.job.start', {
          toolUseId: 'job-1',
          cmd: ['/bin/sh', '-c', 'printf ready'],
          cwd: '/workspace',
          maxOutputBytes: 4096,
        }) as { jobId: string };
        const op = await worker.handler.request('ops.begin', {
          toolUseId: 'op-1',
          toolName: 'abu-browser__click',
          inputDigest: 'digest-1',
          userText: 'Submit',
        }) as { opId: string };
        const waiting = expect(worker.handler.request('wait.enter', {
          kind: 'login',
          toolUseId: 'signin-1',
          detail: { site: 'shop.example', origin: 'https://shop.example', targetId: 'page-1' },
        })).rejects.toThrow('Browser wait interrupted');
        expect(service.run(runId).state).toBe('waiting');

        // A reversible handoff keeps the resident page connected until the move is committed.
        const pending = 'handoff:pending:' + conversationId;
        const reservation = PENDING_MIRROR_PREFIX + conversationId;
        const insert = store.db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)');
        insert.run(pending, 'move', store.now());
        insert.run(reservation, '0', store.now());
        expect(await service.stopForHandoff(conversationId, async () => true)).toBe(true);
        expect(service.run(runId).state).toBe('stoppedForHandoff');
        await expect(worker.handler.request('env.cdp', command)).resolves.toEqual({ ok: true });
        store.db.prepare('DELETE FROM settings WHERE key IN (?, ?)').run(pending, reservation);
        service.restoreHandoffRun(conversationId);
        expect(service.run(runId).state).toBe('waiting');

        service.stopConversation(conversationId);
        await waiting;
        expect(service.run(runId).state).toBe('stopped');

        const mutatingCalls: Array<[DaemonMethod, Record<string, unknown>]> = [
          ['browser.login.refresh', {
            sites: ['shop.example'],
            state: {
              cookies: [{ name: 'sid', value: 'v2-after-stop', domain: 'shop.example', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
              origins: [],
            },
          }],
          ['browser.login.invalidate', { site: 'shop.example' }],
          ['browser.frame', { transferId: 'tr-1', data: '' }],
          ['state.save', { expectedRevision: 0, state: { status: 'running' } }],
          ['env.cdp', command],
          ['env.exec', { cmd: ['/bin/sh', '-c', 'touch /workspace/exec-after-stop'], cwd: '/workspace', maxOutputBytes: 4096 }],
          ['env.file', { op: 'mkdir', path: { root: 'workspace', path: 'downloads' } }],
          ['env.file', { op: 'write', path: { root: 'workspace', path: 'after-stop.txt' }, data: Buffer.from('after-stop').toString('base64') }],
          ['env.file', { op: 'rename', from: { root: 'workspace', path: 'existing.txt' }, to: { root: 'workspace', path: 'moved.txt' } }],
          ['env.file', { op: 'remove', path: { root: 'workspace', path: 'existing.txt' } }],
          ['env.fetch', { url: 'https://shop.example/api', method: 'POST', headers: [] }],
          ['env.job.start', { toolUseId: 'job-2', cmd: ['/bin/sh', '-c', 'echo after-stop'], cwd: '/workspace', maxOutputBytes: 4096 }],
          ['env.job.stop', { jobId: job.jobId }],
          ['memory.commit', { action: 'add', changes: [{ path: 'memory/after-stop.md', sha256: null, content: '---\nname: note\n---\nbody' }] }],
          ['memory.touch', { paths: ['memory/after-stop.md'] }],
          ['ops.begin', { toolUseId: 'op-2', toolName: 'abu-browser__click', inputDigest: 'digest-2', userText: 'Click' }],
          ['ops.complete', { opId: op.opId, result: { ok: true } }],
          ['wait.enter', { kind: 'question', toolUseId: 'q-1', detail: { questions: [] } }],
          ['localStep.invoke', { deviceId: desk.deviceId, tool: 'local_tool', input: {} }],
          ['connector.call', { name: 'mcp__tool', input: {} }],
        ];
        for (const [method, params] of mutatingCalls) {
          await expect(worker.handler.request(method, params), method).rejects.toMatchObject({
            code: WORKER_ERROR_CODES.requestDenied,
          });
        }

        expect(existsSync(path.join(workspaceDir, 'after-stop.txt'))).toBe(false);
        expect(existsSync(path.join(workspaceDir, 'downloads'))).toBe(false);
        expect(readFileSync(path.join(workspaceDir, 'existing.txt'), 'utf8')).toBe('before-stop');
        expect(logins.load('shop.example')?.state.cookies[0]?.value).toBe('v1');

        await expect(worker.handler.request('browser.login.load', { url: 'https://shop.example/account' })).resolves.toMatchObject({
          site: 'shop.example',
        });
        await expect(worker.handler.request('state.load', {})).resolves.toBeNull();
        await expect(worker.handler.request('approvals.lookup', { toolUseId: 'a-1' })).resolves.toBeNull();
        await expect(worker.handler.request('questions.lookup', { toolUseId: 'q-1', toolName: 'ask_user_question', inputDigest: 'a'.repeat(64) })).resolves.toBeNull();
        await expect(worker.handler.request('ops.lookup', { toolUseId: 'op-2', toolName: 'abu-browser__click', argumentsDigest: 'a'.repeat(64) })).resolves.toBeNull();
        await expect(worker.handler.request('env.file', { op: 'read', path: { root: 'workspace', path: 'existing.txt' } })).resolves.toMatchObject({
          data: Buffer.from('before-stop').toString('base64'),
        });
        await expect(worker.handler.request('env.file', { op: 'list', path: { root: 'workspace', path: '.' } })).resolves.toMatchObject({
          entries: expect.any(Array),
        });
        await expect(worker.handler.request('env.file', { op: 'digest', path: { root: 'workspace', path: 'existing.txt' } })).resolves.toMatchObject({
          sha256: expect.any(String),
        });
        await expect(worker.handler.request('env.job.read', { jobId: job.jobId, offset: 0 })).resolves.toMatchObject({
          output: expect.any(String),
        });

        const settled = Promise.withResolvers<void>();
        const off = service.onChange(() => {
          if (service.hasLiveAttempt(conversationId)) return;
          off();
          settled.resolve();
        });
        worker.exit();
        await settled.promise;
        expect(service.run(runId).env_state).toBe('paused');
      } finally {
        await service.halt();
      }
    }, 60_000);
  });
});

const STOP_CONTEXT = { device: { deviceId: 'desk' } } as MethodContext;
