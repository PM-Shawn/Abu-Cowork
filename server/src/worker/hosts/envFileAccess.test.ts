import { expect, it, vi } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { createEnvFileAccess } from './envFileAccess';
import { createEnvFiles, withEnvSkillFiles } from './envFiles';
import type { DaemonChannel } from '../daemonChannel';
import { runEnvCommand } from './envJobs';

it('searches the checked bytes when the directory entry changes after the read', async () => {
  const read = vi.fn().mockResolvedValueOnce(Buffer.from('alpha\nchecked\n')).mockResolvedValue(Buffer.from('replacement'));
  const env = { ...createEnvFiles({ request: vi.fn() }), read };
  const files = createEnvFileAccess(env, {}, new AbortController().signal);
  await expect(files.searchLines('/workspace/entry', 'check(ed)?', 4)).resolves.toMatchObject({
    matches: [{ lineNumber: 2, line: 'checked' }],
  });
  expect(read).toHaveBeenCalledTimes(1);
});

it.each(['', 'label\n'])('reports only existing lines for an empty-line search', async content => {
  const env = { ...createEnvFiles({ request: vi.fn() }), read: vi.fn().mockResolvedValue(Buffer.from(content)) };
  const files = createEnvFileAccess(env, {}, new AbortController().signal);
  expect((await files.searchLines('/workspace/entry', '^$', 4)).matches).toEqual([]);
});

it('uses env.file for skill resources including the mount root, with exact directory boundaries', async () => {
  const request = vi.fn(async (_method, params) => params.op === 'read'
    ? { data: 'b2s=' } : { entries: [{ name: 'guide', kind: 'file' }] });
  const host = { exists: vi.fn(), readDir: vi.fn(), readTextFile: vi.fn(), stat: vi.fn(), lstat: vi.fn() };
  const files = withEnvSkillFiles(host, createEnvFiles({ request: request as DaemonChannel['request'] }));
  const target = '/opt/abu-skills/guide';
  expect(await files.exists(target)).toBe(true);
  expect(await files.readDir('/opt/abu-skills')).toMatchObject([{ name: 'guide', isFile: true }]);
  expect(await files.readTextFile(target)).toBe('ok');
  expect(await files.stat(target)).toMatchObject({ isFile: true, size: 2 });
  expect(await files.lstat!(target)).toMatchObject({ isFile: true, size: 2 });
  expect(request).toHaveBeenCalledWith('env.file', { op: 'read', path: { root: 'skills', path: 'guide' } });
  expect(request).toHaveBeenCalledWith('env.file', { op: 'list', path: { root: 'skills', path: '' } });
  for (const operation of Object.values(host)) expect(operation).not.toHaveBeenCalled();
  await files.exists('/opt/abu-skills-other');
  expect(host.exists).toHaveBeenCalledWith('/opt/abu-skills-other');
});

it('reads the mounted skills tree and rejects mutations before dispatch', async () => {
  const request = vi.fn().mockResolvedValue({ data: 'b2s=' });
  const env = createEnvFiles({ request: request as DaemonChannel['request'] });
  const target = '/opt/abu-skills/review/data';
  expect(Buffer.from(await env.read(target)).toString()).toBe('ok');
  await expect(env.write(target, Buffer.from('edit'))).rejects.toThrow(/read.only/i);
  await expect(env.rename('/workspace/source', target)).rejects.toThrow(/read.only/i);
  expect(request).toHaveBeenCalledTimes(1);
});

it('creates directories through a root-relative file request', async () => {
  const request = vi.fn().mockResolvedValue({ ok: true });
  await createEnvFiles({ request: request as DaemonChannel['request'] }).makeDirectories('/workspace/a/b');
  expect(request).toHaveBeenCalledWith('env.file', { op: 'mkdir', path: { root: 'workspace', path: 'a/b' } });
});

it('lists archive entries from checked bytes without reopening the path', async () => {
  const bytes = zipSync({ 'note.txt': strToU8('hello') });
  const env = { ...createEnvFiles({ request: vi.fn() }), read: vi.fn().mockResolvedValueOnce(bytes) };
  const files = createEnvFileAccess(env, {}, new AbortController().signal);
  await expect(files.runProcessor('/workspace/a.zip', 'python3', ['-c', '', null])).resolves.toMatchObject({
    stdout: 'note.txt 5', code: 0,
  });
  expect(env.read).toHaveBeenCalledTimes(1);
});

it('preserves the foreground command output budget and recorded output ranges', async () => {
  const env = { ...createEnvFiles({ request: vi.fn() }), exec: vi.fn().mockResolvedValue({
    stdout: 'a'.repeat(20_000), stderr: 'warning', exitCode: 4, timedOut: false, truncated: false,
  }) };
  const reportMetadata = vi.fn();
  const result = await runEnvCommand(env, { command: 'pwd' }, 'use-1', { reportMetadata });
  expect(result.length).toBeLessThan(15_100);
  const outcome = reportMetadata.mock.calls[0][0].commandOutcome;
  expect(result.slice(...outcome.stderr)).toBe('warning');
  expect(outcome.exitCode).toBe(4);
});
