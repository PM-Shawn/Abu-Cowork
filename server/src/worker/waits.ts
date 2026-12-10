import { RuntimeSuspended } from '@/core/agent/runtimeContinuation';
import type { UserQuestionResult } from '@/types';
import type { WaitKind } from '@abu/protocol/worker';
import type { DaemonChannel, DaemonParams, DaemonResult } from './daemonChannel';

export type WaitDetail = DaemonParams<'wait.enter'>['detail'];
export type ApprovalDecision = NonNullable<DaemonResult<'approvals.lookup'>>;

/**
 * Records a wait with the daemon, then suspends the run. The agent loop saves
 * its progress on the signal and ends `suspended`; the worker then exits.
 */
export async function enterWait(daemon: Pick<DaemonChannel, 'request'>, kind: WaitKind, toolUseId: string, detail: WaitDetail): Promise<never> {
  await daemon.request('wait.enter', { kind, toolUseId, detail });
  throw new RuntimeSuspended(kind);
}

/** A decision already made for this tool call, else an approval wait. */
export async function decideApproval(daemon: Pick<DaemonChannel, 'request'>, toolUseId: string, detail: WaitDetail): Promise<ApprovalDecision> {
  const decided = await daemon.request('approvals.lookup', { toolUseId });
  if (decided) return decided;
  return enterWait(daemon, 'approval', toolUseId, detail);
}

/** An answer already given for this question, else a question wait. */
export async function answerQuestion(daemon: Pick<DaemonChannel, 'request'>, toolUseId: string, detail: WaitDetail): Promise<UserQuestionResult> {
  const answered = await daemon.request('questions.lookup', { toolUseId });
  if (answered) return answered;
  return enterWait(daemon, 'question', toolUseId, detail);
}

/** Browser pages that need the person: sign-in, a verification step or a payment. */
export type BrowserHandoffKind = Extract<WaitKind, 'login' | 'verification' | 'payment'>;

export function waitForBrowserHandoff(daemon: Pick<DaemonChannel, 'request'>, kind: BrowserHandoffKind, toolUseId: string,
  page: { url: string; title: string }): Promise<never> {
  return enterWait(daemon, kind, toolUseId, { url: page.url, title: page.title });
}
