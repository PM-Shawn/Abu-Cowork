import { RuntimeSuspended } from '@/core/agent/runtimeContinuation';
import type { UserQuestionResult } from '@/types';
import type { WaitKind } from '@abu/protocol/worker';
import type { DaemonChannel, DaemonParams, DaemonResult } from './daemonChannel';
import { currentExpert } from './expertStops';

export type WaitDetail = DaemonParams<'wait.enter'>['detail'];
type BoundDetail = WaitDetail & Pick<DaemonParams<'questions.lookup'>, 'toolName' | 'inputDigest'>;
export type ApprovalDecision = NonNullable<DaemonResult<'approvals.lookup'>> & { decision: 'allow' | 'deny' };
/** Browser pages that need the person: sign-in, a verification step or a payment. */
export type BrowserHandoffKind = Extract<WaitKind, 'login' | 'verification' | 'payment'>;

/**
 * Records a wait with the daemon, then suspends the run. The agent loop saves
 * its progress on the signal and ends `suspended`; the worker then exits.
 */
export async function enterWait(daemon: Pick<DaemonChannel, 'request'>, kind: Exclude<WaitKind, BrowserHandoffKind>, toolUseId: string, detail: WaitDetail): Promise<never> {
  const expert = currentExpert()?.name;
  await daemon.request('wait.enter', { kind, toolUseId, detail, ...(expert && { expert }) });
  throw new RuntimeSuspended(kind);
}

/** A decision already made for this tool call, else an approval wait. */
export async function decideApproval(daemon: Pick<DaemonChannel, 'request'>, toolUseId: string, detail: BoundDetail): Promise<ApprovalDecision> {
  const decided = await daemon.request('approvals.lookup', { toolUseId, toolName: detail.toolName, inputDigest: detail.inputDigest });
  if (decided && decided.decision !== 'confirm') return { ...decided, decision: decided.decision };
  return enterWait(daemon, 'approval', toolUseId, detail);
}

/** An answer already given for this question, null for one the person closed, else a question wait. */
export async function answerQuestion(daemon: Pick<DaemonChannel, 'request'>, toolUseId: string, detail: BoundDetail): Promise<UserQuestionResult | null> {
  const answered = await daemon.request('questions.lookup', { toolUseId, toolName: detail.toolName, inputDigest: detail.inputDigest });
  if (answered) return answered.answers && { ...answered, answers: answered.answers };
  return enterWait(daemon, 'question', toolUseId, detail);
}
