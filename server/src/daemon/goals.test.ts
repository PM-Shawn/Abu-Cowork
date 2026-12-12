import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { createConversationGoal } from '@/core/goal/goalService';
import { goalRef } from '@/core/goal/goalTypes';
import { setLanguage } from '@/i18n';
import { testStore } from '../testing/fixtures';
import { readConversationGoal, ServerGoals } from './goals';

describe('ServerGoals while no desktop has synced its settings', () => {
  let fixture: ReturnType<typeof testStore>;
  let goals: ServerGoals;
  let synced: boolean;
  const rounds: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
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

  it('keeps one piece of held work per goal conversation, the last one, and none for a conversation without a goal', async () => {
    expect(createConversationGoal('g', { objective: 'GOAL_OBJECTIVE', maxRounds: 5, by: 'person' }).ok).toBe(true);
    const startedUnder = goalRef(readConversationGoal(fixture.store, 'g')!.state);
    for (let round = 0; round < 3; round++) goals.onRunSettled('g', 'error', startedUnder, null, true);
    for (let round = 0; round < 100; round++) goals.onRunSettled('plain', 'completed', null);
    expect(retriesUsed('g')).toBe(0);
    // A goal set later does not take the work held for the conversation before it had one.
    expect(createConversationGoal('plain', { objective: 'LATER_OBJECTIVE', maxRounds: 5, by: 'person' }).ok).toBe(true);

    synced = true;
    goals.resumeHeld();
    // Three failed rounds held would count three retries; the last one counts the first.
    expect(retriesUsed('g')).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(rounds).toEqual([]);
  });
});
