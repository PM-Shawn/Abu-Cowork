import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Conversation, Message } from '@/types';

const runAgentLoopDispatched = vi.fn((..._args: unknown[]) => Promise.resolve({ reason: 'completed' }));
const onDispatchSettled = vi.fn((..._args: unknown[]) => () => {});
vi.mock('@/core/agent/agentLoopRunner', () => ({
  runAgentLoopDispatched: (...args: unknown[]) => runAgentLoopDispatched(...args),
  onDispatchSettled: (...args: unknown[]) => onDispatchSettled(...args),
}));
const runningInSidecar = vi.fn((_id: string) => false);
vi.mock('@/core/agent/sidecarRunPredicate', () => ({
  isConversationRunningInSidecar: (id: string) => runningInSidecar(id),
}));
const notifyGoalBlocked = vi.fn();
vi.mock('@/utils/notifications', () => ({
  notifyGoalBlocked: (...args: unknown[]) => notifyGoalBlocked(...args),
}));
const queuedInputs = vi.fn((_id: string): unknown[] => []);
vi.mock('@/core/agent/userInputQueue', () => ({
  getQueuedInputs: (id: string) => queuedInputs(id),
}));

import { useChatStore } from '@/stores/chatStore';
import {
  decideAfterSettle,
  handleDispatchSettled,
  kickGoalDriver,
  resetGoalDriverForTest,
  startPendingGoalRetry,
  summarizeRoundMessages,
  type DispatchSettleContext,
} from './goalDriver';
import { disarmGoal, getGoalActivation, isGoalArmed, resetGoalActivationsForTest } from './goalActivation';
import { createConversationGoal, getGoal, pauseConversationGoal, resumeConversationGoal } from './goalService';
import { applyGoalCommand, createGoalFromCommand } from './goalCommand';
import { GOAL_TEAM_MAX_DISPATCHES, goalRef, type GoalState } from './goalTypes';
import { installRunLauncher } from '@/core/ports/runLauncher';
import { installNotifier } from '@/core/ports/notifier';
import { installDesktopRunPorts } from '@/core/ports/desktopPorts';
import { installDesktopGoalPorts, installGoalDriver, settleGoalOfDispatch, uninstallGoalDriver } from './desktopPorts';

function goal(over: Partial<GoalState> = {}): GoalState {
  return {
    id: 'g1', revision: 2, objective: 'o', phase: 'active', maxRounds: 10, roundsStarted: 1,
    consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 1, ...over,
  };
}

function seed(over: Partial<Conversation> = {}): void {
  useChatStore.setState({
    conversations: { c1: { id: 'c1', title: 't', createdAt: 1, updatedAt: 1, status: 'completed', messages: [], ...over } },
    conversationIndex: { c1: { id: 'c1', title: 't', createdAt: 1, updatedAt: 1, messageCount: 0 } },
  } as never);
}

function appendMessages(messages: Message[]): void {
  const conv = useChatStore.getState().conversations.c1;
  useChatStore.setState({ conversations: { c1: { ...conv, messages: [...conv.messages, ...messages] } } } as never);
}

const toolTurn = (name: string, input: Record<string, unknown> = {}): Message => ({
  id: `a-${name}-${Math.floor(Object.keys(input).length)}`, role: 'assistant', content: '', timestamp: 1,
  toolCalls: [{ id: 't', name, input }],
});
const textTurn: Message = { id: 'a-text', role: 'assistant', content: 'done for now', timestamp: 1 };

