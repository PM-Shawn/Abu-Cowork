import type { AgentLoopOptions, AgentLoopResult } from '@/core/agent/agentLoop';
import { getConversationReader } from '@/core/agent/ports/conversationReader';
import { isConversationRunningInSidecar } from '@/core/agent/sidecarRunPredicate';
import { getQueuedInputs } from '@/core/agent/userInputQueue';
import { getNotifier } from '@/core/ports/notifier';
import { getRunLauncher, startRun } from '@/core/ports/runLauncher';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import { getI18n, format } from '@/i18n';
import type { Conversation, Message } from '@/types';
import { getGoalActivation, isGoalArmed, markGoalRetryNotified, resetGoalRetries, setGoalRetry, type GoalActivation } from './goalActivation';
import type { GoalRetryPolicy } from './goalActivationStore';
import { isGoalEligibleConversation } from './goalAuthority';
import { buildGoalRoundPrompt } from './goalPrompt';
import {
  blockConversationGoal,
  disarmConversationGoal,
  pauseConversationGoal,
  recordConversationGoalRound,
  startConversationGoalRound,
  suspendConversationGoalClock,
} from './goalService';
import {
  GOAL_MAX_IDLE_ROUNDS,
  GOAL_RETRY_DELAYS_MS,
  GOAL_TEAM_MAX_DISPATCHES,
  goalRef,
  type GoalBlockedCode,
  type GoalRef,
  type GoalState,
} from './goalTypes';

/**
 * Goal mode's round driver: after a dispatch settles (the run and every
 * queued user follow-up are done), decide whether the conversation's goal
 * gets another automatic round.
 *
 * Each round starts a fresh run through the launcher, with its own turn cap,
 * progress checks and checkpoint.
 *
 * A round that ends in an error is retried after GOAL_RETRY_DELAYS_MS (one
 * wait per attempt) unless the error cannot succeed on a retry; once the
 * attempts are spent the desktop disarms the goal and the server continues
 * at the final interval. The user pressing Stop pauses it.
 */

// ── Pure decision ────────────────────────────────────────────────────────

export type GoalSettleDecision =
  | { kind: 'ignore' }
  | { kind: 'wait' }
  | { kind: 'disarm'; reason: 'run-error' }
  | { kind: 'retry'; attempt: number; delayMs: number }
  | { kind: 'pause' }
  | { kind: 'block'; code: GoalBlockedCode }
  | { kind: 'continue' };

type GoalRunResult = AgentLoopResult | { reason: 'suspended' | 'stoppedForHandoff'; stopReason?: undefined; upstream?: undefined };

export interface GoalSettleInput {
  goal: GoalState | undefined;
  armed: boolean;
  reason: GoalRunResult['reason'];
  eligible: boolean;
  isTeam: boolean;
  /** `reason: 'error'` only: whether running again could succeed. */
  retryable: boolean;
  /** Automatic retries already made since the last round that did not fail. */
  retriesUsed: number;
  retryPolicy?: GoalRetryPolicy;
}

/**
 * Whether a failed run is worth running again. A request the provider
 * rejected as invalid (4xx other than timeout / rate limit) or one too large
 * to send fails the same way every time.
 */
export function isRetryableRunError(result: Pick<AgentLoopResult, 'stopReason' | 'upstream'>): boolean {
  if (result.stopReason === 'payload_too_large') return false;
  const status = result.upstream?.status;
  if (status === undefined) return true;
  if (status === 408 || status === 429) return true;
  return status < 400 || status >= 500;
}

/**
 * What to do with the goal after a dispatch settled. The round outcome
 * (idle streak, team hand-offs) must already be recorded on `goal`.
 */
export function decideAfterSettle(input: GoalSettleInput): GoalSettleDecision {
  const { goal } = input;
  if (!goal || goal.phase !== 'active' || !input.armed) return { kind: 'ignore' };
  switch (input.reason) {
    // Nothing ran — this call only queued its text into a live run, whose
    // own settle will drive the goal.
    case 'enqueued':
      return { kind: 'ignore' };
    // A trusted tool is waiting on the user (plan approval, recovery choice).
    // Stay armed; the run that follows the user's answer settles again.
    case 'awaiting_user':
    case 'suspended':
    case 'stoppedForHandoff':
      return { kind: 'wait' };
    case 'aborted':
      return { kind: 'pause' };
    case 'error': {
      const retryIndex = input.retryPolicy === 'every15Min'
        ? Math.min(input.retriesUsed, GOAL_RETRY_DELAYS_MS.length - 1)
        : input.retriesUsed;
      const delayMs = GOAL_RETRY_DELAYS_MS[retryIndex];
      if (!input.retryable || !input.eligible || delayMs === undefined || goal.roundsStarted >= goal.maxRounds) {
        return { kind: 'disarm', reason: 'run-error' };
      }
      return { kind: 'retry', attempt: input.retriesUsed + 1, delayMs };
    }
    case 'completed':
    case 'max_turns':
    case 'no_progress':
      break;
  }
  if (!input.eligible) return { kind: 'ignore' };
  if (goal.consecutiveIdleRounds >= GOAL_MAX_IDLE_ROUNDS) return { kind: 'block', code: 'no-progress' };
  if (input.isTeam && (goal.teamDispatches ?? 0) >= GOAL_TEAM_MAX_DISPATCHES) {
    return { kind: 'block', code: 'team-dispatch-limit' };
  }
  if (goal.roundsStarted >= goal.maxRounds) return { kind: 'block', code: 'round-limit' };
  return { kind: 'continue' };
}

