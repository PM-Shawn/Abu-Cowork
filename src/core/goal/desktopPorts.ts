import { onDispatchSettled, type DispatchSettledListener } from '@/core/agent/agentLoopRunner';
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

/** The desktop drives goals on the dispatch-settled seam; its retries wait on its own timers. */
export const settleGoalOfDispatch: DispatchSettledListener = (conversationId, result, run) => {
  handleDispatchSettled(conversationId, result, { startedUnder: run.startedUnder });
};

export function installGoalDriver(): () => void {
  if (!unsubscribe) unsubscribe = onDispatchSettled(settleGoalOfDispatch);
  return uninstallGoalDriver;
}

export function uninstallGoalDriver(): void {
  unsubscribe?.();
  unsubscribe = undefined;
}
