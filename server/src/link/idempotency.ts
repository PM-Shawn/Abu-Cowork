import { createHash } from 'node:crypto';
import { RpcErrorCode } from '@abu/protocol';
import type { Store } from '../store/store';
import { RetryableRpcFailure, RpcFailure } from './rpcFailure';

/** How long a `clientRequestId` keeps its answer (tech plan §8.1, "幂等"). */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export function pruneRequestResults(store: Store): void {
  store.db.prepare('DELETE FROM request_results WHERE created_at <= ?').run(store.now() - IDEMPOTENCY_TTL_MS);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
  }
  return value;
}

function digestOf(method: string, params: Record<string, unknown>): string {
  const { clientRequestId: _omitted, ...content } = params;
  return createHash('sha256').update(JSON.stringify([method, canonical(content)])).digest('hex');
}

type Outcome = { result: unknown } | { error: { code: RpcErrorCode; message: string } };

/**
 * Requests whose answer is the current state of something that keeps changing after the first
 * answer: an upload offer's offset advances while the bytes arrive, and an upload's missing
 * chunks shrink as they are saved. A repeat with the same content asks again.
 */
const ASKED_AGAIN = new Set(['library.files.put', 'uploads.begin', 'uploads.put', 'cloudFolders.files.put']);

/**
 * Answers a repeated mutating request with the first answer: the same `clientRequestId` with the
 * same content gets the original final result or refusal, with other content a
 * `requestConflict` error.
 */
export class IdempotencyCache {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  async runPrepared(deviceId: string, method: string, params: Record<string, unknown>, prepare: () => Promise<void>, work: () => unknown) {
    const cached = this.store.db.prepare('SELECT digest FROM request_results WHERE device_id=? AND request_id=? AND created_at>?')
      .get(deviceId, String(params.clientRequestId), this.store.now() - IDEMPOTENCY_TTL_MS);
    if (!cached || (ASKED_AGAIN.has(method) && cached.digest === digestOf(method, params))) {
      await prepare().then(undefined, error => {
        this.run(deviceId, method, params, () => { throw error; });
      });
    }
    return this.run(deviceId, method, params, work);
  }

  run(deviceId: string, method: string, params: Record<string, unknown>, work: () => unknown): unknown {
    const clientRequestId = params.clientRequestId;
    if (typeof clientRequestId !== 'string') return work();
    const digest = digestOf(method, params);
    const { db, now } = this.store;
    const outcome: Outcome = this.store.transaction(() => {
      pruneRequestResults(this.store);
      const existing = db.prepare('SELECT digest,result FROM request_results WHERE device_id=? AND request_id=?').get(deviceId, clientRequestId);
      if (existing) {
        if (existing.digest !== digest) throw new RpcFailure(RpcErrorCode.requestConflict, 'This clientRequestId was already used for a different request');
        if (!ASKED_AGAIN.has(method)) return JSON.parse(String(existing.result)) as Outcome;
      }
      const reply = this.store.transaction<Outcome>(() => {
        const result = work();
        if (result instanceof Promise) throw new Error('A request mutation must finish inside its database transaction');
        return { result };
      }, error => {
        if (!(error instanceof RpcFailure) || error instanceof RetryableRpcFailure) throw error;
        return { error: { code: error.code, message: error.message } };
      });
      const uploadNeedsSpace = method === 'uploads.begin' && 'result' in reply && typeof reply.result === 'object'
        && reply.result !== null && 'noSpace' in reply.result;
      if (!existing && !uploadNeedsSpace) {
        db.prepare('INSERT INTO request_results VALUES (?,?,?,?,?)').run(deviceId, clientRequestId, digest, JSON.stringify(reply), now());
      }
      return reply;
    });
    if ('error' in outcome) throw new RpcFailure(outcome.error.code, outcome.error.message);
    return outcome.result;
  }
}