/** Non-`manage_goal` tool calls made in `messages`. */
export function countGoalToolCalls(messages: readonly Message[]): number {
  let toolCalls = 0;
  for (const message of messages) {
    if (message.role !== 'assistant' || !message.toolCalls) continue;
    for (const call of message.toolCalls) {
      // manage_goal itself is bookkeeping, not progress on the objective.
      if (call.name === TOOL_NAMES.MANAGE_GOAL) continue;
      toolCalls += 1;
    }
  }
  return toolCalls;
}

/** Tool calls and team member hand-offs made in `messages`. */
export function summarizeRoundMessages(messages: readonly Message[]): { hadToolCalls: boolean; teamDispatches: number } {
  let toolCalls = 0;
  let teamDispatches = 0;
  for (const message of messages) {
    if (message.role !== 'assistant' || !message.toolCalls) continue;
    for (const call of message.toolCalls) {
      // manage_goal itself is bookkeeping, not progress on the objective.
      if (call.name === TOOL_NAMES.MANAGE_GOAL) continue;
      toolCalls += 1;
      if (call.name === TOOL_NAMES.DELEGATE_TO_AGENT) teamDispatches += 1;
      if (call.name === TOOL_NAMES.RUN_AGENT_BATCH) {
        const tasks = (call.input as { tasks?: unknown } | undefined)?.tasks;
        teamDispatches += Array.isArray(tasks) ? tasks.length : 1;
      }
    }
  }
  return { hadToolCalls: toolCalls > 0, teamDispatches };
}

// ── Effects ──────────────────────────────────────────────────────────────

/** The automatic round in flight per conversation: the goal revision it started under and where its messages start. */
const inFlightRounds = new Map<string, { goalId: string; revision: number; startIndex: number }>();

/** Persisted baseline of an automatic goal round so a host restart keeps round accounting intact. */
export interface GoalRoundBaseline {
  goalId: string;
  revision: number;
  toolCalls: number;
}

/** How the host saw the run that settled, and how it handles retries. */
export interface DispatchSettleContext {
  /** The conversation's goal when the run that settled started; null when it had none. */
  startedUnder: GoalRef | null;
  /** Persisted baseline of the automatic round that settled, when the host stores it durably. */
  roundBaseline?: GoalRoundBaseline | null;
  retryPolicy?: GoalRetryPolicy;
  /** The host starts saved retries itself, from the stored activation. */
  hostManagesRetryTimer?: boolean;
  /** A transactional host schedules the next round once its current changes commit. */
  scheduleRound?: (conversationId: string) => void;
}

/**
 * Whether the run that settled started before the person last armed the goal:
 * under no goal, under another goal, or under an earlier revision of this one.
 * The person paused the goal and resumed it, or cleared it and set another,
 * while that run was still ending; its end does not decide what the arming
 * that followed it does.
 */
export function startedBeforeArming(goal: GoalState, activation: GoalActivation | undefined, startedUnder: GoalRef | null): boolean {
  const armedRevision = activation?.armed ? activation.armedRevision : undefined;
  if (armedRevision === undefined) return false;
  return !startedUnder || startedUnder.id !== goal.id || startedUnder.revision < armedRevision;
}

/** The daemon owns its timer and the synchronous transaction that starts a round. */
function scheduleOnHost(conversationId: string): boolean {
  const launcher = getRunLauncher();
  if (!('scheduleGoalRound' in launcher) || typeof launcher.scheduleGoalRound !== 'function') return false;
  launcher.scheduleGoalRound(conversationId);
  return true;
}

function scheduleDesktopRound(start: () => Promise<void>, delayMs: number): void {
  setTimeout(() => {
    start().then(undefined, error => queueMicrotask(() => { throw error; }));
  }, delayMs);
}

