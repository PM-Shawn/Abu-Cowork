import { spawn, type ChildProcess } from 'node:child_process';
import { RpcErrorCode } from '@abu/protocol';
import { RpcFailure } from '../link/rpcFailure';
import { createInterface } from 'node:readline';
import { markSpawnError } from '../env/temporaryErrors';
import { fatal, StorageFailure } from '../store/store';
import {
  parseDaemonNotification, parseWorkerNotification, parseWorkerParams, parseWorkerResult, STORAGE_METHODS,
  type DaemonMethod, type DaemonNotification, type WorkerMethod, type WorkerNotification,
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
  notify(method: WorkerNotification, params: Record<string, unknown>): void;
}

export interface WorkerLaunch {
  workerPath: string;
  dataDir: string;
  resourceDir: string;
  handler: WorkerHandler;
  /** Redacts secrets from daemon-side worker diagnostics before they are logged. */
  redact?: (text: string) => string;
}

export interface WorkerProcess {
  /** Exit code of the process; a signal counts as -1. */
  readonly exited: Promise<number>;
  request(method: WorkerMethod, params: Record<string, unknown>): Promise<unknown>;
  notify(method: DaemonNotification, params: Record<string, unknown>): void;
  /** The last lines the worker wrote to stderr. */
  stderr(): string;
  /** False once the process exited; its unanswered requests are then refused. */
  running(): boolean;
  kill(): Promise<number>;
}

const STDERR_TAIL = 16 * 1024;

function unstartedWorker(child: ChildProcess): WorkerProcess {
  const failure = Promise.withResolvers<never>();
  child.once('error', error => {
    markSpawnError(error);
    failure.reject(error);
  });
  return {
    exited: failure.promise, request: () => failure.promise, notify() {}, stderr: () => '', running: () => false, kill: () => Promise.resolve(-1),
  };
}

export function spawnWorker(launch: WorkerLaunch): WorkerProcess {
  const child = spawn(process.execPath, [launch.workerPath], {
    cwd: launch.dataDir,
    env: { PATH: process.env.PATH, ABU_DATA_DIR: launch.dataDir, ABU_RESOURCE_DIR: launch.resourceDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  // A process that did not start may have no pipes; its error follows.
  if (child.pid === undefined) return unstartedWorker(child);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-STDERR_TAIL); });
  let running = true;
  const replies = new Map<number, { method: WorkerMethod; resolve(value: unknown): void; reject(error: Error): void }>();
  const exit = Promise.withResolvers<number>();
  child.once('exit', (code) => {
    running = false;
    for (const [, reply] of replies) reply.reject(new Error(`The worker exited before answering ${reply.method}`));
    replies.clear();
    exit.resolve(code ?? -1);
  });
  const exited = exit.promise;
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
      (result) => {
        let validated: unknown;
        try {
          validated = parseWorkerResult(method, result, params);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          const line = `[worker] invalid reply for ${method}: ${reason}`;
          console.error(launch.redact ? launch.redact(line) : line);
          if (running) child.kill('SIGKILL');
          return;
        }
        send({ jsonrpc: '2.0', id, result: validated });
      },
      // Storage failures belong to the daemon. Other failures are reported to the worker.
      // A failure that names a JSON-RPC code (`WorkerRequestFailure`, `env.fetch`'s
      // outcomeUnknown / requestDenied) keeps it; a system error code is a string.
      (error: unknown) => {
        if (error instanceof StorageFailure) throw error;
        const code = error instanceof Error && 'code' in error && typeof error.code === 'number' ? error.code : -32603;
        // Parser and transport errors can include excerpts of a provider response.
        const message = STORAGE_METHODS.has(method) ? 'Storage request failed'
          : method === 'web.search' && !(error instanceof WorkerRequestFailure)
          ? 'Search request failed'
          : (method === 'image.generate' || method === 'image.edit') && !(error instanceof WorkerRequestFailure)
          ? 'Image request failed' : error instanceof Error ? error.message : String(error);
        send({ jsonrpc: '2.0', id, error: { code, message } });
      },
    );
  }

  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    const message = JSON.parse(line) as { id?: string | number; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string } };
    if (typeof message.method === 'string') {
      if (message.id === undefined) {
        const params = parseWorkerNotification(message.method, message.params) as Record<string, unknown>;
        launch.handler.notify(message.method as WorkerNotification, params);
        return;
      }
      answer(String(message.id), message.method, message.params).then(undefined, error => {
        if (!running) return fatal(error);
        exit.reject(error);
        child.kill('SIGKILL');
      });
      return;
    }
    const reply = replies.get(message.id as number);
    if (!reply) throw new Error('Unexpected worker reply ID');
    replies.delete(message.id as number);
    const refusal = reply.method.startsWith('worker.browser.') && Object.values(RpcErrorCode).find(code => code === message.error?.code);
    if (refusal) reply.reject(new RpcFailure(refusal, message.error!.message));
    else if (message.error) reply.reject(new Error(`${reply.method} was refused: ${message.error.message}`));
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
    notify(method, params) {
      if (!running) return;
      send({ jsonrpc: '2.0', method, params: parseDaemonNotification(method, params) });
    },
    kill() {
      if (running) child.kill('SIGKILL');
      return exited;
    },
  };
}
