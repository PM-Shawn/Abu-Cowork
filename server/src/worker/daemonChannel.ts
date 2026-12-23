import type { z } from 'zod';
import {
  daemonMethods, parseWorkerParams, parseWorkerResult, parseWorkerNotification, WORKER_ERROR_CODES,
  type DaemonMethod, type WorkerNotification,
} from '@abu/protocol/worker';

export type DaemonParams<M extends DaemonMethod> = z.input<(typeof daemonMethods)[M]['params']>;
export type DaemonResult<M extends DaemonMethod> = z.output<(typeof daemonMethods)[M]['result']>;
type Params<M extends DaemonMethod> = DaemonParams<M>;
type Result<M extends DaemonMethod> = DaemonResult<M>;

/** An error response from the daemon, with its JSON-RPC code. */
export class DaemonRequestError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(method: string, code: number, message: string, data?: unknown) {
    super(`${method} failed: ${message}`);
    this.name = 'DaemonRequestError';
    this.code = code;
    this.data = data;
  }
}

export function isDaemonError(error: unknown, code: number): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (current instanceof DaemonRequestError && current.code === code) return true;
  }
  return false;
}

export interface DaemonChannel {
  /** An aborted write returns undefined before it enters the pipe or the pending map. */
  request(method: 'env.cdp', params: Params<'env.cdp'>, signal: AbortSignal): Promise<Result<'env.cdp'> | undefined>;
  request<M extends DaemonMethod>(method: M, params: Params<M>): Promise<Result<M>>;
  notify(method: WorkerNotification, params: unknown): void;
  /** Routes one response line from the daemon. */
  receive(message: { id: string; result?: unknown; error?: { code: number; message: string; data?: unknown } }): void;
  close(): void;
  /** Requests still waiting for the daemon. */
  readonly pending: number;
  /** Resolves once no request is waiting. */
  idle(): Promise<void>;
}

/**
 * Worker → daemon requests over the shared stdout. Every request and result is
 * validated against the worker protocol; a revision conflict on `state.save`
 * ends the process at once so no further tool runs.
 */
export function createDaemonChannel(options: {
  write(message: unknown): void;
  fatal(error: unknown): void;
}): DaemonChannel {
  let counter = 0;
  let closed = false;
  const waiting = new Map<string, { method: string; params: unknown; resolve(value: unknown): void; reject(error: Error): void }>();
  const idleWaiters: Array<() => void> = [];
  function settleIdle(): void {
    if (waiting.size) return;
    for (const resolve of idleWaiters.splice(0)) resolve();
  }
  function request(method: 'env.cdp', params: Params<'env.cdp'>, signal: AbortSignal): Promise<Result<'env.cdp'> | undefined>;
  function request<M extends DaemonMethod>(method: M, params: Params<M>): Promise<Result<M>>;
  function request<M extends DaemonMethod>(method: M, params: Params<M>, signal?: AbortSignal): Promise<Result<M> | undefined> {
    if (closed) return Promise.reject(new Error('The daemon input is closed'));
    // Validate the form that crosses the pipe: absent optional fields are dropped by JSON.
    const parsed = Promise.resolve().then(() => parseWorkerParams(method, JSON.parse(JSON.stringify(params))));
    counter += 1;
    const id = `sq-${counter}`;
    return parsed.then(valid => new Promise<Result<M> | undefined>((resolve, reject) => {
      if (closed) { reject(new Error('The daemon input is closed')); return; }
      if (signal?.aborted) { resolve(undefined); return; }
      waiting.set(id, {
        method, params: valid,
        resolve: value => resolve(value as Result<M>),
        reject,
      });
      options.write({ jsonrpc: '2.0', id, method, params: valid });
    }), error => { options.fatal(error); throw error; });
  }
  return {
    request,
    notify(method, params) {
      const result = Promise.resolve().then(() => parseWorkerNotification(method, params));
      void result.then(valid => options.write({ jsonrpc: '2.0', method, params: valid }), options.fatal);
    },
    receive(message) {
      const entry = waiting.get(message.id);
      if (!entry) throw new Error(`Response to an unknown request: ${message.id}`);
      waiting.delete(message.id);
      const { error } = message;
      if (error) {
        const failure = new DaemonRequestError(entry.method, error.code, error.message, error.data);
        if (entry.method === 'ops.complete' || (entry.method === 'ops.begin' && error.code === WORKER_ERROR_CODES.opUndecided)
          || (entry.method === 'state.save' && error.code === WORKER_ERROR_CODES.revisionConflict)) options.fatal(failure);
        entry.reject(failure);
      } else {
        entry.resolve(parseWorkerResult(entry.method, message.result, entry.params));
      }
      settleIdle();
    },
    close() {
      closed = true;
      for (const entry of waiting.values()) entry.reject(new Error('The daemon input is closed'));
      waiting.clear();
      settleIdle();
    },
    get pending() { return waiting.size; },
    idle() {
      if (!waiting.size) return Promise.resolve();
      return new Promise(resolve => { idleWaiters.push(resolve); });
    },
  };
}