/** Start the next round after `delayMs`, unless the goal was paused, resumed or cleared meanwhile. */
function scheduleRetry(
  conversationId: string, goalId: string, attempt: number, delayMs: number, hostManagesRetryTimer: boolean,
): void {
  const at = Date.now() + delayMs;
  suspendConversationGoalClock(conversationId);
  setGoalRetry(conversationId, goalId, { attempt, at });
  if (!hostManagesRetryTimer) {
    scheduleDesktopRound(() => startPendingGoalRetry(conversationId, goalId, attempt, at), delayMs);
  }
}

/** Consume only the retry that still matches the saved activation. `notifies`: the round before it failed on the model service. */
export function consumeGoalRetry(
  conversationId: string, goalId: string, attempt: number, at: number, now: number, notifies = true,
): boolean {
  const pending = getGoalActivation(conversationId, goalId)?.retry;
  if (!pending || pending.attempt !== attempt || pending.at !== at || at > now) return false;
  setGoalRetry(conversationId, goalId, undefined);
  if (notifies && attempt > GOAL_RETRY_DELAYS_MS.length && markGoalRetryNotified(conversationId, goalId, at)) {
    getNotifier().notify({
      kind: 'retrying',
      conversationId,
      text: getI18n().chat.goal.notifyRetrying,
    });
  }
  return true;
}

export async function startPendingGoalRetry(conversationId: string, goalId: string, attempt: number, at: number): Promise<void> {
  if (scheduleOnHost(conversationId)) return;
  if (consumeGoalRetry(conversationId, goalId, attempt, at, Date.now())) await startNextRound(conversationId);
}

function blockedMessage(code: GoalBlockedCode, goal: GoalState): string {
  switch (code) {
    case 'no-progress':
      return `${GOAL_MAX_IDLE_ROUNDS} rounds in a row ended without any tool call or completion.`;
    case 'team-dispatch-limit':
      return `The goal used its ${GOAL_TEAM_MAX_DISPATCHES} expert hand-offs.`;
    case 'round-limit':
      return `The goal used all ${goal.maxRounds} rounds.`;
    default:
      return '';
  }
}

function canStartRoundNow(conversationId: string, conversation: Conversation, receivingHandoff = false): boolean {
  if (conversation.status === 'running' || isConversationRunningInSidecar(conversationId)) return false;
  // A human follow-up waits in the queue — it goes first; its own settle re-drives.
  return receivingHandoff || getQueuedInputs(conversationId).length === 0;
}

type HandoffRound = Pick<AgentLoopOptions, 'handoffMessageId' | 'loopId' | 'onHandoffDispatchReady' | 'initiatedBy'> & {
  roundAlreadyCounted: boolean;
};

/** Count and construct a round synchronously so a queue can commit it with its run. */
export function prepareGoalRound(conversationId: string, handoff?: HandoffRound) {
  const conversation = getConversationReader().getConversation(conversationId);
  const goal = conversation?.goal;
  if (!conversation || !goal || goal.phase !== 'active' || !isGoalArmed(conversationId, goal.id)) return;
  if (!canStartRoundNow(conversationId, conversation, Boolean(handoff))) return;
  getRunLauncher();

  const started = handoff?.roundAlreadyCounted ? { ok: true as const, goal } : startConversationGoalRound(conversationId, goalRef(goal));
  if (!started.ok) return;
  const round = started.goal.roundsStarted;
  return {
    startIndex: conversation.messages.length,
    request: {
      conversationId,
      message: buildGoalRoundPrompt(started.goal, round),
      hidden: true,
      source: 'goal' as const,
      ...(conversation.permissionMode ? { permissionMode: conversation.permissionMode } : {}),
    },
    options: {
      requireNewRun: true,
      initiatedBy: handoff?.initiatedBy ?? 'user',
      ...(handoff && { handoffMessageId: handoff.handoffMessageId, loopId: handoff.loopId,
        onHandoffDispatchReady: handoff.onHandoffDispatchReady }),
      goalRound: { goalId: started.goal.id, revision: started.goal.revision, round },
    } satisfies AgentLoopOptions,
  };
}

export async function startNextRound(conversationId: string, handoff?: HandoffRound): Promise<void> {
  if (scheduleOnHost(conversationId)) return;
  const prepared = prepareGoalRound(conversationId, handoff);
  if (!prepared) return;
  const { goalId, revision } = prepared.options.goalRound;
  inFlightRounds.set(conversationId, { goalId, revision, startIndex: prepared.startIndex });
  try {
    await startRun(prepared.request, prepared.options);
  } catch (error) {
    if (error instanceof Error && error.name === 'StorageFailure') throw error;
    // A failed desktop dispatch can already have scheduled a retry through settlement.
    if (inFlightRounds.get(conversationId)?.goalId === goalId) inFlightRounds.delete(conversationId);
    if (!getGoalActivation(conversationId, goalId)?.retry) disarmConversationGoal(conversationId, 'run-error');
  }
}

