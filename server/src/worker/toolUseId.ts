import { createHash } from 'node:crypto';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import { TOOL_NAMES } from '@/core/tools/toolNames';

export function scopedId(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** The name an expert's saved progress has: the call that started it, with its place among the tasks of a batch. */
export function expertKey(callId: string, taskIndex?: number): string {
  return taskIndex === undefined ? callId : `${callId}:${taskIndex}`;
}

/** Whether the call started the expert whose progress is saved under `key`. */
export function startedExpert(call: { id: string; name: string }, key: string): boolean {
  return call.name === TOOL_NAMES.RUN_AGENT_BATCH
    ? key.startsWith(`${call.id}:`) && /^\d+$/.test(key.slice(call.id.length + 1))
    : key === call.id;
}

/** Legacy delegated calls have provider ids in the turn and scoped ids in the daemon. */
export function legacyExpertTurn(saved?: {
  messages: { id: string; cloudToolIds?: true }[];
  turn?: { modelCompleted: boolean; assistantMessageId: string; calls: { id: string }[] };
}) {
  if (!saved?.turn?.modelCompleted) return;
  const turn = saved.turn;
  if (!saved.messages.find(message => message.id === turn.assistantMessageId)?.cloudToolIds) return turn;
}

export function workerToolUseId(conversationId: string, runId: string): NonNullable<RuntimeHost['toolUseId']> {
  return (assistantMessageId, index, providerId, agentRunId) => {
    const parts = [conversationId, runId, assistantMessageId, index, providerId, agentRunId];
    return 'abu_' + createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 36);
  };
}
