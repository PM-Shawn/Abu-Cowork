import { createHash } from 'node:crypto';
import { methods, RpcErrorCode } from '@abu/protocol';
import { DATA_EPOCH_SQL } from '../store/settings';
import type { Store } from '../store/store';
import { RetryableRpcFailure, RpcFailure } from './rpcFailure';

/** How long a `clientRequestId` keeps its answer (tech plan §8.1, "幂等"). */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
/** How long the receipt of a move to the cloud (`handoff.settle`) and the refusal of a move back stay. */
export const HANDOFF_RECORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const REFUSAL_PREFIX = 'handoff:refusal:';

export function pruneRequestResults(store: Store): void {
  const expired = store.now() - HANDOFF_RECORD_TTL_MS;
  const requestExpired = store.now() - IDEMPOTENCY_TTL_MS;
  store.db.prepare('DELETE FROM handoff_receipts WHERE created_at <= ?').run(expired);
  store.db.prepare('DELETE FROM settings WHERE substr(key,1,?)=? AND updated_at <= ?').run(REFUSAL_PREFIX.length, REFUSAL_PREFIX, expired);
  store.db.prepare('DELETE FROM aborted_uploads WHERE aborted_at <= ?').run(requestExpired);
  // Keep both receipts for the current restore as long as a retry could replace its undo point.
  store.db.prepare(`DELETE FROM request_results WHERE created_at <= ?
    AND NOT (json_extract(result,'$.result.stage') IS 'commit' AND json_extract(result,'$.result.dataEpoch') IS ${DATA_EPOCH_SQL})`).run(requestExpired);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
  }
  return value;
}

/**
 * A `tasks.create` that names its conversation, and a `handoff.toCloud` that names its package, is
 * the same request after the computer was paired anew or uploaded its folder again: the digests in
 * it say what the folder, the files and the package hold.
 */
function contentOf(method: string, content: Record<string, unknown>): Record<string, unknown> {
  if (method === 'handoff.toCloud' && content.packageSha256 !== undefined) {
    const { conversationId, locationRevision, packageSha256, manifestDigest } = content;
    return { conversationId, locationRevision, packageSha256, manifestDigest };
  }
  if (method === 'handoff.toDevice.complete') {
    // The computer completes the same move with the package it has by now.
    const { packageVersion: _version, ...move } = content;
    return move;
  }
  if (method !== 'tasks.create' || content.conversationId === undefined) return content;
  const { deviceId: _device, ...origin } = content.origin as Record<string, unknown>;
  const { uploadId: _upload, ...workspace } = content.workspace as Record<string, unknown>;
  return { ...content, origin, workspace };
}

/** The digest of a request's content without its `clientRequestId`: two requests with the same digest ask the same. */
export function requestDigest(store: Store, method: string, params: Record<string, unknown>): string {
  const { clientRequestId: _omitted, ...content } = params;
  const serialized = JSON.stringify([method, canonical(contentOf(method, content))]);
  if (method === 'browser.takeover.input') return store.secrets.browserInputDigest(serialized);
  return createHash('sha256').update(serialized).digest('hex');
}

type Outcome = { result: unknown } | { error: { code: RpcErrorCode; message: string } };
/** Records the reply in `target`; `at` is the time of the receipt, `target.now()` when omitted. */
export type RecordResult = (target: Store, result: unknown, at?: number) => void;

function conflict(): never {
  throw new RpcFailure(RpcErrorCode.requestConflict, 'This clientRequestId was already used for a different request');
}

/** The upload a receipt of an `uploads.*` request belongs to: the one it names, or the one `uploads.begin` began. */
function uploadOf(method: string, params: Record<string, unknown>, outcome: Outcome): string | null {
  if (!method.startsWith('uploads.')) return null;
  if (typeof params.uploadId === 'string') return params.uploadId;
  const result = 'result' in outcome ? outcome.result : undefined;
  return typeof result === 'object' && result !== null && 'uploadId' in result && typeof result.uploadId === 'string' ? result.uploadId : null;
}

interface Receipt {
  deviceId: string;
  requestId: string;
  method: string;
  params: Record<string, unknown>;
  digest: string;
  outcome: Outcome;
  at: number;
}