/** Handle one settled run. Hosts can manage retry timers using the stored activation. */
export function handleDispatchSettled(conversationId: string, result: GoalRunResult, context: DispatchSettleContext): void {
  if (result.reason === 'enqueued' || result.reason === 'suspended' || result.reason === 'stoppedForHandoff') return;
  const { startedUnder, retryPolicy = 'stopAfter3', hostManagesRetryTimer = false, scheduleRound = kickGoalDriver } = context;
  const conversation = getConversationReader().getConversation(conversationId);
  const inFlight = inFlightRounds.get(conversationId);
  let goal = conversation?.goal;
  if (goal && startedBeforeArming(goal, getGoalActivation(conversationId, goal.id), startedUnder)) {
    // Only the round this run was keeps no place; one the new arming started stays.
    if (inFlight && inFlight.goalId === startedUnder?.id && inFlight.revision === startedUnder.revision) inFlightRounds.delete(conversationId);
    // The kick of the resume or of the new goal found this run still going: the goal starts now.
    if (!getGoalActivation(conversationId, goal.id)?.retry) scheduleRound(conversationId);
    return;
  }
  inFlightRounds.delete(conversationId);
  if (!conversation || !goal) return;

  // Record what the finished goal round did before deciding on the next one.
  const baseline = context.roundBaseline;
  if (goal.phase === 'active') {
    if (inFlight && inFlight.goalId === goal.id) {
      const summary = summarizeRoundMessages(conversation.messages.slice(inFlight.startIndex));
      const recorded = recordConversationGoalRound(conversationId, goalRef(goal), {
        // The loop's own no-progress guard means the round was spinning, even
        // if it called tools; a round cut by the turn cap was clearly working.
        hadToolCalls: result.reason === 'no_progress'
          ? false
          : summary.hadToolCalls || result.reason === 'max_turns',
        teamDispatches: summary.teamDispatches,
      });
      if (recorded.ok) goal = recorded.goal;
    } else if (baseline && baseline.goalId === goal.id) {
      const hadNewToolCalls = countGoalToolCalls(conversation.messages) > baseline.toolCalls;
      const recorded = recordConversationGoalRound(conversationId, goalRef(goal), {
        hadToolCalls: result.reason === 'no_progress'
          ? false
          : hadNewToolCalls || result.reason === 'max_turns',
        teamDispatches: 0,
      });
      if (recorded.ok) goal = recorded.goal;
    }
  }

  // Whatever settles here supersedes a retry that was still waiting, and any
  // run that did not fail ends the retry streak. The count lives on the
  // activation, so pausing, resuming or re-arming the goal ends it too.
  if (result.reason === 'error') setGoalRetry(conversationId, goal.id, undefined);
  else resetGoalRetries(conversationId, goal.id);

  const decision = decideAfterSettle({
    goal,
    armed: isGoalArmed(conversationId, goal.id),
    reason: result.reason,
    eligible: isGoalEligibleConversation(conversation),
    isTeam: Boolean(conversation.teamId),
    retryable: result.reason === 'error' && result.retryableLLMError !== undefined
      ? result.retryableLLMError : isRetryableRunError(result),
    retriesUsed: getGoalActivation(conversationId, goal.id)?.retriesUsed ?? 0,
    retryPolicy,
  });

  switch (decision.kind) {
    case 'ignore':
    case 'wait':
      return;
    case 'disarm':
      disarmConversationGoal(conversationId, decision.reason);
      return;
    case 'retry':
      scheduleRetry(conversationId, goal.id, decision.attempt, decision.delayMs, hostManagesRetryTimer);
      return;
    case 'pause':
      pauseConversationGoal(conversationId, goalRef(goal));
      return;
    case 'block': {
      const blocked = blockConversationGoal(conversationId, goalRef(goal), { code: decision.code, message: blockedMessage(decision.code, goal) });
      // The round's own completion notice was held back while the goal was
      // driving; this is the one that tells the user it stopped.
      if (blocked.ok) getNotifier().notify({
        kind: 'goalStopped',
        conversationId,
        text: format(getI18n().chat.goal.notifyBlockedTitle, { objective: goal.objective }),
      });
      return;
    }
    case 'continue':
      // Next macrotask: let the settling dispatch finish unwinding first.
      scheduleRound(conversationId);
      return;
  }
}

/**
 * Kick off the first automatic round right after the user creates or resumes
 * a goal from the UI / command while the conversation is idle. (A goal the
 * model creates mid-run needs no kick: that run's settle starts round 1.)
 */
export function kickGoalDriver(conversationId: string): void {
  if (!scheduleOnHost(conversationId)) scheduleDesktopRound(() => startNextRound(conversationId), 0);
}

/** Test-only reset. */
export function resetGoalDriverForTest(): void {
  inFlightRounds.clear();
}
