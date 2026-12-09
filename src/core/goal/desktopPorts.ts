import { onDispatchSettled } from '@/core/agent/agentLoopRunner';
import { useChatStore } from '@/stores/chatStore';
import { installGoalConversationPort } from './goalConversationPort';
import { handleDispatchSettled } from './goalDriver';

export function installDesktopGoalPorts(): void {
  installGoalConversationPort({
    setGoal: (conversationId, goal) => useChatStore.getState().setConversationGoal(conversationId, goal),
    cancelRun: (conversationId) => useChatStore.getState().cancelStreaming(conversationId),
  });
}

let unsubscribe: (() => void) | undefined;

export function installGoalDriver(): () => void {
  if (!unsubscribe) unsubscribe = onDispatchSettled(handleDispatchSettled);
  return uninstallGoalDriver;
}

export function uninstallGoalDriver(): void {
  unsubscribe?.();
  unsubscribe = undefined;
}
