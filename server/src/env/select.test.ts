import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { selectEnvDriver } from './select';
import { DockerDriver } from './dockerDriver';
import { RunscDriver } from './runscDriver';

vi.mock('node:fs', async original => ({ ...await original<typeof import('node:fs')>(), statSync: vi.fn() }));
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), execFileSync: vi.fn() }));
beforeEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
afterEach(() => { vi.unstubAllEnvs(); });

it('selects envctl when its Unix socket exists', () => {
  vi.mocked(statSync).mockReturnValue({ isSocket: () => true } as ReturnType<typeof statSync>);
  expect(selectEnvDriver()).toBeInstanceOf(RunscDriver);
  expect(execFileSync).not.toHaveBeenCalled();
});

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
  expect(() => selectEnvDriver()).toThrow('ABU_HOST_SUBNETS');
  vi.stubEnv('ABU_HOST_SUBNETS', '10.42.0.0/16');
  expect(selectEnvDriver()).toBeInstanceOf(DockerDriver);
});
