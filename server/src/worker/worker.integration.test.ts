import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { useSettingsStore } from '@/stores/settingsStore';
import type { WorkerStartParams } from '@abu/protocol/worker';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { createDaemonStore, requestsOf, startAttempt, type AttemptOptions, type DaemonStore, type WorkerAttempt } from './testing/testDaemon';
import { startFakeModel, type ModelAnswer, type ModelCall } from './testing/fakeModelServer';

// The real worker bundle runs as a child process against a test daemon that
// answers section 6.4, a task environment made of two directories and a
// loopback model.

const scratch = path.join(process.cwd(), '.agent', 'worker-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const cleanups: Array<() => Promise<void>> = [];

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 30_000);

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Fixture {
  root: string;
  options(overrides?: Partial<Omit<AttemptOptions, 'start'>> & { start?: Partial<AttemptOptions['start']> }): AttemptOptions;
  store: DaemonStore;
}

async function fixture(answer: (call: ModelCall, index: number) => ModelAnswer): Promise<Fixture & { model: Awaited<ReturnType<typeof startFakeModel>> }> {
  const model = await startFakeModel(answer);
  cleanups.push(model.close);
  const root = await fs.realpath(await fs.mkdtemp(path.join(scratch, 'run-')));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const resourceDir = path.join(root, 'resources');
  const environment = { workspace: path.join(root, 'env', 'workspace'), home: path.join(root, 'env', 'home') };
  for (const directory of [dataDir, path.join(resourceDir, 'builtin-skills'), environment.workspace, environment.home]) {
    await fs.mkdir(directory, { recursive: true });
  }
  const settings = JSON.parse(JSON.stringify(useSettingsStore.getState())) as Record<string, unknown>;
  settings.language = 'en-US';
  settings.providers = [{
    id: 'test-provider', source: 'custom', name: 'Test provider', enabled: true,
    apiFormat: 'openai-compatible', baseUrl: model.baseUrl, apiKey: 'worker-secret-marker', status: 'verified', sortOrder: 0,
    models: [{ id: 'test-model', name: 'Test model', capabilities: ['tool_use'], contextWindow: 64000 }],
    declaredCapabilities: { supportsTools: true, supportsImages: false },
  }];
  settings.activeModel = { providerId: 'test-provider', modelId: 'test-model' };
  settings.agentMaxTurns = 10;
  settings.contextWindowSize = 64000;
  settings.maxOutputTokens = 2048;
  const store = createDaemonStore();
  const start: WorkerStartParams = {
    runId: 'run-1', conversationId: 'conversation-1', mode: 'new',
    history: { source: 'ledger', ledgerWatermark: 0 }, message: 'Do the task.', hidden: false,
    permissionMode: 'standard', model: { providerId: 'test-provider', modelId: 'test-model' },
    envId: 'env-1', deviceTools: [],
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
  const attempt = await startAttempt(options);
  cleanups.push(async () => { await attempt.stop(); });
  return attempt;
}

async function settle(attempt: WorkerAttempt): Promise<{ code: number; settled: Record<string, unknown> | undefined }> {
  const code = await attempt.exited;
  return { code, settled: requestsOf(attempt, 'run.settled').at(-1) };
}

/**
 * The tool results the model received in one call, by tool name. The adapter
 * renames tool call ids when it sends history, so results are matched to the
 * assistant's calls of the same request.
 */
function toolResults(call: ModelCall): Record<string, string> {
  const names = new Map<string, string>();
  for (const message of call.messages) {
    for (const toolCall of message.tool_calls ?? []) names.set(toolCall.id, toolCall.function.name);
  }
  return Object.fromEntries(call.messages.filter(message => message.role === 'tool')
    .map(message => [names.get(message.tool_call_id ?? '') ?? '', typeof message.content === 'string' ? message.content : JSON.stringify(message.content)]));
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

const question = {
  questions: [{ header: 'Scope', question: 'Which folder?', multiSelect: false, options: [{ label: 'reports' }, { label: 'drafts' }] }],
};

describe('worker', () => {
  it('completes a run and streams its ledger lines', async () => {
    const run = await fixture(() => 'All done.');
    const attempt = await launch(run.options());
    const { code, settled } = await settle(attempt);
    expect(settled, attempt.stderr()).toEqual({ stopReason: 'completed', roundsUsed: expect.any(Number) });
    expect(code).toBe(0);
    const lines = requestsOf(attempt, 'run.lines');
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(lines)).toContain('All done.');
    expect(JSON.stringify(attempt.received) + attempt.stderr()).not.toContain('worker-secret-marker');
  }, 20_000);

  it('builds routing and the system prompt in the worker from the server skills and experts', async () => {
    const run = await fixture(() => 'Routed.');
    const abu = path.join(run.root, 'data', 'home', '.abu');
    await fs.mkdir(path.join(abu, 'skills', 'quarterly-report'), { recursive: true });
    await fs.writeFile(path.join(abu, 'skills', 'quarterly-report', 'SKILL.md'),
      '---\nname: quarterly-report\ndescription: Write the quarterly report\n---\nSKILL_BODY_MARKER: follow the report template.');
    await fs.writeFile(path.join(abu, 'ABU.md'), 'USER_RULE_MARKER');
    await fs.mkdir(path.join(abu, 'memory'), { recursive: true });
    await fs.writeFile(path.join(abu, 'memory', 'MEMORY.md'), 'MEMORY_INDEX_MARKER');
    const attempt = await launch(run.options({ start: { message: '/quarterly-report Write it.' } }));
    const { code, settled } = await settle(attempt);
    expect(settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(code).toBe(0);
    const system = run.model.calls[0].messages.filter(message => message.role === 'system').map(message => String(message.content)).join('\n');
    expect(system).toContain('SKILL_BODY_MARKER');
    expect(system).toContain('USER_RULE_MARKER');
    expect(system).toContain('MEMORY_INDEX_MARKER');
    expect(system).toContain('/workspace');
    expect(JSON.stringify(run.model.calls[0].messages.filter(message => message.role === 'user'))).not.toContain('/quarterly-report');
    const tools = (run.model.calls[0].tools ?? []).map(tool => tool.function.name);
    expect(tools).toEqual(expect.arrayContaining(['read_file', 'write_file', 'run_command', 'http_fetch', 'ask_user_question']));
  }, 20_000);

  it('routes a mention of a server expert to that expert, which a worker reports it cannot run', async () => {
    const run = await fixture(() => 'General answer.');
    const agentDir = path.join(run.root, 'data', 'home', '.abu', 'agents', 'analyst');
    await fs.mkdir(agentDir, { recursive: true });
    await fs.writeFile(path.join(agentDir, 'AGENT.md'), '---\nname: analyst\ndescription: Analyse numbers\n---\nAnalyse numbers.');
    const attempt = await launch(run.options({ start: { message: '@analyst Check the totals.' } }));
    const { code, settled } = await settle(attempt);
    expect(settled, attempt.stderr()).toMatchObject({ stopReason: 'error', error: expect.stringContaining('direct agent delegation') });
    expect(code).toBe(0);
    expect(run.model.calls).toEqual([]);
  }, 20_000);

  it('bundles no desktop store, component or window package', async () => {
    const metafile = await buildWorker({ outfile: path.join(scratch, 'worker-check.mjs') });
    const inputs = Object.keys(metafile.inputs);
    expect(inputs.some(input => input.includes('server/src/worker/main.ts'))).toBe(true);
    expect(inputs.filter(input => /(^|\/)src\/(stores|components)\/|node_modules\/(zustand|electron|react|react-dom)\//.test(input))).toEqual([]);
  }, 30_000);

  it('records a web request before it is sent and its result before progress is saved', async () => {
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
    expect(run.model.pages).toEqual(['/page/orders']);
    const order = methods(attempt);
    const begin = order.indexOf('ops.begin');
    const complete = order.indexOf('ops.complete');
    expect(requestsOf(attempt, 'ops.begin')[0]).toMatchObject({ toolUseId: 'call-fetch', toolName: 'http_fetch', userText: `GET ${run.model.pageUrl}/orders` });
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(complete).toBeGreaterThan(begin);
    const saveAfterBegin = order.findIndex((method, index) => index > begin && method === 'state.save');
    expect(saveAfterBegin).toBeGreaterThan(complete);
    expect(toolResults(run.model.calls[1]).http_fetch).toContain('PAGE_BODY_MARKER');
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
    expect(requestsOf(first, 'wait.enter')).toEqual([{ kind: 'approval', toolUseId: 'call-rm', detail: expect.objectContaining({ toolName: 'run_command', command: 'rm -f note.txt' }) }]);
    const order = methods(first);
    expect(lastIndex(order, 'state.save')).toBeGreaterThan(order.indexOf('wait.enter'));
    expect(JSON.stringify(run.store.saved?.state)).toContain('NOTE_MARKER');
    expect(requestsOf(first, 'env.exec').filter(params => (params.cmd as string[]).includes('rm -f note.txt'))).toEqual([]);

    run.store.approvals.set('call-rm', { decision: 'allow' });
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

  it('writes a refusal as the tool result when the approval is denied', async () => {
    const run = await fixture((_call, index) => index === 0
      ? { calls: [{ id: 'call-rm', name: 'run_command', input: { command: 'rm -f note.txt' } }] }
      : 'Kept.');
    const workspace = path.join(run.root, 'env', 'workspace');
    await fs.writeFile(path.join(workspace, 'note.txt'), 'NOTE_MARKER');
    const first = await launch(run.options());
    expect((await settle(first)).settled, first.stderr()).toMatchObject({ stopReason: 'suspended' });
    run.store.approvals.set('call-rm', { decision: 'deny', reason: 'Keep the note' });
    const second = await launch(run.options({ start: { mode: 'resume', message: undefined } }));
    expect((await settle(second)).settled, second.stderr()).toMatchObject({ stopReason: 'completed' });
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
    expect(requestsOf(first, 'wait.enter')).toEqual([{ kind: 'question', toolUseId: 'call-ask', detail: { payload: expect.objectContaining({ questions: expect.any(Array) }) } }]);
    run.store.answers.set('call-ask', [{ header: 'Scope', question: 'Which folder?', selected: ['reports'] }]);
    const second = await launch(run.options({ start: { mode: 'resume', message: undefined } }));
    expect((await settle(second)).settled, second.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(toolResults(run.model.calls[1]).ask_user_question).toContain('reports');
  }, 30_000);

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
      deviceId: 'device-1', tool: 'open_local_file', input: { path: '/Users/me/report.xlsx', reason: 'Open the report' }, reason: 'Open the report',
    }]);
    expect(toolResults(run.model.calls[1]).open_local_file).toBe('LOCAL_RESULT_MARKER');
    expect(JSON.stringify(requestsOf(attempt, 'run.lines'))).toContain('LOCAL_RESULT_MARKER');
  }, 20_000);

  it('waits for the computer when it defers a device step', async () => {
    const run = await fixture(() => ({ calls: [{ id: 'call-local', name: 'open_local_file', input: { path: '/Users/me/report.xlsx' } }] }));
    const deviceTools = [{
      name: 'open_local_file', description: 'Open a file on the computer', location: 'device' as const, deviceId: 'device-1',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    }];
    const attempt = await launch(run.options({ start: { deviceTools }, localStep: () => ({ deferred: true }) }));
    const { code, settled } = await settle(attempt);
    expect(settled, attempt.stderr()).toMatchObject({ stopReason: 'suspended' });
    expect(code).toBe(0);
    expect(requestsOf(attempt, 'wait.enter')).toEqual([{
      kind: 'localStep', toolUseId: 'call-local',
      detail: { deviceId: 'device-1', tool: 'open_local_file', input: { path: '/Users/me/report.xlsx' }, reason: 'Run open_local_file on the computer' },
    }]);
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
