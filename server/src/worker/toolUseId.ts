import { createHash } from 'node:crypto';
import type { RuntimeHost } from '@/core/agent/runtimeHost';

export function scopedId(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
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
