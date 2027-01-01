import type { Message } from '@/types';
import type { ExecutionStepSnapshot } from '@/types/execution';

export function keepExistingChildSteps(previous: readonly ExecutionStepSnapshot[] | undefined, next: ExecutionStepSnapshot[]): ExecutionStepSnapshot[] {
  if (!previous?.length) return next;
  return next.map(step => {
    if (step.childSteps?.length) return step;
    const old = previous.find(candidate => candidate.id === step.id)
      ?? (step.toolCallId ? previous.find(candidate => candidate.toolCallId === step.toolCallId) : undefined);
    return old?.childSteps?.length ? { ...step, childSteps: old.childSteps } : step;
  });
}

export function completeMessageStreaming(message: Message): void {
  message.isStreaming = false;
  if (message.role === 'assistant') message.streamEnded = true;
}

/** Returns the messages whose persisted terminal fields changed. */
export function stopMessageStreaming(messages: Message[], thinkingStartedAt: number | null, now: number, cancelledText: string): Set<string> {
  const changed = new Set<string>();
  const last = messages[messages.length - 1];
  if (!last) return changed;
  if (last.isStreaming) {
    last.isStreaming = false;
    const visible = (typeof last.content === 'string'
      ? last.content.trim().length > 0
      : last.content.some(part => part.type === 'text' && part.text.trim().length > 0))
      || !!last.thinking?.trim() || !!last.toolCalls?.length || !!last.toolCallsForContext?.length;
    if (visible && last.stopReason !== 'user') {
      last.stopReason = 'user';
      changed.add(last.id);
    }
  }
  if (last.thinking && last.thinkingDuration === undefined) {
    last.thinkingDuration = thinkingStartedAt ? Math.max(1, Math.round((now - thinkingStartedAt) / 1000)) : 1;
    changed.add(last.id);
  }
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) {
      if (!call.isExecuting) continue;
      call.isExecuting = false;
      call.result = cancelledText;
      changed.add(message.id);
    }
  }
  return changed;
}
