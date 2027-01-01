// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { act, cleanup, fireEvent, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps, ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const kickGoalDriver = vi.fn();
vi.mock('@/core/goal/goalDriver', () => ({ kickGoalDriver: (id: string) => kickGoalDriver(id) }));

const iconButtonRenders = vi.hoisted(() => vi.fn());

// Counts renders of the bar's icon buttons, each of which mounts a tooltip.
vi.mock('@/components/ds/button', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ds/button')>();
  return {
    ...actual,
    IconButton: (props: ComponentProps<typeof actual.IconButton>) => {
      iconButtonRenders();
      return actual.IconButton(props);
    },
  };
});

import { DesignSystemProvider } from '@/components/ds/provider';
import { format, getI18n, getLanguageSetting, initLanguage } from '@/i18n';
import { RpcErrorCode } from '@abu/protocol';
import { CloudRpcError } from '@/core/cloud/client';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { cloudConnection } from '@/core/cloud/connection';
import { fakeRequests } from '@/test/cloudRequests';
import type { Conversation, Message } from '@/types';
import { disarmGoal, isGoalArmed, resetGoalActivationsForTest, setGoalRetry } from '@/core/goal/goalActivation';
import { createConversationGoal, getGoal } from '@/core/goal/goalService';
import { installDesktopGoalPorts } from '@/core/goal/desktopPorts';
import type { GoalState } from '@/core/goal/goalTypes';
import { passSettleInterval } from '@/test/dsWindows';
import GoalBar from './GoalBar';
import GoalRoundMarker from './GoalRoundMarker';

const render = (ui: ReactElement) => renderBare(ui, { wrapper: DesignSystemProvider });

// Stands in for ChatView re-rendering on every streamed token: `tick` changes, the bar's props do not.
function Host({ tick, children }: { tick: number; children: ReactNode }) {
  return <DesignSystemProvider><span data-tick={tick} />{children}</DesignSystemProvider>;
}

function seed(over: Partial<Conversation> = {}): void {
  useChatStore.setState({
    conversations: { c1: { id: 'c1', title: 't', createdAt: 1, updatedAt: 1, status: 'completed', messages: [], ...over } },
    conversationIndex: { c1: { id: 'c1', title: 't', createdAt: 1, updatedAt: 1, messageCount: 0 } },
  } as never);
}

function createGoal(objective = 'Extract every contract into summary.xlsx'): GoalState {
  const result = createConversationGoal('c1', { objective, maxRounds: 10, by: 'person' });
  if (!result.ok) throw new Error(result.error);
  return result.goal;
}

function setGoal(patch: Partial<GoalState>): void {
  const goal = getGoal('c1')!;
  act(() => useChatStore.getState().setConversationGoal('c1', { ...goal, revision: goal.revision + 1, ...patch }));
}

