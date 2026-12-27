import { createHash } from 'node:crypto';
import { attachmentsDigestSource, conversationNow, inputDigestSource, type ConversationNow } from '../../protocol/src/index.ts';
import type { NewOperation, OperationKind } from '../core/cloud/operations';

export const LINE = { serverId: 'office', deviceId: 'desktop', dataEpoch: 'data-1' };
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** A UUID that is the same for the same number. */
export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function record(conversationId: string, messageId: string, more: { goalId?: string } = {}) {
  const content = `Words of ${messageId}`;
  return {
    conversationId, messageId, origin: [], source: 'user', hidden: false, digest: sha256(inputDigestSource(content, [])),
    body: { content, timestamp: 1 }, attachments: [], fact: 'never', ...more,
  };
}

/** The first request of a record of each kind, about the conversation `conversationId`. */
export function operationParams(kind: OperationKind, conversationId: string, clientRequestId: string): { method: string; params: NewOperation['params'] } {
  const own = { conversationId, clientRequestId };
  switch (kind) {
    case 'createTask': return { method: 'tasks.create', params: {
      ...own, message: 'Words of P', messageId: 'P', attachmentsDigest: sha256(attachmentsDigestSource([])), permissionMode: 'standard',
      model: { providerId: 'p', modelId: 'm' }, workspace: { kind: 'upload', manifestDigest: sha256('the folder') }, origin: { deviceId: LINE.deviceId, path: '/workspace' },
    } };
    case 'followUp': return { method: 'tasks.send', params: { ...own, message: 'Words of P', record: record(conversationId, 'P') } };
    case 'setGoal': return { method: 'goals.set', params: { ...own, objective: 'Words of P', record: record(conversationId, 'P', { goalId: 'goal' }) } };
    case 'pause': return { method: 'goals.pause', params: { ...own, goalId: 'goal', expectNow: true } };
    case 'continue': return { method: 'tasks.continue', params: own };
    case 'retryNow': return { method: 'tasks.retryNow', params: { ...own, attempt: 1, messageId: 'P' } };
    case 'decideInput': return { method: 'inputs.decide', params: { ...own, messageId: 'P', seenFact: 'never', decision: 'send' } };
    case 'stopTask': return { method: 'tasks.stop', params: { ...own, seen: null } };
    case 'toCloud': return { method: 'handoff.toCloud', params: own };
    case 'toDevice': return { method: 'handoff.toDevice.request', params: { ...own, deviceId: LINE.deviceId, locationRevision: 2 } };
    case 'reclaim': return { method: 'handoff.reclaim', params: { ...own, version: { seq: 9, contentRevision: 23 } } };
    case 'deleteConversation': return { method: 'conversations.delete', params: { id: conversationId, clientRequestId, expectNow: true } };
    case 'revoke': return { method: 'inputs.revoke', params: { ...own, messageId: 'P', sourceKind: 'send', sourceRequestId: uuid(1), mode: 'ifNotCommitted' } };
    case 'releaseUpload': return { method: 'uploads.release', params: { beginRequestId: clientRequestId } };
    case 'backupSaved': return { method: 'backup.saved', params: { id: 'backup' } };
    case 'restoreFiles': return { method: 'rerun.restored', params: { ...own, rerunRequestId: uuid(1), files: [] } };
  }
}

/** A record numbered `n`: `opId` is `uuid(100 + n)`, its request `uuid(n)`. */
export function newOperation(kind: OperationKind, n: number, more: Partial<NewOperation> & { conversation?: string } = {}): NewOperation {
  const { conversation = 'notes', ...rest } = more;
  return {
    opId: uuid(100 + n), kind, line: LINE, ...operationParams(kind, conversation, uuid(n)),
    ...(kind === 'toCloud' && { handOver: { localId: conversation } }),
    ...(kind === 'backupSaved' && { backupFile: { path: '/chosen/Abu.abubackup', sha256: 'a'.repeat(64) } }),
    ...(kind === 'restoreFiles' && { ownFiles: {
      conversationId: conversation, runs: ['run'], root: '/workspace', files: [{ path: 'a.md', now: { kind: 'file', sha256: sha256('new') }, target: { kind: 'absent' } }],
    } }), ...rest,
  };
}

/** The state of the conversation an answer carries. */
export function nowOf(more: Partial<ConversationNow> = {}): ConversationNow {
  return conversationNow.parse({
    seq: 9, contentRevision: 23, locationRevision: 2, dataEpoch: LINE.dataEpoch, pairing: { deviceId: LINE.deviceId, pairedAt: 1 },
    writer: 'cloud', fromBackup: false, hold: 'none', deleted: false, ...more,
  });
}

/** What the server answers to a request of a record that it carries out. */
export function answerTo(method: string, more: object = {}): object {
  const answered = { replayed: false, now: nowOf() };
  const answers: Record<string, object> = {
    'uploads.release': { state: 'released' }, 'backup.saved': { ok: true }, 'rerun.restored': { ok: true }, 'handoff.toDevice.request': { ok: true },
    'tasks.create': { conversationId: 'notes', input: 'queued', record: record('notes', 'P'), ...answered },
    'tasks.send': { ok: true, input: 'queued', ...answered },
    'tasks.stop': { ok: true, stopped: true, ...answered },
    'inputs.revoke': { outcome: 'accepted', input: 'withdrawn', conversation: 'kept', ...answered },
    'conversations.delete': { result: 'deleted', ...answered },
    'handoff.toCloud': { ok: true, locationRevision: 3, ...answered },
    'handoff.toCloud.revoke': { target: 'neverReceived', ...answered },
    'handoff.toDevice.complete': { ok: true, move: 'completed', ...answered },
    'handoff.reclaim': { place: 'taken', records: [], positions: [], locationRevision: 3, ...answered },
  };
  return { ...answers[method], ...more };
}

/** What a move to the cloud carries, with the digest its request names. */
export const PACKAGE = {
  formatVersion: 1, goal: null, todos: [], plannedSteps: [], permissionMode: 'standard',
  files: { 'index.json': { version: 1, entries: {} }, 'messages.jsonl': '', 'stream-snapshot.json': null, 'checkpoint.json': null },
};
