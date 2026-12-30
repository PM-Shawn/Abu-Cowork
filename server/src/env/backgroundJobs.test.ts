import { PassThrough, Writable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { EnvBackgroundJobs, type EnvJobRecord } from './backgroundJobs';

const input = { toolUseId: 'use-1', cmd: ['/bin/echo', 'hi'], cwd: '/workspace', env: {}, timeoutMs: 30000,
  maxOutputBytes: 1024, background: true as const };

function commandExit() {
  let resolve!: (code: number) => void;
  const promise = new Promise<number>(done => { resolve = done; });
  return { promise, resolve };
}

it('saves received output, reads by offset, and reports interruption after an environment restart', async () => {
  const stdout = new PassThrough(), stderr = new PassThrough();
  const ended = commandExit();
  const terminate = vi.fn(async () => { ended.resolve(137); });
  const env = { exec: vi.fn(() => ({ stdout, stderr, exit: ended.promise, terminate })) };
  const records = new Map<string, EnvJobRecord>();
  const jobs = new EnvBackgroundJobs(env, records);
  const { jobId } = jobs.start(input);
  stdout.write('hello');
  stderr.write(' world');
  expect(jobs.read({ jobId, offset: 5 })).toMatchObject({ output: ' world', nextOffset: 11, done: false });
  const restarted = new EnvBackgroundJobs(env, records);
  expect(restarted.start(input)).toEqual({ jobId });
  expect(env.exec).toHaveBeenCalledTimes(1);
  expect(restarted.read({ jobId, offset: 0 })).toMatchObject({ output: 'hello world', interrupted: true, done: true, status: 'interrupted' });
  await jobs.stop({ jobId });
  ended.resolve(137);
  stdout.end(); stderr.end();
});

it('terminates the session and retains its final exit code and limited output', async () => {
  const stdout = new PassThrough(), stderr = new PassThrough();
  const ended = commandExit();
  const terminate = vi.fn(async () => { ended.resolve(137); });
  const jobs = new EnvBackgroundJobs({ exec: () => ({ stdout, stderr, exit: ended.promise, terminate }) }, new Map());
  const { jobId } = jobs.start({ ...input, maxOutputBytes: 4 });
  stdout.write('abcdef');
  await jobs.stop({ jobId });
  expect(terminate).toHaveBeenCalledOnce();
  expect(jobs.read({ jobId, offset: 0 })).toEqual({ output: 'cdef', nextOffset: 6, truncated: true,
    done: true, exitCode: 137, interrupted: false, status: 'stopped' });
  stdout.end(); stderr.end();
});

it.each([
  ['keeps the exit code of a command that ends without reading its input', () => Promise.resolve(3),
    { done: true, exitCode: 3, interrupted: false, status: 'failed' }],
  ['reports a command with input that could not start as interrupted', () => Promise.reject(new Error('Unknown input stream')),
    { done: true, exitCode: null, interrupted: true, status: 'interrupted' }],
] as const)('%s', async (_name, exit, result) => {
  const stdin = new Writable({ write(_data, _encoding, done) { done(new Error('Broken pipe (os error 32)')); } });
  const closed = new Promise<void>(resolve => stdin.once('close', resolve));
  const ended = closed.then(exit);
  const jobs = new EnvBackgroundJobs({
    exec: () => ({ stdin, stdout: new PassThrough(), stderr: new PassThrough(), exit: ended, terminate: vi.fn() }),
  }, new Map());
  const { jobId } = jobs.start({ ...input, stdin: Buffer.from('unread').toString('base64') });
  await vi.waitFor(() => expect(jobs.read({ jobId, offset: 0 })).toMatchObject(result));
});

it('isolates job ownership and prunes by completion order within and across conversations', async () => {
  const journal = new Map<string, EnvJobRecord>();
  for (let scope = 0; scope < 6; scope++) {
    const env = { exec: () => ({ stdout: new PassThrough(), stderr: new PassThrough(), exit: Promise.resolve(0), terminate: vi.fn() }) };
    const jobs = new EnvBackgroundJobs(env, journal, String(scope));
    for (let job = 0; job < 22; job++) {
      const { jobId } = jobs.start({ ...input, toolUseId: String(job) });
      await Promise.resolve();
      expect(jobs.read({ jobId, offset: 0 }).status).toBe('completed');
    }
    expect([...journal.values()].filter(row => row.scope === String(scope))).toHaveLength(20);
  }
  expect(journal.size).toBe(100);
  expect([...journal.values()].some(row => row.scope === '0')).toBe(false);
});
