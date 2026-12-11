import { duplexPair } from 'node:stream';
import { createConnection, type Socket } from 'node:net';
import { totalmem } from 'node:os';
import { lstatSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { envctlRequest, envctlSocket, RunscDriver } from './runscDriver';
import { environmentLimits } from './driver';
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
  vi.mocked(createConnection).mockImplementation((path: unknown) => {
    expect(path).toBe(envctlSocket);
    const [client, peer] = duplexPair();
    peer.once('data', bytes => {
      expect(bytes.at(-1)).toBe(10);
      const req = JSON.parse(bytes.toString());
      operations.push(req);
      const response = Buffer.from(JSON.stringify(req.op === 'memoryCurrent' ? { ok: true, bytes: 9876 } : { ok: true }));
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
  const limits = { ...environmentLimits(totalmem()), upperBytes: 64 * 2 ** 20 };
  const workspace = { kind: 'empty' as const, id: 'files' };
  const env = await new RunscDriver().create('task', { workspace, limits, imageVersion: 'v2' });
  expect(operations[0]).toEqual({ op: 'create', envId: 'task', workspace, imageVersion: 'v2',
    memoryBytes: limits.memoryBytes, upperBytes: limits.upperBytes });
  await env.pause();
  expect(await env.memoryCurrent()).toBe(9876);
  await env.resume();
  await env.reclaim();
  await env.destroy();
  expect(operations.map(request => request.op)).toEqual(['create', 'start', 'exec', 'pause', 'memoryCurrent', 'resume', 'stop', 'delete']);
  vi.mocked(lstatSync).mockImplementation(path => path === '/var/lib/abu/envs/gone' ? undefined : { isDirectory: () => true } as ReturnType<typeof lstatSync>);
  try {
    const driver = new RunscDriver();
    await driver.destroy('kept');
    await driver.destroy('gone');
    expect(operations.slice(8)).toEqual([{ op: 'delete', envId: 'kept' }]);
  } finally { vi.mocked(lstatSync).mockRestore(); }
});

it('measures writable layers and task folders through envctl and rejects a failed or malformed measurement', async () => {
  const requests: Record<string, unknown>[] = [];
  const replies = [{ ok: true, bytes: 8192 }, { ok: true, bytes: 4096 }, { ok: true, bytes: 12288 }, { error: 'Permission denied' }, { ok: true, bytes: -1 }];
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
  const { meter } = new RunscDriver();
  expect(await meter.environmentBytes('task')).toBe(8192);
  expect(await meter.workspaceBytes('workspaces', 'files')).toBe(4096);
  expect(await meter.workspaceBytes('cloud-folders', 'shared')).toBe(12288);
  await expect(meter.environmentBytes('task')).rejects.toThrow('Permission denied');
  await expect(meter.environmentBytes('task')).rejects.toThrow('Invalid envctl usage reply');
  await expect(meter.environmentBytes('../task')).rejects.toThrow();
  expect(requests.slice(0, 3)).toEqual([
    { op: 'usage', envId: 'task' },
    { op: 'usage', workspace: { kind: 'upload', id: 'files' } },
    { op: 'usage', workspace: { kind: 'cloudFolder', id: 'shared' } },
  ]);
  expect(requests).toHaveLength(5);
});
