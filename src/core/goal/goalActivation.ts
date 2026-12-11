import { getGoalActivationStore, resetGoalActivationStoreForTest } from './goalActivationStore';

/**
 * Whether a conversation's goal may start automatic rounds right now.
 *
 * Desktop activation is process-local: the map is empty on every
 * app start, so a goal restored from disk is always disarmed and can only run
 * again after the user resumes it ("opening a conversation does not authorize
 * spending" — same rule as DSH's goal driver). Any unexpected event (run
 * error, output-token exhaustion, user stop) disarms and records why, so the
 * UI can say why automatic rounds stopped.
 */

export type GoalDisarmReason =
  /** Restored from disk / app restarted — never armed in this process. */
  | 'restart'
  /** A round ended in an error (including output-token recovery exhaustion). */
  | 'run-error'
  /** The user stopped the running round. */
  | 'user-stop'
  /** The goal left the active phase (paused, blocked, completed, cleared). */
  | 'inactive';

/** A round ended in a retryable error; the driver starts another one at `at`. */
export interface GoalRetry {
  /** 1-based attempt number. */
  attempt: number;
  at: number;
}

export interface GoalActivation {
  goalId: string;
  armed: boolean;
  disarmReason?: GoalDisarmReason;
  /**
   * While armed: start of the working time not yet added to the goal's
   * `elapsedMs`. Absent while the goal waits for a retry — nothing runs then.
   */
  armedAt?: number;
  /** While armed: the pending automatic retry, if any. */
  retry?: GoalRetry;
  /** While armed: automatic retries made since the last run that did not fail. */
  retriesUsed?: number;
  /** Time the user was notified about sustained retries in this streak. */
  retryNotifiedAt?: number;
  /**
   * The goal's revision when the person armed it (set or resumed it). A run
   * that started before that, under another goal or an earlier revision of
   * this one, does not decide what this arming does: the round a pause
   * stopped may end only after the person resumed or replaced the goal.
   * Absent for an arming the model or a handoff made.
   */
  armedRevision?: number;
}

/** Who armed a goal: the person (`/goal`, the goal bar, the server's goal methods) or the model (`manage_goal`). */
export type GoalArmedBy = 'person' | 'model';

type Listener = (conversationId: string) => void;

const listeners = new Set<Listener>();

function notify(conversationId: string): void {
  for (const listener of listeners) listener(conversationId);
}

/** Activation for the conversation's CURRENT goal; a stale entry for another goal reads as disarmed-by-restart. */
export function getGoalActivation(conversationId: string, goalId: string | undefined): GoalActivation | undefined {
  if (!goalId) return undefined;
  const entry = getGoalActivationStore().get(conversationId);
  if (entry && entry.goalId === goalId) return entry;
  return { goalId, armed: false, disarmReason: 'restart' };
}

export function isGoalArmed(conversationId: string, goalId: string | undefined): boolean {
  return getGoalActivation(conversationId, goalId)?.armed === true;
}

export function armGoal(conversationId: string, goalId: string, now: number, armedRevision?: number): void {
  getGoalActivationStore().set(conversationId, {
    goalId, armed: true, armedAt: now, ...(armedRevision !== undefined ? { armedRevision } : {}),
  });
  notify(conversationId);
}

/**
 * Working time since the goal was armed (or since the last call), in ms, and
 * restart the count from `now`. 0 when the goal is not armed.
 */
export function takeArmedElapsed(conversationId: string, goalId: string, now: number): number {
  const activations = getGoalActivationStore();
  const entry = activations.get(conversationId);
  if (!entry || entry.goalId !== goalId || !entry.armed || entry.armedAt === undefined) return 0;
  const elapsed = Math.max(0, now - entry.armedAt);
  activations.set(conversationId, { ...entry, armedAt: now });
  return elapsed;
}

/** Stop counting working time for an armed goal until `startArmedClock`. */
export function suspendArmedClock(conversationId: string, goalId: string): void {
  const activations = getGoalActivationStore();
  const entry = activations.get(conversationId);
  if (!entry || entry.goalId !== goalId || !entry.armed || entry.armedAt === undefined) return;
  const next: GoalActivation = { ...entry };
  delete next.armedAt;
  activations.set(conversationId, next);
}

/** Count working time from `now` for an armed goal whose clock is suspended. */
export function startArmedClock(conversationId: string, goalId: string, now: number): void {
  const activations = getGoalActivationStore();
  const entry = activations.get(conversationId);
  if (!entry || entry.goalId !== goalId || !entry.armed || entry.armedAt !== undefined) return;
  activations.set(conversationId, { ...entry, armedAt: now });
}

/**
 * Record (or drop, with `undefined`) the pending automatic retry of an armed
 * goal. Recording one also counts it; the count lasts until `resetGoalRetries`
 * or until the goal is armed or disarmed again.
 */
export function setGoalRetry(conversationId: string, goalId: string, retry: GoalRetry | undefined): void {
  const activations = getGoalActivationStore();
  const entry = activations.get(conversationId);
  if (!entry || entry.goalId !== goalId || !entry.armed) return;
  if (!retry && !entry.retry) return;
  const next: GoalActivation = { ...entry };
  if (retry) {
    next.retry = retry;
    next.retriesUsed = retry.attempt;
  } else {
    delete next.retry;
  }
  activations.set(conversationId, next);
  notify(conversationId);
}

/** A run did not fail: the next failure starts the retry sequence over. */
export function resetGoalRetries(conversationId: string, goalId: string): void {
  const activations = getGoalActivationStore();
  const entry = activations.get(conversationId);
  if (!entry || entry.goalId !== goalId || !entry.armed) return;
  if (!entry.retry && entry.retriesUsed === undefined) return;
  const next: GoalActivation = { ...entry };
  delete next.retry;
  delete next.retriesUsed;
  delete next.retryNotifiedAt;
  activations.set(conversationId, next);
  notify(conversationId);
}

export function markGoalRetryNotified(conversationId: string, goalId: string, at: number): boolean {
  const activations = getGoalActivationStore();
  const entry = activations.get(conversationId);
  if (!entry || entry.goalId !== goalId || !entry.armed || entry.retryNotifiedAt !== undefined) return false;
  activations.set(conversationId, { ...entry, retryNotifiedAt: at });
  return true;
}

export function disarmGoal(conversationId: string, goalId: string, reason: GoalDisarmReason): void {
  const activations = getGoalActivationStore();
  const entry = activations.get(conversationId);
  if (entry && entry.goalId === goalId && !entry.armed && entry.disarmReason === reason) return;
  activations.set(conversationId, { goalId, armed: false, disarmReason: reason });
  notify(conversationId);
}

export function clearGoalActivation(conversationId: string): void {
  const activations = getGoalActivationStore();
  if (!activations.get(conversationId)) return;
  activations.delete(conversationId);
  notify(conversationId);
}

/** Subscribe to activation changes (for useSyncExternalStore). Returns an unsubscribe function. */
export function subscribeGoalActivation(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Test-only reset. */
export function resetGoalActivationsForTest(): void {
  resetGoalActivationStoreForTest();
}
