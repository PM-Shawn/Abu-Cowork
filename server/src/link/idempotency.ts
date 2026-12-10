import { createHash } from 'node:crypto';
import { RpcErrorCode } from '@abu/protocol';
import type { Clock } from '../store/store';
import { RpcFailure } from './rpcFailure';

/** How long a `clientRequestId` keeps its answer (tech plan §8.1, "幂等"). */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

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

interface Entry {
  digest: string;
  outcome: Promise<unknown>;
  expiresAt: number;
}

/**
 * Answers a repeated mutating request with the first answer: the same `clientRequestId` with the
 * same content gets the original result (or the original refusal), with other content a
 * `requestConflict` error.
 */
export class IdempotencyCache {
  private readonly entries = new Map<string, Entry>();
  private readonly now: Clock;

  constructor(now: Clock) {
    this.now = now;
  }

  run(deviceId: string, method: string, params: Record<string, unknown>, work: () => Promise<unknown>): Promise<unknown> {
    const clientRequestId = params.clientRequestId;
    if (typeof clientRequestId !== 'string') return work();
    this.sweep();
    const key = `${deviceId}\n${clientRequestId}`;
    const digest = digestOf(method, params);
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.digest !== digest) {
        return Promise.reject(new RpcFailure(RpcErrorCode.requestConflict, 'This clientRequestId was already used for a different request'));
      }
      // The registry owns the offer. Its offset advances while the bytes arrive.
      return method === 'library.files.put' ? work() : existing.outcome;
    }
    const outcome = work();
    this.entries.set(key, { digest, outcome, expiresAt: this.now() + IDEMPOTENCY_TTL_MS });
    return outcome;
  }

  private sweep(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(key);
  }
}
