import type { ToolCall } from '@/types';
import type { SubagentLoopOptions } from './subagentLoop';
import type { SubagentResultData } from './subagentContinuation';
import type { BrowserDenialStreak } from './browserDenialTracker';

export type RuntimeDelegateInput = Pick<SubagentLoopOptions,
  'agent' | 'task' | 'context' | 'parentConversationSummary' | 'parentLoopId' | 'parentUserMessageId'
  | 'delegatedUserTurn' | 'delegatedMediaFallback' | 'preloadedSkills' | 'allowedTools' | 'blockedTools'
  | 'runPermissionCeiling' | 'imContext' | 'triggerId' | 'scheduledTaskId' | 'initiatedBy' | 'dispatchKey' | 'ownsUserTurn'>
  & { callId: string; browserDenials?: BrowserDenialStreak & { tripped: boolean } };

export interface RuntimeDelegateReceipt {
  runId: string;
  callId: string;
  result: SubagentResultData;
  presentation: ToolCall[];
  maxTurns: number | null;
}

export interface RuntimeDelegateRequest {
  runId: string;
  input: RuntimeDelegateInput;
}

export interface RuntimeDelegateState extends RuntimeDelegateRequest {
  phase: 'prepared' | 'waiting' | 'result_received' | 'applied';
  stepId: string;
  replyId: string;
  capMessageId: string;
  timestamp: number;
  receipt?: RuntimeDelegateReceipt;
}

/** The host durably transfers work and checks the current result-reading authority. */
export interface RuntimeDelegatePort {
  read(request: RuntimeDelegateRequest): Promise<RuntimeDelegateReceipt | null>;
  wait(request: RuntimeDelegateRequest): Promise<never>;
}

export function runtimeDelegateInput(options: SubagentLoopOptions, callId: string): RuntimeDelegateInput {
  const { agent, task, context, parentConversationSummary, parentLoopId, parentUserMessageId,
    delegatedUserTurn, delegatedMediaFallback, preloadedSkills, allowedTools, blockedTools,
    runPermissionCeiling, imContext, triggerId, scheduledTaskId, initiatedBy, dispatchKey, ownsUserTurn } = options;
  return { callId, agent, task, context, parentConversationSummary, parentLoopId, parentUserMessageId,
    delegatedUserTurn, delegatedMediaFallback, preloadedSkills, allowedTools, blockedTools,
    runPermissionCeiling, imContext, triggerId, scheduledTaskId, initiatedBy, dispatchKey, ownsUserTurn };
}
