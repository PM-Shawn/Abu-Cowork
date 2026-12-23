import type { Message, ToolCall, ToolDefinition } from '@/types';
import type { SettingsState } from '@/stores/settingsStore';
import type { DiscoveredCaps } from '@/stores/discoveredCapabilitiesStore';
import type { ModelProfile } from '../llm/modelProfile';
import type { UsageAnchor } from '../context/contextMeasure';
import type { DispatchInstruction } from './dispatchInput';
import type { SubagentResult } from './subagentLoop';
import type { RuntimeToolRecord } from './runtimeContinuation';

export type SubagentResultData = Omit<SubagentResult, 'toString'>;

export interface SubagentTurnState {
  index: number;
  assistantMessageId: string;
  modelCompleted: boolean;
  calls: ToolCall[];
  records: Record<string, RuntimeToolRecord>;
  compactionReads: Record<string, RuntimeToolRecord>;
  compactionSummary?: string;
  instructions: DispatchInstruction[];
  text: string;
  shouldContinue: boolean;
  stopReason: string;
  sawThinking: boolean;
  malformedToolCallSeen: boolean;
}

export interface SubagentLoopState {
  version: 1;
  agentRunId: string;
  model: { providerId: string; modelId: string; endpointDigest: string; adapterKind: string };
  profile: ModelProfile;
  requestSettings: Pick<SettingsState, 'maxOutputTokens' | 'contextWindowSize'>;
  tools: Array<Omit<ToolDefinition, 'execute' | 'isConcurrencySafe'> & { isConcurrencySafe?: boolean }>;
  systemPrompt: string;
  messages: Message[];
  nextTurn: number;
  maxTurns: number | null;
  completedTurns: number;
  totalToolCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  resultBuffer: string;
  elapsedMilliseconds: number;
  terminalStopReason: SubagentResultData['stopReason'];
  consecutiveNoProgress: number;
  malformedToolCallRetried: boolean;
  maxOutputTokensRecoveryCount: number;
  usageAnchor: UsageAnchor | null;
  resumingFromTruncation: boolean;
  probedContextWindow?: number;
  discoveredCapabilities?: DiscoveredCaps;
  pendingInstructions: DispatchInstruction[];
  presentation?: ToolCall[];
  turn?: SubagentTurnState;
  result?: SubagentResultData;
}

/** The host owns durable storage, input identity and the current execution scope. */
export interface SubagentLoopContinuation {
  readonly restored: SubagentLoopState | undefined;
  assertActive?(): Promise<void>;
  /** Runs one tool call together with its hooks and the save of its result. The calls of a step can overlap. */
  duringToolCall?<T>(call: () => Promise<T>): Promise<T>;
  save(state: SubagentLoopState): Promise<void>;
}
