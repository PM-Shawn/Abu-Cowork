import { randomUUID } from 'node:crypto';
import { chmod, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import type { EnvDriver } from '../env/driver';
import { selectEnvDriver } from '../env/select';
import type { ModelCall } from '../worker/testing/fakeModelServer';
import { pendingItems } from './waits';
import {
  GIB, heldAnswer, observed, runOf, runsOf, script, startRunFixture, stateIs, toolResults, until, type RunFixture,
} from './testing/runFixture';

// The run service on a Linux server with the real task environments (envctl, or Docker
// with runsc or runc): commands run inside the environment, a finished run pauses it,
// the next run resumes it, a restart of the service leaves it running, and memory
// reclaim stops a paused one and creates it again over the files it kept. Run on the
// server with `server/scripts/w8-linux-acceptance.sh`.

const imageVersion = process.env.ABU_TEST_IMAGE_VERSION;
const workspaceBase = '/var/lib/abu/workspaces';
const scratch = path.join(process.cwd(), '.agent', 'daemon-env-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const fixtures: RunFixture[] = [];

const WRITE = (id: string, file: string, content: string) => ({ id, name: 'write_file', input: { path: file, content } });
const RUN = (id: string, command: string, background?: true) => ({ id, name: 'run_command', input: { command, ...(background ? { background } : {}) } });

/** The tool result of `name` in the first request of `task` that carries one. */
function resultOf(calls: ModelCall[], task: string, name: string): string {
  const call = calls.find((entry) => JSON.stringify(entry.messages).includes(task) && toolResults(entry)[name] !== undefined);
  if (!call) throw new Error(`No ${name} result in ${task}`);
  return toolResults(call)[name];
}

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

  it('pauses the environment after a run and resumes it with its files for the next run', async () => {
    const fixture = await open({ answer: script({
      // A later request of the conversation carries the earlier task's text too.
      TASK_TWO: [{ calls: [RUN('call-read', 'cat note.txt')] }, 'Read.'],
      TASK_ONE: [{ calls: [WRITE('call-write', 'note.txt', 'REAL_ENV_MARKER')] }, 'Written.'],
    }) });
    const id = await conversation(fixture);
    fixture.service.enqueue({ conversationId: id, source: 'user', message: 'TASK_ONE', hidden: false });
    await until(fixture, stateIs(fixture, id, 'finished'));
    expect(runOf(fixture, id).env_state).toBe('paused');

    fixture.service.enqueue({ conversationId: id, source: 'user', message: 'TASK_TWO', hidden: false });
    await until(fixture, () => runsOf(fixture.store, id).length === 2 && runOf(fixture, id).state === 'finished');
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
    await until(fixture, stateIs(fixture, id, 'finished'));
    expect(toolResults(fixture.model.calls[1]).run_command).toContain('The server restarted and this command was interrupted.');
    expect(runOf(fixture, id).env_state).toBe('paused');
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
        TASK_BACK: [{ calls: [RUN('call-back', 'cat layer.txt')] }, 'Back.'],
        TASK_HOLD: [{ calls: [
          WRITE('call-file', 'layer.txt', 'LAYER_MARKER'),
          RUN('call-hold', 'python3 -c "import time; b = bytearray(700 * 2 ** 20); time.sleep(3600)"', true),
        ] }, { calls: [RUN('call-wait', 'sleep 5')] }, 'Holding.'],
        TASK_OTHER: ['Other done.'],
      }),
    });
    const a = await conversation(fixture, 'Holder');
    const b = await conversation(fixture, 'Other');
    fixture.service.enqueue({ conversationId: a, source: 'user', message: 'TASK_HOLD', hidden: false });
    await until(fixture, stateIs(fixture, a, 'finished'));
    fixture.service.enqueue({ conversationId: b, source: 'user', message: 'TASK_OTHER', hidden: false });
    await until(fixture, stateIs(fixture, b, 'finished'));
    expect(runOf(fixture, a).env_state).toBe('reclaimed');

    fixture.service.enqueue({ conversationId: a, source: 'user', message: 'TASK_BACK', hidden: false });
    await until(fixture, () => runsOf(fixture.store, a).length === 2 && runOf(fixture, a).state === 'finished');
    expect(resultOf(fixture.model.calls, 'TASK_BACK', 'run_command')).toContain('LAYER_MARKER');
  }, 300_000);
});
