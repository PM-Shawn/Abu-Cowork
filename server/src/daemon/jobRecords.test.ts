import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EnvBackgroundJobs } from '../env/backgroundJobs';
import type { EnvHandle, ExecSession } from '../env/driver';
import { openStore, type Store } from '../store/store';
import { JobRecords } from './jobRecords';
import { LocalEnvDriver } from './testing/localEnvDriver';

const scratch = path.join(process.cwd(), '.agent');
let directory: string;
let store: Store;
let env: LocalEnvDriver;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  directory = mkdtempSync(path.join(scratch, 'jobs-'));
  store = openStore(path.join(directory, 'abu.db'), () => 0);
  env = new LocalEnvDriver(path.join(directory, 'env'));
});

afterEach(() => {
  for (const environment of env.environments.values()) for (const child of environment.processes) child.kill('SIGKILL');
  store.close();
  rmSync(directory, { recursive: true, force: true });
  vi.useRealTimers();
});

/** The environment's handle, with the first output of each command reported. */
function watched(handle: EnvHandle): { handle: Pick<EnvHandle, 'exec'>; printed: Promise<void> } {
  const { promise, resolve } = Promise.withResolvers<void>();
  return {
    handle: {
      exec: (cmd, opts): ExecSession => {
        const session = handle.exec(cmd, opts);
        // Listeners run in the order they were added: the jobs' own listener has the chunk first.
        queueMicrotask(() => session.stdout.once('data', () => resolve()));
        return session;
      },
    },
    printed: promise,
  };
}

const start = { toolUseId: 'call-bg', cmd: ['/bin/sh', '-c', 'echo BG_MARKER; sleep 30'], cwd: '/workspace', env: {},
  timeoutMs: 1_000, maxOutputBytes: 1024 * 1024, background: true as const };

it('keeps what a background command printed across a restart and reads it as interrupted', async () => {
  const handle = await env.create('c1');
  const { handle: exec, printed } = watched(handle);
  const records = new JobRecords(store);
  const { jobId } = new EnvBackgroundJobs(exec, records, 'c1').start(start);
  await printed;
  // While the command runs, its record reaches SQLite a second after it changed.
  expect(store.db.prepare('SELECT COUNT(*) AS count FROM background_jobs').get()).toEqual({ count: 0 });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(JSON.parse((store.db.prepare('SELECT record FROM background_jobs').get() as { record: string }).record))
    .toMatchObject({ jobId, output: 'BG_MARKER\n', done: false });

  // The daemon that comes after the restart reads the table and opens the environment again.
  const after = new EnvBackgroundJobs(handle, new JobRecords(store), 'c1');
  expect(after.read({ jobId, offset: 0 })).toMatchObject({
    output: 'BG_MARKER\n', done: true, interrupted: true, status: 'interrupted', exitCode: null,
  });
  // The same tool use gets the same command back.
  expect(after.start(start)).toEqual({ jobId });
});

it('writes a record at once when its command ends or the record goes', async () => {
  const records = new JobRecords(store);
  const row = { scope: 'c1', status: 'completed' as const, settleOrder: 1, jobId: 'bg-1', toolUseId: 't', output: 'x', nextOffset: 1, done: true, interrupted: false, exitCode: 0 };
  records.set('bg-1', row);
  expect(new JobRecords(store).get('bg-1')).toEqual(row);
  records.delete('bg-1');
  expect(new JobRecords(store).get('bg-1')).toBeUndefined();
});

it('writes what changed when the run service halts, and nothing a command does after that', () => {
  const records = new JobRecords(store);
  const row = { scope: 'c1', status: 'running' as const, settleOrder: 0, jobId: 'bg-1', toolUseId: 't', output: 'x', nextOffset: 1, done: false, interrupted: false, exitCode: null };
  records.set('bg-1', row);
  records.close();
  expect(new JobRecords(store).get('bg-1')).toEqual(row);
  // The command ends after the halt: the next service reads the record the halt left.
  records.set('bg-1', { ...row, status: 'completed', done: true, exitCode: 0 });
  expect(new JobRecords(store).get('bg-1')).toEqual(row);
});
