import { createHash } from 'node:crypto';
import { RpcErrorCode } from '@abu/protocol';
import type { Store } from '../store/store';
import { RpcFailure } from './rpcFailure';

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

function digestOf(store: Store, method: string, params: Record<string, unknown>): string {
  const { clientRequestId: _omitted, ...content } = params;
  const serialized = JSON.stringify([method, canonical(content)]);
  if (method === 'browser.takeover.input') return store.secrets.browserInputDigest(serialized);
  return createHash('sha256').update(serialized).digest('hex');
}

type Outcome = { result: unknown } | { error: { code: RpcErrorCode; message: string } };

/**
 * Answers a repeated mutating request with the first answer: the same `clientRequestId` with the
 * same content gets the original result (or the original refusal), with other content a
 * `requestConflict` error.
 */
export class IdempotencyCache {
  private readonly store: Store;
  private readonly preparing = new Map<string, { digest: string; result: Promise<unknown> }>();

  constructor(store: Store) {
    this.store = store;
  }

  async runPrepared(deviceId: string, method: string, params: Record<string, unknown>, prepare: () => Promise<void>, work: () => unknown) {
    const key = JSON.stringify([deviceId, params.clientRequestId]);
    const digest = digestOf(this.store, method, params);
    const pending = this.preparing.get(key);
    if (pending) {
      if (pending.digest !== digest) throw new RpcFailure(RpcErrorCode.requestConflict, 'This clientRequestId was already used for a different request');
      return pending.result;
    }
    const result = this.prepareAndCommit(deviceId, method, params, prepare, work);
    this.preparing.set(key, { digest, result });
    try { return await result; }
    finally { this.preparing.delete(key); }
  }

  private async prepareAndCommit(deviceId: string, method: string, params: Record<string, unknown>, prepare: () => Promise<void>, work: () => unknown) {
    const cached = this.store.db.prepare('SELECT 1 FROM request_results WHERE device_id=? AND request_id=? AND created_at>?')
      .get(deviceId, String(params.clientRequestId), this.store.now() - IDEMPOTENCY_TTL_MS);
    if (!cached) {
      await prepare().then(undefined, error => {
        this.run(deviceId, method, params, () => { throw error; });
      });
    }
    return this.run(deviceId, method, params, work);
  }

  run(deviceId: string, method: string, params: Record<string, unknown>, work: () => unknown): unknown {
    const clientRequestId = params.clientRequestId;
    if (typeof clientRequestId !== 'string') return work();
    const digest = digestOf(this.store, method, params);
    const { db, now } = this.store;
    const outcome: Outcome = this.store.transaction(() => {
      pruneRequestResults(this.store);
      const existing = db.prepare('SELECT digest,result FROM request_results WHERE device_id=? AND request_id=?').get(deviceId, clientRequestId);
      if (existing) {
        if (existing.digest !== digest) throw new RpcFailure(RpcErrorCode.requestConflict, 'This clientRequestId was already used for a different request');
        // The transfer registry owns an upload offer, and its offset advances while the bytes
        // arrive, so a repeated `library.files.put` asks the registry again.
        if (method !== 'library.files.put') return JSON.parse(String(existing.result)) as Outcome;
      }
      const reply = this.store.transaction<Outcome>(() => {
        const result = work();
        if (result instanceof Promise) throw new Error('A request mutation must finish inside its database transaction');
        return { result };
      }, error => {
        if (!(error instanceof RpcFailure)) throw error;
        return { error: { code: error.code, message: error.message } };
      });
      if (!existing) db.prepare('INSERT INTO request_results VALUES (?,?,?,?,?)').run(deviceId, clientRequestId, digest, JSON.stringify(reply), now());
      return reply;
    });
    if ('error' in outcome) throw new RpcFailure(outcome.error.code, outcome.error.message);
    return outcome.result;
  }
}
