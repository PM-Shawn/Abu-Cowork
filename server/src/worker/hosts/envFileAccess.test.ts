import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testDir } from '../../testing/fixtures';
import { createEnvFileAccess } from './envFileAccess';
import { createSavedResults } from './savedResults';
import { ENV_PYTHON } from './envProgram';
import { createEnvFiles, withEnvSkillFiles } from './envFiles';
import type { DaemonChannel } from '../daemonChannel';
import { runEnvCommand } from './envJobs';

const noResults = createSavedResults('/data/conversations/current/results');

it('searches the checked bytes when the directory entry changes after the read', async () => {
  const read = vi.fn().mockResolvedValueOnce(Buffer.from('alpha\nchecked\n')).mockResolvedValue(Buffer.from('replacement'));
  const env = { ...createEnvFiles({ request: vi.fn() }), read };
  const files = createEnvFileAccess(env, noResults, {}, new AbortController().signal);
  await expect(files.searchLines('/workspace/entry', 'check(ed)?', 4)).resolves.toMatchObject({
    matches: [{ lineNumber: 2, line: 'checked' }],
  });
  expect(read).toHaveBeenCalledTimes(1);
});

it.each(['', 'label\n'])('reports only existing lines for an empty-line search', async content => {
  const env = { ...createEnvFiles({ request: vi.fn() }), read: vi.fn().mockResolvedValue(Buffer.from(content)) };
  const files = createEnvFileAccess(env, noResults, {}, new AbortController().signal);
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

it('runs the programs of a file tool in the environment, each under an identity of its own', async () => {
  const exec = vi.fn().mockResolvedValue({ stdout: 'note.txt 5', stderr: '', exitCode: 0, timedOut: false, truncated: false });
  const env = { ...createEnvFiles({ request: vi.fn() }), exec };
  const files = createEnvFileAccess(env, noResults, {}, new AbortController().signal, 'call');
  await expect(files.runProcessor('/workspace/docs/../a.zip', 'python3', ['-c', 'list', null])).resolves.toEqual({
    stdout: 'note.txt 5', stderr: '', code: 0,
  });
  await files.runProcessor('/workspace/a.zip', 'python3', ['-c', 'list', null]);
  expect(exec.mock.calls.map(([command]) => command)).toEqual(Array(2).fill([ENV_PYTHON, '-I', '-c', 'list', '/workspace/a.zip']));
  expect(new Set(exec.mock.calls.map(([, options]) => options.toolUseId)).size).toBe(2);
});

describe('a command and the signal of the run', () => {
  const ended = { stdout: '', stderr: '', exitCode: 137, timedOut: false, truncated: false };
  const options = { toolUseId: 'use-1', cwd: '/workspace', timeoutMs: 1000, maxOutputBytes: 10 };

  /** A daemon whose command answers once it is ended. */
  function daemonWithCommand() {
    const command = Promise.withResolvers<typeof ended>();
    const methods: string[] = [];
    const request = vi.fn((method: string) => {
      methods.push(method);
      if (method === 'env.exec') return command.promise;
      command.resolve(ended);
      return Promise.resolve({ ok: true });
    });
    return { command, methods, request, env: createEnvFiles({ request: request as unknown as DaemonChannel['request'] }) };
  }

  it('ends the command that runs when the signal aborts, and gives its result', async () => {
    const { env, request } = daemonWithCommand();
    const controller = new AbortController();
    const result = env.exec(['sleep', '60'], { ...options, signal: controller.signal });
    controller.abort();
    expect(await result).toEqual(ended);
    expect(request).toHaveBeenLastCalledWith('env.exec.stop', { toolUseId: 'use-1' });
  });

  it('ends the program of a file tool the same way', async () => {
    const { env, methods } = daemonWithCommand();
    const controller = new AbortController();
    const result = createEnvFileAccess(env, noResults, {}, controller.signal, 'call').runProcessor('/workspace/a.zip', 'python3', ['-c', 'list', null]);
    controller.abort();
    expect(await result).toMatchObject({ code: 137 });
    expect(methods).toEqual(['env.exec', 'env.exec.stop']);
  });

  it('ends a command whose signal aborted before it started', async () => {
    const { env, methods } = daemonWithCommand();
    expect(await env.exec(['sleep', '60'], { ...options, signal: AbortSignal.abort() })).toEqual(ended);
    expect(methods).toEqual(['env.exec', 'env.exec.stop']);
  });

  it('asks for nothing when the signal aborts after the command has ended', async () => {
    const { env, command, methods } = daemonWithCommand();
    const controller = new AbortController();
    command.resolve(ended);
    await env.exec(['true'], { ...options, signal: controller.signal });
    controller.abort();
    expect(methods).toEqual(['env.exec']);
  });
});

it('refuses a program on a path outside the environment before it starts', () => {
  const env = { ...createEnvFiles({ request: vi.fn() }), exec: vi.fn() };
  const files = createEnvFileAccess(env, noResults, {}, new AbortController().signal, 'call');
  expect(() => files.runProcessor('/etc/passwd', 'python3', ['-c', 'list', null])).toThrow();
  expect(env.exec).not.toHaveBeenCalled();
});

it('keeps the whole output of a command and records where its parts are', async () => {
  const stdout = 'a line of output\n'.repeat(5_000).trim();
  const env = { ...createEnvFiles({ request: vi.fn() }), exec: vi.fn().mockResolvedValue({
    stdout, stderr: 'warning', exitCode: 4, timedOut: false, truncated: true,
  }) };
  const reportMetadata = vi.fn();
  const result = await runEnvCommand(env, { command: 'pwd' }, 'use-1', { reportMetadata });
  const outcome = reportMetadata.mock.calls[0][0].commandOutcome;
  expect(result.slice(...outcome.stdout)).toBe(stdout);
  expect(result.slice(...outcome.stderr)).toBe('warning\nOutput was truncated');
  expect(outcome.exitCode).toBe(4);
});

describe('the saved results of the conversation', () => {
  let dir: ReturnType<typeof testDir>;
  let results: string;
  const request = vi.fn(async (): Promise<never> => { throw new Error('Unexpected request'); });
  beforeEach(() => {
    dir = testDir();
    results = join(dir.path, 'conversations', 'current', 'results');
    mkdirSync(results, { recursive: true });
    mkdirSync(join(dir.path, 'conversations', 'other', 'results'), { recursive: true });
    writeFileSync(join(results, 'long.txt'), 'first\nsecond match\n');
    writeFileSync(join(dir.path, 'conversations', 'other', 'results', 'secret.txt'), 'match');
    writeFileSync(join(dir.path, 'conversations', 'current', 'messages.jsonl'), 'match');
    request.mockClear();
  });
  afterEach(() => dir.remove());
  const access = () => createEnvFileAccess(createEnvFiles({ request }), createSavedResults(results), {}, new AbortController().signal, 'call');

  it('reads, lists and searches them on the server', async () => {
    const files = access();
    const file = join(results, 'long.txt');
    expect(await files.exists(file)).toBe(true);
    expect(await files.exists(join(results, 'none.txt'))).toBe(false);
    expect(await files.stat(file)).toMatchObject({ isFile: true, size: 19 });
    expect(await files.readTextFile(file)).toBe('first\nsecond match\n');
    expect((await files.searchLines(file, 'match', 5)).matches).toEqual([{ lineNumber: 2, line: 'second match' }]);
    const walked = [];
    for await (const found of files.walkFiles(results)) walked.push(found);
    for await (const found of files.walkFiles(file)) walked.push(found);
    expect(walked).toEqual(Array(2).fill({ path: file, name: 'long.txt' }));
    await expect(files.stat(join(results, 'none.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(request).not.toHaveBeenCalled();
  });

  it('changes nothing in the folder', async () => {
    const files = access();
    const file = join(results, 'long.txt');
    for (const change of [
      () => files.writeTextFile(file, 'edit'), () => files.writeFile(file, new Uint8Array()), () => files.ensureParentDir(file),
      () => files.prepareDelete(file), () => files.moveToTrash(file), async () => files.runProcessor(file, 'python3', ['-c', '', null]),
    ]) await expect(change()).rejects.toThrow('outside the task environment');
    expect(readFileSync(file, 'utf8')).toBe('first\nsecond match\n');
  });

  it('opens no other file of the server', async () => {
    const files = access();
    symlinkSync(join(dir.path, 'conversations', 'other', 'results'), join(results, 'linked'));
    symlinkSync(join(dir.path, 'conversations', 'current', 'messages.jsonl'), join(results, 'link.txt'));
    for (const target of [
      join(dir.path, 'conversations', 'current', 'messages.jsonl'), join(dir.path, 'conversations', 'other', 'results', 'secret.txt'),
      results + '/../messages.jsonl', results + '-other/a.txt', join(results, 'link.txt'), join(results, 'linked', 'secret.txt'),
    ]) {
      await expect(files.readTextFile(target)).rejects.toThrow();
      await expect(files.stat(target)).rejects.toThrow();
    }
    await expect(files.readDir(join(results, 'linked'))).rejects.toThrow('cannot be a link');
    expect(request).not.toHaveBeenCalled();
  });
});

describe('the trash of the task environment', () => {
  function environment(present: string[]) {
    const entries = new Set(present);
    const exec = vi.fn(async (argv: readonly string[]) => {
      const [from, folder] = argv.slice(-2);
      entries.delete(from);
      entries.add(`${folder}/${from.split('/').at(-1)}`);
      return { stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false };
    });
    const env = { ...createEnvFiles({ request: vi.fn() }), exec, kind: vi.fn(async (target: string) => entries.has(target) ? 'file' as const : null) };
    return { exec, entries, access: (call?: string) => createEnvFileAccess(env, noResults, {}, new AbortController().signal, call) };
  }

  it('moves an entry once per call, also when the call runs again', async () => {
    const { access, exec, entries } = environment(['/workspace/old.txt']);
    for (let attempt = 0; attempt < 2; attempt++) {
      await access('call').prepareDelete('/workspace/old.txt');
      await access('call').moveToTrash('/workspace/old.txt');
    }
    expect(exec).toHaveBeenCalledTimes(1);
    expect([...entries]).toEqual([expect.stringMatching(/^\/home\/abu\/\.local\/share\/Trash\/files\/[0-9a-f]{64}\/old\.txt$/)]);
    await expect(access('another').prepareDelete('/workspace/old.txt')).rejects.toThrow();
  });

  it.each(['/workspace', '/workspace/', '/workspace/a/..', '/home/abu', '/opt/abu-skills', '/opt/abu-skills/guide', '/etc/hosts'])(
    'never removes %s', async target => {
      const { access, exec } = environment([target]);
      await expect(access('call').prepareDelete(target)).rejects.toThrow();
      await expect(access('call').moveToTrash(target)).rejects.toThrow();
      expect(exec).not.toHaveBeenCalled();
    });

  it('requires the identity of the call', async () => {
    const { access, exec } = environment(['/workspace/old.txt']);
    await expect(access().moveToTrash('/workspace/old.txt')).rejects.toThrow('tool call identity');
    expect(exec).not.toHaveBeenCalled();
  });
});
