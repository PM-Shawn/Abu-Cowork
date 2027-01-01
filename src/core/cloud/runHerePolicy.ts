/**
 * What 「改用这台电脑」 leads to, by what is known of the task in the cloud. A message the server
 * committed never gets a way to run here.
 */
import type { OperationEnd } from './operationRounds';

export type RunHereEvidence =
  /** Nothing of the task ever left this computer. */
  | { kind: 'neverAsked' }
  /** The server refused the task for good. */
  | { kind: 'refused' }
  /** The server keeps the withdrawal. `answeredWhileWaiting`: the person was waiting for that answer. */
  | { kind: 'notCommitted'; answeredWhileWaiting: boolean }
  | { kind: 'committed'; conversation: 'kept' | 'deleted'; place: 'cloud' | 'thisComputer' | 'other'; deviceName?: string }
  | { kind: 'unconfirmed'; reason: 'offline' | 'busy' };

export type RunHereNotice = 'continuedElsewhere' | 'ranThenDeleted' | 'notConfirmedYet';

export type RunHereDecision =
  | { action: 'runHere' }
  | { action: 'offerRunHere' }
  | { action: 'confirmForceRunHere' }
  | { action: 'showCloudTask' }
  | { action: 'explain'; notice: RunHereNotice; deviceName?: string };

export function runHerePolicy(evidence: RunHereEvidence): RunHereDecision {
  switch (evidence.kind) {
    case 'neverAsked':
    case 'refused':
      return { action: 'runHere' };
    case 'notCommitted':
      return { action: evidence.answeredWhileWaiting ? 'runHere' : 'offerRunHere' };
    case 'committed':
      if (evidence.conversation === 'deleted') return { action: 'explain', notice: 'ranThenDeleted' };
      if (evidence.place === 'other') return { action: 'explain', notice: 'continuedElsewhere', deviceName: evidence.deviceName };
      return { action: 'showCloudTask' };
    case 'unconfirmed':
      return evidence.reason === 'offline' ? { action: 'confirmForceRunHere' } : { action: 'explain', notice: 'notConfirmedYet' };
  }
}

/** What the end of a new task, or of its withdrawal, says. `waiting`: the person waits for it to run the message here. */
export function evidenceOf({ op, outcome }: OperationEnd, waiting: boolean): RunHereEvidence {
  if (!outcome) return { kind: 'neverAsked' };
  const answer = outcome.answer as { input?: string; record?: { fact: string } };
  const { now } = outcome;
  const gone = now !== undefined && (now.deleted || now.writer === 'none');
  // Refused with `createAbandoned`, the server keeps a withdrawal of the message. A task deleted
  // before its message was given to a run never ran either.
  const committed = op.kind === 'revoke' ? answer.input === 'committed'
    : outcome.accepted && !(gone && answer.record?.fact === 'never');
  if (!committed) return { kind: 'notCommitted', answeredWhileWaiting: waiting };
  if (!now) throw new Error(`The answer to ${op.method} does not tell where the conversation is`);
  return {
    kind: 'committed',
    conversation: gone ? 'deleted' : 'kept',
    place: now.writer === 'cloud' ? 'cloud' : now.writer === 'caller' || now.writer === 'callerStale' ? 'thisComputer' : 'other',
    ...(now.deviceName !== undefined && { deviceName: now.deviceName }),
  };
}
