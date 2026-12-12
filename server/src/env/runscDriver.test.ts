import { lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { duplexPair } from 'node:stream';
import { createConnection, type Socket } from 'node:net';
import { totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { cgroupState, EnvctlFailure, EnvctlVersionMismatch, envctlAddWorkspaceBytes, envctlAdoptRestored, envctlGrantAccess, envctlRequest, envctlSocket, envctlUsage, RunscDriver } from './runscDriver';
import { connectorEnvironmentLimits, environmentLimits } from './driver';
import { decodeFrames, encodeFrame } from './frames';

vi.mock('node:net', async original => ({ ...await original<typeof import('node:net')>(), createConnection: vi.fn() }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, lstatSync: vi.fn(fs.lstatSync) };
});

it('sends one JSON line and preserves envd bytes following a fragmented reply', async () => {
  const [wire, input] = duplexPair();
  const sent: Buffer[] = [];
  input.on('data', bytes => sent.push(bytes));
  const result = envctlRequest(wire, { op: 'exec', envId: 'task', isolatedAccounts: true });
  input.write(Buffer.from([0, 0]));
  input.write(Buffer.concat([Buffer.from([0, 11]), Buffer.from('{"ok":true}frames')]));
  await result;
  expect(Buffer.concat(sent).toString()).toBe('{"op":"exec","envId":"task","isolatedAccounts":true}\n');
  expect(wire.read(6)?.toString()).toBe('frames');
  input.end();
  wire.end();
});

it.each([Buffer.from([0, 0, 0, 0]), Buffer.from([1, 0, 0, 0]), Buffer.from([0, 0, 0, 8, 1]),
  Buffer.concat([Buffer.from([0, 0, 0, 18]), Buffer.from('{"error":"denied"}')])])('rejects invalid or unsuccessful replies', async bytes => {
  const [wire, input] = duplexPair();
  input.resume();
  const result = envctlRequest(wire, { op: 'pause', envId: 'task' });
  input.end(bytes);
  await expect(result).rejects.toThrow();
});

it('rejects oversized requests before sending any bytes', async () => {
  const [wire, peer] = duplexPair();
  await expect(envctlRequest(wire, { op: 'create', envId: 'a'.repeat(4096) })).rejects.toThrow('4096');
  expect(peer.readableLength).toBe(0);
});

it('creates through envctl with the requested quota and uses a separate connection for each lifecycle request', async () => {
  const operations: Record<string, unknown>[] = [];
  let state: Record<string, unknown> = { bytes: 9876, memoryMax: '4294967296', cpuMax: '200000 100000', pidsMax: '1024', oomKills: 2 };
  vi.mocked(createConnection).mockImplementation((path: unknown) => {
    expect(path).toBe(envctlSocket);
    const [client, peer] = duplexPair();
    peer.once('data', bytes => {
      expect(bytes.at(-1)).toBe(10);
      const req = JSON.parse(bytes.toString());
      operations.push(req);
      const response = Buffer.from(JSON.stringify(req.op === 'memoryCurrent' ? { ok: true, ...state } : { ok: true }));
      const size = Buffer.alloc(4);
      size.writeUInt32BE(response.length);
      peer.write(Buffer.concat([size, response]));
      if (req.op === 'exec') {
        peer.on('data', buffer => {
          for (const frame of decodeFrames(buffer).frames) {
            peer.write(encodeFrame({ channel: 0, id: frame.id, payload: Buffer.from('{"result":null}') }));
          }
        });
      } else peer.end();
    });
    return client as Socket;
  });
  const limits = { ...connectorEnvironmentLimits(), upperBytes: 64 * 2 ** 20 };
  const workspace = { kind: 'empty' as const, id: 'files' };
  const env = await new RunscDriver().create('task', { workspace, limits, imageVersion: 'v2', imageKind: 'connector' });
  expect(operations[2]).toEqual({ op: 'exec', envId: 'task', isolatedAccounts: true });
  expect(operations[0]).toEqual({ op: 'create', envId: 'task', workspace, imageVersion: 'v2', imageKind: 'connector',
    memoryBytes: limits.memoryBytes, upperBytes: limits.upperBytes });
  await env.pause();
  expect(await env.memoryCurrent()).toBe(9876);
  expect(await cgroupState('task')).toEqual(state);
  const complete = state;
  for (const invalid of [{ bytes: 9876 }, { ...complete, bytes: -1 }, { ...complete, oomKills: '2' }, { ...complete, pidsMax: 1024 }]) {
    state = invalid;
    await expect(env.memoryCurrent()).rejects.toThrow('Invalid cgroup state');
  }
  await env.resume();
  await env.reclaim();
  await env.destroy();
  expect(operations.map(request => request.op)).toEqual(['create', 'start', 'exec', 'pause', ...Array<string>(6).fill('memoryCurrent'), 'resume', 'stop', 'delete']);
  vi.mocked(lstatSync).mockImplementation(path => path === '/var/lib/abu/envs/gone' ? undefined : { isDirectory: () => true } as ReturnType<typeof lstatSync>);
  try {
    const driver = new RunscDriver();
    await driver.destroy('kept');
    await driver.destroy('gone');
    expect(operations.slice(13)).toEqual([{ op: 'delete', envId: 'kept' }]);
  } finally { vi.mocked(lstatSync).mockRestore(); }
});

/**
 * A stand-in for envctl and envd: every request and every control frame succeeds, a command runs
 * until its environment is deleted, and a delete closes the environment's connection, as envctl
 * does once the environment's sandbox has ended.
 */
function holdCommands() {
  const attached: ReturnType<typeof duplexPair>[1][] = [];
  vi.mocked(createConnection).mockImplementation(() => {
    const [client, peer] = duplexPair();
    peer.once('data', bytes => {
      const { op } = JSON.parse(bytes.toString());
      peer.write(Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('{"ok":true}')]));
      if (op === 'exec') {
        attached.push(peer);
        peer.on('data', buffer => {
          for (const frame of decodeFrames(buffer).frames) {
            if (frame.channel === 0) peer.write(encodeFrame({ channel: 0, id: frame.id, payload: Buffer.from('{"result":null}') }));
          }
        });
        return;
      }
      if (op === 'delete') for (const connection of attached.splice(0)) connection.end();
      peer.end();
    });
    return client as Socket;
  });
}

