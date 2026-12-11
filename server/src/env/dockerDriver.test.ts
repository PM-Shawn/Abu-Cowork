import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { DockerDriver, layerBytes } from './dockerDriver';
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
  const host = {
    Runtime: 'runsc', Privileged: false, CapDrop: ['CAP_ALL'], CapAdd: null, SecurityOpt: ['no-new-privileges'],
    NetworkMode: 'none', NanoCpus: 2e9, Memory: opts.limits.memoryBytes, MemorySwap: opts.limits.memoryBytes,
    PidsLimit: 1024, StorageOpt: { size: '20g' },
    Mounts: [
      { Type: 'volume', Source: 'data', Target: '/workspace', VolumeOptions: { Subpath: 'workspaces/files' } },
      { Type: 'volume', Source: 'data', Target: '/opt/abu-skills', ReadOnly: true, VolumeOptions: { Subpath: 'envs/example/skills' } },
    ],
  };
  const mounts = host.Mounts.map(m => ({ Type: 'volume', Name: 'data', Source: '/var/lib/docker/volumes/data/_data',
    Destination: m.Target, RW: !m.ReadOnly }));
  const networks = { none: {} };
  let status = '';
  const commands: string[] = [];
  boundary.cli.mockImplementation(async (exe: string, argv: string[]) => {
    expect(exe).toBe('docker');
    const args = argv.slice(2);
    commands.push(args[0]);
    if (args[0] === 'container' && args[1] === 'ls') return { stdout: status ? container : '' };
    if (args[0] === 'container' && args[1] === 'inspect') return { stdout: JSON.stringify([{ Id: container, State: { Status: status },
      Config: { Labels: labels }, HostConfig: host, Mounts: mounts, NetworkSettings: { Networks: networks } }]) };
    if (args[0] === 'create') {
      args.forEach((arg, index) => {
        if (arg !== '--label') return;
        const label = args[index + 1], separator = label.indexOf('=');
        labels[label.slice(0, separator)] = label.slice(separator + 1);
      });
      status = 'created';
      host.Mounts[1].VolumeOptions.Subpath = 'envs/' + labels['org.abu.environment'] + '/skills';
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
  return { driver, opts, commands, labels, host, mounts, networks, setStatus(value: string) { status = value; } };
}

it.each([
  ['Runtime', 'runc'], ['CapDrop', []], ['CapAdd', ['CAP_NET_ADMIN']], ['Privileged', true], ['SecurityOpt', []],
  ['NetworkMode', 'bridge'], ['Memory', 8192], ['MemorySwap', -1], ['NanoCpus', 0], ['PidsLimit', -1],
  ['StorageOpt', { size: '40g' }],
] as const)('refuses changed %s before starting or reopening a container', async (field, value) => {
  const f = fixture();
  const id = 'drift-' + field;
  const saved = f.host[field];
  Object.assign(f.host, { [field]: value });
  await expect(f.driver.create(id, f.opts)).rejects.toThrow(field);
  expect(f.commands).not.toContain('start');
  Object.assign(f.host, { [field]: saved });
  const env = await f.driver.create(id, f.opts);
  Object.assign(f.host, { [field]: value });
  await expect(f.driver.open(id)).rejects.toThrow(field);
  await env.destroy();
});

it('checks mounted subpaths, effective access and attached networks on open', async () => {
  const f = fixture();
  const env = await f.driver.create('mounts', f.opts);
  f.host.Mounts[0].VolumeOptions.Subpath = 'workspaces/other';
  await expect(f.driver.open('mounts')).rejects.toThrow('Mounts');
  f.host.Mounts[0].VolumeOptions.Subpath = 'workspaces/files';
  f.mounts[1].RW = true;
  await expect(f.driver.open('mounts')).rejects.toThrow('Mounts');
  f.mounts[1].RW = false;
  Object.assign(f.networks, { bridge: {} });
  await expect(f.driver.open('mounts')).rejects.toThrow('Network');
  await env.destroy();
});

it('checks a paused container before establishing a new attachment', async () => {
  const f = fixture();
  const first = await f.driver.create('reconnect', f.opts);
  await first.reclaim();
  f.setStatus('paused');
  f.host.Memory = 8192;
  await expect(f.driver.open('reconnect')).rejects.toThrow('Memory');
  f.host.Memory = f.opts.limits.memoryBytes;
  const restored = await f.driver.open('reconnect');
  await restored.resume();
  expect(await restored.file.list({ root: 'home', path: '.' })).toEqual([]);
  await restored.destroy();
});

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

it('destroys a reclaimed, verified container by ID without starting it and accepts a repeated deletion', async () => {
  const { driver, opts, commands, labels } = fixture();
  const handle = await driver.create('remove-reclaimed', opts);
  await handle.reclaim();
  labels['org.abu.environment'] = 'another';
  await expect(driver.destroy('remove-reclaimed')).rejects.toThrow('Unexpected Docker container');
  expect(commands).not.toContain('rm');
  labels['org.abu.environment'] = 'remove-reclaimed';
  await driver.destroy('remove-reclaimed');
  await driver.destroy('remove-reclaimed');
  expect(commands.filter(op => op === 'rm')).toHaveLength(1);
  expect(commands.filter(op => op === 'start')).toHaveLength(1);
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

it('removes a probe container when its attach handshake outlives the deadline', async () => {
  const f = fixture();
  const abort = new AbortController();
  boundary.attach.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
    child.stdin.once('data', () => abort.abort());
    return child;
  });
  const acquiring = f.driver.create('slow-probe', f.opts, abort.signal);
  await expect(acquiring).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.commands.at(-1)).toBe('rm');
});

it('reads an overlay2 writable layer read-only from a container without network or other privileges', async () => {
  const calls: string[][] = [];
  const docker = async (args: string[]) => { calls.push(args); return '8192'; };
  expect(await layerBytes(docker, 'abu-task:v1', '/var/lib/docker/overlay2/abc/diff')).toBe(8192);
  expect(calls[0].slice(0, 11)).toEqual(['run', '--rm', '--network=none', '--runtime=runc', '--cap-drop=ALL', '--cap-add=DAC_READ_SEARCH',
    '--security-opt=no-new-privileges', '--read-only', '--user=0:0', '--memory=512m', '--pids-limit=16']);
  expect(calls[0]).toContain('type=bind,src=/var/lib/docker/overlay2/abc/diff,dst=/layer,readonly');
  for (const upper of [undefined, 'relative/diff', '/a/../b', '/a,dst=/etc']) {
    await expect(layerBytes(docker, 'abu-task:v1', upper)).rejects.toThrow('valid writable layer');
  }
  await expect(layerBytes(async () => 'NaN', 'abu-task:v1', '/a/diff')).rejects.toThrow('Invalid writable layer measurement');
  expect(calls).toHaveLength(1);
});
