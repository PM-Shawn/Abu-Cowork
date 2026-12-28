import { EventEmitter } from 'node:events';
import { link, mkdir, open, readdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { methods } from '@abu/protocol';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import handoffToCloudFixture from '../../../protocol/fixtures/v1/handoff.toCloud.request.json';
import { registerHandoffMethods } from '../daemon/handoff';
import { registerInputMethods } from '../daemon/inputMethods';
import { registerRunMethods, RunService } from '../daemon/runs';
import { digestOfPackage } from '../daemon/testing/conversationMoves';
import { openFileSession } from '../daemon/testing/fileServer';
import { LocalConnectorDriver } from '../daemon/testing/localEnvDriver';
import { pendingItems } from '../daemon/waits';
import * as workerProcess from '../daemon/workerProcess';
import { createEventLog } from '../link/events';
import { MethodRouter, SessionRegistry } from '../link/session';
import { openStore } from '../store/store';
import { manualClock } from '../testing/fixtures';
import { newRequestId } from '../testing/linkFixture';
import { DockerDriver, layerBytes } from './dockerDriver';
import { connectorEnvironmentLimits, environmentLimits } from './driver';
import { decodeFrames, encodeFrame } from './frames';

const boundary = vi.hoisted(() => ({ cli: vi.fn(), attach: vi.fn(), get: vi.fn() }));
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open), readdir: vi.fn(fs.readdir), rm: vi.fn(fs.rm), link: vi.fn(fs.link), mkdir: vi.fn(fs.mkdir), rename: vi.fn(fs.rename),
    symlink: vi.fn(fs.symlink), unlink: vi.fn(fs.unlink), writeFile: vi.fn(fs.writeFile) };
});
vi.mock('node:http', async original => ({ ...await original<typeof import('node:http')>(), get: boundary.get }));
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: boundary.cli }),
  spawn: boundary.attach,
}));

const dataDirs: string[] = [];
afterEach(() => {
  for (const operation of [open, readdir, rm, link, mkdir, rename, symlink, unlink, writeFile]) vi.mocked(operation).mockReset();
  boundary.cli.mockReset();
  for (const path of dataDirs.splice(0)) rmSync(path, { recursive: true });
});

