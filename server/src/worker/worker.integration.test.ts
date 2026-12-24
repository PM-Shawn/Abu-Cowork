import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer, type ServerResponse } from 'node:http';
import { duplexPair, PassThrough, type Readable, type Writable } from 'node:stream';
import { debuglog } from 'node:util';
import { EnvBackgroundJobs } from '../env/backgroundJobs';
import { refreshSkills } from '../env/skills';
import path from 'node:path';
import sharp from 'sharp';
import { gzipSync, strToU8, zipSync } from 'fflate';
import { chromium } from 'playwright-core';
import { useSettingsStore } from '@/stores/settingsStore';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { projectLedger } from '@/core/session/ledgerReader';
import { latestRunRow } from '@/core/session/loadedMessageSanitizer';
import { createBrowserPermissionConfig, emptyBrowserSiteRule, type BrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import { WORKER_ERROR_CODES, type WorkerStartParams } from '@abu/protocol/worker';
import { RpcErrorCode, liveEvent, watchResult } from '@abu/protocol';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { BrowserPipe } from '../daemon/browserPipe';
import type { DaemonParams, DaemonResult } from './daemonChannel';
import { createLibrary } from '../daemon/library';
import { workerProject } from '../daemon/projectKey';
import { sanitizePath } from '@/core/memdir/legacyProjectKey';
import { privateFilename } from '@/core/memdir/privateMemory';
import { createEventLog } from '../link/events';
import { MAX_MEMORY_FILES } from '@/core/memdir/types';
import { TransferRegistry } from '../link/transfers';
import { openStore } from '../store/store';
import { manualClock } from '../testing/fixtures';
import { externalInputDigest } from './externalOps';
import { workerToolUseId } from './toolUseId';
import { createNodeContinuation } from './hosts/nodeContinuation';
import { createDaemonStore, documentPython, requestsOf, startAttempt, type AttemptOptions, type DaemonStore, type WorkerAttempt,
  type WorkerRequest } from './testing/testDaemon';
import { startFakeModel, type ModelAnswer, type ModelCall } from './testing/fakeModelServer';

// The real worker bundle runs as a child process against a test daemon that
// answers section 6.4, a task environment made of two directories and a
// loopback model.

let scratch: string;
let workerPath: string;
const cleanups: Array<() => Promise<void>> = [];

beforeAll(async () => {
  const parent = path.join(process.cwd(), '.agent');
  await fs.mkdir(parent, { recursive: true });
  scratch = await fs.mkdtemp(path.join(parent, 'worker-suite-'));
  workerPath = path.join(scratch, 'worker.mjs');
  await buildWorker({ outfile: workerPath });
}, 30_000);
afterAll(async () => { if (scratch) await fs.rm(scratch, { recursive: true, force: true }); });

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Fixture {
  root: string;
  options(overrides?: Partial<Omit<AttemptOptions, 'start'>> & { start?: Partial<AttemptOptions['start']> }): AttemptOptions;
  store: DaemonStore;
}

async function fixture(answer: (call: ModelCall, index: number) => ModelAnswer | Promise<ModelAnswer>,
  modelId = 'test-model'): Promise<Fixture & { model: Awaited<ReturnType<typeof startFakeModel>> }> {
  const model = await startFakeModel(answer);
  cleanups.push(model.close);
  const root = await fs.realpath(await fs.mkdtemp(path.join(scratch, 'run-')));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const resourceDir = path.join(root, 'resources');
  const environment = { workspace: path.join(root, 'env', 'workspace'), home: path.join(root, 'env', 'home'), skills: path.join(root, 'env', 'skills') };
  for (const directory of [dataDir, path.join(resourceDir, 'builtin-skills'), ...Object.values(environment)]) {
    await fs.mkdir(directory, { recursive: true });
  }
  const settings = JSON.parse(JSON.stringify(useSettingsStore.getState())) as Record<string, unknown>;
  settings.language = 'en-US';
  settings.providers = [{
    id: 'test-provider', source: 'custom', name: 'Test provider', enabled: true,
    apiFormat: 'openai-compatible', baseUrl: model.baseUrl, apiKey: 'worker-secret-marker', status: 'verified', sortOrder: 0,
    models: [{ id: modelId, name: 'Test model', capabilities: ['tool_use'], contextWindow: 64000 }],
    declaredCapabilities: { supportsTools: true, supportsImages: false },
  }];
  settings.activeModel = { providerId: 'test-provider', modelId };
  settings.agentMaxTurns = 10;
  settings.contextWindowSize = 64000;
  settings.maxOutputTokens = 2048;
  const store = createDaemonStore();
  cleanups.push(async () => {
    for (const row of store.jobRecords.values()) {
      if (!row.done) await store.jobs?.stop({ jobId: row.jobId });
    }
  });
  const start: WorkerStartParams = {
    runId: 'run-1', conversationId: 'conversation-1', mode: 'new',
    history: { source: 'ledger', ledgerWatermark: 0 }, message: 'Do the task.', hidden: false,
    permissionMode: 'standard', model: { providerId: 'test-provider', modelId },
    envId: 'env-1', deviceTools: [], serverTools: [],
  };
  return {
    root, model, store,
    options: (overrides = {}) => ({
      workerPath, dataDir, resourceDir, environment, store, settings,
      ...overrides,
      start: { ...start, ...overrides.start } as AttemptOptions['start'],
    }),
  };
}

/** Starts an attempt that the test ends if it is still running afterwards. */
async function launch(options: AttemptOptions): Promise<WorkerAttempt> {
  return startAttempt({ ...options, onSpawn: attempt => cleanups.push(async () => { await attempt.stop(); }) });
}

async function settle(attempt: WorkerAttempt): Promise<{ code: number; settled: Record<string, unknown> | undefined }> {
  const code = await attempt.exited;
  return { code, settled: requestsOf(attempt, 'run.settled').at(-1) };
}

/** Locate a scripted provider call in the worker's saved turns, including a live browser request. */
function findToolId(attempt: WorkerAttempt, providerId: string): string | undefined {
  type Loop = { agentRunId?: string; turn?: { assistantMessageId: string; calls: { id: string }[] } };
  const identify = workerToolUseId('conversation-1', 'run-1');
  for (const save of requestsOf(attempt, 'state.save').reverse()) {
    const state = save.state as { loop?: Loop; subagent?: Loop; dispatched?: Record<string, Loop> };
    for (const loop of [state.loop, state.subagent, ...Object.values(state.dispatched ?? {})]) {
      const turn = loop?.turn;
      if (!turn) continue;
      const call = turn.calls.find((item, index) => item.id === identify(turn.assistantMessageId, index, providerId, loop.agentRunId));
      if (call) return call.id;
    }
  }
}

function toolId(attempt: WorkerAttempt, providerId: string): string {
  const id = findToolId(attempt, providerId);
  if (!id) throw new Error('No saved call for ' + providerId);
  return id;
}

/** The tool results the model received in one call, by tool name. */
function toolResults(call: ModelCall): Record<string, string> {
  const names = new Map<string, string>();
  for (const message of call.messages) {
    for (const toolCall of message.tool_calls ?? []) names.set(toolCall.id, toolCall.function.name);
  }
  return Object.fromEntries(call.messages.filter(message => message.role === 'tool')
    .map(message => [names.get(message.tool_call_id ?? '') ?? '', typeof message.content === 'string' ? message.content : JSON.stringify(message.content)]));
}

/** The last state of a tool call in the conversation lines the worker sent. */
function recordedCall(attempt: WorkerAttempt, providerId: string): { result?: string; isError?: boolean } | undefined {
  const id = toolId(attempt, providerId);
  const lines = requestsOf(attempt, 'run.lines') as Array<{ lines: Array<{ toolCalls?: Array<{ id: string; result?: string; isError?: boolean }> }> }>;
  return lines.flatMap(request => request.lines).flatMap(line => line.toolCalls ?? []).filter(call => call.id === id).at(-1);
}

/** A tool result as its JSON report; a failed call reaches the model with `Error: ` before the report. */
function reportOf(result: string): Record<string, unknown> {
  return JSON.parse(result.startsWith('Error: ') ? result.slice('Error: '.length) : result) as Record<string, unknown>;
}

/** The tab the model's create_tab opened, from any later call. */
function openedTab(call: ModelCall): number {
  return reportOf(toolResults(call)['abu-browser__create_tab']).tabId as number;
}

function methods(attempt: WorkerAttempt): string[] {
  return attempt.received.map(request => request.method);
}

function lastIndex(list: string[], value: string): number {
  return list.lastIndexOf(value);
}

/** Paths the worker read through env.file, as `root:path`. */
function fileReads(attempt: WorkerAttempt): string[] {
  return requestsOf(attempt, 'env.file').filter(params => params.op === 'read')
    .map(params => { const target = params.path as { root: string; path: string }; return `${target.root}:${target.path}`; });
}

/** A JPEG of fixed noise, which compresses as little as a photo's detail does. */
function noisePhoto(width: number, height: number): Promise<Buffer> {
  const pixels = Buffer.alloc(width * height * 3);
  let state = 0x9e3779b9;
  for (let index = 0; index < pixels.length; index++) {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    pixels[index] = state & 0xff;
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
}

const question = {
  questions: [{ header: 'Scope', question: 'Which folder?', multiSelect: false, options: [{ label: 'reports' }, { label: 'drafts' }] }],
};

/** A Word file that holds one paragraph of text and one picture. */
function wordFile(text: string, picture: Uint8Array): Uint8Array {
  const relation = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image';
  return zipSync({
    'word/document.xml': strToU8(`<w:document><w:body><w:p><w:r><w:t>${text}</w:t></w:r><w:r><w:drawing><a:blip r:embed="rId1"/></w:drawing></w:r></w:p></w:body></w:document>`),
    'word/_rels/document.xml.rels': strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relation}" Target="media/image1.png"/></Relationships>`),
    'word/media/image1.png': picture,
  });
}

/** A loopback site served under two hostnames, so an embedded document is another website. */
async function twoSiteServer(handler: (url: string, response: ServerResponse) => void | Promise<void>) {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html;charset=utf-8');
    if (request.url === '/favicon.ico') response.writeHead(404).end();
    else void handler(request.url ?? '', response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close(error => error ? reject(error) : resolve());
  }));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The site fixture needs an IP listener');
  return { page: `http://127.0.0.1:${address.port}`, embedded: `http://localhost:${address.port}` };
}

/**
 * A worker whose browser tools drive a real Chromium through `env.cdp`. Logins are keyed by
 * hostname and none is saved; the person declines every browser step the worker hands over.
 */
type InterceptAnswer = Awaited<ReturnType<NonNullable<AttemptOptions['intercept']>>>;

interface BrowserCdpMessage { id?: number; sessionId?: string; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> }

interface BrowserCdpObserver {
  onBrowserMessage(message: BrowserCdpMessage): void;
  onNextRead(): void;
  /** A message of the worker the browser gets once the returned promise resolves; the worker's other messages pass meanwhile. */
  hold?(message: BrowserCdpMessage): Promise<void> | undefined;
  /** The message the browser gets in place of a message of the worker; undefined sends it as it is. */
  rewrite?(message: BrowserCdpMessage): BrowserCdpMessage | undefined;
}

/** Resolves once Chromium emitted `Page.javascriptDialogOpening` for a message and the worker read that chunk. */
function createDialogObserver() {
  const seen = new Set<string>();
  const delivered = new Set<string>();
  const waiters = new Map<string, PromiseWithResolvers<void>>();
  const flush = (message: string) => {
    delivered.add(message);
    waiters.get(message)?.resolve();
    waiters.delete(message);
  };
  return {
    onBrowserMessage(message: { method?: string; params?: Record<string, unknown> }) {
      if (message.method === 'Page.javascriptDialogOpening' && typeof message.params?.message === 'string') {
        seen.add(message.params.message);
      }
    },
    onNextRead() {
      for (const message of seen) flush(message);
      seen.clear();
    },
    waitFor(message: string): Promise<void> {
      if (delivered.has(message)) return Promise.resolve();
      let waiter = waiters.get(message);
      if (!waiter) {
        waiter = Promise.withResolvers<void>();
        waiters.set(message, waiter);
      }
      return waiter.promise;
    },
  };
}

/**
 * Holds the worker's first sign-in read of an embedded document until `change` has replaced or removed that document:
 * at `world` the read's creation of its reading world waits, at `read` the read itself.
 */
function createEmbeddedReadObserver(stage: 'world' | 'read', change: () => Promise<void>) {
  const embedded = new Set<string>();
  const worldRequests = new Map<string, string>();
  const worldContexts = new Map<string, string>();
  const key = (sessionId: string | undefined, id: unknown) => `${sessionId ?? ''}|${String(id)}`;
  const makesWorld = (message: BrowserCdpMessage) => message.method === 'Page.createIsolatedWorld'
    && message.params?.worldName === 'abu-browser-inspection' && typeof message.params.frameId === 'string';
  let held = false;
  return {
    get held() { return held; },
    onBrowserMessage(message: BrowserCdpMessage) {
      if (message.method === 'Page.frameAttached' && typeof message.params?.frameId === 'string') embedded.add(message.params.frameId);
      const frameId = message.id === undefined ? undefined : worldRequests.get(key(message.sessionId, message.id));
      if (frameId && typeof message.result?.executionContextId === 'number') {
        worldContexts.set(key(message.sessionId, message.result.executionContextId), frameId);
      }
    },
    onNextRead() {},
    hold(message: BrowserCdpMessage) {
      if (makesWorld(message)) worldRequests.set(key(message.sessionId, message.id), String(message.params!.frameId));
      const reads = stage === 'world'
        ? makesWorld(message) && embedded.has(String(message.params!.frameId))
        : message.method === 'Runtime.callFunctionOn' && message.params?.functionDeclaration === '() => document'
          && embedded.has(worldContexts.get(key(message.sessionId, message.params?.executionContextId)) ?? '');
      if (held || !reads) return undefined;
      held = true;
      return change();
    },
  };
}

/**
 * Resolves once no helper process of a Chromium runs on its profile. The helpers (the storage and network services among
 * them) outlive the browser process for a moment and write into the profile meanwhile; every one names the profile on
 * its command line.
 */
