import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { DockerDriver } from './dockerDriver';
import { environmentLimits } from './driver';
import { decodeFrames, encodeFrame } from './frames';

const boundary = vi.hoisted(() => ({ cli: vi.fn(), attach: vi.fn(), stats: vi.fn() }));
vi.mock('node:http', async original => ({ ...await original<typeof import('node:http')>(), get: boundary.stats }));
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: boundary.cli }),
  spawn: boundary.attach,
}));

function fixture(rejectAttach = false) {
  const driver = new DockerDriver('runsc', 8 * 2 ** 30, true, { volume: 'data' }, '/var/run/docker.sock');
  const opts = { workspace: { kind: 'empty' as const, id: 'files' }, imageVersion: 'v1', limits: environmentLimits(8 * 2 ** 30) };
  const container = 'a'.repeat(64);
  const labels: Record<string, string> = {};
  let status = '';
  const commands: string[] = [];
  boundary.cli.mockImplementation(async (exe: string, argv: string[]) => {
    expect(exe).toBe('docker');
    const args = argv.slice(2);
    commands.push(args[0]);
    if (args[0] === 'container' && args[1] === 'ls') return { stdout: status ? container : '' };
    if (args[0] === 'container' && args[1] === 'inspect') return { stdout: JSON.stringify([{ Id: container, State: { Status: status }, Config: { Labels: labels } }]) };
    if (args[0] === 'create') {
      args.forEach((arg, index) => {
        if (arg !== '--label') return;
        const label = args[index + 1], separator = label.indexOf('=');
        labels[label.slice(0, separator)] = label.slice(separator + 1);
      });
      status = 'created';
      return { stdout: container };
    }
    expect(args.at(-1)).toBe(container);
    if (args[0] === 'start' || args[0] === 'unpause') status = 'running';
    if (args[0] === 'pause') status = 'paused';
    if (args[0] === 'kill') status = 'exited';
    if (args[0] === 'rm') status = '';
    return { stdout: '' };
  });
  boundary.attach.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
    child.stdin.on('data', bytes => {
      for (const frame of decodeFrames(bytes).frames) {
        const op = JSON.parse(frame.payload.toString()).op;
        const content = rejectAttach ? { error: 'attach refused' } : { result: op === 'list' ? [] : null };
        child.stdout.write(encodeFrame({ channel: 0, id: frame.id, payload: Buffer.from(JSON.stringify(content)) }));
      }
    });
    return child;
  });
  return { driver, opts, commands, labels };
}

it('attaches, pauses and reuses the same writable container after reclaim', async () => {
  const { driver, opts, commands } = fixture();
  const env = await driver.create('example', opts);
  expect(await driver.open('example')).toBe(env);
  boundary.stats.mockImplementation((options, callback) => {
    expect(options.socketPath).toBe('/var/run/docker.sock');
    expect(options.path).toContain('/stats?');
    callback(Object.assign(Readable.from([JSON.stringify({ memory_stats: { usage: 8765 } })]), { statusCode: 200 }));
    return new EventEmitter();
  });
  expect(await env.memoryCurrent()).toBe(8765);
  expect(await env.file.list({ root: 'home', path: '.' })).toEqual([]);
  await env.pause();
  await env.resume();
  await env.reclaim();
  const restored = await driver.create('example', opts);
  await expect(env.destroy()).rejects.toThrow('Environment handle expired');
  await expect(env.pause()).rejects.toThrow('Environment handle expired');
  expect(commands.filter(op => op === 'create')).toHaveLength(1);
  expect(commands.filter(op => op === 'start')).toHaveLength(2);
  await restored.destroy();
});

it('rejects live duplicates, changed bindings and containers owned by another application', async () => {
  const { driver, opts, labels } = fixture();
  const env = await driver.create('task', opts);
  await expect(driver.create('task', opts)).rejects.toThrow('already exists');
  await env.reclaim();
  await expect(driver.create('task', { ...opts, imageVersion: 'v2' })).rejects.toThrow('binding');
  labels['org.abu.environment'] = 'someone-else';
  await expect(driver.open('task')).rejects.toThrow('Unexpected Docker container');
});

it('removes a newly created container when envd refuses the attach handshake', async () => {
  const { driver, opts, commands } = fixture(true);
  await expect(driver.create('task', opts)).rejects.toThrow('attach refused');
  expect(commands.at(-1)).toBe('rm');
});
