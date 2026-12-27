import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { duplexPair } from 'node:stream';
import { createConnection, type Socket } from 'node:net';
import { totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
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
import { cgroupState, EnvctlFailure, EnvctlVersionMismatch, envctlAddWorkspaceBytes, envctlAdoptRestored, envctlGrantAccess, envctlRequest, envctlSocket, envctlUsage, RunscDriver } from './runscDriver';
import { connectorEnvironmentLimits, environmentLimits } from './driver';
import { decodeFrames, encodeFrame } from './frames';
import { refreshSkills, verifySkills } from './skills';

const envRootMap = vi.hoisted(() => ({
  dir: undefined as string | undefined,
  map<T>(target: T): T {
    if (this.dir && typeof target === 'string' && (target === '/var/lib/abu/envs' || target.startsWith('/var/lib/abu/envs/'))) {
      return (this.dir + target.slice('/var/lib/abu/envs'.length)) as T;
    }
    return target;
  },
}));

vi.mock('node:net', async original => ({ ...await original<typeof import('node:net')>(), createConnection: vi.fn() }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    lstatSync: vi.fn(((target, options) => fs.lstatSync(envRootMap.map(target), options as never)) as typeof fs.lstatSync),
    readFileSync: vi.fn(((target, options) => fs.readFileSync(envRootMap.map(target), options as never)) as typeof fs.readFileSync),
  };
});
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    mkdir: vi.fn(((target, options) => fs.mkdir(envRootMap.map(target), options)) as typeof fs.mkdir),
    open: vi.fn(((target, flags, mode) => fs.open(envRootMap.map(target), flags, mode)) as typeof fs.open),
    readdir: vi.fn(((target, options) => fs.readdir(envRootMap.map(target), options as never)) as typeof fs.readdir),
    rm: vi.fn(((target, options) => fs.rm(envRootMap.map(target), options)) as typeof fs.rm),
    writeFile: vi.fn(((target, data, options) => fs.writeFile(envRootMap.map(target), data, options)) as typeof fs.writeFile),
  };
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

it('rejects a replaced envctl owner record even when the skills directory survives', async () => {
  const dataDir = mkdtempSync(resolve('.agent/runsc-driver-'));
  onTestFinished(() => rmSync(dataDir, { recursive: true }));
  const target = join(dataDir, 'skills');
  const owner = join(dataDir, 'skills-owner.json');
  mkdirSync(target);
  writeFileSync(owner, '[ "task", 1, 2 ]', { mode: 0o600 });
  await refreshSkills(target, { dataDir, resourceDir: dataDir, runId: 'first' }, owner);
  verifySkills(target, 'first', owner);
  renameSync(owner, owner + '-original');
  writeFileSync(owner, '[ "other", 1, 2 ]', { mode: 0o600 });
  expect(() => verifySkills(target, 'first', owner)).toThrow(/ownership/i);
});

it('requires the registered runsc layer in the recreation request', async () => {
  const expected = { workspace: { kind: 'empty' as const, id: 'files' }, imageVersion: 'v2',
    imageKind: 'task' as const, limits: environmentLimits(totalmem()) };
  const requests: unknown[] = [];
  vi.mocked(createConnection).mockImplementationOnce(() => {
    const [client, peer] = duplexPair();
    peer.once('data', bytes => {
      requests.push(JSON.parse(bytes.toString()));
      const response = Buffer.from(JSON.stringify({ error: 'missingLayer', retryable: false }));
      const size = Buffer.alloc(4);
      size.writeUInt32BE(response.length);
      peer.end(Buffer.concat([size, response]));
    });
    return client as Socket;
  });
  await expect(new RunscDriver().create('lost', { ...expected, layer: 'existing' })).rejects.toMatchObject({ name: 'MissingEnvironmentLayer' });
  const { limits, ...binding } = expected;
  expect(requests).toEqual([{ op: 'recreate', envId: 'lost', expected: binding, limits }]);
});

