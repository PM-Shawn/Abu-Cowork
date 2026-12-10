import type { GoalActivation } from './goalActivation';

export interface GoalActivationStore {
  get(conversationId: string): GoalActivation | undefined;
  set(conversationId: string, activation: GoalActivation): void;
  delete(conversationId: string): void;
}

export type GoalRetryPolicy = 'stopAfter3' | 'every15Min';

const desktopActivations = new Map<string, GoalActivation>();
let activations: GoalActivationStore = desktopActivations;

export function getGoalActivationStore(): GoalActivationStore {
  return activations;
}

export function installGoalActivationStore(store: GoalActivationStore): void {
  activations = store;
}

export function resetGoalActivationStoreForTest(): void {
  desktopActivations.clear();
  activations = desktopActivations;
}
