import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { WORKER_ERROR_CODES, type WorkerStartParams } from '@abu/protocol/worker';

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
  operations: Map<string, { opId: string; toolName: string; userText: string; result?: Json }>;
}

export function createDaemonStore(): DaemonStore {
  return { saved: null, stopRequested: false, approvals: new Map(), answers: new Map(), operations: new Map() };
}

export interface TestEnvironment {
  workspace: string;
  home: string;
}

export interface WorkerRequest {
  method: string;
  params: Params;
}

export interface AttemptOptions {
  workerPath: string;
  dataDir: string;
  resourceDir: string;
  environment: TestEnvironment;
  store: DaemonStore;
  settings: Record<string, unknown>;
  start: Omit<WorkerStartParams, 'hidden'> & { hidden?: boolean };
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
  const target = value as { root: 'workspace' | 'home'; path: string };
  const segments = target.path.split('/').filter(Boolean);
  if (segments.includes('..')) throw new EnvFailure(-32602, 'Path leaves its root');
  return path.join(target.root === 'workspace' ? environment.workspace : environment.home, ...segments);
}

/** Maps an absolute env path argument onto the test directories. */
function hostPath(environment: TestEnvironment, value: string): string {
  if (value === '/workspace' || value.startsWith('/workspace/')) return path.join(environment.workspace, value.slice('/workspace'.length));
  if (value === '/home/abu' || value.startsWith('/home/abu/')) return path.join(environment.home, value.slice('/home/abu'.length));
  return value;
}

function notFound(error: NodeJS.ErrnoException): never {
  if (error.code === 'ENOENT') throw new EnvFailure(WORKER_ERROR_CODES.notFound, 'Path does not exist');
  throw error;
}

async function envFile(environment: TestEnvironment, params: Params): Promise<Json> {
  const target = envPath(environment, params.path);
  switch (params.op) {
    case 'read':
      return { data: (await fs.readFile(target).then(undefined, notFound)).toString('base64') };
    case 'write':
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, Buffer.from(params.data as string, 'base64'));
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

function envExec(environment: TestEnvironment, params: Params): Promise<Json> {
  const [program, ...args] = (params.cmd as string[]).map(value => hostPath(environment, value));
  const child = spawn(program, args, {
    cwd: hostPath(environment, params.cwd as string),
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: environment.home, ...(params.env as Record<string, string>) },
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: params.timeoutMs as number,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.end(params.stdin ? Buffer.from(params.stdin as string, 'base64') : undefined);
  return new Promise(resolve => child.once('close', (code, signal) => {
    resolve({ exitCode: code, stdout, stderr, timedOut: signal === 'SIGTERM', truncated: false });
  }));
}

/** Starts one attempt: a fresh worker process given settings and its start request. */
export async function startAttempt(options: AttemptOptions): Promise<WorkerAttempt> {
  const { store, environment } = options;
  const child = spawn(process.execPath, [options.workerPath], {
    cwd: options.dataDir,
    env: { PATH: process.env.PATH, ABU_DATA_DIR: options.dataDir, ABU_RESOURCE_DIR: options.resourceDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  let running = true;
  const exited = new Promise<number>(resolve => child.once('exit', code => {
    running = false;
    resolve(code ?? -1);
  }));
  const received: WorkerRequest[] = [];
  const replies = new Map<number, (message: Record<string, unknown>) => void>();
  let sequence = 0;

  function send(message: unknown): void {
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  const attempt: WorkerAttempt = {
    received,
    exited,
    stderr: () => stderr,
    stop: () => {
      if (running) child.kill('SIGKILL');
      return exited;
    },
    request(method, params) {
      const id = ++sequence;
      return new Promise(resolve => {
        replies.set(id, resolve);
        send({ jsonrpc: '2.0', id, method, params });
      });
    },
  };

  async function answer(method: string, params: Params): Promise<Json> {
    switch (method) {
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
        return envExec(environment, params);
      case 'env.file':
        return envFile(environment, params);
      case 'ops.begin': {
        const existing = store.operations.get(params.toolUseId as string);
        if (existing) return existing.result === undefined ? { opId: existing.opId } : { opId: existing.opId, completed: { result: existing.result } };
        const opId = `op-${store.operations.size + 1}`;
        store.operations.set(params.toolUseId as string, { opId, toolName: params.toolName as string, userText: params.userText as string });
        return { opId };
      }
      case 'ops.complete': {
        const operation = [...store.operations.values()].find(item => item.opId === params.opId);
        if (!operation) throw new EnvFailure(-32602, 'Unknown operation');
        operation.result = params.result as Json;
        return { ok: true };
      }
      case 'localStep.invoke':
        if (!options.localStep) throw new EnvFailure(-32601, 'No device answers local steps');
        return options.localStep(params);
      case 'wait.enter':
      case 'run.settled':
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
      result => send({ jsonrpc: '2.0', id, result }),
      (error: unknown) => {
        if (!(error instanceof EnvFailure)) throw error;
        send({ jsonrpc: '2.0', id, error: { code: error.code, message: error.message } });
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
    reply(message);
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
