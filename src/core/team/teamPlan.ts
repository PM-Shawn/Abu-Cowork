import { MAX_TEAM_PLAN_STEP_LENGTH, MAX_TEAM_PLAN_STEPS } from '@abu/protocol';
import { getMessageText } from '@/core/context/contextUtils';
import type { Message } from '@/types';
import type { PlannedStep } from '@/types/execution';
import type { TeamLastPlan } from '@/stores/teamStore';

const MAX_REQUEST_LENGTH = 300;

/** The plan within the limits of what computers and servers send each other. */
export function boundedPlan(plan: TeamLastPlan): TeamLastPlan {
  return {
    request: plan.request.slice(0, MAX_REQUEST_LENGTH),
    steps: plan.steps.slice(0, MAX_TEAM_PLAN_STEPS).map(step => step.slice(0, MAX_TEAM_PLAN_STEP_LENGTH)),
    savedAt: plan.savedAt,
  };
}

/** The split a team remembers of a conversation for its next request. */
export function planToRemember(messages: readonly Message[], steps: readonly PlannedStep[], savedAt: number): TeamLastPlan {
  const request = messages.find(message => message.role === 'user' && !message.isSystem);
  return boundedPlan({
    request: request ? getMessageText(request.content).trim() : '',
    steps: steps.map(step => (step.owner ? `${step.description} @${step.owner}` : step.description)),
    savedAt,
  });
}
