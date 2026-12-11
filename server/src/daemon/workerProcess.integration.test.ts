import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { hasServiceCapabilities, testDir } from '../testing/fixtures';
import { spawnWorker, workerCommand } from './workerProcess';

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (cleanup.length) cleanup.pop()!();
});

function directory() {
  const dir = testDir();
  cleanup.push(dir.remove);
  return dir.path;
}

/** Starts a worker that runs `source` and exits, and waits for its exit code. */
async function runWorker(dir: string, source: string) {
  writeFileSync(join(dir, 'worker.mjs'), source);
  const worker = spawnWorker({
    workerPath: join(dir, 'worker.mjs'), dataDir: dir, resourceDir: dir,
    handler: { request: async (method) => { throw new Error('Unexpected request ' + method); }, notify: () => {} },
  });
  return { code: await worker.exited, stderr: worker.stderr() };
}

it('starts the worker directly, or under the service\'s setpriv with every capability set cleared', () => {
  expect(workerCommand('/opt/abu/current/bin/abu-worker.mjs', undefined))
    .toEqual([process.execPath, ['/opt/abu/current/bin/abu-worker.mjs']]);
  expect(workerCommand('/opt/abu/current/bin/abu-worker.mjs', '/usr/bin/setpriv')).toEqual(['/usr/bin/setpriv', [
    '--inh-caps=-all', '--ambient-caps=-all', '--bounding-set=-all', '--no-new-privs', '--', process.execPath, '/opt/abu/current/bin/abu-worker.mjs',
  ]]);
});

it('starts the worker through the setpriv the service names', async () => {
  const dir = directory();
  const setpriv = join(dir, 'setpriv');
  // Records its arguments, then runs the command after `--` as setpriv would.
  writeFileSync(setpriv, '#!/bin/sh\nprintf "%s\\n" "$@" > setpriv-args\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  vi.stubEnv('ABU_WORKER_SETPRIV', setpriv);
  const result = await runWorker(dir, "import { writeFileSync } from 'node:fs';\nwriteFileSync('started', process.argv[1]);\n");
  expect(result).toEqual({ code: 0, stderr: '' });
  expect(readFileSync(join(dir, 'setpriv-args'), 'utf8').trim().split('\n'))
    .toEqual(['--inh-caps=-all', '--ambient-caps=-all', '--bounding-set=-all', '--no-new-privs', '--', process.execPath, join(dir, 'worker.mjs')]);
  expect(readFileSync(join(dir, 'started'), 'utf8')).toBe(join(dir, 'worker.mjs'));
});

it('starts the worker directly when the service names no setpriv', async () => {
  const dir = directory();
  vi.stubEnv('ABU_WORKER_SETPRIV', undefined);
  const result = await runWorker(dir, "import { writeFileSync } from 'node:fs';\nwriteFileSync('started', String(process.ppid));\n");
  expect(result).toEqual({ code: 0, stderr: '' });
  expect(readFileSync(join(dir, 'started'), 'utf8')).toBe(String(process.pid));
});

// Runs on Linux as the daemon does: a non-root account holding abu.service's capabilities.
it.runIf(hasServiceCapabilities())('runs the worker with no effective, permitted or ambient capabilities and no new privileges', async () => {
  const dir = directory();
  vi.stubEnv('ABU_WORKER_SETPRIV', execFileSync('sh', ['-c', 'command -v setpriv'], { encoding: 'utf8' }).trim());
  const result = await runWorker(dir, "import { readFileSync, writeFileSync } from 'node:fs';\n"
    + "writeFileSync('capabilities', readFileSync('/proc/self/status', 'utf8'));\n");
  expect(result).toEqual({ code: 0, stderr: '' });
  const status = readFileSync(join(dir, 'capabilities'), 'utf8');
  for (const set of ['CapEff', 'CapPrm', 'CapAmb']) {
    expect(BigInt('0x' + new RegExp(`^${set}:\\s*([0-9a-f]+)$`, 'mu').exec(status)![1]), set).toBe(0n);
  }
  expect(/^NoNewPrivs:\s*(\d)$/mu.exec(status)![1]).toBe('1');
});
