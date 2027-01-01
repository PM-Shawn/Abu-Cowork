import { checkAgentToolCall } from '@/core/agent/agentToolPolicy';

export interface RuntimeToolCallPatterns {
  readonly allowedTools?: readonly string[];
  readonly blockedTools?: readonly string[];
}

export type RuntimeToolCallPatternResult = { allowed: true } | { allowed: false; reason: string };

/**
 * Check one trusted immutable pattern ceiling against the concrete input.
 * Callers check every ancestor and the final hook input; executors retain catalog and canonical resource checks.
 */
export function checkRuntimeToolCallPatterns(
  patterns: RuntimeToolCallPatterns,
  toolName: string,
  input: Record<string, unknown>,
): RuntimeToolCallPatternResult {
  const reason = checkAgentToolCall({
    tools: patterns.allowedTools,
    disallowedTools: patterns.blockedTools,
    protocolTools: [],
  }, toolName, input);
  return reason === null ? { allowed: true } : { allowed: false, reason };
}