function saveReceipt(target: Store, receipt: Receipt): void {
  target.db.prepare('INSERT INTO request_results (device_id, request_id, digest, result, created_at, method, upload_id) VALUES (?,?,?,?,?,?,?)')
    .run(receipt.deviceId, receipt.requestId, receipt.digest, JSON.stringify(receipt.outcome), receipt.at, receipt.method,
      uploadOf(receipt.method, receipt.params, receipt.outcome));
}

/** A reconnect starts at prepare, even if the previous commit already installed the database. */
export function restorePrepareReceipt(store: Store, deviceId: string, commitId: string,
  prepare: { clientRequestId: string; size: number; originalSize?: number }): RecordResult {
  const requestId = prepare.clientRequestId;
  if (requestId === commitId || store.db.prepare('SELECT 1 FROM request_results WHERE device_id=? AND request_id=?').get(deviceId, requestId)) conflict();
  const params = { stage: 'prepare', ...prepare };
  const digest = requestDigest(store, 'backup.restore', params);
  return (target, result) => saveReceipt(target, { deviceId, requestId, method: 'backup.restore', params, digest, outcome: { result }, at: target.now() });
}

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
  private readonly pending = new Map<string, { digest: string; reply: Promise<unknown> }>();
  private readonly forwarding = new Map<string, { digest: string; reply: Promise<unknown> }>();
  private readonly preparing = new Map<string, { digest: string; result: Promise<unknown> }>();

  constructor(store: Store) {
    this.store = store;
  }

  /** The operation records its reply in the transaction that installs its data, including a replacement database. */
  async runDurable(deviceId: string, method: string, params: Record<string, unknown>,
    work: (record: RecordResult) => Promise<void>, onDuplicate: () => void): Promise<unknown> {
    const requestId = String(params.clientRequestId);
    const key = JSON.stringify([deviceId, requestId]);
    const digest = requestDigest(this.store, method, params);
    const pending = this.pending.get(key);
    if (pending) {
      if (pending.digest !== digest) conflict();
      onDuplicate();
      return pending.reply;
    }
    pruneRequestResults(this.store);
    const restore = method === 'backup.restore';
    const offer = restore && params.stage === 'prepare';
    if (restore) {
      // An obsolete receipt frees either ID before digest comparison. A new upload changes the commit's transferId.
      this.store.db.prepare(`DELETE FROM request_results WHERE device_id=? AND request_id=?
        AND json_extract(result,'$.result.stage') IS 'commit'
        AND json_extract(result,'$.result.dataEpoch') IS NOT ${DATA_EPOCH_SQL}`).run(deviceId, requestId);
    }
    const existing = this.store.db.prepare('SELECT digest,result FROM request_results WHERE device_id=? AND request_id=?').get(deviceId, requestId);
    if (existing) {
      if (existing.digest !== digest) conflict();
      const outcome: Outcome = JSON.parse(String(existing.result));
      // Only the receipt installed with a restored database survives a reconnect. Older
      // daemons also recorded transfer IDs and temporary refusals here.
      if (restore && ('error' in outcome || methods['backup.restore'].result.parse(outcome.result).stage === 'prepare')) {
        this.store.db.prepare('DELETE FROM request_results WHERE device_id=? AND request_id=?').run(deviceId, requestId);
      } else {
        if ('error' in outcome) throw new RpcFailure(outcome.error.code, outcome.error.message);
        return outcome.result;
      }
    }
    const reply = Promise.resolve().then(async () => {
      let response: { result: unknown } | undefined;
      await work((target, result, at = target.now()) => {
        response = { result };
        if (!offer) saveReceipt(target, { deviceId, requestId, method, params, digest, outcome: response, at });
      }).catch((error: unknown) => {
        if (!restore && error instanceof RpcFailure && !(error instanceof RetryableRpcFailure) && this.store.db.isOpen) {
          const outcome = { error: { code: error.code, message: error.message } };
          saveReceipt(this.store, { deviceId, requestId, method, params, digest, outcome, at: this.store.now() });
        }
        throw error;
      });
      if (!response) throw new Error('The operation completed without recording a reply');
      return response.result;
    });
    this.pending.set(key, { digest, reply });
    try { return await reply; } finally { this.pending.delete(key); }
  }

  async forward(deviceId: string, method: string, params: Record<string, unknown>, send: () => Promise<unknown>): Promise<unknown> {
    const requestId = String(params.clientRequestId);
    const key = JSON.stringify([deviceId, requestId]);
    const digest = requestDigest(this.store, method, params);
    const conflict = () => new RpcFailure(RpcErrorCode.requestConflict, 'Request content changed');
    const inFlight = this.forwarding.get(key);
    if (inFlight) {
      if (inFlight.digest !== digest) throw conflict();
      return inFlight.reply;
    }
    const { db } = this.store;
    pruneRequestResults(this.store);
    const existing = db.prepare('SELECT digest,result FROM request_results WHERE device_id=? AND request_id=?').get(deviceId, requestId);
    if (existing) {
      if (existing.digest !== digest) throw conflict();
      const outcome: Outcome = JSON.parse(String(existing.result));
      if ('error' in outcome) throw new RpcFailure(outcome.error.code, outcome.error.message);
      return outcome.result;
    }
    // A daemon restart after delivery cannot safely repeat an operation on another computer.
    const uncertain = { error: { code: RpcErrorCode.internalError, message: 'The remote computer did not confirm the outcome' } };
    saveReceipt(this.store, { deviceId, requestId, method, params, digest, outcome: uncertain, at: this.store.now() });
    const save = (outcome: Outcome) => db.prepare('UPDATE request_results SET result=? WHERE device_id=? AND request_id=?')
      .run(JSON.stringify(outcome), deviceId, requestId);
    const reply = Promise.resolve().then(send).then(result => { save({ result }); return result; }, (error: unknown) => {
      if (error instanceof RpcFailure) save({ error: { code: error.code, message: error.message } });
      throw error;
    });
    this.forwarding.set(key, { digest, reply });
    try { return await reply; } finally { this.forwarding.delete(key); }
  }

  runPrepared(deviceId: string, method: string, params: Record<string, unknown>, prepare: () => Promise<void>, work: () => unknown) {
    return this.whilePreparing(deviceId, method, params, () => this.prepareAndCommit(deviceId, method, params, prepare, work));
  }

  /** Carries out a request that prepares first; the same request, sent again meanwhile, shares its result. */
  async whilePreparing(deviceId: string, method: string, params: Record<string, unknown>, carryOut: () => Promise<unknown>) {
    const key = JSON.stringify([deviceId, params.clientRequestId]);
    if (this.pending.has(key)) conflict();
    const digest = requestDigest(this.store, method, params);
    const pending = this.preparing.get(key);
    if (pending) {
      if (pending.digest !== digest) conflict();
      return pending.result;
    }
    const result = carryOut();
    this.preparing.set(key, { digest, result });
    try { return await result; }
    finally { this.preparing.delete(key); }
  }

  private async prepareAndCommit(deviceId: string, method: string, params: Record<string, unknown>, prepare: () => Promise<void>, work: () => unknown) {
    const cached = this.store.db.prepare('SELECT digest FROM request_results WHERE device_id=? AND request_id=? AND created_at>?')
      .get(deviceId, String(params.clientRequestId), this.store.now() - IDEMPOTENCY_TTL_MS);
    if (!cached || (ASKED_AGAIN.has(method) && cached.digest === requestDigest(this.store, method, params))) {
      await prepare().then(undefined, error => {
        this.run(deviceId, method, params, () => { throw error; });
      });
    }
    return this.run(deviceId, method, params, work);
  }

  run(deviceId: string, method: string, params: Record<string, unknown>, work: () => unknown): unknown {
    const clientRequestId = params.clientRequestId;
    if (typeof clientRequestId !== 'string') return work();
    if (this.pending.has(JSON.stringify([deviceId, clientRequestId]))) conflict();
    return this.store.request(() => this.mutate(deviceId, method, params, clientRequestId, work));
  }

  private mutate(deviceId: string, method: string, params: Record<string, unknown>, clientRequestId: string, work: () => unknown): unknown {
    const digest = requestDigest(this.store, method, params);
    const { db, now } = this.store;
    const outcome: Outcome = this.store.transaction(() => {
      pruneRequestResults(this.store);
      const existing = db.prepare('SELECT digest,result FROM request_results WHERE device_id=? AND request_id=?').get(deviceId, clientRequestId);
      if (existing) {
        if (existing.digest !== digest) conflict();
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
        saveReceipt(this.store, { deviceId, requestId: clientRequestId, method, params, digest, outcome: reply, at: now() });
      }
      return reply;
    });
    if ('error' in outcome) throw new RpcFailure(outcome.error.code, outcome.error.message);
    return outcome.result;
  }
}