// Linux check W15 round 10: a command a test leaves running ends when the test's environment is
// deleted, and the test takes that end as its result.
it('ends a command that still runs when its environment is deleted', async () => {
  holdCommands();
  const ended: Promise<string>[] = [];
  // Hooks run last registered first: this one runs once the environment below is deleted.
  onTestFinished(async () => { expect(await Promise.all(ended)).toEqual(['Environment disconnected']); });
  const env = await new RunscDriver().create('held', {
    workspace: { kind: 'empty', id: 'held' }, imageVersion: 'v2', imageKind: 'task', limits: environmentLimits(totalmem()),
  });
  onTestFinished(() => env.destroy());
  const holder = env.exec(['sleep', '600'], { cwd: '/workspace', env: {} });
  ended.push(holder.exit.then(code => `exit ${code}`, (error: Error) => error.message));
});

it('lists environments by their bundles and deletes one through envctl', async () => {
  mkdirSync(resolve('.agent'), { recursive: true });
  const dataDir = mkdtempSync(resolve('.agent/runsc-driver-'));
  try {
    const driver = new RunscDriver();
    expect(await driver.listEnvironments(dataDir, 'connector-')).toEqual([]);
    for (const name of ['connector-a', 'task-b', '.removed']) mkdirSync(join(dataDir, 'envs', name), { recursive: true });
    expect(await driver.listEnvironments(dataDir, 'connector-')).toEqual(['connector-a']);
    expect(driver.probeDirectories(dataDir)).toEqual([join(dataDir, 'workspaces')]);

    const requests: Record<string, unknown>[] = [];
    vi.mocked(createConnection).mockImplementation(() => {
      const [client, peer] = duplexPair();
      peer.once('data', bytes => {
        requests.push(JSON.parse(bytes.toString()));
        const response = Buffer.from('{"ok":true}');
        const size = Buffer.alloc(4);
        size.writeUInt32BE(response.length);
        peer.end(Buffer.concat([size, response]));
      });
      return client as Socket;
    });
    await driver.remove('connector-a');
    expect(requests).toEqual([{ op: 'delete', envId: 'connector-a' }]);
    await expect(driver.remove('../task')).rejects.toThrow('Invalid environment identifier');
  } finally {
    rmSync(dataDir, { recursive: true });
  }
});

it('keeps the environment wire open when the creation signal aborts after create succeeded', async () => {
  vi.mocked(createConnection).mockImplementation(() => {
    const [client, peer] = duplexPair();
    peer.once('data', bytes => {
      const req = JSON.parse(bytes.toString());
      const response = Buffer.from('{"ok":true}');
      const size = Buffer.alloc(4);
      size.writeUInt32BE(response.length);
      peer.write(Buffer.concat([size, response]));
      if (req.op === 'exec') {
        peer.on('data', buffer => {
          for (const frame of decodeFrames(buffer).frames) {
            const op = JSON.parse(frame.payload.toString()).op;
            peer.write(encodeFrame({ channel: 0, id: frame.id, payload: Buffer.from(JSON.stringify({ result: op === 'list' ? [] : null })) }));
          }
        });
      } else peer.end();
    });
    return client as Socket;
  });
  const abort = new AbortController();
  const env = await new RunscDriver().create('connector-live', {
    workspace: { kind: 'empty', id: 'files' },
    imageVersion: 'v2',
    imageKind: 'connector',
    limits: connectorEnvironmentLimits(),
  }, abort.signal);
  try {
    abort.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    expect(await env.file.list({ root: 'home', path: '.' })).toEqual([]);
  } finally {
    await env.destroy();
  }
});

