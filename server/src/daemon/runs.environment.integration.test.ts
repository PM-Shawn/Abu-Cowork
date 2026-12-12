import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { DockerDriver } from '../env/dockerDriver';
import { environmentLimits, type EnvDriver } from '../env/driver';
import { selectEnvDriver } from '../env/select';
import { MethodRouter } from '../link/session';
import { getSetting } from '../store/settings';
import { newRequestId } from '../testing/linkFixture';
import type { ModelAnswer, ModelCall } from '../worker/testing/fakeModelServer';
import { registerRunMethods } from './runs';
import { localSpaceMeter, registerStorageMethods } from './storage';
import { openFileSession } from './testing/fileServer';
import { pendingItems } from './waits';
import { createTasks, registerTaskMethods } from './workspaces';
import {
  GIB, heldAnswer, observed, runOf, runsOf, runStates, script, startRunFixture, stateIs, toolResults, until,
  waitForEnvironmentCleanup, waitForWorkerEnd, type RunFixture,
} from './testing/runFixture';

// The run service on a Linux server with the real task environments (envctl, or Docker
// with runsc or runc): commands run inside the environment, a waiting run pauses it,
// a finished run releases it, a restart of the service leaves active runs intact, and memory
// reclaim stops a paused one and creates it again over the files it kept. Run on the
// server with `server/scripts/w8-linux-acceptance.sh`.