describe('GoalBar', () => {
  let previousLanguage: ReturnType<typeof getLanguageSetting>;

  beforeEach(() => {
    installDesktopGoalPorts();
    previousLanguage = getLanguageSetting();
    initLanguage('en-US');
    vi.clearAllMocks();
    resetGoalActivationsForTest();
    seed();
  });

  afterEach(() => {
    cleanup();
    initLanguage(previousLanguage);
  });

  describe('render', () => {
    it('renders nothing without a goal', () => {
      const { container } = render(<GoalBar conversationId="c1" />);
      expect(container).toBeEmptyDOMElement();
    });

    it('is one row while armed: status word, objective and icon controls, with no round count', () => {
      createGoal();
      setGoal({ roundsStarted: 3 });
      render(<GoalBar conversationId="c1" />);
      expect(screen.getByTestId('goal-bar')).toHaveTextContent(/^Ongoing goalExtract every contract into summary\.xlsx$/);
      expect(screen.getByRole('button', { name: 'Pause goal' })).toHaveTextContent('');
      expect(screen.queryByRole('button', { name: 'Resume goal' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Edit goal' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Clear goal' })).toBeInTheDocument();
    });

    it('counts the working time up while armed', () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000_000);
        createGoal();
        setGoal({ elapsedMs: 60_000 });
        render(<GoalBar conversationId="c1" />);
        act(() => { vi.advanceTimersByTime(5_000); });
        expect(screen.getByTestId('goal-bar-aside')).toHaveTextContent(/^1m 5s$/);
      } finally {
        vi.useRealTimers();
      }
    });

    it('shows a goal stopped by a restart or by the user as paused, and offers resume', () => {
      const goal = createGoal();
      act(() => disarmGoal('c1', goal.id, 'restart'));
      render(<GoalBar conversationId="c1" />);
      expect(screen.getByTestId('goal-bar-status')).toHaveTextContent('Paused goal');
      expect(screen.getByRole('button', { name: 'Resume goal' })).toBeInTheDocument();
      expect(screen.queryByTestId('goal-bar-aside')).not.toBeInTheDocument();
      act(() => disarmGoal('c1', goal.id, 'user-stop'));
      expect(screen.getByTestId('goal-bar-status')).toHaveTextContent('Paused goal');
    });

    it('shows a failed run beside the resume action of a paused goal', () => {
      const goal = createGoal();
      act(() => disarmGoal('c1', goal.id, 'run-error'));
      render(<GoalBar conversationId="c1" />);
      expect(screen.getByTestId('goal-bar-status')).toHaveTextContent('Paused goal');
      expect(screen.getByText('Extract every contract into summary.xlsx')).toHaveAttribute('title', 'Paused after a run failed');
      expect(screen.getByText('Paused after a run failed')).toBeVisible();
      const resume = screen.getByRole('button', { name: 'Resume goal' });
      expect(resume).toHaveTextContent('Resume goal');
      fireEvent.click(resume);
      expect(screen.getByRole('button', { name: 'Pause goal' })).toBeVisible();
    });

    it('says when a failed run is retried', () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000_000);
        const goal = createGoal();
        act(() => setGoalRetry('c1', goal.id, { attempt: 2, at: 1_000_000 + 5 * 60_000 }));
        render(<GoalBar conversationId="c1" />);
        expect(screen.getByTestId('goal-bar-status')).toHaveTextContent('Ongoing goal');
        expect(screen.getByTestId('goal-bar-aside')).toHaveTextContent('A run failed, retrying in 5 min');
        expect(screen.getByRole('button', { name: 'Pause goal' })).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it('shows the reason and a labelled resume button at the automatic work limit', () => {
      createGoal();
      setGoal({ phase: 'blocked', roundsStarted: 10, blockedReason: { code: 'round-limit', message: '' } });
      render(<GoalBar conversationId="c1" />);
      expect(screen.getByTestId('goal-bar-status')).toHaveTextContent('Blocked goal');
      expect(screen.getByText('Extract every contract into summary.xlsx')).toHaveAttribute('title', 'Worked for a long time, stopped for now');
      expect(screen.getByText('Worked for a long time, stopped for now')).toBeVisible();
      expect(screen.getByRole('button', { name: 'Resume goal' })).toHaveTextContent('Resume goal');
    });

    it('gives the model\'s own reason as the hover detail of a blocked goal', () => {
      createGoal();
      setGoal({ phase: 'blocked', blockedReason: { code: 'model-reported', message: 'Needs the VPN password' } });
      render(<GoalBar conversationId="c1" />);
      expect(screen.getByText('Extract every contract into summary.xlsx')).toHaveAttribute('title', 'Needs the VPN password');
      expect(screen.getByText('Needs the VPN password')).toBeVisible();
    });

    it('goes away once the goal is complete', () => {
      createGoal();
      const { container } = render(<GoalBar conversationId="c1" />);
      expect(screen.getByTestId('goal-bar')).toBeInTheDocument();
      setGoal({ phase: 'complete', elapsedMs: 5 * 60_000, completion: { summary: 'All 300 contracts extracted', evidence: ['summary.xlsx has 300 rows'] } });
      expect(container).toBeEmptyDOMElement();
    });
  });

  describe('actions', () => {
    it('pause disarms; resume re-arms and kicks the driver', async () => {
      const goal = createGoal();
      render(<GoalBar conversationId="c1" />);
      await userEvent.click(screen.getByRole('button', { name: /Pause/ }));
      expect(getGoal('c1')?.phase).toBe('paused');
      expect(isGoalArmed('c1', goal.id)).toBe(false);
      await userEvent.click(screen.getByRole('button', { name: /Resume/ }));
      expect(getGoal('c1')?.phase).toBe('active');
      expect(isGoalArmed('c1', goal.id)).toBe(true);
      expect(kickGoalDriver).toHaveBeenCalledWith('c1');
    });

    it('edits the objective inline', async () => {
      createGoal();
      render(<GoalBar conversationId="c1" />);
      await userEvent.click(screen.getByRole('button', { name: 'Edit goal' }));
      const input = screen.getByRole('textbox');
      await userEvent.clear(input);
      await userEvent.type(input, 'Only the 2025 contracts{Enter}');
      expect(getGoal('c1')?.objective).toBe('Only the 2025 contracts');
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      // The Enter that saved does not also press the edit button the focus returned to.
      expect(screen.getByRole('button', { name: 'Edit goal' })).toHaveFocus();
    });

    it('asks before clearing', async () => {
      createGoal();
      render(<GoalBar conversationId="c1" />);
      await userEvent.click(screen.getByRole('button', { name: 'Clear goal' }));
      expect(getGoal('c1')).toBeDefined();
      expect(screen.getByText('Clear this goal?')).toBeInTheDocument();
      const question = screen.getByRole('alertdialog', { name: 'Clear this goal?' });
      // A question takes no pointer press for a moment after it appears: it has been read.
      passSettleInterval();
      // The question says which goal it is about.
      expect(question).toHaveTextContent('Extract every contract into summary.xlsx');
      await userEvent.click(within(question).getByRole('button', { name: 'Clear goal' }));
      await waitFor(() => expect(getGoal('c1')).toBeUndefined());
    });

    it('keeps the goal when the clearing question is cancelled', async () => {
      const goal = createGoal();
      render(<GoalBar conversationId="c1" />);
      await userEvent.click(screen.getByRole('button', { name: 'Clear goal' }));
      const question = screen.getByRole('alertdialog', { name: 'Clear this goal?' });
      // A question takes no pointer press for a moment after it appears: it has been read.
      passSettleInterval();
      await userEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
      expect(getGoal('c1')?.id).toBe(goal.id);
    });

    it('leaves a goal that was set while the clearing question was open', async () => {
      createGoal();
      render(<GoalBar conversationId="c1" />);
      await userEvent.click(screen.getByRole('button', { name: 'Clear goal' }));
      const question = screen.getByRole('alertdialog', { name: 'Clear this goal?' });
      // A question takes no pointer press for a moment after it appears: it has been read.
      passSettleInterval();
      setGoal({ id: 'goal-set-later', objective: 'Another objective' });

      await userEvent.click(within(question).getByRole('button', { name: 'Clear goal' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

      expect(getGoal('c1')).toMatchObject({ id: 'goal-set-later', objective: 'Another objective' });
    });

    it('clears nothing when the answer comes after the bar has left the page', async () => {
      const goal = createGoal();
      const { rerender } = renderBare(<Host tick={0}><GoalBar conversationId="c1" /></Host>);
      await userEvent.click(screen.getByRole('button', { name: 'Clear goal' }));
      const question = screen.getByRole('alertdialog', { name: 'Clear this goal?' });
      // A question takes no pointer press for a moment after it appears: it has been read.
      passSettleInterval();
      rerender(<Host tick={1}>{null}</Host>);

      await userEvent.click(within(question).getByRole('button', { name: 'Clear goal' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

      expect(getGoal('c1')?.id).toBe(goal.id);
    });
  });

  describe('presentation', () => {
    it('lets the spinner carry the status word while a round runs', () => {
      seed({ status: 'running' });
      createGoal();
      render(<GoalBar conversationId="c1" />);
      expect(within(screen.getByTestId('goal-bar-status')).getByRole('status')).toHaveTextContent(/^Ongoing goal$/);
      expect(screen.getByTestId('goal-bar-status')).toHaveTextContent(/^Ongoing goal$/);
    });

    it('keeps the focus on the pause / resume button after a press', async () => {
      createGoal();
      render(<GoalBar conversationId="c1" />);
      const toggle = screen.getByRole('button', { name: 'Pause goal' });
      await userEvent.click(toggle);
      expect(screen.getByRole('button', { name: 'Resume goal' })).toBe(toggle);
      expect(toggle).toHaveFocus();
    });

    it('returns the focus to the edit button when the inline edit closes', async () => {
      createGoal();
      render(<GoalBar conversationId="c1" />);
      await userEvent.click(screen.getByRole('button', { name: 'Edit goal' }));
      expect(screen.getByRole('textbox', { name: 'Edit goal' })).toHaveFocus();
      await userEvent.keyboard('{Escape}');
      expect(screen.getByRole('button', { name: 'Edit goal' })).toHaveFocus();

      await userEvent.click(screen.getByRole('button', { name: 'Edit goal' }));
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(screen.getByRole('button', { name: 'Edit goal' })).toHaveFocus();
    });

    it('does not re-render its buttons when only the chat view re-renders', () => {
      createGoal();
      const { rerender } = renderBare(<Host tick={0}><GoalBar conversationId="c1" /></Host>);
      const initial = iconButtonRenders.mock.calls.length;
      expect(initial).toBeGreaterThan(0);
      rerender(<Host tick={1}><GoalBar conversationId="c1" /></Host>);
      rerender(<Host tick={2}><GoalBar conversationId="c1" /></Host>);
      expect(iconButtonRenders).toHaveBeenCalledTimes(initial);
    });
  });

  describe('a conversation handed to the cloud', () => {
    let call: ReturnType<typeof fakeRequests>['call'];
    let on: ReturnType<typeof fakeRequests>['on'];
    let host: Mock<(action: string, request?: { operations?: unknown[] }) => Promise<{ ok: true; value: unknown }>>;
    const LINE = { serverId: 's', deviceId: 'd', dataEpoch: 'epoch-1' };
    const opened = () => host.mock.calls.filter(([action]) => action === 'operations.open').flatMap(([, request]) => request!.operations!);
    beforeEach(() => {
      const snapshot = {
        status: 'connected', revision: 1, dataEpoch: 'epoch-1',
        server: { serverId: 's', deviceId: 'd', serverName: 'S', serverEndpointId: 'ep' },
      } as const;
      vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue(snapshot);
      ({ call, on } = fakeRequests());
      host = vi.fn(async (action: string) => ({ ok: true as const, value: action === 'operations.list' ? [] : null }));
      vi.stubGlobal('__ABU_SHELL__', { cloud: host });
      useCloudTaskStore.getState().setConversations([
        { id: 'c1', title: 't', location: 'cloud', locationCurrent: true, status: 'running', updatedAt: 1, contentRevision: 1 },
      ], snapshot, [], 'epoch-1');
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      useCloudTaskStore.setState({ goals: {}, conversations: {}, asking: {}, listedUnder: undefined });
    });

    it('shows the cloud goal in place of the one the conversation had here, and asks once to pause it', async () => {
      // The goal as it was when the conversation left this computer.
      const left = createGoal('Goal as it left');
      seed({ readOnly: true, goal: left });
      const cloud = {
        state: { ...left, revision: left.revision + 3, objective: 'Goal the cloud works on', roundsStarted: 4 },
        activation: { goalId: left.id, armed: true, armedAt: 1 },
      };
      useCloudTaskStore.setState({ goals: { c1: cloud } });
      render(<GoalBar conversationId="c1" />);
      expect(screen.getByTestId('goal-bar')).toHaveTextContent('Goal the cloud works on');

      await userEvent.click(screen.getByRole('button', { name: 'Pause goal' }));
      expect(opened()).toMatchObject([
        { kind: 'pause', method: 'goals.pause', line: LINE, params: { conversationId: 'c1', goalId: left.id, expectNow: true } },
      ]);

      // The record waits for its answer.
      act(() => useCloudTaskStore.setState({ asking: { c1: [{ opId: 'pause-1', kind: 'pause', line: LINE }] } }));
      const pause = screen.getByRole('button', { name: 'Pause goal' });
      expect(pause).toHaveAttribute('aria-disabled', 'true');
      await userEvent.click(pause, { pointerEventsCheck: 0 });
      expect(opened()).toHaveLength(1);

      act(() => useCloudTaskStore.setState({ asking: {}, goals: { c1: {
        state: { ...cloud.state, revision: cloud.state.revision + 1, phase: 'paused' }, activation: { goalId: left.id, armed: false },
      } } }));
      expect(screen.getByTestId('goal-bar-status')).toHaveTextContent('Paused goal');
      expect(getGoal('c1')).toEqual(left);
    });

    it.each([
      ['connected', { revision: 2, dataEpoch: 'epoch-2' }, 'connecting'],
      ['offline', { revision: 2 }, 'serverOffline'],
    ] as const)('changes nothing, and says why, until this connection has read the conversation (%s)', async (status, more, reason) => {
      const goal = createGoal('Goal before the restore');
      seed({ readOnly: true, goal });
      useCloudTaskStore.getState().applyGoal('c1', { state: goal, activation: { goalId: goal.id, armed: true, armedAt: 1 } });
      vi.mocked(cloudConnection.getSnapshot).mockReturnValue({ ...cloudConnection.getSnapshot(), ...more, status } as never);
      render(<GoalBar conversationId="c1" />);

      for (const name of ['Pause goal', 'Edit goal', 'Clear goal']) {
        const button = screen.getByRole('button', { name });
        expect(button).toHaveAttribute('aria-disabled', 'true');
        expect(button.closest('[title]')).toHaveAttribute('title', getI18n().cloud[reason]);
        await userEvent.click(button, { pointerEventsCheck: 0 });
      }
      expect(opened()).toEqual([]);
      expect(on).not.toHaveBeenCalled();
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    });

    it.each([RpcErrorCode.alreadyHandled, RpcErrorCode.notFound, RpcErrorCode.internalError])('shows a cloud refusal (%s) inline and keeps the draft', async (code) => {
      vi.useFakeTimers();
      vi.setSystemTime(1_796_860_800_000);
      try {
        const goal = createGoal('Cloud goal');
        seed({ readOnly: true, goal });
        useCloudTaskStore.getState().applyGoal('c1', { state: goal, activation: null });
        call.mockRejectedValue(new CloudRpcError(code, 'RPC detail'));
        render(<GoalBar conversationId="c1" />);
        fireEvent.click(screen.getByRole('button', { name: 'Edit goal' }));
        const input = screen.getByRole('textbox', { name: 'Edit goal' });
        fireEvent.change(input, { target: { value: 'Keep this draft' } });
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
        expect(input).toHaveValue('Keep this draft');
        const t = getI18n();
        const reason = code === RpcErrorCode.alreadyHandled ? t.cloudRun.localDispatchUnavailable
          : code === RpcErrorCode.notFound ? t.chat.recordUnreadable : t.errorBoundary.appError;
        expect(screen.getByRole('alert')).toHaveTextContent(format(t.chat.goal.editSaveFailed, { reason }));
        expect(useCloudTaskStore.getState().goals.c1?.state).toEqual(goal);
      } finally { vi.useRealTimers(); }
    });

    it('keeps the editor open with the typed draft and shows an InlineMessage when saving a cloud goal edit fails', async () => {
      const left = createGoal('Goal on cloud');
      seed({ readOnly: true, goal: left });
      const cloud = {
        state: { ...left, objective: 'Goal on cloud' },
        activation: { goalId: left.id, armed: true, armedAt: 1 },
      };
      useCloudTaskStore.setState({ goals: { c1: cloud } });
      call.mockImplementation((async (method: string) => {
        if (method === 'goals.edit') return { ok: false, error: 'stale-revision' };
        throw new Error(`unexpected ${method}`);
      }) as never);
      render(<GoalBar conversationId="c1" />);

      await userEvent.click(screen.getByRole('button', { name: 'Edit goal' }));
      const input = screen.getByRole('textbox', { name: 'Edit goal' });
      await userEvent.clear(input);
      await userEvent.type(input, 'Unsaved edited objective');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
      expect(screen.getByRole('textbox', { name: 'Edit goal' })).toHaveValue('Unsaved edited objective');
      expect(on.mock.calls).toEqual([[LINE]]);
    });
  });
});

describe('GoalRoundMarker', () => {
  afterEach(() => cleanup());

  it('marks where the app continued the goal, with the time and no round number, and renders nothing for an ordinary message', () => {
    const timestamp = new Date(2026, 9, 5, 14, 32).getTime();
    const round: Message = {
      id: 'm', role: 'user', content: '<goal_round/>', timestamp, isSystem: true,
      goalRound: { goalId: 'g1', revision: 2, round: 7 },
    };
    render(<GoalRoundMarker message={round} />);
    const marker = screen.getByTestId('goal-round-marker');
    expect(marker).toHaveTextContent('Continuing the goal');
    expect(marker).toHaveTextContent(/32/);
    expect(marker).not.toHaveTextContent(/7|round/i);
    cleanup();
    const { container } = render(<GoalRoundMarker message={{ ...round, goalRound: undefined }} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('says when the round was stopped or failed, since it replaces the bubble that would', () => {
    const round: Message = {
      id: 'm', role: 'user', content: '<goal_round/>', timestamp: 1, isSystem: true,
      goalRound: { goalId: 'g1', revision: 2, round: 1 },
    };
    render(<GoalRoundMarker message={{ ...round, runState: 'completed' }} />);
    expect(screen.queryByTestId('goal-round-outcome')).not.toBeInTheDocument();
    cleanup();
    render(<GoalRoundMarker message={{ ...round, runState: 'interrupted' }} />);
    expect(screen.getByTestId('goal-round-outcome')).toHaveTextContent('stopped');
    cleanup();
    render(<GoalRoundMarker message={{ ...round, runState: 'connection-failed' }} />);
    expect(screen.getByTestId('goal-round-outcome')).toHaveTextContent('failed');
  });
});
