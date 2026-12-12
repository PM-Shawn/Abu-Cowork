// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RpcErrorCode } from '@abu/protocol';
import { DesignSystemProvider } from '@/components/ds/provider';
import { CloudDisconnectedError, CloudRpcError } from '@/core/cloud/client';
import { cloudConnection } from '@/core/cloud/connection';
import { getI18n, setLanguage } from '@/i18n';
import { useCloudTaskStore, type CloudWaitingFor } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { passSettleInterval } from '@/test/dsWindows';
import CloudTaskStatus from './CloudTaskStatusCard';

const question = {
  header: '格式', question: '使用哪种格式？', multiSelect: false,
  options: [{ label: 'PDF', description: '方便打印' }, { label: 'Word' }],
};
const outcome = { userText: '提交订单 123' };
const handled = new CloudRpcError(RpcErrorCode.alreadyHandled, 'alreadyHandled');
const request = { clientRequestId: expect.any(String), revision: 0 };

function pendingReply() {
  let resolve!: (value: { ok: true }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ ok: true }>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  vi.mocked(cloudConnection.call).mockReturnValueOnce(promise);
  return { resolve, reject };
}

function waitForItem(waitingFor: CloudWaitingFor, pendingDetail: Record<string, unknown>, pendingRevision = 0) {
  act(() => useCloudTaskStore.getState().applyRunState({
    conversationId: 'cloud', state: 'waiting', waitingFor, pendingId: 'item', pendingRevision, pendingDetail,
  }));
}

function show() {
  render(<DesignSystemProvider><CloudTaskStatus conversationId="local" onRunHere={vi.fn()} /></DesignSystemProvider>);
  passSettleInterval();
}

const button = (name: string | RegExp) => screen.getByRole('button', { name });
async function press(name: string | RegExp) {
  await act(async () => { fireEvent.click(button(name), { detail: 1 }); });
}