const imageVersion = process.env.ABU_TEST_IMAGE_VERSION;
const workspaceBase = '/var/lib/abu/workspaces';
const scratch = path.join(process.cwd(), '.agent', 'daemon-env-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const fixtures: RunFixture[] = [];

const WRITE = (id: string, file: string, content: string) => ({ id, name: 'write_file', input: { path: file, content } });
const RUN = (id: string, command: string, background?: true) => ({ id, name: 'run_command', input: { command, ...(background ? { background } : {}) } });
const approval = { calls: [RUN('call-rm', 'rm -f note.txt')] };

function decline(fixture: RunFixture, id: string) {
  const [item] = pendingItems(fixture.store, runOf(fixture, id).id);
  expect(item.kind).toBe('approval');
  fixture.service.decideApproval({ approvalId: item.id, revision: item.revision, allow: false, deviceId: null });
}

async function expectEnd(fixture: RunFixture, id: string, state = 'finished') {
  await until(fixture, () => runStates(fixture.published, id).at(-1)?.runId === runOf(fixture, id).id);
  await waitForEnvironmentCleanup(fixture.service, id);
  expect(runOf(fixture, id)).toMatchObject({ state, env_state: 'none' });
}

/** The tool result of `name` in the first request of `task` that carries one. */
function resultOf(calls: ModelCall[], task: string, name: string): string {
  const call = calls.find((entry) => JSON.stringify(entry.messages).includes(task) && toolResults(entry)[name] !== undefined);
  if (!call) throw new Error(`No ${name} result in ${task}`);
  return toolResults(call)[name];
}

const dockerServer = process.env.ABU_TEST_DOCKER_SERVER === '1' && imageVersion === 'e2e';
describe.runIf(dockerServer && (process.platform === 'linux' || process.platform === 'darwin'))('RunService with Docker', () => {
  beforeAll(async () => {
    await mkdir(scratch, { recursive: true });
    await buildWorker({ outfile: workerPath });
  }, 60_000);

  const socket = '/var/run/docker.sock';
  const cli = (...args: string[]) => execFileSync('docker', ['--host', 'unix://' + socket, ...args], { encoding: 'utf8' }).trim();
  const names = new Map<string, string>();
  const name = (id: string) => names.get(id) ?? id;
  const docker = (...args: string[]) => cli(...args.map(name));
  const container = (id: string) => cli('ps', '--no-trunc', '-aq', '--filter', 'name=^/' + name(id) + '$');
  const status = (id: string) => docker('inspect', '--format', '{{.State.Status}}', id);

  async function openDockerRun(secondAnswer: ModelAnswer = 'Done.') {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-10T08:00:00Z'));
    onTestFinished(() => { vi.useRealTimers(); });
    const local = process.platform === 'darwin';
    const data = local ? await mkdtemp(path.join(scratch, 'docker-')) : path.dirname(workspaceBase);
    const driver = local ? new DockerDriver('runc', 4 * GIB, false, { hostDirectory: data }, socket, data) : selectEnvDriver();
    if (!(driver instanceof DockerDriver)) throw new Error('Expected a Docker server');
    const held = heldAnswer();
    const interrupted = heldAnswer();
    const options = {
      scratch, workerPath, totalMemoryBytes: driver.totalMemoryBytes, driver: { envDriver: driver, imageVersion: 'e2e' },
    };
    const fixture = await startRunFixture({
      ...options,
      answer: (_, index) => index === 0 ? held.promise : index === 1 ? secondAnswer : index === 2 ? interrupted.promise : 'Done.',
    });
    const router = new MethodRouter();
    registerRunMethods(router, () => fixture.service);
    registerTaskMethods(router, createTasks(fixture.store, () => fixture.service));
    const clean = registerStorageMethods(router, fixture.store, () => fixture.service, driver, localSpaceMeter(data));
    const upgrade = async () => {
      const version = 'upgrade-' + newRequestId();
      cli('image', 'tag', 'abu-task:e2e', 'abu-task:' + version);
      onTestFinished(() => { cli('image', 'rm', 'abu-task:' + version); });
      options.driver.imageVersion = version;
      await fixture.restart();
    };
    const desk = await openFileSession(fixture.store, { router, events: fixture.events });
    const send = (conversationId: string) => desk.client.call('tasks.send', {
      conversationId, clientRequestId: newRequestId(), message: 'Prepare notes',
    });
    const a = 'w8-' + newRequestId(), b = 'w8-' + newRequestId();
    onTestFinished(async () => {
      held.release('Done.');
      interrupted.release('Done.');
      await desk.close();
      await fixture.close();
      for (const id of [a, b]) {
        if (container(id)) docker('rm', '--force', id);
        names.delete(id);
        await rm(path.join(data, 'workspaces', id), { recursive: true, force: true });
        await rm(path.join(data, 'envs', id), { recursive: true, force: true });
      }
      if (local) await rm(data, { recursive: true, force: true });
    });
    const directory = getSetting(fixture.store, 'dataDirectoryId');
    expect(directory).toMatch(/^[0-9a-f]{32}$/u);
    for (const id of [a, b]) {
      names.set(id, 'abu-' + directory + '-' + id);
      await mkdir(path.join(data, 'workspaces', id), { recursive: true });
      await mkdir(path.join(data, 'envs', id, 'skills'), { recursive: true });
      fixture.createConversation(id);
    }
    await send(a);
    await until(fixture, () => fixture.model.calls.length > 0 || stateIs(fixture, a, 'failed')());
    expect(fixture.model.calls).toHaveLength(1);
    const worker = fixture.service['attempts'].get(runOf(fixture, a).id)!.worker!;
    const remove = (id: string) => desk.client.call('conversations.delete', { id, clientRequestId: newRequestId() });
    const finish = async () => {
      const end = waitForWorkerEnd(fixture, runOf(fixture, a).id, worker.exited);
      held.release('Done.');
      expect(await end).toMatchObject({ code: 0, run: { state: 'finished', env_state: 'none' } });
    };
    const pause = async () => {
      held.release(approval);
      expect(await worker.exited).toBe(0);
      await until(fixture, stateIs(fixture, a, 'waiting', 'failed'));
      expect(runOf(fixture, a).state).toBe('waiting');
    };
    const expectFinished = (id: string) => expectEnd(fixture, id);
    return { a, b, fixture, driver, data, desk, send, clean, remove, held, interrupted, finish, pause, expectFinished, upgrade };
  }

  it('recovers an interrupted run on the same writable layer after an image upgrade', async () => {
    const { a, fixture, upgrade, held, interrupted, expectFinished } = await openDockerRun(approval);
    const original = container(a);
    docker('exec', a, 'touch', '/home/abu/installed');
    await fixture.service.halt();
    held.release('Done.');
    await upgrade();
    await until(fixture, stateIs(fixture, a, 'waiting', 'failed'));
    expect(runOf(fixture, a).state).toBe('waiting');
    expect(container(a)).toBe(original);
    expect(docker('diff', a)).toContain('/home/abu/installed');
    interrupted.release('Done.');
    decline(fixture, a);
    await expectFinished(a);
    expect(container(a)).toBe('');
  }, 60_000);

  it('resumes a paused conversation after an image upgrade and deletes its original container', async () => {
    const { a, fixture, upgrade, pause, expectFinished } = await openDockerRun();
    const original = container(a);
    await pause();
    await upgrade();
    expect(container(a)).toBe(original);
    decline(fixture, a);
    await expectFinished(a);
    expect(runsOf(fixture.store, a)).toHaveLength(1);
    expect(container(a)).toBe('');
  }, 60_000);

  it('deletes an old image container without resuming the conversation', async () => {
    const { a, upgrade, pause, remove, clean } = await openDockerRun();
    await pause();
    await upgrade();
    await remove(a);
    await clean();
    expect(container(a)).toBe('');
  }, 60_000);

  it('records cleanup per conversation when a foreign container blocks the first deletion', async () => {
    const { a: blocked, b: free, fixture, pause, send, expectFinished, remove, clean } = await openDockerRun();
    await pause();
    await send(free);
    await expectFinished(free);
    docker('rm', '--force', blocked);
    const other = docker('create', '--network=none', '--name', blocked, 'abu-task:e2e');
    await remove(blocked);
    await remove(free);
    const logged = vi.spyOn(console, 'error');
    onTestFinished(() => { logged.mockRestore(); });
    await clean();
    expect(logged).toHaveBeenCalledWith('Removing deleted conversation failed', blocked, expect.any(Error));
    expect(container(blocked)).toBe(other);
    expect(container(free)).toBe('');
    const deletedAt = (id: string) => fixture.store.db.prepare('SELECT files_deleted_at FROM conversations WHERE id=?').get(id)?.files_deleted_at;
    expect(deletedAt(blocked)).toBeNull();
    expect(deletedAt(free)).toBe(fixture.store.now());
    expect(existsSync(path.join(fixture.store.dataDir, 'conversations', blocked))).toBe(true);
    expect(existsSync(path.join(fixture.store.dataDir, 'conversations', free))).toBe(false);
    docker('rm', blocked);
    await vi.advanceTimersByTimeAsync(30_000);
    await clean();
    expect(deletedAt(blocked)).toBe(fixture.store.now());
  }, 60_000);

  it('keeps the directory identity on restart and reports an occupied name until it is released', async () => {
    const { a, fixture, finish, send, expectFinished } = await openDockerRun();
    await finish();
    const original = name(a);
    expect(original).toMatch(/^abu-[0-9a-f]{32}-w8-/u);
    expect(container(a)).toBe('');
    const other = docker('create', '--network=none', '--name', a, 'abu-task:e2e');
    await fixture.restart();
    expect('abu-' + getSetting(fixture.store, 'dataDirectoryId') + '-' + a).toBe(original);
    await send(a);
    await expectEnd(fixture, a, 'failed');
    expect(runOf(fixture, a)).toMatchObject({ state: 'failed', error: expect.stringContaining('container name is in use') });
    expect(container(a)).toBe(other);
    expect(status(a)).toBe('created');
    docker('rm', a);
    await send(a);
    await expectFinished(a);
    expect(container(a)).toBe('');
  }, 60_000);

  it('finishes after the task container exits, drains the queue and creates a fresh container', async () => {
    const { a, b, fixture, desk, send, clean, remove, interrupted, finish } = await openDockerRun();
    await send(b);
    expect(runOf(fixture, b).state).toBe('queued');
    const original = container(a);
    docker('stop', '--time', '0', a);
    expect(status(a)).toBe('exited');
    await finish();
    expect(runOf(fixture, a)).toMatchObject({ state: 'finished', env_state: 'none' });
    expect(container(a)).toBe('');
    expect(fixture.service['handles'].has(a)).toBe(false);
    await expectEnd(fixture, b);
    expect(runStates(fixture.published, b).map(event => event.state)).toEqual(['queued', 'running', 'finished']);
    expect(fixture.store.db.prepare('SELECT * FROM run_queue').all()).toEqual([]);
    expect(await desk.client.call('tasks.stop', { conversationId: a, clientRequestId: newRequestId() })).toEqual({ ok: true });
    await send(a);
    await until(fixture, () => fixture.model.calls.length === 3 || stateIs(fixture, a, 'failed')());
    expect(fixture.model.calls).toHaveLength(3);
    expect(container(a)).not.toBe(original);
    expect(status(a)).toBe('running');
    expect(container(b)).toBe('');
    await remove(b);
    await clean();
    expect(container(b)).toBe('');
    expect(fixture.service['handles'].has(b)).toBe(false);
    docker('stop', '--time', '0', a);
    await fixture.restart();
    interrupted.release('Done.');
    await expectEnd(fixture, a);
    expect(runsOf(fixture.store, a).map(run => run.state)).toEqual(['finished', 'finished']);
    expect(container(a)).toBe('');
  }, 60_000);

  it.each(['removed', 'replaced'])('isolates an interrupted run whose container was %s', async mode => {
    const { a, b, fixture, send, held, interrupted, expectFinished } = await openDockerRun();
    await send(b);
    await fixture.service.halt();
    held.release('Done.');
    docker('rm', '--force', a);
    const replacement = mode === 'replaced' ? docker('create', '--network=none', '--name', a, 'abu-task:e2e') : '';
    await fixture.restart();
    await expectFinished(b);
    await waitForEnvironmentCleanup(fixture.service, a);
    expect(runOf(fixture, a)).toMatchObject({ state: 'failed', env_state: replacement ? 'reclaimed' : 'none' });
    expect(fixture.store.db.prepare('SELECT * FROM run_queue').all()).toEqual([]);
    await fixture.restart();
    expect(fixture.model.calls).toHaveLength(2);
    expect(container(a)).toBe(replacement);
    if (replacement) expect(status(a)).toBe('created');
    else {
      interrupted.release('Done.');
      await send(a);
      await expectFinished(a);
      expect(container(a)).toBe('');
    }
  }, 60_000);

  it('fails only the interrupted run when Docker finishes removal while it waits for a slot', async () => {
    const { a, b, fixture, send, held, interrupted, expectFinished } = await openDockerRun();
    await send(b);
    await fixture.service.halt();
    held.release('Done.');
    await fixture.restart();
    expect(runOf(fixture, a).state).toBe('queued');
    docker('rm', '--force', a);
    interrupted.release('Done.');
    await expectFinished(b);
    await expectEnd(fixture, a, 'failed');
    expect(runOf(fixture, a).error).toContain('Environment is missing');
    expect(container(a)).toBe('');
    await send(a);
    await expectFinished(a);
  }, 60_000);

  it('keeps the worker result and drains the queue after external removal', async () => {
    const { a, b, fixture, send, finish, expectFinished, remove, clean } = await openDockerRun();
    await send(b);
    docker('rm', '--force', a);
    await finish();
    expect(runOf(fixture, a)).toMatchObject({ state: 'finished', env_state: 'none' });
    expect(fixture.service['handles'].has(a)).toBe(false);
    await expectFinished(b);
    await remove(a);
    await clean();
    expect(runOf(fixture, a).env_state).toBe('none');
  }, 60_000);

  it('runs the same conversation number in two data directories on one Docker engine', async () => {
    const { a, fixture, driver, data, pause, remove, clean } = await openDockerRun();
    await pause();
    const other = await mkdtemp(path.join(data, 'other-'));
    const mount = driver['mount'];
    const child = path.basename(other);
    const otherMount = 'volume' in mount
      ? { volume: mount.volume, subpath: path.posix.join(mount.subpath ?? '', child) }
      : { hostDirectory: path.posix.join(mount.hostDirectory, child) };
    const second = new DockerDriver(driver['runtime'], driver.totalMemoryBytes, driver['quota'], otherMount, socket, other);
    const next = await startRunFixture({
      scratch, workerPath, totalMemoryBytes: driver.totalMemoryBytes, driver: { envDriver: second, imageVersion: 'e2e' },
      answer: () => approval,
    });
    const otherName = 'abu-' + getSetting(next.store, 'dataDirectoryId') + '-' + a;
    onTestFinished(async () => {
      await next.close();
      if (container(otherName)) cli('rm', '--force', otherName);
      await rm(other, { recursive: true });
    });
    await mkdir(path.join(other, 'workspaces', a), { recursive: true });
    await mkdir(path.join(other, 'envs', a, 'skills'), { recursive: true });
    next.createConversation(a);
    next.service.enqueue({ conversationId: a, source: 'user', message: 'Second directory', hidden: false });
    await until(next, stateIs(next, a, 'waiting', 'failed'));
    expect(runOf(next, a).state).toBe('waiting');
    expect(getSetting(next.store, 'dataDirectoryId')).not.toBe(getSetting(fixture.store, 'dataDirectoryId'));
    expect(status(otherName)).toBe('paused');
    expect(container(otherName)).not.toBe(container(a));
    await remove(a);
    await clean();
    expect(container(a)).toBe('');
    expect(status(otherName)).toBe('paused');
  }, 60_000);

  it('refuses to clean a namesake from another data directory', async () => {
    const { a, fixture, driver, data, pause, remove, clean } = await openDockerRun();
    docker('stop', '-t', '0', a);
    await pause();
    docker('rm', a);
    const other = await mkdtemp(path.join(data, 'other-'));
    onTestFinished(() => rm(other, { recursive: true }));
    await mkdir(path.join(other, 'workspaces', a), { recursive: true });
    await mkdir(path.join(other, 'envs', a, 'skills'), { recursive: true });
    const mount = driver['mount'];
    const child = path.basename(other);
    const otherMount = 'volume' in mount
      ? { volume: mount.volume, subpath: path.posix.join(mount.subpath ?? '', child) }
      : { hostDirectory: path.posix.join(mount.hostDirectory, child) };
    const restored = new DockerDriver(driver['runtime'], driver.totalMemoryBytes, driver['quota'], otherMount, socket, other);
    const handle = await restored.create(a, {
      workspace: { kind: 'empty', id: a }, imageVersion: 'e2e', imageKind: 'task', limits: environmentLimits(driver.totalMemoryBytes),
    });
    await handle.reclaim();
    cli('rename', a, name(a));
    const before = container(a);
    const logged = vi.spyOn(console, 'error');
    onTestFinished(() => { logged.mockRestore(); });
    decline(fixture, a);
    await until(fixture, () => runStates(fixture.published, a).at(-1)?.state === 'failed');
    await waitForEnvironmentCleanup(fixture.service, a);
    await remove(a);
    await clean();
    expect(container(a)).toBe(before);
    expect(status(a)).toBe('exited');
    expect(logged.mock.calls.filter(([, id, error]) => id === a && error?.message === 'Environment binding changed')).toHaveLength(1);
    expect(runsOf(fixture.store, a)[0].env_state).toBe('reclaimed');
  }, 60_000);

  it('starts another task while a deleted conversation is being cleaned', async () => {
    const { a, b, fixture, pause, send, remove, clean, expectFinished } = await openDockerRun();
    await pause();
    const [previous] = fixture.service['pausedEnvironments']();
    await remove(a);
    expect.soft(fixture.service['pausedEnvironments']()).toEqual([]);
    await Promise.all([clean(), send(b)]);
    await expectFinished(b);
    expect(container(a)).toBe('');
    expect(await previous.memoryCurrent()).toBe(0);
    await previous.reclaim();
    expect(runOf(fixture, a).env_state).toBe('none');
  }, 60_000);

  it('records a concurrent Docker pause and starts the queued task', async () => {
    const { a, b, fixture, pause: waitForApproval, send, expectFinished } = await openDockerRun();
    const handle = fixture.service['handles'].get(a)!;
    const pause = handle.pause;
    vi.spyOn(handle, 'pause').mockImplementationOnce(async () => {
      docker('pause', a);
      await pause();
    });
    await send(b);
    await waitForApproval();
    expect(runOf(fixture, a)).toMatchObject({ state: 'waiting', env_state: 'paused' });
    expect(status(a)).toBe('paused');
    await expectFinished(b);
  }, 60_000);

  it('uses the running container when another Docker client resumes it first', async () => {
    const { a, fixture, pause, expectFinished } = await openDockerRun();
    await pause();
    const handle = fixture.service['handles'].get(a)!;
    const resume = handle.resume;
    vi.spyOn(handle, 'resume').mockImplementationOnce(async () => {
      docker('unpause', a);
      await resume();
    });
    decline(fixture, a);
    await expectFinished(a);
    expect(fixture.model.calls).toHaveLength(2);
    expect(container(a)).toBe('');
  }, 60_000);
});

describe.runIf(process.platform === 'linux' && imageVersion !== undefined)('RunService in real task environments', () => {
  let driver: EnvDriver;
  /** Commands started in the environments, for `until`. */
  let commands = 0;

  beforeAll(async () => {
    await mkdir(scratch, { recursive: true });
    await buildWorker({ outfile: workerPath });
    driver = observed(selectEnvDriver(), () => { commands += 1; });
  }, 120_000);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-10T08:00:00Z'));
    commands = 0;
  });

  afterEach(async () => {
    for (const fixture of fixtures.splice(0)) await fixture.close();
    vi.useRealTimers();
  });

  async function open(options: { answer: Parameters<typeof startRunFixture>[0]['answer']; totalMemoryBytes?: number }): Promise<RunFixture> {
    const fixture = await startRunFixture({ workerPath, scratch, driver: { envDriver: driver, imageVersion: imageVersion! }, ...options });
    fixtures.push(fixture);
    return fixture;
  }

  /** A conversation with its empty workspace folder; its environment goes when the test ends. */
  async function conversation(fixture: RunFixture, title = 'Report'): Promise<string> {
    const id = `w8-${randomUUID().slice(0, 8)}`;
    const workspace = path.join(workspaceBase, id);
    await mkdir(workspace);
    await chmod(workspace, 0o770);
    fixture.createConversation(id, title);
    onTestFinished(async () => {
      const kept = runsOf(fixture.store, id).some((run) => run.env_state === 'running' || run.env_state === 'paused');
      if (kept) await (await driver.open(id)).destroy();
      await rm(workspace, { recursive: true, force: true });
    });
    return id;
  }

  it('removes the environment after a run and mounts the same workspace in the next one', async () => {
    const fixture = await open({ answer: script({
      // A later request of the conversation carries the earlier task's text too.
      TASK_TWO: [{ calls: [RUN('call-read', 'cat note.txt')] }, 'Read.'],
      TASK_ONE: [{ calls: [WRITE('call-write', 'note.txt', 'REAL_ENV_MARKER')] }, 'Written.'],
    }) });
    const id = await conversation(fixture);
    fixture.service.enqueue({ conversationId: id, source: 'user', message: 'TASK_ONE', hidden: false });
    await expectEnd(fixture, id);

    fixture.service.enqueue({ conversationId: id, source: 'user', message: 'TASK_TWO', hidden: false });
    await expectEnd(fixture, id);
    expect(runsOf(fixture.store, id)).toHaveLength(2);
    expect(resultOf(fixture.model.calls, 'TASK_TWO', 'run_command')).toContain('REAL_ENV_MARKER');
  }, 300_000);

  it('runs an approved command after the wait, in the environment it paused', async () => {
    const fixture = await open({ answer: script({
      TASK_RM: [{ calls: [WRITE('call-write', 'note.txt', 'x')] }, { calls: [RUN('call-rm', 'rm -f note.txt')] }, { calls: [RUN('call-ls', 'ls -a')] }, 'Removed.'],
    }) });
    const id = await conversation(fixture);
    fixture.service.enqueue({ conversationId: id, source: 'user', message: 'TASK_RM', hidden: false });
    await until(fixture, stateIs(fixture, id, 'waiting'));
    expect(runOf(fixture, id).env_state).toBe('paused');
    const [item] = pendingItems(fixture.store, runOf(fixture, id).id);
    expect(item.kind).toBe('approval');
    fixture.service.decideApproval({ approvalId: item.id, revision: item.revision, allow: true, deviceId: null });
    await until(fixture, stateIs(fixture, id, 'finished'));
    expect(resultOf(fixture.model.calls, 'TASK_RM', 'run_command')).not.toContain('note.txt');
  }, 300_000);

  it('leaves the environment running across a restart and notes the command the restart cut off', async () => {
    const fixture = await open({ answer: script({ TASK_SLEEP: [{ calls: [RUN('call-sleep', 'sleep 600')] }, 'Noted.'] }) });
    const id = await conversation(fixture);
    fixture.service.enqueue({ conversationId: id, source: 'user', message: 'TASK_SLEEP', hidden: false });
    await until(fixture, () => commands === 1);
    await fixture.restart();
    await expectEnd(fixture, id);
    expect(toolResults(fixture.model.calls[1]).run_command).toContain('The server restarted and this command was interrupted.');
  }, 300_000);

  it('sends a model request a restart cut off again, in the environment the run already had', async () => {
    const held = heldAnswer();
    const fixture = await open({ answer: script({
      TASK_RESEND: [{ calls: [WRITE('call-write', 'before.txt', 'BEFORE_MARKER')] }, () => held.promise, { calls: [RUN('call-read', 'cat before.txt')] }, 'Done.'],
    }) });
    const id = await conversation(fixture);
    fixture.service.enqueue({ conversationId: id, source: 'user', message: 'TASK_RESEND', hidden: false });
    await until(fixture, () => fixture.model.calls.length === 2);
    await fixture.restart();
    await until(fixture, stateIs(fixture, id, 'finished'));
    expect(resultOf(fixture.model.calls, 'TASK_RESEND', 'run_command')).toContain('BEFORE_MARKER');
  }, 300_000);

  it('on a 2 GB budget stops the paused environment that holds memory, and creates it again with its files', async () => {
    const fixture = await open({
      totalMemoryBytes: 2 * GIB,
      answer: script({
        TASK_HOLD: [{ calls: [
          WRITE('call-file', 'layer.txt', 'LAYER_MARKER'),
          RUN('call-hold', 'python3 -c "import time; b = bytearray(700 * 2 ** 20); time.sleep(3600)"', true),
        ] }, { calls: [RUN('call-wait', 'sleep 5')] }, approval, { calls: [RUN('call-back', 'cat layer.txt')] }, 'Back.'],
        TASK_OTHER: ['Other done.'],
      }),
    });
    const a = await conversation(fixture, 'Holder');
    const b = await conversation(fixture, 'Other');
    fixture.service.enqueue({ conversationId: a, source: 'user', message: 'TASK_HOLD', hidden: false });
    await until(fixture, stateIs(fixture, a, 'waiting'));
    fixture.service.enqueue({ conversationId: b, source: 'user', message: 'TASK_OTHER', hidden: false });
    await until(fixture, stateIs(fixture, b, 'finished'));
    expect(runOf(fixture, a).env_state).toBe('reclaimed');

    decline(fixture, a);
    await expectEnd(fixture, a);
    expect(toolResults(fixture.model.calls.at(-1)!).run_command).toContain('LAYER_MARKER');
  }, 300_000);
});
