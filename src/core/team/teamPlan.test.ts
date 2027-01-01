import { describe, expect, it } from 'vitest';
import { MAX_TEAM_PLAN_STEP_LENGTH, MAX_TEAM_PLAN_STEPS } from '@abu/protocol';
import type { Message } from '@/types';
import { boundedPlan, planToRemember } from './teamPlan';

const said = (role: Message['role'], content: Message['content'], extra?: Partial<Message>): Message =>
  ({ id: `${role}-${String(content)}`, role, content, timestamp: 1, ...extra });

describe('the split a team remembers', () => {
  it('names the first request of the user and the owner of each step', () => {
    const messages = [said('user', 'Reminder', { isSystem: true }), said('user', '  Write the report  '), said('assistant', 'Sure'), said('user', 'Shorter')];
    expect(planToRemember(messages, [
      { index: 0, description: 'Read the figures', status: 'completed', owner: 'reader' },
      { index: 1, description: 'Check them', status: 'pending' },
    ], 7)).toEqual({ request: 'Write the report', steps: ['Read the figures @reader', 'Check them'], savedAt: 7 });
  });

  it('stays within what servers and computers send each other', () => {
    const plan = boundedPlan({ request: 'r'.repeat(1_000), steps: Array.from({ length: 300 }, () => 's'.repeat(3_000)), savedAt: 1 });
    expect(plan.request).toHaveLength(300);
    expect(plan.steps).toHaveLength(MAX_TEAM_PLAN_STEPS);
    expect(plan.steps[0]).toHaveLength(MAX_TEAM_PLAN_STEP_LENGTH);
  });
});
