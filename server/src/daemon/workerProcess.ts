import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  parseWorkerNotification, parseWorkerParams, parseWorkerResult, type DaemonMethod, type WorkerMethod,
} from '@abu/protocol/worker';

// The daemon's end of one worker process (task brief §6.4): NDJSON JSON-RPC 2.0
// over the worker's stdio. Every request the worker sends is validated against the
// worker protocol and answered by the attempt's handler.

/** An error the daemon answers a worker request with, carrying its JSON-RPC code. */
export class WorkerRequestFailure extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = 'WorkerRequestFailure';
    this.code = code;
  }
}

export interface WorkerHandler {
  request(method: DaemonMethod, params: Record<string, unknown>): Promise<unknown>;
  notify(method: 'run.lines', params: Record<string, unknown>): void;
}

export interface WorkerLaunch {
  workerPath: string;
  dataDir: string;
  resourceDir: string;
  handler: WorkerHandler;
}

export interface WorkerProcess {
  /** Exit code of the process; a signal counts as -1. */
  readonly exited: Promise<number>;
  request(method: WorkerMethod, params: Record<string, unknown>): Promise<unknown>;
  /** The last lines the worker wrote to stderr. */
  stderr(): string;
  /** False once the process exited; its unanswered requests are then refused. */
  running(): boolean;
  kill(): Promise<number>;
}

const STDERR_TAIL = 16 * 1024;

/**
 * The command that starts a worker. A Linux installation names setpriv in ABU_WORKER_SETPRIV
 * (abu.service): the daemon holds CAP_DAC_READ_SEARCH and CAP_DAC_OVERRIDE to read and write
 * the folders tasks close, and the worker starts with every capability set cleared and with
 * no_new_privs, so no setuid program it runs gains them back.
 */
export function workerCommand(workerPath: string, setpriv: string | undefined): [string, string[]] {
  if (setpriv === undefined) return [process.execPath, [workerPath]];
  return [setpriv, ['--inh-caps=-all', '--ambient-caps=-all', '--bounding-set=-all', '--no-new-privs', '--', process.execPath, workerPath]];
}

export function spawnWorker(launch: WorkerLaunch): WorkerProcess {
  const [file, args] = workerCommand(launch.workerPath, process.env.ABU_WORKER_SETPRIV);
  const child = spawn(file, args, {
    cwd: launch.dataDir,
    env: { PATH: process.env.PATH, ABU_DATA_DIR: launch.dataDir, ABU_RESOURCE_DIR: launch.resourceDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-STDERR_TAIL); });
  let running = true;
  const replies = new Map<number, { method: WorkerMethod; resolve(value: unknown): void; reject(error: Error): void }>();
  const exited = new Promise<number>((resolve) => child.once('exit', (code) => {
    running = false;
    for (const [, reply] of replies) reply.reject(new Error(`The worker exited before answering ${reply.method}`));
    replies.clear();
    resolve(code ?? -1);
  }));
  // A write that races the worker's exit fails with EPIPE: the worker is gone, and its exit ends the attempt.
  child.stdin.on('error', () => { child.kill('SIGKILL'); });
  let sequence = 0;

  function send(message: unknown): void {
    if (running && child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async function answer(id: string, method: string, raw: unknown): Promise<void> {
    let params: Record<string, unknown>;
    try {
      params = parseWorkerParams(method, raw) as Record<string, unknown>;
    } catch (error) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: (error as Error).message } });
      return;
    }
    await launch.handler.request(method as DaemonMethod, params).then(
      (result) => send({ jsonrpc: '2.0', id, result: parseWorkerResult(method, result) }),
      // The worker receives every failure as its JSON-RPC error and ends the tool or the run with it.
      // A failure that names a JSON-RPC code (`WorkerRequestFailure`, `env.fetch`'s
      // outcomeUnknown / requestDenied) keeps it; a system error code is a string.
      (error: unknown) => {
        const code = error instanceof Error && 'code' in error && typeof error.code === 'number' ? error.code : -32603;
        send({ jsonrpc: '2.0', id, error: { code, message: error instanceof Error ? error.message : String(error) } });
      },
    );
  }

  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    const message = JSON.parse(line) as { id?: string | number; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string } };
    if (typeof message.method === 'string') {
      if (message.id === undefined) {
        launch.handler.notify('run.lines', parseWorkerNotification(message.method, message.params) as Record<string, unknown>);
        return;
      }
      void answer(String(message.id), message.method, message.params);
      return;
    }
    const reply = replies.get(message.id as number);
    if (!reply) throw new Error(`Unexpected worker reply: ${line}`);
    replies.delete(message.id as number);
    if (message.error) reply.reject(new Error(`${reply.method} was refused: ${message.error.message}`));
    else reply.resolve(parseWorkerResult(reply.method, message.result));
  });

  return {
    exited,
    stderr: () => stderr,
    running: () => running,
    request(method, params) {
      if (!running) return Promise.reject(new Error(`The worker exited before ${method}`));
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        replies.set(id, { method, resolve, reject });
        send({ jsonrpc: '2.0', id, method, params });
      });
    },
    kill() {
      if (running) child.kill('SIGKILL');
      return exited;
    },
  };
}