it('inspects the registered runsc binding without attaching and rejects unknown states', async () => {
  const expected = { workspace: { kind: 'empty' as const, id: 'files' }, imageVersion: 'v2',
    imageKind: 'task' as const, limits: environmentLimits(4 * 2 ** 30) };
  const driver = new RunscDriver();
  const binding = { workspace: expected.workspace, imageVersion: 'v2', imageKind: 'task' };
  const recorded = { ...binding, imageVersion: 'v1' };
  for (const status of ['running', 'paused', 'reclaimed', 'missing', 'foreign', 'unknown', 'changed', 'delete']) {
    const requests: unknown[] = [];
    vi.mocked(createConnection).mockImplementationOnce(() => {
      const [client, peer] = duplexPair();
      peer.once('data', bytes => {
        requests.push(JSON.parse(bytes.toString()));
        const response = Buffer.from(JSON.stringify({ ok: true, status, recorded: status === 'changed' ? recorded : undefined }));
        const size = Buffer.alloc(4);
        size.writeUInt32BE(response.length);
        peer.end(Buffer.concat([size, response]));
      });
      return client as Socket;
    });
    if (status === 'delete') await driver.destroy('task', expected);
    else if (status === 'unknown') await expect(driver.status('task', expected)).rejects.toThrow('Invalid environment status');
    else if (status === 'changed') expect(await driver.status('task', expected)).toEqual({ status: 'changed', recorded });
    else expect(await driver.status('task', expected)).toBe(status);
    expect(requests).toEqual([{ op: status === 'delete' ? 'delete' : 'status', envId: 'task', expected: binding }]);
  }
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

it('stops an existing layer on start failure even with a cancellation signal', async () => {
  const requests: Record<string, unknown>[] = [];
  replyWith(requests, [{ ok: true }, { error: 'start failed' }, { ok: true }]);
  await expect(new RunscDriver().create('kept', {
    workspace: { kind: 'empty', id: 'files' }, imageVersion: 'v1', layer: 'existing',
    imageKind: 'connector', limits: connectorEnvironmentLimits(),
  }, new AbortController().signal)).rejects.toThrow('start failed');
  expect(requests.map(request => request.op)).toEqual(['recreate', 'start', 'stop']);
});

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

it('replaces the runsc environment for the next queued handoff input when skills verification fails on resume', async () => {
  mkdirSync(resolve('.agent'), { recursive: true });
  const dataDir = mkdtempSync(resolve('.agent/runsc-driver-'));
  const envsRoot = join(dataDir, 'envs');
  mkdirSync(envsRoot, { recursive: true });
  envRootMap.dir = envsRoot;
  onTestFinished(() => {
    envRootMap.dir = undefined;
    rmSync(dataDir, { recursive: true, force: true });
  });

  const { conversationId: id, package: packet } = methods['handoff.toCloud'].params.parse(handoffToCloudFixture.params);
  const skillSource = join(dataDir, 'home/.abu/skills/report');
  mkdirSync(skillSource, { recursive: true });
  writeFileSync(join(skillSource, 'SKILL.md'), '---\nname: report\n---\nReport skill');

  const bundles = new Map<string, { state: 'created' | 'running' | 'paused' | 'reclaimed' }>();
  const attached = new Map<string, Array<ReturnType<typeof duplexPair>[1]>>();
  const operations: string[] = [];
  vi.mocked(createConnection).mockImplementation(() => {
    const [client, peer] = duplexPair();
    peer.once('data', bytes => {
      const req = JSON.parse(bytes.toString()) as { op: string; envId: string };
      operations.push(req.op);
      let reply: Record<string, unknown> = { ok: true };
      if (req.op === 'create') {
        const bundle = join(envsRoot, req.envId);
        mkdirSync(join(bundle, 'skills'), { recursive: true });
        writeFileSync(join(bundle, 'skills-owner.json'), JSON.stringify([req.envId, 1, 2]), { mode: 0o600 });
        bundles.set(req.envId, { state: 'created' });
      } else if (req.op === 'start' || req.op === 'resume') {
        bundles.get(req.envId)!.state = 'running';
      } else if (req.op === 'pause') {
        bundles.get(req.envId)!.state = 'paused';
      } else if (req.op === 'stop') {
        bundles.get(req.envId)!.state = 'reclaimed';
      } else if (req.op === 'status') {
        reply = { ok: true, status: bundles.get(req.envId)?.state ?? 'missing' };
      } else if (req.op === 'memoryCurrent') {
        reply = { ok: true, bytes: 1024, memoryMax: '4294967296', cpuMax: '200000 100000', pidsMax: '1024', oomKills: 0 };
      } else if (req.op === 'delete') {
        rmSync(join(envsRoot, req.envId), { recursive: true, force: true });
        bundles.delete(req.envId);
        for (const stream of attached.get(req.envId)?.splice(0) ?? []) stream.end();
      }
      const payload = Buffer.from(JSON.stringify(reply));
      const size = Buffer.alloc(4);
      size.writeUInt32BE(payload.length);
      peer.write(Buffer.concat([size, payload]));
      if (req.op === 'exec') {
        const list = attached.get(req.envId) ?? [];
        list.push(peer);
        attached.set(req.envId, list);
        peer.on('data', buffer => {
          for (const frame of decodeFrames(buffer).frames) {
            const op = JSON.parse(frame.payload.toString()).op;
            peer.write(encodeFrame({ channel: 0, id: frame.id, payload: Buffer.from(JSON.stringify({ result: op === 'list' ? [] : null })) }));
          }
        });
      } else {
        peer.end();
      }
    });
    return client as Socket;
  });

  resetGoalDriverForTest();
  const driver = new RunscDriver();
  const totalMemoryBytes = driver.totalMemoryBytes;
  const clock = manualClock();
  const store = openStore(join(dataDir, 'abu.db'), clock);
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
    store, events: () => events, cpus: 2, totalMemoryBytes,
    settings: () => ({ revision: 1, settings: { language: 'en-US', permissionMode: 'smart', activeModel: { providerId: 'p', modelId: 'm' } } }),
    deviceTools: () => [],
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(dataDir, 'connector-environments')),
    envDriver: driver, imageVersion: 'v1', resourceDir: dataDir, workerPath: join(dataDir, 'worker.mjs'),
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
    expect(readFileSync(join(envsRoot, id, 'skills/report/SKILL.md'), 'utf8')).toContain('Report skill');

    await workers[0].handler.request('state.save', {
      expectedRevision: 0, state: { status: 'suspended', loop: { execution: { plannedSteps: [] } } },
    });
    await workers[0].handler.request('wait.enter', { kind: 'approval', toolUseId: 'call-1', detail: { summary: 'check' } });
    await workers[0].handler.request('run.settled', { stopReason: 'suspended', roundsUsed: 1 });
    workers[0].exit.resolve(0);
    await workers[0].exit.promise;
    await drain();
    expect(service.run(run1Id)).toMatchObject({ state: 'waiting', env_state: 'paused' });

    rmSync(join(envsRoot, id, 'skills'), { recursive: true });

    const [item] = pendingItems(store, run1Id);
    service.decideApproval({ approvalId: item.id, revision: item.revision, allow: true, deviceId: null });
    await drain();

    expect(service.run(run1Id)).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('Saved skills directory is missing'),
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
    expect(operations).toContain('delete');
    expect(operations.filter(op => op === 'create')).toHaveLength(2);
    expect(readFileSync(join(envsRoot, id, 'skills/report/SKILL.md'), 'utf8')).toContain('Report skill');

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