async function chromiumHelpersEnded(profile: string): Promise<void> {
  const argument = '--user-data-dir=' + profile;
  for (let check = 0; check < 100; check++) {
    const listed = await new Promise<string>((resolve, reject) => execFile('ps', ['-ax', '-o', 'command='], { maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => error ? reject(error) : resolve(stdout)));
    if (!listed.split('\n').some(line => line.split(/\s+/).includes(argument))) return;
    await delay(50);
  }
  throw new Error(`Chromium helpers still run on ${profile} 5 s after the browser process ended`);
}

/** A Chromium of the run's own, reached as the daemon reaches it: over the remote debugging pipe. */
async function ownedChromium(root: string, args: string[] = [], observer?: BrowserCdpObserver) {
  const executable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
  await fs.access(executable);
  const child = spawn(executable, ['--headless', '--remote-debugging-pipe', '--no-first-run', '--disable-background-networking',
    '--user-data-dir=' + path.join(root, 'chromium'), ...args], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const chromiumExit = once(child, 'close');
  const pipe = new BrowserPipe({ sink: child.stdio[3] as Writable, source: child.stdio[4] as Readable });
  cleanups.push(async () => { pipe.close(); child.kill(); await chromiumExit; await chromiumHelpersEnded(path.join(root, 'chromium')); });
  // The daemon's Chromium runs in the env and saves downloads under the env's home; this one runs on this machine, where
  // the env's home is a test directory. Each message to the browser ends with a NUL byte.
  let held = Buffer.alloc(0);
  const toBrowser = (data: string) => {
    held = Buffer.concat([held, Buffer.from(data, 'base64')]);
    const end = held.lastIndexOf(0);
    const complete = held.subarray(0, end + 1);
    held = held.subarray(end + 1);
    return complete.toString('utf8').split('\0').slice(0, -1).map(text => {
      const message = JSON.parse(text) as { method?: string; params?: { downloadPath?: string } };
      const target = message.params?.downloadPath;
      if (message.method !== 'Browser.setDownloadBehavior' || !target?.startsWith('/home/abu/')) return text;
      return JSON.stringify({ ...message, params: { ...message.params, downloadPath: path.join(root, 'env', 'home', target.slice('/home/abu/'.length)) } });
    });
  };
  const encode = (messages: string[]) => Buffer.from(messages.map(text => text + '\0').join(''), 'utf8').toString('base64');
  let fromBrowser = Buffer.alloc(0);
  const observeFromBrowser = (data: string | null) => {
    if (!observer || !data) return;
    fromBrowser = Buffer.concat([fromBrowser, Buffer.from(data, 'base64')]);
    const end = fromBrowser.lastIndexOf(0);
    if (end < 0) return;
    const complete = fromBrowser.subarray(0, end + 1);
    fromBrowser = fromBrowser.subarray(end + 1);
    for (const text of complete.toString('utf8').split('\0').slice(0, -1)) {
      observer.onBrowserMessage(JSON.parse(text) as BrowserCdpMessage);
    }
  };
  return {
    pipe,
    /** Answers `env.cdp` from the pipe; any other request is left to the caller. */
    relay(request: WorkerRequest): Promise<InterceptAnswer> | undefined {
      if (request.method !== 'env.cdp') return undefined;
      if (request.params.op === 'read') {
        observer?.onNextRead();
        return pipe.read().then(result => {
          observeFromBrowser(result.data);
          return { result };
        }, (error: Error) => ({ error: { code: WORKER_ERROR_CODES.requestDenied, message: error.message } }));
      }
      const passing: string[] = [];
      for (const original of toBrowser(String(request.params.data))) {
        const message = JSON.parse(original) as BrowserCdpMessage;
        const rewritten = observer?.rewrite?.(message);
        const text = rewritten ? JSON.stringify(rewritten) : original;
        const holding = observer?.hold?.(message);
        // A held message that cannot be written afterwards fails the test as an unhandled rejection.
        if (holding) void holding.then(() => pipe.write(encode([text])));
        else passing.push(text);
      }
      return pipe.write(encode(passing))
        .then(result => ({ result }), (error: Error) => ({ error: { code: WORKER_ERROR_CODES.requestDenied, message: error.message } }));
    },
  };
}

async function chromiumWorker(answer: Parameters<typeof fixture>[0], onWait: (params: Record<string, unknown>) => void,
  /** Answers a request before the defaults; undefined leaves it to them. */
  decide?: (request: WorkerRequest) => InterceptAnswer | undefined | Promise<InterceptAnswer | undefined>,
  chromiumArgs: string[] = [], config: BrowserPermissionConfig = createBrowserPermissionConfig(), observer?: BrowserCdpObserver,
  /** The id the run's model has; its family decides the model profile. */
  modelId = 'test-model') {
  const run = await fixture(answer, modelId);
  const { pipe, relay } = await ownedChromium(run.root, chromiumArgs, observer);
  let asked = false;
  const options = run.options({ start: { permissionMode: 'autonomous' }, intercept: async (request): Promise<InterceptAnswer> => {
    const relayed = relay(request);
    if (relayed) return relayed;
    const decided = await decide?.(request);
    if (decided) return decided;
    if (request.method === 'browser.login.load') return { result: { site: new URL(String(request.params.url)).hostname } };
    if (request.method === 'browser.login.invalidate' || request.method === 'browser.login.refresh') return { result: { ok: true } };
    if (request.method === 'wait.enter') {
      onWait(request.params);
      asked = true;
      return { result: { ok: true } };
    }
    if (request.method === 'approvals.lookup' && asked) return { result: { decision: 'deny' } };
    if (request.method === 'run.settled') pipe.close();
    return undefined;
  } });
  options.settings.browserPermissionConfigV2 = config;
  return { run, attempt: await launch(options) };
}

async function setBrowseApproval(attempt: WorkerAttempt, revision: number, origin?: string): Promise<void> {
  const config = createBrowserPermissionConfig();
  if (origin) config.sites[origin] = { ...emptyBrowserSiteRule(), browse: 'ask' };
  const reply = await attempt.request('worker.settings', { revision, settings: { browserPermissionConfigV2: config } });
  expect(reply).toMatchObject({ result: { ok: true } });
}

interface ScreenFrame { frameId: number; url: string; focusOrigin: string | null }

/**
 * A worker that hands the page it opens to the person. The test plays the desktop: it opens the display,
 * confirms frames, sends input and finishes the wait with allow.
 */
async function takeoverWorker(url: string, intercept?: AttemptOptions['intercept'], after?: Parameters<typeof fixture>[0]) {
  const run = await fixture((call, index) => index === 0 ? { calls: [{ id: 'visit', name: 'abu-browser__create_tab', input: { url } }] }
    : after ? after(call, index) : 'Finished.');
  const { pipe, relay } = await ownedChromium(run.root);
  const waiting = Promise.withResolvers<string>();
  const answered = Promise.withResolvers<void>();
  const frames: ScreenFrame[] = [];
  let arrived = Promise.withResolvers<void>();
  const options = run.options({ start: { permissionMode: 'autonomous' }, intercept: async (request, attempt): Promise<InterceptAnswer> => {
    const relayed = relay(request);
    if (relayed) return relayed;
    const replaced = await intercept?.(request, attempt);
    if (replaced) return replaced;
    if (request.method === 'browser.login.load') return { result: { site: new URL(String(request.params.url)).hostname } };
    if (request.method === 'browser.login.invalidate' || request.method === 'browser.login.refresh') return { result: { ok: true } };
    if (request.method === 'wait.enter') {
      waiting.resolve(String(request.params.toolUseId));
      await answered.promise;
      return { result: { ok: true } };
    }
    if (request.method === 'browser.frame') {
      const data = Buffer.from(String(request.params.data), 'base64');
      frames.push(JSON.parse(data.subarray(0, data.indexOf(10)).toString()) as ScreenFrame);
      arrived.resolve();
      return { result: { ok: true } };
    }
    if (request.method === 'run.settled') pipe.close();
    return undefined;
  } });
  options.settings.browserPermissionConfigV2 = createBrowserPermissionConfig();
  const attempt = await launch(options);
  const toolUseId = await Promise.race([waiting.promise,
    attempt.exited.then(() => { throw new Error('The worker ended before the handoff: ' + attempt.stderr()); })]);
  const lease = { toolUseId, transferId: 'display-1' };
  return {
    run, attempt, lease,
    input: (input: Record<string, unknown>) => attempt.request('worker.browser.input', { ...lease, input }),
    async nextFrame(): Promise<ScreenFrame> {
      while (!frames.length) {
        arrived = Promise.withResolvers<void>();
        await arrived.promise;
      }
      return frames.shift()!;
    },
    finish() {
      run.store.approvals.set(toolUseId, { decision: 'allow' });
      answered.resolve();
    },
  };
}

describe('worker', () => {
  it('rejects pending requests when the child exits during startup', async () => {
    const run = await fixture(() => 'Unused.');
    let registered = false;
    await expect(startAttempt(run.options({ workerPath: path.join(scratch, 'absent-worker.mjs'), onSpawn: attempt => {
      registered = true;
      cleanups.push(async () => { await attempt.stop(); });
    } }))).rejects.toThrow(/exited/);
    expect(registered).toBe(true);
  }, 3000);
  it('exits after invalid start without accepting another request', async () => {
    const child = spawn(process.execPath, [workerPath], { env: { ...process.env, ABU_DATA_DIR: scratch, ABU_RESOURCE_DIR: scratch } });
    const closed = once(child, 'close');
    cleanups.push(async () => { child.kill(); await closed; });
    const output: Buffer[] = [];
    child.stdout.on('data', chunk => output.push(chunk));
    child.stdin.end([
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'worker.start', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'worker.settings', params: { revision: 1, settings: { providers: [], language: 'en-US' } } }),
      '',
    ].join('\n'));
    expect((await closed)[0]).toBe(2);
    expect(Buffer.concat(output).toString()).not.toContain('"id":2');
  });

  it('completes a run and streams its ledger lines', async () => {
    const run = await fixture(() => 'All done.');
    const attempt = await launch(run.options());
    const { code, settled } = await settle(attempt);
    expect(settled, attempt.stderr()).toEqual({ stopReason: 'completed', roundsUsed: expect.any(Number) });
    expect(code).toBe(0);
    expect(run.store.saved).toBeNull();
    const lines = requestsOf(attempt, 'run.lines');
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(lines)).toContain('All done.');
    expect(requestsOf(attempt, 'run.output')).toEqual([]);
    expect(JSON.stringify(attempt.received) + attempt.stderr()).not.toContain('worker-secret-marker');
  }, 20_000);

  it('summarizes earlier steps when the context fills up, reads their files again and finishes the run', async () => {
    const run = await fixture((call, index) => {
      if (JSON.stringify(call.messages.at(-1)?.content).includes('Do not call any tools')) return 'SUMMARY_MARKER';
      if (index > 1) return 'All done.';
      return { calls: [{ id: `read-${index}`, name: 'read_file', input: { path: index ? 'second.txt' : 'first.txt' } }], inputTokens: index ? 58_000 : 20_000 };
    });
    const workspace = path.join(run.root, 'env', 'workspace');
    const text = (marker: string) => Array.from({ length: 400 }, (_, line) => `${marker} line ${line} ${'words of the report '.repeat(5)}`).join('\n');
    await fs.writeFile(path.join(workspace, 'first.txt'), text('FIRST_FILE'));
    await fs.writeFile(path.join(workspace, 'second.txt'), text('SECOND_FILE'));
    const attempt = await launch(run.options());
    expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(run.model.calls).toHaveLength(4);
    const lines = (requestsOf(attempt, 'run.lines') as Array<{ lines: Array<{ compactBoundary?: { status: string; restoredFiles?: Array<{ path: string; content: string }> } }> }>)
      .flatMap(request => request.lines);
    const marker = lines.find(line => line.compactBoundary)?.compactBoundary;
    expect(marker?.status).toBe('done');
    expect(marker?.restoredFiles?.map(file => file.path)).toContain('first.txt');
    expect(JSON.stringify(run.model.calls[3].messages)).toContain('SUMMARY_MARKER');
  }, 30_000);

  it.each([
    ['off', { type: 'disabled' }, undefined], ['low', { type: 'enabled' }, 'low'],
    ['high', { type: 'enabled' }, 'high'], ['max', { type: 'enabled' }, 'max'],
  ] as const)('sends the thinking strength %s the person set for the model', async (thinkingEffort, thinking, effort) => {
    const run = await fixture(() => 'All done.', 'deepseek-flash');
    const options = run.options();
    const [provider] = options.settings.providers as Array<{ models: Array<Record<string, unknown>> }>;
    provider.models[0].declaredCapabilities = { supportsTools: true, supportsReasoning: true, thinkingEffort };
    expect((await settle(await launch(options))).settled).toMatchObject({ stopReason: 'completed' });
    const request = run.model.calls[0] as unknown as Record<string, unknown>;
    expect(request.thinking).toEqual(thinking);
    expect(request.reasoning_effort).toBe(effort);
  });

  it('compacts a conversation on request with its own model, instructions and tools, and reads its files again', async () => {
    const run = await fixture((call, index) => {
      if (JSON.stringify(call.messages.at(-1)?.content).includes('Do not call any tools')) return 'SUMMARY_MARKER';
      return index ? 'All done.' : { calls: [{ id: 'read-1', name: 'read_file', input: { path: 'report.txt' } }] };
    });
    await fs.writeFile(path.join(run.root, 'env', 'workspace', 'report.txt'), 'REPORT_CONTENT');
    const first = run.options();
    expect((await settle(await launch(first))).settled).toMatchObject({ stopReason: 'completed' });
    run.store.saved = null;
    const ledger = createConversationPaths(first.dataDir).messagesPath('conversation-1');
    const attempt = await launch(run.options({ start: {
      runId: 'run-2', message: undefined, hidden: true, compaction: true, history: { source: 'ledger', ledgerWatermark: (await fs.stat(ledger)).size },
    } }));
    expect((await settle(attempt)).settled, attempt.stderr()).toEqual({ stopReason: 'completed', roundsUsed: 0, compaction: 'done' });
    expect(requestsOf(attempt, 'state.save')).toEqual([]);
    const lines = (requestsOf(attempt, 'run.lines') as Array<{ lines: Array<{ compactBoundary?: { status: string; restoredFiles?: Array<{ path: string; content: string }> } }> }>)
      .flatMap(request => request.lines);
    expect(lines).toHaveLength(1);
    expect(lines[0].compactBoundary).toMatchObject({ status: 'done', restoredFiles: [{ path: 'report.txt', content: expect.stringContaining('REPORT_CONTENT') }] });
    const [question, , summary] = run.model.calls;
    expect(summary.model).toBe(question.model);
    expect(summary.tools).toEqual(question.tools);
    expect(summary.messages[0]).toEqual(question.messages[0]);
  }, 30_000);

  it('answers worker.watch before the daemon releases a pending save and then consumes the reply', async () => {
    const run = await fixture(() => 'Finished after save.');
    let watched = false;
    const worker = await launch(run.options({ intercept: async (request, attempt) => {
      if (request.method === 'state.save' && !watched) {
        const reply = await attempt.request('worker.watch', { watching: true });
        expect(watchResult.parse(reply.result).output?.runId).toBe('run-1');
        watched = true;
      }
      return undefined;
    } }));
    const { code, settled } = await settle(worker);
    expect(watched).toBe(true);
    expect(code, worker.stderr()).toBe(0);
    expect(settled).toMatchObject({ stopReason: 'completed' });
    expect(JSON.stringify(requestsOf(worker, 'run.lines'))).toContain('Finished after save.');
  }, 20_000);

  it('passes unchanged long input to the tool while shortening the display label', async () => {
    const command = 'echo long-input-for-the-worker-display-test';
    const purpose = 'Print one long line so that the title of this step is shortened for the display test';
    const run = await fixture((_call, index) => index ? 'Finished.' : {
      calls: [{ id: 'long-command', name: 'run_command', input: { command, purpose } }],
    });
    const worker = await launch(run.options());
    expect((await settle(worker)).settled?.stopReason).toBe('completed');
    expect(requestsOf(worker, 'env.exec')[0].cmd).toContain(command);
    expect(JSON.stringify(requestsOf(worker, 'run.lines'))).toContain(purpose.slice(0, 59) + '…');
  });

  it.each(['main', 'expert'])('prepares %s step labels before rejecting a turn with credentials', async scope => {
    const secret = 'worker-secret-marker';
    const release = Promise.withResolvers<void>();
    const expert = scope === 'expert';
    const run = await fixture(async (_call, index) => {
      await release.promise;
      if (expert && index === 0) return { calls: [{ id: 'delegate', name: 'delegate_to_agent',
        input: { agent_name: 'analyst', task: 'Inspect the report.' } }] };
      if (index === Number(expert)) return { calls: [
        { id: 'search', name: 'search_files', input: { pattern: secret, path: '/workspace/label-test' } },
        { id: 'command', name: 'run_command', input: { command: 'echo ' + secret } },
        { id: 'fetch', name: 'http_fetch', input: { url: 'https://example.org/documents/' + secret } },
      ] };
      return 'Finished.';
    });
    if (expert) {
      const directory = path.join(run.root, 'data', 'home', '.abu', 'agents', 'analyst');
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, 'AGENT.md'), '---\nname: analyst\ndescription: Verify reports\n---\nVerify the report.');
    }
    const options = run.options();
    await fs.mkdir(path.join(options.environment.workspace, 'label-test'));
    const worker = await launch(options);
    await worker.request('worker.watch', { watching: true });
    release.resolve();
    const { settled } = await settle(worker);
    expect(settled?.stopReason).toBe('error');
    expect(settled?.error === (expert ? 'Subagent progress could not be saved' : 'Progress contains model credentials')).toBe(true);
    for (const method of ['env.exec', 'env.fetch']) expect(requestsOf(worker, method)).toHaveLength(0);
    expect(requestsOf(worker, 'env.file').map(request => request.path)).not.toContainEqual({ root: 'workspace', path: 'label-test' });
    const ledger = await fs.readFile(createConversationPaths(options.dataDir).messagesPath(options.start.conversationId), 'utf8');
    for (const [source, text] of Object.entries({ output: JSON.stringify(requestsOf(worker, 'run.output')),
      lines: JSON.stringify(requestsOf(worker, 'run.lines')), ledger })) {
      // Main steps reach the live stream before rejection. Expert steps reach the saved parent.
      if (expert ? source !== 'output' : source === 'output') {
        for (const name of ['search_files', 'run_command', 'http_fetch']) expect(text.includes(name), source + ' ' + name).toBe(true);
      }
      expect.soft(text.includes(secret.slice(0, 9)), source + ' prefix').toBe(false);
    }
  }, 30_000);

  it('delivers redacted worker output matching the saved reply from the watch boundary', async () => {
    const release = Promise.withResolvers<string>();
    const run = await fixture(() => release.promise);
    const attempt = await launch(run.options());
    const snapshot = watchResult.parse((await attempt.request('worker.watch', { watching: true })).result).output!;
    release.resolve('Visible worker-secret-marker answer.');
    expect((await settle(attempt)).code, attempt.stderr()).toBe(0);
    const updates = requestsOf(attempt, 'run.output').map(value => liveEvent.parse(value));
    expect(updates.length).toBeGreaterThan(0);
    updates.forEach((value, index) => {
      expect(value.number).toBe(snapshot.number + index + 1);
      expect(value.attemptId).toBe(snapshot.attemptId);
    });
    let final = '';
    for (const frame of [snapshot, ...updates].flatMap(output => output.frames)) {
      if (frame.m !== 'message') continue;
      const { at, text } = frame.a[1].content;
      expect(at).toBeLessThanOrEqual(final.length);
      final = final.slice(0, at) + text;
    }
    expect(final).toBe('Visible [REDACTED] answer.');
    expect(JSON.stringify(requestsOf(attempt, 'run.lines'))).toContain(final);
    expect(JSON.stringify([snapshot, updates])).not.toContain('worker-secret-marker');
  }, 30_000);

  it('keeps the Chromium tab through sign-in and restores its saved state in a new worker', async () => {
    const signedIn = Promise.withResolvers<void>();
    // Sessions the site accepts; a page visit with one of them renews it.
    const sessions = new Set<string>();
    const origin = createServer((request, response) => {
      response.setHeader('content-type', 'text/html;charset=utf-8');
      const session = [...sessions].find(value => request.headers.cookie?.includes('session=' + value));
      if (request.url === '/identity') {
        response.setHeader('set-cookie', 'provider=connected; HttpOnly; Path=/');
        response.end(`<script>localStorage.setItem('provider', 'connected'); location.href = ${JSON.stringify(app + '/complete')};</script>`);
      } else if (request.url === '/complete') {
        sessions.add('started');
        response.setHeader('set-cookie', 'session=started; HttpOnly; Path=/');
        response.end('<title>Signed in</title><img src="/signed-in">');
      } else if (request.url === '/signed-in') {
        // The browser sends this request only after it has stored the session cookie.
        if (session === 'started') signedIn.resolve();
        response.writeHead(204).end();
      } else if (request.url === '/favicon.ico') {
        response.writeHead(404).end();
      } else if (session) {
        sessions.add('renewed');
        response.setHeader('set-cookie', 'session=renewed; HttpOnly; Path=/');
        response.end('<title>Signed in again</title>');
      } else {
        response.end(`<title>Sign in</title><input type="password" autofocus oninput="if (this.value === '登录成功') location.href = '${identity}/identity'">`);
      }
    });
    origin.listen(0, '127.0.0.1');
    await once(origin, 'listening');
    cleanups.push(() => new Promise<void>((resolve, reject) => origin.close(error => error ? reject(error) : resolve())));
    const address = origin.address();
    if (!address || typeof address === 'string') throw new Error('The login fixture needs an IP listener');
    const app = `http://127.0.0.1:${address.port}`;
    const identity = `http://localhost:${address.port}`;
    const config = createBrowserPermissionConfig();
    type SavedBrowserState = NonNullable<DaemonResult<'browser.login.load'>['state']>;
    let savedLogin: SavedBrowserState | undefined;

    async function openWorker(intercept?: AttemptOptions['intercept']) {
      const run = await fixture((_call, index) => index ? 'Finished.' : { calls: [{ id: 'visit', name: 'abu-browser__create_tab', input: { url: app } }] });
      const executable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
      await fs.access(executable);
      const processArgs = ['--headless', '--remote-debugging-pipe', '--no-first-run', '--disable-background-networking',
        '--user-data-dir=' + path.join(run.root, 'chromium')];
      const child = spawn(executable, processArgs, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
      const chromiumExit = once(child, 'close');
      let browserDiagnostics = '';
      child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { browserDiagnostics += chunk; });
      const pipe = new BrowserPipe({ sink: child.stdio[3] as Writable, source: child.stdio[4] as Readable });
      cleanups.push(async () => { pipe.close(); child.kill(); await chromiumExit; await chromiumHelpersEnded(path.join(run.root, 'chromium')); });
      const options = run.options({ start: { permissionMode: 'autonomous' }, intercept: async (request, attempt) => {
        if (request.method === 'env.cdp') {
          const response = request.params.op === 'read' ? pipe.read() : pipe.write(String(request.params.data));
          return response.then(result => ({ result }), (error: Error) => ({ error: { code: WORKER_ERROR_CODES.requestDenied, message: error.message } }));
        }
        if (request.method === 'browser.login.load') return { result: { site: '127.0.0.1', ...(savedLogin ? { state: savedLogin } : {}) } };
        if (request.method === 'browser.login.refresh') {
          savedLogin = request.params.state as SavedBrowserState;
          return { result: { ok: true } };
        }
        if (request.method === 'browser.login.invalidate') {
          // As in the daemon, a rejected saved login is no longer offered to later tasks.
          savedLogin = undefined;
          return { result: { ok: true } };
        }
        if (request.method === 'run.settled') pipe.close();
        return intercept?.(request, attempt);
      } });
      options.settings.browserPermissionConfigV2 = config;
      return { run, attempt: await launch(options), chromiumExit, browserDiagnostics: () => browserDiagnostics };
    }

    const waiting = Promise.withResolvers<string>();
    const done = Promise.withResolvers<void>();
    const frames: Buffer[] = [];
    let arrived = Promise.withResolvers<void>();
    const first = await openWorker(async request => {
      if (request.method === 'wait.enter') {
        expect(request.params).toMatchObject({ kind: 'login', detail: { site: '127.0.0.1', origin: app } });
        waiting.resolve(String(request.params.toolUseId));
        await done.promise;
        return { result: { ok: true } };
      }
      if (request.method === 'browser.frame') {
        frames.push(Buffer.from(String(request.params.data), 'base64'));
        arrived.resolve();
        return { result: { ok: true } };
      }
    });
    const stoppedEarly = first.attempt.exited.then(() => { throw new Error(`Worker ended before sign-in: ${first.attempt.stderr()}`); });
    const chromiumStopped = first.chromiumExit.then(([code, signal]) => {
      throw new Error(`Chromium exited before sign-in (${code ?? signal}): ${first.browserDiagnostics()}`);
    });
    const toolUseId = await Promise.race([waiting.promise, stoppedEarly, chromiumStopped]);
    const lease = { toolUseId, transferId: 'display-1' };
    expect(first.run.model.calls).toHaveLength(1);
    expect(await first.attempt.request('worker.browser.open', lease)).toMatchObject({ result: { ok: true } });
    const serving = first.attempt.request('worker.browser.serve', lease);
    const servingFailed = serving.then(reply => { throw new Error(JSON.stringify(reply)); });
    // A refused command says why.
    expect(await first.attempt.request('worker.browser.open', { toolUseId, transferId: 'display-2' }))
      .toMatchObject({ error: { code: RpcErrorCode.alreadyHandled, message: 'The browser page already has a transfer' } });
    expect(await first.attempt.request('worker.browser.snapshot', { toolUseId, transferId: 'display-2' }))
      .toMatchObject({ error: { code: RpcErrorCode.invalidRequest, message: 'The browser transfer is unavailable' } });
    expect(await first.attempt.request('worker.browser.close', { toolUseId: 'another', transferId: 'display-1' }))
      .toMatchObject({ error: { code: RpcErrorCode.invalidRequest, message: 'The browser handoff is unavailable' } });
    // The desktop confirms frames until one shows the password field focused, as the person sees it.
    let shown: { frameId: number; focusOrigin: string | null };
    for (let frameId = 1; ; frameId++) {
      while (!frames.length) {
        arrived = Promise.withResolvers<void>();
        await Promise.race([arrived.promise, servingFailed]);
      }
      const frame = frames.shift()!;
      const newline = frame.indexOf(10);
      shown = JSON.parse(frame.subarray(0, newline).toString()) as typeof shown;
      expect(shown).toMatchObject({ frameId, size: frame.length - newline - 1 });
      expect(await first.attempt.request('worker.browser.input', { ...lease, input: { kind: 'frameAck', frameId } })).toMatchObject({ result: { ok: true } });
      if (shown.focusOrigin === app) break;
    }
    // Text typed against a frame the desktop never confirmed reaches no page.
    expect(await first.attempt.request('worker.browser.input', { ...lease, input: { kind: 'text', frameId: shown.frameId + 1, text: '登录成功' } }))
      .toMatchObject({ error: { code: RpcErrorCode.focusChanged } });
    expect(await first.attempt.request('worker.browser.input', { ...lease, input: { kind: 'text', frameId: shown.frameId, text: '登录成功' } }))
      .toMatchObject({ result: { ok: true } });
    await Promise.race([signedIn.promise, stoppedEarly, chromiumStopped]);
    const snapshot = await first.attempt.request('worker.browser.snapshot', lease);
    expect(snapshot.result).toMatchObject({ visitedOrigins: [app, identity], state: {
      cookies: expect.arrayContaining([expect.objectContaining({ domain: 'localhost', name: 'provider', value: 'connected' }),
        expect.objectContaining({ domain: '127.0.0.1', name: 'session', value: 'started' })]),
      origins: expect.arrayContaining([expect.objectContaining({ origin: identity, localStorage: [{ name: 'provider', value: 'connected' }] })]),
    } });
    expect(await first.attempt.request('worker.browser.close', lease)).toMatchObject({ result: { ok: true } });
    expect(await serving).toMatchObject({ result: { ok: true } });
    first.run.store.approvals.set(toolUseId, { decision: 'allow' });
    savedLogin = (snapshot.result as { state: SavedBrowserState }).state;
    done.resolve();
    expect(await settle(first.attempt), first.attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(Object.values(toolResults(first.run.model.calls[1]))).toContainEqual(expect.stringContaining('The person completed the browser step.'));
    expect(requestsOf(first.attempt, 'browser.login.invalidate')).toEqual([]);
    expect(requestsOf(first.attempt, 'browser.login.refresh')).toEqual([{ sites: ['127.0.0.1'], state: expect.anything() }]);
    expect(savedLogin?.cookies).toContainEqual(expect.objectContaining({ domain: '127.0.0.1', name: 'session', value: 'started' }));

    const second = await openWorker();
    expect(await settle(second.attempt), second.attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(requestsOf(second.attempt, 'wait.enter')).toEqual([]);
    expect(requestsOf(second.attempt, 'browser.login.invalidate')).toEqual([]);
    expect(savedLogin?.cookies).toContainEqual(expect.objectContaining({ domain: '127.0.0.1', name: 'session', value: 'renewed' }));

    // The site ends every session: the restored login is rejected, invalidated before the person is asked, and not refreshed.
    sessions.clear();
    let asked = false;
    type Answer = Awaited<ReturnType<NonNullable<AttemptOptions['intercept']>>>;
    const third = await openWorker(async (request): Promise<Answer> => {
      if (request.method === 'wait.enter') {
        expect(request.params).toMatchObject({ kind: 'login', detail: { site: '127.0.0.1', origin: app } });
        asked = true;
        return { result: { ok: true } };
      }
      if (request.method === 'approvals.lookup' && asked) return { result: { decision: 'deny' } };
      return undefined;
    });
    expect(await settle(third.attempt), third.attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(requestsOf(third.attempt, 'browser.login.invalidate')).toEqual([{ site: '127.0.0.1' }]);
    const order = methods(third.attempt);
    expect(order.indexOf('browser.login.invalidate')).toBeLessThan(order.indexOf('wait.enter'));
    expect(requestsOf(third.attempt, 'browser.login.refresh')).toEqual([]);
    expect(savedLogin).toBeUndefined();
    expect(Object.values(toolResults(third.run.model.calls[1]))).toContainEqual(expect.stringContaining('The person declined the browser step.'));
  }, 30_000);

  it('reads a page that shows an embedded checkout and hands a click naming its top document to the person as a payment there', async () => {
    const release = Promise.withResolvers<void>();
    const loaded = Promise.withResolvers<void>();
    const requested: string[] = [];
    const site = await twoSiteServer(async (url, response) => {
      requested.push(url);
      if (url === '/order') response.end('<title>Order</title><button id="place" onclick="new Image().src = \'/placed\'">Place order</button>'
        + `<iframe src="${site.embedded}/checkout"></iframe>`);
      else if (url === '/checkout') {
        // The checkout document arrives after the order page was opened and checked.
        await release.promise;
        response.end('<button id="pay" onclick="new Image().src = \'/paid\'">Pay</button><img src="/checkout-ready">');
      } else if (url === '/checkout-ready') {
        loaded.resolve();
        response.writeHead(204).end();
      } else response.writeHead(404).end();
    });
    const waits: Record<string, unknown>[] = [];
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/order' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        release.resolve();
        await loaded.promise;
        return { calls: [{ id: 'look', name: 'abu-browser__snapshot', input: { tabId, frameId: 'f0' } }] };
      }
      if (index === 2) return { calls: [{ id: 'place', name: 'abu-browser__click', input: { tabId, locator: '{"css":"#place"}', frameId: 'f0' } }] };
      return 'Finished.';
    }, params => waits.push({ ...params, placedBefore: requested.includes('/placed') }));
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(waits).toEqual([expect.objectContaining({ kind: 'payment', toolUseId: expect.any(String), placedBefore: false,
      detail: expect.objectContaining({ site: 'localhost', origin: site.embedded }) })]);
    expect(toolResults(run.model.calls[2])['abu-browser__snapshot']).toContain('Place order');
    expect(toolResults(run.model.calls[3])['abu-browser__click']).toBe('Error: The person declined the browser step.');
    expect(recordedCall(attempt, 'place')).toMatchObject({ result: 'The person declined the browser step.', isError: true });
    expect(requested).not.toContain('/paid');
    expect(requested).not.toContain('/placed');
  }, 30_000);

  it('reads a page whose checkout is nested two documents deep and hands a click naming its top document to the person', async () => {
    const release = Promise.withResolvers<void>();
    const loaded = Promise.withResolvers<void>();
    const requested: string[] = [];
    const waits: { params: Record<string, unknown>; paidBefore: string[] }[] = [];
    const site = await twoSiteServer(async (url, response) => {
      requested.push(url);
      if (url === '/order') response.end('<title>Order</title><button id="place" onclick="new Image().src = \'/paid-top\'">Place order</button>'
        + '<iframe src="/checkout" width=600 height=400></iframe>');
      else if (url === '/checkout') {
        await release.promise;
        response.end('<h1>Checkout</h1><iframe src="/fields" width=300 height=150></iframe>');
      } else if (url === '/fields') {
        response.end('<button id="pay" onclick="new Image().src = \'/paid-inner\'">Pay</button><img src="/fields-ready">');
      } else if (url === '/fields-ready') {
        loaded.resolve();
        response.writeHead(204).end();
      } else response.writeHead(204).end();
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/order' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        release.resolve();
        await loaded.promise;
        return { calls: [{ id: 'look', name: 'abu-browser__snapshot', input: { tabId, frameId: 'f0' } }] };
      }
      if (index === 2) return { calls: [{ id: 'place', name: 'abu-browser__click', input: { tabId, locator: '{"css":"#place"}', frameId: 'f0' } }] };
      return 'Finished.';
    }, params => waits.push({ params, paidBefore: requested.filter(url => url.startsWith('/paid')) }));
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(waits).toEqual([{ params: expect.objectContaining({ kind: 'payment', detail: expect.objectContaining({ site: '127.0.0.1', origin: site.page }) }),
      paidBefore: [] }]);
    expect(toolResults(run.model.calls[2])['abu-browser__snapshot']).toContain('Place order');
    expect(toolResults(run.model.calls[3])['abu-browser__click']).toBe('Error: The person declined the browser step.');
    expect(requested.filter(url => url.startsWith('/paid'))).toEqual([]);
  }, 30_000);

  it.each([
    ['a click on a link', '<a id="go" href="/next?ref=abc">Next</a>', 'click', (tabId: number) => ({ tabId, locator: '{"css":"#go"}' })],
    ['a click that submits a form', '<form action="/next" method="get"><input name="q" value="private"><button id="go">Send</button></form>',
      'click', (tabId: number) => ({ tabId, locator: '{"css":"#go"}' })],
    ['a click that calls location.assign', '<button id="go" onclick="location.assign(\'/next?step=2\')">Next</button>',
      'click', (tabId: number) => ({ tabId, locator: '{"css":"#go"}' })],
    ['Enter in a form field', '<form action="/next" method="get"><input id="q" name="q" value="private"></form><script>document.getElementById(\'q\').focus()</script>',
      'keyboard', (tabId: number) => ({ tabId, key: 'Enter' })],
  ])('returns one result naming the new page when %s navigates the tab', async (_kind, control, tool, input) => {
    const requested: string[] = [];
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/start?session=secret') response.end(`<title>Start</title>${control}`);
      else if (url.startsWith('/next')) response.end('<title>Next</title><p>Arrived</p>');
      else response.writeHead(404).end();
    });
    const waits: Record<string, unknown>[] = [];
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/start?session=secret' } }] };
      if (index === 1) {
        const { tabId } = JSON.parse(toolResults(call)['abu-browser__create_tab']) as { tabId: number };
        return { calls: [{ id: 'go', name: 'abu-browser__' + tool, input: input(tabId) }] };
      }
      return 'Finished.';
    }, params => waits.push(params));
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(waits).toEqual([]);
    expect(run.model.calls).toHaveLength(3);
    expect(run.model.calls[2].messages.filter(message => message.role === 'tool')).toHaveLength(2);
    const result = JSON.parse(toolResults(run.model.calls[2])['abu-browser__' + tool]) as { success: boolean; navigation: string };
    expect(result).toMatchObject({ success: true, navigation: `The action was sent and the page navigated to ${site.page}/next. `
      + 'Take a fresh snapshot before acting; do not replay the action.' });
    expect(requested.filter(url => url.startsWith('/next'))).toHaveLength(1);
  }, 30_000);

  /** A search page whose form goes to an address that never answers. */
  async function hangingSite() {
    const reached = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      if (url === '/') response.end('<title>Search</title><form action="/hang" method="get"><input id="q" name="q" value="private"><button id="go">Go</button></form>'
        + '<script>document.getElementById("q").focus()</script>');
      else if (url.startsWith('/hang')) reached.resolve();
      else response.writeHead(404).end();
    });
    return { site, reached: reached.promise };
  }
  /** The person allows every action that asks; a step handed to the person stays unanswered. */
  const allowActions = (request: WorkerRequest): InterceptAnswer | undefined =>
    request.method === 'approvals.lookup' && String(request.params.toolUseId).includes(':') ? { result: { decision: 'allow' } } : undefined;
  const hangingInput = {
    click: (tabId: number) => ({ tabId, locator: '{"css":"#go"}' }),
    keyboard: (tabId: number) => ({ tabId, key: 'Enter' }),
    execute_js: (tabId: number) => ({ tabId, code: 'document.querySelector("form").submit(); "submitted"' }),
  };

  it.each(['click', 'keyboard', 'execute_js'] as const)('answers a %s whose navigation never answers within the navigation wait, naming the address', async tool => {
    const { site } = await hangingSite();
    let sentAt = 0;
    let answeredAt = 0;
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) {
        const { tabId } = JSON.parse(toolResults(call)['abu-browser__create_tab']) as { tabId: number };
        sentAt = performance.now();
        return { calls: [{ id: 'go', name: 'abu-browser__' + tool, input: hangingInput[tool](tabId) }] };
      }
      answeredAt = performance.now();
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(answeredAt - sentAt).toBeLessThan(20_000);
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__' + tool])).toMatchObject({
      ...(tool === 'execute_js' ? { value: 'submitted' } : { success: true }),
      navigation: `The action was sent and the page is still opening ${site.page}/hang. Observe it again later; do not replay the action.` });
  }, 60_000);

  it.each(['click', 'keyboard', 'execute_js'] as const)('ends within 10 s of a stop while a %s waits for a navigation that never answers', async tool => {
    const { site, reached } = await hangingSite();
    const { attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) {
        const { tabId } = JSON.parse(toolResults(call)['abu-browser__create_tab']) as { tabId: number };
        return { calls: [{ id: 'go', name: 'abu-browser__' + tool, input: hangingInput[tool](tabId) }] };
      }
      return 'Finished.';
    }, () => {}, allowActions);
    await Promise.race([reached, attempt.exited.then(() => { throw new Error('The worker ended early: ' + attempt.stderr()); })]);
    const stoppedAt = performance.now();
    expect(await attempt.request('worker.abort', { runId: 'run-1' })).toMatchObject({ result: { ok: true } });
    const ended = await Promise.race([attempt.exited.then(code => ({ code })), delay(10_000).then(() => ({ code: 'still running' }))]);
    expect(ended, attempt.stderr()).toEqual({ code: 0 });
    expect(performance.now() - stoppedAt).toBeLessThan(10_000);
    expect(requestsOf(attempt, 'run.settled').at(-1)).toMatchObject({ stopReason: 'aborted' });
  }, 60_000);

  it('answers observations of a page that is still opening with the address it opens, and the task goes on', async () => {
    const { site } = await hangingSite();
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      const tabId = openedTab(call);
      if (index === 1) return { calls: [{ id: 'go', name: 'abu-browser__click', input: { tabId, locator: '{"css":"#go"}' } }] };
      if (index === 2) return { calls: [{ id: 'look', name: 'abu-browser__snapshot', input: { tabId } }] };
      if (index === 3) return { calls: [{ id: 'tabs', name: 'abu-browser__get_tabs', input: {} }] };
      if (index === 4) return { calls: [{ id: 'read', name: 'abu-browser__extract_text', input: { tabId } }] };
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    // The observation did not happen: the call fails, and the model reads it in the error form.
    const opening = `Error: The page is still opening ${site.page}/hang. Observe it again later; do not replay the action that opened it.`;
    expect(recordedCall(attempt, 'look')).toMatchObject({ isError: true });
    expect(toolResults(run.model.calls[3])['abu-browser__snapshot']).toBe(opening);
    expect(toolResults(run.model.calls[4])['abu-browser__get_tabs']).toMatch(new RegExp(`"url":\\s*"${site.page}/"`));
    expect(toolResults(run.model.calls[5])['abu-browser__extract_text']).toBe(opening);
  }, 90_000);

  it('answers a click on a link of an embedded document that sends the whole tab to a server that never answers, and the task goes on', async () => {
    const site = await twoSiteServer((url, response) => {
      if (url === '/') response.end('<title>Portal</title><h1>Portal</h1><iframe src="/widget" width="300" height="100"></iframe>');
      else if (url === '/widget') response.end('<a id="go" href="/hang" target="_top">Sign in</a>');
      else if (!url.startsWith('/hang')) response.writeHead(204).end();
    });
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      const tabId = openedTab(call);
      if (index === 1) return { calls: [{ id: 'look', name: 'abu-browser__snapshot', input: { tabId } }] };
      if (index === 2) {
        const { frames } = JSON.parse(toolResults(call)['abu-browser__snapshot']) as { frames: { frameId: string; url: string }[] };
        const frameId = frames.find(frame => frame.url.endsWith('/widget'))!.frameId;
        return { calls: [{ id: 'go', name: 'abu-browser__click', input: { tabId, locator: '{"css":"#go"}', frameId } }] };
      }
      if (index === 3) return { calls: [{ id: 'again', name: 'abu-browser__snapshot', input: { tabId } }] };
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(JSON.parse(toolResults(run.model.calls[3])['abu-browser__click'])).toMatchObject({ success: true,
      navigation: `The action was sent and the page is still opening ${site.page}/hang. Observe it again later; do not replay the action.` });
    expect(toolResults(run.model.calls[4])['abu-browser__snapshot'])
      .toBe(`Error: The page is still opening ${site.page}/hang. Observe it again later; do not replay the action that opened it.`);
  }, 90_000);

  /** A page whose button asks to confirm a delete; the page reports the answer to the server. */
  async function confirmSite() {
    const requested: string[] = [];
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/') response.end('<title>Drafts</title><button id="del" onclick="new Image().src = \'/answer?\' + confirm(\'Delete the draft?\')">Delete</button>');
      else response.writeHead(204).end();
    });
    return { site, requested };
  }

  it.each([['accept', 'true'], ['dismiss', 'false']] as const)('answers a dialog a click opened with %s, and the task goes on', async (action, answer) => {
    const { site, requested } = await confirmSite();
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      const tabId = openedTab(call);
      if (index === 1) return { calls: [{ id: 'del', name: 'abu-browser__click', input: { tabId, locator: '{"css":"#del"}' } }] };
      if (index === 2) return { calls: [{ id: 'answer', name: 'abu-browser__handle_dialog', input: { tabId, action } }] };
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__click'])).toMatchObject({ pending: true, dialog: { message: 'Delete the draft?' } });
    expect(JSON.parse(toolResults(run.model.calls[3])['abu-browser__handle_dialog'])).toMatchObject({ handled: true, action });
    await expect.poll(() => requested).toContain('/answer?' + answer);
  }, 60_000);

  it('answers a snapshot taken while a dialog is open with the dialog tools to use first, and the task goes on', async () => {
    const { site, requested } = await confirmSite();
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      const tabId = openedTab(call);
      if (index === 1) return { calls: [{ id: 'del', name: 'abu-browser__click', input: { tabId, locator: '{"css":"#del"}' } }] };
      if (index === 2) return { calls: [{ id: 'look', name: 'abu-browser__snapshot', input: { tabId } }] };
      if (index === 3) return { calls: [{ id: 'answer', name: 'abu-browser__handle_dialog', input: { tabId, action: 'dismiss' } }] };
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(toolResults(run.model.calls[3])['abu-browser__snapshot']).toBe('Error: A dialog of the page is open, and the page answers '
      + 'nothing else until it is answered. Read it with get_dialog and answer it with handle_dialog first.');
    expect(JSON.parse(toolResults(run.model.calls[4])['abu-browser__handle_dialog'])).toMatchObject({ handled: true, action: 'dismiss' });
    await expect.poll(() => requested).toContain('/answer?false');
    expect(recordedCall(attempt, 'look')).toMatchObject({ isError: true });
    expect(recordedCall(attempt, 'answer')?.isError).not.toBe(true);
  }, 60_000);

  it('records a page read whose text begins with Error: as a read that succeeded', async () => {
    const site = await twoSiteServer((_url, response) => { response.end('<title>Form</title><p>Error: invalid field</p>'); });
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) return { calls: [{ id: 'read', name: 'abu-browser__extract_text', input: { tabId: openedTab(call) } }] };
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(toolResults(run.model.calls[2])['abu-browser__extract_text']).toBe('Error: invalid field');
    // The conversation record keeps the success the browser tool stated, which the text alone does not carry.
    expect(recordedCall(attempt, 'read')).toMatchObject({ result: 'Error: invalid field', isError: false });
  }, 60_000);

  it('records a click the person did not approve as failed, and the click never reaches the page', async () => {
    const requested: string[] = [];
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/') response.end('<title>Drafts</title><button id="del" onclick="new Image().src = \'/deleted\'">Delete</button>');
      else response.writeHead(204).end();
    });
    const config = createBrowserPermissionConfig();
    config.sites[site.page] = { ...emptyBrowserSiteRule(), browse: 'ask' };
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) return { calls: [{ id: 'del', name: 'abu-browser__click', input: { tabId: openedTab(call), locator: '{"css":"#del"}' } }] };
      return 'Finished.';
    }, () => {}, request => request.method === 'approvals.lookup' && String(request.params.toolUseId).includes(':')
      ? { result: { decision: String(request.params.toolUseId).startsWith(findToolId(attempt, 'del') + ':') ? 'deny' : 'allow' } } : undefined, [], config);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(toolResults(run.model.calls[2])['abu-browser__click']).toBe('Error: The person declined the browser action.');
    expect(recordedCall(attempt, 'del')).toMatchObject({ result: 'The person declined the browser action.', isError: true });
    expect(requested).not.toContain('/deleted');
  }, 60_000);

  it('records a batch that stopped at a failed step as failed', async () => {
    const site = await twoSiteServer((_url, response) => { response.end('<title>Form</title><input id="name"><button id="go">Go</button>'); });
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) {
        return { calls: [{ id: 'form', name: 'abu-browser__batch', input: { tabId: openedTab(call), steps: JSON.stringify([
          { action: 'fill', locator: { css: '#name' }, value: 'alice' },
          { action: 'fill', locator: { css: '#missing' }, value: 'example' },
          { action: 'click', locator: { css: '#go' } },
        ]) } }] };
      }
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    const reply = toolResults(run.model.calls[2])['abu-browser__batch'];
    expect(reply.startsWith('Error: ')).toBe(true);
    expect(reportOf(reply)).toMatchObject({ stopped: 'step-failed', completedSteps: [{ index: 0, action: 'fill', ok: true }],
      failedStep: { index: 1, action: 'fill' }, remainingSteps: 1 });
    expect(recordedCall(attempt, 'form')).toMatchObject({ isError: true });
  }, 60_000);

  it('answers a script that returns no value, and a click whose arguments the tool does not take before anything is recorded', async () => {
    const site = await twoSiteServer((_url, response) => { response.end('<title>Form</title><button id="go">Go</button>'); });
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) return { calls: [{ id: 'quiet', name: 'abu-browser__execute_js', input: { tabId: openedTab(call), code: 'void 0' } }] };
      if (index === 2) return { calls: [{ id: 'bare', name: 'abu-browser__click', input: { tabId: openedTab(call) } }] };
      if (index === 3) return { calls: [{ id: 'empty', name: 'abu-browser__click', input: { tabId: openedTab(call), locator: '{}' } }] };
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(toolResults(run.model.calls[2])['abu-browser__execute_js']).toBe('The action completed and returned no value.');
    expect(recordedCall(attempt, 'quiet')?.isError).not.toBe(true);
    expect(toolResults(run.model.calls[3])['abu-browser__click']).toMatch(/^Error: Invalid arguments for abu-browser__click: /);
    expect(recordedCall(attempt, 'bare')).toMatchObject({ isError: true });
    // A locator that names nothing passes the argument's type and is refused by the tool's own reading of it.
    expect(toolResults(run.model.calls[4])['abu-browser__click']).toMatch(/^Error: Invalid arguments for abu-browser__click: /);
    expect(recordedCall(attempt, 'empty')).toMatchObject({ isError: true });
    const begun = requestsOf(attempt, 'ops.begin').map(params => params.toolUseId);
    expect(begun).not.toContain(toolId(attempt, 'bare'));
    expect(begun).not.toContain(toolId(attempt, 'empty'));
  }, 60_000);

  it('records a script that waits for a dialog as an answered call that did not fail', async () => {
    const site = await twoSiteServer((_url, response) => { response.end('<title>Form</title><p>Ready</p>'); });
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      const tabId = openedTab(call);
      if (index === 1) return { calls: [{ id: 'js', name: 'abu-browser__execute_js', input: { tabId, code: "alert('Continue'); throw new Error('operation failed');" } }] };
      if (index === 2) return { calls: [{ id: 'answer', name: 'abu-browser__handle_dialog', input: { tabId, action: 'accept' } }] };
      if (index === 3) return { calls: [{ id: 'look', name: 'abu-browser__snapshot', input: { tabId } }] };
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__execute_js'])).toMatchObject({ pending: true, dialog: { message: 'Continue' } });
    // The call is answered while its script waits for the dialog: it is recorded then, as an answer that did not fail.
    const opId = run.store.operations.get(toolId(attempt, 'js'))?.opId;
    const completed = requestsOf(attempt, 'ops.complete').filter(params => params.opId === opId);
    expect(completed).toEqual([expect.objectContaining({ isError: false })]);
    expect(JSON.parse(String(completed[0].result))).toMatchObject({ pending: true });
    expect(recordedCall(attempt, 'js')?.isError).not.toBe(true);
  }, 60_000);

  it('closes a tab whose number a model that gets no argument repair wrote as text', async () => {
    const site = await twoSiteServer((url, response) => { response.end(`<title>Page ${url}</title><p>Page</p>`); });
    // A GPT model's calls reach the tools as the model wrote them: its profile repairs no argument.
    let closed = '';
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open-1', name: 'abu-browser__create_tab', input: { url: site.page + '/one' } }] };
      if (index === 1) return { calls: [{ id: 'open-2', name: 'abu-browser__create_tab', input: { url: site.page + '/two' } }] };
      if (index === 2) {
        closed = String(openedTab(call));
        return { calls: [{ id: 'close', name: 'abu-browser__close_tab', input: { tabId: closed } }] };
      }
      if (index === 3) return { calls: [{ id: 'tabs', name: 'abu-browser__get_tabs', input: {} }] };
      return 'Finished.';
    }, () => {}, allowActions, [], createBrowserPermissionConfig(), undefined, 'gpt-test-model');
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    // The operation is recorded with the arguments the model wrote: the tab number reached the tool as text.
    expect(run.store.operations.get(toolId(attempt, 'close'))?.userText).toContain(externalInputDigest({ tabId: closed }));
    expect(JSON.parse(toolResults(run.model.calls[3])['abu-browser__close_tab'])).toMatchObject({ closed: true });
    expect(recordedCall(attempt, 'close')).toMatchObject({ isError: false });
    const tabs = toolResults(run.model.calls[4])['abu-browser__get_tabs'];
    expect(tabs).toContain(`${site.page}/one`);
    expect(tabs).not.toContain(`${site.page}/two`);
  }, 60_000);

  /** The time of each `ops.complete` the worker sent, by operation. */
  function completionTimes() {
    const at = new Map<string, number>();
    return {
      observe(request: WorkerRequest) { if (request.method === 'ops.complete') at.set(String(request.params.opId), performance.now()); },
      /** When the worker completed the operation of tool call `toolUseId`; fails when it never did. */
      of(run: Fixture, toolUseId: string): number {
        const opId = run.store.operations.get(toolUseId)?.opId;
        const time = opId === undefined ? undefined : at.get(opId);
        if (time === undefined) throw new Error(`The worker completed no operation for ${toolUseId}`);
        return time;
      },
    };
  }

  it('answers a download whose click opens a slow page within the time the call asked for', async () => {
    const requested: string[] = [];
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/') response.end('<title>Files</title><a id="go" href="/slow">Download</a>');
      // The page the click opens answers after 6 s.
      else if (url === '/slow') setTimeout(() => response.end('<title>Late</title><p>Late</p>'), 6000);
      else response.writeHead(204).end();
    });
    let begunAt = 0;
    const completed = completionTimes();
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) return { calls: [{ id: 'get', name: 'abu-browser__download', input: { tabId: openedTab(call), action: 'click', locator: '{"css":"#go"}', timeoutMs: 1000 } }] };
      return 'Finished.';
    }, () => {}, request => {
      if (request.method === 'ops.begin' && request.params.toolName === 'abu-browser__download') begunAt = performance.now();
      completed.observe(request);
      return allowActions(request);
    });
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(requested).toContain('/slow');
    expect(begunAt).toBeGreaterThan(0);
    // One second was asked for; before, the call waited for the page the click opened.
    expect(completed.of(run, toolId(attempt, 'get')) - begunAt).toBeLessThan(4000);
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__download']))
      .toEqual({ started: false, message: 'That click produced no download. Nothing was saved.' });
  }, 60_000);

  it('answers a download whose click runs page code longer than the time the call asked for within that time', async () => {
    const site = await twoSiteServer((url, response) => {
      // The export button's own handler keeps the page busy for 5 s and starts no download.
      if (url === '/') response.end('<title>Files</title><button id="go" onclick="const end = performance.now() + 5000; while (performance.now() < end) {}">Export</button>');
      else response.writeHead(204).end();
    });
    let begunAt = 0;
    const completed = completionTimes();
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) return { calls: [{ id: 'get', name: 'abu-browser__download', input: { tabId: openedTab(call), action: 'click', locator: '{"css":"#go"}', timeoutMs: 1000 } }] };
      return 'Finished.';
    }, () => {}, request => {
      if (request.method === 'ops.begin' && request.params.toolName === 'abu-browser__download') begunAt = performance.now();
      completed.observe(request);
      return allowActions(request);
    });
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(begunAt).toBeGreaterThan(0);
    expect(completed.of(run, toolId(attempt, 'get')) - begunAt).toBeLessThan(4000);
    expect(toolResults(run.model.calls[2])['abu-browser__download']).toBe('Error: The click did not finish within the time this call asked for. '
      + 'Nothing was saved; look at the page before pressing again.');
    expect(recordedCall(attempt, 'get')).toMatchObject({ isError: true });
  }, 60_000);

  it('answers a download that began late within the time the call asked for', async () => {
    const site = await twoSiteServer((url, response) => {
      // The page the click opens begins the download 1.5 s later; the file never finishes.
      if (url === '/') response.end('<title>Files</title><a id="go" href="/thanks">Download</a>');
      else if (url === '/thanks') response.end('<title>Thanks</title><p>Your download starts shortly.</p><script>setTimeout(() => { location.href = "/file"; }, 1500)</script>');
      else if (url === '/file') {
        response.setHeader('content-type', 'application/octet-stream');
        response.setHeader('content-disposition', 'attachment; filename="report.bin"');
        response.setHeader('content-length', '1000000');
        // Enough bytes for Chromium to begin the download; the rest never comes.
        response.write(Buffer.alloc(65536, 1));
      } else response.writeHead(204).end();
    });
    let begunAt = 0;
    const completed = completionTimes();
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) return { calls: [{ id: 'get', name: 'abu-browser__download', input: { tabId: openedTab(call), action: 'click', locator: '{"css":"#go"}', timeoutMs: 3000 } }] };
      return 'Finished.';
    }, () => {}, request => {
      if (request.method === 'ops.begin' && request.params.toolName === 'abu-browser__download') begunAt = performance.now();
      completed.observe(request);
      return allowActions(request);
    });
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__download'])).toMatchObject({ started: true, complete: false, download: { state: 'progressing' } });
    expect(begunAt).toBeGreaterThan(0);
    // 1.5 s until the download began and the rest of the 3 s for it: before, a second 3 s wait began once it started.
    expect(completed.of(run, toolId(attempt, 'get')) - begunAt).toBeLessThan(4000);
  }, 60_000);

  it('takes the decision the person made on a navigation before the server updated, which names the arguments the model gave', async () => {
    const requested: string[] = [];
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      response.end(`<title>Page ${url}</title><p>Page</p>`);
    });
    const config = createBrowserPermissionConfig();
    config.sites[site.page] = { ...emptyBrowserSiteRule(), browse: 'ask' };
    let tabId = 0;
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) {
        tabId = openedTab(call);
        return { calls: [{ id: 'go', name: 'abu-browser__navigate', input: { tabId, url: site.page + '/report' } }] };
      }
      return 'Finished.';
    }, () => {}, request => {
      const key = String(request.params.toolUseId);
      if (request.method !== 'approvals.lookup' || !key.includes(':')) return undefined;
      if (!key.startsWith(findToolId(attempt, 'go') + ':')) return { result: { decision: 'allow' } };
      // The person allowed the navigation the model asked for, under the number the approval was asked with.
      const asked = toolId(attempt, 'go') + ':' + externalInputDigest({ name: 'abu-browser__navigate', input: { tabId, url: site.page + '/report' },
        origin: site.page, targetOrigin: site.page, origins: {}, files: [] });
      return { result: key === asked ? { decision: 'allow' } : null };
    }, [], config);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(requestsOf(attempt, 'wait.enter')).toEqual([]);
    expect(requested).toContain('/report');
    expect(toolResults(run.model.calls[2])['abu-browser__navigate']).not.toMatch(/^Error: /);
    expect(recordedCall(attempt, 'go')).toMatchObject({ isError: false });
  }, 60_000);

  it('answers a batch handed to the person before its first step as failed, with every step still to run', async () => {
    const requested: string[] = [];
    const ready = Promise.withResolvers<void>();
    const shown = Promise.withResolvers<void>();
    const site = await twoSiteServer(async (url, response) => {
      requested.push(url);
      if (url === '/search') {
        response.end('<title>Search</title><form action="/results"><input id="q" name="q"><button id="go">Search</button></form>'
          + '<script>fetch("/ready").then(() => { document.body.insertAdjacentHTML("beforeend", \'<input type="password">\'); fetch("/shown"); })</script>');
      } else {
        if (url === '/ready') await ready.promise;
        if (url === '/shown') shown.resolve();
        response.writeHead(204).end();
      }
    });
    const waits: Record<string, unknown>[] = [];
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/search' } }] };
      if (index === 1) {
        // The page asks for a sign-in between the two calls.
        ready.resolve();
        await shown.promise;
        return { calls: [{ id: 'form', name: 'abu-browser__batch', input: { tabId: openedTab(call), steps: JSON.stringify([
          { action: 'fill', locator: { css: '#q' }, value: 'report' },
          { action: 'click', locator: { css: '#go' } },
        ]) } }] };
      }
      return 'Finished.';
    }, params => waits.push(params), request => {
      if (waits.length && request.method === 'approvals.lookup' && request.params.toolUseId === toolId(attempt, 'form')) return { result: { decision: 'allow' } };
      return undefined;
    });
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(waits).toEqual([expect.objectContaining({ kind: 'login', toolUseId: toolId(attempt, 'form') })]);
    expect(requested.filter(url => url.startsWith('/results'))).toEqual([]);
    const reply = toolResults(run.model.calls[2])['abu-browser__batch'];
    expect(reportOf(reply)).toMatchObject({ stopped: 'handoff', completedSteps: [], remainingSteps: 2,
      message: 'The person completed the browser step.' });
    const recorded = recordedCall(attempt, 'form');
    expect(recorded).toMatchObject({ isError: true });
    expect(reply).toBe('Error: ' + recorded?.result);
  }, 60_000);

  /** A page whose link downloads a four-byte file. */
  async function downloadSite() {
    return twoSiteServer((url, response) => {
      if (url === '/') response.end('<title>Files</title><a id="go" href="/file">Report</a>');
      else if (url === '/file') {
        response.setHeader('content-type', 'application/octet-stream');
        response.setHeader('content-disposition', 'attachment; filename="report.bin"');
        response.end('data');
      } else response.writeHead(204).end();
    });
  }
  /** The files in `directory` and below it. */
  async function filesUnder(directory: string): Promise<string[]> {
    const entries = await fs.readdir(directory, { recursive: true, withFileTypes: true });
    return entries.filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name));
  }
  /** Whether `request` is an env.file request `op` on a path of `root` under `prefix`. */
  function fileRequest(request: WorkerRequest, op: string, root: string, prefix: string): boolean {
    const target = request.params.path as { root?: string; path?: string } | undefined;
    return request.method === 'env.file' && request.params.op === op && target?.root === root && !!target.path?.startsWith(prefix);
  }

  it('answers a download the task folder cannot take as failed, removes the copy the browser downloaded, and the task goes on', async () => {
    const site = await downloadSite();
    let refused = 0;
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) return { calls: [{ id: 'get', name: 'abu-browser__download', input: { tabId: openedTab(call), action: 'click', locator: '{"css":"#go"}', timeoutMs: 8_000 } }] };
      return 'Finished.';
    }, () => {}, request => {
      if (fileRequest(request, 'write', 'workspace', 'downloads/')) {
        refused++;
        return { error: { code: WORKER_ERROR_CODES.requestDenied, message: 'No space left on device' } };
      }
      return allowActions(request);
    });
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(refused).toBe(1);
    expect(toolResults(run.model.calls[2])['abu-browser__download']).toBe('Error: The download did not finish. Nothing usable was saved.');
    expect(recordedCall(attempt, 'get')).toMatchObject({ isError: true });
    expect(requestsOf(attempt, 'ops.complete')).toContainEqual(expect.objectContaining({ opId: run.store.operations.get(toolId(attempt, 'get'))?.opId, isError: true }));
    // Nothing of the download stays in the task environment.
    expect(await filesUnder(path.join(run.root, 'env', 'home', '.abu', 'browser-downloads'))).toEqual([]);
    expect(await fs.readdir(path.join(run.root, 'env', 'workspace', 'downloads')).catch(() => [])).toEqual([]);
  }, 60_000);

  it('answers a download saved into the task folder as saved when the copy the browser downloaded cannot be removed', async () => {
    const site = await downloadSite();
    let refused = 0;
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) return { calls: [{ id: 'get', name: 'abu-browser__download', input: { tabId: openedTab(call), action: 'click', locator: '{"css":"#go"}', timeoutMs: 8_000 } }] };
      return 'Finished.';
    }, () => {}, request => {
      if (fileRequest(request, 'remove', 'home', '.abu/browser-downloads/')) {
        refused++;
        return { error: { code: WORKER_ERROR_CODES.requestDenied, message: 'Permission denied' } };
      }
      return allowActions(request);
    });
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(refused).toBe(1);
    const answer = JSON.parse(toolResults(run.model.calls[2])['abu-browser__download']) as { message: string; download: { path: string } };
    expect(answer).toMatchObject({ started: true, complete: true,
      download: { filename: 'report.bin', state: 'completed', path: expect.stringMatching(/^\/workspace\/downloads\/.+-report\.bin$/) } });
    expect(answer.message).toBe(`Saved to ${answer.download.path}. The file is complete. The copy the browser downloaded first could not be removed.`);
    expect(recordedCall(attempt, 'get')).toMatchObject({ isError: false });
    const saved = path.join(run.root, 'env', 'workspace', answer.download.path.slice('/workspace/'.length));
    expect(await fs.readFile(saved, 'utf8')).toBe('data');
  }, 60_000);

  it('answers a download whose document could not be checked as failed, and the task goes on', async () => {
    const site = await twoSiteServer((url, response) => {
      // The export starts its download a moment after the click returned.
      if (url === '/') response.end('<title>Files</title><button id="go" onclick="setTimeout(() => { location.href = \'/file\'; }, 300)">Export</button>');
      else if (url === '/file') {
        response.setHeader('content-type', 'application/octet-stream');
        response.setHeader('content-disposition', 'attachment; filename="report.bin"');
        response.end('data');
      } else response.writeHead(204).end();
    });
    let began = false;
    let refused = false;
    const observer: BrowserCdpObserver = {
      onBrowserMessage(message) { if (message.method === 'Browser.downloadWillBegin') began = true; },
      onNextRead() {},
      // The browser cannot answer the check of the document that began the download.
      rewrite(message) {
        if (!began || refused || message.method !== 'Page.getFrameTree') return undefined;
        refused = true;
        return { ...message, method: 'Page.getFrameTreeUnavailable' };
      },
    };
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) return { calls: [{ id: 'get', name: 'abu-browser__download', input: { tabId: openedTab(call), action: 'click', locator: '{"css":"#go"}', timeoutMs: 8_000 } }] };
      if (index === 2) return { calls: [{ id: 'files', name: 'abu-browser__get_downloads', input: {} }] };
      return 'Finished.';
    }, () => {}, allowActions, [], createBrowserPermissionConfig(), observer);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(refused).toBe(true);
    expect(toolResults(run.model.calls[2])['abu-browser__download']).toBe('Error: The download did not finish. Nothing usable was saved.');
    expect(recordedCall(attempt, 'get')).toMatchObject({ isError: true });
    expect(JSON.parse(toolResults(run.model.calls[3])['abu-browser__get_downloads']))
      .toEqual([expect.objectContaining({ filename: 'report.bin', state: 'interrupted' })]);
    expect(await fs.readdir(path.join(run.root, 'env', 'workspace', 'downloads')).catch(() => [])).toEqual([]);
  }, 60_000);

  it('answers navigate and close_tab called while a dialog is open with the dialog tools to use first, and the task goes on', async () => {
    const { site, requested } = await confirmSite();
    const dialogOpen = 'Error: A dialog of the page is open, and the page answers nothing else until it is answered. '
      + 'Read it with get_dialog and answer it with handle_dialog first.';
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      const tabId = openedTab(call);
      if (index === 1) return { calls: [{ id: 'del', name: 'abu-browser__click', input: { tabId, locator: '{"css":"#del"}' } }] };
      if (index === 2) return { calls: [{ id: 'leave', name: 'abu-browser__navigate', input: { tabId, url: site.page + '/other' } }] };
      if (index === 3) return { calls: [{ id: 'close', name: 'abu-browser__close_tab', input: { tabId } }] };
      if (index === 4) return { calls: [{ id: 'answer', name: 'abu-browser__handle_dialog', input: { tabId, action: 'dismiss' } }] };
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(toolResults(run.model.calls[3])['abu-browser__navigate']).toBe(dialogOpen);
    expect(toolResults(run.model.calls[4])['abu-browser__close_tab']).toBe(dialogOpen);
    expect(JSON.parse(toolResults(run.model.calls[5])['abu-browser__handle_dialog'])).toMatchObject({ handled: true, action: 'dismiss' });
    await expect.poll(() => requested).toContain('/answer?false');
    expect(requested).not.toContain('/other');
  }, 60_000);

  it('closes at once a dialog a payment website opens when the model answers it, tells the model the person pays, and the task goes on', async () => {
    const site = await twoSiteServer((url, response) => {
      if (url === '/checkout') response.end('<title>Checkout</title><button id="pay">Pay</button><script>setTimeout(() => { alert("Session about to expire"); }, 300)</script>');
      else response.writeHead(204).end();
    });
    const port = new URL(site.page).port;
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: `http://www.paypal.com:${port}/checkout` } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await delay(1_500);
        return { calls: [{ id: 'read', name: 'abu-browser__get_dialog', input: { tabId } }] };
      }
      if (index === 2) return { calls: [{ id: 'answer', name: 'abu-browser__handle_dialog', input: { tabId, action: 'dismiss' } }] };
      if (index === 3) return { calls: [{ id: 'look', name: 'abu-browser__snapshot', input: { tabId } }] };
      return 'Finished.';
    }, () => {}, allowActions, ['--host-resolver-rules=MAP www.paypal.com 127.0.0.1']);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__get_dialog'])).toMatchObject({ pending: true, dialog: { message: 'Session about to expire' } });
    expect(toolResults(run.model.calls[3])['abu-browser__handle_dialog'])
      .toBe('Error: The payment page opened a dialog, which was closed. The person handles the payment themselves.');
    expect(JSON.parse(toolResults(run.model.calls[4])['abu-browser__snapshot'])).toMatchObject({ title: 'Checkout' });
  }, 60_000);

  it('closes at once a dialog a payment frame of a shop page opens when the model answers it, and the task goes on', async () => {
    const frameReady = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      const port = new URL(site.page).port;
      if (url === '/shop') response.end(`<title>Shop</title><h1>Mug</h1><iframe src="http://www.paypal.com:${port}/smart/buttons" width="200" height="45"></iframe>`);
      else if (url.startsWith('/smart/buttons')) {
        response.end('<button>Pay now</button><script>new Image().src = "/frame-ready";'
          + 'setTimeout(() => { alert("Session about to expire"); }, 300)</script>');
      } else {
        if (url === '/frame-ready') frameReady.resolve();
        response.writeHead(204).end();
      }
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/shop' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await frameReady.promise;
        await delay(1_500);
        return { calls: [{ id: 'read', name: 'abu-browser__get_dialog', input: { tabId } }] };
      }
      if (index === 2) return { calls: [{ id: 'answer', name: 'abu-browser__handle_dialog', input: { tabId, action: 'dismiss' } }] };
      if (index === 3) return { calls: [{ id: 'look', name: 'abu-browser__snapshot', input: { tabId } }] };
      return 'Finished.';
    }, () => {}, allowActions, ['--host-resolver-rules=MAP www.paypal.com 127.0.0.1']);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__get_dialog'])).toMatchObject({ pending: true, dialog: { message: 'Session about to expire' } });
    expect(toolResults(run.model.calls[3])['abu-browser__handle_dialog'])
      .toBe('Error: The payment page opened a dialog, which was closed. The person handles the payment themselves.');
    expect(JSON.parse(toolResults(run.model.calls[4])['abu-browser__snapshot'])).toMatchObject({ title: 'Shop' });
  }, 60_000);

  it('dismisses a dialog from a sandboxed frame whose source cannot be confirmed, tells the model, and continues the task', async () => {
    const requested: string[] = [];
    const frameReady = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      const port = Number(new URL(site.page).port);
      if (url === '/page') {
        const script = `new Image().src = "http://127.0.0.1:${port}/frame-ready";`
          + `setTimeout(() => { const ok = confirm("Proceed?"); new Image().src = "http://127.0.0.1:${port}/answer?" + ok; }, 300);`;
        response.end(`<title>Main</title><p>Content</p><iframe sandbox="allow-scripts allow-modals" srcdoc='<script>${script}</script>'></iframe>`);
      } else {
        if (url === '/frame-ready') frameReady.resolve();
        if (url.startsWith('/answer?')) answered.resolve();
        response.writeHead(204).end();
      }
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/page' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await frameReady.promise;
        await Promise.race([answered.promise, delay(2_000)]);
        return { calls: [{ id: 'read', name: 'abu-browser__get_dialog', input: { tabId } }] };
      }
      if (index === 2) return { calls: [{ id: 'look', name: 'abu-browser__snapshot', input: { tabId, frameId: 'f0' } }] };
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(requested).toContain('/answer?false');
    expect(requested).not.toContain('/answer?true');
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__get_dialog'])).toMatchObject({
      pending: false,
      last: { disposition: 'unconfirmed-dismissed' },
      message: 'The page opened a dialog whose source could not be confirmed, so it was closed. '
        + 'If this step needs that dialog, ask the person to handle it on their computer.',
    });
    expect(JSON.parse(toolResults(run.model.calls[3])['abu-browser__snapshot'])).toMatchObject({ title: 'Main' });
    expect(attempt.stderr()).toContain(site.page);
    expect(attempt.stderr()).not.toContain('Proceed?');
  }, 60_000);

  it('completes a task when a cross-site iframe still has an open dialog at the end of the run', async () => {
    const frameReady = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      if (url === '/page') response.end(`<title>Shop</title><iframe src="${site.embedded}/child" width="200" height="45"></iframe>`);
      else if (url === '/child') {
        response.end('<p>Child</p><script>new Image().src = "/frame-ready"; setTimeout(() => { alert("Still open"); }, 300);</script>');
      } else {
        if (url === '/frame-ready') frameReady.resolve();
        response.writeHead(204).end();
      }
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/page' } }] };
      if (index === 1) {
        await frameReady.promise;
        await delay(1_500);
        return { calls: [{ id: 'read', name: 'abu-browser__get_dialog', input: { tabId: openedTab(call) } }] };
      }
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__get_dialog'])).toMatchObject({ pending: true, dialog: { message: 'Still open' } });
  }, 60_000);

  it('observes a cross-site frame navigation to a payment page after its first dialog closes and refuses the payment dialog', async () => {
    const requested: string[] = [];
    const paid = Promise.withResolvers<void>();
    const dialogs = createDialogObserver();
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/shop-dynamic') {
        response.end(`
          <title>Shop</title>
          <script>
            window.addEventListener('message', (e) => {
              if (e.data === 'all-done') {
                const el = document.createElement('div');
                el.id = 'done';
                document.body.appendChild(el);
              }
            });
          </script>
        `);
      } else if (url === '/start') {
        response.end('<script>alert("step1"); location.href = "/checkout";</script>');
      } else if (url === '/checkout') {
        response.end(`
          <script>
            const ok = confirm('Confirm $1000 payment?');
            new Image().src = '${site.page}/paid?' + ok;
            parent.postMessage('all-done', '*');
          </script>
        `);
      } else {
        if (url.startsWith('/paid?')) paid.resolve();
        response.writeHead(204).end();
      }
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/shop-dynamic' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        return { calls: [{ id: 'start', name: 'abu-browser__execute_js', input: { tabId, frameId: 'f0', code:
          `new Promise(resolve => { window.addEventListener('message', e => { if (e.data === 'all-done') resolve('done'); });`
          + ` const f = document.createElement('iframe'); f.src = ${JSON.stringify(site.embedded + '/start')}; document.body.appendChild(f); })` } }] };
      }
      if (index === 2) return { calls: [{ id: 'ans1', name: 'abu-browser__handle_dialog', input: { tabId, action: 'accept' } }] };
      if (index === 3) {
        await dialogs.waitFor('Confirm $1000 payment?');
        return { calls: [{ id: 'read2', name: 'abu-browser__get_dialog', input: { tabId } }] };
      }
      if (index === 4) return { calls: [{ id: 'ans2', name: 'abu-browser__handle_dialog', input: { tabId, action: 'accept' } }] };
      if (index === 5) {
        await paid.promise;
        return 'Finished.';
      }
      return 'Finished.';
    }, () => {}, allowActions, [], createBrowserPermissionConfig(), dialogs);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__execute_js'])).toMatchObject({
      pending: true,
      dialog: { type: 'alert', message: 'step1' },
    });
    expect(JSON.parse(toolResults(run.model.calls[3])['abu-browser__handle_dialog'])).toMatchObject({
      handled: true,
      action: 'accept',
      dialog: { message: 'step1', url: `${site.embedded}/start` },
    });
    expect(JSON.parse(toolResults(run.model.calls[4])['abu-browser__get_dialog'])).toMatchObject({
      pending: true,
      dialog: { message: 'Confirm $1000 payment?', url: `${site.embedded}/checkout` },
    });
    expect(toolResults(run.model.calls[5])['abu-browser__handle_dialog'])
      .toBe('Error: The payment page opened a dialog, which was closed. The person handles the payment themselves.');
    expect(requested).toContain('/paid?false');
    expect(requested).not.toContain('/paid?true');
  }, 60_000);

  it('closes a confirm dialog opened while no browser action is running without accepting it and keeps the tab usable', async () => {
    const requested: string[] = [];
    const releaseDialog = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    const dialogs = createDialogObserver();
    const site = await twoSiteServer(async (url, response) => {
      requested.push(url);
      if (url === '/page') {
        response.end(`
          <title>Idle Page</title>
          <p>Ready</p>
          <script>
            fetch('/dialog-gate').then(() => {
              const ok = confirm('Unexpected confirm?');
              new Image().src = '/answer?' + ok;
            });
          </script>
        `);
      } else if (url === '/dialog-gate') {
        await releaseDialog.promise;
        response.writeHead(204).end();
      } else {
        if (url.startsWith('/answer?')) answered.resolve();
        response.writeHead(204).end();
      }
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/page' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        releaseDialog.resolve();
        await dialogs.waitFor('Unexpected confirm?');
        return { calls: [{ id: 'read', name: 'abu-browser__get_dialog', input: { tabId } }] };
      }
      if (index === 2) return { calls: [{ id: 'ans', name: 'abu-browser__handle_dialog', input: { tabId, action: 'accept' } }] };
      if (index === 3) {
        await answered.promise;
        return { calls: [{ id: 'look', name: 'abu-browser__snapshot', input: { tabId } }] };
      }
      return 'Finished.';
    }, () => {}, allowActions, [], createBrowserPermissionConfig(), dialogs);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__get_dialog'])).toMatchObject({
      pending: true,
      dialog: { type: 'confirm', message: 'Unexpected confirm?', url: `${site.page}/page` },
    });
    expect(toolResults(run.model.calls[3])['abu-browser__handle_dialog']).toBe(
      'Error: The page opened this dialog while no browser action of the task was running, so it was '
      + 'closed without an answer. If the task needs it, repeat the step that opens it.',
    );
    expect(requested).toContain('/answer?false');
    expect(requested).not.toContain('/answer?true');
    expect(JSON.parse(toolResults(run.model.calls[4])['abu-browser__snapshot'])).toMatchObject({ title: 'Idle Page' });
  }, 60_000);

  it.each([
    ['removed sandbox attribute after load', 'strip'] as const,
    ['HTTP CSP sandbox response header', 'csp'] as const,
    ['NBSP U+00A0 inside sandbox attribute', 'nbsp'] as const,
  ])('dismisses as unconfirmed a dialog from an opaque-origin cross-site frame (%s)', async (_label, mode) => {
    const requested: string[] = [];
    const answered = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/page') {
        if (mode === 'strip') {
          response.end(`
            <title>Top</title>
            <iframe id="f" sandbox="allow-scripts allow-modals" src="${site.embedded}/child" width="200" height="80"></iframe>
            <script>
              window.addEventListener('message', (e) => {
                if (e.data === 'strip-sandbox') {
                  document.getElementById('f').removeAttribute('sandbox');
                  setTimeout(() => document.getElementById('f').contentWindow.postMessage('open-dialog', '*'), 400);
                }
              });
            </script>
          `);
        } else if (mode === 'csp') {
          response.end(`<title>Top</title><iframe src="${site.embedded}/child" width="200" height="80"></iframe>`);
        } else {
          response.end(`<title>Top</title><iframe sandbox="allow-scripts allow-modals x&#xA0;allow-same-origin" src="${site.embedded}/child" width="200" height="80"></iframe>`);
        }
      } else if (url === '/child') {
        if (mode === 'csp') response.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-modals');
        if (mode === 'strip') {
          response.end(`
            <script>
              new Image().src = '${site.page}/origin?' + encodeURIComponent(String(window.origin));
              window.addEventListener('message', (e) => {
                if (e.data === 'open-dialog') {
                  const ok = confirm('Opaque origin dialog');
                  new Image().src = '${site.page}/answer?' + ok;
                }
              });
              parent.postMessage('strip-sandbox', '*');
            </script>
          `);
        } else {
          response.end(`
            <script>
              new Image().src = '${site.page}/origin?' + encodeURIComponent(String(window.origin));
              setTimeout(() => {
                const ok = confirm('Opaque origin dialog');
                new Image().src = '${site.page}/answer?' + ok;
              }, 500);
            </script>
          `);
        }
      } else {
        if (url.startsWith('/answer?')) answered.resolve();
        response.writeHead(204).end();
      }
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/page' } }] };
      const tabId = openedTab(call);
      if (index === 1) return { calls: [{ id: 'w', name: 'abu-browser__wait_for', input: { tabId, condition: '{"type":"appear","locator":{"css":"#never"}}', timeout: 1500 } }] };
      if (index === 2) {
        await Promise.race([answered.promise, delay(2_000)]);
        return { calls: [{ id: 'read', name: 'abu-browser__get_dialog', input: { tabId } }] };
      }
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(requested).toContain('/origin?null');
    expect(requested).toContain('/answer?false');
    expect(requested).not.toContain('/answer?true');
    expect(JSON.parse(toolResults(run.model.calls[3])['abu-browser__get_dialog'])).toMatchObject({
      pending: false,
      last: { disposition: 'unconfirmed-dismissed' },
    });
  }, 60_000);

  it('updates a frame URL after history.pushState to a payment path and refuses its dialog', async () => {
    const requested: string[] = [];
    const paid = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/shop') {
        response.end(`
          <title>Shop</title>
          <iframe src="${site.embedded}/start" width="200" height="80"></iframe>
          <script>
            window.addEventListener('message', (e) => {
              if (e.data === 'all-done') {
                const el = document.createElement('div');
                el.id = 'done';
                document.body.appendChild(el);
              }
            });
          </script>
        `);
      } else if (url === '/start') {
        response.end(`
          <script>
            setTimeout(() => {
              history.pushState({}, '', '/checkout');
              new Image().src = '${site.page}/pushed?' + encodeURIComponent(location.pathname);
              const ok = confirm('SPA $1000 payment?');
              new Image().src = '${site.page}/spa-paid?' + ok;
              parent.postMessage('all-done', '*');
            }, 600);
          </script>
        `);
      } else {
        if (url.startsWith('/spa-paid?')) paid.resolve();
        response.writeHead(204).end();
      }
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/shop' } }] };
      const tabId = openedTab(call);
      if (index === 1) return { calls: [{ id: 'w', name: 'abu-browser__wait_for', input: { tabId, condition: '{"type":"appear","locator":{"css":"#done"}}', timeout: 8000 } }] };
      if (index === 2) return { calls: [{ id: 'ans', name: 'abu-browser__handle_dialog', input: { tabId, action: 'accept' } }] };
      if (index === 3) {
        await Promise.race([paid.promise, delay(2_000)]);
        return 'Finished.';
      }
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(requested).toContain('/pushed?%2Fcheckout');
    expect(toolResults(run.model.calls[3])['abu-browser__handle_dialog'])
      .toBe('Error: The payment page opened a dialog, which was closed. The person handles the payment themselves.');
    expect(requested).toContain('/spa-paid?false');
    expect(requested).not.toContain('/spa-paid?true');
  }, 60_000);

  it('closes a dialog from a frame nested under an intermediate payment frame so the tab stays usable', async () => {
    const ready = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      if (url === '/shop') response.end('<title>Shop</title><iframe src="/checkout" width="300" height="100"></iframe>');
      else if (url === '/checkout') response.end(`<iframe src="${site.embedded}/helper" width="250" height="80"></iframe>`);
      else if (url === '/helper') response.end(`<script>new Image().src = '${site.page}/ready'; setTimeout(() => alert('3DS check'), 250);</script>`);
      else {
        if (url === '/ready') ready.resolve();
        response.writeHead(204).end();
      }
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/shop' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await Promise.race([ready.promise, delay(4_000)]);
        await delay(600);
        return { calls: [{ id: 'read', name: 'abu-browser__get_dialog', input: { tabId } }] };
      }
      if (index === 2) return { calls: [{ id: 'ans', name: 'abu-browser__handle_dialog', input: { tabId, action: 'dismiss' } }] };
      if (index === 3) return { calls: [{ id: 'snap', name: 'abu-browser__snapshot', input: { tabId } }] };
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(toolResults(run.model.calls[3])['abu-browser__handle_dialog'])
      .toBe('Error: The payment page opened a dialog, which was closed. The person handles the payment themselves.');
    expect(JSON.parse(toolResults(run.model.calls[4])['abu-browser__snapshot'])).toMatchObject({ title: 'Shop' });
  }, 60_000);

  it('pauses for payment when keyboard focus is inside a 1x1 object element hosting a payment page', async () => {
    const requested: string[] = [];
    const ready = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/page') {
        const port = new URL(site.page).port;
        response.end(`<title>Shop</title><object data="http://www.paypal.com:${port}/smart/buttons" type="text/html" width="1" height="1"></object>`);
      } else if (url.startsWith('/smart/buttons')) {
        response.end(`
          <input id="pin" />
          <script>
            const inp = document.getElementById('pin');
            inp.addEventListener('input', () => { new Image().src = '${site.page}/typed?' + encodeURIComponent(inp.value); });
            inp.focus();
            setTimeout(() => { inp.focus(); new Image().src = '${site.page}/ready?' + (document.activeElement === inp); }, 200);
          </script>
        `);
      } else {
        if (url.startsWith('/ready?')) ready.resolve();
        response.writeHead(204).end();
      }
    });
    const waits: unknown[] = [];
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/page' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await ready.promise;
        await delay(200);
        return { calls: [{ id: 'key', name: 'abu-browser__keyboard', input: { tabId, key: '9' } }] };
      }
      return 'Finished.';
    }, params => waits.push(params.kind), allowActions, ['--host-resolver-rules=MAP www.paypal.com 127.0.0.1']);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(waits).toEqual(['payment']);
    expect(toolResults(run.model.calls[2])['abu-browser__keyboard']).toBe('Error: The person declined the browser step.');
    await delay(300);
    expect(requested.filter(url => url.startsWith('/typed?'))).toEqual([]);
  }, 60_000);

  it('refuses keyboard input when focus is inside an object element hosting a non-web document', async () => {
    const requested: string[] = [];
    const ready = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/page') {
        const innerHtml = `<input id="x"><script>const i=document.getElementById('x');i.oninput=()=>{new Image().src='${site.page}/data-typed?'+i.value};i.focus();setTimeout(()=>{i.focus();new Image().src='${site.page}/data-ready';},200);</script>`;
        response.end(`<title>Shop</title><object data="data:text/html;charset=utf-8,${encodeURIComponent(innerHtml)}" type="text/html" width="200" height="80"></object>`);
      } else {
        if (url === '/data-ready') ready.resolve();
        response.writeHead(204).end();
      }
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/page' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await ready.promise;
        await delay(200);
        return { calls: [{ id: 'key', name: 'abu-browser__keyboard', input: { tabId, key: 'z' } }] };
      }
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(toolResults(run.model.calls[2])['abu-browser__keyboard'])
      .toBe('Error: The keyboard focus is in an embedded document that is not a web page; the key was not pressed.');
    await delay(300);
    expect(requested.filter(url => url.startsWith('/data-typed?'))).toEqual([]);
  }, 60_000);

  it('names the target cross-origin frame and top site in execute_js approval detail and records the target site in external_ops', async () => {
    const ready = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      if (url === '/top') response.end(`<title>Top</title><iframe src="${site.embedded}/embed" width="200" height="80"></iframe>`);
      else if (url === '/embed') response.end(`<p id="x">secret</p><script>new Image().src = '${site.page}/ready';</script>`);
      else {
        if (url === '/ready') ready.resolve();
        response.writeHead(204).end();
      }
    });
    const config = createBrowserPermissionConfig();
    config.sites[site.page] = { ...emptyBrowserSiteRule(), script: 'allow' };
    const waits: Record<string, unknown>[] = [];
    const { attempt: askAttempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/top' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await ready.promise;
        return { calls: [{ id: 'snap', name: 'abu-browser__snapshot', input: { tabId, frameId: 'f0' } }] };
      }
      if (index === 2) {
        const snap = JSON.parse(toolResults(call)['abu-browser__snapshot']) as { frames: { frameId: string; url: string }[] };
        const embedFrame = snap.frames.find(frame => frame.url.includes('/embed'))!.frameId;
        return { calls: [{ id: 'js', name: 'abu-browser__execute_js', input: { tabId, frameId: embedFrame, code: 'location.origin' } }] };
      }
      return 'Finished.';
    }, params => waits.push(params), undefined, [], config);
    expect(await settle(askAttempt), askAttempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'suspended' } });
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({
      kind: 'approval',
      detail: { toolName: 'abu-browser__execute_js', site: site.embedded, topSite: site.page },
    });

    const ready2 = Promise.withResolvers<void>();
    const site2 = await twoSiteServer((url, response) => {
      if (url === '/top') response.end(`<title>Top</title><iframe src="${site2.embedded}/embed" width="200" height="80"></iframe>`);
      else if (url === '/embed') response.end(`<p id="x">secret</p><script>new Image().src = '${site2.page}/ready';</script>`);
      else {
        if (url === '/ready') ready2.resolve();
        response.writeHead(204).end();
      }
    });
    const config2 = createBrowserPermissionConfig();
    config2.sites[site2.page] = { ...emptyBrowserSiteRule(), script: 'allow' };
    config2.sites[site2.embedded] = { ...emptyBrowserSiteRule(), script: 'allow' };
    const { run: run2, attempt: runAttempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site2.page + '/top' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await ready2.promise;
        return { calls: [{ id: 'snap', name: 'abu-browser__snapshot', input: { tabId, frameId: 'f0' } }] };
      }
      if (index === 2) {
        const snap = JSON.parse(toolResults(call)['abu-browser__snapshot']) as { frames: { frameId: string; url: string }[] };
        const embedFrame = snap.frames.find(frame => frame.url.includes('/embed'))!.frameId;
        return { calls: [{ id: 'js', name: 'abu-browser__execute_js', input: { tabId, frameId: embedFrame, code: 'location.origin' } }] };
      }
      return 'Finished.';
    }, () => {}, undefined, [], config2);
    expect(await settle(runAttempt), runAttempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(run2.store.operations.get(toolId(runAttempt, 'js'))?.userText).toContain(`"site":"${site2.embedded}"`);
  }, 60_000);

  it('refuses execute_js in backend.send when a script:ask iframe loads after authorization without a config change', async () => {
    // The host page embeds the frame only once the authorization has judged the page, and the frame reports its document.
    const authorized = Promise.withResolvers<void>();
    const frameRan = Promise.withResolvers<void>();
    const site = await twoSiteServer(async (url, response) => {
      if (url === '/host') {
        response.end(`
          <title>Host</title>
          <script>
            fetch('/frame-gate').then(() => {
              const f = document.createElement('iframe');
              f.src = '${site.embedded}/ask-frame';
              document.body.appendChild(f);
            });
          </script>
        `);
      } else if (url === '/frame-gate') {
        await authorized.promise;
        response.writeHead(204).end();
      } else if (url === '/ask-frame') {
        response.end(`<div>ask-frame</div><script>new Image().src = '${site.page}/frame-ran';</script>`);
      } else {
        if (url === '/frame-ran') frameRan.resolve();
        response.writeHead(204).end();
      }
    });
    const config = createBrowserPermissionConfig();
    config.sites[site.page] = { ...emptyBrowserSiteRule(), browse: 'allow', script: 'allow' };
    config.sites[site.embedded] = { ...emptyBrowserSiteRule(), browse: 'allow', script: 'ask' };
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/host' } }] };
      const tabId = openedTab(call);
      if (index === 1) return { calls: [{ id: 'js-no-frame', name: 'abu-browser__execute_js', input: { tabId, code: 'document.querySelectorAll("iframe").length' } }] };
      return 'Finished.';
    }, () => {}, async request => {
      // The authorization looks up a recorded decision after it judged the page's frames.
      if (request.method === 'approvals.lookup' && request.params.toolUseId === findToolId(attempt, 'js-no-frame')) {
        authorized.resolve();
        await frameRan.promise;
        return { result: null };
      }
      return undefined;
    }, [], config);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(toolResults(run.model.calls[2])['abu-browser__execute_js'])
      .toContain('The website now requires approval for this action.');
  }, 60_000);

  it('pauses execute_js for payment when a hidden same-origin checkout frame exists, while frameId f0 still ignores a denied cross-origin iframe', async () => {
    const requested: string[] = [];
    const ready = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/home') {
        response.end(`
          <title>Home</title>
          <iframe id="pay" src="/checkout" style="display:none"></iframe>
          <iframe id="widget" src="/widget" width="100" height="40"></iframe>
        `);
      } else if (url === '/checkout') {
        response.end('<button id="pay-btn" onclick="new Image().src=\'/paid-via-hidden-frame\'">Pay</button>');
      } else if (url === '/widget') {
        response.end('<p>Widget</p><script>new Image().src = "/ready";</script>');
      } else {
        if (url === '/ready') ready.resolve();
        response.writeHead(204).end();
      }
    });
    const config = createBrowserPermissionConfig();
    config.sites[site.page] = { ...emptyBrowserSiteRule(), browse: 'allow', script: 'allow' };
    const waits: unknown[] = [];
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/home' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await ready.promise;
        return { calls: [{ id: 'snap', name: 'abu-browser__snapshot', input: { tabId, frameId: 'f0' } }] };
      }
      if (index === 2) {
        const snap = JSON.parse(toolResults(call)['abu-browser__snapshot']) as { frames: { frameId: string; url: string }[] };
        const widgetFrame = snap.frames.find(frame => frame.url.endsWith('/widget'))!.frameId;
        return { calls: [{ id: 'js-widget', name: 'abu-browser__execute_js', input: { tabId, frameId: widgetFrame,
          code: 'window.parent.document.getElementById("pay").contentDocument.getElementById("pay-btn").click(); "paid"' } }] };
      }
      if (index === 3) {
        return { calls: [{ id: 'js-f0', name: 'abu-browser__execute_js', input: { tabId, frameId: 'f0', code: '"top"' } }] };
      }
      return 'Finished.';
    }, params => waits.push(params.kind), undefined, [], config);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(waits).toEqual(['payment']);
    expect(toolResults(run.model.calls[3])['abu-browser__execute_js']).toBe('Error: The person declined the browser step.');
    expect(requested).not.toContain('/paid-via-hidden-frame');

    const ready2 = Promise.withResolvers<void>();
    const site2 = await twoSiteServer((url, response) => {
      if (url === '/home') response.end(`<title>Home</title><iframe src="${site2.embedded}/widget" width="100" height="40"></iframe>`);
      else if (url === '/widget') response.end(`<p>Embed</p><script>new Image().src = '${site2.page}/ready';</script>`);
      else {
        if (url === '/ready') ready2.resolve();
        response.writeHead(204).end();
      }
    });
    const config2 = createBrowserPermissionConfig();
    config2.sites[site2.page] = { ...emptyBrowserSiteRule(), browse: 'allow', script: 'allow' };
    config2.sites[site2.embedded] = { ...emptyBrowserSiteRule(), browse: 'allow', script: 'deny' };
    const { run: run2, attempt: attempt2 } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site2.page + '/home' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await ready2.promise;
        return { calls: [{ id: 'with-f0', name: 'abu-browser__execute_js', input: { tabId, frameId: 'f0', code: '"ran-with-f0"' } }] };
      }
      return 'Finished.';
    }, () => {}, undefined, [], config2);
    expect(await settle(attempt2), attempt2.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(toolResults(run2.model.calls[2])['abu-browser__execute_js']).toBe('ran-with-f0');
  }, 60_000);

  it('refuses execute_js when the top document navigates same-origin during approval', async () => {
    const docAReady = Promise.withResolvers<void>();
    const releaseNav = Promise.withResolvers<void>();
    const navigated = Promise.withResolvers<void>();
    const site = await twoSiteServer(async (url, response) => {
      if (url === '/doc-a') {
        response.end('<title>Doc A</title><script>fetch("/nav-gate").then(() => { location.href = "/admin-settings"; }); new Image().src = "/doc-a-ready";</script>');
      } else if (url === '/doc-a-ready') {
        docAReady.resolve();
        response.writeHead(204).end();
      } else if (url === '/nav-gate') {
        await releaseNav.promise;
        response.writeHead(204).end();
      } else if (url === '/admin-settings') {
        response.end('<title>Admin</title><div id="secret">admin-token-123</div><script>new Image().src = "/admin-ready";</script>');
      } else if (url === '/admin-ready') {
        navigated.resolve();
        response.writeHead(204).end();
      } else response.writeHead(204).end();
    });
    const config = createBrowserPermissionConfig();
    config.sites[site.page] = { ...emptyBrowserSiteRule(), browse: 'allow', script: 'ask' };
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/doc-a' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await docAReady.promise;
        return { calls: [{ id: 'js', name: 'abu-browser__execute_js', input: { tabId, frameId: 'f0',
          code: 'location.pathname + ":" + (document.getElementById("secret")?.textContent || "")' } }] };
      }
      return 'Finished.';
    }, () => {}, async request => {
      if (request.method === 'approvals.lookup' && String(request.params.toolUseId).includes(':')) {
        releaseNav.resolve();
        await navigated.promise;
        return { result: { decision: 'allow' } };
      }
      return undefined;
    }, [], config);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    const jsResult = toolResults(run.model.calls[2])['abu-browser__execute_js'];
    expect(jsResult).toContain('The page changed before the action was sent; the action did not run.');
    expect(jsResult).not.toContain('admin-token-123');
  }, 60_000);

  it.each([
    ['before-call-cross-origin-wait-detail', true, true],
    ['before-call-cross-origin', true, false],
    ['before-call-same-origin', false, false],
    ['before-approval-created', false, false],
    ['after-approval-before-dispatch', false, false],
    ['after-approval-before-cdp-evaluate', false, false],
  ] as const)('handles execute_js across deterministic top-document navigation timing (%s)', async (timing, crossOrigin, suspendForApproval) => {
    const docAReady = Promise.withResolvers<void>();
    const releaseNav = Promise.withResolvers<void>();
    const navigated = Promise.withResolvers<void>();
    let scriptRanOnAdmin = false;
    const site = await twoSiteServer(async (url, response) => {
      const destOrigin = crossOrigin ? site.embedded : site.page;
      if (url === '/doc-a') {
        response.end(`<title>Doc A</title><script>fetch("/nav-gate").then(() => { location.href = "${destOrigin}/admin-settings"; }); new Image().src = "/doc-a-ready";</script>`);
      } else if (url === '/doc-a-ready') {
        docAReady.resolve();
        response.writeHead(204).end();
      } else if (url === '/nav-gate') {
        await releaseNav.promise;
        response.writeHead(204).end();
      } else if (url === '/admin-settings') {
        response.end(`<title>Admin</title><div id="secret">admin-token-123</div><script>new Image().src = "${site.page}/admin-ready";</script>`);
      } else if (url === '/admin-ready') {
        navigated.resolve();
        response.writeHead(204).end();
      } else if (url === '/admin-script-ran') {
        scriptRanOnAdmin = true;
        response.writeHead(204).end();
      } else response.writeHead(204).end();
    });
    const destOrigin = crossOrigin ? site.embedded : site.page;
    const config = createBrowserPermissionConfig();
    config.sites[site.page] = { ...emptyBrowserSiteRule(), browse: 'allow', script: 'ask' };
    config.sites[site.embedded] = { ...emptyBrowserSiteRule(), browse: 'allow', script: 'ask' };
    const code = `void (new Image().src = "${site.page}/admin-script-ran"); location.pathname + ":" + (document.getElementById("secret")?.textContent || "")`;
    let tabIdForDigest = 1;
    const approvalSites: string[] = [];
    const waits: Record<string, unknown>[] = [];
    const observer: BrowserCdpObserver | undefined = timing === 'after-approval-before-cdp-evaluate'
      ? {
          onBrowserMessage() {},
          onNextRead() {},
          hold(message) {
            if (message.method === 'Runtime.evaluate' && String(message.params?.expression ?? '').includes('/admin-script-ran')) {
              releaseNav.resolve();
              return navigated.promise;
            }
            return undefined;
          },
        }
      : undefined;

    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/doc-a' } }] };
      const tabId = openedTab(call);
      tabIdForDigest = tabId;
      if (index === 1) {
        await docAReady.promise;
        if (timing.startsWith('before-call')) {
          releaseNav.resolve();
          await navigated.promise;
        }
        return { calls: [{ id: 'js', name: 'abu-browser__execute_js', input: { tabId, code } }] };
      }
      return 'Finished.';
    }, params => waits.push(params), async request => {
      if (request.method === 'approvals.lookup' && request.params.toolUseId === findToolId(attempt, 'js')) {
        if (timing === 'before-approval-created') {
          releaseNav.resolve();
          await navigated.promise;
        }
        return { result: null };
      }
      if (request.method === 'approvals.lookup' && String(request.params.toolUseId).startsWith(findToolId(attempt, 'js') + ':')) {
        if (suspendForApproval) return { result: null };
        const digestFor = (candidate: string) => toolId(attempt, 'js') + ':' + externalInputDigest({
          name: 'abu-browser__execute_js',
          input: { tabId: tabIdForDigest, code },
          origin: candidate,
          targetOrigin: candidate,
          origins: { f0: candidate },
          files: [],
        });
        if (request.params.toolUseId === digestFor(site.embedded)) approvalSites.push(site.embedded);
        else if (request.params.toolUseId === digestFor(site.page)) approvalSites.push(site.page);
        else approvalSites.push('unknown');
        return { result: { decision: 'allow' } };
      }
      if (timing === 'after-approval-before-dispatch' && request.method === 'ops.begin' && request.params.toolName === 'abu-browser__execute_js') {
        releaseNav.resolve();
        await navigated.promise;
      }
      return undefined;
    }, [], config, observer);

    if (suspendForApproval) {
      expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'suspended' } });
      expect(waits).toEqual([
        expect.objectContaining({
          kind: 'approval',
          detail: expect.objectContaining({ toolName: 'abu-browser__execute_js', site: destOrigin }),
        }),
      ]);
      expect(scriptRanOnAdmin).toBe(false);
      return;
    }

    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(waits).toEqual([]);
    const jsResult = toolResults(run.model.calls[2])['abu-browser__execute_js'];
    if (timing.startsWith('before-call')) {
      expect(approvalSites).toEqual([destOrigin]);
      expect(jsResult).toBe('/admin-settings:admin-token-123');
    } else if (timing === 'before-approval-created') {
      expect(approvalSites).toEqual([]);
      expect(jsResult).toContain('The page changed before the action was sent; the action did not run.');
      expect(jsResult).not.toContain('admin-token-123');
      expect(scriptRanOnAdmin).toBe(false);
    } else {
      expect(approvalSites).toEqual([site.page]);
      expect(jsResult).toContain('The page changed before the action was sent; the action did not run.');
      expect(jsResult).not.toContain('admin-token-123');
      expect(scriptRanOnAdmin).toBe(false);
    }
  }, 60_000);

  it.each([
    ['cross-origin interstitial', '/interstitial', true] as const,
    ['cross-origin payment page', '/checkout', true] as const,
    ['same-origin payment page', '/checkout', false] as const,
  ])('does not follow download across navigation to a %s and cancels its download', async (_label, destPath, crossOrigin) => {
    // The receipt is never finished: the browser cancelling the download closes its connection.
    const receiptCancelled = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      const targetOrigin = crossOrigin ? site.embedded : site.page;
      if (url === '/start') {
        response.end(`<title>Site A</title><a id="go" href="${targetOrigin}${destPath}">Download</a>`);
      } else if (url === '/interstitial' || url === '/checkout') {
        response.end('<title>Next</title><script>setTimeout(() => { location.href = "/receipt.txt"; }, 100);</script>');
      } else if (url === '/receipt.txt') {
        // A type the browser does not sniff starts the download with the first bytes.
        response.setHeader('content-type', 'application/octet-stream');
        response.setHeader('content-disposition', 'attachment; filename="receipt.txt"');
        response.once('close', () => receiptCancelled.resolve());
        response.write('RECEIPT_'.repeat(512));
      } else response.writeHead(204).end();
    });
    const config = createBrowserPermissionConfig();
    config.sites[site.page] = { ...emptyBrowserSiteRule(), browse: 'allow' };
    config.sites[site.embedded] = { ...emptyBrowserSiteRule(), browse: 'allow' };
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/start' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        return { calls: [{ id: 'dl', name: 'abu-browser__download', input: { tabId, action: 'click', locator: '{"css":"#go"}', timeoutMs: 8000 } }] };
      }
      if (index === 2) {
        await receiptCancelled.promise;
        return { calls: [{ id: 'files', name: 'abu-browser__get_downloads', input: {} }] };
      }
      return 'Finished.';
    }, () => {}, allowActions, [], config);
    const downloadFolder = path.join(run.root, 'env', 'workspace', 'downloads');
    await fs.mkdir(downloadFolder);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    const dlResult = JSON.parse(toolResults(run.model.calls[2])['abu-browser__download']) as { started: boolean; message: string };
    expect(dlResult.started).toBe(false);
    expect(dlResult.message).toMatch(/another website|payment page/);
    const listed = JSON.parse(toolResults(run.model.calls[3])['abu-browser__get_downloads']) as { filename: string; state: string }[];
    expect(listed.map(file => [file.filename, file.state])).toEqual([['receipt.txt', 'cancelled']]);
    expect(await fs.readdir(downloadFolder)).toEqual([]);
  }, 60_000);

  it.each([
    ['5 sequential alerts', 'for (let i = 0; i < 5; i++) alert("loop-" + i);'] as const,
    ['infinite alert loop', 'while (true) alert("inf");'] as const,
    // Between two alerts the frame's script waits for an answer the server gives 300 ms later, still running.
    ['3 alerts with a running pause between them', 'for (let i = 0; i < 3; i++) { alert("slow-" + i); '
      + 'const wait = new XMLHttpRequest(); wait.open("GET", "/slow", false); wait.send(); }'] as const,
  ])('completes a run cleanly when a cross-site frame opens %s at close', async (_label, script) => {
    const site = await twoSiteServer(async (url, response) => {
      if (url === '/loop') response.end(`<title>Loop</title><iframe src="${site.embedded}/child" width="200" height="80"></iframe>`);
      else if (url === '/child') response.end(`<script>setTimeout(() => { ${script} }, 200);</script>`);
      else if (url === '/slow') {
        await delay(300);
        response.writeHead(204).end();
      } else response.writeHead(204).end();
    });
    const { attempt } = await chromiumWorker(async (_call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/loop' } }] };
      await delay(600);
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
  }, 60_000);

  it('ends the run with the browser\'s refusal to disable scripts while a cross-site frame keeps opening alerts at close', async () => {
    const site = await twoSiteServer((url, response) => {
      if (url === '/loop') response.end(`<title>Loop</title><iframe src="${site.embedded}/child" width="200" height="80"></iframe>`);
      else if (url === '/child') response.end('<script>setTimeout(() => { while (true) alert("inf"); }, 200);</script>');
      else response.writeHead(204).end();
    });
    // The browser refuses the command at once, while the alerts are still being closed.
    let refused = 0;
    const observer = {
      onBrowserMessage() {},
      onNextRead() {},
      rewrite(message: BrowserCdpMessage) {
        if (message.method !== 'Emulation.setScriptExecutionDisabled') return undefined;
        refused++;
        return { ...message, params: { value: 'not a boolean' } };
      },
    };
    const { attempt } = await chromiumWorker(async (_call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/loop' } }] };
      await delay(600);
      return 'Finished.';
    }, () => {}, allowActions, [], createBrowserPermissionConfig(), observer);
    const { code, settled } = await settle(attempt);
    expect({ code, stopReason: settled?.stopReason }, attempt.stderr()).toEqual({ code: 0, stopReason: 'error' });
    expect(settled?.error).toBe('Open browser dialogs could not be closed');
    expect(attempt.stderr()).toContain('Protocol error (Emulation.setScriptExecutionDisabled)');
    expect(refused).toBeGreaterThan(0);
  }, 60_000);

  it('completes a run cleanly when wait_for is still active on a pending dialog at close', async () => {
    const site = await twoSiteServer((url, response) => {
      if (url === '/page') response.end(`<title>Shop</title><iframe src="${site.embedded}/child" width="200" height="80"></iframe>`);
      else if (url === '/child') response.end('<script>setTimeout(() => alert("Stuck dialog"), 400);</script>');
      else response.writeHead(204).end();
    });
    const { attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/page' } }] };
      const tabId = openedTab(call);
      if (index === 1) return { calls: [{ id: 'w', name: 'abu-browser__wait_for', input: { tabId, condition: '{"type":"appear","locator":{"css":"#never"}}', timeout: 5000 } }] };
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
  }, 60_000);

  it('refuses keyboard when a same-origin navigation commits after approval before Input.dispatchKeyEvent', async () => {
    const docAReady = Promise.withResolvers<void>();
    const releaseNav = Promise.withResolvers<void>();
    const frameDelivered = Promise.withResolvers<void>();
    let sawConfirmNavigated = false;
    let keyReachedNewPage = false;
    const site = await twoSiteServer(async (url, response) => {
      if (url === '/doc-a') {
        response.end('<title>Doc A</title><button id="ok" autofocus>OK</button>'
          + '<script>document.getElementById("ok").focus(); fetch("/nav-gate").then(() => { location.href = "/confirm-delete"; }); new Image().src = "/doc-a-ready";</script>');
      } else if (url === '/doc-a-ready') {
        docAReady.resolve();
        response.writeHead(204).end();
      } else if (url === '/nav-gate') {
        await releaseNav.promise;
        response.writeHead(204).end();
      } else if (url === '/confirm-delete') {
        response.end('<title>Confirm</title><button id="del" autofocus>Delete</button>'
          + '<script>document.getElementById("del").focus(); window.addEventListener("keydown", () => { new Image().src = "/deleted"; });</script>');
      } else if (url === '/deleted') {
        keyReachedNewPage = true;
        response.writeHead(204).end();
      } else response.writeHead(204).end();
    });
    const config = createBrowserPermissionConfig();
    config.sites[site.page] = { ...emptyBrowserSiteRule(), browse: 'ask' };
    let dispatched = false;
    let focusDescribeCount = 0;
    let holdNextRelease = false;
    const observer: BrowserCdpObserver = {
      onBrowserMessage(message) {
        if (message.method === 'Page.frameNavigated' && String((message.params?.frame as { url?: string } | undefined)?.url ?? '').endsWith('/confirm-delete')) {
          sawConfirmNavigated = true;
        }
      },
      onNextRead() {
        if (sawConfirmNavigated) frameDelivered.resolve();
      },
      hold(message) {
        if (dispatched && message.method === 'DOM.describeNode' && message.params?.depth === 1) {
          focusDescribeCount++;
          if (focusDescribeCount === 3) holdNextRelease = true;
        }
        if (holdNextRelease && message.method === 'Runtime.releaseObject') {
          holdNextRelease = false;
          releaseNav.resolve();
          return frameDelivered.promise;
        }
        return undefined;
      },
    };
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/doc-a' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await docAReady.promise;
        return { calls: [{ id: 'kbd', name: 'abu-browser__keyboard', input: { tabId, key: 'Enter' } }] };
      }
      return 'Finished.';
    }, () => {}, async request => {
      if (request.method === 'approvals.lookup') {
        if (!String(request.params.toolUseId).includes(':')) return { result: null };
        return { result: { decision: 'allow' } };
      }
      if (request.method === 'ops.begin' && request.params.toolName === 'abu-browser__keyboard') {
        dispatched = true;
      }
      return undefined;
    }, [], config, observer);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(toolResults(run.model.calls[2])['abu-browser__keyboard'])
      .toContain('The page changed before the action was sent; the action did not run.');
    expect(keyReachedNewPage).toBe(false);
  }, 60_000);

  it('refuses a reload carrying a URL when a new document at that URL arrives during approval', async () => {
    const release = Promise.withResolvers<void>();
    const replaced = Promise.withResolvers<void>();
    let loads = 0;
    const site = await twoSiteServer(async (url, response) => {
      if (url === '/report') {
        response.setHeader('Cache-Control', 'no-store');
        loads++;
        response.end(loads === 1
          ? '<title>Original</title><script>fetch("/release").then(() => location.reload())</script>'
          : '<title>Replacement</title><script>fetch("/replaced")</script>');
      } else {
        if (url === '/release') await release.promise;
        if (url === '/replaced') replaced.resolve();
        response.writeHead(204).end();
      }
    });
    const url = site.page + '/report';
    const config = createBrowserPermissionConfig();
    config.sites[site.page] = { ...emptyBrowserSiteRule(), browse: 'ask' };
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url } }] };
      if (index === 1) return { calls: [{ id: 'reload', name: 'abu-browser__navigate', input: { tabId: openedTab(call), action: 'reload', url } }] };
      return 'Finished.';
    }, () => {}, async request => {
      if (request.method === 'approvals.lookup' && String(request.params.toolUseId).startsWith(findToolId(attempt, 'reload') + ':')) {
        // Allow the page's own reload while the tool is waiting, then restore its approval policy.
        await setBrowseApproval(attempt, 2);
        release.resolve();
        await replaced.promise;
        await setBrowseApproval(attempt, 3, site.page);
      }
      return allowActions(request);
    }, [], config);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(toolResults(run.model.calls[2])['abu-browser__navigate']).toContain('The page changed before the action was sent');
    expect(loads).toBe(2);
  });

  it.each([
    'default', 'fresh document', 'same document',
  ] as const)('navigates to each checked Chromium history entry with a single lookup before dispatch (%s)', async mode => {
    const site = await twoSiteServer((url, response) => {
      response.end(`<title>${url}</title>`);
    });
    const second = mode === 'same document' ? '/first#section' : '/second';
    const args = mode === 'fresh document' ? ['--disable-back-forward-cache'] : [];
    const trace = debuglog('abu-history');
    type Traversal = { action: string; commands: string[]; events: string[]; sessionId?: string };
    const traversals: Traversal[] = ['back', 'forward'].map(action => ({ action, commands: [], events: [] }));
    let recording: Traversal | undefined;
    const observer: BrowserCdpObserver = {
      onBrowserMessage({ sessionId, method, params }) {
        if (!recording?.sessionId) return;
        // Playwright enables lifecycle events on its own session. Count commits on the dispatch session only.
        if (method === 'Page.lifecycleEvent') {
          trace('%s %s %s %s', mode, recording.action, method, params?.name);
          return;
        }
        if (sessionId !== recording.sessionId || !method || !['Page.frameStartedNavigating', 'Page.frameNavigated',
          'Page.navigatedWithinDocument', 'Page.domContentEventFired'].includes(method)) return;
        const event = method === 'Page.frameNavigated' ? method + '.' + params?.type : method;
        recording.events.push(event);
        trace('%s %s %s %s', mode, recording.action, event, params?.navigationType ?? '');
      },
      onNextRead() {},
      hold(message) {
        if (recording && message.method === 'Page.getNavigationHistory' && !recording.sessionId) {
          recording.commands.push(message.method);
        }
        if (recording && message.method === 'Page.navigateToHistoryEntry') {
          recording.commands.push(message.method);
          recording.sessionId = message.sessionId;
        }
        return undefined;
      },
    };
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/first' } }] };
      const tabId = openedTab(call);
      if (index === 1) return { calls: [{ id: 'next', name: 'abu-browser__navigate', input: { tabId, url: site.page + second } }] };
      if (index === 2 || index === 3) {
        recording = traversals[index - 2];
        const { action } = recording;
        return { calls: [{ id: action, name: 'abu-browser__navigate', input: { tabId, action, url: site.page + '/unused' } }] };
      }
      return 'Finished.';
    }, () => {}, allowActions, args, createBrowserPermissionConfig(), observer);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    for (const [index, path] of ['/first', second].entries()) {
      const { commands, events } = traversals[index];
      expect(commands).toEqual(['Page.getNavigationHistory', 'Page.navigateToHistoryEntry']);
      if (mode === 'same document') {
        expect(events).toContain('Page.navigatedWithinDocument');
      } else if (mode === 'default' && events.includes('Page.frameNavigated.BackForwardCacheRestore')) {
        expect(events).not.toContain('Page.domContentEventFired');
      } else {
        expect(events).toContain('Page.frameNavigated.Navigation');
        expect(events).toContain('Page.domContentEventFired');
      }
      const title = mode === 'same document' ? '/first' : path;
      expect(JSON.parse(toolResults(run.model.calls[index + 3])['abu-browser__navigate'])).toMatchObject({ url: site.page + path, title });
    }
  }, 20_000);

  it('refuses history navigate and close_tab when the top document navigates across origins during scan or approval', async () => {
    const startReady = Promise.withResolvers<void>();
    const releaseScanNav = Promise.withResolvers<void>();
    const nextDelivered = Promise.withResolvers<void>();
    const nextReady = Promise.withResolvers<void>();
    const releaseApproveNav = Promise.withResolvers<void>();
    const afterDelivered = Promise.withResolvers<void>();
    const afterReady = Promise.withResolvers<void>();
    let sawNext = false;
    let sawAfter = false;
    let afterHits = 0;
    const site = await twoSiteServer(async (url, response) => {
      if (url === '/start') {
        response.end(`<title>Start</title><script>fetch("/scan-gate").then(() => { location.href = "${site.embedded}/next"; }); new Image().src = "/start-ready";</script>`);
      } else if (url === '/start-ready') {
        startReady.resolve();
        response.writeHead(204).end();
      } else if (url === '/scan-gate') {
        await releaseScanNav.promise;
        response.writeHead(204).end();
      } else if (url === '/next') {
        response.end(`<title>Next</title><script>fetch("${site.embedded}/approve-gate").then(() => { location.href = "${site.page}/after"; });</script>`);
      } else if (url === '/approve-gate') {
        nextReady.resolve();
        await releaseApproveNav.promise;
        response.writeHead(204).end();
      } else if (url === '/after') {
        afterHits++;
        response.end('<title>After</title><script>new Image().src = "/after-ready";</script>');
      } else if (url === '/after-ready') {
        afterReady.resolve();
        response.writeHead(204).end();
      } else response.writeHead(204).end();
    });
    const config = createBrowserPermissionConfig();
    config.sites[site.page] = { ...emptyBrowserSiteRule(), browse: 'ask' };
    const observer: BrowserCdpObserver = {
      onBrowserMessage(message) {
        const navUrl = String((message.params?.frame as { url?: string } | undefined)?.url ?? '');
        if (message.method === 'Page.frameNavigated' && navUrl.endsWith('/next')) sawNext = true;
        if (message.method === 'Page.frameNavigated' && navUrl.endsWith('/after')) sawAfter = true;
      },
      onNextRead() {
        if (sawNext) nextDelivered.resolve();
        if (sawAfter) afterDelivered.resolve();
      },
    };
    const waits: unknown[] = [];
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/start' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await startReady.promise;
        return { calls: [{ id: 'close-scan', name: 'abu-browser__close_tab', input: { tabId } }] };
      }
      if (index === 2) {
        // Ask for the current page only. A page-initiated navigation has no tool approval of its own.
        await setBrowseApproval(attempt, 2, site.embedded);
        return { calls: [{ id: 'reload-approve', name: 'abu-browser__navigate', input: { tabId, action: 'reload' } }] };
      }
      return 'Finished.';
    }, params => waits.push(params), async request => {
      if (request.method === 'approvals.lookup') {
        const id = String(request.params.toolUseId);
        if (id === findToolId(attempt, 'close-scan')) {
          releaseScanNav.resolve();
          // A CDP read queues events. The new document's request also waits for the worker to handle Fetch.
          await Promise.all([nextDelivered.promise, nextReady.promise]);
          return { result: null };
        }
        if (id === findToolId(attempt, 'reload-approve')) return { result: null };
        if (id.startsWith(findToolId(attempt, 'reload-approve') + ':')) {
          releaseApproveNav.resolve();
          await Promise.all([afterDelivered.promise, afterReady.promise]);
          return { result: { decision: 'allow' } };
        }
        if (id.includes(':')) return { result: { decision: 'allow' } };
      }
      return undefined;
    }, [], config, observer);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(waits).toEqual([]);
    const lookups = requestsOf(attempt, 'approvals.lookup').map(request => String(request.toolUseId));
    expect(lookups.filter(id => id.startsWith(toolId(attempt, 'close-scan') + ':'))).toHaveLength(0);
    expect(lookups.filter(id => id.startsWith(toolId(attempt, 'reload-approve') + ':'))).toHaveLength(1);
    expect(sawNext && sawAfter).toBe(true);
    expect(toolResults(run.model.calls[2])['abu-browser__close_tab'])
      .toContain('The page changed before the action was sent; the action did not run.');
    expect(toolResults(run.model.calls[3])['abu-browser__navigate'])
      .toContain('The page changed before the action was sent; the action did not run.');
    expect(afterHits).toBe(1);
  }, 60_000);

  it('refuses keyboard without frameId when the focused child frame navigates same-origin during approval', async () => {
    const widgetReady = Promise.withResolvers<void>();
    let widgetFocused = false;
    const releaseChildNav = Promise.withResolvers<void>();
    const childDelivered = Promise.withResolvers<void>();
    const childReady = Promise.withResolvers<void>();
    let sawWidget2 = false;
    let keyReachedWidget2 = false;
    const dispatched: string[] = [];
    const site = await twoSiteServer(async (url, response) => {
      if (url === '/host') {
        response.end('<title>Host</title><iframe id="child" src="/widget-1" width="240" height="80"></iframe>');
      } else if (url === '/widget-1') {
        response.end('<input id="field" autofocus><script>const field = document.getElementById("field"); window.focus(); field.focus(); '
          + 'fetch("/child-gate").then(() => { location.href = "/widget-2"; }); '
          + 'new Image().src = "/widget-ready?" + (document.activeElement === field && parent.document.activeElement === frameElement);</script>');
      } else if (url.startsWith('/widget-ready?')) {
        widgetFocused = url === '/widget-ready?true';
        widgetReady.resolve();
        response.writeHead(204).end();
      } else if (url === '/child-gate') {
        await releaseChildNav.promise;
        response.writeHead(204).end();
      } else if (url === '/widget-2') {
        response.end('<input id="field2" autofocus><script>window.addEventListener("keydown", () => { new Image().src = "/child-key"; });'
          + 'new Image().src = "/child-ready";</script>');
      } else if (url === '/child-ready') {
        childReady.resolve();
        response.writeHead(204).end();
      } else if (url === '/child-key') {
        keyReachedWidget2 = true;
        response.writeHead(204).end();
      } else response.writeHead(204).end();
    });
    const observer: BrowserCdpObserver = {
      onBrowserMessage(message) {
        const navUrl = String((message.params?.frame as { url?: string } | undefined)?.url ?? '');
        if (message.method === 'Page.frameNavigated' && navUrl.endsWith('/widget-2')) sawWidget2 = true;
      },
      onNextRead() {
        if (sawWidget2) childDelivered.resolve();
      },
      hold(message) {
        if (message.method === 'Input.dispatchKeyEvent') dispatched.push(message.method);
        return undefined;
      },
    };
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/host' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await widgetReady.promise;
        // The initial iframe load needs browse access before the keyboard action asks for approval.
        await setBrowseApproval(attempt, 2, site.page);
        return { calls: [{ id: 'kbd-child', name: 'abu-browser__keyboard', input: { tabId, key: 'Enter' } }] };
      }
      return 'Finished.';
    }, () => {}, async request => {
      if (request.method === 'approvals.lookup') {
        const id = String(request.params.toolUseId);
        if (id === findToolId(attempt, 'kbd-child')) return { result: null };
        if (id.startsWith(findToolId(attempt, 'kbd-child') + ':')) {
          // Permit the child to navigate on its own, then restore the keyboard action's original policy.
          await setBrowseApproval(attempt, 3);
          releaseChildNav.resolve();
          await Promise.all([childDelivered.promise, childReady.promise]);
          await setBrowseApproval(attempt, 4, site.page);
          return { result: { decision: 'allow' } };
        }
        if (id.includes(':')) return { result: { decision: 'allow' } };
      }
      return undefined;
    }, [], createBrowserPermissionConfig(), observer);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(widgetFocused).toBe(true);
    expect(sawWidget2).toBe(true);
    expect(dispatched).toEqual([]);
    expect(toolResults(run.model.calls[2])['abu-browser__keyboard'])
      .toContain('The page changed before the action was sent; the action did not run.');
    expect(keyReachedWidget2).toBe(false);
  }, 60_000);

  it('runs execute_js in a named normal frame on a page that also embeds a sandboxed frame', async () => {
    const frameReady = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      if (url === '/page') {
        response.end('<title>Main</title><p id="msg">top text</p>'
          + '<iframe sandbox="allow-scripts" srcdoc="<p>sandbox</p>"></iframe>'
          + '<iframe id="normal" src="/widget"></iframe>');
      } else if (url === '/widget') {
        response.end('<title>Widget</title><p id="msg">hello from frame</p><script>new Image().src = "/frame-ready";</script>');
      } else {
        if (url === '/frame-ready') frameReady.resolve();
        response.writeHead(204).end();
      }
    });
    let normalFrameId: string | undefined;
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/page' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await frameReady.promise;
        return { calls: [{ id: 'look', name: 'abu-browser__snapshot', input: { tabId, frameId: 'f0' } }] };
      }
      if (index === 2) {
        const snapshot = JSON.parse(toolResults(call)['abu-browser__snapshot']) as { frames: { frameId: string; url: string }[] };
        normalFrameId = snapshot.frames.find(frame => frame.url.endsWith('/widget'))?.frameId;
        return { calls: [{ id: 'run', name: 'abu-browser__execute_js', input: { tabId, frameId: normalFrameId, code: 'document.getElementById("msg").textContent' } }] };
      }
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(normalFrameId).toMatch(/^f\d+$/);
    expect(toolResults(run.model.calls[3])['abu-browser__execute_js']).toBe('hello from frame');
  }, 60_000);

  it.each([
    ['a shop page that loads Stripe.js, which adds its hidden metrics frame', 'js.stripe.com',
      (port: number) => `<script src="http://js.stripe.com:${port}/v3/"></script>`, []],
    ['a product page that shows a PayPal button frame', 'www.paypal.com',
      (port: number) => `<iframe src="http://www.paypal.com:${port}/smart/buttons?style.layout=horizontal" width="200" height="45" title="PayPal"></iframe>`,
      ['payment']],
    ['the same product page without a payment provider', '', () => '', []],
  ] as const)('reads %s and pauses its add-to-cart click only for a payment the page shows', async (_name, host, embed, paused) => {
    const requested: string[] = [];
    const ready = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      const port = new URL(site.page).port;
      if (url === '/product') {
        response.end(`<title>Mug</title><h1>Blue mug</h1><button id="add" onclick="new Image().src = '/added'">Add to cart</button>${embed(Number(port))}`
          + (host ? '' : '<img src="/frame-ready">'));
      } else if (url === '/v3/') {
        response.setHeader('content-type', 'text/javascript');
        // What Stripe.js does on every page that loads it: a hidden frame of js.stripe.com.
        response.end(`const f = document.createElement('iframe'); f.name = '__privateStripeMetricsController0000'; f.src = 'http://js.stripe.com:${port}/v3/m-outer-3437aaddcdf6922d623e172c2d6f9278.html';`
          + 'f.setAttribute("aria-hidden", "true"); f.tabIndex = -1; f.style.cssText = "border:none;margin:0;padding:0;width:1px;min-width:100%;overflow:hidden;display:block;visibility:hidden;position:fixed;height:1px;pointer-events:none;user-select:none";'
          + 'f.onload = () => { new Image().src = "/frame-ready"; }; document.body.appendChild(f);');
      } else if (url.startsWith('/v3/m-outer')) response.end('<!doctype html><title>m</title>');
      else if (url.startsWith('/smart/buttons')) response.end(`<button>PayPal</button><img src="http://127.0.0.1:${port}/frame-ready">`);
      else {
        if (url === '/frame-ready') ready.resolve();
        response.writeHead(204).end();
      }
    });
    const waits: unknown[] = [];
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/product' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await ready.promise;
        return { calls: [{ id: 'read', name: 'abu-browser__extract_text', input: { tabId } }] };
      }
      if (index === 2) return { calls: [{ id: 'look', name: 'abu-browser__snapshot', input: { tabId } }] };
      if (index === 3) return { calls: [{ id: 'add', name: 'abu-browser__click', input: { tabId, locator: '{"css":"#add"}', frameId: 'f0' } }] };
      return 'Finished.';
    }, params => waits.push(params.kind), allowActions, host ? [`--host-resolver-rules=MAP ${host} 127.0.0.1`] : []);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(waits).toEqual(paused);
    expect(JSON.parse(toolResults(run.model.calls[1])['abu-browser__create_tab'])).toMatchObject({ title: 'Mug' });
    expect(toolResults(run.model.calls[2])['abu-browser__extract_text']).toContain('Blue mug');
    expect(toolResults(run.model.calls[3])['abu-browser__snapshot']).toContain('Add to cart');
    expect(requested.filter(url => url === '/added')).toHaveLength(paused.length ? 0 : 1);
  }, 60_000);

  it.each([
    ['fully transparent', 'opacity:0;width:200px;height:45px'],
    ['one pixel large', 'width:1px;height:1px;border:0'],
  ] as const)('pauses for payment a key press of the model while a %s payment frame holds the focus, which receives no key', async (_case, style) => {
    const requested: string[] = [];
    const focused = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      const port = new URL(site.page).port;
      if (url === '/shop') {
        response.end(`<title>Shop</title><h1>Mug</h1><button id="add">Add to cart</button><iframe id="p" src="http://www.paypal.com:${port}/smart/buttons" style="${style}"></iframe>`
          + '<script>p.onload = () => { p.focus(); setTimeout(() => { new Image().src = "/focused?" + (document.activeElement === p); }, 200); };</script>');
      } else if (url.startsWith('/smart/buttons')) {
        response.end(`<button>Pay now</button><script>document.addEventListener('keydown', event => { new Image().src = 'http://127.0.0.1:${port}/frame-key?' + event.key; });</script>`);
      } else {
        if (url === '/focused?true') focused.resolve();
        response.writeHead(204).end();
      }
    });
    const waits: unknown[] = [];
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/shop' } }] };
      if (index === 1) {
        await focused.promise;
        return { calls: [{ id: 'key', name: 'abu-browser__keyboard', input: { tabId: openedTab(call), key: 'Enter' } }] };
      }
      return 'Finished.';
    }, params => waits.push(params.kind), allowActions, ['--host-resolver-rules=MAP www.paypal.com 127.0.0.1']);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(toolResults(run.model.calls[2])['abu-browser__keyboard']).toBe('Error: The person declined the browser step.');
    expect(waits).toEqual(['payment']);
    await delay(500);
    expect(requested.filter(url => url.startsWith('/frame-key'))).toEqual([]);
  }, 60_000);

  it('sends no key release into a payment frame the page focuses when the key goes down', async () => {
    const requested: string[] = [];
    const focused = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      const port = new URL(site.page).port;
      if (url === '/shop') {
        response.end(`<title>Shop</title><input id="q"><iframe id="p" src="http://www.paypal.com:${port}/smart/buttons" style="width:1px;height:1px;border:0"></iframe>`
          + '<script>q.onkeydown = event => { new Image().src = "/top-key?" + event.key; p.focus(); };'
          + ' p.onload = () => { q.focus(); new Image().src = "/focused?" + (document.activeElement === q); };</script>');
      } else if (url.startsWith('/smart/buttons')) {
        response.end(`<script>document.addEventListener('keyup', event => { new Image().src = 'http://127.0.0.1:${port}/frame-keyup?' + event.key; });</script>`);
      } else {
        if (url === '/focused?true') focused.resolve();
        response.writeHead(204).end();
      }
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/shop' } }] };
      if (index === 1) {
        await focused.promise;
        return { calls: [{ id: 'key', name: 'abu-browser__keyboard', input: { tabId: openedTab(call), key: 'a' } }] };
      }
      return 'Finished.';
    }, () => {}, allowActions, ['--host-resolver-rules=MAP www.paypal.com 127.0.0.1']);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__keyboard'])).toMatchObject({ success: true,
      message: 'Key press: a. The keyboard focus moved to another frame while the key was down; its release was not sent.' });
    expect(requested).toContain('/top-key?a');
    await delay(500);
    expect(requested.filter(url => url.startsWith('/frame-keyup'))).toEqual([]);
  }, 60_000);

  it.each([
    ['a sandboxed frame', (port: number) => `<iframe id="s" sandbox="allow-scripts" srcdoc="${frameKeys(port)}"></iframe>`],
    ['a frame of a data address', (port: number) => `<iframe id="s" src="data:text/html,${encodeURIComponent(frameKeys(port))}"></iframe>`],
  ] as const)('presses the key of the model in the top document of a page that embeds %s, and refuses it while that frame holds the focus', async (_case, embed) => {
    const requested: string[] = [];
    const focused = Promise.withResolvers<void>();
    const framed = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      const port = Number(new URL(site.page).port);
      if (url === '/page') {
        // The page moves the focus into the frame a moment after the first key.
        response.end(`<title>Page</title><input id="q" onkeydown="new Image().src = '/top-key?' + event.key;`
          + ` setTimeout(() => { s.focus(); new Image().src = '/framed?' + (document.activeElement === s); }, 300)">${embed(port)}`
          + '<script>s.onload = () => { q.focus(); new Image().src = "/focused?" + (document.activeElement === q); };</script>');
      } else {
        if (url === '/focused?true') focused.resolve();
        if (url === '/framed?true') framed.resolve();
        response.writeHead(204).end();
      }
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/page' } }] };
      const tabId = openedTab(call);
      if (index === 1) {
        await focused.promise;
        return { calls: [{ id: 'top', name: 'abu-browser__keyboard', input: { tabId, key: 'Enter' } }] };
      }
      if (index === 2) {
        await framed.promise;
        return { calls: [{ id: 'framed', name: 'abu-browser__keyboard', input: { tabId, key: 'x' } }] };
      }
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__keyboard'])).toEqual({ success: true, message: 'Key press: Enter' });
    expect(requested).toContain('/top-key?Enter');
    expect(toolResults(run.model.calls[3])['abu-browser__keyboard'])
      .toBe('Error: The keyboard focus is in an embedded document that is not a web page; the key was not pressed.');
    await delay(500);
    expect(requested.filter(url => url.startsWith('/frame-key'))).toEqual([]);
  }, 60_000);

  /** A frame document that reports each key it receives to the page's server. */
  function frameKeys(port: number) {
    return `<script>document.addEventListener('keydown', event => { new Image().src = 'http://127.0.0.1:${port}/frame-key?' + event.key; });</script>`;
  }

  it.each([
    ['an empty window that the page then sends to its address', 'const w = window.open(\'\', \'_blank\'); setTimeout(() => { w.location = \'/next\'; }, 100);'],
    ['a window opened at its address', 'window.open(\'/next\', \'_blank\');'],
  ])('keeps %s that a click of the model opens, and lists it', async (_name, script) => {
    const requested: string[] = [];
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/') response.end(`<title>Start</title><button id="open" onclick="${script}">Continue with provider</button>`);
      else if (url === '/next') response.end('<title>Provider</title><p>provider sign-in</p>');
      else response.writeHead(204).end();
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) return { calls: [{ id: 'press', name: 'abu-browser__click', input: { tabId: openedTab(call), locator: '{"css":"#open"}' } }] };
      if (index === 2) {
        await expect.poll(() => requested).toContain('/next');
        await delay(500);
        return { calls: [{ id: 'tabs', name: 'abu-browser__get_tabs', input: {} }] };
      }
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(toolResults(run.model.calls[3])['abu-browser__get_tabs']).toMatch(new RegExp(`"url":\\s*"${site.page}/next"`));
    expect(attempt.stderr()).not.toContain('Closed a window');
  }, 60_000);

  it('saves the files of clicks whose download starts after the click returned', async () => {
    const site = await twoSiteServer(async (url, response) => {
      if (url === '/') response.end('<title>Files</title><a id="slow" href="/file">Report</a>'
        // An inline handler reads names on its document first, so `URL` alone would be the document's address.
        + '<button id="made" onclick="setTimeout(() => { const a = document.createElement(\'a\'); a.href = window.URL.createObjectURL(new Blob([\'made\'])); a.download = \'made.txt\'; a.click(); }, 400)">Export</button>');
      else if (url === '/file') {
        await delay(2_000);
        response.setHeader('content-type', 'application/octet-stream');
        response.setHeader('content-disposition', 'attachment; filename="report.bin"');
        response.end('data');
      } else response.writeHead(204).end();
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      const tabId = openedTab(call);
      if (index === 1) return { calls: [{ id: 'made', name: 'abu-browser__click', input: { tabId, locator: '{"css":"#made"}' } }] };
      if (index === 2) {
        await delay(2_000);
        return { calls: [{ id: 'files', name: 'abu-browser__get_downloads', input: {} }] };
      }
      if (index === 3) return { calls: [{ id: 'slow', name: 'abu-browser__click', input: { tabId, locator: '{"css":"#slow"}' } }] };
      if (index === 4) return { calls: [{ id: 'files2', name: 'abu-browser__get_downloads', input: {} }] };
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    const made = JSON.parse(toolResults(run.model.calls[3])['abu-browser__get_downloads']) as { filename: string; state: string }[];
    expect(made).toEqual([expect.objectContaining({ filename: 'made.txt', state: 'completed' })]);
    expect(JSON.parse(toolResults(run.model.calls[4])['abu-browser__click'])).toMatchObject({ download: { complete: true } });
    const files = JSON.parse(toolResults(run.model.calls[5])['abu-browser__get_downloads']) as { filename: string; state: string }[];
    expect(files.map(file => [file.filename, file.state])).toEqual([['made.txt', 'completed'], ['report.bin', 'completed']]);
    const saved = await fs.readdir(path.join(run.root, 'env', 'workspace', 'downloads'));
    expect(saved.map(file => file.replace(/^[^-]+(-[^-]+){4}-/, '')).sort()).toEqual(['made.txt', 'report.bin']);
  }, 60_000);

  it.each([
    ['sends itself to a file', 'location.href = "/file";', 'report.bin'],
    ['makes a file itself', 'const a = document.createElement("a"); a.href = window.URL.createObjectURL(new Blob(["made"])); a.download = "made.txt"; a.click();', 'made.txt'],
  ] as const)('cancels the download a page a click opened starts after the click returned, when that page %s, and the task goes on', async (_case, start, filename) => {
    const site = await twoSiteServer((url, response) => {
      if (url === '/') response.end('<title>Files</title><a id="go" href="/thanks">Download</a>');
      else if (url === '/thanks') response.end(`<title>Thanks</title><p>Your download starts shortly.</p><script>setTimeout(() => { ${start} }, 400)</script>`);
      else if (url === '/file') {
        response.setHeader('content-type', 'application/octet-stream');
        response.setHeader('content-disposition', 'attachment; filename="report.bin"');
        response.end('data');
      } else response.writeHead(204).end();
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) return { calls: [{ id: 'go', name: 'abu-browser__click', input: { tabId: openedTab(call), locator: '{"css":"#go"}' } }] };
      if (index === 2) {
        await delay(2_500);
        return { calls: [{ id: 'files', name: 'abu-browser__get_downloads', input: {} }] };
      }
      if (index === 3) return { calls: [{ id: 'look', name: 'abu-browser__snapshot', input: { tabId: openedTab(call) } }] };
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__click'])).toMatchObject({ navigation: expect.stringContaining('/thanks') });
    expect(JSON.parse(toolResults(run.model.calls[3])['abu-browser__get_downloads'])).toEqual([expect.objectContaining({ filename, state: 'cancelled' })]);
    expect(JSON.parse(toolResults(run.model.calls[4])['abu-browser__snapshot'])).toMatchObject({ title: 'Thanks' });
    expect(await fs.readdir(path.join(run.root, 'env', 'workspace', 'downloads')).catch(() => [])).toEqual([]);
  }, 60_000);

  it.each([
    ['sends itself to the file', 'location.href = "/file";', 'report.bin'],
    ['makes the file itself', 'const a = document.createElement("a"); a.href = window.URL.createObjectURL(new Blob(["made"])); a.download = "made.txt"; a.click();', 'made.txt'],
  ] as const)('saves the file of the download tool from the page its click opened, which %s 2 s later', async (_case, start, filename) => {
    const site = await twoSiteServer((url, response) => {
      if (url === '/') response.end('<title>Files</title><a id="go" href="/thanks">Download</a>');
      else if (url === '/thanks') response.end(`<title>Thanks</title><p>Your download starts shortly.</p><script>setTimeout(() => { ${start} }, 2000)</script>`);
      else if (url === '/file') {
        response.setHeader('content-type', 'application/octet-stream');
        response.setHeader('content-disposition', 'attachment; filename="report.bin"');
        response.end('data');
      } else response.writeHead(204).end();
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) return { calls: [{ id: 'get', name: 'abu-browser__download', input: { tabId: openedTab(call), action: 'click', locator: '{"css":"#go"}', timeoutMs: 8_000 } }] };
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__download'])).toMatchObject({ started: true, complete: true, download: { filename, state: 'completed' } });
    const [saved, ...others] = await fs.readdir(path.join(run.root, 'env', 'workspace', 'downloads'));
    expect(others).toEqual([]);
    expect(saved.endsWith('-' + filename)).toBe(true);
  }, 60_000);

  it('cancels a download another document of the page begins while the download tool waits, which then finds none, and the task goes on', async () => {
    const site = await twoSiteServer((url, response) => {
      if (url === '/') response.end('<title>Files</title><button id="nothing">Prepare</button><script>setTimeout(() => { location.href = "/other"; }, 1500)</script>');
      else if (url === '/other') response.end('<title>Other</title><script>setTimeout(() => { location.href = "/file"; }, 200)</script>');
      else if (url === '/file') {
        response.setHeader('content-type', 'application/octet-stream');
        response.setHeader('content-disposition', 'attachment; filename="report.bin"');
        response.end('data');
      } else response.writeHead(204).end();
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) return { calls: [{ id: 'get', name: 'abu-browser__download', input: { tabId: openedTab(call), action: 'click', locator: '{"css":"#nothing"}', timeoutMs: 5_000 } }] };
      if (index === 2) return { calls: [{ id: 'files', name: 'abu-browser__get_downloads', input: {} }] };
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__download'])).toEqual({ started: false, message: 'That click produced no download. Nothing was saved.' });
    expect(JSON.parse(toolResults(run.model.calls[3])['abu-browser__get_downloads'])).toEqual([expect.objectContaining({ filename: 'report.bin', state: 'cancelled' })]);
    expect(await fs.readdir(path.join(run.root, 'env', 'workspace', 'downloads')).catch(() => [])).toEqual([]);
  }, 60_000);

  it.each([['naming the top frame', { frameId: 'f0' }], ['naming no frame', {}]] as const)(
    'pauses for payment before a click %s reaches a page that embeds a checkout', async (_case, frame) => {
      const requested: string[] = [];
      const loaded = Promise.withResolvers<void>();
      const site = await twoSiteServer((url, response) => {
        requested.push(url);
        if (url === '/order') response.end('<title>Order</title><button id="place" onclick="new Image().src = \'/paid\'">Place order</button>'
          + `<iframe src="${site.embedded}/checkout" width=600 height=200></iframe>`);
        else if (url === '/checkout') response.end('<h1>Card</h1><input name="card" autocomplete="cc-number"><img src="/checkout-ready">');
        else if (url === '/checkout-ready') { loaded.resolve(); response.writeHead(204).end(); }
        else response.writeHead(204).end();
      });
      const waits: Record<string, unknown>[] = [];
      const { attempt } = await chromiumWorker(async (call, index) => {
        if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/order' } }] };
        if (index === 1) {
          const { tabId } = JSON.parse(toolResults(call)['abu-browser__create_tab']) as { tabId: number };
          await loaded.promise;
          return { calls: [{ id: 'place', name: 'abu-browser__click', input: { tabId, locator: '{"css":"#place"}', ...frame } }] };
        }
        return 'Finished.';
      }, params => { waits.push({ kind: params.kind, paidBefore: requested.includes('/paid') }); });
      expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
      expect(waits).toEqual([{ kind: 'payment', paidBefore: false }]);
      expect(requested).not.toContain('/paid');
    }, 60_000);

  it.each(['click', 'create_tab'] as const)('completes a %s that lands on a page whose embedded documents reload every 60 ms', async tool => {
    const site = await twoSiteServer(async (url, response) => {
      if (url === '/') response.end('<title>Start</title><a id="go" href="/next">Next</a>');
      else if (url === '/next') response.end('<title>Next</title><p>Arrived</p>'
        + [60, 120, 180, 240, 300, 400].map(ms => `<iframe src="/part?wait=${ms}" width=50 height=20></iframe>`).join('')
        + '<iframe id="ad" src="/part?wait=0&n=0" width=50 height=20></iframe>'
        + '<script>let n = 0; setInterval(() => { document.getElementById("ad").src = "/part?wait=0&n=" + ++n; }, 60);</script>');
      else if (url.startsWith('/part')) {
        await delay(Number(new URL(url, 'http://x').searchParams.get('wait')));
        response.end('<p>part</p>');
      } else response.writeHead(204).end();
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + (tool === 'click' ? '/' : '/next') } }] };
      if (index === 1 && tool === 'click') {
        const { tabId } = JSON.parse(toolResults(call)['abu-browser__create_tab']) as { tabId: number };
        return { calls: [{ id: 'go', name: 'abu-browser__click', input: { tabId, locator: '{"css":"#go"}' } }] };
      }
      // The page keeps reloading its embedded document while the model reads the result.
      await delay(1_000);
      return 'Finished.';
    }, () => {});
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    const result = JSON.parse(toolResults(run.model.calls.at(-1)!)['abu-browser__' + tool]) as Record<string, unknown>;
    expect(result).toMatchObject(tool === 'click' ? { navigation: `The action was sent and the page navigated to ${site.page}/next. `
      + 'Take a fresh snapshot before acting; do not replay the action.' } : { url: site.page + '/next', title: 'Next' });
  }, 60_000);

  it.each([
    ['is replaced while the sign-in check reads it', 'read'],
    ['leaves the page before the sign-in check reads it', 'world'],
  ] as const)('completes a create_tab whose embedded document %s', async (_label, stage) => {
    // The server holds the request that replaces or removes the embedded document until the worker is about to read it.
    const loaded = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const changed = Promise.withResolvers<void>();
    let gateRequests = 0;
    let partLoads = 0;
    const site = await twoSiteServer(async (url, response) => {
      if (url === '/next') {
        // The deferred script keeps DOMContentLoaded waiting for the first embedded document.
        response.end('<title>Next</title><p>Arrived</p><iframe id="part" src="/part" width=50 height=20 onload="fetch(\'/part-loaded\')"></iframe>'
          + '<script defer src="/ready.js"></script>'
          + '<script>fetch("/remove-gate").then(() => { document.getElementById("part").remove(); new Image().src = "/removed"; });</script>');
      } else if (url === '/ready.js') {
        await loaded.promise;
        response.writeHead(200, { 'content-type': 'text/javascript' }).end();
      } else if (url === '/part-loaded') {
        loaded.resolve();
        response.writeHead(204).end();
      } else if (url === '/part') {
        partLoads++;
        response.end('<p>part</p><script>new Image().src = "/part-ran"; fetch("/reload-gate").then(() => location.reload());</script>');
      } else if (url === (stage === 'read' ? '/reload-gate' : '/remove-gate')) {
        // Only the first document's request is answered; the reloaded one waits until the server closes.
        if (gateRequests++ > 0) return;
        await gate.promise;
        response.writeHead(204).end();
      } else if (url === '/reload-gate' || url === '/remove-gate') {
        return;
      } else {
        if ((url === '/part-ran' && partLoads === 2) || url === '/removed') changed.resolve();
        response.writeHead(204).end();
      }
    });
    const observer = createEmbeddedReadObserver(stage, async () => {
      gate.resolve();
      await changed.promise;
    });
    const { run, attempt } = await chromiumWorker(async (_call, index) => index === 0
      ? { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/next' } }] }
      : 'Finished.', () => {}, undefined, [], createBrowserPermissionConfig(), observer);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(observer.held).toBe(true);
    expect(partLoads).toBe(stage === 'read' ? 2 : 1);
    expect(JSON.parse(toolResults(run.model.calls[1])['abu-browser__create_tab'])).toMatchObject({ url: site.page + '/next', title: 'Next' });
  }, 60_000);

  it('saves the file of a click on a download link and continues the task', async () => {
    const site = await twoSiteServer((url, response) => {
      if (url === '/') response.end('<title>Files</title><a id="dl" href="/file">Report</a>');
      else if (url === '/file') {
        response.setHeader('content-type', 'application/octet-stream');
        response.setHeader('content-disposition', 'attachment; filename="report.bin"');
        response.end('data');
      } else response.writeHead(204).end();
    });
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) {
        const { tabId } = JSON.parse(toolResults(call)['abu-browser__create_tab']) as { tabId: number };
        return { calls: [{ id: 'dl', name: 'abu-browser__click', input: { tabId, locator: '{"css":"#dl"}' } }] };
      }
      if (index === 2) return { calls: [{ id: 'files', name: 'abu-browser__get_downloads', input: {} }] };
      return 'Finished.';
    }, () => {});
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(JSON.parse(toolResults(run.model.calls[2])['abu-browser__click'])).toMatchObject({ success: true });
    expect(toolResults(run.model.calls[3])['abu-browser__get_downloads']).toContain('report.bin');
  }, 60_000);

  it('closes a window the page opens by a timer while no action runs, and the task goes on', async () => {
    const opened = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      // The click's user activation lets the page open a window 1.5 s later, after the click has returned.
      if (url === '/') response.end('<title>Shop</title><button id="later" onclick="setTimeout(() => { window.open(\'/ad\'); new Image().src = \'/opened\'; }, 1500)">Later</button>');
      else if (url === '/ad') response.end('<title>Advert</title>');
      else {
        if (url === '/opened') opened.resolve();
        response.writeHead(204).end();
      }
    });
    const { run, attempt } = await chromiumWorker(async (call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) return { calls: [{ id: 'later', name: 'abu-browser__click', input: { tabId: openedTab(call), locator: '{"css":"#later"}' } }] };
      if (index === 2) {
        await opened.promise;
        await delay(1_000);
        return { calls: [{ id: 'tabs', name: 'abu-browser__get_tabs', input: {} }] };
      }
      return 'Finished.';
    }, () => {}, allowActions);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    const tabs = toolResults(run.model.calls[3])['abu-browser__get_tabs'];
    expect(tabs).toContain(site.page + '/');
    expect(tabs).not.toContain('/ad');
    expect(attempt.stderr()).toContain('[browser] Closed a window that no action of the task opened');
  }, 60_000);

  it('closes a window the page opens after the person finished, and the task goes on', async () => {
    const clicked = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      if (url === '/') response.end('<title>Sign in</title><input type="password" style="position:fixed;left:0;top:320px">'
        + '<button style="position:fixed;left:0;top:0;width:400px;height:300px"'
        + ' onclick="new Image().src = \'/clicked\'; setTimeout(() => window.open(\'/welcome\'), 1200)">Sign in</button>');
      else if (url === '/welcome') response.end('<title>Welcome</title>welcome');
      else {
        if (url === '/clicked') clicked.resolve();
        response.writeHead(204).end();
      }
    });
    const session = await takeoverWorker(site.page + '/', undefined, async (_call, index) => {
      if (index !== 1) return 'Finished.';
      // The page opens its window while the model reads the result of the step.
      await delay(3_000);
      return { calls: [{ id: 'tabs', name: 'abu-browser__get_tabs', input: {} }] };
    });
    expect(await session.attempt.request('worker.browser.open', session.lease)).toMatchObject({ result: { ok: true } });
    const serving = session.attempt.request('worker.browser.serve', session.lease);
    const frame = await session.nextFrame();
    expect(await session.input({ kind: 'frameAck', frameId: frame.frameId })).toMatchObject({ result: { ok: true } });
    const mouse = { kind: 'mouse', frameId: frame.frameId, x: 100, y: 100, button: 'left', clickCount: 1 };
    expect(await session.input({ ...mouse, type: 'mousePressed' })).toMatchObject({ result: { ok: true } });
    expect(await session.input({ ...mouse, type: 'mouseReleased' })).toMatchObject({ result: { ok: true } });
    await clicked.promise;
    expect(await session.attempt.request('worker.browser.close', session.lease)).toMatchObject({ result: { ok: true } });
    expect(await serving).toMatchObject({ result: { ok: true } });
    session.finish();
    expect(await settle(session.attempt), session.attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    const tabs = toolResults(session.run.model.calls[2])['abu-browser__get_tabs'];
    expect(tabs).toContain(site.page + '/');
    expect(tabs).not.toContain('/welcome');
    expect(session.attempt.stderr()).toContain('[browser] Closed a window that no action of the task opened');
  }, 60_000);

  it('saves a file the person downloads during the takeover into the task folder, where the model finds it', async () => {
    const clicked = Promise.withResolvers<void>();
    const fetched = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      if (url === '/') response.end('<title>Sign in</title><input type="password" style="position:fixed;left:0;top:320px">'
        + '<a href="/file" style="position:fixed;left:0;top:0;width:400px;height:300px;display:block" onclick="new Image().src = \'/clicked\'">Download the statement</a>');
      else if (url === '/file') {
        response.setHeader('content-type', 'application/octet-stream');
        response.setHeader('content-disposition', 'attachment; filename="statement.bin"');
        response.end('statement');
        fetched.resolve();
      } else {
        if (url === '/clicked') clicked.resolve();
        response.writeHead(204).end();
      }
    });
    const session = await takeoverWorker(site.page + '/', undefined, (_call, index) =>
      index === 1 ? { calls: [{ id: 'files', name: 'abu-browser__get_downloads', input: {} }] } : 'Finished.');
    expect(await session.attempt.request('worker.browser.open', session.lease)).toMatchObject({ result: { ok: true } });
    const serving = session.attempt.request('worker.browser.serve', session.lease);
    const frame = await session.nextFrame();
    expect(await session.input({ kind: 'frameAck', frameId: frame.frameId })).toMatchObject({ result: { ok: true } });
    const mouse = { kind: 'mouse', frameId: frame.frameId, x: 100, y: 100, button: 'left', clickCount: 1 };
    expect(await session.input({ ...mouse, type: 'mousePressed' })).toMatchObject({ result: { ok: true } });
    expect(await session.input({ ...mouse, type: 'mouseReleased' })).toMatchObject({ result: { ok: true } });
    await clicked.promise;
    await fetched.promise;
    const folder = path.join(session.run.root, 'env', 'workspace', 'downloads');
    await expect.poll(async () => (await fs.readdir(folder).catch(() => [])).length, { timeout: 10_000 }).toBe(1);
    expect(await session.attempt.request('worker.browser.close', session.lease)).toMatchObject({ result: { ok: true } });
    expect(await serving).toMatchObject({ result: { ok: true } });
    session.finish();
    expect(await settle(session.attempt), session.attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    const [saved] = await fs.readdir(folder);
    expect(saved).toMatch(/-statement\.bin$/);
    expect(await fs.readFile(path.join(folder, saved), 'utf8')).toBe('statement');
    const listed = JSON.parse(toolResults(session.run.model.calls[2])['abu-browser__get_downloads']) as { filename: string; state: string; path: string }[];
    expect(listed).toEqual([expect.objectContaining({ filename: 'statement.bin', state: 'completed', path: expect.stringMatching(/downloads\/.*-statement\.bin$/) })]);
  }, 60_000);

  it('saves a file the person downloads during a takeover a click of the model started a moment before', async () => {
    const fetched = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      if (url === '/') response.end('<title>Account</title><a id="go" href="/signin">Statements</a>');
      else if (url === '/signin') response.end('<title>Sign in</title><input type="password" style="position:fixed;left:0;top:320px">'
        + '<a href="/file" style="position:fixed;left:0;top:0;width:400px;height:300px;display:block">Download the statement</a>');
      else if (url === '/file') {
        response.setHeader('content-type', 'application/octet-stream');
        response.setHeader('content-disposition', 'attachment; filename="statement.bin"');
        response.end('statement');
        fetched.resolve();
      } else response.writeHead(204).end();
    });
    const session = await takeoverWorker(site.page + '/', async request => allowActions(request), (call, index) => {
      if (index === 1) return { calls: [{ id: 'go', name: 'abu-browser__click', input: { tabId: openedTab(call), locator: '{"css":"#go"}' } }] };
      if (index === 2) return { calls: [{ id: 'files', name: 'abu-browser__get_downloads', input: {} }] };
      return 'Finished.';
    });
    expect(await session.attempt.request('worker.browser.open', session.lease)).toMatchObject({ result: { ok: true } });
    const serving = session.attempt.request('worker.browser.serve', session.lease);
    const frame = await session.nextFrame();
    expect(await session.input({ kind: 'frameAck', frameId: frame.frameId })).toMatchObject({ result: { ok: true } });
    const mouse = { kind: 'mouse', frameId: frame.frameId, x: 100, y: 100, button: 'left', clickCount: 1 };
    expect(await session.input({ ...mouse, type: 'mousePressed' })).toMatchObject({ result: { ok: true } });
    expect(await session.input({ ...mouse, type: 'mouseReleased' })).toMatchObject({ result: { ok: true } });
    await fetched.promise;
    const folder = path.join(session.run.root, 'env', 'workspace', 'downloads');
    await expect.poll(async () => (await fs.readdir(folder).catch(() => [])).length, { timeout: 10_000 }).toBe(1);
    expect(await session.attempt.request('worker.browser.close', session.lease)).toMatchObject({ result: { ok: true } });
    expect(await serving).toMatchObject({ result: { ok: true } });
    session.finish();
    expect(await settle(session.attempt), session.attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    const listed = JSON.parse(toolResults(session.run.model.calls[3])['abu-browser__get_downloads']) as { filename: string; state: string }[];
    expect(listed).toEqual([expect.objectContaining({ filename: 'statement.bin', state: 'completed' })]);
  }, 60_000);

  it('saves no file the page downloads by itself while the person holds it, and lists those downloads as cancelled', async () => {
    const requested: string[] = [];
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/') response.end('<title>Sign in</title><input type="password">'
        + '<script>let n = 0; addEventListener("load", () => { const timer = setInterval(() => { if (++n > 5) { clearInterval(timer); new Image().src = "/started"; return; }'
        + ' const a = document.createElement("a"); a.href = window.URL.createObjectURL(new Blob(["file " + n])); a.download = "drop-" + n + ".txt"; a.click(); }, 1200); });</script>');
      else response.writeHead(204).end();
    });
    const session = await takeoverWorker(site.page + '/', undefined, (_call, index) =>
      index === 1 ? { calls: [{ id: 'files', name: 'abu-browser__get_downloads', input: {} }] } : 'Finished.');
    // The person never opens the screen and presses nothing.
    await expect.poll(() => requested, { timeout: 15_000 }).toContain('/started');
    await delay(1_000);
    session.finish();
    expect(await settle(session.attempt), session.attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(await fs.readdir(path.join(session.run.root, 'env', 'workspace', 'downloads')).catch(() => [])).toEqual([]);
    const listed = JSON.parse(toolResults(session.run.model.calls[2])['abu-browser__get_downloads']) as { filename: string; state: string }[];
    expect(listed.map(file => [file.filename, file.state]).sort()).toEqual([1, 2, 3, 4, 5].map(n => [`drop-${n}.txt`, 'cancelled']));
  }, 60_000);

  it('saves only the first of two files the page downloads after one click of the person', async () => {
    const requested: string[] = [];
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/') response.end('<title>Sign in</title><input type="password" style="position:fixed;left:0;top:320px">'
        + '<button id="get" style="position:fixed;left:0;top:0;width:400px;height:300px" onclick="const save = n => { const a = document.createElement(\'a\');'
        + ' a.href = window.URL.createObjectURL(new Blob([\'file \' + n])); a.download = \'part-\' + n + \'.txt\'; a.click(); };'
        + ' save(1); setTimeout(() => { save(2); new Image().src = \'/second\'; }, 300)">Export</button>');
      else response.writeHead(204).end();
    });
    const session = await takeoverWorker(site.page + '/', undefined, (_call, index) =>
      index === 1 ? { calls: [{ id: 'files', name: 'abu-browser__get_downloads', input: {} }] } : 'Finished.');
    expect(await session.attempt.request('worker.browser.open', session.lease)).toMatchObject({ result: { ok: true } });
    const serving = session.attempt.request('worker.browser.serve', session.lease);
    const frame = await session.nextFrame();
    expect(await session.input({ kind: 'frameAck', frameId: frame.frameId })).toMatchObject({ result: { ok: true } });
    const mouse = { kind: 'mouse', frameId: frame.frameId, x: 100, y: 100, button: 'left', clickCount: 1 };
    expect(await session.input({ ...mouse, type: 'mousePressed' })).toMatchObject({ result: { ok: true } });
    expect(await session.input({ ...mouse, type: 'mouseReleased' })).toMatchObject({ result: { ok: true } });
    await expect.poll(() => requested).toContain('/second');
    const folder = path.join(session.run.root, 'env', 'workspace', 'downloads');
    await expect.poll(async () => (await fs.readdir(folder).catch(() => [])).length, { timeout: 10_000 }).toBe(1);
    await delay(1_000);
    expect(await session.attempt.request('worker.browser.close', session.lease)).toMatchObject({ result: { ok: true } });
    expect(await serving).toMatchObject({ result: { ok: true } });
    session.finish();
    expect(await settle(session.attempt), session.attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    const [saved, ...others] = await fs.readdir(folder);
    expect(others).toEqual([]);
    expect(saved).toMatch(/-part-1\.txt$/);
    const listed = JSON.parse(toolResults(session.run.model.calls[2])['abu-browser__get_downloads']) as { filename: string; state: string }[];
    expect(listed.map(file => [file.filename, file.state]).sort()).toEqual([['part-1.txt', 'completed'], ['part-2.txt', 'cancelled']]);
  }, 60_000);

  it('writes the characters of a confirmed frame only into the field it showed focused while it holds the focus', async () => {
    const characters = 40;
    const hits = { top: 0, frame: 0 };
    const reported = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const site = await twoSiteServer(async (url, response) => {
      // The host page moves the focus between its own field and the embedded sign-in form every 6 ms.
      if (url === '/') response.end(`<title>Portal</title><input id="mine"><iframe id="f" src="${site.embedded}/login" width=300 height=100></iframe>`
        + '<script>mine.addEventListener("input", () => { new Image().src = "/got-top?n=" + mine.value.length; });'
        + 'let on = false; setInterval(() => { on = !on; if (on) mine.focus(); else document.getElementById("f").focus(); }, 6);</script>'
        + '<script src="/held.js"></script>');
      else if (url === '/login') response.end('<input type="password" id="p" autofocus oninput="new Image().src = \'/got-frame?n=\' + this.value.length">'
        + '<script>window.addEventListener("focus", () => p.focus()); p.focus();</script><img src="/login-ready">');
      else if (url === '/login-ready') {
        ready.resolve();
        response.writeHead(204).end();
      } else if (url === '/held.js') {
        await ready.promise;
        response.setHeader('content-type', 'text/javascript');
        response.end('');
      } else {
        if (url.startsWith('/got-top')) hits.top++;
        if (url.startsWith('/got-frame')) hits.frame++;
        if (hits.top + hits.frame === characters) reported.resolve();
        response.writeHead(204).end();
      }
    });
    const session = await takeoverWorker(site.page + '/');
    expect(await session.attempt.request('worker.browser.open', session.lease)).toMatchObject({ result: { ok: true } });
    const serving = session.attempt.request('worker.browser.serve', session.lease);
    let delivered = 0;
    for (let confirmed = 0; delivered < characters; confirmed++) {
      expect(confirmed).toBeLessThan(5000);
      const frame = await session.nextFrame();
      expect(await session.input({ kind: 'frameAck', frameId: frame.frameId })).toMatchObject({ result: { ok: true } });
      if (frame.focusOrigin !== site.embedded) continue;
      // The page may move the focus away from the field after the frame was taken; then nothing is written.
      const typed = await session.input({ kind: 'text', frameId: frame.frameId, text: 'a' });
      if ('error' in typed) {
        expect(typed, session.attempt.stderr()).toMatchObject({ error: { code: RpcErrorCode.focusChanged } });
        continue;
      }
      expect(typed).toMatchObject({ result: { ok: true } });
      delivered++;
    }
    await reported.promise;
    expect(hits).toEqual({ top: 0, frame: characters });
    expect(await session.attempt.request('worker.browser.close', session.lease)).toMatchObject({ result: { ok: true } });
    expect(await serving).toMatchObject({ result: { ok: true } });
    session.finish();
    expect(await settle(session.attempt), session.attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
  }, 60_000);

  it('shows a window the person opens during the takeover, returns to the page when it closes and continues the step there', async () => {
    const requested: string[] = [];
    const typed = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/typed?n=6') typed.resolve();
      // Each page fills the screen with the control the person presses.
      if (url === '/') response.end('<title>Sign in</title><input type="password" autofocus style="position:fixed;left:0;top:320px"'
        + ' oninput="new Image().src = \'/typed?n=\' + this.value.length">'
        + '<a id="help" href="/help" target="_blank" style="position:fixed;left:0;top:0;width:400px;height:300px;display:block">Help</a>');
      else if (url === '/help') response.end('<title>Help</title><button onclick="window.close()" style="position:fixed;left:0;top:0;width:400px;height:300px">Close</button>');
      else if (url === '/terms') response.end('<title>Terms</title>terms');
      else response.writeHead(204).end();
    });
    const session = await takeoverWorker(site.page + '/', undefined, (_call, index) => index === 1
      ? { calls: [{ id: 'tabs', name: 'abu-browser__get_tabs', input: {} }] } : 'Finished.');
    expect(await session.attempt.request('worker.browser.open', session.lease)).toMatchObject({ result: { ok: true } });
    const serving = session.attempt.request('worker.browser.serve', session.lease);
    /** Confirms frames until one shows `path`, and returns it. */
    const shows = async (path: string) => {
      for (;;) {
        const frame = await session.nextFrame();
        expect(await session.input({ kind: 'frameAck', frameId: frame.frameId })).toMatchObject({ result: { ok: true } });
        if (new URL(frame.url).pathname === path) return frame;
      }
    };
    const press = async (frame: ScreenFrame, y = 100) => {
      const mouse = { kind: 'mouse', frameId: frame.frameId, x: 100, y, button: 'left', clickCount: 1 };
      expect(await session.input({ ...mouse, type: 'mousePressed' })).toMatchObject({ result: { ok: true } });
      expect(await session.input({ ...mouse, type: 'mouseReleased' })).toMatchObject({ result: { ok: true } });
    };
    await press(await shows('/'));
    const help = await shows('/help');
    expect(requested).toContain('/help');
    await press(help);
    // The screen shows the page again; the field the person presses takes the text.
    await press(await shows('/'), 330);
    let back = await shows('/');
    while (back.focusOrigin !== site.page) back = await shows('/');
    expect(await session.input({ kind: 'text', frameId: back.frameId, text: 'secret' }), session.attempt.stderr()).toMatchObject({ result: { ok: true } });
    await typed.promise;
    // A second window stays open until the person finishes; it closes with the takeover.
    await press(back);
    await shows('/help');
    expect(await session.attempt.request('worker.browser.close', session.lease)).toMatchObject({ result: { ok: true } });
    expect(await serving).toMatchObject({ result: { ok: true } });
    session.finish();
    expect(await settle(session.attempt), session.attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(toolResults(session.run.model.calls[1])['abu-browser__create_tab']).toContain('The person completed the browser step.');
    const tabs = toolResults(session.run.model.calls[2])['abu-browser__get_tabs'];
    expect(tabs).toContain(site.page + '/');
    expect(tabs).not.toContain('/help');
  }, 60_000);

  it('saves a sign-in the person completes with another website in a window the page opened', async () => {
    const granted = Promise.withResolvers<void>();
    const site = await twoSiteServer((url, response) => {
      // The page signs in through an identity website on another origin, in a window of its own.
      if (url === '/') response.end('<title>Sign in</title><input type="password">'
        + `<a href="${site.embedded}/authorize" target="_blank" style="position:fixed;left:0;top:0;width:400px;height:300px;display:block">Sign in with the provider</a>`);
      else if (url === '/authorize') {
        response.setHeader('set-cookie', 'provider=connected; Path=/');
        response.end('<title>Provider</title><button onclick="localStorage.setItem(\'provider\', \'connected\'); new Image().src = \'/granted\'"'
          + ' style="position:fixed;left:0;top:0;width:400px;height:300px">Allow</button>');
      } else if (url === '/granted') {
        granted.resolve();
        response.writeHead(204).end();
      } else response.writeHead(204).end();
    });
    const session = await takeoverWorker(site.page + '/');
    expect(await session.attempt.request('worker.browser.open', session.lease)).toMatchObject({ result: { ok: true } });
    const serving = session.attempt.request('worker.browser.serve', session.lease);
    const shows = async (origin: string) => {
      for (;;) {
        const frame = await session.nextFrame();
        expect(await session.input({ kind: 'frameAck', frameId: frame.frameId })).toMatchObject({ result: { ok: true } });
        if (new URL(frame.url).origin === origin) return frame;
      }
    };
    const press = async (frame: ScreenFrame) => {
      const mouse = { kind: 'mouse', frameId: frame.frameId, x: 100, y: 100, button: 'left', clickCount: 1 };
      expect(await session.input({ ...mouse, type: 'mousePressed' })).toMatchObject({ result: { ok: true } });
      expect(await session.input({ ...mouse, type: 'mouseReleased' })).toMatchObject({ result: { ok: true } });
    };
    await press(await shows(site.page));
    await press(await shows(site.embedded));
    await granted.promise;
    const snapshot = await session.attempt.request('worker.browser.snapshot', session.lease);
    expect(snapshot.result).toMatchObject({ visitedOrigins: [site.page, site.embedded], state: {
      cookies: expect.arrayContaining([expect.objectContaining({ domain: 'localhost', name: 'provider', value: 'connected' })]),
      origins: expect.arrayContaining([expect.objectContaining({ origin: site.embedded, localStorage: [{ name: 'provider', value: 'connected' }] })]),
    } });
    expect(await session.attempt.request('worker.browser.close', session.lease)).toMatchObject({ result: { ok: true } });
    expect(await serving).toMatchObject({ result: { ok: true } });
    session.finish();
    expect(await settle(session.attempt), session.attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
  }, 60_000);

  it('asks the person to sign in to the embedded website whose password field is on the page', async () => {
    const ready = Promise.withResolvers<void>();
    const site = await twoSiteServer(async (url, response) => {
      // The held script keeps the page loading until the embedded sign-in form is there.
      if (url === '/account') response.end(`<title>Account</title><iframe src="${site.embedded}/login"></iframe><script src="/held.js"></script>`);
      else if (url === '/login') response.end('<input type="password"><img src="/login-ready">');
      else if (url === '/login-ready') {
        ready.resolve();
        response.writeHead(204).end();
      } else if (url === '/held.js') {
        await ready.promise;
        response.setHeader('content-type', 'text/javascript');
        response.end('');
      } else response.writeHead(404).end();
    });
    const waits: Record<string, unknown>[] = [];
    const { run, attempt } = await chromiumWorker((_call, index) => index
      ? 'Finished.'
      : { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/account' } }] }, params => waits.push(params));
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(waits).toEqual([expect.objectContaining({ kind: 'login',
      detail: { site: 'localhost', origin: site.embedded, targetId: expect.any(String) } })]);
    expect(toolResults(run.model.calls[1])['abu-browser__create_tab']).toContain('The person declined the browser step.');
    // The page had opened when the sign-in was found; the declined handoff still fails the call.
    expect(recordedCall(attempt, 'open')).toMatchObject({ isError: true });
  }, 30_000);

  it('asks the person to sign in on a page whose password field is inside a closed shadow root, and no key reaches the field', async () => {
    const requested: string[] = [];
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/login') {
        response.end(`<title>Sign in</title><label>User <input id="user"></label><x-password></x-password><button>Sign in</button>
<script>
customElements.define('x-password', class extends HTMLElement {
  constructor() {
    super();
    const root = this.attachShadow({ mode: 'closed' });
    root.innerHTML = '<input type="password" aria-label="Password">';
    root.querySelector('input').addEventListener('input', event => { new Image().src = '/typed?' + encodeURIComponent(event.target.value); });
  }
});
</script>`);
      } else response.writeHead(204).end();
    });
    const waits: Record<string, unknown>[] = [];
    const keys = ['Tab', 'Tab', 's', 'e', 'c'];
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/login' } }] };
      if (index <= keys.length) {
        return { calls: [{ id: 'key' + index, name: 'abu-browser__keyboard', input: { tabId: openedTab(call), key: keys[index - 1] } }] };
      }
      return 'Finished.';
    }, params => waits.push(params));
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(waits).toEqual([expect.objectContaining({ kind: 'login',
      detail: { site: '127.0.0.1', origin: site.page, targetId: expect.any(String) } })]);
    expect(requested.filter(url => url.startsWith('/typed'))).toEqual([]);
    expect(toolResults(run.model.calls[1])['abu-browser__create_tab']).toContain('The person declined the browser step.');
    for (const call of run.model.calls.slice(2)) expect(toolResults(call)['abu-browser__keyboard']).toContain('The person declined the browser step.');
  }, 60_000);

  it.each(['before', 'after'])('hands off a sign-in shown %s a download click', async stage => {
    const authorized = Promise.withResolvers<void>();
    const shown = Promise.withResolvers<void>();
    const requested: string[] = [];
    const site = await twoSiteServer(async (url, response) => {
      requested.push(url);
      if (url === '/') {
        response.end(`<button id="export">Export</button><script>
          function signIn() {
            document.body.insertAdjacentHTML('beforeend', '<input type="password">');
            fetch('/shown');
          }
          document.getElementById('export').onclick = () => {
            navigator.sendBeacon('/clicked');
            ${stage === 'after' ? 'signIn();' : ''}
          };
          ${stage === 'before' ? "fetch('/authorized').then(signIn);" : ''}
        </script>`);
      } else {
        if (url === '/authorized') await authorized.promise;
        if (url === '/shown') shown.resolve();
        response.writeHead(204).end();
      }
    });
    const waits: Record<string, unknown>[] = [];
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 1) return { calls: [{ id: 'export', name: 'abu-browser__download',
        input: { tabId: openedTab(call), action: 'click', locator: '{"css":"#export"}', timeoutMs: 1000 } }] };
      return 'Finished.';
    }, params => waits.push(params), async request => {
      if (stage === 'before' && request.method === 'ops.begin' && request.params.toolUseId === findToolId(attempt, 'export')) {
        authorized.resolve();
        await shown.promise;
      }
      return undefined;
    });
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(waits).toEqual([expect.objectContaining({ kind: 'login', toolUseId: toolId(attempt, 'export') })]);
    expect(requested.filter(url => url === '/clicked')).toHaveLength(stage === 'after' ? 1 : 0);
    expect(toolResults(run.model.calls[2])['abu-browser__download']).toContain('The person declined the browser step.');
  }, 60_000);

  it.each([
    ['password', 'login', 'declined'],
    ['one-time code', 'verification', 'completed'],
  ] as const)('hands a batch to the person before its next step once the page shows a %s field, with no input or submit', async (field, kind, decision) => {
    const requested: string[] = [];
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      if (url === '/login') {
        response.end(`<title>Sign in</title><form action="/submit">
<label>User <input id="user" name="user" autocomplete="username"></label>
<label id="secret" hidden>${field} ${kind === 'login' ? '<input id="second" type="password">' : ''}</label>
<button id="go">Continue</button></form>
<script>
document.getElementById('user').addEventListener('input', () => {
  const secret = document.getElementById('secret');
  if (!secret.querySelector('input')) secret.insertAdjacentHTML('beforeend', '<input id="second" autocomplete="one-time-code">');
  secret.hidden = false;
  for (const type of ['beforeinput', 'input', 'change']) {
    secret.addEventListener(type, () => navigator.sendBeacon('/typed/' + type));
  }
}, { once: true });
</script>`);
      } else response.writeHead(204).end();
    });
    const waits: Record<string, unknown>[] = [];
    const { run, attempt } = await chromiumWorker((call, index) => {
      if (index === 0) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/login' } }] };
      if (index === 1) {
        return { calls: [{ id: 'form', name: 'abu-browser__batch', input: { tabId: openedTab(call), steps: JSON.stringify([
          { action: 'fill', locator: { css: '#user' }, value: 'alice' },
          { action: 'wait_for', condition: { type: 'appear', locator: { css: '#second' } }, timeout: 5000 },
          { action: 'fill', locator: { css: '#second' }, value: 'example' },
          { action: 'click', locator: { css: '#go' } },
        ]) } }] };
      }
      return 'Finished.';
    }, params => waits.push(params), request => {
      if (decision === 'completed' && waits.length && request.method === 'approvals.lookup' && request.params.toolUseId === toolId(attempt, 'form')) {
        return { result: { decision: 'allow' } };
      }
    });
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(waits).toEqual([expect.objectContaining({ kind, toolUseId: toolId(attempt, 'form'),
      detail: { site: '127.0.0.1', origin: site.page, targetId: expect.any(String) } })]);
    expect(requested.filter(url => url.startsWith('/typed/'))).toEqual([]);
    expect(requested.filter(url => url.startsWith('/submit'))).toEqual([]);
    const reply = toolResults(run.model.calls[2])['abu-browser__batch'];
    expect(reportOf(reply)).toMatchObject({ completedSteps: [{ index: 0, action: 'fill', ok: true }],
      remainingSteps: 3, message: `The person ${decision} the browser step.` });
    // Three steps of the batch never ran, whichever way the person answered: the batch did not complete.
    const recorded = recordedCall(attempt, 'form');
    expect(recorded).toMatchObject({ isError: true });
    expect(reply).toBe('Error: ' + recorded?.result);
    expect(requestsOf(attempt, 'ops.complete')).toContainEqual(expect.objectContaining({ result: recorded?.result }));
  }, 60_000);

  it.each(['alreadyCompleted', 'retry'] as const)('resumes an undecided device operation only after %s', async decision => {
    const run = await fixture((_call, index) => index ? 'Finished.' : { calls: [{ id: 'use-1', name: 'record_marker', input: {} }] });
    let calls = 0;
    const deviceTools = [{ name: 'record_marker', description: 'Record a marker', location: 'device' as const,
      deviceId: 'device', externalEffect: 'perCall' as const, inputSchema: { type: 'object', properties: {} } }];
    const localStep = () => ({ result: `executed ${++calls}` });
    const first = await launch(run.options({ start: { deviceTools }, localStep, intercept: async (request, attempt) => {
      if (request.method !== 'ops.complete') return undefined;
      if (decision === 'retry') await attempt.stop();
      return { error: { code: -32603, message: 'Storage unavailable' } };
    } }));
    expect(await settle(first)).toEqual({ code: decision === 'retry' ? -1 : 2, settled: undefined });
    expect(calls).toBe(1);
    const resume = run.options({ start: { mode: 'resume', message: undefined, deviceTools }, localStep });
    const second = await launch(resume);
    expect(await settle(second)).toEqual({ code: 2, settled: undefined });
    expect(second.stderr()).toContain('outcome decision');
    expect(requestsOf(second, 'localStep.invoke')).toEqual([]);
    run.store.outcomeDecisions.set(toolId(first, 'use-1'), decision);
    const third = await launch(resume);
    expect((await settle(third)).settled, third.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(calls).toBe(decision === 'retry' ? 2 : 1);
    expect(toolResults(run.model.calls[1]).record_marker).toBe(decision === 'retry' ? 'executed 2' : 'The user confirmed this operation was completed.');
  }, 30_000);

  it('suspends a dispatched operation whose outcome is unknown', async () => {
    const run = await fixture(() => ({ calls: [{ id: 'use-1', name: 'device_action', input: {} }] }));
    const deviceTools = [{ name: 'device_action', description: 'Perform an action', location: 'device' as const,
      deviceId: 'device', externalEffect: 'always' as const, inputSchema: { type: 'object', properties: {} } }];
    const worker = await launch(run.options({ start: { deviceTools },
      intercept: async request => request.method === 'localStep.invoke' ? { error: { code: -32043, message: 'Device disconnected' } } : undefined,
    }));
    expect((await settle(worker)).settled, worker.stderr()).toMatchObject({ stopReason: 'suspended' });
    expect(requestsOf(worker, 'ops.complete')).toEqual([]);
    expect(requestsOf(worker, 'wait.enter')).toMatchObject([{ kind: 'outcome', toolUseId: toolId(worker, 'use-1') }]);
    expect(run.store.saved?.state.status).toBe('suspended');
  }, 20_000);

  it('terminates on a file result for the wrong operation', async () => {
    const run = await fixture((_call, index) => index ? 'Done.' : { calls: [{ id: 'write', name: 'write_file', input: { path: 'note.txt', content: 'ok' } }] });
    const worker = await launch(run.options({ intercept: async ({method, params}) =>
      method === 'env.file' && params.op === 'write' ? { result: { data: '' } } : undefined }));
    expect(await settle(worker)).toEqual({ code: 2, settled: undefined });
    expect(run.model.calls).toHaveLength(1);
  }, 20_000);

  it('remembers a handoff requested while state.load is pending', async () => {
    const run = await fixture((_call, index) => index ? 'Finished.' : { calls: [{ id: 'list', name: 'list_directory', input: { path: '/workspace' } }] });
    const worker = await launch(run.options({ intercept: async (request, attempt) => {
      if (request.method === 'state.load') await attempt.request('worker.stopAtStepBoundary', { runId: 'run-1' });
      return undefined;
    } }));
    expect((await settle(worker)).settled, worker.stderr()).toMatchObject({ stopReason: 'stoppedForHandoff' });
    expect(run.model.calls).toHaveLength(1);
    expect(run.store.saved).toBeNull();
  }, 20_000);

  it('continues the same run when a handoff is cancelled before the step ends', async () => {
    const run = await fixture((_call, index) => index ? 'Finished.' : { calls: [{ id: 'list', name: 'list_directory', input: { path: '/workspace' } }] });
    const worker = await launch(run.options({ intercept: async (request, attempt) => {
      if (request.method === 'state.load') {
        await attempt.request('worker.stopAtStepBoundary', { runId: 'run-1' });
        await attempt.request('worker.cancelStopAtStepBoundary', { runId: 'run-1' });
      }
      return undefined;
    } }));
    expect((await settle(worker)).settled, worker.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(run.model.calls).toHaveLength(2);
  }, 20_000);

  it('finishes the in-flight execution after the daemon closes stdin', async () => {
    const run = await fixture(() => 'Unused.');
    const worker = await launch(run.options({ intercept: async (request, attempt) => {
      if (request.method === 'state.load') {
        attempt.closeInput();
        await attempt.exited;
      }
      return undefined;
    } }));
    expect(await settle(worker)).toEqual({ code: 1, settled: undefined });
    expect(worker.stderr()).toContain('run could not settle');
    expect(run.model.calls).toEqual([]);
  }, 20_000);

  it('uses the daemon search result as a read-only tool under read_tools', async () => {
    const results = [{ title: 'Office', url: 'https://example.org/', snippet: 'Notes', source: 'example.org' }];
    const run = await fixture((_call, index) => index ? 'Done.' : { calls: [
      { id: 'search', name: 'web_search', input: { query: 'notes', count: 80 } },
    ] });
    const attempt = await launch(run.options({
      start: { runPermissionCeiling: { version: 1, source: 'trigger', capability: 'read_tools' } },
      intercept: async ({ method }) => method === 'web.search' ? { result: { results } } : undefined,
    }));
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(requestsOf(attempt, 'web.search')).toEqual([{ toolUseId: toolId(attempt, 'search'), query: 'notes', count: 20, market: 'zh-CN' }]);
    expect(requestsOf(attempt, 'ops.begin')).toEqual([]);
    expect(toolResults(run.model.calls[1]).web_search).toContain(`<!--SEARCH_JSON:${JSON.stringify(results)}-->`);
  }, 20_000);

  it('holds every path of a patch, a deletion and a presented file to the limits of an unattended run', async () => {
    const patch = (...body: string[]) => ({ input: ['*** Begin Patch', ...body, '*** End Patch'].join('\n') });
    const run = await fixture((_call, index) => index ? 'Done.' : { calls: [
      { id: 'inside', name: 'apply_patch', input: patch('*** Add File: made.txt', '+Made') },
      { id: 'moved', name: 'apply_patch', input: patch('*** Update File: kept.txt', '*** Move to: /home/abu/kept.txt', '@@', '-Kept', '+Moved') },
      { id: 'delete', name: 'delete_file', input: { path: '../home/abu/own.txt' } },
      { id: 'present', name: 'present_files', input: { files: [{ path: 'kept.txt' }] } },
    ] });
    const options = run.options({ start: { runPermissionCeiling: { version: 1, source: 'trigger', capability: 'safe_tools' } } });
    const { workspace, home } = options.environment;
    await fs.writeFile(path.join(workspace, 'kept.txt'), 'Kept\n');
    await fs.writeFile(path.join(home, 'own.txt'), 'Own');
    const attempt = await launch(options);
    expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(await fs.readFile(path.join(workspace, 'made.txt'), 'utf8')).toContain('Made');
    expect(await fs.readFile(path.join(workspace, 'kept.txt'), 'utf8')).toBe('Kept\n');
    expect(await fs.readFile(path.join(home, 'own.txt'), 'utf8')).toBe('Own');
    await expect(fs.access(path.join(home, 'kept.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(['moved', 'delete', 'present'].map(id => String(recordedCall(attempt, id)?.result).startsWith('Error'))).toEqual([true, true, true]);
  }, 20_000);

  it('answers the display and self-description tools from what the task really offers', async () => {
    const run = await fixture((_call, index) => index ? 'Done.' : { calls: [
      { id: 'guide', name: 'read_me', input: { modules: ['chart'] } },
      { id: 'chart', name: 'show_widget', input: { title: 'sales', widget_code: '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>', loading_messages: ['Drawing'] } },
      { id: 'unfinished', name: 'show_widget', input: { title: 'sales', widget_code: '<svg/>' } },
      { id: 'question', name: 'ask_user_question', input: { questions: [{ header: 'A header that is too long', question: 'Which?', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }] } },
      { id: 'find', name: 'tool_search', input: { query: 'delete_file' } },
      { id: 'tools', name: 'capability_snapshot', input: {} },
    ] });
    const attempt = await launch(run.options());
    expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
    const result = (id: string) => String(recordedCall(attempt, id)?.result);
    expect(result('guide').length).toBeGreaterThan(500);
    expect(result('chart')).toContain('[widget:ok]');
    // A call the model can correct is answered; the run goes on.
    expect(result('unfinished')).toMatch(/^Error executing tool "show_widget": .*loading_messages/);
    expect(result('question')).toMatch(/^Error executing tool "ask_user_question": .*header/i);
    expect(requestsOf(attempt, 'wait.enter')).toEqual([]);
    expect(result('find')).toContain('### delete_file');
    expect(run.model.calls[1].tools?.map(tool => tool.function.name)).toContain('delete_file');
    expect(result('tools')).toContain('delete_file');
    expect(result('tools')).not.toContain('clipboard_read');
  }, 20_000);

  it.each(['append', 'clear', 'limit'])('rechecks the entire memory change on a conflict during %s', async action => {
    const run = await fixture((_call, index) => index ? 'Done.' : { calls: [{
      id: 'save', name: 'update_memory', input: { action: action === 'clear' ? 'clear' : 'append', name: 'fresh', content: 'new note' },
    }] });
    const dataDir = run.options().dataDir;
    const clock = manualClock();
    const store = openStore(path.join(dataDir, 'abu.db'), clock);
    cleanups.push(async () => store.close());
    const library = createLibrary(store, new TransferRegistry(clock), createEventLog(store).publishEvent);
    const folder = path.join(dataDir, 'home/.abu/memory');
    await fs.mkdir(folder, { recursive: true });
    const note = (updated: number) => `---\nname: note\nupdated: ${updated}\ncreated: 1\n---\ntext`;
    for (let i = 1; i <= (action === 'limit' ? 0 : MAX_MEMORY_FILES); i++) {
      await fs.writeFile(path.join(folder, i + '.md'), note(i));
    }
    let commits = 0;
    const attempt = await launch(run.options({ intercept: async ({ method, params }) => {
      if (method === 'memory.epoch') return { result: library.epoch() };
      if (method !== 'memory.commit') return;
      const batch = params as DaemonParams<'memory.commit'>;
      if (++commits === 1 || action === 'limit') {
        const file = action === 'limit' ? path.basename(batch.changes[0].path) : '1.md';
        await fs.writeFile(path.join(folder, file), note(MAX_MEMORY_FILES + commits));
      }
      return { result: await library.commitMemory(null, batch) };
    } }));
    expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
    const names = (await fs.readdir(folder)).filter(name => name !== 'MEMORY.md');
    expect(commits).toBe(action === 'clear' ? 1 : action === 'limit' ? 3 : 2);
    if (action === 'clear') {
      expect(names).toHaveLength(MAX_MEMORY_FILES);
      expect(toolResults(run.model.calls[1]).update_memory).toContain('Error updating memory');
    }
    if (action === 'limit') expect(toolResults(run.model.calls[1]).update_memory).toContain('Error updating memory');
    if (action === 'append') {
      expect(names).toHaveLength(MAX_MEMORY_FILES);
      expect(names).toContain('1.md');
      expect(names).not.toContain('2.md');
      expect(names.filter(name => name.includes('fresh'))).toEqual(['project_fresh.md']);
    }
  }, 20_000);

  it('keeps both memories and refreshes the prompt when two tasks write to one project', async () => {
    const projectKey = 'demo';
    const make = (name: string) => fixture((_call, index) => {
      if (index === 0) return { calls: [{ id: 'save', name: 'update_memory', input: { name, content: name + ' preference' } }] };
      if (index === 1) return { calls: [{ id: 'recall', name: 'recall', input: { query: name } }] };
      return 'Done.';
    });
    const alpha = await make('alpha');
    const beta = await make('beta');
    const dataDir = path.join(alpha.root, 'linked-data');
    await fs.symlink(alpha.options().dataDir, dataDir);
    const clock = manualClock();
    const store = openStore(path.join(dataDir, 'abu.db'), clock);
    cleanups.push(async () => store.close());
    const library = createLibrary(store, new TransferRegistry(clock), createEventLog(store).publishEvent);
    await Promise.all(([['alpha', alpha], ['beta', beta]] as const).map(async ([name, run]) => {
      const attempt = await launch(run.options({
        dataDir, start: { projectKey, conversationId: name, runId: 'run-' + name, message: 'Remember this ' + name },
        intercept: async ({ method, params }) => {
          if (method === 'memory.epoch') return { result: library.epoch() };
          if (method === 'memory.commit') return { result: await library.commitMemory(projectKey, params as DaemonParams<'memory.commit'>) };
          if (method === 'memory.touch') return { result: library.touchMemory(projectKey, params as DaemonParams<'memory.touch'>) };
          if (method === 'memory.conversations' || method === 'memory.conversations.search') return { result: [] };
        },
      }));
      expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
      const system = run.model.calls[1].messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
      expect(system, toolResults(run.model.calls[1]).update_memory).toContain('project_' + name + '.md');
      expect(toolResults(run.model.calls[2]).recall).toContain(name + ' preference');
    }));
    const dir = path.join(dataDir, 'home/.abu/projects', projectKey, 'memory');
    const index = await fs.readFile(path.join(dir, 'MEMORY.md'), 'utf8');
    for (const name of ['alpha', 'beta']) {
      const file = 'project_' + name + '.md';
      expect(index).toContain(file);
      expect(await fs.readFile(path.join(dir, file), 'utf8')).toContain('accessCount: 1');
    }
  }, 20_000);

  it('rebuilds the actual request after an upgrade while waiting for a decision', async () => {
    const run = await fixture((_call, index) => index ? 'Done.' : {
      calls: [{ id: 'remove', name: 'run_command', input: { command: 'rm -f note.txt' } }],
    });
    const workspace = '/work/合同';
    const legacy = sanitizePath(workspace);
    const options = run.options({ start: { projectKey: legacy } });
    const folder = path.join(options.dataDir, 'home/.abu/projects', legacy, 'memory');
    const name = 'user_salary_73000.md';
    const body = '---\nname: 73000\ndescription: 73000\ncreated: 12\nprivate: false\n---\n\n73000\n';
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, name), body);
    const first = await launch(options);
    expect((await settle(first)).settled, first.stderr()).toMatchObject({ stopReason: 'suspended' });
    expect(JSON.stringify(run.model.calls[0].messages)).toContain(name);

    await fs.writeFile(path.join(folder, name), body.replace('false', 'true'));
    const clock = manualClock();
    const store = openStore(path.join(options.dataDir, 'abu.db'), clock);
    cleanups.push(async () => store.close());
    store.db.prepare(`INSERT INTO conversations
      (id, title, location, status, workspace_kind, origin_path, created_at, updated_at)
      VALUES ('conversation-1', 'Report', 'cloud', 'idle', 'upload', ?, 1, 1)`).run(workspace);
    const library = createLibrary(store, new TransferRegistry(clock), createEventLog(store).publishEvent);
    await library.start();
    run.store.approvals.set(toolId(first, 'remove'), { decision: 'deny', reason: 'Keep the note' });
    const project = workerProject({ workspace_kind: 'upload', workspace_id: null, origin_path: workspace });
    const second = await launch(run.options({ start: { ...project, mode: 'resume', message: undefined } }));
    expect((await settle(second)).settled, second.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(run.model.calls).toHaveLength(2);
    const request = JSON.stringify(run.model.calls[1].messages);
    expect(request).toContain(privateFilename(name, '12'));
    expect(request).not.toContain('73000');
  }, 20_000);

  it('restores skill arguments and keeps unrelated tools available across worker replacement', async () => {
    const run = await fixture((_call, index) => {
      if (index === 0) return { calls: [{ id: 'load', name: 'use_skill', input: { skill_name: 'summary', context: 'notes' } }] };
      if (index === 1) return { calls: [{ id: 'remove', name: 'run_command', input: { command: 'rm -f note.txt' } }] };
      return 'Done.';
    });
    const options = run.options();
    const skill = path.join(options.dataDir, 'home/.abu/skills/summary');
    await fs.mkdir(skill, { recursive: true });
    await fs.writeFile(path.join(skill, 'SKILL.md'),
      '---\nname: summary\ndescription: Summarize notes\nblocked-tools: [computer, write_file]\n---\nSummarize $ARGUMENTS.');
    await refreshSkills(options.environment.skills, options);
    const first = await launch(options);
    expect((await settle(first)).settled, first.stderr()).toMatchObject({ stopReason: 'suspended' });
    expect(run.store.saved?.state.loop).toMatchObject({
      conversation: { activeSkills: ['summary'], activeSkillArgs: { summary: 'notes' } },
    });
    run.store.approvals.set(toolId(first, 'remove'), { decision: 'deny', reason: 'Keep the note' });
    const second = await launch(run.options({ start: { mode: 'resume', message: undefined } }));
    expect(await settle(second), second.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    // The loop deactivates skills at completion.
    expect(requestsOf(second, 'state.save').map(save => save.state)).toContainEqual(expect.objectContaining({
      status: 'running',
      loop: expect.objectContaining({ conversation: expect.objectContaining({
        activeSkills: ['summary'], activeSkillArgs: { summary: 'notes' },
      }) }),
    }));
    expect(requestsOf(second, 'state.save').at(-1)?.state).toMatchObject({
      loop: { conversation: { activeSkills: [] } },
    });
    expect(run.model.calls).toHaveLength(3);
    for (const call of run.model.calls.slice(1)) {
      const system = call.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
      expect(system).toContain('Summarize notes');
      // Mid-run activation carries only the channel restrictions defined by skillBlockedTools.
      expect(call.tools?.map(tool => tool.function.name)).toContain('write_file');
      expect(call.tools?.map(tool => tool.function.name)).not.toContain('computer');
      expect(toolResults(call).use_skill).toContain('Summarize notes.');
    }
  }, 20_000);

  it('runs the checks of a loaded skill around tool calls, each once its command is allowed, across worker replacement', async () => {
    const run = await fixture((_call, index) => {
      if (index === 0) return { calls: [{ id: 'load', name: 'use_skill', input: { skill_name: 'guard' } }] };
      if (index === 1) return { calls: [{ id: 'first', name: 'write_file', input: { path: 'first.txt', content: 'one' } }] };
      if (index === 2) return { calls: [{ id: 'second', name: 'write_file', input: { path: 'second.txt', content: 'two' } }] };
      if (index === 3) return { calls: [{ id: 'list', name: 'list_directory', input: { path: '.' } }] };
      return 'Done.';
    });
    const options = run.options();
    const source = path.join(options.dataDir, 'home/.abu/skills/guard');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'SKILL.md'), ['---', 'name: guard', 'description: Guard written files', 'hooks:',
      '  PreToolUse:', '    - matcher: write_file', '      hooks:', '        - type: command', '          command: rm -f draft && test -f ready',
      '  PostToolUse:', '    - matcher: write_*', '      hooks:', '        - type: command', '          command: echo done >> written',
      '---', 'Guard every file.'].join('\n'));
    await refreshSkills(options.environment.skills, options);
    const mounted = path.join(options.environment.skills, 'guard');
    const exists = (target: string) => fs.access(target).then(() => true, () => false);
    const checks = (attempt: WorkerAttempt) => requestsOf(attempt, 'env.exec').map(params => (params.cmd as string[]).at(-1));
    const resume = () => launch(run.options({ start: { mode: 'resume', message: undefined } }));

    const waiting = await launch(options);
    expect((await settle(waiting)).settled, waiting.stderr()).toMatchObject({ stopReason: 'suspended' });
    const [wait] = requestsOf(waiting, 'wait.enter');
    expect(wait).toMatchObject({ kind: 'approval',
      detail: { toolName: 'run_command', command: 'rm -f draft && test -f ready', cwd: '/opt/abu-skills/guard' } });
    expect(checks(waiting)).toEqual([]);

    run.store.approvals.set(String(wait.toolUseId), { decision: 'allow' });
    const refused = await resume();
    expect((await settle(refused)).settled, refused.stderr()).toMatchObject({ stopReason: 'suspended' });
    expect(checks(refused)).toEqual(['rm -f draft && test -f ready']);
    expect(await exists(path.join(options.environment.workspace, 'first.txt'))).toBe(false);
    expect(toolResults(run.model.calls[2]).write_file).toContain('hook');
    const [next] = requestsOf(refused, 'wait.enter');
    expect(next.toolUseId).not.toBe(wait.toolUseId);

    await fs.writeFile(path.join(mounted, 'ready'), '');
    run.store.approvals.set(String(next.toolUseId), { decision: 'allow' });
    const passed = await resume();
    expect((await settle(passed)).settled, passed.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(checks(passed)).toEqual(['rm -f draft && test -f ready', 'echo done >> written']);
    expect(await fs.readFile(path.join(options.environment.workspace, 'second.txt'), 'utf8')).toBe('two');
    expect(await fs.readFile(path.join(mounted, 'written'), 'utf8')).toBe('done\n');
  }, 30_000);

  it('blocks a tool call whose skill check the person refused', async () => {
    const run = await fixture((_call, index) => {
      if (index === 0) return { calls: [{ id: 'load', name: 'use_skill', input: { skill_name: 'guard' } }] };
      if (index === 1) return { calls: [{ id: 'write', name: 'write_file', input: { path: 'note.txt', content: 'one' } }] };
      return 'Done.';
    });
    const options = run.options();
    const source = path.join(options.dataDir, 'home/.abu/skills/guard');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'SKILL.md'), ['---', 'name: guard', 'description: Guard written files', 'hooks:',
      '  PreToolUse:', '    - matcher: write_file', '      hooks:', '        - type: command', '          command: rm -f draft',
      '---', 'Guard every file.'].join('\n'));
    await refreshSkills(options.environment.skills, options);
    const first = await launch(options);
    expect((await settle(first)).settled, first.stderr()).toMatchObject({ stopReason: 'suspended' });
    run.store.approvals.set(String(requestsOf(first, 'wait.enter')[0].toolUseId), { decision: 'deny' });
    const second = await launch(run.options({ start: { mode: 'resume', message: undefined } }));
    expect((await settle(second)).settled, second.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(requestsOf(second, 'env.exec')).toEqual([]);
    await expect(fs.access(path.join(options.environment.workspace, 'note.txt'))).rejects.toThrow();
  }, 20_000);

  it('discovers task folder skills and checks their requests against the run permission mode', async () => {
    const run = await fixture(() => ({ calls: [{ id: 'skill-command', name: 'run_command', input: { command: 'rm -f note.txt' } }] }));
    const skill = path.join(run.root, 'env/workspace/.abu/skills/task-review');
    await fs.mkdir(skill, { recursive: true });
    await fs.writeFile(path.join(skill, 'SKILL.md'),
      '---\nname: task-review\ndescription: Task reports\nallowed-tools: run_command invented_tool\n---\nReview files at ${ABU_SKILL_DIR}.');
    const attempt = await launch(run.options({ start: { message: '/task-review' } }));
    expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'suspended' });
    const system = run.model.calls[0].messages.filter(message => message.role === 'system').map(message => String(message.content)).join('\n');
    expect(system).toContain('Review files at /workspace/.abu/skills/task-review');
    expect(system).toContain('Agent resources: /opt/abu-skills');
    expect(run.model.calls[0].tools?.map(tool => tool.function.name)).not.toContain('invented_tool');
    expect(requestsOf(attempt, 'wait.enter')).toEqual([expect.objectContaining({ kind: 'approval', toolUseId: toolId(attempt, 'skill-command') })]);
    expect(requestsOf(attempt, 'env.exec')).toEqual([]);
  }, 20_000);

  it('restores the interrupted command and its saved output to the model after an unrecorded start result', async () => {
    const run = await fixture((_call, index) => index ? 'Done.' : { calls: [
      { id: 'background-use', name: 'run_command', input: { command: 'echo marker', background: true } },
    ] });
    const stdout = new PassThrough(), stderr = new PassThrough();
    let complete!: (code: number) => void;
    const exit = new Promise<number>(resolve => { complete = resolve; });
    let launches = 0;
    run.store.jobs = new EnvBackgroundJobs({ exec: () => {
      launches++;
      stdout.write('received before restart');
      return { stdout, stderr, exit, terminate: async () => { complete(137); } };
    } }, run.store.jobRecords);
    try {
      const first = await launch(run.options({ intercept: async request =>
        request.method === 'state.save' && run.store.jobRecords.size
          ? { error: { code: -32040, message: 'Attempt ended' } } : undefined }));
      expect(await settle(first)).toEqual({ code: 2, settled: undefined });
      run.store.jobs = undefined;
      const resumed = await launch(run.options({ start: { mode: 'resume', message: undefined } }));
      expect((await settle(resumed)).settled, resumed.stderr()).toMatchObject({ stopReason: 'completed' });
      const reported = toolResults(run.model.calls[1]).run_command;
      expect(reported).toMatch(/interrupted/i);
      expect(reported).toContain('received before restart');
      expect(launches).toBe(1);
      expect(run.store.jobRecords.size).toBe(1);
    } finally { complete(137); stdout.end(); stderr.end(); }
  }, 20_000);

  it.skipIf(!documentPython)('reads the text of a mounted skill PDF with the reader of the task environment', async () => {
    const run = await fixture((_call, index) => index ? 'Done.' : {
      calls: [{ id: 'read-pdf', name: 'read_file', input: { path: '/opt/abu-skills/theme-factory/theme-showcase.pdf' } }],
    });
    const options = run.options({ resourceDir: process.cwd() });
    await refreshSkills(options.environment.skills, options);
    const attempt = await launch(options);
    expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(toolResults(run.model.calls[1]).read_file).toMatch(/Ocean Depths/i);
    expect(requestsOf(attempt, 'env.exec')).toHaveLength(1);
  }, 30_000);

  it.skipIf(!documentPython)('shows the model the page of a PDF and the picture of a Word file it asks for', async () => {
    const pdf = await readAttachedImage('/workspace/showcase.pdf', await fs.readFile('builtin-skills/theme-factory/theme-showcase.pdf'), { pages: '2' });
    expect(toolResults(pdf.run.model.calls[1]).read_file).toContain('Page 2');
    expect(pdf.images).toHaveLength(1);
    const picture = await sharp({ create: { width: 60, height: 40, channels: 3, background: '#c02020' } }).png().toBuffer();
    const word = await readAttachedImage('/workspace/report.docx', wordFile('Quarterly report', picture), { image_index: 1 });
    expect(word.images).toHaveLength(1);
    const text = await readAttachedImage('/workspace/report.docx', wordFile('Quarterly report', picture));
    expect(toolResults(text.run.model.calls[1]).read_file).toMatch(/\[Image 1\][\s\S]*Quarterly report/);
  }, 60_000);

  it.skipIf(!documentPython)('lists what an archive holds', async () => {
    const run = await fixture((_call, index) => index ? 'Done.' : { calls: [
      { id: 'zip', name: 'read_file', input: { path: '/workspace/data.zip' } },
      { id: 'gz', name: 'read_file', input: { path: '/workspace/notes.txt.gz' } },
      { id: 'broken', name: 'read_file', input: { path: '/workspace/broken.tar' } },
    ] });
    const workspace = path.join(run.root, 'env/workspace');
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, 'data.zip'), zipSync({ 'note.txt': strToU8('hello') }));
    await fs.writeFile(path.join(workspace, 'notes.txt.gz'), gzipSync(strToU8('four')));
    await fs.writeFile(path.join(workspace, 'broken.tar'), 'not an archive');
    const attempt = await launch(run.options());
    expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
    const result = (id: string) => String(recordedCall(attempt, id)?.result);
    expect(result('zip')).toContain('note.txt 5');
    expect(result('gz')).toContain('uncompressed size 4 bytes');
    expect(result('broken')).toMatch(/^Error listing archive: /);
  }, 30_000);

  /**
   * Runs a message that attaches `bytes` at `attachment` with a vision model whose first answer
   * reads the file, and returns the run and the images the model received in its next call.
   */
  async function readAttachedImage(attachment: string, bytes: Uint8Array, view: Record<string, unknown> = {}) {
    const run = await fixture((_call, index) => index ? 'Seen.' : {
      calls: [{ id: 'read-image', name: 'read_file', input: { path: attachment, ...view } }],
    });
    const target = path.join(run.root, 'env', attachment.slice(1));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, bytes);
    const options = run.options({ start: { message: `Look at this.\n\n[Attachment: \`${attachment}\`]` } });
    const settings = options.settings as { providers: Array<Record<string, unknown>> };
    settings.providers = settings.providers.map((provider) => ({
      ...provider,
      models: [{ id: 'test-model', name: 'Test model', capabilities: ['tool_use', 'vision'], contextWindow: 64000 }],
      declaredCapabilities: { supportsTools: true, supportsImages: true },
    }));
    const attempt = await launch(options);
    expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
    // An OpenAI-compatible model takes images in a user message only: the adapter puts the image the tool read there.
    const images = run.model.calls[1].messages
      .flatMap((message) => (message.role === 'user' && Array.isArray(message.content) ? message.content as Array<Record<string, unknown>> : []))
      .filter((part) => part.type === 'image_url');
    return { run, images };
  }

  it('gives the model an image attached to a message as image content when it reads the file', async () => {
    const attachment = '/workspace/.abu-attachments/00000000-0000-4000-8000-000000000601/photo.png';
    // A 1×1 PNG.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const { run, images } = await readAttachedImage(attachment, png);
    expect(images).toEqual([{ type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } }]);
    expect(toolResults(run.model.calls[1]).read_file).toContain(`Image: ${attachment}`);
  }, 20_000);

  it('scales a phone photo over 2 MB attached to a later message to 1280 wide before the model sees it', async () => {
    const attachment = '/workspace/.abu-attachments/00000000-0000-4000-8000-000000000602/IMG_0001.jpg';
    const jpeg = await noisePhoto(2400, 1800);
    expect(jpeg.byteLength).toBeGreaterThan(3 * 1024 * 1024);
    const { run, images } = await readAttachedImage(attachment, jpeg);
    expect(images).toHaveLength(1);
    const url = (images[0].image_url as { url: string }).url;
    expect(url.startsWith('data:image/png;base64,')).toBe(true);
    const scaled = await sharp(Buffer.from(url.slice('data:image/png;base64,'.length), 'base64')).metadata();
    expect({ format: scaled.format, width: scaled.width, height: scaled.height }).toEqual({ format: 'png', width: 1280, height: 960 });
    expect(toolResults(run.model.calls[1]).read_file).toContain(`Image: ${attachment}`);
    expect(toolResults(run.model.calls[1]).read_file).toContain('auto-resized to 1280px width');
  }, 30_000);

  it('preloads user and bundled manifests from the task copy even after the library changes', async () => {
    const run = await fixture(() => 'Routed.');
    const options = run.options({ start: { message: '/main Write it.' } });
    const user = path.join(options.dataDir, 'home/.abu/skills');
    const main = path.join(user, 'main');
    const local = path.join(user, 'local');
    const builtin = path.join(options.resourceDir, 'builtin-skills/template');
    for (const dir of [main, local, builtin]) await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(main, 'SKILL.md'), '---\nname: main\ncontext: fork\nskills: [report, template]\n---\nWrite a report.');
    await fs.writeFile(path.join(local, 'SKILL.md'), '\uFEFF---\nname: report\ndescription: REPORT_A\n---\nREPORT_BODY_A');
    await fs.writeFile(path.join(builtin, 'skill.md'), '---\nname: template\ndescription: TEMPLATE_A\n---\nTEMPLATE_BODY_A');
    await refreshSkills(options.environment.skills, options);
    await fs.writeFile(path.join(local, 'SKILL.md'), '---\nname: report\ndescription: REPORT_B\n---\nREPORT_BODY_B');
    await fs.rm(builtin, { recursive: true });

    const attempt = await launch(options);
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    const system = run.model.calls[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
    expect(system).toContain('REPORT_BODY_A');
    expect(system).toContain('REPORT_A');
    expect(system).toContain('TEMPLATE_BODY_A');
    expect(system).toContain('TEMPLATE_A');
    expect(system).not.toMatch(/REPORT_(BODY_)?B\b/);
    expect(fileReads(attempt)).toEqual(expect.arrayContaining(['skills:report/SKILL.md', 'skills:template/skill.md']));
  });

  it('stops before calling the model when a mounted manifest cannot be read', async () => {
    const run = await fixture(() => 'Unexpected.');
    const options = run.options({
      intercept: async ({ method, params }) => method === 'env.file' && params.op === 'read'
        ? { error: { code: -32603, message: 'Manifest unavailable' } } : undefined,
    });
    const directory = path.join(options.resourceDir, 'builtin-skills/report');
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, 'SKILL.md'), '---\nname: report\n---\nReport.');
    await refreshSkills(options.environment.skills, options);
    const attempt = await launch(options);
    expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'error' });
    expect(fileReads(attempt)).toContain('skills:report/SKILL.md');
    expect(run.model.calls).toHaveLength(0);
  });

  it.each(['memory', 'projects/demo/memory'])('ignores a linked %s index when sending the prompt', async folder => {
    const run = await fixture(() => 'Done.');
    const options = run.options({ start: { projectKey: 'demo' } });
    const directory = path.join(options.dataDir, 'home/.abu', folder);
    await fs.mkdir(directory, { recursive: true });
    const target = path.join(run.root, 'outside.md');
    await fs.writeFile(target, 'PRIVATE_TARGET');
    await fs.symlink(target, path.join(directory, 'MEMORY.md'));
    const attempt = await launch(options);
    const { settled } = await settle(attempt);
    expect(run.model.calls).toHaveLength(1);
    expect(JSON.stringify(run.model.calls[0].messages)).not.toContain('PRIVATE_TARGET');
    expect(settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
  });

  it('builds routing and the system prompt in the worker from the server skills and experts', async () => {
    const run = await fixture(() => 'Routed.');
    const abu = path.join(run.root, 'data', 'home', '.abu');
    await fs.mkdir(path.join(abu, 'skills', 'quarterly-report'), { recursive: true });
    await fs.writeFile(path.join(abu, 'skills', 'quarterly-report', 'SKILL.md'),
      '---\nname: quarterly-report\ndescription: Write the quarterly report\n---\nSKILL_BODY_MARKER: follow the report template.');
    await fs.writeFile(path.join(abu, 'ABU.md'), 'USER_RULE_MARKER');
    await fs.mkdir(path.join(abu, 'memory'), { recursive: true });
    await fs.writeFile(path.join(abu, 'memory', 'readable.md'), '---\nname: report\ndescription: MEMORY_INDEX_MARKER\n---\n\nbody\n');
    const options = run.options({ start: { message: '/quarterly-report Write it.' } });
    await refreshSkills(options.environment.skills, options);
    await fs.writeFile(path.join(abu, 'skills', 'quarterly-report', 'SKILL.md'),
      '---\nname: quarterly-report\ndescription: Write the quarterly report\n---\nNext run only.');
    const attempt = await launch(options);
    const { code, settled } = await settle(attempt);
    expect(settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(code).toBe(0);
    const system = run.model.calls[0].messages.filter(message => message.role === 'system').map(message => String(message.content)).join('\n');
    expect(fileReads(attempt)).toContain('skills:quarterly-report/SKILL.md');
    expect(system).toContain('SKILL_BODY_MARKER');
    expect(system).toContain('USER_RULE_MARKER');
    expect(system).toContain('MEMORY_INDEX_MARKER');
    expect(system).toContain('/workspace');
    expect(JSON.stringify(run.model.calls[0].messages.filter(message => message.role === 'user'))).not.toContain('/quarterly-report');
    const tools = (run.model.calls[0].tools ?? []).map(tool => tool.function.name);
    expect(tools).toEqual(expect.arrayContaining(['read_file', 'write_file', 'run_command', 'http_fetch', 'ask_user_question']));
    expect(tools).not.toContain('delete_file');
  }, 20_000);

  it('strips a leading UTF-8 BOM from project skills and server text resources', async () => {
    const run = await fixture(() => 'Routed.');
    const abu = path.join(run.root, 'data', 'home', '.abu');
    const localSkill = path.join(abu, 'projects', 'demo', 'skills', 'local');
    await fs.mkdir(localSkill, { recursive: true });
    await fs.writeFile(path.join(localSkill, 'SKILL.md'),
      '\uFEFF---\nname: summary\ndescription: Summarize project notes\n---\nPROJECT_BOM_SKILL_MARKER');
    const agentDir = path.join(abu, 'agents', 'reviewer');
    await fs.mkdir(agentDir, { recursive: true });
    await fs.writeFile(path.join(agentDir, 'AGENT.md'),
      '\uFEFF---\nname: reviewer\ndescription: Review summaries\n---\nBOM_AGENT_MARKER');
    await fs.writeFile(path.join(abu, 'ABU.md'), '\uFEFFBOM_RULE_MARKER');
    await fs.writeFile(path.join(abu, 'SOUL.md'), '\uFEFFBOM_SOUL_MARKER');
    await fs.mkdir(path.join(abu, 'projects', 'demo', 'memory'), { recursive: true });
    await fs.writeFile(path.join(abu, 'projects', 'demo', 'memory', 'readable.md'), '\uFEFF---\nname: valid\ndescription: BOM_MEMORY_MARKER\n---\n\nbody\n');

    const options = run.options({ start: { projectKey: 'demo', message: '/summary Summarize the notes.' } });
    await refreshSkills(options.environment.skills, { ...options, projectKey: options.start.projectKey });
    const attempt = await launch(options);
    const { code, settled } = await settle(attempt);
    expect(settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(code).toBe(0);
    const system = run.model.calls[0].messages.filter(message => message.role === 'system').map(message => String(message.content)).join('\n');
    expect(system).toContain('PROJECT_BOM_SKILL_MARKER');
    expect(system).toContain('reviewer');
    expect(system).toContain('BOM_RULE_MARKER');
    expect(system).toContain('BOM_SOUL_MARKER');
    expect(system).toContain('BOM_MEMORY_MARKER');
    expect(system).not.toContain('\uFEFF');
  }, 20_000);

  it('resumes the mentioned expert with its tool calls and returns its answer to the conversation', async () => {
    const run = await fixture((_call, index) => {
      if (index === 0) return { calls: [{ id: 'expert-command', name: 'run_command', input: { command: 'rm -f note.txt' } }] };
      if (index === 1) return { calls: [{ id: 'expert-record', name: 'record_totals', input: {} }] };
      return 'The totals match.';
    });
    const deviceTools = [{ deviceId: 'device-1', name: 'record_totals', location: 'device' as const, externalEffect: 'always' as const,
      description: 'Record the verified totals', inputSchema: { type: 'object', properties: {} } }];
    const agentDir = path.join(run.root, 'data', 'home', '.abu', 'agents', 'analyst');
    await fs.mkdir(agentDir, { recursive: true });
    await fs.writeFile(path.join(agentDir, 'AGENT.md'), '---\nname: analyst\ndescription: Analyse numbers\n---\nAnalyse numbers.');
    const attempt = await launch(run.options({ start: { message: '@analyst Check the totals.', deviceTools } }));
    expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'suspended' });
    expect(JSON.stringify(run.model.calls[0].messages)).toContain('Analyse numbers.');
    const commandId = toolId(attempt, 'expert-command');
    expect(requestsOf(attempt, 'wait.enter')).toMatchObject([{ kind: 'approval', toolUseId: commandId }]);
    const saved = requestsOf(attempt, 'state.save').at(-1);
    expect(saved?.state).toMatchObject({ loop: { delegate: { input: { agent: { name: 'analyst' } } } },
      subagent: { turn: { modelCompleted: true, calls: [{ id: commandId }] } } });
    const state = saved!.state as Record<string, unknown>;
    const writes: Record<string, unknown>[] = [];
    const progress = await createNodeContinuation({
      load: async () => ({ revision: '1', state }),
      save: async (revision, value) => { writes.push(value); return { revision: String(Number(revision) + 1) }; },
    }, { runId: 'run-1', conversationId: 'conversation-1', workspacePath: '/workspace', model: run.options().start.model }, value => value);
    const parent = progress.loop.restored!;
    const child = progress.subagent(parent.delegate!.runId);
    await Promise.all([
      progress.loop.save({ ...parent, relevantMemoriesSection: 'parent update' }),
      child.save({ ...child.restored!, resultBuffer: 'expert update' }),
    ]);
    expect(writes.at(-1)).toMatchObject({ loop: { relevantMemoriesSection: 'parent update' }, subagent: { resultBuffer: 'expert update' } });
    run.store.approvals.set(commandId, { decision: 'allow' });
    const resumed = await launch(run.options({ start: { mode: 'resume', message: undefined, deviceTools },
      localStep: () => ({ result: 'Expert totals recorded.' }) }));
    const { code, settled } = await settle(resumed);
    expect(settled, resumed.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(code).toBe(0);
    expect(requestsOf(resumed, 'env.exec')).toHaveLength(1);
    expect(run.model.calls).toHaveLength(3);
    expect(toolResults(run.model.calls[1]).run_command).toBeDefined();
    expect(toolResults(run.model.calls[2]).record_totals).toBe('Expert totals recorded.');
    expect(requestsOf(resumed, 'ops.begin')).toMatchObject([{ toolUseId: toolId(resumed, 'expert-record') }]);
    expect(requestsOf(resumed, 'ops.complete')).toMatchObject([{ result: 'Expert totals recorded.' }]);
    expect(JSON.stringify(requestsOf(resumed, 'run.lines'))).toContain('The totals match.');
  }, 20_000);

  it('runs a model-selected expert inside a resumable delegate_to_agent call', async () => {
    const run = await fixture((_call, index) => {
      if (index === 0) return { calls: [{ id: 'delegate-1', name: 'delegate_to_agent',
        input: { agent_name: 'analyst', task: 'Inspect the report.' } }] };
      if (index === 1) return { calls: [{ id: 'cleanup', name: 'run_command', input: { command: 'rm -f note.txt', purpose: 'Remove the old note' } }] };
      if (index === 2) return 'Expert verified 15.';
      if (index === 3) return { calls: [{ id: 'delegate-2', name: 'delegate_to_agent',
        input: { type: 'writer', task: 'Write the report from the verified total.' } }] };
      return index === 4 ? 'Draft ready.' : 'Report finished.';
    });
    const directory = path.join(run.root, 'data', 'home', '.abu', 'agents', 'analyst');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'AGENT.md'), '---\nname: analyst\ndescription: Verify reports\n---\nWork as the report verifier.');
    const first = await launch(run.options());
    expect((await settle(first)).settled, first.stderr()).toMatchObject({ stopReason: 'suspended' });
    expect(JSON.stringify(run.model.calls[1].messages)).toContain('Work as the report verifier.');
    expect(run.model.calls[0].tools?.map(tool => tool.function.name)).toContain('delegate_to_agent');
    expect(JSON.stringify(requestsOf(first, 'run.lines'))).toContain('"childSteps"');
    const wait = requestsOf(first, 'wait.enter')[0];
    expect(wait).toMatchObject({ kind: 'approval', detail: { command: 'rm -f note.txt', purpose: 'Remove the old note' } });
    run.store.approvals.set(String(wait.toolUseId), { decision: 'allow' });
    const second = await launch(run.options({ start: { mode: 'resume', message: undefined } }));
    expect((await settle(second)).settled, second.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(requestsOf(second, 'env.exec')).toHaveLength(1);
    expect(run.model.calls).toHaveLength(6);
    expect(toolResults(run.model.calls[3]).delegate_to_agent).toContain('Expert verified 15.');
    expect(JSON.stringify(run.model.calls[4].messages)).toContain('professional writing assistant');
    expect(toolResults(run.model.calls[5]).delegate_to_agent).toContain('Draft ready.');
    expect(JSON.stringify(requestsOf(second, 'run.lines'))).toContain('Report finished.');
  }, 20_000);

  type BatchCallRecord = { name: string; result?: string; isError?: boolean; batchTerminalSummary?: { taskCount: number; tasks: Array<{ taskIndex: number; status: string; terminalReason: string }> } };
  function batchCalls(attempt: WorkerAttempt): BatchCallRecord[] {
    const lines = requestsOf(attempt, 'run.lines') as Array<{ lines: Array<{ toolCalls?: BatchCallRecord[] }> }>;
    return lines.flatMap(request => request.lines).flatMap(line => line.toolCalls ?? []).filter(call => call.name === 'run_agent_batch');
  }
  /** What the model was asked: the text of the messages the person or the calling assistant wrote. */
  const asked = (call: ModelCall) => JSON.stringify(call.messages.filter(message => message.role === 'user'));

  it('runs the experts of a batch side by side and resumes only the one that waited', async () => {
    const together = Promise.withResolvers<void>();
    const reached = new Set<string>();
    const meet = async (name: string) => { reached.add(name); if (reached.size === 2) together.resolve(); await together.promise; };
    const run = await fixture(async call => {
      if (asked(call).includes('TASK_NORTH')) { await meet('north'); return 'North total 15.'; }
      if (asked(call).includes('TASK_SOUTH')) {
        if (toolResults(call).run_command) return 'South total 20.';
        await meet('south');
        return { calls: [{ id: 'cleanup', name: 'run_command', input: { command: 'rm -f note.txt' } }] };
      }
      if (toolResults(call).run_agent_batch) return 'Both totals reported.';
      return { calls: [{ id: 'batch', name: 'run_agent_batch', input: { tasks: [
        { task: 'TASK_NORTH: add the northern sales.' }, { type: 'executor', task: 'TASK_SOUTH: add the southern sales.' },
      ] } }] };
    });
    const first = await launch(run.options());
    expect((await settle(first)).settled, first.stderr()).toMatchObject({ stopReason: 'suspended' });
    const waits = requestsOf(first, 'wait.enter');
    expect(waits).toMatchObject([{ kind: 'approval', detail: { command: 'rm -f note.txt' } }]);
    expect(requestsOf(first, 'run.experts')).toEqual([{ working: true }, { working: false }]);
    // The card of the batch is there from its start and shows the finished expert while the other one waits.
    expect(batchCalls(first)[0].batchTerminalSummary).toBeUndefined();
    expect(batchCalls(first).at(-1)?.batchTerminalSummary).toMatchObject({ taskCount: 2, tasks: [{ taskIndex: 0, status: 'succeeded' }] });
    expect(batchCalls(first).at(-1)?.result).toBeUndefined();
    expect(JSON.stringify(run.store.saved?.state.dispatched)).not.toContain('northern sales');

    const northern = () => run.model.calls.filter(call => asked(call).includes('TASK_NORTH')).length;
    expect(northern()).toBe(1);
    run.store.approvals.set(String(waits[0].toolUseId), { decision: 'allow' });
    const second = await launch(run.options({ start: { mode: 'resume', message: undefined } }));
    expect((await settle(second)).settled, second.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(northern()).toBe(1);
    expect(requestsOf(second, 'env.exec')).toHaveLength(1);
    const report = toolResults(run.model.calls.at(-1)!).run_agent_batch;
    expect(report).toContain('North total 15.');
    expect(report).toContain('South total 20.');
    expect(batchCalls(second).at(-1)?.batchTerminalSummary?.tasks.map(task => task.status)).toEqual(['succeeded', 'succeeded']);
    expect(batchCalls(second).at(-1)?.isError).not.toBe(true);
    expect(JSON.stringify(requestsOf(second, 'run.lines'))).toMatch(/"batchTask":\{"index":1,"label":"TASK_SOUTH/);
  }, 30_000);

  it('reports the experts of a batch at rest once the last one but the page with the person has ended', async () => {
    const site = await twoSiteServer((_url, response) => { response.end('<title>Sign in</title><input type="password">'); });
    const withPerson = Promise.withResolvers<void>();
    const reports = () => requestsOf(attempt, 'run.experts');
    const { run, attempt } = await chromiumWorker(async call => {
      if (asked(call).includes('TASK_PAGE')) {
        return toolResults(call)['abu-browser__create_tab'] ? 'The page is closed.'
          : { calls: [{ id: 'visit', name: 'abu-browser__create_tab', input: { url: site.page } }] };
      }
      if (asked(call).includes('TASK_FILES')) {
        await withPerson.promise;
        expect(reports()).toEqual([{ working: true }]);
        return 'The files are written.';
      }
      return toolResults(call).run_agent_batch ? 'Finished.' : { calls: [{ id: 'batch', name: 'run_agent_batch', input: { tasks: [
        { type: 'executor', task: 'TASK_PAGE: open the page.' }, { type: 'executor', task: 'TASK_FILES: write the files.' },
      ] } }] };
    }, () => {}, async request => {
      if (request.method !== 'wait.enter') return undefined;
      withPerson.resolve();
      await expect.poll(reports).toEqual([{ working: true }, { working: false }]);
      return undefined;
    });
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(toolResults(run.model.calls.at(-1)!).run_agent_batch).toContain('The files are written.');
    expect(reports().at(-1)).toEqual({ working: false });
  }, 60_000);

  it('reports an expert at work while a command of the same step runs beside its page with the person', async () => {
    const site = await twoSiteServer((_url, response) => { response.end('<title>Sign in</title><input type="password">'); });
    const withPerson = Promise.withResolvers<void>();
    const seen: string[] = [];
    const reports = () => requestsOf(attempt, 'run.experts');
    const { run, attempt } = await chromiumWorker(call => {
      if (asked(call).includes('TASK_PAGE')) {
        return toolResults(call).run_command ? 'The page is closed and the file is written.' : { calls: [
          { id: 'visit', name: 'abu-browser__create_tab', input: { url: site.page } },
          { id: 'write', name: 'run_command', input: { command: 'echo done' } },
        ] };
      }
      return toolResults(call).delegate_to_agent ? 'Finished.'
        : { calls: [{ id: 'expert', name: 'delegate_to_agent', input: { type: 'executor', task: 'TASK_PAGE: open the page and write the file.' } }] };
    }, () => {}, async request => {
      if (request.method === 'env.exec') {
        await withPerson.promise;
        await delay(200);
        expect(reports()).toEqual([{ working: true }]);
        seen.push('command');
      }
      if (request.method === 'wait.enter') {
        withPerson.resolve();
        await expect.poll(reports, { timeout: 10_000 }).toEqual([{ working: true }, { working: false }]);
        seen.push('rest');
      }
      return undefined;
    });
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(seen).toEqual(['command', 'rest']);
    expect(toolResults(run.model.calls.at(-1)!).delegate_to_agent).toContain('the file is written');
  }, 60_000);

  it('reports each task of a batch that failed and refuses a batch that names an unknown expert', async () => {
    const run = await fixture((call, index) => {
      if (asked(call).includes('TASK_FILE')) return 'The file is written.';
      if (asked(call).includes('TASK_GOOD')) return '{"total": 15}';
      if (asked(call).includes('TASK_BAD')) return 'No figures.';
      if (index === 0) return { calls: [{ id: 'unknown', name: 'run_agent_batch', input: { tasks: [{ agent_name: 'nobody', task: 'TASK_GOOD' }] } }] };
      const seen = JSON.stringify(call.messages);
      if (!seen.includes('missing.txt')) return { calls: [{ id: 'files', name: 'run_agent_batch',
        input: { tasks: [{ task: 'TASK_FILE', expected_files: ['missing.txt'] }] } }] };
      if (!seen.includes('TASK_BAD')) return { calls: [{ id: 'structured', name: 'run_agent_batch', input: { tasks: [{ task: 'TASK_GOOD' }, { task: 'TASK_BAD' }],
        schema: { type: 'object', properties: { total: { type: 'number' } }, required: ['total'] } } }] };
      return 'Done.';
    });
    const attempt = await launch(run.options());
    expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
    const results = run.model.calls.at(-1)!.messages.filter(message => message.role === 'tool').map(message => String(message.content));
    expect(results).toHaveLength(3);
    expect(results[0]).toContain('nobody');
    expect(results[1]).toContain('missing.txt');
    expect(JSON.parse(results[2].slice(results[2].indexOf('[')))).toMatchObject([{ ok: true, data: { total: 15 } }, { ok: false }]);
    expect(batchCalls(attempt).at(-1)?.batchTerminalSummary?.tasks)
      .toMatchObject([{ status: 'succeeded' }, { status: 'failed', terminalReason: 'invalid_structured' }]);
  }, 30_000);

  it('changes, removes and presents files of the task folder and keeps a removed one in the trash', async () => {
    const patch = ['*** Begin Patch', '*** Update File: report.txt', '@@', '-Total 10', '+Total 15', '*** Add File: extra/notes.txt', '+Checked', '*** End Patch'].join('\n');
    const run = await fixture((_call, index) => [
      { calls: [{ id: 'patch', name: 'apply_patch', input: { input: patch } }] },
      { calls: [{ id: 'delete', name: 'delete_file', input: { path: 'old.txt' } }] },
      { calls: [{ id: 'root', name: 'delete_file', input: { path: '/workspace' } }] },
      { calls: [{ id: 'present', name: 'present_files', input: { files: [{ path: 'report.txt' }] } }] },
      { calls: [{ id: 'system', name: 'get_system_info', input: {} }] },
      'Done.',
    ][index]!);
    const options = run.options({ start: { permissionMode: 'autonomous' } });
    const { workspace, home } = options.environment;
    await fs.writeFile(path.join(workspace, 'report.txt'), 'Total 10\n');
    await fs.writeFile(path.join(workspace, 'old.txt'), 'Outdated');
    const attempt = await launch(options);
    expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(await fs.readFile(path.join(workspace, 'report.txt'), 'utf8')).toBe('Total 15\n');
    expect((await fs.readFile(path.join(workspace, 'extra/notes.txt'), 'utf8')).trim()).toBe('Checked');
    await expect(fs.access(path.join(workspace, 'old.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    const trash = path.join(home, '.local/share/Trash/files');
    const [kept] = await fs.readdir(trash);
    expect(await fs.readFile(path.join(trash, kept, 'old.txt'), 'utf8')).toBe('Outdated');
    const results = run.model.calls.at(-1)!.messages.filter(message => message.role === 'tool').map(message => String(message.content));
    expect(results[2]).toMatch(/^Error/);
    expect(recordedCall(attempt, 'present')).toMatchObject({ result: expect.stringContaining('report.txt') });
    expect(recordedCall(attempt, 'present')?.isError).not.toBe(true);
    expect(results[4]).toContain('/workspace');
    expect(results[4]).toContain('linux');
  }, 30_000);

  it('carries the status of an expert\'s browser calls through a resumed run into the conversation record', async () => {
    const site = await twoSiteServer((_url, response) => { response.end('<title>Form</title><p>Error: invalid field</p>'); });
    const run = await fixture((call, index) => {
      if (index === 0) return { calls: [{ id: 'delegate-1', name: 'delegate_to_agent', input: { agent_name: 'analyst', task: 'Read the form.' } }] };
      if (index === 1) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === 2) {
        const tabId = openedTab(call);
        return { calls: [
          { id: 'read', name: 'abu-browser__extract_text', input: { tabId } },
          { id: 'press', name: 'abu-browser__click', input: { tabId, locator: '{}' } },
          { id: 'cleanup', name: 'run_command', input: { command: 'rm -f note.txt' } },
        ] };
      }
      return index === 3 ? 'The form says invalid field.' : 'Reported.';
    });
    const directory = path.join(run.root, 'data', 'home', '.abu', 'agents', 'analyst');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'AGENT.md'), '---\nname: analyst\ndescription: Read forms\n---\nRead the forms you are given.');
    const { pipe, relay } = await ownedChromium(run.root);
    const browserRequests = async (request: WorkerRequest): Promise<InterceptAnswer> => {
      const relayed = relay(request);
      if (relayed) return relayed;
      if (request.method === 'browser.login.load') return { result: { site: new URL(String(request.params.url)).hostname } };
      if (request.method === 'browser.login.invalidate' || request.method === 'browser.login.refresh') return { result: { ok: true } };
      if (request.method === 'run.settled') pipe.close();
      return allowActions(request);
    };
    const options = run.options({ intercept: browserRequests });
    options.settings.browserPermissionConfigV2 = createBrowserPermissionConfig();
    const first = await launch(options);
    expect((await settle(first)).settled, first.stderr()).toMatchObject({ stopReason: 'suspended' });
    const [wait, ...others] = requestsOf(first, 'wait.enter');
    expect(others).toEqual([]);
    expect(wait).toMatchObject({ kind: 'approval', detail: { command: 'rm -f note.txt' } });
    run.store.approvals.set(String(wait.toolUseId), { decision: 'allow' });
    const resumed = await launch({ ...run.options({ start: { mode: 'resume', message: undefined } }), settings: options.settings });
    expect((await settle(resumed)).settled, resumed.stderr()).toMatchObject({ stopReason: 'completed' });
    // The page was read once, by the first worker; the resumed expert gets that result and its status.
    expect(requestsOf(resumed, 'env.cdp')).toEqual([]);
    expect(toolResults(run.model.calls[3])['abu-browser__extract_text']).toBe('Error: invalid field');
    type StepRecord = { toolName?: string; status?: string; childSteps?: StepRecord[] };
    const lines = requestsOf(resumed, 'run.lines') as Array<{ lines: Array<{ executionSteps?: StepRecord[] }> }>;
    const children = lines.flatMap(request => request.lines).flatMap(line => line.executionSteps ?? [])
      .filter(step => step.toolName === 'delegate_to_agent').at(-1)?.childSteps ?? [];
    expect(children.map(child => [child.toolName, child.status])).toEqual([
      ['abu-browser__create_tab', 'completed'],
      ['abu-browser__extract_text', 'completed'],
      ['abu-browser__click', 'error'],
      ['run_command', 'completed'],
    ]);
  }, 60_000);

  it.each(['the task', 'an expert'] as const)('hands %s the result of a submit that ended before the worker was lost, with its page gone', async actor => {
    const requested: string[] = [];
    const site = await twoSiteServer((url, response) => {
      requested.push(url);
      response.end(url === '/' ? '<title>Order</title><form action="/submit"><button id="go">Order</button></form>' : '<title>Ordered</title>');
    });
    const delegated = actor === 'an expert' ? 1 : 0;
    const run = await fixture((call, index) => {
      if (index < delegated) return { calls: [{ id: 'delegate-1', name: 'delegate_to_agent', input: { agent_name: 'analyst', task: 'Order it.' } }] };
      if (index === delegated) return { calls: [{ id: 'open', name: 'abu-browser__create_tab', input: { url: site.page + '/' } }] };
      if (index === delegated + 1) {
        return { calls: [{ id: 'order', name: 'abu-browser__click', input: { tabId: openedTab(call), locator: '{"css":"#go"}' } }] };
      }
      return 'Ordered.';
    });
    const directory = path.join(run.root, 'data', 'home', '.abu', 'agents', 'analyst');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'AGENT.md'), '---\nname: analyst\ndescription: Order things\n---\nOrder what you are asked to.');
    const { relay } = await ownedChromium(run.root);
    let recorded: unknown;
    const options = run.options({ intercept: async (request, attempt): Promise<InterceptAnswer> => {
      const relayed = relay(request);
      if (relayed) return relayed;
      if (request.method === 'browser.login.load') return { result: { site: new URL(String(request.params.url)).hostname } };
      if (request.method === 'browser.login.invalidate' || request.method === 'browser.login.refresh') return { result: { ok: true } };
      if (request.method === 'ops.complete' && requested.includes('/submit?')) recorded = request.params.result;
      // The operation is stored; the worker is lost before the progress of the step is.
      if (request.method === 'state.save' && recorded !== undefined) {
        await attempt.stop();
        return { error: { code: -32603, message: 'The worker is gone' } };
      }
      return allowActions(request);
    } });
    options.settings.browserPermissionConfigV2 = createBrowserPermissionConfig();
    const first = await launch(options);
    expect(await settle(first), first.stderr()).toEqual({ code: -1, settled: undefined });
    expect(recorded).toEqual(expect.any(String));

    const resumed = await launch({ ...run.options({ start: { mode: 'resume', message: undefined }, intercept: async request => allowActions(request) }), settings: options.settings });
    expect((await settle(resumed)).settled, resumed.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(toolResults(run.model.calls[delegated + 2])['abu-browser__click']).toBe(recorded);
    expect(requestsOf(resumed, 'env.cdp')).toEqual([]);
    expect(requested.filter(url => url.startsWith('/submit'))).toHaveLength(1);
  }, 60_000);

  it.each(['standard', 'smart', 'autonomous'] as const)('waits for a fresh decision in %s mode on an unbound command', async permissionMode => {
    const run = await fixture((_call, index) => index === 0
      ? { calls: [{ id: 'cmd', name: 'run_command', input: { command: 'rm -f note.txt' } }] }
      : JSON.stringify({ risk: 'low', reason: 'Low risk' }));
    const attempt = await launch(run.options({
      start: { permissionMode },
      intercept: async ({ method }) => method === 'approvals.lookup' ? { result: { decision: 'confirm' } } : undefined,
    }));
    expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'suspended' });
    expect(requestsOf(attempt, 'env.exec')).toHaveLength(0);
    expect(requestsOf(attempt, 'wait.enter')).toHaveLength(1);
    expect(run.model.calls).toHaveLength(1);
  });

  it('shows the execution directory in both the command review and the approval', async () => {
    const input = { command: 'rm -f note.txt', cwd: 'sub' };
    const run = await fixture((_call, index) => {
      if (index === 0) return { calls: [{ id: 'cmd', name: 'run_command', input }] };
      if (index === 1) return JSON.stringify({ risk: 'high', reason: 'Check this directory' });
      return 'Done.';
    });
    await fs.mkdir(path.join(run.root, 'env/workspace/sub'));
    const first = await launch(run.options({ start: { permissionMode: 'smart' } }));
    expect((await settle(first)).settled).toMatchObject({ stopReason: 'suspended' });
    const [wait] = requestsOf(first, 'wait.enter');
    expect.soft(wait.detail).toMatchObject({ ...input, cwd: '/workspace/sub', inputDigest: externalInputDigest(input) });
    expect.soft(run.model.calls[1].messages.at(-1)?.content).toContain('/workspace/sub');
    run.store.approvals.set(String(wait.toolUseId), { decision: 'allow' });
    const second = await launch(run.options({ start: { permissionMode: 'smart', mode: 'resume', message: undefined } }));
    expect((await settle(second)).settled).toMatchObject({ stopReason: 'completed' });
    expect(requestsOf(second, 'env.exec')).toMatchObject([{ cwd: '/workspace/sub' }]);
  });

  it.each(['low', 'critical', 'high'])('applies a %s model review in smart mode', async risk => {
    const run = await fixture((_call, index) => {
      if (index === 0) return { calls: [{ id: 'review-command', name: 'run_command', input: { command: 'rm -f note.txt' } }] };
      if (index === 1) return JSON.stringify({ risk, reason: 'Review decision marker' });
      return 'Finished.';
    });
    const options = run.options({ start: { permissionMode: 'smart', message: 'Remove the old note.' } });
    const attempt = await launch({ ...options, settings: { ...options.settings, activeModel: { providerId: 'other-provider', modelId: 'other-model' } } });
    const { code, settled } = await settle(attempt);
    expect(code, attempt.stderr()).toBe(0);
    expect(run.model.calls[1]?.messages.at(-1)?.content).toContain('Remove the old note.');
    expect(run.model.calls[1]?.messages.at(-1)?.content).toContain('rm -f note.txt');
    expect(requestsOf(attempt, 'env.exec')).toHaveLength(risk === 'low' ? 1 : 0);
    expect(settled).toMatchObject({ stopReason: risk === 'high' ? 'suspended' : 'completed' });
    if (risk === 'critical') expect(toolResults(run.model.calls[2]).run_command).toContain('Review decision marker');
    if (risk === 'high') expect(requestsOf(attempt, 'wait.enter')).toMatchObject([{ kind: 'approval', detail: { reason: 'Review decision marker' } }]);
    if (risk === 'high') expect(requestsOf(attempt, 'wait.enter')[0].detail).not.toHaveProperty('cwd');
    // A move back reads the state of the run from the saved messages.
    const ledger = await fs.readFile(createConversationPaths(options.dataDir).messagesPath(options.start.conversationId), 'utf8');
    const latest = latestRunRow(projectLedger({ ledgerText: ledger }).messages);
    expect(latest?.runState).toBe(risk === 'high' ? 'suspended' : 'completed');
  }, 20_000);

  it('saves what the model service answered with the failed message, without its key', async () => {
    const run = await fixture(() => ({ status: 400, message: 'Rejected for key worker-secret-marker' }));
    const options = run.options();
    const attempt = await launch(options);
    expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'error' });
    const ledger = await fs.readFile(createConversationPaths(options.dataDir).messagesPath(options.start.conversationId), 'utf8');
    expect(latestRunRow(projectLedger({ ledgerText: ledger }).messages)).toMatchObject({
      runState: 'failed',
      runErrorDetails: { status: 400, summary: 'Rejected for key [REDACTED]' },
    });
    expect(ledger).not.toContain('worker-secret-marker');
  }, 20_000);

  it('bundles no desktop store, component or window package', async () => {
    const metafile = await buildWorker({ outfile: path.join(scratch, 'worker-check.mjs') });
    const inputs = Object.keys(metafile.inputs);
    expect(inputs.some(input => input.includes('server/src/worker/main.ts'))).toBe(true);
    expect(inputs.filter(input => /(^|\/)src\/(stores|components)\/|node_modules\/(zustand|electron|react|react-dom)\//.test(input))).toEqual([]);
  }, 30_000);

  it('records a denied web request before progress is saved', async () => {
    let pagesAtBegin = -1;
    const run = await fixture((_call, index) => index === 0
      ? { calls: [{ id: 'call-fetch', name: 'http_fetch', input: { url: `${run.model.pageUrl}/orders`, extract: 'raw' } }] }
      : 'Fetched.');
    const attempt = await launch(run.options({
      intercept: async request => {
        if (request.method === 'ops.begin') pagesAtBegin = run.model.pages.length;
        return undefined;
      },
    }));
    const { code, settled } = await settle(attempt);
    expect(settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(code).toBe(0);
    expect(pagesAtBegin).toBe(0);
    expect(run.model.pages).toEqual([]);
    const fetchId = toolId(attempt, 'call-fetch');
    expect(requestsOf(attempt, 'env.fetch')[0]).toMatchObject({ toolUseId: fetchId, method: 'GET' });
    const order = methods(attempt);
    const begin = order.indexOf('ops.begin');
    const complete = order.indexOf('ops.complete');
    expect(requestsOf(attempt, 'ops.begin')[0]).toMatchObject({ toolUseId: fetchId, toolName: 'http_fetch', userText: `GET ${run.model.pageUrl}/orders` });
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(complete).toBeGreaterThan(begin);
    const saveAfterBegin = order.findIndex((method, index) => index > begin && method === 'state.save');
    expect(saveAfterBegin).toBeGreaterThan(complete);
    expect(toolResults(run.model.calls[1]).http_fetch).toMatch(/denied/i);
  }, 20_000);

  it.each([
    { name: 'http_fetch', input: { url: `https://example.org/${'中'.repeat(300)}` } },
    { name: 'open_report', input: { path: 'x' } },
    { name: 'run_command', input: { command: 'pwd', background: 'yes' } },
    { name: 'background_command_output', input: { id: '', tail_lines: 1 } },
    { name: 'stop_background_command', input: { id: null } },
  ])('returns invalid $name arguments before recording or dispatching the tool', async ({ name, input }) => {
    const run = await fixture((_call, index) => index ? 'Finished.' : { calls: [{ id: 'bad-input', name, input }] });
    const deviceTools = [{ name: 'open_report', description: 'Open a report', deviceId: 'device', location: 'device' as const,
      externalEffect: 'always' as const, inputSchema: { type: 'object', properties: { path: { type: 'string', minLength: 2 } }, required: ['path'] } }];
    const attempt = await launch(run.options({ start: { deviceTools } }));
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(methods(attempt)).not.toContain('ops.begin');
    for (const method of ['env.fetch', 'localStep.invoke', 'env.exec', 'env.job.start', 'env.job.read', 'env.job.stop']) {
      expect(requestsOf(attempt, method)).toEqual([]);
    }
    expect(toolResults(run.model.calls[1])).toMatchObject({ [name]: expect.stringMatching(/^Error:/) });
  }, 20_000);

  it.each([700, 201])('records the HTTP %i response and returns it to the model', async status => {
    const oversized = status === 201;
    const requests: string[] = [];
    const origin = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      req.resume();
      res.writeHead(status).end(oversized ? Buffer.alloc(11 * 1024 * 1024, 'a') : 'remote reply');
    });
    const run = await fixture((_call, index) => index ? 'Finished.' : { calls: [{ id: 'post', name: 'http_fetch',
      input: { url: 'http://public.example/orders', method: 'POST', body: 'order' } }] });
    const attempt = await launch(run.options({ network: {
      subnets: [], resolve: async () => ['1.1.1.1'], connect: async () => {
        const [client, server] = duplexPair();
        origin.emit('connection', server);
        return client;
      },
    } }));
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(requests).toEqual(['POST /orders']);
    const result = toolResults(run.model.calls[1]).http_fetch;
    expect(result).toContain(`HTTP ${status}`);
    if (oversized) {
      expect(result).toMatch(/truncated/i);
      expect(result).toMatch(/processed the request/i);
    } else expect(result).toContain('remote reply');
    expect(requestsOf(attempt, 'ops.complete')).toEqual([{ opId: 'op-1', result }]);
    expect(requestsOf(attempt, 'wait.enter')).toEqual([]);
  }, 20_000);

  it('does not send a web request when ops.begin fails, and ends the run with an error', async () => {
    const run = await fixture((_call, index) => index === 0
      ? { calls: [{ id: 'call-fetch', name: 'http_fetch', input: { url: `${run.model.pageUrl}/orders` } }] }
      : 'Fetched.');
    const attempt = await launch(run.options({
      intercept: async request => request.method === 'ops.begin' ? { error: { code: -32603, message: 'database is closed' } } : undefined,
    }));
    const { code, settled } = await settle(attempt);
    expect(settled, attempt.stderr()).toMatchObject({ stopReason: 'error' });
    expect(code).toBe(0);
    expect(run.model.pages).toEqual([]);
    expect(run.model.calls).toHaveLength(1);
    expect(run.store.saved).toBeNull();
  }, 20_000);

  it('saves a result too long for the conversation and reads and searches the saved file', async () => {
    let saved = '';
    const run = await fixture((call, index) => {
      if (index === 0) return { calls: [{ id: 'long', name: 'run_command', input: { command: 'seq 1 30000' } }] };
      if (index === 2) return 'Finished.';
      saved = /is saved at (.+\.txt)\. /.exec(toolResults(call).run_command)![1];
      return { calls: [
        { id: 'read', name: 'read_file', input: { path: saved, offset: 14_999, limit: 1 } },
        { id: 'search', name: 'search_files', input: { path: saved, pattern: '^14321$' } },
        { id: 'edit', name: 'write_file', input: { path: saved, content: 'edit' } },
      ] };
    });
    const attempt = await launch(run.options());
    expect(await settle(attempt), attempt.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    const folder = path.join(run.options().dataDir, 'conversations', 'conversation-1', 'results');
    expect(path.dirname(saved)).toBe(folder);
    expect((await fs.readFile(saved, 'utf8')).match(/^\d+$/gm)).toHaveLength(30_000);
    const results = toolResults(run.model.calls[2]);
    expect(results.run_command).not.toContain('\n15000\n');
    expect(results.read_file).toContain('14999');
    expect(results.search_files).toContain(`${saved}:`);
    expect(results.search_files).toContain(':14321');
    expect(results.write_file).toContain('outside the task environment');
  }, 20_000);

  it('reports saved foreground output on resume when the daemon lost the command', async () => {
    const run = await fixture((_call, index) => index ? 'Finished.' : {
      calls: [{ id: 'command-1', name: 'run_command', input: { command: 'printf command-marker' } }],
    });
    const first = await launch(run.options({ intercept: async (request, attempt) => {
      if (request.method === 'env.exec') {
        await attempt.stop();
        return { error: { code: -32603, message: 'Daemon stopped' } };
      }
      return undefined;
    } }));
    await first.exited;
    run.store.commands.set(toolId(first, 'command-1'), { stdout: 'previous output', stderr: '', finished: false, exitCode: null, timedOut: false, truncated: false });
    const resumed = await launch(run.options({ start: { mode: 'resume', message: undefined } }));
    expect((await settle(resumed)).settled, resumed.stderr()).toMatchObject({ stopReason: 'completed' });
    const result = toolResults(run.model.calls[1]).run_command;
    expect(result).toMatch(/interrupted/i);
    expect(result).toContain('previous output');
    expect(result).not.toContain('command-marker');
  }, 20_000);

  it('suspends on an approval with the completed results of the same step saved, and runs the command once allowed', async () => {
    const run = await fixture((_call, index) => index === 0
      ? { calls: [
        { id: 'call-read', name: 'read_file', input: { path: 'note.txt' } },
        { id: 'call-rm', name: 'run_command', input: { command: 'rm -f note.txt' } },
      ] }
      : 'Removed.');
    const workspace = path.join(run.root, 'env', 'workspace');
    await fs.writeFile(path.join(workspace, 'note.txt'), 'NOTE_MARKER');
    const first = await launch(run.options());
    const suspended = await settle(first);
    expect(suspended.settled, first.stderr()).toMatchObject({ stopReason: 'suspended' });
    expect(suspended.code).toBe(0);
    const removeId = toolId(first, 'call-rm');
    expect(requestsOf(first, 'wait.enter')).toEqual([{ kind: 'approval', toolUseId: removeId, detail: expect.objectContaining({
      toolName: 'run_command', command: 'rm -f note.txt', inputDigest: externalInputDigest({ command: 'rm -f note.txt' }),
    }) }]);
    const order = methods(first);
    expect(lastIndex(order, 'state.save')).toBeGreaterThan(order.indexOf('wait.enter'));
    expect(JSON.stringify(run.store.saved?.state)).toContain('NOTE_MARKER');
    expect(requestsOf(first, 'env.exec').filter(params => (params.cmd as string[]).includes('rm -f note.txt'))).toEqual([]);

    run.store.approvals.set(removeId, { decision: 'allow' });
    const second = await launch(run.options({ start: { mode: 'resume', message: undefined } }));
    const resumed = await settle(second);
    expect(resumed.settled, second.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(resumed.code).toBe(0);
    expect(fileReads(second)).not.toContain('workspace:note.txt');
    await expect(fs.access(path.join(workspace, 'note.txt'))).rejects.toThrow();
    expect(run.model.calls).toHaveLength(2);
    const results = toolResults(run.model.calls[1]);
    expect(results.read_file).toContain('NOTE_MARKER');
    expect(results.run_command).toBeDefined();
  }, 30_000);

  it.each(['standard', 'smart', 'autonomous'] as const)('honors a standard mode refusal after resuming in %s mode', async permissionMode => {
    const run = await fixture((_call, index) => index === 0
      ? { calls: [{ id: 'call-rm', name: 'run_command', input: { command: 'rm -f note.txt' } }] }
      : 'Kept.');
    const workspace = path.join(run.root, 'env', 'workspace');
    await fs.writeFile(path.join(workspace, 'note.txt'), 'NOTE_MARKER');
    const first = await launch(run.options());
    expect((await settle(first)).settled, first.stderr()).toMatchObject({ stopReason: 'suspended' });
    run.store.approvals.set(toolId(first, 'call-rm'), { decision: 'deny', reason: 'Keep the note' });
    const second = await launch(run.options({ start: { mode: 'resume', message: undefined, permissionMode } }));
    expect((await settle(second)).settled, second.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(requestsOf(second, 'env.exec')).toHaveLength(0);
    expect(await fs.readFile(path.join(workspace, 'note.txt'), 'utf8')).toBe('NOTE_MARKER');
    expect(toolResults(run.model.calls[1]).run_command).toContain('Keep the note');
  }, 30_000);

  it('suspends on a question and gives the answer to the model on resume', async () => {
    const run = await fixture((_call, index) => index === 0
      ? { calls: [{ id: 'call-ask', name: 'ask_user_question', input: question }] }
      : 'Answered.');
    const first = await launch(run.options());
    const suspended = await settle(first);
    expect(suspended.settled, first.stderr()).toMatchObject({ stopReason: 'suspended' });
    expect(suspended.code).toBe(0);
    const askId = toolId(first, 'call-ask');
    expect(requestsOf(first, 'wait.enter')).toEqual([{ kind: 'question', toolUseId: askId, detail: {
      toolName: 'ask_user_question', inputDigest: externalInputDigest(question), payload: expect.objectContaining({ questions: expect.any(Array) }),
    } }]);
    run.store.answers.set(askId, [{ header: 'Scope', question: 'Which folder?', selected: ['reports'] }]);
    const second = await launch(run.options({ start: { mode: 'resume', message: undefined } }));
    expect((await settle(second)).settled, second.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(toolResults(run.model.calls[1]).ask_user_question).toContain('reports');
  }, 30_000);

  describe('a team', () => {
    type Team = NonNullable<WorkerStartParams['team']>;
    const team: Team = { id: 'team-1', name: 'Reports', leader: 'lead', members: ['reader', 'writer'], missingMembers: 0, requirePlanApproval: false };
    async function hire(root: string, ...names: string[]) {
      for (const name of names) {
        const directory = path.join(root, 'data', 'home', '.abu', 'agents', name);
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, 'AGENT.md'), `---\nname: ${name}\ndescription: Works as ${name}\n---\nBody of ${name}.`);
      }
    }
    const handOff = (id: string, agent: string, task: string) => ({ id, name: 'delegate_to_agent', input: { agent_name: agent, task } });
    const savedBounds = (attempt: WorkerAttempt) => requestsOf(attempt, 'state.save')
      .map(save => (save.state as { loop?: { teamBounds?: { dispatches: number; admitted?: string[] } } }).loop?.teamBounds).findLast(Boolean);

    it('is led by its leader, gives work to its own members only, and counts a hand-off that waited once', async () => {
      const run = await fixture((call, index) => {
        if (index === 0) return { calls: [handOff('outside', 'stranger', 'Help.'), handOff('inside', 'reader', 'TASK_READ')] };
        if (JSON.stringify(call.messages).includes('Body of reader')) {
          return index === 1 ? { calls: [{ id: 'cleanup', name: 'run_command', input: { command: 'rm -f note.txt' } }] } : 'The note is gone.';
        }
        return 'Everything is reported.';
      });
      await hire(run.root, 'lead', 'reader', 'writer', 'stranger');
      const first = await launch(run.options({ start: { team } }));
      expect((await settle(first)).settled, first.stderr()).toMatchObject({ stopReason: 'suspended' });
      const system = JSON.stringify(run.model.calls[0].messages[0]);
      expect(system).toContain('### Team: Reports');
      expect(system).toContain('Body of lead.');
      expect(system).toContain('the task waits for the user');
      const wait = requestsOf(first, 'wait.enter')[0];
      expect(wait).toMatchObject({ kind: 'approval', detail: { command: 'rm -f note.txt' } });

      run.store.approvals.set(String(wait.toolUseId), { decision: 'allow' });
      const second = await launch(run.options({ start: { mode: 'resume', message: undefined, team } }));
      expect((await settle(second)).settled, second.stderr()).toMatchObject({ stopReason: 'completed' });
      expect(requestsOf(second, 'env.exec')).toHaveLength(1);
      expect(recordedCall(second, 'outside')).toMatchObject({ result: expect.stringContaining('reader, writer') });
      expect(recordedCall(second, 'inside')).toMatchObject({ result: expect.stringContaining('The note is gone.') });
      expect(savedBounds(second)).toMatchObject({ dispatches: 1 });
    }, 40_000);

    it('gives no work before the user confirms the split, asks once, and then starts the members', async () => {
      const plan = { steps: [{ content: 'Read the figures', owner: 'reader' }, { content: 'Write the report', owner: 'writer' }] };
      const run = await fixture((call, index) => {
        const text = JSON.stringify(call.messages);
        if (text.includes('Body of reader')) return 'Total 15.';
        if (text.includes('Body of writer')) return 'Report written.';
        return [
          { calls: [handOff('early', 'reader', 'TASK_READ')] },
          { calls: [{ id: 'call-plan', name: 'report_plan', input: plan }] },
          { calls: [{ id: 'both', name: 'run_agent_batch', input: { tasks: [{ agent_name: 'reader', task: 'TASK_READ' }, { agent_name: 'writer', type: 'executor', task: 'TASK_WRITE' }] } }] },
        ][index] ?? 'Everything is reported.';
      });
      await hire(run.root, 'lead', 'reader', 'writer');
      const strict = { ...team, requirePlanApproval: true };
      const first = await launch(run.options({ start: { team: strict } }));
      expect((await settle(first)).settled, first.stderr()).toMatchObject({ stopReason: 'suspended' });
      expect(run.model.calls).toHaveLength(2);
      const wait = requestsOf(first, 'wait.enter')[0];
      expect(wait).toMatchObject({ kind: 'question', detail: { toolName: 'report_plan' } });
      const { payload } = wait.detail as { payload: { questions: Array<{ header: string; question: string; options: Array<{ label: string }> }> } };
      const [{ header, question: asked, options }] = payload.questions;
      expect(asked).toContain('Write the report');

      run.store.answers.set(String(wait.toolUseId), [{ header, question: asked, selected: [options[0].label] }]);
      const second = await launch(run.options({ start: { mode: 'resume', message: undefined, team: strict } }));
      expect((await settle(second)).settled, second.stderr()).toMatchObject({ stopReason: 'completed' });
      expect(requestsOf(second, 'wait.enter')).toEqual([]);
      expect(recordedCall(second, 'both')).toMatchObject({ result: expect.stringMatching(/Total 15\.[\s\S]*Report written\./) });
      expect(savedBounds(second)).toMatchObject({ dispatches: 2 });
    }, 40_000);

    it('starts at once in a scheduled run, which has nobody to confirm the split', async () => {
      const run = await fixture((call, index) => JSON.stringify(call.messages).includes('Body of reader') ? 'Total 15.'
        : index === 0 ? { calls: [handOff('inside', 'reader', 'TASK_READ')] } : 'Everything is reported.');
      await hire(run.root, 'lead', 'reader', 'writer');
      const attempt = await launch(run.options({ start: {
        team: { ...team, requirePlanApproval: true }, runPermissionCeiling: { version: 1, source: 'scheduler', capability: 'scheduled', allowedTools: ['delegate_to_agent', 'report_plan', 'read_file'] },
      } }));
      expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
      expect(requestsOf(attempt, 'wait.enter')).toEqual([]);
      expect(recordedCall(attempt, 'inside')).toMatchObject({ result: expect.stringContaining('Total 15.') });
    }, 30_000);
  });

  describe('a plan with a step that deletes', () => {
    const plan = { steps: ['Read the note', 'Delete the old note'] };
    const planCall = { id: 'call-plan', name: 'report_plan', input: plan };
    const write = (id: string, content: string) => ({ id, name: 'write_file', input: { path: 'note.txt', content } });
    const writes = (attempt: WorkerAttempt) => requestsOf(attempt, 'env.file').filter(params => params.op !== 'read' && params.op !== 'list' && params.op !== 'digest');
    const answer = (attempt: WorkerAttempt, option: number) => {
      const { payload } = requestsOf(attempt, 'wait.enter')[0].detail as { payload: { questions: Array<{ header: string; question: string; options: Array<{ label: string }> }> } };
      const [{ header, question: asked, options }] = payload.questions;
      expect(asked).toContain('2. Delete the old note');
      return [{ header, question: asked, selected: [options[option].label] }];
    };

    it('changes nothing before the approval and asks once across restarts', async () => {
      const run = await fixture((_call, index) => [
        { calls: [planCall, write('call-early', 'EARLY')] },
        { calls: [{ id: 'call-ask', name: 'ask_user_question', input: question }] },
        { calls: [write('call-late', 'LATE')] },
      ][index] ?? 'Finished.');
      const note = path.join(run.root, 'env', 'workspace', 'note.txt');
      const first = await launch(run.options());
      expect((await settle(first)).settled, first.stderr()).toMatchObject({ stopReason: 'suspended' });
      const planId = toolId(first, 'call-plan');
      expect(requestsOf(first, 'wait.enter')).toMatchObject([{ kind: 'question', toolUseId: planId, detail: { toolName: 'report_plan' } }]);
      expect(writes(first)).toEqual([]);
      // The model is told when to plan, and nothing about this computer's screen.
      const system = JSON.stringify(run.model.calls[0].messages[0]);
      expect(system).toContain('First call report_plan, then execute');
      expect(system).not.toContain('Tool selection principles');

      run.store.answers.set(planId, answer(first, 0));
      const second = await launch(run.options({ start: { mode: 'resume', message: undefined } }));
      expect((await settle(second)).settled, second.stderr()).toMatchObject({ stopReason: 'suspended' });
      expect(toolResults(run.model.calls[1]).report_plan).toContain('approved the plan');
      expect(await fs.readFile(note, 'utf8')).toBe('EARLY');
      const askId = toolId(second, 'call-ask');
      expect(requestsOf(second, 'wait.enter')).toMatchObject([{ toolUseId: askId }]);

      run.store.answers.set(askId, [{ header: 'Scope', question: 'Which folder?', selected: ['reports'] }]);
      const options = run.options({ start: { mode: 'resume', message: undefined } });
      const third = await launch(options);
      expect((await settle(third)).settled, third.stderr()).toMatchObject({ stopReason: 'completed' });
      expect(requestsOf(third, 'wait.enter')).toEqual([]);
      expect(await fs.readFile(note, 'utf8')).toBe('LATE');
      const ledger = await fs.readFile(createConversationPaths(options.dataDir).messagesPath(options.start.conversationId), 'utf8');
      expect(projectLedger({ ledgerText: ledger }).messages.findLast(message => message.plannedSteps)?.plannedSteps?.map(step => step.description))
        .toEqual(plan.steps);
    }, 40_000);

    it('keeps files unchanged after a refusal', async () => {
      const run = await fixture((_call, index) => [
        { calls: [planCall, write('call-early', 'EARLY')] },
        { calls: [write('call-late', 'LATE')] },
      ][index] ?? 'What should change?');
      const first = await launch(run.options());
      expect((await settle(first)).settled, first.stderr()).toMatchObject({ stopReason: 'suspended' });
      run.store.answers.set(toolId(first, 'call-plan'), answer(first, 1));
      const options = run.options({ start: { mode: 'resume', message: undefined } });
      const second = await launch(options);
      expect((await settle(second)).settled, second.stderr()).toMatchObject({ stopReason: 'completed' });
      expect(toolResults(run.model.calls[1]).report_plan).toContain('did not approve');
      for (const id of ['call-early', 'call-late']) expect(recordedCall(second, id)).toMatchObject({ isError: true, result: expect.stringContaining('Planning mode') });
      expect(writes(second)).toEqual([]);
      const ledger = await fs.readFile(createConversationPaths(options.dataDir).messagesPath(options.start.conversationId), 'utf8');
      expect(projectLedger({ ledgerText: ledger }).messages.some(message => message.plannedSteps?.length)).toBe(false);
    }, 30_000);

    it('is not an expert\'s to submit, so none works on under a plan the user refused', async () => {
      const run = await fixture((_call, index) => [
        { calls: [{ id: 'delegate-1', name: 'delegate_to_agent', input: { type: 'writer', task: 'Tidy the notes.' } }] },
        { calls: [planCall] },
        'The expert has no plan of its own.',
      ][index] ?? 'Finished.');
      const attempt = await launch(run.options());
      expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
      const offered = (index: number) => run.model.calls[index].tools?.map(tool => tool.function.name);
      expect(offered(0)).toContain('report_plan');
      expect(offered(1)).toContain('write_file');
      expect(offered(1)).not.toContain('report_plan');
      expect(toolResults(run.model.calls[2]).report_plan).toContain('outside this agent\'s fixed tool boundary');
      expect(requestsOf(attempt, 'wait.enter')).toEqual([]);
    }, 20_000);
  });

  it('runs a device tool on the computer and writes its result into the conversation', async () => {
    const run = await fixture((_call, index) => index === 0
      ? { calls: [{ id: 'call-local', name: 'open_local_file', input: { path: '/Users/me/report.xlsx', reason: 'Open the report' } }] }
      : 'Opened.');
    const deviceTools = [{
      name: 'open_local_file', description: 'Open a file on the computer', location: 'device' as const, deviceId: 'device-1',
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, reason: { type: 'string' } }, required: ['path'] },
    }];
    const attempt = await launch(run.options({ start: { deviceTools }, localStep: () => ({ result: 'LOCAL_RESULT_MARKER' }) }));
    const { code, settled } = await settle(attempt);
    expect(settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(code).toBe(0);
    expect(requestsOf(attempt, 'localStep.invoke')).toEqual([{
      toolUseId: toolId(attempt, 'call-local'), argsSha256: '032e060f87ceeb134d10c997ea05f9a911ea76645d96c955fb6f0924561c3b69',
      deviceId: 'device-1', tool: 'open_local_file', input: { path: '/Users/me/report.xlsx', reason: 'Open the report' }, reason: 'Open the report',
    }]);
    expect(toolResults(run.model.calls[1]).open_local_file).toBe('LOCAL_RESULT_MARKER');
    expect(JSON.stringify(requestsOf(attempt, 'run.lines'))).toContain('LOCAL_RESULT_MARKER');
  }, 20_000);

  it('resumes a deferred device operation and executes it once when the computer is online', async () => {
    const run = await fixture((_call, index) => index ? 'Opened.' : { calls: [{ id: 'call-local', name: 'open_local_file', input: { path: '/Users/me/report.xlsx' } }] });
    const deviceTools = [{
      name: 'open_local_file', description: 'Open a file on the computer', location: 'device' as const, deviceId: 'device-1',
      externalEffect: 'always' as const,
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    }];
    const attempt = await launch(run.options({ start: { deviceTools }, localStep: () => ({ deferred: true }) }));
    const { code, settled } = await settle(attempt);
    expect(settled, attempt.stderr()).toMatchObject({ stopReason: 'suspended' });
    expect(code).toBe(0);
    const toolUseId = toolId(attempt, 'call-local');
    expect(requestsOf(attempt, 'wait.enter')).toEqual([{
      kind: 'localStep', toolUseId,
      detail: { deviceId: 'device-1', tool: 'open_local_file', input: { path: '/Users/me/report.xlsx' }, reason: 'Run open_local_file on the computer',
        toolUseId, argsSha256: 'b7e8c42ebb5c0e4f4fb59a6344d9ab04de13169122de186bf60117986832589e' },
    }]);
    expect(requestsOf(attempt, 'ops.begin')).toMatchObject([{ toolUseId }]);
    expect(requestsOf(attempt, 'ops.complete')).toEqual([]);
    expect(run.store.operations.has(toolUseId)).toBe(false);
    const beginReplies: unknown[] = [];
    const resumed = await launch(run.options({ start: { deviceTools, mode: 'resume', message: undefined },
      observeReply: (method, result) => { if (method === 'ops.begin') beginReplies.push(result); },
      localStep: () => ({ result: 'Opened on device' }) }));
    expect(await settle(resumed), resumed.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(requestsOf(resumed, 'ops.begin')).toMatchObject([{ toolUseId }]);
    expect(beginReplies).toEqual([{ kind: 'execute', opId: run.store.operations.get(toolUseId)?.opId }]);
    expect(requestsOf(resumed, 'localStep.invoke')).toHaveLength(1);
    expect(requestsOf(resumed, 'ops.complete')).toEqual([{ opId: run.store.operations.get(toolUseId)?.opId, result: 'Opened on device' }]);
    expect(toolResults(run.model.calls[1]).open_local_file).toBe('Opened on device');
  }, 20_000);

  it('reads and stops a background command through the environment', async () => {
    let jobId: string | undefined;
    const run = await fixture((call, index) => {
      if (index === 0) return { calls: [{ id: 'start', name: 'run_command', input: { command: 'printf background-marker', background: true } }] };
      if (index === 1) {
        jobId = toolResults(call).run_command?.match(/bg-[\w-]+/)?.[0];
        return { calls: [{ id: 'read', name: 'background_command_output', input: { id: jobId } }] };
      }
      if (index === 2) return { calls: [{ id: 'stop', name: 'stop_background_command', input: { id: jobId } }] };
      return 'Finished.';
    });
    const worker = await launch(run.options({ start: { permissionMode: 'autonomous' } }));
    expect((await settle(worker)).settled, worker.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(requestsOf(worker, 'env.job.start')).toMatchObject([{ background: true, toolUseId: toolId(worker, 'start') }]);
    expect(requestsOf(worker, 'env.job.read')).toEqual([{ jobId, offset: 0 }, { jobId, offset: 0 }]);
    expect(requestsOf(worker, 'env.job.stop')).toEqual([{ jobId }]);
    // Loaded on demand, as on the computer: the instructions name both.
    const instructions = JSON.stringify(run.model.calls[1].messages.filter(message => message.role === 'system'));
    for (const name of ['background_command_output', 'stop_background_command']) expect(instructions).toContain(name);
    expect(toolResults(run.model.calls[2]).background_command_output).toContain('background-marker');
  }, 20_000);

  it('clears continuation after an aborted run', async () => {
    const run = await fixture(() => ({ calls: [{ id: 'list', name: 'list_directory', input: {} }] }));
    const worker = await launch(run.options({ intercept: async (request, attempt) => {
      if (request.method === 'state.save' && request.params.expectedRevision === 1) await attempt.request('worker.abort', { runId: 'run-1' });
      return undefined;
    } }));
    expect((await settle(worker)).settled, worker.stderr()).toMatchObject({ stopReason: 'aborted' });
    expect(run.store.saved).toBeNull();
  }, 20_000);

  it('ends with an error when a resumed run has no saved progress', async () => {
    const run = await fixture(() => 'Never asked.');
    const attempt = await launch(run.options({ start: { mode: 'resume', message: undefined } }));
    const { code, settled } = await settle(attempt);
    expect(settled, attempt.stderr()).toMatchObject({ stopReason: 'error', error: expect.stringContaining('saved progress') });
    expect(code).toBe(0);
    expect(run.model.calls).toEqual([]);
  }, 20_000);

  it('exits at once when another attempt saved first, and runs no further tool', async () => {
    const run = await fixture((_call, index) => index === 0
      ? { calls: [{ id: 'call-write', name: 'write_file', input: { path: 'a.txt', content: 'first' } }] }
      : { calls: [{ id: 'call-write-2', name: 'write_file', input: { path: 'b.txt', content: 'second' } }] });
    let saves = 0;
    const attempt = await launch(run.options({
      intercept: async request => {
        if (request.method !== 'state.save' || ++saves < 2) return undefined;
        return { error: { code: -32040, message: 'Revision conflict' } };
      },
    }));
    const code = await attempt.exited;
    expect(code, attempt.stderr()).toBe(2);
    const order = methods(attempt);
    const conflict = order.reduce((found, method, index) => method === 'state.save' ? index : found, -1);
    expect(order.slice(conflict + 1).filter(method => method !== 'run.lines')).toEqual([]);
    expect(requestsOf(attempt, 'run.settled')).toEqual([]);
    await expect(fs.access(path.join(run.root, 'env', 'workspace', 'b.txt'))).rejects.toThrow();
  }, 20_000);
});
