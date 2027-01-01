import type { GoalState } from './goalTypes';

interface GoalConversationPort {
  setGoal(conversationId: string, goal: GoalState | undefined): void;
  cancelRun(conversationId: string): void;
}

let port: GoalConversationPort | undefined;

export function installGoalConversationPort(impl: GoalConversationPort): void {
  port = impl;
}

export function getGoalConversationPort(): GoalConversationPort {
  if (!port) throw new Error('Goal conversation port is not installed');
  return port;
}
