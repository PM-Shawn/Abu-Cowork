import type { Conversation, ToolCall, ToolExecutionMetadata, ToolResultContent } from '@/types';
import type { TaskExecution } from '@/types/execution';
import type { UsageAnchor } from '../context/contextMeasure';
import type { ToolLoopObservation } from './loopGuards';
import type { PlanModeState } from './planMode';
import type { TextOnlyEndTurnNudgeState } from './textOnlyEndTurnNudge';
import type { getRunBounds } from '../team/teamRunBounds';
import type { AgentLoopResult } from './agentLoop';
import type { BrowserDenialStreak } from './browserDenialTracker';
import type { RuntimeDelegateState } from './runtimeDelegation';
import type { ReasoningRequestParams } from '../llm/modelCapabilities';
import type { CompactionRetain } from '../context/compaction';

export interface RuntimeToolResult {
  id: string;
  result: string;
  resultContent?: ToolResultContent[];
  error: boolean;
  duration: number;
  metadata?: ToolExecutionMetadata;
}

export interface RuntimeToolRecord {
  input?: Record<string, unknown>;
  result?: RuntimeToolResult;
}

export interface RuntimeTurnState {
  assistantMessageId: string;
  modelCompleted: boolean;
  calls: ToolCall[];
  /** Present when schema repair changed an input before dispatch. */
  dispatchCalls?: ToolCall[];
  stepIds: Array<[string, string]>;
  records: Record<string, RuntimeToolRecord>;
  thinking: string;
  stopReason: string;
  malformedToolCallSeen: boolean;
  continueLoop: boolean;
  compaction?: ReasoningRequestParams & CompactionRetain & {
    budgetWindowSize: number;
    summary?: string;
    reads: Array<{ path: string; content: string | null }>;
  };
}

export interface RuntimeLoopState {
  version: 1;
  loopId: string;
  conversation: Conversation;
  execution: TaskExecution;
  turnCount: number;
  maxTurns: number | null;
  consecutiveNoProgress: number;
  semanticToolHistory: ToolLoopObservation[];
  usageAnchor: UsageAnchor | null;
  maxOutputTokensRecoveryCount: number;
  malformedToolCallRetried: boolean;
  textOnlyEndTurnNudge: TextOnlyEndTurnNudgeState;
  browserDenials: BrowserDenialStreak & { tripped: boolean };
  planMode: PlanModeState;
  teamBounds: ReturnType<typeof getRunBounds>;
  relevantMemoriesSection: string;
  runProbedContextWindow?: number;
  searchedTools?: string[];
  turn?: RuntimeTurnState;
  delegate?: RuntimeDelegateState;
  result?: AgentLoopResult;
}

/** A trusted host supplies storage and version fencing for one execution scope. */
export interface RuntimeLoopContinuation {
  readonly restored: RuntimeLoopState | undefined;
  assertActive?(): Promise<void>;
  save(state: RuntimeLoopState): Promise<void>;
}

export interface RuntimeToolJournal {
  readonly records: Record<string, RuntimeToolRecord>;
  assertActive?(): Promise<void>;
  save(): Promise<void>;
}

/** A suspension carries control flow; it must never become a tool error result. */
export class RuntimeSuspended extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
    this.name = 'RuntimeSuspended';
  }
}

/** Storage failures must terminate the attempt before further external operations. */
export class RuntimeContinuationFailure extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RuntimeContinuationFailure';
  }
}

export function isRuntimeControlSignal(value: unknown): value is RuntimeSuspended | RuntimeContinuationFailure {
  return value instanceof RuntimeSuspended || value instanceof RuntimeContinuationFailure;
}

export async function checkRuntimeActive(check: () => Promise<void>, signal: AbortSignal): Promise<void> {
  const [result] = await Promise.allSettled([Promise.resolve().then(check)]);
  if (result.status === 'rejected') {
    if (signal.aborted || isRuntimeControlSignal(result.reason)) throw result.reason;
    throw new RuntimeContinuationFailure('Execution control could not be verified', { cause: result.reason });
  }
}

export interface RuntimeContinuationPort {
  load(): Promise<{ revision: string; state: Record<string, unknown> } | null>;
  assertActive?(): Promise<void>;
  save(expectedRevision: string, state: Record<string, unknown>): Promise<{ revision: string; historical?: boolean; stopRequested?: boolean }>;
}
