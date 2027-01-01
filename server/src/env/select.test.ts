import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { statSync } from 'node:fs';
import { ChildProcess, execFile, execFileSync } from 'node:child_process';
import { selectEnvDriver, selectProbeDriver } from './select';
import { DockerDriver } from './dockerDriver';
import { RunscDriver } from './runscDriver';

vi.mock('node:fs', async original => ({ ...await original<typeof import('node:fs')>(), statSync: vi.fn() }));
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), execFile: vi.fn(), execFileSync: vi.fn() }));
beforeEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
afterEach(() => { vi.unstubAllEnvs(); });

it('selects envctl when its Unix socket exists', () => {
  vi.mocked(statSync).mockReturnValue({ isSocket: () => true } as ReturnType<typeof statSync>);
  expect(selectEnvDriver()).toBeInstanceOf(RunscDriver);
  expect(execFileSync).not.toHaveBeenCalled();
});

it('uses the remaining probe time on both Docker selection commands', async () => {
  vi.mocked(statSync).mockReturnValue(undefined as unknown as ReturnType<typeof statSync>);
  vi.stubEnv('ABU_DATA_VOLUME', undefined);
  vi.stubEnv('ABU_HOST_DATA_DIR', undefined);
  vi.stubEnv('ABU_TASK_RUNTIME', 'runc');
  const info = { Runtimes: { runc: {} }, MemTotal: 8 * 2 ** 30, CgroupVersion: '2' };
  const mounts = [{ Destination: '/var/lib/abu', Type: 'volume', Name: 'abu-data', RW: true }];
  const abort = new AbortController();
  let remaining = 60_000;
  const options: { timeout: number; signal: AbortSignal }[] = [];
  vi.mocked(execFile).mockImplementation(((exe: string, args: string[], opts: typeof options[number],
    done: (error: null, stdout: string) => void) => {
    expect(exe).toBe('docker');
    options.push(opts);
    remaining -= 15_000;
    done(null, JSON.stringify(args.includes('info') ? info : { mounts, configured: null }));
  }) as unknown as typeof execFile);
  expect(await selectProbeDriver(abort.signal, () => remaining)).toBeInstanceOf(DockerDriver);
  expect(options.map(item => item.timeout)).toEqual([60_000, 45_000]);
  expect(options.every(item => item.signal === abort.signal)).toBe(true);
});

it.each(['abort', 'deadline', 'other signal', 'command timeout', 'own signal'])(
  'classifies Docker selection failures by source at %s', async mode => {
    vi.mocked(statSync).mockReturnValue(undefined as unknown as ReturnType<typeof statSync>);
    const stop = new AbortController();
    let remaining = 60_000;
    const cause = mode === 'other signal' ? AbortSignal.abort().reason : undefined;
    const failure = mode === 'command timeout'
      ? Object.assign(new Error('Docker was killed'), { killed: true, signal: 'SIGKILL' as const, code: null })
      : Object.assign(new Error('Docker query failed', { cause }), { code: 'EIO' });
    vi.mocked(execFile).mockImplementationOnce((_cmd, _args, _opts, done) => {
      if (mode === 'deadline' || mode === 'command timeout') remaining = 0;
      else stop.abort();
      done!(mode === 'own signal' ? new Error('aborted', { cause: stop.signal.reason }) : failure, '', '');
      return new ChildProcess();
    });
    const selection = selectProbeDriver(stop.signal, () => remaining);
    if (mode === 'own signal') await expect(selection).resolves.toBeNull();
    else if (mode === 'command timeout') await expect(selection).rejects.toMatchObject({ name: 'TimeoutError', cause: failure });
    else await expect(selection).rejects.toBe(failure);
  },
);

it('rejects a non-socket envctl entry', () => {
  vi.mocked(statSync).mockReturnValue({ isSocket: () => false } as ReturnType<typeof statSync>);
  expect(() => selectEnvDriver()).toThrow('Invalid envctl socket');
});

it('requires the configured runtime from the Docker daemon', () => {
  vi.mocked(statSync).mockReturnValue(undefined as unknown as ReturnType<typeof statSync>);
  vi.stubEnv('ABU_TASK_RUNTIME', 'runsc');
  vi.mocked(execFileSync).mockReturnValue(JSON.stringify({ Runtimes: { runc: {} }, MemTotal: 8 * 2 ** 30, CgroupVersion: '2' }));
  expect(() => selectEnvDriver()).toThrow('unavailable');
  vi.mocked(execFileSync).mockReturnValue(JSON.stringify({ Runtimes: { runsc: {} }, MemTotal: 8 * 2 ** 30, CgroupVersion: '2' }));
  vi.stubEnv('ABU_HOST_SUBNETS', undefined);
  vi.stubEnv('ABU_DATA_VOLUME', 'abu-data');
  expect(selectEnvDriver()).toBeInstanceOf(DockerDriver);
  vi.stubEnv('ABU_HOST_SUBNETS', '10.42.0.0/16');
  expect(selectEnvDriver()).toBeInstanceOf(DockerDriver);
});

it('discovers the server data volume mounted by the documented Docker command', () => {
  vi.mocked(statSync).mockReturnValue(undefined as unknown as ReturnType<typeof statSync>);
  vi.stubEnv('ABU_TASK_RUNTIME', 'runsc');
  vi.stubEnv('ABU_DATA_VOLUME', undefined);
  vi.stubEnv('ABU_HOST_DATA_DIR', undefined);
  vi.stubEnv('ABU_HOST_SUBNETS', undefined);
  const info = JSON.stringify({ Runtimes: { runsc: {} }, MemTotal: 8 * 2 ** 30, CgroupVersion: '2' });
  const mounts = [{ Type: 'volume', Name: 'abu-data', Destination: '/var/lib/abu', RW: true }];
  for (const subpath of [undefined, 'servers/one']) {
    const configured = subpath ? [{ Target: '/var/lib/abu', VolumeOptions: { Subpath: subpath } }] : null;
    vi.mocked(execFileSync).mockReturnValueOnce(info).mockReturnValueOnce(JSON.stringify({ mounts, configured }));
    expect(selectEnvDriver()).toMatchObject({ mount: { volume: 'abu-data', subpath } });
  }
  vi.mocked(execFileSync).mockReturnValueOnce(info).mockReturnValueOnce(JSON.stringify({
    mounts: [...mounts, { Type: 'bind', Destination: '/var/lib/abu/workspaces', Source: '/srv/files', RW: true }],
  }));
  expect(() => selectEnvDriver()).toThrow('Nested Docker data mount');
  vi.stubEnv('ABU_DATA_DIR', '/srv/instances/one');
  vi.mocked(execFileSync).mockReturnValueOnce(info).mockReturnValueOnce(JSON.stringify({
    mounts: [{ Type: 'volume', Name: 'instance-data', Destination: '/srv/instances', RW: true }],
    configured: [{ Target: '/srv/instances', VolumeOptions: { Subpath: 'production' } }],
  }));
  expect(selectEnvDriver()).toMatchObject({ mount: { volume: 'instance-data', subpath: 'production/one' } });
});
