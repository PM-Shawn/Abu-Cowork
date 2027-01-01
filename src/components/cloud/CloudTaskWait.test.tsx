// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { events, methods, RpcErrorCode } from '@abu/protocol';
import { DesignSystemProvider } from '@/components/ds/provider';
import { noteComposerDraft } from '@/components/chat/composerActivity';
import { CloudDisconnectedError, CloudRpcError } from '@/core/cloud/client';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { TextField } from '@/components/ds/text-field';
import { getI18n, setLanguage } from '@/i18n';
import { useCloudTaskStore, type CloudWaitingFor } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { fakeRequests } from '@/test/cloudRequests';
import { passSettleInterval } from '@/test/dsWindows';
import CloudTaskStatus from './CloudTaskStatusCard';
import CloudNeedsActionSection from './CloudNeedsActionSection';

const connected: CloudSnapshot = {
  status: 'connected', revision: 1, dataEpoch: 'epoch-1',
  server: { serverId: 'server', deviceId: 'desktop', serverName: 'Server', serverEndpointId: 'e' },
};

const question = {
  header: '格式', question: '使用哪种格式？', multiSelect: false,
  options: [{ label: 'PDF', description: '方便打印' }, { label: 'Word', description: '方便编辑' }],
};
const outcome = { toolName: 'submit_order', userText: '提交订单 123', summary: '提交订单 123' };
const handled = new CloudRpcError(RpcErrorCode.alreadyHandled, 'alreadyHandled');
const request = { clientRequestId: expect.any(String), revision: 0 };
let call: ReturnType<typeof fakeRequests>['call'];
let on: ReturnType<typeof fakeRequests>['on'];

function pendingReply() {
  let resolve!: (value: { ok: true }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ ok: true }>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  call.mockReturnValueOnce(promise);
  return { resolve, reject };
}

function waitForItem(waitingFor: CloudWaitingFor, pendingDetail: Record<string, unknown>, pendingRevision = 0) {
  const event = events['run.state'].parse({ conversationId: 'cloud', state: 'waiting', waitingFor,
    pending: { id: 'item', revision: pendingRevision, detail: pendingDetail } });
  act(() => useCloudTaskStore.getState().applyRunState({
    conversationId: event.conversationId, state: event.state, waitingFor: event.waitingFor,
    pendingId: event.pending?.id, pendingRevision: event.pending?.revision, pendingDetail: event.pending?.detail,
  }));
}

function show() {
  render(<DesignSystemProvider>
    <TextField data-chat-composer="" aria-label="Composer" />
    <CloudTaskStatus conversationId="local" />
  </DesignSystemProvider>);
  passSettleInterval();
}

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const card = () => screen.getByRole('group', { name: '等你确认' });
async function confirmRetry() {
  const dialog = screen.getByRole('alertdialog', { name: '确定再做一次？' });
  expect(dialog).toHaveTextContent('重复');
  passSettleInterval();
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: '再做一次' }), { detail: 1 }); });
}
async function press(name: string | RegExp) {
  await act(async () => { fireEvent.click(button(name), { detail: 1 }); });
}

