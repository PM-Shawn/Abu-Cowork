import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { WORKER_ERROR_CODES, type WorkerStartParams } from '@abu/protocol/worker';
import { EgressProxy } from '../../env/egressProxy';
import { EnvBackgroundJobs, type EnvJobRecord } from '../../env/backgroundJobs';
import type { EnvHandle } from '../../env/driver';
import type { DaemonParams, DaemonResult } from '../daemonChannel';
import { ENV_PYTHON } from '../hosts/envProgram';

// A daemon for worker tests: it spawns the real worker bundle and answers its
// requests the way section 6.4 describes. The task environment is a pair of
// directories under the test root, standing in for `/workspace` and `/home/abu`.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Params = Record<string, unknown>;

export interface SavedState {
  revision: number;
  state: Record<string, unknown>;
}

/** Durable daemon records shared by every attempt of one run. */
export interface DaemonStore {
  saved: SavedState | null;
  stopRequested: boolean;
  approvals: Map<string, { decision: 'allow' | 'deny'; reason?: string }>;
  answers: Map<string, Array<{ header: string; question: string; selected: string[] }>>;
  operations: Map<string, { opId: string; toolName: string; userText: string; argumentsDigest?: string; result?: Json; isError?: boolean }>;
  outcomeDecisions: Map<string, 'alreadyCompleted' | 'retry'>;
  jobRecords: Map<string, EnvJobRecord>;
  jobs?: EnvBackgroundJobs;
  commands: Map<string, DaemonResult<'env.exec'> & { finished: boolean }>;
}

export function createDaemonStore(): DaemonStore {
  return {
    saved: null, stopRequested: false, approvals: new Map(), answers: new Map(),
    operations: new Map(), outcomeDecisions: new Map(), jobRecords: new Map(), commands: new Map(),
  };
}

export interface TestEnvironment {
  workspace: string;
  home: string;
  skills: string;
}

export interface WorkerRequest {
  method: string;
  params: Params;
}

export interface AttemptOptions {
  network?: ConstructorParameters<typeof EgressProxy>[1];
  workerPath: string;
  workerArgs?: string[];
  dataDir: string;
  resourceDir: string;
  environment: TestEnvironment;
  store: DaemonStore;
  settings: Record<string, unknown>;
  start: Omit<WorkerStartParams, 'hidden'> & { hidden?: boolean };
  onSpawn?(attempt: WorkerAttempt): void;
  observeReply?(method: string, result: Json): void;
  /** Answers `localStep.invoke`; a test without device tools leaves it out. */
  localStep?(params: Params): Json;
  /** Runs before the default answer of a request; a returned value replaces it. */
  intercept?(request: WorkerRequest, attempt: WorkerAttempt): Promise<{ result: Json } | { error: { code: number; message: string } } | undefined> | undefined;
}

export interface WorkerAttempt {
  /** Every request and notification the worker sent, in order. */
  readonly received: WorkerRequest[];
  readonly exited: Promise<number>;
  stderr(): string;
  closeInput(): void;
  request(method: string, params: Params): Promise<Record<string, unknown>>;
  /** Ends a worker that is still running and waits for it to exit. */
  stop(): Promise<number>;
}

class EnvFailure extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function envPath(environment: TestEnvironment, value: unknown): string {
  const target = value as { root: keyof TestEnvironment; path: string };
  const segments = target.path.split('/').filter(Boolean);
  if (segments.includes('..')) throw new EnvFailure(-32602, 'Path leaves its root');
  return path.join(environment[target.root], ...segments);
}

const bundledPython = path.resolve('electron/.runtime/python-runtime/bin/python3');
/** This computer's interpreter with the document libraries of the task image; a test that needs it is skipped without one. */
export const documentPython = process.env.OFFICE_SKILLS_PYTHON ?? (existsSync(bundledPython) ? bundledPython : undefined);

