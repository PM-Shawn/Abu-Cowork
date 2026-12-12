import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { createConversationGoal } from '@/core/goal/goalService';
import { goalRef } from '@/core/goal/goalTypes';
import { setLanguage } from '@/i18n';
import { T0, testStore } from '../testing/fixtures';
import { readConversationGoal, ServerGoals } from './goals';

describe('ServerGoals while no desktop has synced its settings', () => {
  let fixture: ReturnType<typeof testStore>;
  let goals: ServerGoals;
  let synced: boolean;
  const rounds: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(T0);
    resetGoalDriverForTest();
    fixture = testStore();
    synced = false;
    rounds.length = 0;
    goals = new ServerGoals({
      store: fixture.store,
      enqueueRound: (request) => rounds.push(request.conversationId),
      hasActiveRun: () => false,
      isMoving: () => false,
      stopRun: () => {},
      notifier: { notify: () => {} },
      useSyncedLanguage: () => {
        if (synced) setLanguage('en-US');
        return synced;
      },
      goalChanged: () => {},
    });
    goals.install();
    for (const id of ['g', 'plain']) {
      fixture.store.db.prepare("INSERT INTO conversations (id, title, location, status, created_at, updated_at) VALUES (?, 't', 'cloud', 'idle', 0, 0)").run(id);
    }
  });

  afterEach(() => {
    goals.stop();
    fixture.dispose();
    vi.useRealTimers();
  });

  const retriesUsed = (conversationId: string) =>
    (fixture.store.db.prepare('SELECT retries_used FROM goal_state WHERE conversation_id = ?').get(conversationId) as { retries_used: number }).retries_used;

  it('persists a retry before sync and starts it only once when overdue', async () => {
    expect(createConversationGoal('g', { objective: 'GOAL_OBJECTIVE', maxRounds: 5, by: 'person' }).ok).toBe(true);
    const startedUnder = goalRef(readConversationGoal(fixture.store, 'g')!.state);
    goals.onRunSettled('g', 'error', startedUnder, null, true);
    goals.restore();
    goals.onRunSettled('plain', 'completed', null);
    expect(retriesUsed('g')).toBe(1);
    expect(goals.activations.get('g')?.retry).toEqual({ attempt: 1, at: T0 + 60_000 });
    expect(createConversationGoal('plain', { objective: 'LATER_OBJECTIVE', maxRounds: 5, by: 'person' }).ok).toBe(true);
    fixture.clock.advance(80_000);
    await vi.advanceTimersByTimeAsync(80_000);
    expect(rounds).toEqual([]);
    synced = true;
    goals.resumeHeld();
    goals.resumeHeld();
    await vi.advanceTimersByTimeAsync(0);
    expect(rounds).toEqual(['g']);
    expect(retriesUsed('g')).toBe(1);
  });
});