describe('cloud conversation waits', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setLanguage('zh-CN');
    useCloudTaskStore.getState().link('local', 'cloud');
    vi.spyOn(cloudConnection, 'call').mockResolvedValue({ ok: true });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    useCloudTaskStore.setState({ conversations: {}, links: {} });
    useToastStore.setState({ toasts: [] });
    setLanguage('system');
  });

  it.each([['批准', true], ['拒绝', false]] as const)('shows the action and target and sends %s', async (name, allow) => {
    waitForItem('approval', { summary: '删除草稿', command: 'rm draft.txt', reason: '清理目录' });
    show();
    const dialog = screen.getByRole('alertdialog', { name: '等你确认' });
    expect(dialog).toHaveTextContent('删除草稿');
    expect(dialog).toHaveTextContent('rm draft.txt');
    expect(button('拒绝')).toHaveFocus();
    await press(name);
    expect(cloudConnection.call).toHaveBeenCalledWith('approvals.decide', { ...request, approvalId: 'item', allow });
  });

  it('shows and submits an approval from the conversation list alone', async () => {
    useCloudTaskStore.getState().setConversations([{
      id: 'cloud', title: '清理旧草稿', location: 'cloud', locationCurrent: true, updatedAt: 1,
      status: 'waiting', waitingFor: 'approval',
      pending: { id: 'listed-approval', revision: 3, detail: { summary: '删除草稿', command: 'rm draft.txt' } },
    }]);
    show();
    const dialog = screen.getByRole('alertdialog', { name: '等你确认' });
    expect(dialog).toHaveTextContent('删除草稿');
    expect(dialog).toHaveTextContent('rm draft.txt');
    await press('批准');
    expect(cloudConnection.call).toHaveBeenCalledExactlyOnceWith('approvals.decide', {
      ...request, approvalId: 'listed-approval', revision: 3, allow: true,
    });
  });

  it('shows the question, description and options and sends one answer once', async () => {
    const result = pendingReply();
    waitForItem('question', { payload: { questions: [question] } });
    show();
    expect(screen.getByRole('group', { name: question.question })).toHaveTextContent('方便打印');
    await press(/PDF/);
    expect(button(/Word/)).toHaveAttribute('aria-disabled', 'true');
    await press(/Word/);
    expect(cloudConnection.call).toHaveBeenCalledExactlyOnceWith('questions.answer', { ...request, questionId: 'item', answer: 'PDF' });
    await act(async () => result.resolve({ ok: true }));
  });

  it('sends a single multiple-choice answer as text', async () => {
    waitForItem('question', { payload: { questions: [{ ...question, multiSelect: true }] } });
    show();
    await press(/Word/);
    await press(/PDF/);
    await press(getI18n().userQuestion.submitButton);
    expect(cloudConnection.call).toHaveBeenCalledExactlyOnceWith('questions.answer', {
      ...request, questionId: 'item', answer: 'Word、PDF',
    });
  });

  it('sends grouped selections in page order', async () => {
    waitForItem('question', { payload: { questions: [question, { ...question, multiSelect: true }] } });
    show();
    await press(/Word/);
    passSettleInterval();
    await press(/PDF/);
    await press(/Word/);
    await press(getI18n().userQuestion.submitButton);
    expect(cloudConnection.call).toHaveBeenCalledExactlyOnceWith('questions.answer', {
      ...request, questionId: 'item', answer: JSON.stringify([['Word'], ['PDF', 'Word']]),
    });
  });

  it.each([['已经完成，继续', 'completed'], ['再做一次', 'retry'], ['停止任务', 'stop']])('resolves %s', async (name, choice) => {
    waitForItem('outcome', outcome);
    show();
    expect(screen.getByText('不确定这一步有没有完成')).toBeInTheDocument();
    expect(screen.getByText(outcome.userText)).toBeInTheDocument();
    await press(name);
    expect(cloudConnection.call).toHaveBeenCalledExactlyOnceWith('outcomes.resolve', { ...request, opId: 'item', choice });
  });

  it('blocks duplicate decisions and retires the handled card until a new revision', async () => {
    const result = pendingReply();
    waitForItem('approval', { summary: '访问网站', site: 'example.org' });
    show();
    expect(screen.getByRole('alertdialog')).toHaveTextContent('example.org');
    await press('批准');
    expect(button('批准')).toHaveAttribute('aria-disabled', 'true');
    await press('拒绝');
    expect(cloudConnection.call).toHaveBeenCalledTimes(1);
    await act(async () => result.reject(handled));
    expect(screen.getByText('已处理')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    waitForItem('approval', { summary: '删除文件' }, 1);
    passSettleInterval();
    expect(screen.queryByText('已处理')).toBeNull();
    await press('拒绝');
    expect(cloudConnection.call).toHaveBeenLastCalledWith('approvals.decide', { ...request, revision: 1, approvalId: 'item', allow: false });
  });

  it('keeps an outstanding choice across conversation switches and clears the card on resume', async () => {
    const result = pendingReply();
    waitForItem('outcome', outcome);
    show();
    await press('已经完成，继续');
    cleanup();
    show();
    expect(button('再做一次')).toHaveAttribute('aria-disabled', 'true');
    await press('再做一次');
    expect(cloudConnection.call).toHaveBeenCalledTimes(1);
    await act(async () => result.reject(handled));
    expect(screen.getByText('已处理')).toBeInTheDocument();
    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud', state: 'running' }));
    expect(screen.queryByText('已处理')).toBeNull();
  });

  it('ignores a late response after another wait arrives', async () => {
    const result = pendingReply();
    waitForItem('outcome', outcome);
    show();
    await press('再做一次');
    waitForItem('question', { payload: { questions: [question] } });
    await act(async () => result.reject(handled));
    expect(screen.getByText(question.question)).toBeInTheDocument();
    expect(screen.queryByText('已处理')).toBeNull();
  });

  it('reports a disconnect and lets the user try again', async () => {
    vi.mocked(cloudConnection.call).mockRejectedValueOnce(new CloudDisconnectedError());
    waitForItem('outcome', outcome);
    show();
    await press('停止任务');
    expect(useToastStore.getState().toasts.at(-1)?.title).toBe(getI18n().cloud.serverOffline);
    await press('停止任务');
    expect(cloudConnection.call).toHaveBeenCalledTimes(2);
  });
});