describe('goalDriver', () => {
  describe('decideAfterSettle', () => {
    const base = {
      goal: goal(), armed: true, reason: 'completed' as const, eligible: true, isTeam: false,
      retryable: true, retriesUsed: 0,
    };

    it('continues an active, armed goal with budget left', () => {
      expect(decideAfterSettle(base)).toEqual({ kind: 'continue' });
      expect(decideAfterSettle({ ...base, reason: 'max_turns' })).toEqual({ kind: 'continue' });
    });

    it('ignores a missing, inactive or disarmed goal', () => {
      expect(decideAfterSettle({ ...base, goal: undefined })).toEqual({ kind: 'ignore' });
      for (const phase of ['paused', 'blocked', 'complete'] as const) {
        expect(decideAfterSettle({ ...base, goal: goal({ phase }) })).toEqual({ kind: 'ignore' });
      }
      expect(decideAfterSettle({ ...base, armed: false })).toEqual({ kind: 'ignore' });
    });

    it('retries a failed run after 1, 5 and 15 minutes, then disarms', () => {
      expect(decideAfterSettle({ ...base, reason: 'error' })).toEqual({ kind: 'retry', attempt: 1, delayMs: 60_000 });
      expect(decideAfterSettle({ ...base, reason: 'error', retriesUsed: 1 })).toEqual({ kind: 'retry', attempt: 2, delayMs: 300_000 });
      expect(decideAfterSettle({ ...base, reason: 'error', retriesUsed: 2 })).toEqual({ kind: 'retry', attempt: 3, delayMs: 900_000 });
      expect(decideAfterSettle({ ...base, reason: 'error', retriesUsed: 3 })).toEqual({ kind: 'disarm', reason: 'run-error' });
    });

    it('does not retry an error that would fail the same way, an ineligible conversation or a spent budget', () => {
      const disarm = { kind: 'disarm', reason: 'run-error' };
      expect(decideAfterSettle({ ...base, reason: 'error', retryable: false })).toEqual(disarm);
      expect(decideAfterSettle({ ...base, reason: 'error', eligible: false })).toEqual(disarm);
      expect(decideAfterSettle({ ...base, reason: 'error', goal: goal({ roundsStarted: 10 }) })).toEqual(disarm);
    });

    it('maps the other run outcomes the DSH way: stop pauses, waiting waits, enqueued is ignored', () => {
      expect(decideAfterSettle({ ...base, reason: 'aborted' })).toEqual({ kind: 'pause' });
      expect(decideAfterSettle({ ...base, reason: 'awaiting_user' })).toEqual({ kind: 'wait' });
      expect(decideAfterSettle({ ...base, reason: 'suspended' })).toEqual({ kind: 'wait' });
      expect(decideAfterSettle({ ...base, reason: 'stoppedForHandoff' })).toEqual({ kind: 'wait' });
      expect(decideAfterSettle({ ...base, reason: 'enqueued' })).toEqual({ kind: 'ignore' });
    });

    it('blocks on the idle streak, the team hand-off budget and the round budget', () => {
      expect(decideAfterSettle({ ...base, goal: goal({ consecutiveIdleRounds: 2 }) })).toEqual({ kind: 'block', code: 'no-progress' });
      expect(decideAfterSettle({ ...base, isTeam: true, goal: goal({ teamDispatches: GOAL_TEAM_MAX_DISPATCHES }) }))
        .toEqual({ kind: 'block', code: 'team-dispatch-limit' });
      // The team budget only applies to team conversations.
      expect(decideAfterSettle({ ...base, goal: goal({ teamDispatches: GOAL_TEAM_MAX_DISPATCHES }) })).toEqual({ kind: 'continue' });
      expect(decideAfterSettle({ ...base, goal: goal({ roundsStarted: 10, maxRounds: 10 }) })).toEqual({ kind: 'block', code: 'round-limit' });
    });

    it('does nothing for an ineligible (automated) conversation', () => {
      expect(decideAfterSettle({ ...base, eligible: false })).toEqual({ kind: 'ignore' });
    });
  });

  describe('summarizeRoundMessages', () => {
    it('counts tool calls, ignoring manage_goal bookkeeping', () => {
      expect(summarizeRoundMessages([textTurn])).toEqual({ hadToolCalls: false, teamDispatches: 0 });
      expect(summarizeRoundMessages([toolTurn('manage_goal')])).toEqual({ hadToolCalls: false, teamDispatches: 0 });
      expect(summarizeRoundMessages([toolTurn('read_file')])).toEqual({ hadToolCalls: true, teamDispatches: 0 });
    });

    it('counts member hand-offs: one per delegate call, one per batch task', () => {
      expect(summarizeRoundMessages([
        toolTurn('delegate_to_agent'),
        toolTurn('run_agent_batch', { tasks: [{}, {}, {}] }),
      ])).toEqual({ hadToolCalls: true, teamDispatches: 4 });
    });
  });

  describe('handleDispatchSettled', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.clearAllMocks();
      resetGoalActivationsForTest();
      resetGoalDriverForTest();
      installDesktopGoalPorts();
      installDesktopRunPorts();
      runningInSidecar.mockReturnValue(false);
      seed();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    function createArmed(maxRounds = 5): GoalState {
      const result = createConversationGoal('c1', { objective: 'extract every contract', maxRounds, by: 'person' });
      if (!result.ok) throw new Error(result.error);
      return result.goal;
    }

    /** A run that started under the goal as it is now settles. */
    function settle(result: Parameters<typeof handleDispatchSettled>[1], context: Partial<DispatchSettleContext> = {}): void {
      const current = getGoal('c1');
      handleDispatchSettled('c1', result, { startedUnder: current ? goalRef(current) : null, ...context });
    }

    it('starts the next round as a hidden goal-round run on a fresh loop', async () => {
      createArmed();
      settle({ reason: 'completed' });
      expect(runAgentLoopDispatched).not.toHaveBeenCalled(); // deferred to the next macrotask
      await vi.advanceTimersByTimeAsync(0);
      expect(runAgentLoopDispatched).toHaveBeenCalledTimes(1);
      const [convId, text, options] = runAgentLoopDispatched.mock.calls[0] as [string, string, Record<string, unknown>];
      expect(convId).toBe('c1');
      expect(text).toContain('<goal_round round="1" max="5">');
      expect(options).toMatchObject({ requireNewRun: true, initiatedBy: 'user', goalRound: { round: 1 } });
      expect(getGoal('c1')?.roundsStarted).toBe(1);
    });

    it('does not start a round while the conversation is busy or a user message is queued', async () => {
      createArmed();
      runningInSidecar.mockReturnValueOnce(true);
      settle({ reason: 'completed' });
      await vi.advanceTimersByTimeAsync(0);
      queuedInputs.mockReturnValueOnce([{ id: 'q', text: 'wait, one more thing' }]);
      settle({ reason: 'completed' });
      await vi.advanceTimersByTimeAsync(0);
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
      expect(getGoal('c1')?.roundsStarted).toBe(0);
    });

    it('never runs a disarmed goal (restored after a restart)', async () => {
      const created = createArmed();
      disarmGoal('c1', created.id, 'restart');
      settle({ reason: 'completed' });
      await vi.advanceTimersByTimeAsync(0);
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
    });

    it('disarms at once on an error that cannot succeed on a retry, and keeps the goal active', async () => {
      const created = createArmed();
      settle({ reason: 'error', error: 'bad request', messageTaken: true, upstream: { status: 400 } });
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
      expect(getGoal('c1')?.phase).toBe('active');
      expect(getGoalActivation('c1', created.id)).toMatchObject({ armed: false, disarmReason: 'run-error' });
    });

    it('retries a failed run after a minute and stays armed meanwhile', async () => {
      const created = createArmed();
      settle({ reason: 'error', error: 'overloaded', messageTaken: true, upstream: { status: 529 } });
      expect(getGoalActivation('c1', created.id)).toMatchObject({ armed: true, retry: { attempt: 1 } });
      await vi.advanceTimersByTimeAsync(59_000);
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runAgentLoopDispatched).toHaveBeenCalledTimes(1);
      expect(getGoalActivation('c1', created.id)?.retry).toBeUndefined();
      expect(getGoal('c1')?.roundsStarted).toBe(1);
    });

    it('gives up after three retries in a row, and a run that works resets the count', async () => {
      const created = createArmed();
      const fail = () => settle({ reason: 'error', error: 'overloaded', messageTaken: true });
      fail();
      await vi.advanceTimersByTimeAsync(60_000);
      appendMessages([toolTurn('read_file')]);
      settle({ reason: 'completed' }); // the retry worked → next round, count reset
      await vi.advanceTimersByTimeAsync(0);
      expect(runAgentLoopDispatched).toHaveBeenCalledTimes(2);
      for (const delay of [60_000, 300_000, 900_000]) {
        fail();
        expect(isGoalArmed('c1', created.id)).toBe(true);
        await vi.advanceTimersByTimeAsync(delay);
      }
      expect(runAgentLoopDispatched).toHaveBeenCalledTimes(5);
      fail();
      expect(getGoalActivation('c1', created.id)).toMatchObject({ armed: false, disarmReason: 'run-error' });
      expect(getGoal('c1')?.phase).toBe('active');
    });

    it('drops a waiting retry when the user pauses', async () => {
      const created = createArmed();
      settle({ reason: 'error', error: 'overloaded', messageTaken: true });
      pauseConversationGoal('c1', goalRef(getGoal('c1')!));
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
      expect(getGoalActivation('c1', created.id)?.retry).toBeUndefined();
    });

    it('launches retries through the port and sends one notice when 15-minute retries begin', async () => {
      vi.setSystemTime(1_000_000);
      const startRun = vi.fn(async () => ({ reason: 'queued' as const }));
      const notify = vi.fn();
      installRunLauncher({ startRun });
      installNotifier({ notify });
      const created = createArmed(10);

      const delays = [60_000, 300_000, 900_000, 900_000, 900_000];
      for (const [index, delay] of delays.entries()) {
        settle({ reason: 'error', messageTaken: true }, { retryPolicy: 'every15Min' });
        expect(getGoalActivation('c1', created.id)?.retry?.attempt).toBe(index + 1);
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(startRun).toHaveBeenCalledTimes(index);
        await vi.advanceTimersByTimeAsync(1);
        expect(startRun).toHaveBeenCalledTimes(index + 1);
        expect(notify).toHaveBeenCalledTimes(index >= 3 ? 1 : 0);
      }
      expect(notify).toHaveBeenCalledWith({ kind: 'retrying', conversationId: 'c1', text: expect.any(String) });
      expect(startRun).toHaveBeenCalledWith({
        conversationId: 'c1', message: expect.stringContaining('<goal_round'), hidden: true, source: 'goal',
      });
    });

    it('lets the host start a saved retry once it becomes due', async () => {
      vi.setSystemTime(1_000_000);
      const startRun = vi.fn(async () => ({ reason: 'queued' as const }));
      installRunLauncher({ startRun });
      const created = createArmed();

      settle({ reason: 'error', messageTaken: true }, { retryPolicy: 'every15Min', hostManagesRetryTimer: true });
      expect(getGoalActivation('c1', created.id)?.retry).toEqual({ attempt: 1, at: 1_060_000 });
      await startPendingGoalRetry('c1', created.id, 1, 1_060_000);
      expect(startRun).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(startRun).not.toHaveBeenCalled();
      await startPendingGoalRetry('c1', created.id, 1, 1_060_000);
      await startPendingGoalRetry('c1', created.id, 1, 1_060_000);
      expect(startRun).toHaveBeenCalledOnce();
    });

    it('starts the retry count over once the goal was paused and resumed, however it was resumed', async () => {
      const created = createArmed();
      const fail = () => settle({ reason: 'error', error: 'overloaded', messageTaken: true });
      fail();
      expect(getGoalActivation('c1', created.id)?.retry?.attempt).toBe(1);
      pauseConversationGoal('c1', goalRef(getGoal('c1')!));
      // Resumed without kickGoalDriver, as the model's manage_goal resume does.
      resumeConversationGoal('c1', goalRef(getGoal('c1')!), { by: 'model' });
      fail();
      expect(getGoalActivation('c1', created.id)?.retry?.attempt).toBe(1);
    });

    it('does not count the wait before a retry as working time', async () => {
      vi.setSystemTime(1_000_000);
      const created = createArmed();
      vi.setSystemTime(1_010_000);
      settle({ reason: 'error', error: 'overloaded', messageTaken: true });
      expect(getGoal('c1')?.elapsedMs).toBe(10_000);
      expect(getGoalActivation('c1', created.id)?.armedAt).toBeUndefined();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runAgentLoopDispatched).toHaveBeenCalledTimes(1);
      expect(getGoal('c1')?.elapsedMs).toBe(10_000);
      await vi.advanceTimersByTimeAsync(4_000);
      pauseConversationGoal('c1', goalRef(getGoal('c1')!));
      expect(getGoal('c1')?.elapsedMs).toBe(14_000);
    });

    it('lets a message from the user take over from a waiting retry', async () => {
      createArmed();
      settle({ reason: 'error', error: 'overloaded', messageTaken: true });
      appendMessages([toolTurn('read_file')]);
      settle({ reason: 'completed' }); // the user's own run settled
      await vi.advanceTimersByTimeAsync(0);
      expect(runAgentLoopDispatched).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(runAgentLoopDispatched).toHaveBeenCalledTimes(1);
    });

    it('pauses when the user stops the run', () => {
      createArmed();
      settle({ reason: 'aborted' });
      expect(getGoal('c1')?.phase).toBe('paused');
      expect(notifyGoalBlocked).not.toHaveBeenCalled();
    });

    it('lets a goal the person resumed run on when the round their pause stopped ends after the resume', async () => {
      createArmed();
      settle({ reason: 'completed' });
      await vi.advanceTimersByTimeAsync(0);
      expect(runAgentLoopDispatched).toHaveBeenCalledTimes(1);
      const stoppedRound = goalRef(getGoal('c1')!);
      // The stopped round is still ending in the sidecar when the person resumes.
      runningInSidecar.mockReturnValue(true);
      expect(applyGoalCommand('c1', { kind: 'pause' }).ok).toBe(true);
      expect(applyGoalCommand('c1', { kind: 'resume' }).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(runAgentLoopDispatched).toHaveBeenCalledTimes(1);

      runningInSidecar.mockReturnValue(false);
      handleDispatchSettled('c1', { reason: 'aborted' }, { startedUnder: stoppedRound });
      await vi.advanceTimersByTimeAsync(0);
      expect(getGoal('c1')).toMatchObject({ phase: 'active', roundsStarted: 2 });
      expect(isGoalArmed('c1', getGoal('c1')!.id)).toBe(true);
      expect(runAgentLoopDispatched).toHaveBeenCalledTimes(2);
    });

    it('lets a goal set after the person cleared one stay active when the round their pause stopped ends after it', async () => {
      const first = createArmed();
      settle({ reason: 'completed' });
      await vi.advanceTimersByTimeAsync(0);
      const stoppedRound = goalRef(getGoal('c1')!);
      runningInSidecar.mockReturnValue(true);
      expect(applyGoalCommand('c1', { kind: 'pause' }).ok).toBe(true);
      expect(applyGoalCommand('c1', { kind: 'clear' }).ok).toBe(true);
      expect(createGoalFromCommand('c1', 'summarize every contract').ok).toBe(true);
      const next = getGoal('c1')!;
      expect(next.id).not.toBe(first.id);

      runningInSidecar.mockReturnValue(false);
      handleDispatchSettled('c1', { reason: 'aborted' }, { startedUnder: stoppedRound });
      expect(getGoal('c1')).toMatchObject({ id: next.id, phase: 'active' });
      expect(isGoalArmed('c1', next.id)).toBe(true);
    });

    it('still pauses the goal when the person stops a round of the goal as it is armed', () => {
      createArmed();
      runningInSidecar.mockReturnValue(true);
      expect(applyGoalCommand('c1', { kind: 'pause' }).ok).toBe(true);
      expect(applyGoalCommand('c1', { kind: 'resume' }).ok).toBe(true);
      const resumedRound = goalRef(getGoal('c1')!);
      runningInSidecar.mockReturnValue(false);
      handleDispatchSettled('c1', { reason: 'aborted' }, { startedUnder: resumedRound });
      expect(getGoal('c1')?.phase).toBe('paused');
    });

    it('records each round and blocks after two idle rounds in a row', async () => {
      createArmed();
      settle({ reason: 'completed' }); // the creating run settles → round 1
      await vi.advanceTimersByTimeAsync(0);
      appendMessages([textTurn]);
      settle({ reason: 'completed' }); // round 1 idle → round 2
      await vi.advanceTimersByTimeAsync(0);
      expect(getGoal('c1')?.consecutiveIdleRounds).toBe(1);
      appendMessages([textTurn]);
      settle({ reason: 'completed' }); // round 2 idle → blocked
      await vi.advanceTimersByTimeAsync(0);
      expect(runAgentLoopDispatched).toHaveBeenCalledTimes(2);
      expect(getGoal('c1')).toMatchObject({ phase: 'blocked', blockedReason: { code: 'no-progress' } });
      expect(isGoalArmed('c1', getGoal('c1')?.id)).toBe(false);
      // The held-back round notices are replaced by one "goal stopped" notice.
      expect(notifyGoalBlocked).toHaveBeenCalledTimes(1);
      expect(notifyGoalBlocked).toHaveBeenCalledWith(expect.stringContaining('extract every contract'), 'c1');
    });

    it('treats the loop\'s no-progress guard as an idle round even when tools were called', async () => {
      createArmed();
      settle({ reason: 'completed' });
      await vi.advanceTimersByTimeAsync(0);
      appendMessages([toolTurn('read_file')]);
      settle({ reason: 'no_progress' });
      expect(getGoal('c1')?.consecutiveIdleRounds).toBe(1);
    });

    it('blocks when the round budget is spent', async () => {
      createArmed(1);
      settle({ reason: 'completed' });
      await vi.advanceTimersByTimeAsync(0);
      appendMessages([toolTurn('write_file')]);
      settle({ reason: 'completed' });
      expect(getGoal('c1')).toMatchObject({ phase: 'blocked', blockedReason: { code: 'round-limit' } });
    });

    it('accumulates team hand-offs across rounds and stops at the goal-wide cap', async () => {
      seed({ teamId: 'team-1' });
      createArmed(50);
      settle({ reason: 'completed' });
      await vi.advanceTimersByTimeAsync(0);
      const bigBatch = toolTurn('run_agent_batch', { tasks: Array.from({ length: GOAL_TEAM_MAX_DISPATCHES }, () => ({})) });
      appendMessages([bigBatch]);
      settle({ reason: 'completed' });
      expect(getGoal('c1')).toMatchObject({ phase: 'blocked', blockedReason: { code: 'team-dispatch-limit' } });
    });

    it('stops quietly once the model completed the goal', async () => {
      createArmed();
      const current = getGoal('c1')!;
      useChatStore.getState().setConversationGoal('c1', { ...current, phase: 'complete', revision: current.revision + 1 });
      settle({ reason: 'completed' });
      await vi.advanceTimersByTimeAsync(0);
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
    });

    it('disarms when the round dispatch itself throws', async () => {
      const created = createArmed();
      runAgentLoopDispatched.mockRejectedValueOnce(new Error('sidecar down'));
      kickGoalDriver('c1');
      await vi.advanceTimersByTimeAsync(0);
      expect(getGoalActivation('c1', created.id)).toMatchObject({ armed: false, disarmReason: 'run-error' });
      expect(getGoal('c1')?.phase).toBe('active');
    });
  });

  describe('installGoalDriver', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      resetGoalDriverForTest();
    });
    afterEach(() => uninstallGoalDriver());

    it('registers on the dispatch-settled seam exactly once', () => {
      installGoalDriver();
      installGoalDriver();
      expect(onDispatchSettled).toHaveBeenCalledTimes(1);
      expect(onDispatchSettled).toHaveBeenCalledWith(settleGoalOfDispatch);
    });

    it('hands the driver the goal the settled run started under', () => {
      vi.useFakeTimers();
      resetGoalActivationsForTest();
      installDesktopGoalPorts();
      seed();
      try {
        const result = createConversationGoal('c1', { objective: 'extract every contract', maxRounds: 5, by: 'person' });
        if (!result.ok) throw new Error(result.error);
        settleGoalOfDispatch('c1', { reason: 'aborted' }, { startedUnder: goalRef(result.goal) });
        expect(getGoal('c1')?.phase).toBe('paused');
      } finally { vi.useRealTimers(); }
    });
  });
});