it('requests grantAccess from envctl for a connector workspace', async () => {
  const requests: Record<string, unknown>[] = [];
  replyWith(requests, [{ ok: true }]);
  await envctlGrantAccess({ workspace: { kind: 'upload', id: 'connector-1' } });
  expect(requests).toEqual([{ op: 'grantAccess', workspace: { kind: 'upload', id: 'connector-1' } }]);
});

function replyWith(requests: Record<string, unknown>[], replies: Record<string, unknown>[]) {
  vi.mocked(createConnection).mockImplementation(() => {
    const [client, peer] = duplexPair();
    peer.once('data', bytes => {
      requests.push(JSON.parse(bytes.toString()));
      const response = Buffer.from(JSON.stringify(replies.shift()));
      const size = Buffer.alloc(4);
      size.writeUInt32BE(response.length);
      peer.end(Buffer.concat([size, response]));
    });
    return client as Socket;
  });
}

it.each(['delete', 'stop'])('preserves start and %s failures together', async cleanup => {
  const requests: Record<string, unknown>[] = [];
  replyWith(requests, [{ ok: true }, { error: 'start failed' }, { error: cleanup + ' failed' }]);
  const driver = new RunscDriver();
  const signal = cleanup === 'delete' ? new AbortController().signal : undefined;
  await expect(driver.create('example', {
    workspace: { kind: 'empty', id: 'files' }, imageVersion: 'v1',
    imageKind: 'connector', limits: connectorEnvironmentLimits(),
  }, signal)).rejects.toMatchObject({
    name: 'AggregateError', errors: [{ message: 'start failed' }, { message: cleanup + ' failed' }],
  });
  expect(requests.map(request => request.op)).toEqual(['create', 'start', cleanup]);
});

it('measures writable layers and task folders through envctl and rejects a failed or malformed measurement', async () => {
  const requests: Record<string, unknown>[] = [];
  const replies = [
    { ok: true, bytes: 8192, includesWorkspace: true, initialWorkspaceBytes: 4096, projectQuota: true },
    { ok: true, bytes: 4096, includesWorkspace: false, initialWorkspaceBytes: 0, projectQuota: false },
    { ok: true, bytes: 12288, includesWorkspace: false, initialWorkspaceBytes: 0, projectQuota: false },
    { ok: true, bytes: 2048, includesWorkspace: false, initialWorkspaceBytes: 0, projectQuota: false },
    { error: 'Permission denied', retryable: false }, { ok: true, bytes: -1, includesWorkspace: false, initialWorkspaceBytes: 0, projectQuota: false },
    { ok: true, bytes: 1, projectQuota: false }, { ok: true, bytes: 1, includesWorkspace: false, projectQuota: false },
    { ok: true, bytes: 1, includesWorkspace: true, initialWorkspaceBytes: -1, projectQuota: true },
    { ok: true, bytes: 1, includesWorkspace: false, initialWorkspaceBytes: 0, projectQuota: 'no' },
    // The reply of an abu-envctl from before project quotas.
    { ok: true, bytes: 1, includesWorkspace: false, initialWorkspaceBytes: 0 },
  ];
  replyWith(requests, replies);
  const { meter } = new RunscDriver();
  expect(await meter.environmentBytes('task')).toEqual({ bytes: 8192, includesWorkspace: true, initialWorkspaceBytes: 4096, projectQuota: true });
  expect(await meter.workspaceBytes('workspaces', 'files')).toBe(4096);
  expect(await meter.workspaceBytes('cloud-folders', 'shared')).toBe(12288);
  expect(await meter.environmentBytes('plain')).toEqual({ bytes: 2048, includesWorkspace: false, initialWorkspaceBytes: 0, projectQuota: false });
  await expect(meter.environmentBytes('task')).rejects.toThrow('Permission denied');
  for (let malformed = 0; malformed < 5; malformed++) await expect(meter.environmentBytes('task')).rejects.toThrow('Invalid envctl usage reply');
  const older = await meter.environmentBytes('task').catch((error: unknown) => error);
  expect(older).toBeInstanceOf(EnvctlVersionMismatch);
  expect(older).toMatchObject({ name: 'EnvctlVersionMismatch', message: expect.stringContaining('install command') });
  await expect(meter.environmentBytes('../task')).rejects.toThrow();
  expect(requests.slice(0, 4)).toEqual([
    { op: 'usage', envId: 'task' },
    { op: 'usage', workspace: { kind: 'upload', id: 'files' } },
    { op: 'usage', workspace: { kind: 'cloudFolder', id: 'shared' } },
    { op: 'usage', envId: 'plain' },
  ]);
  expect(requests).toHaveLength(11);
});

