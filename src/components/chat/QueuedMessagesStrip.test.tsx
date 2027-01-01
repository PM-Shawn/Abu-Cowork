// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
/**
 * Queued follow-ups render as light-gray pills at the composer's top-right
 * edge, each cancellable. They are not transcript turns until the current
 * task has reached a terminal state.
 */
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { render as renderBare, screen, cleanup, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps, ReactElement, ReactNode } from 'react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { TextArea } from '@/components/ds/text-area';
import QueuedMessagesStrip from './QueuedMessagesStrip';
import { AgentLoopDispatchError } from '@/core/agent/agentLoopDispatchError';
import type { ImageEditRequest } from '@/types/media';
import { setQueueOriginReader } from '@/core/agent/queuedInputOrigin';
import {
  enqueueUserInput,
  clearInputQueue,
  getQueuedInputs,
  isSteeringInput,
  pauseUserInputQueue,
  restoreDequeuedUserInput,
  takeSteeringInputsNow,
  beginSteeringRun,
  endSteeringRun,
  isUserInputQueuePaused,
  requeueUserInput,
  updateQueuedInput,
} from '@/core/agent/userInputQueue';
import { useChatStore } from '@/stores/chatStore';
import {
  clearAllComposerDrafts, getComposerDraftKey, getComposerDraftScopeForEnterpriseMode, readComposerDraft, updateComposerDraft,
} from '@/stores/composerDraftStore';
import { useEnterpriseStore } from '@/stores/enterpriseStore';
import type { WaitingRow } from '@/core/cloud/copyMerge';
import { savePausedInputs } from '@/core/cloud/opRunner';
import type { CloudCopy } from '@/stores/cloudTaskStore';
import zhCN from '@/i18n/locales/zh-CN';
import { LINE } from '@/test/cloudOperations';
import { operationDesk } from '@/test/operationDesk';

const zhCNStrip = zhCN.queueStrip;

const runAgentLoopDispatchedMock = vi.fn().mockResolvedValue({ reason: 'completed' });

vi.mock('@/core/agent/agentLoopRunner', () => ({
  runAgentLoopDispatched: (...args: unknown[]) => runAgentLoopDispatchedMock(...args),
}));

// The strip's real zh-CN strings, so a label or title asserted below is the one the user sees.
vi.mock('@/i18n', async () => {
  const { default: zhCN } = await vi.importActual<typeof import('@/i18n/locales/zh-CN')>('@/i18n/locales/zh-CN');
  const { format } = await vi.importActual<typeof import('@/i18n')>('@/i18n');
  return { format, getI18n: () => zhCN, useI18n: () => ({ t: zhCN, locale: 'zh-CN' }) };
});

const iconButtonRenders = vi.hoisted(() => vi.fn());

// Counts renders of the pills' only floating-layer control (the cancel button's tooltip).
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

const render = (ui: ReactElement) => renderBare(ui, { wrapper: DesignSystemProvider });

// Stands in for ChatView re-rendering on every streamed token: `tick` changes, the strip's props do not.
function Host({ tick, children }: { tick: number; children: ReactNode }) {
  return <DesignSystemProvider><span data-tick={tick} />{children}</DesignSystemProvider>;
}

const CONV = 'conv-strip';

