import { afterEach, expect, it, vi } from 'vitest';
import { armGoal, clearGoalActivation, disarmGoal, setGoalRetry } from './goalActivation';
import { installGoalActivationStore, type GoalActivationStore } from './goalActivationStore';
import type { GoalActivation } from './goalActivation';

afterEach(() => installGoalActivationStore(new Map()));

it('writes activation, retry and disarm state through the installed store', () => {
  const entries = new Map<string, GoalActivation>();
  const store: GoalActivationStore = {
    get: vi.fn((id) => entries.get(id)),
    set: vi.fn((id, activation) => { entries.set(id, activation); }),
    delete: vi.fn((id) => { entries.delete(id); }),
  };
  installGoalActivationStore(store);
  armGoal('conversation', 'goal', 100);
  setGoalRetry('conversation', 'goal', { attempt: 1, at: 60_100 });
  disarmGoal('conversation', 'goal', 'user-stop');
  clearGoalActivation('conversation');

  expect(store.get).toHaveBeenCalledWith('conversation');
  expect(store.set).toHaveBeenNthCalledWith(1, 'conversation', { goalId: 'goal', armed: true, armedAt: 100 });
  expect(store.set).toHaveBeenNthCalledWith(2, 'conversation', expect.objectContaining({ retry: { attempt: 1, at: 60_100 } }));
  expect(store.set).toHaveBeenNthCalledWith(3, 'conversation', { goalId: 'goal', armed: false, disarmReason: 'user-stop' });
  expect(store.delete).toHaveBeenCalledWith('conversation');
  expect(entries.size).toBe(0);
});