/** Maps an absolute env path argument onto the test directories. */
function hostPath(environment: TestEnvironment, value: string): string {
  if (value === ENV_PYTHON && documentPython) return documentPython;
  if (value === '/workspace' || value.startsWith('/workspace/')) return path.join(environment.workspace, value.slice('/workspace'.length));
  if (value === '/home/abu' || value.startsWith('/home/abu/')) return path.join(environment.home, value.slice('/home/abu'.length));
  if (value === '/opt/abu-skills' || value.startsWith('/opt/abu-skills/')) return path.join(environment.skills, value.slice('/opt/abu-skills'.length));
  return value;
}

function notFound(error: NodeJS.ErrnoException): never {
  if (error.code === 'ENOENT') throw new EnvFailure(WORKER_ERROR_CODES.notFound, 'Path does not exist');
  throw error;
}

async function envFile(environment: TestEnvironment, params: Params): Promise<Json> {
  const target = envPath(environment, params.path);
  if (!['read', 'digest', 'list'].includes(String(params.op))
    && [params.path, params.to].some(value => (value as {root?: string} | undefined)?.root === 'skills')) {
    throw new EnvFailure(-32602, 'The skills directory is read-only');
  }
  switch (params.op) {
    case 'read':
      return { data: (await fs.readFile(target).then(undefined, notFound)).toString('base64') };
    case 'write':
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, Buffer.from(params.data as string, 'base64'));
      return { ok: true };
    case 'mkdir':
      await fs.mkdir(target, { recursive: true });
      return { ok: true };
    case 'list': {
      const entries = await fs.readdir(target, { withFileTypes: true }).then(undefined, notFound);
      return { entries: entries.map(entry => ({
        name: entry.name,
        kind: entry.isFile() ? 'file' : entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symlink' : 'other',
      })) };
    }
    case 'rename':
      await fs.rename(target, envPath(environment, params.to)).then(undefined, notFound);
      return { ok: true };
    case 'remove':
      await fs.rm(target, { recursive: true }).then(undefined, notFound);
      return { ok: true };
    case 'digest':
      return { sha256: createHash('sha256').update(await fs.readFile(target).then(undefined, notFound)).digest('hex') };
    default:
      throw new EnvFailure(-32602, `Unknown file operation: ${String(params.op)}`);
  }
}

async function envExec(environment: TestEnvironment, params: DaemonParams<'env.exec'>, store: DaemonStore): Promise<Json> {
  const saved = store.commands.get(params.toolUseId);
  if (saved) {
    const { finished, ...output } = saved;
    if (!finished) output.stderr = [output.stderr, 'The server restarted and interrupted this command.'].filter(Boolean).join('\n');
    return output;
  }
  const [program, ...args] = params.cmd.map(value => hostPath(environment, value));
  const child = spawn(program, args, {
    cwd: hostPath(environment, params.cwd),
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: environment.home, ...params.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: params.timeoutMs,
  });
  const entry: DaemonResult<'env.exec'> & { finished: boolean } = {
    finished: false, exitCode: null, stdout: '', stderr: '', timedOut: false, truncated: false,
  };
  store.commands.set(params.toolUseId, entry);
  for (const stream of ['stdout', 'stderr'] as const) {
    child[stream].setEncoding('utf8').on('data', (chunk: string) => {
      const remaining = params.maxOutputBytes - Buffer.byteLength(entry[stream]);
      if (Buffer.byteLength(chunk) <= remaining) entry[stream] += chunk;
      else {
        entry.truncated = true;
        entry[stream] += Buffer.from(chunk).subarray(0, Math.max(0, remaining)).toString('utf8').replace(/\uFFFD$/u, '');
      }
    });
  }
  child.stdin.end(params.stdin ? Buffer.from(params.stdin, 'base64') : undefined);
  const [code, signal] = await once(child, 'close');
  entry.exitCode = code;
  entry.timedOut = signal === 'SIGTERM';
  entry.finished = true;
  return { stdout: entry.stdout, stderr: entry.stderr, exitCode: entry.exitCode, timedOut: entry.timedOut, truncated: entry.truncated };
}

