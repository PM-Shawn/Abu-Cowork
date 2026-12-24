/**
 * What new tasks and later messages share: how far a message is by its record in the main
 * process, and how it is taken back from the server.
 */
import { cloudConnection } from './connection';
import type { CloudSendFailure } from '@/stores/cloudTaskStore';
import { invokeCloud } from './bridge';
import { sendFailure } from './cloudTaskRuntime';
import { lineOf, sameLine, type DataLine } from './dataLine';
import { operationHandlers } from './operationHandlers';
import { closeUnsent, currentRound, operationsChanged, refreshOperations } from './operationRounds';
import { messageOf, revokeOf, SOURCE_KINDS, wasSent, type NewOperation, type Operation } from './operations';

/** How long the connection may be away before a send says so, and how long the server may take to give a message back. */
export const AWAY_MS = 2_000;
export const BUSY_MS = 15_000;

/** Whether the present connection reaches the server data of `line`. */
export const reaches = (line: DataLine): boolean => {
  const snapshot = cloudConnection.getSnapshot();
  const current = lineOf(snapshot);
  return snapshot.status === 'connected' && current !== null && sameLine(current, line);
};

export const revokeFor = (op: Operation, mode: 'ifNotCommitted' | 'always', then: NonNullable<NewOperation['then']>): NewOperation => ({
  opId: crypto.randomUUID(), kind: 'revoke', line: op.line, method: 'inputs.revoke', targetOpId: op.opId, then,
  params: {
    conversationId: op.subject, messageId: messageOf(op)!, sourceKind: SOURCE_KINDS[op.kind]!, sourceRequestId: op.params.clientRequestId,
    mode, clientRequestId: crypto.randomUUID(),
  },
});

/** Asks the server to give the message back; the answer decides what becomes of it. */
export async function takeBack(op: Operation, mode: 'ifNotCommitted' | 'always', then: NonNullable<NewOperation['then']>): Promise<string> {
  const operation = revokeFor(op, mode, then);
  await invokeCloud('operations.open', { operations: [operation] });
  return operation.opId;
}

/**
 * Goes on with a revoke: with the connection, or at once when nothing of the message has left
 * this computer and the connection does not work on it, because it is away or busy with an
 * earlier record of the conversation.
 */
export async function goOn(op: Operation, revokeId: string): Promise<void> {
  const all = await invokeCloud<Operation[]>('operations.list');
  const first = all.find(({ subject }) => subject === op.subject);
  if (!reaches(op.line) || first?.opId !== op.opId) await closeUnsent(revokeId, operationHandlers);
  await refreshOperations();
}

export async function recordOf(opId: string): Promise<{ op?: Operation; revoke?: Operation }> {
  const all = await invokeCloud<Operation[]>('operations.list');
  const op = all.find(record => record.opId === opId);
  return { op, revoke: op && revokeOf(all, op) };
}

/** When something that may pass was first seen: the connection away, or a revoke without its answer. */
const since = new Map<string, number>();
const looks = new Map<string, ReturnType<typeof setTimeout>>();

/** Whether `key` has lasted for `limit`; the records are read again once it has. */
function lasted(key: string, limit: number): boolean {
  const now = performance.now();
  if (!since.has(key)) since.set(key, now);
  const left = limit - (now - since.get(key)!);
  if (left > 0) {
    clearTimeout(looks.get(key));
    looks.set(key, setTimeout(operationsChanged, left));
  }
  return left <= 0;
}

const AWAY = 'connection';

/** The person waits for the answer of the revoke anew. */
export const waitAnew = (revokeId: string): void => { since.delete(revokeId); };
export const connectionIsBack = (): void => { since.delete(AWAY); };
export function endWaits(): void {
  for (const timer of looks.values()) clearTimeout(timer);
  looks.clear();
  since.clear();
}

/** Why the message is not on its way, as the person is told. Undefined while it is. */
export function failureOf(op: Operation, revoke: Operation | undefined): CloudSendFailure | undefined {
  const { status, server } = cloudConnection.getSnapshot();
  const { line } = op;
  const known = lineOf(cloudConnection.getSnapshot());
  const other = status === 'unpaired' || (server && (server.serverId !== line.serverId || server.deviceId !== line.deviceId)) || (known && !sameLine(known, line));
  if (revoke) {
    if (reaches(line) ? !lasted(revoke.opId, BUSY_MS) : !other && !lasted(AWAY, AWAY_MS)) return undefined;
    return other ? { kind: 'otherServer' } : { kind: 'unconfirmed', busy: reaches(line) };
  }
  if (other) return { kind: 'otherServer' };
  if (op.state === 'blocked') return { kind: op.problem === 'noSpace' ? 'other' : op.problem! };
  if (!reaches(line)) return lasted(AWAY, AWAY_MS) ? { kind: 'waiting', asked: wasSent(op) } : undefined;
  const stop = currentRound()?.stopOf(op.opId);
  return stop === undefined ? undefined : sendFailure(stop);
}