describe('cloud conversation waits', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setLanguage('zh-CN');
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue(connected);
    useCloudTaskStore.getState().link('local', 'cloud', 'server');
    ({ call, on } = fakeRequests());
    call.mockResolvedValue({ ok: true });
  });
  afterEach(() => {
    noteComposerDraft(screen, false);
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    useCloudTaskStore.setState({ conversations: {}, links: {} });
    useToastStore.setState({ toasts: [] });
    setLanguage('system');
  });

  it('keeps the command offline and waits for the new list before accepting a decision', async () => {
    let notify!: () => void;
    vi.spyOn(cloudConnection, 'subscribe').mockImplementation((listener) => {
      notify = listener;
      return () => {};
    });
    const items = [{
      id: 'cloud', title: 'Report', location: 'cloud', locationCurrent: true, updatedAt: 1, contentRevision: 1,
      status: 'waiting', waitingFor: 'approval', pending: { id: 'a', revision: 1, detail: { command: 'ls' } },
    } as const];
    const state = useCloudTaskStore.getState;
    state().setConversations(items, connected);
    render(<DesignSystemProvider>
      <CloudNeedsActionSection activeConversationId="local" onSelect={vi.fn()} />
      <CloudTaskStatus conversationId="local" />
    </DesignSystemProvider>);
    expect(card()).toHaveTextContent('ls');
    expect(button('拒绝')).toHaveFocus();
    const reconnect = { ...connected, revision: 2 };
    for (const [snapshot, hint] of [
      [{ ...connected, status: 'offline' }, '服务器没有在线，连上后可确认'],
      [{ ...connected, status: 'connecting' }, '正在连接…'],
      [reconnect, '正在读取请求…'],
    ] as const) {
      vi.mocked(cloudConnection.getSnapshot).mockReturnValue(snapshot);
      act(notify);
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(card()).toHaveTextContent(hint);
      if (snapshot.status !== 'offline') expect(card()).not.toHaveTextContent('服务器没有在线');
      expect(card()).toHaveTextContent('ls');
      expect(button('拒绝')).toBeDisabled();
      expect(button('允许这一次')).toBeDisabled();
      expect(card()).toHaveFocus();
      expect(screen.getByTestId('cloud-needs-action-section')).toHaveTextContent('Report');
    }
    expect(call).not.toHaveBeenCalled();
    act(() => state().setConversations(items, reconnect));
    expect(button('拒绝')).toBeEnabled();
    expect(button('拒绝')).toHaveFocus();
    fireEvent.keyDown(button('拒绝'), { key: 'Escape', code: 'Escape' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(call).not.toHaveBeenCalled();
    passSettleInterval();
    await press('拒绝');
    expect(call).toHaveBeenCalledExactlyOnceWith('approvals.decide', expect.objectContaining({ allow: false }));
  });

  it('releases the chat when a denial loses the connection', async () => {
    call.mockRejectedValueOnce(new CloudDisconnectedError());
    waitForItem('approval', { command: 'ls' });
    show();
    await press('拒绝');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('cloud-task-status')).toContainElement(screen.getByRole('group', { name: '等你确认' }));
    expect(button('拒绝')).toBeDisabled();
    expect(screen.getByRole('textbox')).toBeInTheDocument();
    expect(useToastStore.getState().toasts.at(-1)?.title).toBe(getI18n().cloud.serverOffline);
  });

  it('settles a replacement approval independently and ignores the retired controls', async () => {
    waitForItem('approval', { command: 'ls' });
    show();
    const old = card();
    const approve = button('允许这一次');
    act(() => useCloudTaskStore.getState().applyRunState({
      conversationId: 'cloud', state: 'waiting', waitingFor: 'approval',
      pendingId: 'next', pendingRevision: 0, pendingDetail: { command: 'pwd' },
    }));
    fireEvent.click(approve);
    expect(call).not.toHaveBeenCalled();
    expect(old).not.toBeInTheDocument();
    expect(card()).toHaveTextContent('pwd');
    expect(card()).toHaveAttribute('data-ds-settling');
    expect(button('拒绝')).toHaveFocus();
    await press('允许这一次');
    expect(call).not.toHaveBeenCalled();
    passSettleInterval();
    await press('允许这一次');
    expect(call).toHaveBeenCalledExactlyOnceWith('approvals.decide', expect.objectContaining({ approvalId: 'next' }));
  });

  it.each(['queued', 'running'] as const)('reports a viewed question answered elsewhere on %s', (state) => {
    waitForItem('question', { payload: { questions: [question] } });
    show();
    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud', state }));
    expect(useToastStore.getState().toasts.map((toast) => toast.title)).toEqual(['已处理']);
    expect(call).not.toHaveBeenCalled();
  });

  it.each(['stop', 'delete', 'handoff', 'another run'])('does not report an answer on %s', (action) => {
    const store = useCloudTaskStore.getState();
    const wait = { conversationId: 'cloud', runId: 'first', state: 'waiting', waitingFor: 'outcome',
      pendingId: 'item', pendingRevision: 0, pendingDetail: outcome } as const;
    store.applyRunState(wait);
    show();
    act(() => {
      if (action === 'delete') store.setConversations([]);
      else if (action === 'handoff') store.setConversations([{
        id: 'cloud', title: 'Report', location: 'device', locationCurrent: true, status: 'running', updatedAt: 2, contentRevision: 2,
      }]);
      else {
        const change = { conversationId: 'cloud', runId: 'second', state: action === 'stop' ? 'stopped' as const : 'running' as const };
        store.applyRunState(change);
      }
    });
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('sends no answer to a request of the data before a restore, and answers one of the restored data for that data', async () => {
    let notify!: () => void;
    vi.spyOn(cloudConnection, 'subscribe').mockImplementation((listener) => {
      notify = listener;
      return () => {};
    });
    const items = [{
      id: 'cloud', title: 'Report', location: 'cloud', locationCurrent: true, updatedAt: 1, contentRevision: 1,
      status: 'waiting', waitingFor: 'approval', pending: { id: 'a', revision: 1, detail: { command: 'ls' } },
    } as const];
    const state = useCloudTaskStore.getState;
    state().setConversations(items, connected);
    show();
    const restored: CloudSnapshot = { ...connected, revision: 2, dataEpoch: 'epoch-2' };
    vi.mocked(cloudConnection.getSnapshot).mockReturnValue(restored);
    // Pressed before the window heard of the new connection.
    await press('允许这一次');
    expect(call).not.toHaveBeenCalled();
    act(notify);
    expect(button('允许这一次')).toBeDisabled();

    act(() => state().setConversations(items, restored));
    passSettleInterval();
    await press('允许这一次');
    expect(call).toHaveBeenCalledExactlyOnceWith('approvals.decide', expect.objectContaining({ allow: true }));
    expect(on).toHaveBeenLastCalledWith({ serverId: 'server', deviceId: 'desktop', dataEpoch: 'epoch-2' });
  });

  it.each(['offline', 'success', 'handled'])('ignores a late %s reply from a previous connection', async (reply) => {
    const items = [{
      id: 'cloud', title: 'Report', location: 'cloud', locationCurrent: true, updatedAt: 1, contentRevision: 1,
      status: 'waiting', waitingFor: 'approval', pending: { id: 'a', revision: 1, detail: { command: 'ls' } },
    } as const];
    const state = useCloudTaskStore.getState;
    state().setConversations(items, connected);
    const old = pendingReply();
    show();
    await press('拒绝');
    const reconnect = { ...connected, revision: 2 };
    vi.mocked(cloudConnection.getSnapshot).mockReturnValue(reconnect);
    act(() => state().setConversations(items, reconnect));
    expect(state().conversations.cloud.pendingResponse).toBeUndefined();
    const current = pendingReply();
    passSettleInterval();
    await press('允许这一次');
    await act(async () => {
      if (reply === 'success') old.resolve({ ok: true });
      else old.reject(reply === 'handled' ? handled : new CloudDisconnectedError());
    });
    expect(state().conversations.cloud.pendingResponse).toBe('busy');
    expect(card()).toHaveTextContent('ls');
    expect(useToastStore.getState().toasts).toHaveLength(0);
    await act(async () => current.resolve({ ok: true }));
    expect(state().conversations.cloud.pendingResponse).toBe('handled');
  });

  it.each(['reply', 'event'])('indicates only the delayed decision and returns focus on %s', async (completion) => {
    const response = pendingReply();
    waitForItem('approval', { command: 'ls' });
    show();
    expect(screen.queryByRole('button', { name: getI18n().common.close })).toBeNull();
    const deny = button('拒绝');
    const approve = button('允许这一次');
    await press('拒绝');
    expect(deny).toHaveFocus();
    expect(deny).toHaveAttribute('aria-disabled', 'true');
    act(() => vi.advanceTimersByTime(299));
    expect(card().querySelector('[data-ds-spinner]')).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(deny.querySelector('[data-ds-spinner]')).toBeInTheDocument();
    expect(approve.querySelector('[data-ds-spinner]')).toBeNull();
    if (completion === 'event') act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud', state: 'running' }));
    await act(async () => response.resolve({ ok: true }));
    expect(screen.getByRole('textbox')).toHaveFocus();
    fireEvent.click(approve);
    fireEvent.click(deny);
    expect(call).toHaveBeenCalledExactlyOnceWith('approvals.decide', expect.objectContaining({ allow: false }));
  });

  it.each(['question', 'outcome'] as const)('returns focus to the composer when a %s leaves', async (kind) => {
    waitForItem(kind, kind === 'question' ? { payload: { questions: [question] } } : outcome);
    show();
    const name = kind === 'question' ? /PDF/ : '停止任务';
    button(name).focus();
    await press(name);
    if (kind === 'question') await press(getI18n().userQuestion.submitButton);
    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  it.each([['允许这一次', true], ['拒绝', false]] as const)('shows the action and target and sends %s', async (name, allow) => {
    waitForItem('approval', { summary: '删除草稿', command: 'rm -f draft.txt', cwd: '/work', reason: '清理目录' });
    show();
    const dialog = card();
    expect(dialog).toHaveTextContent('危险操作确认');
    expect(dialog).toHaveTextContent('清理目录');
    expect(dialog).toHaveTextContent('/work');
    expect(dialog).toHaveTextContent('删除草稿');
    expect(dialog.querySelector('pre code')).toHaveTextContent('rm -f draft.txt');
    expect(button('拒绝')).toHaveFocus();
    await press(name);
    expect(call).toHaveBeenCalledWith('approvals.decide', { ...request, approvalId: 'item', allow });
  });

  it('says what a command is for, right above the command', () => {
    waitForItem('approval', { toolName: 'run_command', command: 'python3 convert.py', level: 'warn', purpose: '把合同第 18 页转成图片' });
    show();
    const purpose = screen.getByText(/把合同第 18 页转成图片/);
    const command = card().querySelector('pre code')!;
    expect(command).toHaveTextContent('python3 convert.py');
    expect(purpose.compareDocumentPosition(command) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    ['the command itself', 'python3 convert.py'],
    ['shell text', '整理文件 && rm -rf /work'],
    ['no text', 7],
  ])('shows no purpose that is %s', (_name, purpose) => {
    waitForItem('approval', { toolName: 'run_command', command: 'python3 convert.py', level: 'warn', purpose });
    show();
    expect(card().textContent?.split('python3 convert.py')).toHaveLength(2);
    expect(card()).not.toHaveTextContent('rm -rf');
    expect(card()).not.toHaveTextContent(getI18n().commandConfirm.purposeLine.split('{')[0]);
  });

  it.each([
    ['warn', '操作确认', 'primary'],
    ['danger', '危险操作确认', 'danger'],
  ] as const)('takes its title and its allowing button from the level the worker gave: %s', (level, title, look) => {
    waitForItem('approval', { toolName: 'run_command', command: 'ls', level });
    show();
    expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
    expect(button('允许这一次').classList.contains('bg-emphasis')).toBe(look === 'primary');
  });

  it('describes the risk of overwriting a file even without a command', () => {
    waitForItem('approval', { toolName: 'write_file', path: '/report', overwrite: true });
    show();
    expect(card()).toHaveTextContent('危险操作确认');
    expect(screen.getByRole('alert')).toHaveTextContent('覆盖');
    expect(card()).not.toHaveTextContent('write_file');
    expect(card().querySelector('pre code')).toHaveTextContent('/report');
  });

  it('keeps a device file path separate from the localized action', () => {
    waitForItem('approval', { toolName: 'read_device_file', summary: '/notes' });
    show();
    expect(card()).toHaveTextContent('读取电脑上的文件');
    expect(card().querySelector('pre code')).toHaveTextContent('/notes');
    expect(card()).not.toHaveTextContent('read_device_file');
  });

  it('keeps the English device control label with a target', () => {
    setLanguage('en-US');
    waitForItem('approval', { toolName: 'computer', summary: 'computer', site: 'https://example.org' });
    show();
    expect(screen.getByText('Control this computer')).toBeVisible();
  });

  it.each([
    ['tracker__close_issue', '在外部服务中执行操作'],
    ['unknown_action', '在外部服务中执行操作'],
    ['write_file', '写入文件'],
  ])('names the step of an approval that carries only the tool %s', (toolName, label) => {
    waitForItem('approval', { toolName, summary: toolName });
    show();
    expect(card()).toHaveTextContent(label);
    expect(card()).not.toHaveTextContent(toolName);
  });

  it.each([
    ['click', '点击网页上的内容', 'Click on the page'],
    ['execute_js', '在网页上运行脚本', 'Run a script on the page'],
    ['upload_file', '上传文件', 'Upload files'],
    ['unknown', '在外部服务中执行操作', 'Perform an action in an external service'],
  ])('names browser approval %s and identifies both sites', (name, chinese, english) => {
    const toolName = 'abu-browser__' + name;
    const site = 'https://frame.example';
    const script = name === 'execute_js';
    waitForItem('approval', { toolName, summary: toolName, site,
      ...(script && { topSite: 'https://page.example', frameId: 'frame-123' }),
      ...(name === 'upload_file' && { files: ['/report.pdf'] }) });
    show();
    expect(card()).toHaveTextContent(chinese);
    expect(card()).not.toHaveTextContent(toolName);
    expect(screen.getByText(site).parentElement!.parentElement).toHaveTextContent(script ? '脚本要操作的内嵌网页' : '网址');
    if (script) {
      expect(screen.getByText('https://page.example').parentElement!.parentElement).toHaveTextContent('当前打开的网页');
      expect(card()).not.toHaveTextContent('frame-123');
    }
    if (name === 'upload_file') expect(card()).toHaveTextContent('/report.pdf');
    act(() => setLanguage('en-US'));
    expect(screen.getByText(english)).toBeVisible();
  });

  it('gives ten files one named keyboard scroll area separate from the decisions', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(160);
    const files = Array.from({ length: 10 }, (_, i) => '/reports/report-' + i + '.pdf');
    const toolName = 'abu-browser__upload_file';
    waitForItem('approval', { toolName, summary: toolName, site: 'https://example.org', files });
    show();
    const area = screen.getAllByRole('group', { name: '等你确认' }).find(node => node.tabIndex === 0);
    expect(area).toBeDefined();
    for (const file of files) expect(area).toHaveTextContent(file);
    expect(area).not.toContainElement(button('拒绝'));
    expect(area).not.toContainElement(button('允许这一次'));
  });

  it.each(['outcome', 'approval'] as const)('keeps keyboard focus in %s details across reconnect', async waitingFor => {
    const user = userEvent.setup({ delay: null });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(160);
    const userText = 'POST https://example.org/reports';
    const detail = waitingFor === 'outcome' ? { toolName: 'http_fetch', userText, summary: userText }
      : { toolName: 'run_command', command: 'ls', summary: 'ls' };
    const { items } = methods['conversations.list'].result.parse({
      items: [{ id: 'cloud', title: 'Report', location: 'cloud', locationCurrent: true, updatedAt: 1, contentRevision: 1,
        status: 'waiting', waitingFor, pending: { id: 'item', revision: 0, detail } }],
      deletedIds: [], deletedCursor: 0,
    });
    const state = useCloudTaskStore.getState;
    state().setConversations(items, connected);
    vi.mocked(cloudConnection.getSnapshot).mockReturnValue({ ...connected, status: 'offline' });
    show();
    const target = waitingFor === 'outcome' ? button('查看详细信息')
      : screen.getByRole('group', { name: '操作确认' });
    target.focus();
    const reconnect = { ...connected, revision: 2 };
    vi.mocked(cloudConnection.getSnapshot).mockReturnValue(reconnect);
    act(() => state().setConversations(items, reconnect));
    passSettleInterval();
    expect.soft(target).toHaveFocus();
    if (waitingFor === 'outcome') {
      const enter = user.keyboard('{Enter}');
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await enter;
      expect.soft(screen.queryByText(userText)).toBeInTheDocument();
    }
    expect(call).not.toHaveBeenCalled();
    vi.mocked(cloudConnection.getSnapshot).mockReturnValue({ ...reconnect, status: 'offline' });
    act(() => state().setConversations(items, reconnect));
    expect(target).toHaveFocus();
  });

  it.each(['question', 'outcome'] as const)('holds the %s until this connection reads the wait', async (kind) => {
    let notify!: () => void;
    vi.spyOn(cloudConnection, 'subscribe').mockImplementation(listener => {
      notify = listener;
      return () => {};
    });
    const detail = kind === 'question' ? { payload: { questions: [question, { ...question, multiSelect: true }] } } : outcome;
    const items = [{ id: 'cloud', title: 'Report', location: 'cloud', locationCurrent: true, updatedAt: 1, contentRevision: 1,
      status: 'waiting', waitingFor: kind, pending: { id: 'item', revision: 0, detail } } as const];
    const state = useCloudTaskStore.getState;
    state().setConversations(items, connected);
    show();
    const q = getI18n().userQuestion;
    if (kind === 'question') {
      await press(/Word/);
      passSettleInterval();
      await press(/PDF/);
      await press(/其他/);
      fireEvent.change(screen.getByPlaceholderText(q.otherInputPlaceholder), { target: { value: 'CSV' } });
      screen.getByPlaceholderText(q.otherInputPlaceholder).focus();
    }
    const reconnect = { ...connected, revision: 2 };
    for (const snapshot of [{ ...connected, status: 'offline' as const }, reconnect]) {
      vi.mocked(cloudConnection.getSnapshot).mockReturnValue(snapshot);
      act(notify);
      passSettleInterval();
      if (kind === 'question') {
        expect(screen.getByPlaceholderText(q.otherInputPlaceholder)).toHaveAttribute('readonly');
        for (const label of [/Word/, /其他/, /跳过/, q.submitButton, q.prevQuestion]) {
          expect(button(label)).toHaveAttribute('aria-disabled', 'true');
          await press(label);
        }
        fireEvent.keyDown(button(/Word/), { key: 'Enter' });
      } else {
        for (const label of ['已经完成，继续', '再做一次', '停止任务']) expect(button(label)).toBeDisabled();
      }
      expect(screen.getByText(snapshot.status === 'offline' ? /服务器没有在线/ : '正在读取请求…')).toBeVisible();
      expect(call).not.toHaveBeenCalled();
    }
    act(() => state().setConversations(items, reconnect));
    passSettleInterval();
    if (kind === 'question') {
      expect(screen.getByPlaceholderText(q.otherInputPlaceholder)).toHaveValue('CSV');
      expect(screen.getByPlaceholderText(q.otherInputPlaceholder)).toHaveFocus();
      await press(q.submitButton);
      expect(call).toHaveBeenCalledExactlyOnceWith('questions.answer', {
        ...request, questionId: 'item', answer: JSON.stringify([['Word'], ['PDF', 'CSV']]),
      });
    } else {
      expect(button('已经完成，继续')).toHaveFocus();
      await press('已经完成，继续');
      expect(call).toHaveBeenCalledExactlyOnceWith('outcomes.resolve', { ...request, opId: 'item', choice: 'completed' });
    }
  });

  it('asks where the results go only once nothing waits for an answer', () => {
    const item = { id: 'cloud', title: 'Report', location: 'cloud', locationCurrent: true, updatedAt: 1, contentRevision: 1 } as const;
    const state = useCloudTaskStore.getState;
    useCloudTaskStore.setState({ needsFolder: { local: true } });
    state().setConversations([{ ...item, status: 'waiting', waitingFor: 'approval', pending: { id: 'a', revision: 1, detail: { command: 'ls' } } }]);
    show();
    const { chooseSaveLocation } = getI18n().cloud;
    expect(card()).toHaveTextContent('ls');
    expect(screen.queryByRole('button', { name: chooseSaveLocation })).toBeNull();
    act(() => { state().setConversations([{ ...item, updatedAt: 2, status: 'finished' }]); });
    expect(document.querySelector('[data-approval-card]')).toBeNull();
    expect(screen.getByRole('button', { name: chooseSaveLocation })).toBeInTheDocument();
    act(() => { useCloudTaskStore.setState({ needsFolder: {} }); });
  });

  it('shows and submits an approval from the conversation list alone', async () => {
    useCloudTaskStore.getState().setConversations([{
      id: 'cloud', title: '清理旧草稿', location: 'cloud', locationCurrent: true, updatedAt: 1, contentRevision: 1,
      status: 'waiting', waitingFor: 'approval',
      pending: { id: 'listed-approval', revision: 3, detail: { summary: '删除草稿', command: 'rm draft.txt' } },
    }]);
    show();
    const dialog = card();
    expect(dialog).toHaveTextContent('删除草稿');
    expect(dialog).toHaveTextContent('rm draft.txt');
    await press('允许这一次');
    expect(call).toHaveBeenCalledExactlyOnceWith('approvals.decide', {
      ...request, approvalId: 'listed-approval', revision: 3, allow: true,
    });
  });

  it.each([
    [false, '↑↓ 移动 · Enter 选择 · 再按 Enter 提交'],
    [true, '↑↓ 移动 · Enter 选中或取消 · Tab 移到「提交」后按 Enter'],
  ] as const)('explains cloud keys for multiSelect=%s', (multiSelect, keys) => {
    waitForItem('question', { payload: { questions: [{ ...question, multiSelect }] } });
    render(<CloudTaskStatus conversationId="local" />, { wrapper: DesignSystemProvider });
    expect(screen.getByText(/^↑↓/).textContent).toBe(keys + ' · 也可直接在下方输入');
  });

  it('shows the question, description and options and sends one answer once', async () => {
    const result = pendingReply();
    waitForItem('question', { payload: { questions: [question] } });
    show();
    expect(screen.getByRole('group', { name: question.question })).toHaveTextContent('方便打印');
    await press(/PDF/);
    expect(call).not.toHaveBeenCalled();
    await press(getI18n().userQuestion.submitButton);
    expect(button(/Word/)).toHaveAttribute('aria-disabled', 'true');
    await press(/Word/);
    expect(call).toHaveBeenCalledExactlyOnceWith('questions.answer', { ...request, questionId: 'item', answer: 'PDF' });
    expect(on).toHaveBeenCalledWith({ serverId: 'server', deviceId: 'desktop', dataEpoch: 'epoch-1' });
    await act(async () => result.resolve({ ok: true }));
  });

  it.each(['button', 'Escape'] as const)('closes a question without an answer with its %s, once', async (way) => {
    const reply = pendingReply();
    waitForItem('question', { payload: { questions: [question] } });
    show();
    const close = async () => {
      if (way === 'button') await press(getI18n().userQuestion.close);
      else await act(async () => { fireEvent.keyDown(screen.getByRole('group', { name: question.question }), { key: 'Escape' }); });
    };
    await close();
    expect(button(getI18n().userQuestion.close)).toHaveAttribute('aria-disabled', 'true');
    await close();
    expect(call).toHaveBeenCalledExactlyOnceWith('questions.answer', { ...request, questionId: 'item', answer: null });
    await act(async () => reply.resolve({ ok: true }));
    expect(screen.queryByRole('group', { name: question.question })).toBeNull();
  });

  it('sends a single multiple-choice answer as text', async () => {
    waitForItem('question', { payload: { questions: [{ ...question, multiSelect: true }] } });
    show();
    await press(/Word/);
    await press(/PDF/);
    await press(getI18n().userQuestion.submitButton);
    expect(call).toHaveBeenCalledExactlyOnceWith('questions.answer', {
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
    expect(call).toHaveBeenCalledExactlyOnceWith('questions.answer', {
      ...request, questionId: 'item', answer: JSON.stringify([['Word'], ['PDF', 'Word']]),
    });
  });

  it.each([['已经完成，继续', 'completed'], ['再做一次', 'retry'], ['停止任务', 'stop']])('resolves %s', async (name, choice) => {
    waitForItem('outcome', outcome);
    show();
    expect(screen.getByText('不确定这一步有没有完成')).toBeInTheDocument();
    expect(screen.getByText(outcome.userText)).toBeInTheDocument();
    expect(screen.getByText(/已经做好的文件会保留/)).toBeInTheDocument();
    expect(button('已经完成，继续')).toHaveFocus();
    await press(name);
    if (choice === 'retry') {
      expect(call).not.toHaveBeenCalled();
      await confirmRetry();
    }
    expect(call).toHaveBeenCalledExactlyOnceWith('outcomes.resolve', { ...request, opId: 'item', choice });
  });

  it('keeps a server request out of the summary and sends nothing on cancel', async () => {
    const userText = 'POST https://example.org/reports';
    waitForItem('outcome', { userText, toolName: 'http_fetch', summary: 'https://example.org/reports' });
    show();
    expect(screen.getByText('向外部网站提交数据')).toBeInTheDocument();
    expect(screen.queryByText(/example.org/)).toBeNull();
    await press('再做一次');
    passSettleInterval();
    await press('取消');
    expect(button('再做一次')).toBeEnabled();
    expect(call).not.toHaveBeenCalled();
  });

  it('hides technical details and discards a retry for a replaced wait', async () => {
    const userText = 'POST https://example.org/reports';
    waitForItem('outcome', { toolName: 'http_fetch', userText, summary: '提交周报' });
    show();
    expect(screen.getByText('提交周报')).toBeInTheDocument();
    expect(screen.getByText(/服务器刚才重启或中断/)).toBeInTheDocument();
    expect(screen.queryByText(userText)).toBeNull();
    await press('查看详细信息');
    expect(screen.getByText(userText)).toBeInTheDocument();
    await press('再做一次');
    waitForItem('outcome', outcome, 1);
    await confirmRetry();
    expect(call).not.toHaveBeenCalled();
  });

  it.each(['approval', 'outcome'] as const)('announces %s without taking focus from a draft', (kind) => {
    const announce = vi.fn();
    render(<DesignSystemProvider>
      <TextField data-chat-composer="" defaultValue="draft" />
      <CloudTaskStatus conversationId="local" onArrivedWithoutFocus={announce} />
    </DesignSystemProvider>);
    const field = screen.getByRole('textbox');
    noteComposerDraft(screen, true);
    field.focus();
    waitForItem(kind, kind === 'approval' ? { path: '/notes' } : outcome);
    expect(field).toHaveFocus();
    expect(announce).toHaveBeenCalledWith(expect.objectContaining({ question: expect.stringContaining(kind === 'approval' ? '/notes' : outcome.userText) }));
    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud', state: 'running' }));
    expect(announce).toHaveBeenLastCalledWith(null);
  });

  it('blocks duplicate decisions and retires the handled card until a new revision', async () => {
    const result = pendingReply();
    waitForItem('approval', { summary: '访问网站', site: 'example.org' });
    show();
    expect(card()).toHaveTextContent('example.org');
    await press('允许这一次');
    expect(button('允许这一次')).toHaveAttribute('aria-disabled', 'true');
    await press('拒绝');
    expect(call).toHaveBeenCalledTimes(1);
    await act(async () => result.reject(handled));
    expect(screen.getByText('已处理')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    waitForItem('approval', { summary: '删除文件' }, 1);
    passSettleInterval();
    expect(screen.queryByText('已处理')).toBeNull();
    await press('拒绝');
    expect(call).toHaveBeenLastCalledWith('approvals.decide', { ...request, revision: 1, approvalId: 'item', allow: false });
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
    expect(call).toHaveBeenCalledTimes(1);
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
    await confirmRetry();
    waitForItem('question', { payload: { questions: [question] } });
    await act(async () => result.reject(handled));
    expect(screen.getByText(question.question)).toBeInTheDocument();
    expect(screen.queryByText('已处理')).toBeNull();
    expect(useToastStore.getState().toasts.at(-1)?.title).toBe('已处理');
  });

  it('reports a disconnect and waits for a fresh list before retrying', async () => {
    let notify!: () => void;
    vi.spyOn(cloudConnection, 'subscribe').mockImplementation(listener => {
      notify = listener;
      return () => {};
    });
    call.mockRejectedValueOnce(new CloudDisconnectedError());
    const items = [{
      id: 'cloud', title: 'Report', location: 'cloud', locationCurrent: true, updatedAt: 1, contentRevision: 1,
      status: 'waiting', waitingFor: 'outcome', pending: { id: 'item', revision: 0, detail: outcome },
    } as const];
    useCloudTaskStore.getState().setConversations(items, connected);
    show();
    await press('停止任务');
    expect(useToastStore.getState().toasts.at(-1)?.title).toBe(getI18n().cloud.serverOffline);
    expect(button('停止任务')).toBeDisabled();
    const reconnect = { ...connected, revision: 2 };
    vi.mocked(cloudConnection.getSnapshot).mockReturnValue(reconnect);
    act(notify);
    expect(screen.getByText('正在读取请求…')).toBeVisible();
    expect(button('停止任务')).toBeDisabled();
    act(() => useCloudTaskStore.getState().setConversations(items, reconnect));
    passSettleInterval();
    await press('停止任务');
    expect(call).toHaveBeenCalledTimes(2);
  });
});
