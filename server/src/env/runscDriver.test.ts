import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { duplexPair } from 'node:stream';
import { createConnection, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { cgroupState, envctlGrantAccess, envctlRequest, envctlSocket, RunscDriver } from './runscDriver';
import { connectorEnvironmentLimits } from './driver';
import { decodeFrames, encodeFrame } from './frames';

vi.mock('node:net', async original => ({ ...await original<typeof import('node:net')>(), createConnection: vi.fn() }));

it('sends one JSON line and preserves envd bytes following a fragmented reply', async () => {
  const [wire, input] = duplexPair();
  const sent: Buffer[] = [];
  input.on('data', bytes => sent.push(bytes));
  const result = envctlRequest(wire, { op: 'exec', envId: 'task' });
  input.write(Buffer.from([0, 0]));
  input.write(Buffer.concat([Buffer.from([0, 11]), Buffer.from('{"ok":true}frames')]));
  await result;
  expect(Buffer.concat(sent).toString()).toBe('{"op":"exec","envId":"task"}\n');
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
  await envctlGrantAccess({ workspace: { kind: 'upload', id: 'connector-1' } });
  expect(requests).toEqual([{ op: 'grantAccess', workspace: { kind: 'upload', id: 'connector-1' } }]);
});
