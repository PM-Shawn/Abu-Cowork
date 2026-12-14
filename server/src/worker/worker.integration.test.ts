import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { duplexPair, PassThrough } from 'node:stream';
import { EnvBackgroundJobs } from '../env/backgroundJobs';
import { refreshSkills } from '../env/skills';
import path from 'node:path';
import sharp from 'sharp';
import { useSettingsStore } from '@/stores/settingsStore';
import type { WorkerStartParams } from '@abu/protocol/worker';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { createNodeContinuation } from './hosts/nodeContinuation';
import { createDaemonStore, requestsOf, startAttempt, type AttemptOptions, type DaemonStore, type WorkerAttempt } from './testing/testDaemon';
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

async function fixture(answer: (call: ModelCall, index: number) => ModelAnswer): Promise<Fixture & { model: Awaited<ReturnType<typeof startFakeModel>> }> {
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
    models: [{ id: 'test-model', name: 'Test model', capabilities: ['tool_use'], contextWindow: 64000 }],
    declaredCapabilities: { supportsTools: true, supportsImages: false },
  }];
  settings.activeModel = { providerId: 'test-provider', modelId: 'test-model' };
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
    permissionMode: 'standard', model: { providerId: 'test-provider', modelId: 'test-model' },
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
    expect(JSON.stringify(attempt.received) + attempt.stderr()).not.toContain('worker-secret-marker');
  }, 20_000);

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
    run.store.outcomeDecisions.set('use-1', decision);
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
    expect(requestsOf(worker, 'wait.enter')).toMatchObject([{ kind: 'outcome', toolUseId: 'use-1' }]);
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
    expect(requestsOf(attempt, 'wait.enter')).toEqual([expect.objectContaining({ kind: 'approval', toolUseId: 'skill-command' })]);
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

  it('extracts a mounted skill PDF in the bundled worker from env.file bytes', async () => {
    const run = await fixture((_call, index) => index ? 'Done.' : {
      calls: [{ id: 'read-pdf', name: 'read_file', input: { path: '/opt/abu-skills/theme-factory/theme-showcase.pdf' } }],
    });
    const options = run.options({ resourceDir: process.cwd(), workerArgs: ['--no-addons'] });
    await refreshSkills(options.environment.skills, options);
    const attempt = await launch(options);
    expect((await settle(attempt)).settled, attempt.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(toolResults(run.model.calls[1]).read_file).toMatch(/Ocean Depths/i);
    expect(requestsOf(attempt, 'env.exec')).toEqual([]);
  }, 20_000);

  /**
   * Runs a message that attaches `bytes` at `attachment` with a vision model whose first answer
   * reads the file, and returns the run and the images the model received in its next call.
   */
  async function readAttachedImage(attachment: string, bytes: Uint8Array) {
    const run = await fixture((_call, index) => index ? 'Seen.' : {
      calls: [{ id: 'read-image', name: 'read_file', input: { path: attachment } }],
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

  it('builds routing and the system prompt in the worker from the server skills and experts', async () => {
    const run = await fixture(() => 'Routed.');
    const abu = path.join(run.root, 'data', 'home', '.abu');
    await fs.mkdir(path.join(abu, 'skills', 'quarterly-report'), { recursive: true });
    await fs.writeFile(path.join(abu, 'skills', 'quarterly-report', 'SKILL.md'),
      '---\nname: quarterly-report\ndescription: Write the quarterly report\n---\nSKILL_BODY_MARKER: follow the report template.');
    await fs.writeFile(path.join(abu, 'ABU.md'), 'USER_RULE_MARKER');
    await fs.mkdir(path.join(abu, 'memory'), { recursive: true });
    await fs.writeFile(path.join(abu, 'memory', 'MEMORY.md'), 'MEMORY_INDEX_MARKER');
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
    await fs.writeFile(path.join(abu, 'projects', 'demo', 'memory', 'MEMORY.md'), '\uFEFFBOM_MEMORY_MARKER');

    const options = run.options({ start: { projectKey: 'demo', message: '/summary Summarize the notes.' } });
    await refreshSkills(options.environment.skills, options);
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
    expect(requestsOf(attempt, 'wait.enter')).toMatchObject([{ kind: 'approval', toolUseId: 'expert-command' }]);
    const saved = requestsOf(attempt, 'state.save').at(-1);
    expect(saved?.state).toMatchObject({ loop: { delegate: { input: { agent: { name: 'analyst' } } } },
      subagent: { turn: { modelCompleted: true, calls: [{ id: 'expert-command' }] } } });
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
    run.store.approvals.set('expert-command', { decision: 'allow' });
    const resumed = await launch(run.options({ start: { mode: 'resume', message: undefined, deviceTools },
      localStep: () => ({ result: 'Expert totals recorded.' }) }));
    const { code, settled } = await settle(resumed);
    expect(settled, resumed.stderr()).toMatchObject({ stopReason: 'completed' });
    expect(code).toBe(0);
    expect(requestsOf(resumed, 'env.exec')).toHaveLength(1);
    expect(run.model.calls).toHaveLength(3);
    expect(toolResults(run.model.calls[1]).run_command).toBeDefined();
    expect(toolResults(run.model.calls[2]).record_totals).toBe('Expert totals recorded.');
    expect(requestsOf(resumed, 'ops.begin')).toMatchObject([{ toolUseId: 'expert-record' }]);
    expect(requestsOf(resumed, 'ops.complete')).toMatchObject([{ result: 'Expert totals recorded.' }]);
    expect(JSON.stringify(requestsOf(resumed, 'run.lines'))).toContain('The totals match.');
  }, 20_000);

  it('runs a model-selected expert inside a resumable delegate_to_agent call', async () => {
    const run = await fixture((_call, index) => {
      if (index === 0) return { calls: [{ id: 'delegate-1', name: 'delegate_to_agent',
        input: { agent_name: 'analyst', task: 'Inspect the report.' } }] };
      if (index === 1) return { calls: [{ id: 'cleanup', name: 'run_command', input: { command: 'rm -f note.txt' } }] };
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
    expect(wait).toMatchObject({ kind: 'approval', detail: { command: 'rm -f note.txt' } });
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
    expect(requestsOf(attempt, 'env.fetch')[0]).toMatchObject({ toolUseId: 'call-fetch', method: 'GET' });
    const order = methods(attempt);
    const begin = order.indexOf('ops.begin');
    const complete = order.indexOf('ops.complete');
    expect(requestsOf(attempt, 'ops.begin')[0]).toMatchObject({ toolUseId: 'call-fetch', toolName: 'http_fetch', userText: `GET ${run.model.pageUrl}/orders` });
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
    run.store.commands.set('command-1', { stdout: 'previous output', stderr: '', finished: false, exitCode: null, timedOut: false, truncated: false });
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
      toolUseId: 'call-local', argsSha256: '032e060f87ceeb134d10c997ea05f9a911ea76645d96c955fb6f0924561c3b69',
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
    expect(requestsOf(attempt, 'wait.enter')).toEqual([{
      kind: 'localStep', toolUseId: 'call-local',
      detail: { deviceId: 'device-1', tool: 'open_local_file', input: { path: '/Users/me/report.xlsx' }, reason: 'Run open_local_file on the computer',
        toolUseId: 'call-local', argsSha256: 'b7e8c42ebb5c0e4f4fb59a6344d9ab04de13169122de186bf60117986832589e' },
    }]);
    expect(requestsOf(attempt, 'ops.begin')).toMatchObject([{ toolUseId: 'call-local' }]);
    expect(requestsOf(attempt, 'ops.complete')).toEqual([]);
    expect(run.store.operations.has('call-local')).toBe(false);
    const beginReplies: unknown[] = [];
    const resumed = await launch(run.options({ start: { deviceTools, mode: 'resume', message: undefined },
      observeReply: (method, result) => { if (method === 'ops.begin') beginReplies.push(result); },
      localStep: () => ({ result: 'Opened on device' }) }));
    expect(await settle(resumed), resumed.stderr()).toMatchObject({ code: 0, settled: { stopReason: 'completed' } });
    expect(requestsOf(resumed, 'ops.begin')).toMatchObject([{ toolUseId: 'call-local' }]);
    expect(beginReplies).toEqual([{ kind: 'execute', opId: run.store.operations.get('call-local')?.opId }]);
    expect(requestsOf(resumed, 'localStep.invoke')).toHaveLength(1);
    expect(requestsOf(resumed, 'ops.complete')).toEqual([{ opId: run.store.operations.get('call-local')?.opId, result: 'Opened on device' }]);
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
    expect(requestsOf(worker, 'env.job.start')).toMatchObject([{ background: true, toolUseId: 'start' }]);
    expect(requestsOf(worker, 'env.job.read')).toEqual([{ jobId, offset: 0 }, { jobId, offset: 0 }]);
    expect(requestsOf(worker, 'env.job.stop')).toEqual([{ jobId }]);
    expect(run.model.calls[1].tools?.map(tool => tool.function.name))
      .toEqual(expect.arrayContaining(['background_command_output', 'stop_background_command']));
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
