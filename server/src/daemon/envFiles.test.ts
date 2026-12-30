import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { WORKER_ERROR_CODES } from '@abu/protocol/worker';
import type { EnvHandle } from '../env/driver';
import { answerFileRequest } from './envFiles';
import { LocalEnvDriver } from './testing/localEnvDriver';

const root = path.join(process.cwd(), '.agent', 'daemon-env-files-test');
let driver: LocalEnvDriver;
let handle: EnvHandle;

beforeEach(async () => {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  driver = new LocalEnvDriver(root);
  handle = await driver.create('env-files');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('moves a file within its root, giving the driver the path under that root', async () => {
  const { workspace } = driver.environments.get('env-files')!;
  await writeFile(path.join(workspace, 'draft.txt'), 'draft');
  await expect(answerFileRequest(handle, {
    op: 'rename', path: { root: 'workspace', path: 'draft.txt' }, to: { root: 'workspace', path: 'final.txt' },
  })).resolves.toEqual({ ok: true });
  expect(await readFile(path.join(workspace, 'final.txt'), 'utf8')).toBe('draft');
});

it('refuses to move a file into another root and leaves it where it was', async () => {
  const { workspace, home } = driver.environments.get('env-files')!;
  await writeFile(path.join(workspace, 'draft.txt'), 'draft');
  await expect(answerFileRequest(handle, {
    op: 'rename', path: { root: 'workspace', path: 'draft.txt' }, to: { root: 'home', path: 'draft.txt' },
  })).rejects.toMatchObject({ code: -32602, message: 'A file moves within its own root' });
  expect(await readFile(path.join(workspace, 'draft.txt'), 'utf8')).toBe('draft');
  await expect(readFile(path.join(home, 'draft.txt'))).rejects.toThrow(/ENOENT/);
});

it('answers a missing path with notFound', async () => {
  await expect(answerFileRequest(handle, { op: 'read', path: { root: 'workspace', path: 'missing.txt' } }))
    .rejects.toMatchObject({ code: WORKER_ERROR_CODES.notFound });
});