function fixture(rejectAttach = false, agentPlaced = true, memory = 8) {
  mkdirSync(resolve('.agent'), { recursive: true });
  const dataDir = mkdtempSync(resolve('.agent/docker-driver-'));
  dataDirs.push(dataDir);
  if (agentPlaced) {
    mkdirSync(join(dataDir, 'images/v1'), { recursive: true });
    writeFileSync(join(dataDir, 'images/v1/envd'), 'installed', { mode: 0o555 });
  }
  const driver = new DockerDriver('runsc', memory * 2 ** 30, true, { volume: 'data' }, '/var/run/docker.sock', dataDir);
  const opts = { workspace: { kind: 'empty' as const, id: 'files' }, imageVersion: 'v1', imageKind: 'task' as const, limits: environmentLimits(memory * 2 ** 30) };
  const container = 'a'.repeat(64);
  const agentSource = 'b'.repeat(64);
  const labels: Record<string, string> = { 'org.abu.isolated-accounts': '1' };
  const host = {
    Runtime: 'runsc', Privileged: false, CapDrop: ['CAP_ALL'], CapAdd: ['CAP_SETUID', 'CAP_SETGID', 'CAP_KILL'], SecurityOpt: ['no-new-privileges'],
    NetworkMode: 'none', NanoCpus: 2e9, Memory: opts.limits.memoryBytes, MemorySwap: opts.limits.memoryBytes,
    PidsLimit: 1024, StorageOpt: { size: '20g' },
    Mounts: [
      { Type: 'volume', Source: 'data', Target: '/workspace', VolumeOptions: { NoCopy: true, Subpath: 'workspaces/files' } },
      { Type: 'volume', Source: 'data', Target: '/opt/abu-skills', ReadOnly: true, VolumeOptions: { NoCopy: false, Subpath: 'envs/example/skills' } },
      { Type: 'volume', Source: 'data', Target: '/usr/local/bin/envd', ReadOnly: true, VolumeOptions: { NoCopy: false, Subpath: 'images/v1/envd' } },
    ],
  };
  const mounts = host.Mounts.map(m => ({ Type: 'volume', Name: 'data', Source: '/var/lib/docker/volumes/data/_data',
    Destination: m.Target, RW: !m.ReadOnly }));
  const networks = { none: {} };
  let status = '';
  let interruptedCommand: string | undefined;
  let ownRoot: () => void = () => {};
  const commands: string[] = [];
  // Docker commands, attachments and the requests sent over them, in the order they happen.
  const events: string[] = [];
  boundary.get.mockImplementation((options, callback) => {
    expect(options.socketPath).toBe('/var/run/docker.sock');
    expect(options.path).toMatch(/^\/containers\/[^/]+\/json$/u);
    commands.push('container');
    events.push('container');
    const body = { Id: container, State: { Status: status },
      Config: { Labels: labels, User: '0:0', WorkingDir: '/', Entrypoint: ['/usr/local/bin/envd'], Cmd: null },
      HostConfig: host, Mounts: mounts, NetworkSettings: { Networks: networks } };
    callback(Object.assign(Readable.from([JSON.stringify(body)]), { statusCode: status ? 200 : 404 }));
    return new EventEmitter();
  });
  boundary.cli.mockImplementation(async (exe: string, argv: string[]) => {
    expect(exe).toBe('docker');
    const args = argv.slice(2);
    commands.push(args[0]);
    events.push(args[0]);
    if (args[0] === 'exec') {
      expect(args).toEqual(['exec', '--privileged', '--user', '0:0', container, '/usr/local/bin/envd', 'own-root']);
      expect(status).toBe('running');
      ownRoot();
      return { stdout: '' };
    }
    // The container the driver copies the agent from carries no name and never starts.
    if (args[0] === 'create' && !args.includes('--name')) {
      expect(args).toEqual(['create', '--pull=never', '--network=none', 'abu-task:v1']);
      return { stdout: agentSource };
    }
    if (args[0] === 'cp') {
      expect(args[1]).toBe(agentSource + ':/usr/local/bin/envd');
      copyAgent(args[2]);
      return { stdout: '' };
    }
    if (args.at(-1) === agentSource) {
      expect(args).toEqual(['rm', '--force', agentSource]);
      return { stdout: '' };
    }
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
    if (args[0] === 'update') {
      host.Memory = Number(args.find(arg => arg.startsWith('--memory='))?.slice('--memory='.length));
      host.MemorySwap = Number(args.find(arg => arg.startsWith('--memory-swap='))?.slice('--memory-swap='.length));
    }
    if (args[0] === 'start' || args[0] === 'unpause') status = 'running';
    if (args[0] === 'pause') status = 'paused';
    if (args[0] === 'kill' || args[0] === 'stop') status = 'exited';
    if (args[0] === 'rm') status = '';
    if (args[0] === interruptedCommand) throw new Error('Docker command interrupted');
    return { stdout: '' };
  });
  boundary.attach.mockImplementation(() => {
    events.push('attach');
    const child = Object.assign(new EventEmitter(), { pid: 1, stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
    child.stdin.on('data', bytes => {
      for (const frame of decodeFrames(bytes).frames) {
        const op = JSON.parse(frame.payload.toString()).op;
        events.push('request ' + op);
        const content = rejectAttach ? { error: 'attach refused' } : { result: op === 'list' ? [] : null };
        child.stdout.write(encodeFrame({ channel: 0, id: frame.id, payload: Buffer.from(JSON.stringify(content)) }));
      }
    });
    return child;
  });
  let copyAgent = (target: string) => { writeFileSync(target, 'from the image', { mode: 0o755 }); };
  return { driver, opts, commands, events, labels, host, mounts, networks, dataDir, setStatus(value: string) { status = value; },
    interrupt(command: string) { interruptedCommand = command; },
    setCopy(copy: typeof copyAgent) { copyAgent = copy; }, setOwnRoot(run: () => void) { ownRoot = run; } };
}

// Each start is followed by own-root before the attachment that carries the first request.
function startsOwnRootFirst(events: string[]) {
  const starts = events.flatMap((event, index) => event === 'start' ? [index] : []);
  expect(starts.length).toBeGreaterThan(0);
  for (const start of starts) expect(events.slice(start, start + 4)).toEqual(['start', 'exec', 'container', 'attach']);
}

it('copies the agent out of the task image once and starts containers with that read-only copy', async () => {
  const f = fixture(false, false);
  const env = await f.driver.create('first', f.opts);
  const agent = join(f.dataDir, 'images/v1/envd');
  expect(readFileSync(agent, 'utf8')).toBe('from the image');
  expect(statSync(agent).mode & 0o777).toBe(0o555);
  expect(readdirSync(join(f.dataDir, 'images/v1'))).toEqual(['envd']);
  expect(f.commands).toEqual(['container', 'create', 'cp', 'rm', 'create', 'container', 'start', 'exec', 'container']);
  expect(JSON.parse(f.labels['org.abu.binding'])).toContain('type=volume,src=data,volume-subpath=images/v1/envd,dst=/usr/local/bin/envd,readonly');
  await env.destroy();
  await (await f.driver.create('second', f.opts)).destroy();
  expect(f.commands.filter(op => op === 'cp')).toHaveLength(1);
});

it.each([
  ['a link', (target: string) => { symlinkSync('/bin/sh', target); }],
  ['a directory', (target: string) => { mkdirSync(target); }],
])('refuses %s in place of the agent of the task image', async (_name, copy) => {
  const f = fixture(false, false);
  f.setCopy(copy);
  await expect(f.driver.create('task', f.opts)).rejects.toThrow('Invalid envd in abu-task:v1');
  expect(f.commands).toEqual(['container', 'create', 'cp', 'rm']);
  expect(readdirSync(join(f.dataDir, 'images/v1'))).not.toContain('envd');
});

it('preserves agent copy and both cleanup failures', async () => {
  const f = fixture(false, false);
  const copy = new Error('copy failed');
  const staged = new Error('staged removal failed');
  const source = new Error('source removal failed');
  f.setCopy(() => {
    vi.mocked(rm).mockRejectedValueOnce(staged);
    boundary.cli.mockRejectedValueOnce(source);
    throw copy;
  });
  await expect(f.driver.create('task', f.opts)).rejects.toMatchObject({
    name: 'AggregateError', errors: [copy, staged, source],
  });
  expect(boundary.cli.mock.calls.at(-1)?.[1].slice(2)).toEqual(['rm', '--force', 'b'.repeat(64)]);
});

it('refuses a container identifier of another form before it names a file after it', async () => {
  const f = fixture(false, false);
  boundary.cli.mockImplementationOnce(async () => ({ stdout: '../../outside' }));
  await expect(f.driver.create('task', f.opts)).rejects.toThrow('Unexpected Docker container identifier');
  expect(f.commands).toEqual(['container']);
  expect(readdirSync(join(f.dataDir, 'images/v1'))).toEqual([]);
});

it('refuses an agent file that others can change', async () => {
  const f = fixture();
  chmodSync(join(f.dataDir, 'images/v1/envd'), 0o577);
  await expect(f.driver.create('task', f.opts)).rejects.toThrow('Invalid envd');
  expect(f.commands).not.toContain('create');
});

it('refuses a container without the agent mount', async () => {
  const f = fixture();
  const env = await f.driver.create('agent', f.opts);
  const [agent] = f.host.Mounts.splice(2, 1);
  f.mounts.splice(2, 1);
  await expect(f.driver.open('agent')).rejects.toThrow('Mounts');
  f.host.Mounts.push({ ...agent, ReadOnly: false });
  f.mounts.push({ Type: 'volume', Name: 'data', Source: '/var/lib/docker/volumes/data/_data', Destination: agent.Target, RW: true });
  await expect(f.driver.open('agent')).rejects.toThrow('Mounts');
  f.host.Mounts[2].ReadOnly = true;
  f.mounts[2].RW = false;
  await env.destroy();
});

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

it('refuses an image without the account-isolating envd before starting it', async () => {
  const f = fixture();
  delete f.labels['org.abu.isolated-accounts'];
  await expect(f.driver.create('legacy', f.opts)).rejects.toThrow('isolated accounts image');
  expect(f.commands).not.toContain('start');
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

it('gives the root to the task user after each start, before the first request, and on recreate after reclaim', async () => {
  const f = fixture();
  const env = await f.driver.create('root', f.opts);
  expect(await env.file.list({ root: 'home', path: '.' })).toEqual([]);
  await env.reclaim();
  const restored = await f.driver.create('root', f.opts);
  expect(await restored.file.list({ root: 'home', path: '.' })).toEqual([]);
  expect(f.events.filter(event => event === 'exec')).toHaveLength(2);
  startsOwnRootFirst(f.events);
  expect(f.events.indexOf('request list')).toBeGreaterThan(f.events.indexOf('attach'));
  await restored.destroy();
});

it.each([
  ['a new container', false],
  ['a reclaimed container', true],
])('prevents attachment to %s when own-root fails', async (_name, reclaimed) => {
  const f = fixture();
  if (reclaimed) await (await f.driver.create('unowned', f.opts)).reclaim();
  f.setOwnRoot(() => { throw new Error('Command failed: envd own-root: / belongs to 0:0'); });
  const before = f.events.length;
  await expect(f.driver.create('unowned', f.opts)).rejects.toThrow('/ belongs to 0:0');
  const tried = f.events.slice(before);
  expect(tried.slice(tried.indexOf('start'))).toEqual(reclaimed ? ['start', 'exec', 'container', 'stop'] : ['start', 'exec', 'rm']);
  expect(tried).not.toContain('attach');
  f.setOwnRoot(() => {});
  const fresh = await f.driver.create('unowned', reclaimed ? { ...f.opts, layer: 'existing' } : f.opts);
  expect(f.commands.filter(op => op === 'create')).toHaveLength(reclaimed ? 1 : 2);
  await fresh.destroy();
});

it('attaches, pauses and reuses the same writable container after reclaim', async () => {
  const { driver, opts, commands } = fixture();
  const env = await driver.create('example', opts);
  expect(await driver.open('example')).toBe(env);
  boundary.get.mockImplementationOnce((options, callback) => {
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

it('restarts an externally stopped container and deletes it without attaching', async () => {
  const f = fixture();
  const first = await f.driver.create('external', f.opts);
  await first.pause();
  f.setStatus('exited');
  const next = await f.driver.create('external', f.opts);
  expect(next).not.toBe(first);
  await expect(first.destroy()).rejects.toThrow('expired');
  startsOwnRootFirst(f.events);
  expect(f.commands.filter(command => command === 'start')).toHaveLength(2);
  f.setStatus('exited');
  expect(await f.driver.status('external')).toBe('reclaimed');
  await f.driver.remove('external');
  expect(f.events.filter(event => event === 'attach')).toHaveLength(2);
  expect(f.commands.at(-1)).toBe('rm');
});

it.each(['created', 'exited'])('restarts the original %s Docker container during recreation', async status => {
  const f = fixture();
  await (await f.driver.create('kept', f.opts)).reclaim();
  f.setStatus(status);
  expect(await f.driver.status('kept', f.opts)).toBe('reclaimed');
  const handle = await f.driver.create('kept', { ...f.opts, layer: 'existing' });
  expect(f.commands.filter(command => ['create', 'start', 'rm'].includes(command))).toEqual(['create', 'start', 'start']);
  startsOwnRootFirst(f.events);
  await handle.destroy();
});

it('refuses to allocate a replacement Docker layer during recreation', async () => {
  const f = fixture();
  await (await f.driver.create('lost', f.opts)).reclaim();
  expect(await f.driver.status('lost')).toBe('reclaimed');
  f.setStatus('');
  await expect(f.driver.create('lost', { ...f.opts, layer: 'existing' })).rejects.toMatchObject({ name: 'MissingEnvironmentLayer' });
  expect(f.commands.filter(command => command === 'create')).toHaveLength(1);
  await f.driver.create('lost', f.opts);
  expect(f.commands.filter(command => command === 'create')).toHaveLength(2);
});

it('distinguishes a missing container, a foreign volume and a Docker service error', async () => {
  const f = fixture();
  const env = await f.driver.create('lookup', f.opts);
  const other = new DockerDriver('runsc', 8 * 2 ** 30, true, { volume: 'data', subpath: 'other' }, '/var/run/docker.sock', f.dataDir);
  expect(await other.status('lookup')).toBe('foreign');
  await expect(other.remove('lookup')).rejects.toThrow('Environment binding changed');
  expect(f.commands).not.toContain('rm');
  expect(await f.driver.status('lookup')).toBe('running');
  boundary.get.mockImplementationOnce((_options, callback) => {
    callback(Object.assign(Readable.from([]), { statusCode: 500 }));
    return new EventEmitter();
  });
  await expect(f.driver.status('lookup')).rejects.toThrow('500');
  boundary.get.mockImplementationOnce((_options, callback) => {
    callback(Object.assign(Readable.from(['{']), { statusCode: 200 }));
    return new EventEmitter();
  });
  await expect(f.driver.status('lookup')).rejects.toThrow(SyntaxError);
  expect(existsSync(join(f.dataDir, 'envs/lookup/skills'))).toBe(true);
  f.setStatus('');
  expect(await f.driver.status('lookup')).toBe('missing');
  await f.driver.remove('lookup');
  await expect(env.destroy()).rejects.toThrow('expired');
  expect(f.commands).not.toContain('rm');
});

it('requires the expected conversation workspace before removing an environment', async () => {
  const f = fixture();
  const env = await f.driver.create('binding', f.opts);
  await env.reclaim();
  const other = { ...f.opts, workspace: { ...f.opts.workspace, id: 'other' } };
  await expect(f.driver.remove('binding', other)).rejects.toThrow('Environment binding changed');
  expect(f.commands).not.toContain('rm');
  await f.driver.remove('binding', f.opts);
});

it('finishes initialization when Docker started the container before the command failed', async () => {
  const f = fixture();
  f.interrupt('start');
  const env = await f.driver.create('start-race', f.opts);
  expect(f.events.indexOf('exec')).toBeGreaterThan(f.events.indexOf('start'));
  expect(f.events.indexOf('attach')).toBeGreaterThan(f.events.indexOf('exec'));
  expect(await env.file.list({ root: 'home', path: '.' })).toEqual([]);
  await env.destroy();
});

it('attaches to a reopened paused container after a concurrent resume', async () => {
  const f = fixture();
  await (await f.driver.create('resume-race', f.opts)).reclaim();
  f.setStatus('paused');
  const env = await f.driver.open('resume-race');
  f.interrupt('unpause');
  await env.resume();
  expect(f.events.filter(event => event === 'attach')).toHaveLength(2);
  expect(await env.file.list({ root: 'home', path: '.' })).toEqual([]);
  await env.destroy();
});

it('connects a cached paused handle when Docker has already resumed the container', async () => {
  const f = fixture();
  await (await f.driver.create('already-running', f.opts)).reclaim();
  f.setStatus('paused');
  const env = await f.driver.open('already-running');
  f.setStatus('running');
  expect(await f.driver.status('already-running')).toBe('running');
  expect(f.events.filter(event => event === 'attach')).toHaveLength(1);
  expect(await f.driver.open('already-running')).toBe(env);
  expect(f.events.filter(event => event === 'attach')).toHaveLength(2);
  expect(await env.file.list({ root: 'home', path: '.' })).toEqual([]);
  await env.destroy();
});

it('accepts a failed removal only when Docker confirms absence', async () => {
  const f = fixture();
  await (await f.driver.create('remove-race', f.opts)).reclaim();
  f.interrupt('rm');
  await f.driver.remove('remove-race');
  expect(await f.driver.status('remove-race')).toBe('missing');
});

it('refuses unknown states and checks ownership before deleting a stopped container', async () => {
  const f = fixture();
  const env = await f.driver.create('unknown', f.opts);
  f.setStatus('restarting');
  await expect(f.driver.status('unknown')).rejects.toThrow('restarting');
  f.setStatus('exited');
  f.labels['org.abu.environment'] = 'other';
  await expect(f.driver.remove('unknown')).rejects.toThrow('Unexpected Docker container');
  expect(f.commands).not.toContain('rm');
  f.labels['org.abu.environment'] = 'unknown';
  await env.destroy();
});

it('reports the recorded image and only removes the matching container', async () => {
  const f = fixture();
  await (await f.driver.create('upgrade', f.opts)).reclaim();
  const upgraded = new DockerDriver('runsc', 3 * 2 ** 30, false, { volume: 'data' }, '/var/run/docker.sock', f.dataDir);
  const next = { ...f.opts, imageVersion: 'v2', limits: environmentLimits(3 * 2 ** 30) };
  expect(await upgraded.status('upgrade', next)).toEqual({ status: 'changed', recorded: {
    workspace: f.opts.workspace, imageVersion: 'v1', imageKind: 'task',
  } });
  await expect(upgraded.remove('upgrade', next)).rejects.toThrow('Environment binding changed');
  expect(f.commands).not.toContain('rm');
  await upgraded.remove('upgrade', f.opts);
  expect(f.commands.at(-1)).toBe('rm');
});

it('keeps an owned layer and its skills when Docker reports inconsistent limits', async () => {
  const f = fixture();
  await (await f.driver.create('inconsistent', f.opts)).reclaim();
  f.host.MemorySwap = -1;
  await expect(f.driver.status('inconsistent', f.opts)).rejects.toThrow('MemorySwap');
  expect(existsSync(join(f.dataDir, 'envs/inconsistent/skills'))).toBe(true);
  expect(f.commands).not.toContain('rm');
});

it.each([8, 2])('updates the same Docker layer on a %i GiB host', async memory => {
  const f = fixture(false, true, 4);
  await (await f.driver.create('resize', f.opts)).reclaim();
  const driver = new DockerDriver('runsc', memory * 2 ** 30, true, { volume: 'data' }, '/var/run/docker.sock', f.dataDir);
  const opts = { ...f.opts, limits: environmentLimits(memory * 2 ** 30) };
  expect(await driver.status('resize', opts)).toBe('reclaimed');
  const handle = await driver.create('resize', { ...opts, layer: 'existing' });
  expect(f.commands.filter(command => command === 'create')).toHaveLength(1);
  expect(f.commands).not.toContain('rm');
  expect(f.commands).toContain('update');
  expect(f.commands.indexOf('update')).toBeLessThan(f.commands.lastIndexOf('start'));
  expect(f.host).toMatchObject({ Memory: opts.limits.memoryBytes, MemorySwap: opts.limits.memoryBytes });
  expect(await driver.status('resize', f.opts)).toBe('running');
  await handle.destroy();
});

it('selects the BOM-prefixed SKILL.md before skill.md and verifies the copied name', async () => {
  const f = fixture();
  const env = await f.driver.create('bom', f.opts);
  const user = join(f.dataDir, 'home/.abu/skills/local');
  const root = join(f.dataDir, 'envs/bom/skills');
  mkdirSync(user, { recursive: true });
  const upper = '\uFEFF---\nname: summary\n---\nSummary';
  const lower = '---\nname: report\n---\nReport';
  writeFileSync(join(user, 'SKILL.md'), upper);
  // Give a case-insensitive host two distinct directory entries, as on Linux.
  const alias = existsSync(join(user, 'skill.md')) ? 'lower.md' : 'skill.md';
  if (alias !== 'skill.md') {
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(open).mockImplementation((file, ...args) =>
      fs.open(typeof file === 'string' ? file.replace(/\/skill\.md$/u, '/lower.md') : file, ...args));
    vi.mocked(readdir).mockImplementation((async (dir, options) => {
      if (typeof options !== 'object' || !options?.withFileTypes) return fs.readdir(dir);
      const entries = await fs.readdir(dir, { withFileTypes: true });
      if (dir === user) {
        for (const entry of entries) if (entry.name === alias) entry.name = 'skill.md';
      }
      return entries;
    }) as typeof readdir);
  }
  writeFileSync(join(user, alias), lower);
  await env.refreshSkills({ dataDir: f.dataDir, resourceDir: f.dataDir });
  expect(readdirSync(root)).toEqual(['summary']);
  expect(readFileSync(join(root, 'summary/SKILL.md'), 'utf8')).toBe(upper);
  expect(readFileSync(join(root, 'summary', alias), 'utf8')).toBe(lower);
  await env.destroy();
});

it('rejects a manifest renamed during the copy and prepares its new name on retry', async () => {
  const f = fixture();
  const env = await f.driver.create('rename', f.opts);
  const sources = { dataDir: f.dataDir, resourceDir: f.dataDir };
  const user = join(f.dataDir, 'home/.abu/skills/local');
  const root = join(f.dataDir, 'envs/rename/skills');
  mkdirSync(user, { recursive: true });
  const manifest = join(user, 'SKILL.md');
  const staged = join(user, '.abu-sync-new');
  const updated = '---\nname: summary\n---\nSummary';
  writeFileSync(manifest, '---\nname: report\n---\nReport');
  writeFileSync(staged, updated);
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(mkdir).mockImplementationOnce(async (target, options) => {
    expect(String(target)).toMatch(/\/report$/u);
    renameSync(staged, manifest);
    return fs.mkdir(target, options);
  });
  await expect(env.refreshSkills(sources)).rejects.toThrow(/skill name changed/i);
  await env.refreshSkills(sources);
  expect(readdirSync(root)).toEqual(['summary']);
  expect(readFileSync(join(root, 'summary/SKILL.md'), 'utf8')).toBe(updated);
  await env.destroy();
});

it('requires the original run and Docker ownership to reuse a skills mount', async () => {
  const f = fixture();
  const env = await f.driver.create('saved', f.opts);
  await env.refreshSkills({ dataDir: f.dataDir, resourceDir: f.dataDir, runId: 'first' });
  f.driver.verifySkills('saved', 'first');
  expect(() => f.driver.verifySkills('saved', 'second')).toThrow(/skills/i);
  rmSync(join(f.dataDir, 'envs/saved/.abu-skills-owner'));
  expect(() => f.driver.verifySkills('saved', 'first')).toThrow(/ownership/i);
  await env.destroy();
});

it('refreshes the mounted inode from installed skills and repairs an interrupted copy', async () => {
  const f = fixture();
  const env = await f.driver.create('copy', f.opts);
  const sources = { dataDir: f.dataDir, resourceDir: f.dataDir };
  const root = join(f.dataDir, 'envs/copy/skills');
  const inode = statSync(root).ino;
  const add = (folder: string, name: string, content: string) => {
    const dir = join(f.dataDir, folder);
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'skill.md'), `---\nname: ${name}\n---\nUse this`);
    writeFileSync(join(dir, 'scripts/report'), content, { mode: 0o755 });
    return dir;
  };
  add('builtin-skills/report', 'report', 'builtin');
  add('builtin-skills/invalid', '../invalid', 'invalid');
  const user = add('home/.abu/skills/local', 'report', 'user');
  writeFileSync(join(user, '.abu-sync-builtin'), '');
  await env.refreshSkills(sources);
  const report = join(root, 'report/scripts/report');
  expect(readdirSync(root)).toEqual(['report']);
  expect(readFileSync(report, 'utf8')).toBe('user');
  expect(readFileSync(join(root, 'report/.abu-sync-source'), 'utf8')).toBe('user');
  expect(statSync(report).mode & 0o777).toBe(0o555);
  writeFileSync(join(user, 'scripts/report'), 'updated');
  const other = add('home/.abu/skills/new', 'new', 'new');
  symlinkSync(user, join(other, 'scripts/link'));
  await expect(env.refreshSkills(sources)).rejects.toThrow(/link/i);
  await unlink(join(other, 'scripts/link'));
  await link(join(user, 'scripts/report'), join(other, 'scripts/hardlink'));
  await expect(env.refreshSkills(sources)).rejects.toThrow(/link/i);
  await unlink(join(other, 'scripts/hardlink'));
  symlinkSync(user, join(root, 'leftover'));
  mkdirSync(join(root, 'new'), { recursive: true });
  writeFileSync(join(root, 'new/partial'), 'interrupted');
  await env.refreshSkills(sources);
  expect(existsSync(join(root, 'new/partial'))).toBe(false);
  expect(readFileSync(report, 'utf8')).toBe('updated');
  expect(readdirSync(root).sort()).toEqual(['new', 'report']);
  expect(readFileSync(join(root, 'new/scripts/report'), 'utf8')).toBe('new');
  rmSync(join(f.dataDir, 'home/.abu/skills'), { recursive: true });
  await env.refreshSkills(sources);
  expect(statSync(root).ino).toBe(inode);
  expect(readFileSync(report, 'utf8')).toBe('builtin');
  expect(readFileSync(join(root, 'report/.abu-sync-source'), 'utf8')).toBe('builtin');
  expect(readdirSync(root)).toEqual(['report']);
  symlinkSync(join(f.dataDir, 'builtin-skills'), join(f.dataDir, 'home/.abu/skills'));
  await expect(env.refreshSkills(sources)).rejects.toThrow();
  await unlink(join(f.dataDir, 'home/.abu/skills'));
  renameSync(root, root + '-saved');
  mkdirSync(root);
  writeFileSync(join(root, 'keep'), 'foreign');
  await expect(env.refreshSkills(sources)).rejects.toThrow(/ownership/i);
  expect(readFileSync(join(root, 'keep'), 'utf8')).toBe('foreign');
  await env.destroy();
});

describe('the skills of a computer', () => {
  async function computerSkills(id: string) {
    const f = fixture();
    const env = await f.driver.create(id, f.opts);
    const deviceSkills = ['home', '.abu', 'device-skills', 'office', 'version'];
    const add = (folder: string, name: string, text: string) => {
      const dir = join(f.dataDir, folder);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\n---\n${text}`);
      return dir;
    };
    const root = join(f.dataDir, 'envs', id, 'skills');
    return {
      env, root,
      own: (name: string, text: string) => add(`home/.abu/skills/${name}`, name, text),
      builtin: (name: string, text: string) => add(`builtin-skills/${name}`, name, text),
      ofComputer: (source: 'standard' | 'plugin', name: string, text: string) => add([...deviceSkills, source, name].join('/'), name, text),
      refresh: () => env.refreshSkills({ dataDir: f.dataDir, resourceDir: f.dataDir, deviceSkills }),
      sourceOf: (name: string) => readFileSync(join(root, name, '.abu-sync-source'), 'utf8'),
    };
  }

  it('come after the person\'s own and before the built-in ones, and leave with the list', async () => {
    const { env, root, own, builtin, ofComputer, refresh, sourceOf } = await computerSkills('order');
    own('notes', 'own');
    for (const name of ['notes', 'draw', 'chart']) ofComputer('standard', name, 'standard');
    for (const name of ['draw', 'report']) ofComputer('plugin', name, 'plugin');
    for (const name of ['report', 'chart', 'word']) builtin(name, 'builtin');
    await refresh();
    expect(Object.fromEntries(readdirSync(root).map(name => [name, sourceOf(name)]))).toEqual({
      notes: 'user', draw: 'standard', chart: 'standard', report: 'plugin', word: 'builtin',
    });
    await env.refreshSkills({ dataDir: join(root, '../../..'), resourceDir: join(root, '../../..') });
    expect(readdirSync(root).sort()).toEqual(['chart', 'notes', 'report', 'word']);
    expect(sourceOf('report')).toBe('builtin');
    await env.destroy();
  });

  it('leave the run its other skills when one of them is damaged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env, root, builtin, ofComputer, refresh, sourceOf } = await computerSkills('damaged');
    builtin('draw', 'builtin');
    symlinkSync(root, join(ofComputer('standard', 'draw', 'standard'), 'z-link'));
    await link(join(ofComputer('plugin', 'report', 'plugin'), 'SKILL.md'), join(ofComputer('plugin', 'chart', 'plugin'), 'hardlink'));
    ofComputer('plugin', 'word', 'plugin');
    await refresh();
    expect(readdirSync(root).sort()).toEqual(['draw', 'word']);
    // Nothing of the damaged one is left in the skill that takes its name.
    expect(sourceOf('draw')).toBe('builtin');
    expect(warn).toHaveBeenCalledTimes(3);
    warn.mockRestore();
    await env.destroy();
  });

  it('stop the run when the disk is full', async () => {
    const { env, ofComputer, refresh } = await computerSkills('full');
    ofComputer('standard', 'draw', 'standard');
    vi.mocked(mkdir).mockRejectedValueOnce(Object.assign(new Error('no space'), { code: 'ENOSPC' }));
    await expect(refresh()).rejects.toThrow('no space');
    await env.destroy();
  });
});

it('retries only skills cleanup on the same handle after Docker removed the container', async () => {
  const f = fixture();
  const env = await f.driver.create('retry', f.opts);
  vi.mocked(rm).mockRejectedValueOnce(new Error('cleanup interrupted'));
  await expect(env.destroy()).rejects.toThrow('cleanup interrupted');
  await env.destroy();
  expect(f.commands.filter(command => command === 'rm')).toHaveLength(1);
  expect(readdirSync(join(f.dataDir, 'envs/retry'))).toEqual([]);
});

it('rebuilds owned skills in the same directory on the next run', async () => {
  const f = fixture();
  const directory = join(f.dataDir, 'envs/task');
  const first = await f.driver.create('task', f.opts);
  const inode = statSync(directory).ino;
  writeFileSync(join(directory, 'skills/installed'), 'installed');
  await first.destroy();
  expect(readdirSync(directory)).toEqual([]);
  await f.driver.create('task', f.opts);
  expect(statSync(directory).ino).toBe(inode);
  expect(readdirSync(join(directory, 'skills'))).toEqual([]);
  expect(statSync(join(directory, '.abu-skills-owner')).isFile()).toBe(true);
  await f.driver.remove('task', f.opts);
  expect(readdirSync(directory)).toEqual([]);
});

it.each(['remove', 'missing', 'foreign', 'create'] as const)('recovers a failed marker removal through %s', async next => {
  const f = fixture();
  const directory = join(f.dataDir, 'envs/task');
  await (await f.driver.create('task', f.opts)).reclaim();
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(rm).mockImplementationOnce(fs.rm).mockRejectedValueOnce(new Error('marker removal failed'));
  await expect(f.driver.remove('task', f.opts)).rejects.toThrow('marker removal failed');
  expect(readdirSync(directory)).toEqual(['.abu-skills-owner']);
  if (next === 'create') await (await f.driver.create('task', f.opts)).destroy();
  else if (next === 'remove') await f.driver.remove('task', f.opts);
  else {
    if (next === 'foreign') { f.setStatus('running'); f.labels['org.abu.environment'] = 'other'; }
    expect(await f.driver.status('task', f.opts)).toBe(next);
  }
  expect(readdirSync(directory)).toEqual([]);
});

it('finishes removing the previous skills before a new container can mount them', async () => {
  const f = fixture();
  await (await f.driver.create('task', f.opts)).reclaim();
  const skills = join(f.dataDir, 'envs/task/skills');
  writeFileSync(join(skills, 'previous'), 'previous');
  vi.mocked(rm).mockRejectedValueOnce(new Error('recursive removal interrupted'));
  await expect(f.driver.remove('task', f.opts)).rejects.toThrow('recursive removal interrupted');
  const env = await f.driver.create('task', f.opts);
  expect(readdirSync(skills)).toEqual([]);
  await env.destroy();
});

it.each(['root', 'bundle', 'intent', 'staging', 'write', 'partial write', 'link', 'unlink', 'rename', 'finish'] as const)(
  'recovers interrupted skills creation at %s', async step => {
    const f = fixture();
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const failure = new Error('creation interrupted');
    if (step === 'root') vi.mocked(mkdir).mockRejectedValueOnce(failure);
    if (step === 'bundle') vi.mocked(mkdir).mockImplementationOnce(fs.mkdir).mockRejectedValueOnce(failure);
    if (step === 'intent') vi.mocked(symlink).mockRejectedValueOnce(failure);
    if (step === 'staging') vi.mocked(mkdir).mockImplementationOnce(fs.mkdir).mockImplementationOnce(fs.mkdir).mockRejectedValueOnce(failure);
    if (step === 'write') vi.mocked(writeFile).mockRejectedValueOnce(failure);
    if (step === 'partial write') vi.mocked(writeFile).mockImplementationOnce(async (path, data) => {
      await fs.writeFile(path, String(data).slice(0, 8));
      throw failure;
    });
    if (step === 'link') vi.mocked(link).mockRejectedValueOnce(failure);
    if (step === 'unlink') vi.mocked(unlink).mockRejectedValueOnce(failure);
    if (step === 'rename') vi.mocked(rename).mockRejectedValueOnce(failure);
    if (step === 'finish') vi.mocked(unlink).mockImplementationOnce(fs.unlink).mockRejectedValueOnce(failure);
    await expect(f.driver.create('task', f.opts)).rejects.toBe(failure);
    expect(f.commands).not.toContain('create');
    const directory = join(f.dataDir, 'envs/task');
    expect(await f.driver.status('task', f.opts)).toBe('missing');
    if (step === 'root' || step === 'bundle') expect(existsSync(directory)).toBe(false);
    else expect(readdirSync(directory)).toEqual([]);
    await (await f.driver.create('task', f.opts)).destroy();
    expect(readdirSync(directory)).toEqual([]);
  });

it('preserves an unmarked directory that appears before publication', async () => {
  const f = fixture();
  const skills = join(f.dataDir, 'envs/task/skills');
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let inode: number | undefined;
  vi.mocked(unlink).mockImplementationOnce(async path => {
    await fs.unlink(path);
    mkdirSync(skills);
    inode = statSync(skills).ino;
  });
  await expect(f.driver.create('task', f.opts)).rejects.toThrow('Unexpected skills directory');
  await f.driver.remove('task', f.opts);
  expect(statSync(skills).ino).toBe(inode);
});

it('keeps a replacement staging directory when its inode differs from the published owner', async () => {
  const f = fixture();
  vi.mocked(rename).mockRejectedValueOnce(new Error('publication interrupted'));
  await expect(f.driver.create('task', f.opts)).rejects.toThrow('publication interrupted');
  const directory = join(f.dataDir, 'envs/task');
  const stage = join(directory, readlinkSync(join(directory, '.abu-skills-pending')));
  renameSync(stage, stage + '-original');
  mkdirSync(stage);
  await expect(f.driver.remove('task', f.opts)).rejects.toThrow('Unexpected skills staging directory');
  expect(existsSync(stage)).toBe(true);
  rmSync(stage, { recursive: true });
  renameSync(stage + '-original', stage);
  await f.driver.remove('task', f.opts);
  expect(readdirSync(directory)).toEqual([]);
});

it('retries cleanup of a draft without deleting unrelated files in the staging directory', async () => {
  const f = fixture();
  vi.mocked(link).mockRejectedValueOnce(new Error('publication interrupted'));
  await expect(f.driver.create('task', f.opts)).rejects.toThrow('publication interrupted');
  const directory = join(f.dataDir, 'envs/task');
  const stage = join(directory, readlinkSync(join(directory, '.abu-skills-pending')));
  const file = join(stage, 'unrelated');
  writeFileSync(file, 'keep');
  await expect(f.driver.remove('task', f.opts)).rejects.toMatchObject({ code: 'ENOTEMPTY' });
  expect(readFileSync(file, 'utf8')).toBe('keep');
  expect(existsSync(join(stage, 'owner'))).toBe(false);
  rmSync(file);
  await (await f.driver.create('task', f.opts)).destroy();
  expect(readdirSync(directory)).toEqual([]);
});

it('preserves a marker from another data directory even when skills is absent', async () => {
  const f = fixture();
  const directory = join(f.dataDir, 'envs/task');
  const marker = join(directory, '.abu-skills-owner');
  mkdirSync(directory, { recursive: true });
  const content = JSON.stringify(['a'.repeat(32), 'type=volume,src=data,volume-subpath=envs/task/skills', '1', '2']);
  writeFileSync(marker, content);
  await f.driver.remove('task', f.opts);
  await expect(f.driver.create('task', f.opts)).rejects.toThrow('Unexpected skills owner');
  expect(readFileSync(marker, 'utf8')).toBe(content);
  expect(readdirSync(directory)).toEqual(['.abu-skills-owner']);
});

it.each(['foreign', 'missing'] as const)('clears only the owned skills directory for a %s container', async state => {
  const f = fixture();
  await (await f.driver.create('task', f.opts)).reclaim();
  const directory = join(f.dataDir, 'envs/task');
  writeFileSync(join(directory, 'skills/installed'), 'installed');
  mkdirSync(join(f.dataDir, 'workspaces/files'), { recursive: true });
  const file = join(f.dataDir, 'workspaces/files/user');
  writeFileSync(file, 'kept');
  if (state === 'foreign') f.labels['org.abu.environment'] = 'other';
  else f.setStatus('');
  expect(await f.driver.status('task', f.opts)).toBe(state);
  expect(readdirSync(directory)).toEqual([]);
  expect(readFileSync(file, 'utf8')).toBe('kept');
  expect(f.commands).not.toContain('rm');
});

it('leaves an unmarked task directory alone', async () => {
  const f = fixture();
  const directory = join(f.dataDir, 'envs/task/skills');
  mkdirSync(directory, { recursive: true });
  expect(await f.driver.status('task', f.opts)).toBe('missing');
  expect(existsSync(directory)).toBe(true);
});

it('waits for Docker to confirm removal before expiring the handle', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    const handle = await f.driver.create('removing', f.opts);
    f.setStatus('removing');
    const queries = f.commands.length;
    const result = Promise.allSettled([f.driver.status('removing', f.opts)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.commands.length).toBe(queries + 1);
    f.setStatus('');
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toEqual([{ status: 'fulfilled', value: 'missing' }]);
    expect(f.commands.length).toBe(queries + 2);
    await expect(handle.pause()).rejects.toThrow('expired');
  } finally { vi.useRealTimers(); }
});

it('reports a Docker service failure when removal outlives its deadline', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    await (await f.driver.create('stuck', f.opts)).reclaim();
    f.setStatus('removing');
    const result = Promise.allSettled([f.driver.status('stuck', f.opts)]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toMatchObject([{ status: 'rejected', reason: { message: 'Docker container removal timed out' } }]);
    expect(f.commands).not.toContain('rm');
  } finally { vi.useRealTimers(); }
});

it('bounds the Docker inspection request itself while waiting for removal', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    f.setStatus('removing');
    const result = Promise.allSettled([f.driver.status('blocked', f.opts)]);
    await vi.advanceTimersByTimeAsync(0);
    const request = new EventEmitter();
    let aborted = false;
    boundary.get.mockImplementationOnce(({ signal }) => {
      signal?.addEventListener('abort', () => {
        aborted = true;
        request.emit('error', signal.reason);
      });
      return request;
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(aborted).toBe(true);
    expect(await result).toMatchObject([{ status: 'rejected', reason: { message: 'Docker container removal timed out' } }]);
  } finally { vi.useRealTimers(); }
});

it('rejects live duplicates, changed bindings and containers owned by another application', async () => {
  const { driver, opts, labels } = fixture();
  const env = await driver.create('task', opts);
  await expect(driver.create('task', opts)).rejects.toThrow('already exists');
  await env.reclaim();
  await expect(driver.create('task', { ...opts, imageKind: 'connector', limits: connectorEnvironmentLimits() })).rejects.toThrow('binding');
  await expect(driver.create('task', { ...opts, workspace: { kind: 'cloudFolder', id: 'files' } })).rejects.toThrow('binding');
  labels['org.abu.environment'] = 'someone-else';
  await expect(driver.open('task')).rejects.toThrow('Unexpected Docker container');
});

it('preserves inspection and container removal failures together', async () => {
  const f = fixture();
  const inspect = new Error('inspect failed');
  const remove = new Error('rm failed');
  const get = boundary.get.getMockImplementation()!;
  boundary.get.mockImplementationOnce(get).mockImplementationOnce(() => { throw inspect; });
  boundary.cli.mockResolvedValueOnce({ stdout: 'a'.repeat(64) }).mockRejectedValueOnce(remove);
  await expect(f.driver.create('task', f.opts)).rejects.toMatchObject({
    name: 'AggregateError', errors: [inspect, remove],
  });
  expect(boundary.cli.mock.calls.at(-1)?.[1].slice(2)).toEqual(['rm', '--force', 'a'.repeat(64)]);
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
    const child = Object.assign(new EventEmitter(), { pid: 1, stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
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

it('lists environments by their label and removes one by its container identifier', async () => {
  const { driver, dataDir, opts, host, labels } = fixture();
  host.NanoCpus = 1e9;
  host.Memory = host.MemorySwap = 2 ** 30;
  await driver.create('connector-a', { ...opts, imageKind: 'connector', limits: connectorEnvironmentLimits() });
  const container = 'a'.repeat(64);
  const calls: string[][] = [];
  boundary.cli.mockImplementation(async (_exe: string, argv: string[]) => {
    const args = argv.slice(2);
    calls.push(args);
    if (args[0] === 'container' && args[1] === 'ls') return { stdout: 'connector-a\ntask-b\nconnector-c\n' };
    return { stdout: '' };
  });
  expect(await driver.listEnvironments(dataDir, 'connector-')).toEqual(['connector-a', 'connector-c']);
  expect(calls[0]).toEqual(['container', 'ls', '--all', '--filter', 'label=org.abu.environment', '--format', '{{.Label "org.abu.environment"}}']);
  expect(driver.probeDirectories(dataDir)).toEqual([join(dataDir, 'workspaces'), join(dataDir, 'envs')]);

  await driver.remove('connector-a');
  expect(calls.slice(1)).toEqual([['rm', '--force', container]]);
  // A container of that name that is not the environment stays.
  labels['org.abu.environment'] = 'someone-else';
  await expect(driver.remove('connector-a')).rejects.toThrow('Unexpected Docker container');
  expect(calls).toHaveLength(2);
});

it('keeps the environment wire open when the creation signal aborts after create succeeded', async () => {
  const f = fixture();
  const abort = new AbortController();
  const env = await f.driver.create('long-lived', f.opts, abort.signal);
  try {
    abort.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    expect(await env.file.list({ root: 'home', path: '.' })).toEqual([]);
  } finally {
    await env.destroy();
  }
});

it('creates and verifies a connector container with 1 CPU and 1 GiB memory', async () => {
  const f = fixture();
  f.host.NanoCpus = 1e9;
  f.host.Memory = 2 ** 30;
  f.host.MemorySwap = 2 ** 30;
  const connectorOpts = {
    workspace: { kind: 'empty' as const, id: 'files' },
    imageVersion: 'v1',
    imageKind: 'connector' as const,
    limits: { cpus: 1 as const, pids: 1024 as const, memoryBytes: 2 ** 30, upperBytes: 20 * 2 ** 30 },
  };
  const env = await f.driver.create('connector-limits', connectorOpts);
  try {
    expect(await env.file.list({ root: 'home', path: '.' })).toEqual([]);
    const binding = JSON.parse(f.labels['org.abu.binding']) as string[];
    expect(binding).toContain('--cpus=1');
    expect(binding).toContain(`--memory=${2 ** 30}`);
  } finally {
    await env.destroy();
  }
});

it.each<[string, (f: ReturnType<typeof fixture>) => void]>([
  ['malformed JSON', f => { f.labels['org.abu.binding'] = 'not-valid-json'; }],
  ['a non-array binding', f => { f.labels['org.abu.binding'] = '{}'; }],
  ['empty arguments', f => { f.labels['org.abu.binding'] = '[]'; }],
  ['a different workspace', f => { f.host.Mounts[0].VolumeOptions.Subpath = 'workspaces/foreign'; }],  ['an invalid workspace identifier', f => {
    f.labels['org.abu.binding'] = f.labels['org.abu.binding'].replace('workspaces/files', 'workspaces/bad_id');
    f.host.Mounts[0].VolumeOptions.Subpath = 'workspaces/bad_id';
  }],
  ['the label of another environment', f => { f.labels['org.abu.environment'] = 'other'; }],
  ['the label of another data directory', f => { f.labels['org.abu.dataDirectoryId'] = 'fedcba9876543210fedcba9876543210'; }],
  ['no binding label', f => { delete f.labels['org.abu.binding']; }],
])('reports a foreign container for %s and only inspects it', async (_name, mutate) => {
  const f = fixture();
  f.driver.bindDataDirectory({ id: '0123456789abcdef0123456789abcdef', usesLegacyName: () => false, releaseLegacyName: () => {} });
  await (await f.driver.create('task', f.opts)).reclaim();
  f.setStatus('running');
  f.commands.length = 0;
  mutate(f);
  expect(await f.driver.status('task', f.opts)).toBe('foreign');
  expect(readdirSync(join(f.dataDir, 'envs/task'))).toEqual([]);
  await expect(f.driver.destroy('task', f.opts)).rejects.toThrow();
  expect(f.commands).toEqual(['container', 'container']);
});

it.each<[string, (f: ReturnType<typeof fixture>) => void]>([
  ['no isolated accounts label', f => { delete f.labels['org.abu.isolated-accounts']; }],
  ['writable skills', f => { f.mounts[1].RW = true; }],
  ['a missing agent mount', f => { f.host.Mounts.pop(); f.mounts.pop(); }],
  ['a workspace that takes the owner of the image', f => { f.host.Mounts[0].VolumeOptions.NoCopy = false; }],
  ['Runtime', f => { f.host.Runtime = 'runc'; }],
  ['Privileged', f => { f.host.Privileged = true; }],
  ['CapDrop', f => { f.host.CapDrop = []; }],
  ['CapAdd', f => { Object.assign(f.host, { CapAdd: ['CAP_NET_ADMIN'] }); }],
  ['SecurityOpt', f => { f.host.SecurityOpt = []; }],
  ['NetworkMode', f => { f.host.NetworkMode = 'bridge'; }],
  ['an attached network', f => { Object.assign(f.networks, { bridge: {} }); }],
])('reports its own container with %s as changed and removes it through its recorded parameters', async (_name, mutate) => {
  const f = fixture();
  f.driver.bindDataDirectory({ id: '0123456789abcdef0123456789abcdef', usesLegacyName: () => false, releaseLegacyName: () => {} });
  await (await f.driver.create('task', f.opts)).reclaim();
  f.setStatus('running');
  mutate(f);
  const recorded = { workspace: f.opts.workspace, imageVersion: 'v1', imageKind: 'task' as const };
  expect(await f.driver.status('task', f.opts)).toEqual({ status: 'changed', recorded });
  await expect(f.driver.open('task')).rejects.toThrow('Docker configuration mismatch');
  // Parameters other than the recorded ones name another environment, which stays.
  f.commands.length = 0;
  await expect(f.driver.destroy('task', { ...f.opts, imageVersion: 'v2' })).rejects.toThrow('Environment binding changed');
  expect(f.commands).toEqual(['container']);
  await f.driver.destroy('task', { ...f.opts, ...recorded });
  expect(f.commands).toEqual(['container', 'container', 'rm']);
  expect(await f.driver.status('task', f.opts)).toBe('missing');
});

it('rebuilds an environment whose own container predates the isolated accounts image', async () => {
  const f = fixture();
  await (await f.driver.create('legacy', f.opts)).reclaim();
  delete f.labels['org.abu.isolated-accounts'];
  f.commands.length = 0;
  const state = await f.driver.status('legacy', f.opts);
  expect(state).toEqual({ status: 'changed', recorded: { workspace: f.opts.workspace, imageVersion: 'v1', imageKind: 'task' } });
  await expect(f.driver.create('legacy', { ...f.opts, layer: 'existing' })).rejects.toThrow('isolated accounts image');
  expect(f.commands).not.toContain('start');
  await f.driver.destroy('legacy', f.opts);
  expect(await f.driver.status('legacy', f.opts)).toBe('missing');
  // The image installed since carries the label.
  f.labels['org.abu.isolated-accounts'] = '1';
  f.commands.length = 0;
  const env = await f.driver.create('legacy', f.opts);
  expect(f.commands).toContain('create');
  expect(await f.driver.status('legacy', f.opts)).toBe('running');
  await env.destroy();
});

it('replaces the Docker environment for the next queued handoff input when skills verification fails on resume', async () => {
  const f = fixture();
  const { conversationId: id, package: packet } = methods['handoff.toCloud'].params.parse(handoffToCloudFixture.params);
  f.host.Mounts[0].VolumeOptions.Subpath = 'workspaces/' + id;
  const skillSource = join(f.dataDir, 'home/.abu/skills/report');
  mkdirSync(skillSource, { recursive: true });
  writeFileSync(join(skillSource, 'SKILL.md'), '---\nname: report\n---\nReport skill');

  resetGoalDriverForTest();
  const clock = manualClock();
  const store = openStore(join(f.dataDir, 'abu.db'), clock);
  const events = createEventLog(store);
  const router = new MethodRouter();
  const workers: Array<{ handler: workerProcess.WorkerHandler; exit: ReturnType<typeof Promise.withResolvers<number>>; mode: unknown }> = [];
  const spawnSpy = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(({ handler }) => {
    const exit = Promise.withResolvers<number>();
    return {
      exited: exit.promise, stderr: () => '', running: () => true,
      request: async (method, params) => {
        if (method === 'worker.start') workers.push({ handler, exit, mode: params.mode });
        return { ok: true };
      },
      notify: () => {}, kill: async () => { exit.resolve(-1); return exit.promise; },
    };
  });
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const service = await RunService.start({
    store, events: () => events, cpus: 2, totalMemoryBytes: 8 * 2 ** 30,
    settings: () => ({ revision: 1, settings: { language: 'en-US', permissionMode: 'smart', activeModel: { providerId: 'p', modelId: 'm' } } }),
    deviceTools: () => [],
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(f.dataDir, 'connector-environments')),
    envDriver: f.driver, imageVersion: 'v1', resourceDir: f.dataDir, workerPath: join(f.dataDir, 'worker.mjs'),
    egress: () => { throw new Error('Unexpected worker request'); },
  });
  registerRunMethods(router, () => service);
  registerInputMethods(router, store, () => service);
  registerHandoffMethods(router, store, () => service, events, async () => []);
  const desk = await openFileSession(store, { router, events, registry: new SessionRegistry() });
  const drain = async () => {
    await Promise.resolve();
    while (service['work'].size) {
      await Promise.all(service['work']);
      await Promise.resolve();
    }
  };
  try {
    await desk.client.call('handoff.toCloud', {
      conversationId: id,
      locationRevision: 0,
      clientRequestId: newRequestId(),
      origin: { deviceId: desk.device.deviceId },
      package: { ...packet, goal: null },
      packageSha256: digestOfPackage({ ...packet, goal: null }),
    });
    await drain();
    const run1Id = service.activeRun(id)!.id;
    expect(workers).toHaveLength(1);
    expect(workers[0].mode).toBe('new');
    expect(readFileSync(join(f.dataDir, 'envs', id, 'skills/report/SKILL.md'), 'utf8')).toContain('Report skill');

    await workers[0].handler.request('state.save', {
      expectedRevision: 0, state: { status: 'suspended', loop: { execution: { plannedSteps: [] } } },
    });
    await workers[0].handler.request('wait.enter', { kind: 'approval', toolUseId: 'call-1', detail: { summary: 'check' } });
    await workers[0].handler.request('run.settled', { stopReason: 'suspended', roundsUsed: 1 });
    workers[0].exit.resolve(0);
    await workers[0].exit.promise;
    await drain();
    expect(service.run(run1Id)).toMatchObject({ state: 'waiting', env_state: 'paused' });
    const beforeResume = f.commands.length;

    rmSync(join(f.dataDir, 'envs', id, 'skills'), { recursive: true });

    const [item] = pendingItems(store, run1Id);
    service.decideApproval({ approvalId: item.id, revision: item.revision, allow: true, deviceId: null });
    await drain();

    expect(service.run(run1Id)).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('Skills ownership changed'),
    });
    const queue = service.queuedInputs(id);
    const { messageId, body } = packet.inputs!.records[0];
    expect(queue).toEqual([{ id: messageId, text: body!.content, timestamp: body!.timestamp, paused: true, mayHaveRun: true }]);
    expect(service.activeRun(id)).toBeUndefined();
    expect(workers).toHaveLength(1);

    expect(await desk.client.call('inputs.decide', {
      conversationId: id, messageId, seenFact: 'mayHaveRun', decision: 'send', newMessageId: 'follow-up-again', clientRequestId: newRequestId(),
    })).toMatchObject({ outcome: 'accepted' });
    await drain();
    const run2 = service.activeRun(id);
    expect(run2?.id).not.toBe(run1Id);
    expect(run2).toMatchObject({ state: 'running', env_state: 'running' });
    expect(workers).toHaveLength(2);
    expect(workers[1].mode).toBe('new');
    expect(f.commands.slice(beforeResume).filter(op => op === 'rm' || op === 'create')).toEqual(['rm', 'create']);
    expect(readFileSync(join(f.dataDir, 'envs', id, 'skills/report/SKILL.md'), 'utf8')).toContain('Report skill');

    await workers[1].handler.request('run.settled', { stopReason: 'completed', roundsUsed: 1 });
    workers[1].exit.resolve(0);
    await workers[1].exit.promise;
    await drain();
    expect(service.run(run2!.id)).toMatchObject({ state: 'finished' });
  } finally {
    await desk.close();
    await service.halt();
    store.close();
    errorSpy.mockRestore();
    spawnSpy.mockRestore();
    resetGoalDriverForTest();
  }
});