// Linux check W15 round 9 item 3: removing a tree a task made 135000 levels deep takes minutes.
// The daemon waits for envctl's answer however long the removal takes.
it('waits for a delete however long envctl takes to remove the environment', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  vi.mocked(lstatSync).mockImplementation(() => ({ isDirectory: () => true }) as ReturnType<typeof lstatSync>);
  try {
    const requests: Record<string, unknown>[] = [];
    vi.mocked(createConnection).mockImplementation(() => {
      const [client, peer] = duplexPair();
      peer.once('data', bytes => {
        requests.push(JSON.parse(bytes.toString()));
        setTimeout(() => peer.end(Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('{"ok":true}')])), 30 * 60_000);
      });
      return client as Socket;
    });
    let settled = false;
    const removed = new RunscDriver().destroy('deep').finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await removed;
    expect(requests).toEqual([{ op: 'delete', envId: 'deep' }]);
  } finally {
    vi.mocked(lstatSync).mockRestore();
    vi.useRealTimers();
  }
});

it('hands restored task and cloud folders from the server account to the task account through envctl', async () => {
  const requests: Record<string, unknown>[] = [];
  replyWith(requests, [{ ok: true }, { ok: true }, { error: 'Permission denied (os error 13)', retryable: false }]);
  await envctlAdoptRestored({ kind: 'upload', id: 'files' });
  await envctlAdoptRestored({ kind: 'cloudFolder', id: 'shared' });
  await expect(envctlAdoptRestored({ kind: 'upload', id: 'files' })).rejects.toThrow('Permission denied');
  await expect(envctlAdoptRestored({ kind: 'upload', id: '../files' })).rejects.toThrow();
  expect(requests).toEqual([
    { op: 'adoptRestored', workspace: { kind: 'upload', id: 'files' } },
    { op: 'adoptRestored', workspace: { kind: 'cloudFolder', id: 'shared' } },
    { op: 'adoptRestored', workspace: { kind: 'upload', id: 'files' } },
  ]);
});

// Decision 9: what the server puts in a task folder for the user raises the environment's limit.
it('reports files the server put in the task folder of an environment to envctl', async () => {
  const requests: Record<string, unknown>[] = [];
  replyWith(requests, [{ ok: true }, { error: 'Environment has no project quota', retryable: false }]);
  await envctlAddWorkspaceBytes('task', 4096);
  await expect(envctlAddWorkspaceBytes('task', 1)).rejects.toThrow('Environment has no project quota');
  for (const bytes of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) await expect(envctlAddWorkspaceBytes('task', bytes)).rejects.toThrow();
  await expect(envctlAddWorkspaceBytes('../task', 1)).rejects.toThrow();
  expect(requests).toEqual([
    { op: 'addWorkspaceBytes', envId: 'task', bytes: 4096 },
    { op: 'addWorkspaceBytes', envId: 'task', bytes: 1 },
  ]);
});

it('reports whether envctl found the tree changed by a task while it read it', async () => {
  replyWith([], [{ error: 'No such file or directory (os error 2)', retryable: true }, { error: 'Permission denied (os error 13)', retryable: false }]);
  const changed = await envctlUsage({ envId: 'task' }).catch((error: unknown) => error);
  expect(changed).toBeInstanceOf(EnvctlFailure);
  expect(changed).toMatchObject({ retryable: true, message: 'No such file or directory (os error 2)' });
  await expect(envctlUsage({ envId: 'task' })).rejects.toMatchObject({ retryable: false });
});

it('grants the abu group access to a writable layer or a task folder through envctl', async () => {
  const requests: Record<string, unknown>[] = [];
  replyWith(requests, [{ ok: true }, { ok: true }, { ok: true }, { error: 'Not a directory (os error 20)', retryable: true }]);
  await envctlGrantAccess({ envId: 'task' });
  await envctlGrantAccess({ workspace: { kind: 'upload', id: 'files' } });
  await envctlGrantAccess({ workspace: { kind: 'cloudFolder', id: 'shared' } });
  await expect(envctlGrantAccess({ envId: 'task' })).rejects.toMatchObject({ retryable: true });
  await expect(envctlGrantAccess({ envId: '../task' })).rejects.toThrow();
  expect(requests).toEqual([
    { op: 'grantAccess', envId: 'task' },
    { op: 'grantAccess', workspace: { kind: 'upload', id: 'files' } },
    { op: 'grantAccess', workspace: { kind: 'cloudFolder', id: 'shared' } },
    { op: 'grantAccess', envId: 'task' },
  ]);
});

