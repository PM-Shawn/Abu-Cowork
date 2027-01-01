import type { ToolExecutionContext } from '@/types';
import { getConversationReader } from '@/core/agent/ports/conversationReader';
import { getI18n, format } from '@/i18n';
import { checkGoalAuthority, type GoalAuthorityDenial, type GoalToolAction } from './goalAuthority';
import {
  blockConversationGoal,
  completeConversationGoal,
  createConversationGoal,
  editConversationGoal,
  getGoal,
  isGoalDrivingConversation,
  pauseConversationGoal,
  resumeConversationGoal,
} from './goalService';
import type { GoalTransitionResult } from './goalTransitions';
import { GOAL_BLOCK_AFTER_ROUNDS, goalRef, type GoalPhase } from './goalTypes';
import { MANAGE_GOAL_ACTIONS } from './manageGoalSpec';

/**
 * The model-facing `manage_goal` call, as one implementation for every host: the desktop
 * runs it in the shell, the server's daemon runs it for its workers' calls. It reads the
 * conversation through the conversation reader and changes the goal through goalService.
 */

function phaseLabel(phase: GoalPhase): string {
  const t = getI18n().toolResult.goal;
  switch (phase) {
    case 'active': return t.phaseActive;
    case 'paused': return t.phasePaused;
    case 'blocked': return t.phaseBlocked;
    case 'complete': return t.phaseComplete;
  }
}

function denialMessage(denial: GoalAuthorityDenial, rounds: number): string {
  const t = getI18n().toolResult.goal;
  switch (denial) {
    case 'subagent': return t.deniedSubagent;
    case 'automated-conversation': return t.deniedAutomated;
    case 'needs-human-turn': return t.deniedNeedsHuman;
    case 'block-too-early': return format(t.deniedBlockTooEarly, { min: GOAL_BLOCK_AFTER_ROUNDS, rounds });
  }
}

function transitionError(result: Extract<GoalTransitionResult, { ok: false }>): string {
  const t = getI18n().toolResult.goal;
  switch (result.error) {
    case 'no-goal': return t.noGoal;
    case 'stale-revision': return t.staleRevision;
    case 'empty-objective': return t.missingObjective;
    case 'missing-evidence': return t.missingEvidence;
    case 'rounds-exhausted':
    case 'invalid-transition':
      return format(t.invalidTransition, { phase: result.phase ? phaseLabel(result.phase) : '' });
  }
}

function readString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === 'string' ? value : '';
}

/** Runs one `manage_goal` call of the conversation `context.conversationId`; the answer is the tool result. */
export async function executeManageGoal(input: Record<string, unknown>, context?: ToolExecutionContext): Promise<string> {
  return applyManageGoal(input, context);
}

/** Apply the tool's reads and writes inside the host's current transaction. */
export function applyManageGoal(input: Record<string, unknown>, context?: ToolExecutionContext): string {
  const t = getI18n().toolResult.goal;
  const action = readString(input, 'action') as GoalToolAction;
  if (!MANAGE_GOAL_ACTIONS.includes(action)) return t.invalidAction;
  const conversationId = context?.conversationId;
  const conversation = conversationId ? getConversationReader().getConversation(conversationId) : undefined;
  if (!conversationId || !conversation) return t.noConversation;

  const goal = getGoal(conversationId);
  const denial = checkGoalAuthority(action, context ?? {}, conversation, goal);
  if (denial) return denialMessage(denial, goal?.roundsStarted ?? 0);

  const describe = () => {
    const current = getGoal(conversationId);
    if (!current) return t.noGoal;
    return format(t.status, {
      objective: current.objective,
      phase: phaseLabel(current.phase),
      rounds: current.roundsStarted,
      maxRounds: current.maxRounds,
    });
  };

  switch (action) {
    case 'get':
      return describe();
    case 'create': {
      const objective = readString(input, 'objective').trim();
      if (!objective) return t.missingObjective;
      if (goal && goal.phase !== 'complete') return format(t.alreadyExists, { objective: goal.objective });
      const maxRounds = typeof input.max_rounds === 'number' ? input.max_rounds : undefined;
      const result = createConversationGoal(conversationId, { objective, maxRounds, by: 'model' });
      if (!result.ok) return transitionError(result);
      return format(t.created, { objective: result.goal.objective });
    }
    case 'resume': {
      if (!goal) return t.noGoal;
      if (isGoalDrivingConversation(conversationId)) return t.alreadyRunning;
      // No kick: this run's own settle starts the next round.
      const result = resumeConversationGoal(conversationId, goalRef(goal), { by: 'model' });
      return result.ok ? t.resumed : transitionError(result);
    }
    case 'edit': {
      if (!goal) return t.noGoal;
      const objective = readString(input, 'objective').trim();
      if (!objective) return t.missingObjective;
      const result = editConversationGoal(conversationId, goalRef(goal), objective);
      return result.ok ? format(t.edited, { objective: result.goal.objective }) : transitionError(result);
    }
    case 'pause': {
      if (!goal) return t.noGoal;
      const result = pauseConversationGoal(conversationId, goalRef(goal));
      return result.ok ? t.paused : transitionError(result);
    }
    case 'complete': {
      if (!goal) return t.noGoal;
      const evidence = Array.isArray(input.evidence)
        ? input.evidence.filter((item): item is string => typeof item === 'string')
        : [];
      const result = completeConversationGoal(
        conversationId,
        goalRef(goal),
        { summary: readString(input, 'summary'), evidence },
        context?.loopId,
      );
      return result.ok ? t.completed : transitionError(result);
    }
    case 'block': {
      if (!goal) return t.noGoal;
      const reason = readString(input, 'reason').trim();
      if (!reason) return t.missingReason;
      const result = blockConversationGoal(
        conversationId,
        goalRef(goal),
        { code: 'model-reported', message: reason },
        context?.loopId,
      );
      return result.ok ? format(t.blocked, { reason: result.goal.blockedReason?.message ?? reason }) : transitionError(result);
    }
  }
}
