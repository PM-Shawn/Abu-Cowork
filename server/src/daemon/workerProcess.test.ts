import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcErrorCode } from '@abu/protocol';
import { WORKER_ERROR_CODES } from '@abu/protocol/worker';
import { RpcFailure } from '../link/rpcFailure';
import { spawnWorker } from './workerProcess';

const scratch = path.join(process.cwd(), '.agent', 'worker-process-tests');

describe('spawnWorker reply validation', () => {
  let root: string;
  let workerPath: string;

  beforeEach(async () => {
    await fs.mkdir(scratch, { recursive: true });
    root = await fs.mkdtemp(path.join(scratch, 'wp-'));
    workerPath = path.join(root, 'worker.mjs');
    // Minimal worker that sends one connector.call request and waits for exit.
    await fs.writeFile(workerPath, `
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: 'req-1', method: 'connector.call',
        params: { toolUseId: 'tu-1', name: 'demo__shot', input: {} },
      }) + '\\n');
      setInterval(() => {}, 60_000);
    `);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each([true, false])('keeps failed memory commits out of errors and logs (invalid params: %s)', async invalid => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const marker = 'BODY_MARKER ollama';
    const params = { action: 'add', changes: [{ path: 'memory/ollama.md', sha256: invalid ? marker : null, content: marker }] };
    await fs.writeFile(workerPath, `
      process.stdin.once('data', reply => {
        process.stderr.write(reply);
        process.stdin.destroy();
      });
      process.stdout.write(JSON.stringify(${JSON.stringify({ jsonrpc: '2.0', id: 'req', method: 'memory.commit', params })}) + '\\n');
    `);
    const worker = spawnWorker({
      workerPath, dataDir: root, resourceDir: root,
      handler: { async request() { throw new Error(marker); }, notify() {} },
    });
    expect(await worker.exited).toBe(0);
    expect(worker.stderr()).toContain(invalid ? '-32602' : '-32603');
    expect(worker.stderr() + JSON.stringify(log.mock.calls)).not.toMatch(/BODY_MARKER|ollama/);
  });

  it('hands on the code of a refused browser command, and no code the worker gave another request', async () => {
    await fs.writeFile(workerPath, `
      const answers = [[${RpcErrorCode.alreadyHandled}, 'Already open'], [${WORKER_ERROR_CODES.requestDenied}, 'Not completed'], [${RpcErrorCode.invalidParams}, 'Old revision']];
      process.stdin.on('data', data => {
        for (const line of data.toString().split('\\n').filter(Boolean)) {
          const [code, message] = answers.shift();
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(line).id, error: { code, message } }) + '\\n');
        }
      });
    `);
    const worker = spawnWorker({ workerPath, dataDir: root, resourceDir: root, handler: { async request() {}, notify() {} } });
    const lease = { toolUseId: 'tool', transferId: 'display' };
    const refused = (method: Parameters<typeof worker.request>[0], params: Record<string, unknown>) =>
      worker.request(method, params).then(() => undefined, (error: unknown) => error);
    expect(await refused('worker.browser.open', lease)).toEqual(new RpcFailure(RpcErrorCode.alreadyHandled, 'Already open'));
    for (const [method, message] of [['worker.browser.open', 'Not completed'], ['worker.settings', 'Old revision']] as const) {
      const error = await refused(method, lease);
      expect(error).not.toBeInstanceOf(RpcFailure);
      expect(error).toMatchObject({ message: `${method} was refused: ${message}` });
    }
    await worker.kill();
  });

  it('fails the worker attempt and logs one redacted line without crashing the daemon when a reply fails schema validation', async () => {
    const unhandled: unknown[] = [];
    const sawUnhandled = Promise.withResolvers<'unhandled'>();
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
      sawUnhandled.resolve('unhandled');
    };
    process.on('unhandledRejection', onUnhandled);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const redact = vi.fn((text: string) => text.replaceAll('connector.call', '[REDACTED]'));
      const worker = spawnWorker({
        workerPath,
        dataDir: root,
        resourceDir: root,
        redact,
        handler: {
          async request() {
            // Invalid toolResult: empty media_type fails protocol schema.
            return [{ type: 'image', source: { type: 'base64', media_type: '', data: 'not valid base64\n' } }];
          },
          notify() {},
        },
      });
      const outcome = await Promise.race([worker.exited, sawUnhandled.promise]);
      if (outcome === 'unhandled') await worker.kill();
      expect(unhandled).toEqual([]);
      expect(outcome).not.toBe('unhandled');
      expect(outcome).not.toBe(0);
      expect(redact).toHaveBeenCalledWith(expect.stringMatching(/\[worker\].*connector\.call/u));
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('[REDACTED]'));
      expect(errorLog).not.toHaveBeenCalledWith(expect.stringContaining('connector.call'));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
