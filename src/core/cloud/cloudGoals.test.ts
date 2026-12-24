// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { methods } from '@abu/protocol';
import { GOAL_OBJECTIVE_MAX_CHARS } from '@/core/goal/goalTypes';
import { getI18n, getLanguageSetting, initLanguage } from '@/i18n';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { fakeRequests } from '@/test/cloudRequests';
import { applyCloudGoalCommand } from './cloudGoals';

/** The server data the goal was shown from. */
const LINE = { serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1' };

describe('applyCloudGoalCommand', () => {
  let previousLanguage: ReturnType<typeof getLanguageSetting>;

  beforeEach(() => {
    previousLanguage = getLanguageSetting();
    initLanguage('en-US');
    useCloudTaskStore.setState({
      links: {}, writeBackTurns: {}, uploadRequests: {}, conversations: {}, goals: {}, sends: {}, needsFolder: {}, resultFiles: {}, cloudFolders: [],
    });
  });

  afterEach(() => {
    initLanguage(previousLanguage);
    vi.restoreAllMocks();
  });

  it('truncates objectives over GOAL_OBJECTIVE_MAX_CHARS like desktop normalizeObjective before protocol validation', async () => {
    const truncated = 'a'.repeat(GOAL_OBJECTIVE_MAX_CHARS - 1) + '🚀';
    const longObjective = truncated + 'more';
    const schema = methods['tasks.create'].params.shape.goal.unwrap();
    expect(schema.safeParse({ objective: truncated }).success).toBe(true);
    expect(schema.safeParse({ objective: '🚀'.repeat(1500) }).success).toBe(true);
    expect(schema.safeParse({ objective: longObjective }).success).toBe(false);
    const existingGoal = {
      state: {
        id: 'goal-1', revision: 1, objective: 'Old', phase: 'active' as const, maxRounds: 256, roundsStarted: 0,
        consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 1,
      },
      activation: { goalId: 'goal-1', armed: true },
    };
    useCloudTaskStore.getState().applyGoal('cloud-1', existingGoal);

    const seen: Array<{ method: string; objective: string }> = [];
    const validatingCall = (async (method: 'goals.set' | 'goals.edit', params: { objective: string }) => {
      methods[method].params.parse(params);
      seen.push({ method, objective: params.objective });
      const nextGoal = { ...existingGoal, state: { ...existingGoal.state, objective: params.objective, revision: 2 } };
      return method === 'goals.set' ? { ok: true, goal: nextGoal, objectiveSent: false } : { ok: true, goal: nextGoal };
    }) as never;

    const requests = fakeRequests();
    requests.call.mockImplementation(validatingCall);
    const editOutcome = await applyCloudGoalCommand('cloud-1', { kind: 'edit', objective: `  ${longObjective}  ` }, LINE);
    expect(editOutcome.ok).toBe(true);

    const createOutcome = await applyCloudGoalCommand('cloud-1', { kind: 'create', objective: longObjective }, LINE);
    expect(createOutcome.ok).toBe(true);
    expect(requests.on.mock.calls).toEqual([[LINE], [LINE]]);

    expect(seen).toEqual([
      { method: 'goals.edit', objective: truncated },
      { method: 'goals.set', objective: truncated },
    ]);
  });

  it('returns the desktop empty-objective message for blank create or edit commands', async () => {
    useCloudTaskStore.getState().applyGoal('cloud-1', {
      state: {
        id: 'goal-1', revision: 1, objective: 'Old', phase: 'active', maxRounds: 256, roundsStarted: 0,
        consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 1,
      },
      activation: { goalId: 'goal-1', armed: true },
    });
    const { call } = fakeRequests();
    const expected = getI18n().chat.goal.emptyObjective;

    expect(await applyCloudGoalCommand('cloud-1', { kind: 'create', objective: '   ' }, LINE)).toEqual({ ok: false, message: expected });
    expect(await applyCloudGoalCommand('cloud-1', { kind: 'edit', objective: '   ' }, LINE)).toEqual({ ok: false, message: expected });
    expect(call).not.toHaveBeenCalled();
  });
});