describe('QueuedMessagesStrip', () => {
  beforeEach(() => {
    clearInputQueue(CONV);
    runAgentLoopDispatchedMock.mockClear();
  });
  afterEach(() => {
    cleanup();
    clearInputQueue(CONV);
  });

  it('renders nothing when the queue is empty', () => {
    const { container } = render(<QueuedMessagesStrip conversationId={CONV} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('keeps paused cloud messages offline and resumes in order without local dispatch', async () => {
    const user = userEvent.setup();
    const rows = ['first', 'second'].map((id): WaitingRow => ({ id, text: id, timestamp: 1, paused: true, actions: [] }));
    const resume = vi.fn().mockResolvedValue(undefined);
    const view = render(<QueuedMessagesStrip conversationId={CONV} localReadOnly onResumeCloud={resume} remote={rows} offline />);
    expect(screen.getByText('继续队列')).toHaveAttribute('aria-disabled', 'true');
    view.rerender(<QueuedMessagesStrip conversationId={CONV} localReadOnly onResumeCloud={resume} remote={rows} />);
    await user.click(screen.getByText('继续队列'));
    expect(resume).toHaveBeenCalledWith(rows);
    expect(runAgentLoopDispatchedMock).not.toHaveBeenCalled();
  });

  it.each(['deviceId', 'serverId', 'conversationId', 'dataEpoch'])('isolates stopped inputs across a change of %s', key => {
    const cloudOrigin = { deviceId: 'd', serverId: 's', conversationId: 'r', dataEpoch: 'e' };
    restoreDequeuedUserInput(CONV, { id: 'first', text: 'private', timestamp: 1, cloudOrigin });
    const view = render(<QueuedMessagesStrip conversationId={CONV} cloudOrigin={{ ...cloudOrigin, [key]: 'other' }}
      localReadOnly onResumeCloud={vi.fn()} />);
    expect(screen.queryByText('private')).toBeNull();
    expect(screen.queryByText('继续队列')).toBeNull();
    view.rerender(<QueuedMessagesStrip conversationId={CONV} />);
    expect(screen.getByText('private')).toBeVisible();
    expect(screen.queryByText('继续队列')).toBeNull();
    expect(screen.getByRole('button', { name: '取消排队' })).toBeEnabled();
  });

  it.each([{ teamConfirmationRetryId: 'retry' }, { continuesTeamTask: true }, { imageEditRequest: { id: 'edit' } as ImageEditRequest }])(
    'retains a desktop-only input on cloud resume (%o)', async extra => {
      const item = { id: 'first', text: 'private', timestamp: 1, ...extra };
      restoreDequeuedUserInput(CONV, item);
      const resume = vi.fn().mockResolvedValue(true);
      render(<QueuedMessagesStrip conversationId={CONV} localReadOnly onResumeCloud={resume} />);
      const button = screen.queryByText('继续队列');
      if (button) await act(async () => button.click());
      expect(resume).not.toHaveBeenCalled();
      expect(getQueuedInputs(CONV)).toEqual([item]);
    });

  it('asks before resuming an uncertain server input', async () => {
    const item: WaitingRow = { id: 'q', text: 'private', timestamp: 1, paused: true, mayHaveRun: true, actions: [] };
    const resume = vi.fn().mockResolvedValue(true);
    render(<QueuedMessagesStrip conversationId={CONV} localReadOnly onResumeCloud={resume} remote={[item]} />);
    expect(screen.getByText('这条可能已经执行过，结果没有写进对话。')).toBeVisible();
    await act(async () => screen.getByText('继续队列').click());
    expect(resume).not.toHaveBeenCalled();
    await act(async () => screen.getByRole('button', { name: '再做一次' }).click());
    expect(resume).toHaveBeenCalledWith([item]);
  });

  it('says that the cloud did not run the first waiting message, and why', () => {
    const item: WaitingRow = { id: 'q', text: 'private', timestamp: 1, paused: true, actions: [] };
    const { rerender } = render(<QueuedMessagesStrip conversationId={CONV} localReadOnly onResumeCloud={vi.fn()} remote={[item]} failed failureReason="磁盘空间不足" />);
    expect(screen.getByText('云端没有执行这条消息，队列已暂停')).toBeVisible();
    expect(screen.getByText('磁盘空间不足')).toBeVisible();
    rerender(<QueuedMessagesStrip conversationId={CONV} localReadOnly onResumeCloud={vi.fn()} remote={[item]} />);
    expect(screen.getByText(zhCNStrip.paused)).toBeVisible();
    expect(screen.queryByText('磁盘空间不足')).toBeNull();
  });

  it('renders a pill per queued message', () => {
    enqueueUserInput(CONV, '数完说你好');
    enqueueUserInput(CONV, '再说声晚安');
    render(<QueuedMessagesStrip conversationId={CONV} />);
    expect(screen.getByText('数完说你好')).toBeInTheDocument();
    expect(screen.getByText('再说声晚安')).toBeInTheDocument();
  });

  it('names the files of a waiting message, in the cloud as well', () => {
    enqueueUserInput(CONV, '[Attachment: `/work/数字.pdf`]\n\n核对数字');
    const { rerender } = render(<QueuedMessagesStrip conversationId={CONV} />);
    expect(screen.getByText('数字.pdf 核对数字')).toBeInTheDocument();
    clearInputQueue(CONV);
    const item: WaitingRow = { id: 'q', text: '[Attachment: `/workspace/.abu-attachments/q/报表.xlsx`]\n\n看看', timestamp: 1, paused: true, actions: [] };
    rerender(<QueuedMessagesStrip conversationId={CONV} localReadOnly remote={[item]} />);
    expect(screen.getByText('报表.xlsx 看看')).toBeInTheDocument();
  });

  describe('a message of this computer put back', () => {
    const key = getComposerDraftKey(CONV, getComposerDraftScopeForEnterpriseMode(useEnterpriseStore.getState().mode));
    beforeEach(() => {
      enqueueUserInput(CONV, '[Attachment: `/work/数字.pdf`]\n\n核对数字\n再写结论');
      enqueueUserInput(CONV, '第二条');
      pauseUserInputQueue(CONV);
    });
    afterEach(() => { clearAllComposerDrafts(); });

    it('goes into an empty message field with its files', async () => {
      render(<QueuedMessagesStrip conversationId={CONV} />);
      await userEvent.setup().click(screen.getAllByRole('button', { name: '放回输入框' })[0]);
      expect(readComposerDraft(key)).toMatchObject({ text: '核对数字\n再写结论', files: [{ path: '/work/数字.pdf', name: '数字.pdf' }] });
      expect(getQueuedInputs(CONV).map(({ text }) => text)).toEqual(['第二条']);
      expect(screen.getByText('继续队列')).toBeVisible();
    });

    it('waits in the conversation while the message field holds other words', async () => {
      const desk = operationDesk(LINE);
      updateComposerDraft(key, draft => ({ ...draft, text: '写到一半' }));
      render(<QueuedMessagesStrip conversationId={CONV} />);
      await userEvent.setup().click(screen.getAllByRole('button', { name: '放回输入框' })[0]);
      await waitFor(() => expect(getQueuedInputs(CONV).map(({ text }) => text)).toEqual(['第二条']));
      expect(readComposerDraft(key).text).toBe('写到一半');
      expect(desk.act('operations.offers')).toMatchObject([{
        aside: true, task: { conversationId: CONV, text: '核对数字\n再写结论', filePaths: ['/work/数字.pdf'] },
      }]);
    });
  });

  it('puts a message that came back from the cloud into the message field, and gives it no buttons in a read-only copy', async () => {
    const desk = operationDesk(LINE);
    await savePausedInputs(CONV, { ...LINE, conversationId: 'cloud-1' }, [{ id: 'M', text: '核对数字', timestamp: 7 }], 'move');
    const view = render(<QueuedMessagesStrip conversationId={CONV} localReadOnly />);
    expect(screen.queryByRole('button', { name: '放回输入框' })).toBeNull();
    view.rerender(<QueuedMessagesStrip conversationId={CONV} />);
    await userEvent.setup().click(screen.getByRole('button', { name: '放回输入框' }));
    const key = getComposerDraftKey(CONV, getComposerDraftScopeForEnterpriseMode(useEnterpriseStore.getState().mode));
    await waitFor(() => expect(readComposerDraft(key).text).toBe('核对数字'));
    expect(getQueuedInputs(CONV)).toEqual([]);
    expect(desk.act('operations.offers')).toMatchObject([{ editing: true, task: { record: { messageId: 'M' } } }]);
    clearAllComposerDrafts();
  });

  it('offers no way to take a message out while the server does not know that it arrived', () => {
    const item = { id: 'M', text: '核对数字', timestamp: 7, cloudOrigin: { ...LINE, conversationId: 'cloud-1' } };
    restoreDequeuedUserInput(CONV, { ...item, unconfirmed: true });
    render(<QueuedMessagesStrip conversationId={CONV} />);
    expect(screen.getByText('核对数字')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '放回输入框' })).toBeNull();
    expect(screen.queryByRole('button', { name: zhCNStrip.cancel })).toBeNull();
    act(() => updateQueuedInput(CONV, item));
    expect(screen.getByRole('button', { name: '放回输入框' })).toBeTruthy();
    expect(screen.getByRole('button', { name: zhCNStrip.cancel })).toBeTruthy();
  });

  it('starts nothing, and stays resumed, while the files of the first message are on their way', async () => {
    const cloudOrigin = { ...LINE, conversationId: 'cloud-1' };
    setQueueOriginReader(() => cloudOrigin);
    onTestFinished(() => setQueueOriginReader(() => undefined));
    restoreDequeuedUserInput(CONV, { id: 'M', text: '读一下附件', timestamp: 7, cloudOrigin, missingFiles: true });
    render(<QueuedMessagesStrip conversationId={CONV} />);
    await userEvent.setup().click(screen.getByRole('button', { name: '继续队列' }));
    await waitFor(() => expect(isUserInputQueuePaused(CONV)).toBe(false));
    expect(runAgentLoopDispatchedMock).not.toHaveBeenCalled();
    expect(getQueuedInputs(CONV)).toMatchObject([{ id: 'M' }]);
  });

  it('starts a message from the cloud under its own id, with its picture', async () => {
    operationDesk(LINE);
    const origin = { ...LINE, conversationId: 'cloud-1' };
    setQueueOriginReader(() => origin);
    onTestFinished(() => setQueueOriginReader(() => undefined));
    await savePausedInputs(CONV, origin, [{ id: 'M', text: '看看这张图', timestamp: 7 }], 'move');
    const images = [{ id: 'M-0', data: '', mediaType: 'image/png' as const, filePath: '/copies/photo.png' }];
    updateQueuedInput(CONV, { ...getQueuedInputs(CONV)[0], images });
    render(<QueuedMessagesStrip conversationId={CONV} />);
    await userEvent.setup().click(screen.getByRole('button', { name: '继续队列' }));
    await waitFor(() => expect(runAgentLoopDispatchedMock).toHaveBeenCalledExactlyOnceWith(
      CONV, '看看这张图', expect.objectContaining({ handoffMessageId: 'M', images })));
  });

  it('puts nothing back that the running task has taken meanwhile', async () => {
    enqueueUserInput(CONV, '第一条');
    render(<QueuedMessagesStrip conversationId={CONV} />);
    const button = screen.getByRole('button', { name: '放回输入框' });
    await act(async () => { clearInputQueue(CONV); button.click(); });
    expect(readComposerDraft(getComposerDraftKey(CONV, getComposerDraftScopeForEnterpriseMode(useEnterpriseStore.getState().mode))).text).toBe('');
  });

  it('confirms each uncertain input independently before resuming the queue', async () => {
    const remote = ['first', 'second'].map((text, timestamp): WaitingRow => ({ id: text, text, timestamp, paused: true, mayHaveRun: true, actions: [] }));
    const resume = vi.fn().mockResolvedValue(true);
    render(<QueuedMessagesStrip conversationId={CONV} localReadOnly onResumeCloud={resume} remote={remote} />);
    await act(async () => screen.getByText('继续队列').click());
    expect(screen.getByRole('alertdialog')).toHaveTextContent('first');
    await act(async () => screen.getByRole('button', { name: '再做一次' }).click());
    expect(resume).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toHaveTextContent('second');
    await act(async () => screen.getByRole('button', { name: '再做一次' }).click());
    expect(resume).toHaveBeenCalledExactlyOnceWith(remote);
  });

  it('keeps sent messages visible and disables withdrawal while awaiting the cloud receipt', () => {
    enqueueUserInput(CONV, 'Check the report');
    pauseUserInputQueue(CONV);
    render(<QueuedMessagesStrip conversationId={CONV} locked />);
    expect(screen.getByText('Check the report')).toBeVisible();
    expect(screen.getByLabelText('取消排队')).toBeDisabled();
    expect(screen.queryByText('继续队列')).toBeNull();
  });

  describe('messages that wait in the cloud', () => {
    const waiting = (id: string, actions: WaitingRow['actions'], more: Partial<WaitingRow> = {}): WaitingRow =>
      ({ id, text: id, timestamp: 1, paused: true, actions, ...more });
    const copyOf = (more: Partial<CloudCopy>): CloudCopy => ({ hold: 'none', preparation: {}, records: [], positions: [], ...more } as CloudCopy);
    const strip = (props: Partial<ComponentProps<typeof QueuedMessagesStrip>>) => (
      <QueuedMessagesStrip conversationId={CONV} localReadOnly onResumeCloud={vi.fn()} onRetryNow={vi.fn()} {...props} />
    );
    const buttons = () => screen.getAllByRole('button').map(button => button.getAttribute('aria-label') ?? button.textContent);

    it('gives each the buttons the server allows for it', () => {
      const view = render(strip({ remote: [waiting('a', ['send', 'return', 'drop'])] }));
      expect(buttons()).toEqual(['发送', '放回输入框', '取消排队', '继续队列']);
      view.rerender(strip({ remote: [waiting('a', ['resend', 'return', 'drop'], { mayHaveRun: true })] }));
      expect(buttons()).toEqual(['重新发送', '放回输入框', '取消排队', '继续队列']);
      view.rerender(strip({ remote: [waiting('a', ['drop'])] }));
      expect(buttons()).toEqual(['取消排队', '继续队列']);
    });

    it('sends one that may have run only after the person has confirmed it', async () => {
      const row = waiting('a', ['resend', 'return', 'drop'], { mayHaveRun: true });
      const change = vi.fn(async () => true);
      render(strip({ remote: [row], onChangeCloud: change }));
      await act(async () => screen.getByRole('button', { name: '重新发送' }).click());
      expect(change).not.toHaveBeenCalled();
      await act(async () => screen.getByRole('button', { name: '再做一次' }).click());
      expect(change.mock.calls).toEqual([[row, 'send']]);
    });

    it('gives the focus to the message field once a message is on its way back into it', async () => {
      const change = vi.fn(async () => false);
      render(<>{strip({ remote: [waiting('a', ['send', 'return', 'drop'])], onChangeCloud: change })}<TextArea data-chat-composer="" /></>);
      const button = screen.getByRole('button', { name: '放回输入框' });
      const user = userEvent.setup();
      await user.click(button);
      expect(button).toHaveFocus();
      change.mockResolvedValue(true);
      await user.click(button);
      expect(screen.getByRole('textbox')).toHaveFocus();
    });

    it('is busy with one message until its decision is on its way', async () => {
      const change = vi.fn(() => new Promise<boolean>(resolve => { finish = () => resolve(true); }));
      let finish = () => {};
      render(strip({ remote: [waiting('a', ['send', 'return', 'drop']), waiting('b', ['send', 'return', 'drop'])], onChangeCloud: change }));
      const returns = () => screen.getAllByRole('button', { name: '放回输入框' });
      await act(async () => returns()[0].click());
      expect(returns().map(button => button.getAttribute('aria-disabled'))).toEqual(['true', null]);
      await act(async () => returns()[0].click());
      expect(change).toHaveBeenCalledTimes(1);
      await act(async () => finish());
      expect(returns()[0]).not.toHaveAttribute('aria-disabled');
    });

    it('takes no decision while the server is away', () => {
      render(strip({ remote: [waiting('a', ['send', 'return', 'drop'])], offline: true }));
      for (const name of ['发送', '放回输入框', '取消排队']) expect(screen.getByRole('button', { name })).toBeDisabled();
    });

    it.each<[string, Partial<CloudCopy>, Partial<WaitingRow>[], string | null]>([
      ['a decision about an earlier one', { hold: 'undecided' }, [{ mayHaveRun: true }, {}], zhCNStrip.waitsForDecision],
      ['nothing behind the one to decide about', { hold: 'undecided' }, [{ mayHaveRun: true }], null],
      ['the person after a stop', { hold: 'user' }, [{}], zhCNStrip.paused],
      ['the person, about one message only', { hold: 'none' }, [{}], null],
    ])('says what the queue waits for: %s', (_name, copy, rows, text) => {
      render(strip({ copy: copyOf(copy), remote: rows.map((more, index) => waiting(String(index), ['drop'], more)) }));
      for (const line of [zhCNStrip.waitsForDecision, zhCNStrip.paused]) {
        expect(screen.queryByText(line) !== null).toBe(line === text);
      }
      expect(screen.getByText('继续队列')).toBeVisible();
    });

    it('says why a message has not started, when it is tried again, and ends that wait', async () => {
      const retryAt = new Date(2026, 11, 25, 9, 5).getTime();
      const retry = vi.fn(async () => {});
      const row = waiting('a', ['return', 'drop'], { paused: undefined, startsAgain: true });
      const copy = copyOf({ preparation: { message: { messageId: 'a', attempt: 2, retryAt, reason: 'lowSpace' } } });
      const view = render(strip({ remote: [row], copy, onRetryNow: retry }));
      expect(screen.getByTestId('cloud-wait-note')).toHaveTextContent('云端还没有准备好。服务器剩余空间不足。将在 09:05 第 2 次重试。后面的消息会继续排队。');
      expect(screen.queryByText('继续队列')).toBeNull();
      await act(async () => screen.getByRole('button', { name: '现在重试' }).click());
      expect(retry).toHaveBeenCalledExactlyOnceWith({ messageId: 'a', attempt: 2 });
      view.rerender(strip({ remote: [row], copy, onRetryNow: retry, asked: [{ opId: 'op', kind: 'retryNow', line: { serverId: 's', deviceId: 'd', dataEpoch: 'e' } }] }));
      expect(screen.getByRole('button', { name: '现在重试' })).toHaveAttribute('aria-disabled', 'true');
    });

    it('says that a message did not run and that the conversation and its goal wait', () => {
      render(strip({
        remote: [waiting('a', ['send', 'return', 'drop'])],
        copy: copyOf({ hold: 'user', goal: { goalId: 'g', phase: 'paused' }, preparation: { message: { messageId: 'a', attempt: 0, reason: 'unknown to this app' } } }),
      }));
      expect(screen.getByTestId('cloud-wait-note')).toHaveTextContent('云端没有执行这条消息。对话已经暂停。目标也已暂停。');
      expect(screen.queryByText(zhCNStrip.paused)).toBeNull();
      expect(screen.queryByRole('button', { name: '现在重试' })).toBeNull();
    });

    it('shows the wait of a goal with no message in the queue', async () => {
      const retryAt = new Date(2026, 11, 25, 9, 5).getTime();
      const retry = vi.fn(async () => {});
      render(strip({ copy: copyOf({ preparation: { goal: { goalId: 'g', round: 3, attempt: 1, retryAt, reason: '' } } }), onRetryNow: retry }));
      expect(screen.getByTestId('cloud-wait-note')).toHaveTextContent('这一轮没有准备好。将在 09:05 第 1 次重试。你可以继续发送消息。');
      await act(async () => screen.getByRole('button', { name: '现在重试' }).click());
      expect(retry).toHaveBeenCalledExactlyOnceWith({ goalId: 'g', round: 3, attempt: 1 });
    });

    it('leaves out a wait whose message has left the queue', () => {
      const { container } = render(strip({ copy: copyOf({ preparation: { message: { messageId: 'a', attempt: 0, reason: 'lowSpace' } } }) }));
      expect(container.querySelector('[data-testid="cloud-wait-note"]')).toBeNull();
    });
  });

  it('asks the server once: a message being decided about and a queue going on take no second press', async () => {
    const user = userEvent.setup();
    const line = { serverId: 's', deviceId: 'd', dataEpoch: 'e' };
    const change = vi.fn(async () => true);
    const resume = vi.fn().mockResolvedValue(true);
    const two: WaitingRow = { id: 'two', text: 'Two', timestamp: 2, paused: true, actions: ['drop'] };
    const strip = (asked: ComponentProps<typeof QueuedMessagesStrip>['asked']) => (
      <QueuedMessagesStrip conversationId={CONV} localReadOnly onChangeCloud={change} onResumeCloud={resume} asked={asked} remote={[
        { id: 'one', text: 'One', timestamp: 1, paused: true, actions: ['drop'] }, two,
      ]} />
    );
    const view = render(strip([{ opId: 'op', kind: 'decideInput', line, messageId: 'one' }]));
    const crosses = () => screen.getAllByRole('button', { name: '取消排队' });
    expect(crosses().map(cross => cross.getAttribute('aria-disabled'))).toEqual(['true', null]);
    await user.click(crosses()[1]);
    expect(change.mock.calls).toEqual([[two, 'drop']]);

    view.rerender(strip([{ opId: 'op', kind: 'continue', line }]));
    expect(crosses().map(cross => cross.getAttribute('aria-disabled'))).toEqual(['true', 'true']);
    await user.click(screen.getByText('继续队列'));
    expect(resume).not.toHaveBeenCalled();
  });

  it('hides system-injected queue items', () => {
    enqueueUserInput(CONV, '后台结果', true);
    const { container } = render(<QueuedMessagesStrip conversationId={CONV} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('the × cancels a queued message before handoff', async () => {
    const user = userEvent.setup();
    enqueueUserInput(CONV, '取消我');
    render(<QueuedMessagesStrip conversationId={CONV} />);

    await user.click(screen.getByLabelText('取消排队'));

    expect(screen.queryByText('取消我')).not.toBeInTheDocument();
    expect(getQueuedInputs(CONV)).toHaveLength(0);
  });

  it('draws each queued message as a filled block whose cancel button is named, without a native title', () => {
    enqueueUserInput(CONV, '排队中');
    render(<QueuedMessagesStrip conversationId={CONV} />);
    const cancel = screen.getByRole('button', { name: '取消排队' });
    expect(cancel).not.toHaveAttribute('title');
    const block = cancel.parentElement!;
    expect(block).toHaveClass('rounded-control');
    expect(block).toHaveClass('bg-fill');
  });

  it('does not re-render the cancel buttons while the chat view streams', () => {
    enqueueUserInput(CONV, '第一条');
    const { rerender } = renderBare(<Host tick={0}><QueuedMessagesStrip conversationId={CONV} /></Host>);
    const initial = iconButtonRenders.mock.calls.length;
    expect(initial).toBeGreaterThan(0);
    rerender(<Host tick={1}><QueuedMessagesStrip conversationId={CONV} /></Host>);
    rerender(<Host tick={2}><QueuedMessagesStrip conversationId={CONV} /></Host>);
    expect(iconButtonRenders).toHaveBeenCalledTimes(initial);
  });

  it('shows a paused terminal after Stop and resumes the oldest item as a new run', async () => {
    const user = userEvent.setup();
    enqueueUserInput(CONV, '第一条');
    enqueueUserInput(CONV, '第二条');
    pauseUserInputQueue(CONV);
    render(<QueuedMessagesStrip conversationId={CONV} />);

    expect(screen.getByText(zhCNStrip.paused)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '继续队列' }));

    await vi.waitFor(() => {
      expect(runAgentLoopDispatchedMock).toHaveBeenCalledWith(CONV, '第一条', {
        initiatedBy: 'user', queuedHandoff: expect.objectContaining({ text: '第一条' }),
      });
    });
    expect(getQueuedInputs(CONV).map((item) => item.text)).toEqual(['第二条']);
    expect(screen.getByText(zhCNStrip.paused)).toBeInTheDocument();
  });

  it('restores the oldest item at the front when resume throws before acceptance', async () => {
    const user = userEvent.setup();
    runAgentLoopDispatchedMock.mockRejectedValueOnce(new Error('startup failed'));
    enqueueUserInput(CONV, '第一条');
    enqueueUserInput(CONV, '第二条');
    pauseUserInputQueue(CONV);
    render(<QueuedMessagesStrip conversationId={CONV} />);

    await user.click(screen.getByRole('button', { name: '继续队列' }));

    await vi.waitFor(() => {
      expect(screen.getByText(zhCNStrip.paused)).toBeInTheDocument();
    });
    expect(getQueuedInputs(CONV).map((item) => item.text)).toEqual(['第一条', '第二条']);
  });

  it('resumes an image edit with its captured source and instructions', async () => {
    const request: ImageEditRequest = {
      schemaVersion: 1, id: 'request-1', messageId: 'message-1', scope: 'local', conversationId: CONV,
      sourceArtifactId: 'source-1', sourceCaptureId: 'capture-1', sourceDigest: 'a'.repeat(64), prompt: 'Make it green',
      comments: [], markup: [], region: [],
      attachmentRefs: [{ kind: 'source', fileRef: { originalPath: '/source.png', captureId: 'capture-1', contentDigest: 'a'.repeat(64) }, mimeType: 'image/png', width: 100, height: 100, byteLength: 100 }],
      backendId: 'images', capabilityVersion: '1',
    };
    enqueueUserInput(CONV, request.prompt, false, undefined, undefined, request);
    pauseUserInputQueue(CONV);
    render(<QueuedMessagesStrip conversationId={CONV} />);
    await userEvent.setup().click(screen.getByRole('button', { name: '继续队列' }));
    expect(runAgentLoopDispatchedMock).toHaveBeenCalledWith(CONV, request.prompt, expect.objectContaining({ initiatedBy: 'user', imageEditRequest: request }));
    expect(getQueuedInputs(CONV)).toHaveLength(0);
  });

  it('restores the oldest item at the front when resume is rejected', async () => {
    const user = userEvent.setup();
    runAgentLoopDispatchedMock.mockResolvedValueOnce({
      reason: 'error',
      error: 'conversation busy',
      messageTaken: false,
    });
    enqueueUserInput(CONV, '第一条');
    enqueueUserInput(CONV, '第二条');
    pauseUserInputQueue(CONV);
    render(<QueuedMessagesStrip conversationId={CONV} />);

    await user.click(screen.getByRole('button', { name: '继续队列' }));

    await vi.waitFor(() => {
      expect(getQueuedInputs(CONV).map((item) => item.text)).toEqual(['第一条', '第二条']);
    });
    expect(screen.getByText(zhCNStrip.paused)).toBeInTheDocument();
  });

  it('does not requeue an item after dispatch accepted it and then rejected', async () => {
    const user = userEvent.setup();
    runAgentLoopDispatchedMock.mockRejectedValueOnce(
      new AgentLoopDispatchError(new Error('terminal persistence failed'), true),
    );
    enqueueUserInput(CONV, '第一条');
    enqueueUserInput(CONV, '第二条');
    pauseUserInputQueue(CONV);
    render(<QueuedMessagesStrip conversationId={CONV} />);

    await user.click(screen.getByRole('button', { name: '继续队列' }));

    await vi.waitFor(() => {
      expect(getQueuedInputs(CONV).map((item) => item.text)).toEqual(['第二条']);
    });
    expect(screen.getByText(zhCNStrip.paused)).toBeInTheDocument();
  });
  it('preserves the approval selection when resuming its paused retry turn', async () => {
    const user = userEvent.setup();
    enqueueUserInput(CONV, 'selected retry', false, 'approval-1');
    pauseUserInputQueue(CONV);
    render(<QueuedMessagesStrip conversationId={CONV} />);
    await user.click(screen.getByRole('button', { name: '继续队列' }));
    expect(runAgentLoopDispatchedMock).toHaveBeenCalledWith(CONV, 'selected retry', {
      initiatedBy: 'user', teamConfirmationRetryId: 'approval-1',
      queuedHandoff: expect.objectContaining({ text: 'selected retry', teamConfirmationRetryId: 'approval-1' }),
    });
  });


  describe('while the task runs (steering)', () => {
    const RUN = 'run-1';
    /** The conversation's status, and the run that reads steering in it (as the run's start and end set it). */
    const setRunning = (running: boolean, extra: { teamId?: string; run?: string } = {}) => {
      useChatStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          [CONV]: {
            id: CONV, title: 't', messages: [], createdAt: 0, updatedAt: 0, status: running ? 'running' : 'idle',
            ...(extra.teamId ? { teamId: extra.teamId } : {}),
          },
        },
      }));
      if (running) beginSteeringRun(CONV, extra.run ?? RUN);
    };
    afterEach(() => {
      useChatStore.setState((state) => {
        const { [CONV]: _gone, ...rest } = state.conversations;
        return { conversations: rest };
      });
    });

    it('marks a plain message as joining the next step, with the send-later action', () => {
      setRunning(true);
      enqueueUserInput(CONV, '改成蓝色');
      render(<QueuedMessagesStrip conversationId={CONV} />);

      const cancel = screen.getByRole('button', { name: '取消排队' });
      const pill = cancel.parentElement!;
      expect(pill).toHaveAttribute('data-delivery', 'steer');
      expect(pill).toHaveTextContent('下一步加入');
      expect(pill).toHaveAttribute('title', '任务做完当前这一步后会读到这条消息');
      expect(screen.getByRole('button', { name: '任务结束后再发' })).toBeInTheDocument();
    });

    it('in a team conversation the pill says the lead reads it, not that it joins the next step', () => {
      setRunning(true, { teamId: 'team-1' });
      enqueueUserInput(CONV, '让财务同事只看第三季度');
      render(<QueuedMessagesStrip conversationId={CONV} />);

      const pill = screen.getByText('让财务同事只看第三季度').parentElement!;
      expect(pill).toHaveAttribute('data-delivery', 'steer');
      expect(pill).toHaveTextContent('交给队长');
      expect(pill).not.toHaveTextContent('下一步加入');
      expect(pill).toHaveAttribute('title', '队长做完手头这一步后会读到这条消息；它正在等成员干活时，要等成员做完');
    });

    it('"send after the task" turns the pill into one for after the run', async () => {
      const user = userEvent.setup();
      setRunning(true);
      enqueueUserInput(CONV, '改成蓝色');
      render(<QueuedMessagesStrip conversationId={CONV} />);

      await user.click(screen.getByRole('button', { name: '任务结束后再发' }));

      const pill = screen.getByRole('button', { name: '取消排队' }).parentElement!;
      expect(pill).toHaveAttribute('data-delivery', 'after-run');
      expect(pill).toHaveTextContent('结束后发送');
      expect(pill).toHaveAttribute('title', '任务结束后作为新的一轮发送');
      expect(screen.queryByRole('button', { name: '任务结束后再发' })).not.toBeInTheDocument();
      expect(getQueuedInputs(CONV).some(isSteeringInput)).toBe(false);
      expect(takeSteeringInputsNow(CONV, RUN)).toEqual([]);
    });

    it('a message that names its own route waits for the end of the task', () => {
      setRunning(true);
      enqueueUserInput(CONV, '/ppt 做一份汇报');
      render(<QueuedMessagesStrip conversationId={CONV} />);

      const pill = screen.getByRole('button', { name: '取消排队' }).parentElement!;
      expect(pill).toHaveAttribute('data-delivery', 'after-run');
      expect(pill).toHaveTextContent('结束后发送');
      expect(screen.queryByRole('button', { name: '任务结束后再发' })).not.toBeInTheDocument();
    });

    it('a pill disappears when the task takes it', () => {
      setRunning(true);
      enqueueUserInput(CONV, '改成蓝色');
      render(<QueuedMessagesStrip conversationId={CONV} />);
      expect(screen.getByText('改成蓝色')).toBeInTheDocument();

      act(() => { takeSteeringInputsNow(CONV, RUN); });

      expect(screen.queryByText('改成蓝色')).not.toBeInTheDocument();
    });

    it('a pill the task never took turns into one for after the task when the task ends', () => {
      setRunning(true);
      enqueueUserInput(CONV, '最后再总结三句话');
      render(<QueuedMessagesStrip conversationId={CONV} />);
      expect(screen.getByText('最后再总结三句话').parentElement!).toHaveAttribute('data-delivery', 'steer');

      act(() => { endSteeringRun(CONV, RUN); });

      const pill = screen.getByText('最后再总结三句话').parentElement!;
      expect(pill).toHaveAttribute('data-delivery', 'after-run');
      expect(pill).toHaveTextContent('结束后发送');
    });

    it('outside a running task a steering pill reads as one for after the run', () => {
      setRunning(false);
      beginSteeringRun(CONV, RUN); // the moment the status is already idle and the run not yet settled
      enqueueUserInput(CONV, '改成蓝色');
      render(<QueuedMessagesStrip conversationId={CONV} />);

      expect(screen.getByRole('button', { name: '取消排队' }).parentElement!).toHaveAttribute('data-delivery', 'after-run');
      expect(screen.queryByRole('button', { name: '任务结束后再发' })).not.toBeInTheDocument();
    });

    it('after Stop the pills are paused entries for after the run, and say so', () => {
      setRunning(true);
      enqueueUserInput(CONV, '改成蓝色');
      endSteeringRun(CONV, RUN); // the Stop ends the run's steering ...
      pauseUserInputQueue(CONV); // ... and pauses the queue
      setRunning(false);
      render(<QueuedMessagesStrip conversationId={CONV} />);

      const pill = screen.getByRole('button', { name: '取消排队' }).parentElement!;
      expect(pill).toHaveAttribute('data-delivery', 'after-run');
      expect(pill).toHaveTextContent('已暂停');
      expect(pill).not.toHaveTextContent('结束后发送');
      expect(pill).toHaveAttribute('title', '点「继续队列」后作为新的一轮发送');
      expect(screen.getByText(zhCNStrip.paused)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '继续队列' })).toBeEnabled();
    });

    // Found by the tester: after a Stop the user starts a new run and types
    // into it. The pill said 「下一步加入」 while the paused queue gave the
    // running task nothing. A pill that says it joins the next step is one the
    // task can take: it is bound to the run it was typed into.
    it('a pill labelled 「下一步加入」 in a run after a Stop is one the task can take', () => {
      enqueueUserInput(CONV, '先别发邮件');
      pauseUserInputQueue(CONV); // Stop on the earlier run
      setRunning(true, { run: 'run-c' }); // the user started a new run
      enqueueUserInput(CONV, '标题改成周报');
      render(<QueuedMessagesStrip conversationId={CONV} />);

      const pill = screen.getByText('标题改成周报').parentElement!;
      expect(pill).toHaveAttribute('data-delivery', 'steer');
      expect(pill).toHaveTextContent('下一步加入');
      // The earlier run's message waits for the resume, and says so.
      expect(screen.getByText('先别发邮件').parentElement!).toHaveTextContent('已暂停');
      let taken: string[] = [];
      act(() => { taken = takeSteeringInputsNow(CONV, 'run-c').map((item) => item.text); });
      expect(taken).toEqual(['标题改成周报']);
    });

    it('「继续队列」 waits while a task runs, says so, and keeps the focus', async () => {
      const user = userEvent.setup();
      enqueueUserInput(CONV, '先别发邮件');
      pauseUserInputQueue(CONV);
      setRunning(true, { run: 'run-c' });
      render(<QueuedMessagesStrip conversationId={CONV} />);

      // The stopped reply is not what is on screen now: the line says when
      // the queue can go on, and is the button's reason.
      expect(screen.queryByText(zhCNStrip.paused)).not.toBeInTheDocument();
      const resume = screen.getByRole('button', { name: '继续队列' });
      expect(resume).toHaveAccessibleDescription('队列已暂停，当前任务结束后可以继续');
      // Busy, not disabled: it keeps the focus a task started under it.
      expect(resume).not.toBeDisabled();
      expect(resume).toHaveAttribute('aria-disabled', 'true');
      await user.click(resume);
      expect(resume).toHaveFocus();

      expect(runAgentLoopDispatchedMock).not.toHaveBeenCalled();
      expect(getQueuedInputs(CONV).map((item) => item.text)).toEqual(['先别发邮件']);
    });

    it('a resume that meets a task started meanwhile leaves the message waiting for that task, unpaused', async () => {
      const user = userEvent.setup();
      enqueueUserInput(CONV, '先别发邮件');
      pauseUserInputQueue(CONV);
      // The dispatcher found a run already live and put the entry back (requeueUserInput).
      runAgentLoopDispatchedMock.mockImplementationOnce(async (_conv: string, _text: string, options: { queuedHandoff: Parameters<typeof requeueUserInput>[1] }) => {
        requeueUserInput(CONV, options.queuedHandoff);
        return { reason: 'enqueued' };
      });
      render(<QueuedMessagesStrip conversationId={CONV} />);

      await user.click(screen.getByRole('button', { name: '继续队列' }));

      await vi.waitFor(() => expect(runAgentLoopDispatchedMock).toHaveBeenCalledTimes(1));
      expect(getQueuedInputs(CONV).map((item) => item.text)).toEqual(['先别发邮件']);
      expect(isUserInputQueuePaused(CONV)).toBe(false);
    });
  });
});
