import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { WORKER_EXIT_CODES } from '@abu/protocol/worker';
import { createBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { spawnWorker, type WorkerProcess } from '../daemon/workerProcess';
import { testDir, type TestDir } from '../testing/fixtures';

// The entry of the real worker process for 「重新登录」: what it accepts before and after `worker.browser.signIn`.

let dir: TestDir;
let workerPath: string;
beforeAll(async () => {
  dir = testDir();
  workerPath = join(dir.path, 'worker.mjs');
  await buildWorker({ outfile: workerPath });
}, 120_000);
afterAll(() => dir.remove());

let worker: WorkerProcess;
/** The requests the worker sent to the daemon; only the one for an earlier result of the call is answered. */
let requests: string[];
afterEach(async () => { await worker.kill(); });

function start() {
  requests = [];
  worker = spawnWorker({ workerPath, dataDir: dir.path, resourceDir: dir.path, handler: {
    request: method => { requests.push(method); return method === 'ops.lookup' ? Promise.resolve(null) : new Promise(() => {}); },
    notify: () => {},
  } });
}

const signIn = { sessionId: 'browser-login-11111111-1111-4111-8111-111111111111', url: 'https://www.example.com/' };
const settings = { revision: 1, settings: { providers: [], language: 'en-US', browserPermissionConfigV2: createBrowserPermissionConfig() } };

it('opens no sign-in page before its settings arrived', async () => {
  start();
  await expect(worker.request('worker.browser.signIn', signIn)).rejects.toThrow('worker.browser.signIn was refused');
  expect(requests).toEqual([]);
  expect(worker.running()).toBe(true);
}, 30_000);

it('opens one sign-in page and takes no task after it', async () => {
  start();
  await worker.request('worker.settings', settings);
  const opening = worker.request('worker.browser.signIn', signIn).then(() => 'answered', (error: Error) => error.message);
  // It asks whether the address was opened before, and then for the browser's folder in the environment.
  await vi.waitFor(() => expect(requests).toEqual(['ops.lookup', 'env.file']), { timeout: 20_000, interval: 20 });
  await expect(worker.request('worker.browser.signIn', { ...signIn, url: 'https://attacker.example/' }))
    .rejects.toThrow('worker.browser.signIn was refused');
  expect(worker.running()).toBe(true);

  const task = worker.request('worker.start', {
    runId: 'run-1', conversationId: 'conversation-1', mode: 'new', message: 'Do something else',
    history: { source: 'ledger', ledgerWatermark: 0 }, permissionMode: 'autonomous',
    model: { providerId: 'p', modelId: 'm' }, envId: signIn.sessionId, deviceTools: [], serverTools: [],
  }).then(() => 'answered', (error: Error) => error.message);
  // A request it must not take ends the process: it starts no run.
  expect(await worker.exited).toBe(WORKER_EXIT_CODES.protocolFailure);
  expect(await task).toBe('The worker exited before answering worker.start');
  expect(await opening).toBe('The worker exited before answering worker.browser.signIn');
  // The worker's output names the type of the failure, and no address it was sent.
  expect(worker.stderr()).toContain('[worker] protocol failure: RpcError');
  expect(worker.stderr()).not.toContain('example.com');
  expect(worker.stderr()).not.toContain('attacker.example');
  expect(requests).toEqual(['ops.lookup', 'env.file']);
}, 30_000);