function backgroundEnvironment(environment: TestEnvironment): Pick<EnvHandle, 'exec'> {
  return {
    exec(cmd, options) {
      const [program, ...args] = cmd.map(value => hostPath(environment, value));
      const child = spawn(program, args, { cwd: hostPath(environment, options.cwd),
        env: { PATH: process.env.PATH, HOME: environment.home, ...options.env }, stdio: ['pipe', 'pipe', 'pipe'] });
      const exit = once(child, 'close').then(([code]) => typeof code === 'number' ? code : -1);
      if (!options.stdin) child.stdin.end();
      return { stdout: child.stdout, stderr: child.stderr, stdin: child.stdin, exit,
        async terminate() { child.kill(); await exit; } };
    },
  };
}

/** Starts one attempt: a fresh worker process given settings and its start request. */
export async function startAttempt(options: AttemptOptions): Promise<WorkerAttempt> {
  const { store, environment } = options;
  const proxy = new EgressProxy(options.start.envId, options.network);
  const jobs = store.jobs ??= new EnvBackgroundJobs(backgroundEnvironment(environment), store.jobRecords);
  const child = spawn(process.execPath, [...(options.workerArgs ?? []), options.workerPath], {
    cwd: options.dataDir,
    env: { PATH: process.env.PATH, ABU_DATA_DIR: options.dataDir, ABU_RESOURCE_DIR: options.resourceDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  let running = true;
  const replies = new Map<number, { resolve(message: Record<string, unknown>): void; reject(error: Error): void }>();
  function rejectPending(error: Error) {
    for (const reply of replies.values()) reply.reject(error);
    replies.clear();
  }
  child.once('error', rejectPending);
  child.stdin.on('error', rejectPending);
  const exited = new Promise<number>(resolve => child.once('close', code => {
    running = false;
    rejectPending(new Error(`Worker exited before replying (code ${code})`));
    resolve(code ?? -1);
  }));
  const received: WorkerRequest[] = [];
  let sequence = 0;

  function send(message: unknown): void {
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  const attempt: WorkerAttempt = {
    received,
    exited,
    stderr: () => stderr,
    closeInput: () => child.stdin.end(),
    stop: () => {
      if (running) child.kill('SIGKILL');
      return exited;
    },
    request(method, params) {
      const id = ++sequence;
      if (!running) return Promise.reject(new Error('Worker exited'));
      return new Promise((resolve, reject) => {
        replies.set(id, { resolve, reject });
        send({ jsonrpc: '2.0', id, method, params });
      });
    },
  };
  options.onSpawn?.(attempt);

  async function answer(method: string, params: Params): Promise<Json> {
    switch (method) {
      case 'memory.epoch':
        return '0';
      case 'input.acceptSteering':
      case 'ledger.writing':
      case 'ledger.written':
      case 'turn.capture':
        return { ok: true };
      case 'input.takeSteering':
        return { items: [] };
      case 'state.load':
        return store.saved && { revision: store.saved.revision, state: store.saved.state as Json };
      case 'state.save': {
        const current = store.saved?.revision ?? 0;
        if (params.expectedRevision !== current) throw new EnvFailure(WORKER_ERROR_CODES.revisionConflict, 'Revision conflict');
        store.saved = { revision: current + 1, state: params.state as Record<string, unknown> };
        return { revision: current + 1, stopRequested: store.stopRequested };
      }
      case 'approvals.lookup':
        return (store.approvals.get(params.toolUseId as string) ?? null) as Json;
      case 'questions.lookup': {
        const answers = store.answers.get(params.toolUseId as string);
        return answers ? { answers } : null;
      }
      case 'env.exec':
        return envExec(environment, params as DaemonParams<'env.exec'>, store);
      case 'env.file':
        return envFile(environment, params);
      case 'env.fetch':
        return proxy.fetch(params as DaemonParams<'env.fetch'>);
      case 'env.job.start':
        return jobs.start(params as DaemonParams<'env.job.start'>);
      case 'env.job.read':
        return jobs.read(params as DaemonParams<'env.job.read'>);
      case 'env.job.stop':
        return jobs.stop(params as DaemonParams<'env.job.stop'>);
      case 'ops.begin': {
        const toolUseId = params.toolUseId as string;
        const existing = store.operations.get(toolUseId);
        if (existing) {
          const decision = store.outcomeDecisions.get(toolUseId);
          store.outcomeDecisions.delete(toolUseId);
          if (decision === 'alreadyCompleted') existing.result = 'The user confirmed this operation was completed.';
          if (existing.result !== undefined) {
            return { kind: 'completed', result: existing.result, ...(existing.isError !== undefined ? { isError: existing.isError } : {}) };
          }
          if (decision === 'retry') return { kind: 'execute', opId: existing.opId };
          throw new EnvFailure(WORKER_ERROR_CODES.opUndecided, 'The operation requires an outcome decision');
        }
        const opId = `op-${store.operations.size + 1}`;
        store.operations.set(params.toolUseId as string, { opId, toolName: params.toolName as string, userText: params.userText as string,
          argumentsDigest: params.argumentsDigest as string | undefined });
        return { kind: 'execute', opId };
      }
      case 'ops.lookup': {
        const existing = store.operations.get(params.toolUseId as string);
        if (existing?.result === undefined || existing.toolName !== params.toolName || existing.argumentsDigest !== params.argumentsDigest) return null;
        return { result: existing.result, ...(existing.isError !== undefined ? { isError: existing.isError } : {}) };
      }
      case 'ops.complete': {
        const operation = [...store.operations.values()].find(item => item.opId === params.opId);
        if (!operation) throw new EnvFailure(-32602, 'Unknown operation');
        operation.result = params.result as Json;
        if (typeof params.isError === 'boolean') operation.isError = params.isError;
        return { ok: true };
      }
      case 'localStep.invoke':
        if (!options.localStep) throw new EnvFailure(-32601, 'No device answers local steps');
        return options.localStep(params);
      case 'wait.enter':
        if (params.kind === 'localStep') store.operations.delete(params.toolUseId as string);
        return { ok: true };
      case 'run.settled':
        if (params.stopReason !== 'suspended') store.saved = null;
        return { ok: true };
      default:
        throw new EnvFailure(-32601, `Method not found: ${method}`);
    }
  }

  async function handle(id: string, request: WorkerRequest): Promise<void> {
    const replaced = await options.intercept?.(request, attempt);
    if (replaced && 'error' in replaced) {
      send({ jsonrpc: '2.0', id, error: replaced.error });
      return;
    }
    if (replaced) {
      send({ jsonrpc: '2.0', id, result: replaced.result });
      return;
    }
    await answer(request.method, request.params).then(
      result => {
        options.observeReply?.(request.method, result);
        send({ jsonrpc: '2.0', id, result });
      },
      (error: unknown) => {
        const code = error instanceof Error && 'code' in error && typeof error.code === 'number' ? error.code : -32603;
        send({ jsonrpc: '2.0', id, error: { code, message: error instanceof Error ? error.message : String(error) } });
      },
    );
  }

  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line) as Record<string, unknown>;
    if (typeof message.method === 'string') {
      const request = { method: message.method, params: (message.params ?? {}) as Params };
      received.push(request);
      if (typeof message.id === 'string') void handle(message.id, request);
      return;
    }
    const reply = replies.get(message.id as number);
    if (!reply) throw new Error(`Unexpected worker reply: ${line}`);
    replies.delete(message.id as number);
    reply.resolve(message);
  });

  void exited.then(() => child.stdin.end());
  for (const [method, params] of [
    ['worker.settings', { revision: 1, settings: options.settings }],
    ['worker.start', { hidden: false, ...options.start }],
  ] as const) {
    const reply = await attempt.request(method, params);
    if (!('result' in reply)) {
      await attempt.stop();
      throw new Error(`${method} was refused: ${JSON.stringify(reply)}\n${stderr}`);
    }
  }
  return attempt;
}

export function requestsOf(attempt: WorkerAttempt, method: string): Params[] {
  return attempt.received.filter(request => request.method === method).map(request => request.params);
}
