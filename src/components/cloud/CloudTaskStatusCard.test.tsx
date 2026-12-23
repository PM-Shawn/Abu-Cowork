// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { closeCloudTakeover, getCloudTakeoverState } from '@/core/cloud/takeover';
import { getI18n, setLanguage } from '@/i18n';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { useChatStore } from '@/stores/chatStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useScheduleStore } from '@/stores/scheduleStore';
import TaskProgressPanel from '@/components/panel/TaskProgressPanel';
import { useCloudTaskStore, type CloudSendState } from '@/stores/cloudTaskStore';
import { useRunLocationStore } from '@/stores/runLocationStore';
import { pendingDatabase } from '@/test/pendingDatabase';
import { uploadRecordAnswers } from '@/test/uploadRecordAnswers';
import type { UploadRecord } from '@/core/cloud/uploadRecords';
import { scriptedConnection, scriptedServer } from '@/test/cloudLink';
import { CLOSE_REMOVED } from '@/core/cloud/client';
import { sendCloudTaskFromConversation } from '@/core/cloud/cloudTaskRuntime';
import { runFailureReason } from '@abu/protocol';
import { runFailureText } from '@/core/cloud/runFailure';
import CloudTaskStatus, { CloudTaskFailure } from './CloudTaskStatusCard';
import ConversationLocationBadge from './ConversationLocationBadge';

const LOCAL_ID = 'local-1';
const TASK = { message: '整理这个文件夹', permissionMode: 'smart' as const, model: { providerId: 'p', modelId: 'm' } };

function emptyStore() {
  useCloudTaskStore.setState({
    runHistory: {}, concurrency: undefined,
    links: {}, writeBackTurns: {}, uploadRequests: {}, conversations: {}, sends: {}, needsFolder: {}, resultFiles: {}, cloudFolders: [],
  });
}

function send(patch: Partial<CloudSendState>): CloudSendState {
  return {
    phase: 'uploading',
    sentBytes: 0,
    totalBytes: 0,
    request: { task: TASK, localFolderPath: '/Users/demo/reports', attachments: [], messageId: 'm1' },
    ...patch,
  };
}

function renderStatus(onRunHere = vi.fn()) {
  render(
    <DesignSystemProvider>
      <CloudTaskFailure conversationId={LOCAL_ID} onRunHere={onRunHere} onRetry={vi.fn()} />
      <CloudTaskStatus conversationId={LOCAL_ID} />
    </DesignSystemProvider>,
  );
  return onRunHere;
}

describe('ConversationLocationBadge', () => {
  beforeEach(() => setLanguage('zh-CN'));
  afterEach(() => {
    cleanup();
    setLanguage('system');
  });

  it('shows 云端 for cloud conversations and 这台电脑 for local conversations', () => {
    const { rerender } = render(
      <DesignSystemProvider>
        <ConversationLocationBadge location="cloud" />
      </DesignSystemProvider>,
    );
    expect(screen.getByTestId('conversation-location-badge')).toHaveTextContent('云端');

    rerender(
      <DesignSystemProvider>
        <ConversationLocationBadge location="local" />
      </DesignSystemProvider>,
    );
    expect(screen.getByTestId('conversation-location-badge')).toHaveTextContent('这台电脑');
  });
});

/** This computer is paired with the server its cloud task is on. */
const PAIRED: CloudSnapshot = { status: 'connected', revision: 1, server: { serverId: 's', deviceId: 'd', serverName: 'S', serverEndpointId: 'ep' } };

describe('CloudTaskStatus', () => {
  beforeEach(() => {
    setLanguage('zh-CN');
    emptyStore();
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue(PAIRED);
  });
  afterEach(() => {
    cleanup();
    emptyStore();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    useScheduleStore.setState({ cloudTasks: {} });
    useChatStore.setState({ activeConversationId: null, conversations: {} });
    useSettingsStore.setState({ systemSettingsOpen: false });
    setLanguage('system');
  });

  it('keeps upload progress out of the composer', () => {
    useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'preparing' }));
    renderStatus();
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();

    act(() => {
      useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'uploading', sentBytes: 4 * 1024 * 1024, totalBytes: 8 * 1024 * 1024 }));
    });
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
  });

  it('follows the linked cloud task: queue place, hand-off, a wait for the person, its end and a failure', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'queued', queuePosition: 3 });
    renderStatus();
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'running' }));
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'waiting', waitingFor: 'approval' }));
    expect(screen.getByText('等你确认')).toBeInTheDocument();

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'finished' }));
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'stopped' }));
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'failed' }));
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
    expect(screen.getByText('发送失败')).toBeInTheDocument();
  });

  it('keeps capacity and cloud settings out of the composer', () => {
    const store = useCloudTaskStore.getState();
    store.link(LOCAL_ID, 'task', 's');
    store.applyRunState({ conversationId: 'task', state: 'queued', queuePosition: 0 });
    renderStatus();
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
    act(() => useCloudTaskStore.setState({ concurrency: { serverId: 's', revision: 1, limit: 2 } }));
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
  });

  it('shows current cloud tools and plans in progress without a composer timer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(85000);
    const store = useCloudTaskStore.getState();
    store.link(LOCAL_ID, 'task', 's');
    store.applyRunState({ conversationId: 'task', state: 'running', runId: 'run' });
    const showTool = (name: string) => useChatStore.setState({
      activeConversationId: LOCAL_ID,
      conversations: { [LOCAL_ID]: {
        id: LOCAL_ID, createdAt: 1, updatedAt: 2, title: '报告', status: 'running',
        messages: [
          { id: 'u', role: 'user', timestamp: 1, content: '报告' },
          { id: 'a', role: 'assistant', timestamp: 2, content: '', toolCalls: [
            { id: 'plan', name: 'report_plan', input: { steps: [{ content: '整理数据', status: 'completed' }, { content: '汇总' }] }, result: '已记录执行计划：2个步骤', hidden: true },
            { id: 'tool', name, input: {} },
          ] },
        ],
      } },
    });
    showTool('read_file');
    renderStatus();
    render(<DesignSystemProvider><TaskProgressPanel /></DesignSystemProvider>);
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
    expect(screen.getByText('读取文件')).toBeInTheDocument();
    expect(screen.getByText('整理数据')).toBeInTheDocument();
    expect(screen.getByText('1/2')).toBeInTheDocument();
    expect(screen.queryByText(/^\d+:\d+$/)).toBeNull();
    act(() => {
      showTool('internal__tool');
      useScheduleStore.setState({ cloudTasks: { report: {
        id: 'report', name: 'Report', prompt: 'Summarize', status: 'active', location: 'cloud', timezone: 'Asia/Shanghai',
        schedule: { frequency: 'daily', time: { hour: 9, minute: 0 } }, createdAt: 1, updatedAt: 2, totalRuns: 1,
        runs: [{ id: 'run', scheduledTaskId: 'report', conversationId: 'task', startedAt: 1000, status: 'running' }],
      } } });
    });
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
    expect(screen.queryByText(/internal/)).toBeNull();
    expect(screen.queryByText('01:24')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.queryByText('01:25')).toBeNull();
    act(() => store.applyRunState({ conversationId: 'task', state: 'retrying' }));
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
    expect(screen.queryByText('01:25')).toBeNull();
  });

  it('keeps an accepted snapshot when a later cloud plan is rejected and a previous tool has no result', () => {
    const store = useCloudTaskStore.getState();
    store.link(LOCAL_ID, 'task', 's');
    store.applyRunState({ conversationId: 'task', state: 'running' });
    useChatStore.setState({
      activeConversationId: LOCAL_ID,
      conversations: { [LOCAL_ID]: {
        id: LOCAL_ID, createdAt: 1, updatedAt: 2, title: '报告', status: 'running',
        messages: [
          { id: 'a', role: 'assistant', content: '', timestamp: 1,
            plannedSteps: [{ index: 1, description: '整理数据', status: 'in_progress' }],
            toolCalls: [{ id: 'tool', name: 'read_file', input: {} }] },
          { id: 'u', role: 'user', content: '继续', timestamp: 2 },
          { id: 'b', role: 'assistant', content: '', timestamp: 3, toolCalls: [
            { id: 'plan', name: 'report_plan', input: { steps: [{ content: '删除文件' }] },
              hidden: true, result: getI18n().toolResult.memory.planRejected },
          ] },
        ],
      } },
    });
    renderStatus();
    render(<DesignSystemProvider><TaskProgressPanel /></DesignSystemProvider>);
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
    expect(screen.queryByText('删除文件')).toBeNull();
    expect(screen.getByText('整理数据')).toBeInTheDocument();
  });

  it('keeps unread until display, keeps results after dismissal and hides completion on return', () => {
    const store = useCloudTaskStore.getState();
    store.link(LOCAL_ID, 'task', 's');
    const finish = () => {
      store.applyRunState({ conversationId: 'task', state: 'running' });
      store.applyRunState({ conversationId: 'task', state: 'finished' });
    };
    finish();
    store.setNeedsFolder(LOCAL_ID, true);
    renderStatus();
    expect(screen.queryByText('已完成')).toBeNull();
    expect(useCloudTaskStore.getState().runHistory.task?.unread).toBe(true);
    act(() => store.markRunRead('task'));
    expect(screen.queryByText('已完成')).toBeNull();
    expect(screen.getByText('选择存放位置')).toBeInTheDocument();
    cleanup();
    finish();
    renderStatus();
    expect(screen.queryByText('已完成')).toBeNull();
    act(() => store.markRunRead('task'));
    cleanup();
    renderStatus();
    expect(screen.queryByText('已完成')).toBeNull();
    expect(screen.getByText('选择存放位置')).toBeInTheDocument();
  });

  it.each([
    ['zh-CN', '下一步需要这台电脑', '需要读取任务文件夹以外的周报文件'],
    ['en-US', 'Next step needs this computer', 'Read the report outside the task folder'],
  ] as const)('shows the reason only while waiting for a local step in %s', (locale, label, reason) => {
    setLanguage(locale);
    const store = useCloudTaskStore.getState();
    store.link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    const wait = { conversationId: 'cloud-1', state: 'waiting', waitingFor: 'localStep' } as const;
    store.applyRunState({ ...wait, pendingDetail: { reason: `  ${reason}  ` } });
    renderStatus();
    expect(screen.getByRole('status')).toContainElement(screen.getByText(label));
    expect(screen.getByRole('status')).toContainElement(screen.getByText(reason));
    expect(screen.getByRole('status')).toHaveTextContent(locale === 'zh-CN' ? '允许远程控制这台电脑' : 'remote control');
    act(() => store.applyRunState({ ...wait, pendingDetail: { reason: 'Run read_device_file on the computer', toolName: 'read_device_file' } }));
    expect(screen.getByRole('status')).toHaveTextContent(locale === 'zh-CN' ? '读取电脑上的文件' : 'Read a file on this computer');

    for (const value of [undefined, '   ', 42]) {
      act(() => store.applyRunState({ ...wait, pendingDetail: { reason: value, summary: 'read_device_file' } }));
      expect(screen.getByRole('status')).toHaveTextContent(label);
      expect(screen.getByRole('status')).not.toHaveTextContent(/read_device_file|42/);
    }
    act(() => store.applyRunState({ ...wait, waitingFor: 'login', pendingDetail: { site: 'example.org', reason } }));
    expect(screen.getByRole('status')).toHaveTextContent('example.org');
    expect(screen.queryByText(reason)).toBeNull();
  });

  it('shows the failure reason under the message when supplied', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'running' });
    renderStatus();
    const status = () => screen.getByText('发送失败').parentElement!;
    for (const reason of runFailureReason.options) {
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', runId: 'r1', state: 'failed', reason }));
      expect(status()).toHaveTextContent(`发送失败${runFailureText(reason)}`);
    }

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'running' }));
    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', runId: 'r2', state: 'failed' }));
    expect(status().textContent).toBe('发送失败');
  });

  it('shows the reason of a failed run the conversation list reports', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().setConversations([{
      id: 'cloud-1', title: '整理', location: 'cloud', locationCurrent: true, status: 'failed', updatedAt: 1, contentRevision: 1, reason: 'environmentLost',
    }]);
    renderStatus();
    expect(screen.getByText(runFailureText('environmentLost'))).toBeInTheDocument();
  });

  it('offers 在云端浏览器里接管 beside a wait for a sign-in, a verification or a payment, and opens it for the cloud conversation', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'waiting', waitingFor: 'approval' });
    renderStatus();
    expect(screen.queryByRole('button', { name: '在云端浏览器里接管' })).toBeNull();

    for (const waitingFor of ['login', 'verification', 'payment'] as const) {
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'waiting', waitingFor }));
      expect(screen.getByRole('button', { name: '在云端浏览器里接管' })).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole('button', { name: '在云端浏览器里接管' }));
    expect(getCloudTakeoverState()).toEqual({ open: true, conversationId: 'cloud-1' });
    act(() => closeCloudTakeover());
  });

  it('shows what the model service answered for a failed run and leaves it out of a failed send', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'failed' }, PAIRED.server!.serverId);
    render(
      <DesignSystemProvider>
        <CloudTaskFailure conversationId={LOCAL_ID} details={{ status: 400, summary: 'Rejected' }} onRunHere={vi.fn()} onRetry={vi.fn()} />
      </DesignSystemProvider>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('发送失败HTTP 400Rejected');
    act(() => useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'failed', failure: { kind: 'offline' } })));
    expect(screen.getByRole('alert')).toHaveTextContent('服务器没有在线');
    expect(screen.getByRole('alert')).not.toHaveTextContent('HTTP 400');
  });

  it('offers retry and runs the failed message on this computer on request', async () => {
    useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null });
    const deleteMessagesFrom = vi.spyOn(useChatStore.getState(), 'deleteMessagesFrom').mockImplementation(() => {});
    useRunLocationStore.setState({ lastRunLocation: 'cloud' });
    useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'failed', failure: { kind: 'offline' } }));
    const onRunHere = renderStatus();

    expect(screen.getByText('服务器没有在线')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '改用这台电脑' }));
    await waitFor(() => expect(onRunHere).toHaveBeenCalledWith('整理这个文件夹'));
    expect(deleteMessagesFrom).toHaveBeenCalledWith(LOCAL_ID, 'm1');
    expect(useRunLocationStore.getState().lastRunLocation).toBe('local');
    expect(useCloudTaskStore.getState().sends[LOCAL_ID]).toBeUndefined();
    deleteMessagesFrom.mockRestore();
  });

  it('passes the goal objective to onRunHere when switching a failed /goal cloud upload to this computer', async () => {
    useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null });
    const deleteMessagesFrom = vi.spyOn(useChatStore.getState(), 'deleteMessagesFrom').mockImplementation(() => {});
    useRunLocationStore.setState({ lastRunLocation: 'cloud' });
    useCloudTaskStore.getState().setSend(LOCAL_ID, send({
      phase: 'failed',
      failure: { kind: 'offline' },
      request: {
        task: { ...TASK, message: '整理报表', goal: { objective: '整理报表' } } as never,
        localFolderPath: '/Users/demo/reports',
        attachments: [],
        messageId: 'm1',
      },
    }));
    const onRunHere = renderStatus();

    fireEvent.click(screen.getByRole('button', { name: '改用这台电脑' }));
    await waitFor(() => expect(onRunHere).toHaveBeenCalledWith('整理报表', '整理报表'));
    expect(deleteMessagesFrom).toHaveBeenCalledWith(LOCAL_ID, 'm1');
    expect(useRunLocationStore.getState().lastRunLocation).toBe('local');
    deleteMessagesFrom.mockRestore();
  });

  it('runs an offline first message here without a repeat confirmation when no create request left', async () => {
    vi.useFakeTimers({ now: 1000 });
    const records: UploadRecord[] = [];
    const host = uploadRecordAnswers(records);
    vi.stubGlobal('__ABU_SHELL__', { cloud: async (action: string, request: Record<string, unknown>) =>
      ({ ok: true, value: host[action](request) }) });
    const endpoint = PAIRED.server!;
    const server = scriptedServer(endpoint);
    const connection = scriptedConnection(endpoint, server.transport);
    vi.mocked(cloudConnection.getSnapshot).mockImplementation(connection.getSnapshot);
    try {
      await connection.start();
      server.drop();
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.getSnapshot().status).toBe('offline');
      await sendCloudTaskFromConversation(connection, LOCAL_ID, { task: TASK, localFolderPath: null, messageId: 'm1', attachments: [] });
      expect(server.sent('tasks.create')).toEqual([]);
      const onRunHere = renderStatus();
      expect(screen.getByText('发送失败')).toBeVisible();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '改用这台电脑' })));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(onRunHere).toHaveBeenCalledExactlyOnceWith(TASK.message);
      expect(records[0].creating).toBeUndefined();
      expect(records[0].state).toBe('abandoning');
      expect(useCloudTaskStore.getState().sends[LOCAL_ID]).toBeUndefined();
    } finally { connection.stop(); }
  });

  it.each([true, false])('requires confirmation after device removal with a lost create receipt (record present %s)', async present => {
    vi.useFakeTimers({ now: 1000 });
    const record = {
      kind: 'upload' as const, serverId: 's', task: TASK, scan: null, state: 'uploading' as const,
      workspace: { kind: 'empty' as const }, localConversationId: LOCAL_ID, messageId: 'm1',
      clientRequestId: '224aa727-5000-4000-8000-000000000001', uploadId: null, confirmed: [], putRequestIds: {},
      commitRequestId: '224aa727-5000-4000-8000-000000000002', createRequestId: '224aa727-5000-4000-8000-000000000003',
    };
    const database = pendingDatabase();
    const host = vi.fn(async (action, request) => {
      if (action === 'upload.prepare') return { ok: true, value: record };
      if (action === 'upload.update') {
        const marked = { ...record, ...request.patch };
        if (present) database.putUpload(marked);
        return { ok: true, value: marked };
      }
      return { ok: true, value: database.dispatch(action, request) };
    });
    vi.stubGlobal('__ABU_SHELL__', { cloud: host });
    const endpoint = PAIRED.server!;
    const server = scriptedServer(endpoint);
    let removed = false;
    const connection = scriptedConnection(endpoint, {
      open: async target => {
        const link = await server.transport.open(target);
        return removed ? { ...link, read: async () => ({ closeCode: CLOSE_REMOVED }) } : link;
      },
    });
    server.answerWith(method => {
      expect(method).toBe('tasks.create');
      server.drop();
      return undefined;
    });
    vi.mocked(cloudConnection.getSnapshot).mockImplementation(connection.getSnapshot);
    try {
      await connection.start();
      await sendCloudTaskFromConversation(connection, LOCAL_ID, { task: TASK, localFolderPath: null, messageId: 'm1', attachments: [] });
      expect(server.sent('tasks.create')).toMatchObject([{ clientRequestId: record.createRequestId, message: TASK.message }]);
      expect(connection.getSnapshot().status).toBe('offline');
      removed = true;
      await connection.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.getSnapshot().status).toBe('unpaired');
      database.restart();
      const onRunHere = renderStatus();
      const choose = () => fireEvent.click(screen.getByRole('button', { name: '改用这台电脑' }));
      await act(async () => choose());
      expect(onRunHere).not.toHaveBeenCalled();
      expect(host).toHaveBeenCalledWith('ops.get', { kind: 'createTask', serverId: 's', requestId: record.createRequestId, uploadKey: record.clientRequestId });
      expect(screen.getByText(getI18n().cloud.mayHaveRun)).toBeVisible();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '取消' })));
      expect(onRunHere).not.toHaveBeenCalled();
      await act(async () => choose());
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '再做一次' })));
      expect(onRunHere).toHaveBeenCalledTimes(1);
    } finally { connection.stop(); }
  });

  it('asks before running locally when the create receipt is missing offline', async () => {
    const record = {
      kind: 'upload' as const, serverId: 's', task: TASK, scan: null, state: 'uploading' as const, creating: true, clientRequestId: 'r',
      uploadId: null, confirmed: [], putRequestIds: {}, commitRequestId: 'commit', createRequestId: 'create',
    };
    vi.stubGlobal('__ABU_SHELL__', { cloud: vi.fn(async (action: string) => ({
      ok: true, value: action === 'upload.list' ? [record] : { ...record, state: 'abandoning' },
    })) });
    const snapshot = vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({
      status: 'offline', revision: 1, server: { serverId: 's', deviceId: 'd', serverName: 'S', serverEndpointId: 'ep' },
    });
    try {
      useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'failed', failure: { kind: 'offline' }, record: { ...record, creating: undefined } }));
      const onRunHere = renderStatus();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '改用这台电脑' })));
      expect(onRunHere).not.toHaveBeenCalled();
      expect(screen.getByText(getI18n().cloud.mayHaveRun)).toBeVisible();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '再做一次' })));
      expect(onRunHere).toHaveBeenCalledTimes(1);
    } finally { snapshot.mockRestore(); vi.unstubAllGlobals(); }
  });

  it('runs here once while forgetting a failed cloud upload', async () => {
    useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const record = {
      kind: 'upload' as const, serverId: 's', task: TASK, scan: null, state: 'uploading' as const, clientRequestId: 'r',
      uploadId: null, confirmed: [], putRequestIds: {}, commitRequestId: 'commit', createRequestId: 'create',
    };
    let kept = record as { state: string };
    const host = vi.fn(async (action: string) => {
      if (action === 'upload.list') return { ok: true, value: [kept] };
      if (action === 'upload.update') {
        kept = { ...kept, state: 'abandoning' };
        return { ok: true, value: kept };
      }
      await gate;
      return { ok: true, value: null };
    });
    vi.stubGlobal('__ABU_SHELL__', { cloud: host });
    const snapshot = vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({
      status: 'connected', revision: 1, server: { serverId: 's', deviceId: 'd', serverName: 'S', serverEndpointId: 'ep' },
    });
    const abort = vi.spyOn(cloudConnection, 'call').mockResolvedValue({ ok: true });
    try {
      useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'failed', failure: { kind: 'offline' }, record }));
      const onRunHere = renderStatus();
      const button = screen.getByRole('button', { name: '改用这台电脑' });
      fireEvent.click(button);
      expect.soft(button).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(button);
      await act(async () => { release(); });
      expect(abort).toHaveBeenCalledExactlyOnceWith('uploads.abort', { beginRequestId: 'r', clientRequestId: expect.any(String) });
      // The record notes that it is being given up before the server is asked, then goes.
      expect(host.mock.calls.map(([action]) => action)).toEqual(['upload.list', 'upload.list', 'upload.update', 'upload.list', 'upload.forget']);
      expect(onRunHere).toHaveBeenCalledTimes(1);
    } finally {
      abort.mockRestore();
      snapshot.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('says why a cloud folder refused an attachment held there in another spelling', () => {
    useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'failed', failure: { kind: 'nameConflict' } }));
    renderStatus();
    expect(screen.getByText('和另一个文件只差大小写或写法，在有些电脑上会被当成同一个文件')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
  });

  it('says a folder of the same name is in the cloud folder when it refused an attachment for that', () => {
    useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'failed', failure: { kind: 'nameTakenByFolder' } }));
    renderStatus();
    expect(screen.getByText('已经有同名的文件夹')).toBeInTheDocument();
  });

  it('says a file of the same name is in the cloud folder when it holds the name of a folder on the way', () => {
    useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'failed', failure: { kind: 'nameTakenByFile' } }));
    renderStatus();
    expect(screen.getByText('已经有同名的文件')).toBeInTheDocument();
  });

  it('shows both sizes and retry when the folder does not fit', () => {
    useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'noSpace', neededBytes: 20 * 1024 * 1024, freeBytes: 5 * 1024 * 1024 }));
    renderStatus();
    const status = screen.getByText('发送失败').parentElement!;
    expect(status).toHaveTextContent('20.0 MB');
    expect(status).toHaveTextContent('5.0 MB');
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '改用这台电脑' })).toBeInTheDocument();
  });

  it('names the missing workspace when its path is known', () => {
    useCloudTaskStore.setState({ conversations: {
      'cloud-1': { id: 'cloud-1', location: 'cloud', title: '周报', status: 'finished', origin: { deviceId: 'office', path: '/work/reports' }, updatedAt: 1 },
    } });
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().setNeedsFolder(LOCAL_ID, true);
    renderStatus();
    expect(screen.getByText('原来的文件夹「/work/reports」不在了，请选择结果存放的位置。')).toBeVisible();
  });

  it('names the folder the task was sent from before a list of the server gives it', () => {
    const { conversationIndex } = useChatStore.getState();
    useChatStore.setState({ conversationIndex: {
      [LOCAL_ID]: { id: LOCAL_ID, title: '周报', createdAt: 1, updatedAt: 1, messageCount: 1, workspacePath: '/work/reports' },
    } });
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'finished' }, PAIRED.server!.serverId);
    useCloudTaskStore.getState().setNeedsFolder(LOCAL_ID, true);
    renderStatus();
    expect(screen.getByText('原来的文件夹「/work/reports」不在了，请选择结果存放的位置。')).toBeVisible();
    useChatStore.setState({ conversationIndex });
  });

  it('asks where to put the results when the original folder is gone', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().setNeedsFolder(LOCAL_ID, true);
    renderStatus();
    expect(screen.getByText('原文件夹已移走或改名，请选择存放位置。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '选择存放位置' })).toBeInTheDocument();
  });

  it('tells which files were saved beside a changed file and which were kept', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().addWriteBackTurn(LOCAL_ID, {
      loopId: null,
      asideNames: { 'report.md': 'report（云端）.md' },
      keptFiles: ['notes.txt'],
    });
    renderStatus();
    expect(screen.getByText('report.md 在电脑上也改过，云端版本另存为 report（云端）.md')).toBeInTheDocument();
    expect(screen.getByText('云端删除了 notes.txt，它在电脑上改过，已保留')).toBeInTheDocument();
  });

  it('lists the files a write-back left in the cloud under 没有写回的文件', () => {
    useCloudTaskStore.getState().addWriteBackTurn(LOCAL_ID, {
      loopId: null,
      asideNames: {},
      keptFiles: [],
      excluded: [{ name: 'Report.md', reason: 'nameConflict' }, { name: 'pipe', reason: 'special' }],
    });
    renderStatus();
    expect(screen.queryByRole('button', { name: '不上传的文件（2）' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '没有写回的文件（2）' }));
    expect(screen.getByText('Report.md')).toHaveAttribute('title', 'Report.md');
    expect(screen.getByText('pipe')).toBeInTheDocument();
    expect(screen.getAllByText('和另一个文件只差大小写或写法，在有些电脑上会被当成同一个文件')).toHaveLength(1);
  });

  it('lists the result files of a task without a folder with 保存到电脑', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().setResultFiles(LOCAL_ID, [
      { kind: 'created', path: 'summary.md', size: 2048, executable: false, newSha256: 'a'.repeat(64) },
    ]);
    renderStatus();
    const list = screen.getByRole('list', { name: '保存到电脑' });
    expect(screen.getByText('summary.md')).toHaveAttribute('title', 'summary.md');
    expect(screen.queryByText('全部保存到电脑')).toBeNull();
    expect(list).toHaveTextContent('2.0 KB');
    expect(screen.getByRole('button', { name: '保存到电脑' })).toBeInTheDocument();
  });

  it('saves all results through one folder choice and respects cancellation', async () => {
    const store = useCloudTaskStore.getState();
    store.link(LOCAL_ID, 'task', 's');
    store.setResultFiles(LOCAL_ID, ['sub/a.md', 'b.md'].map(path => ({
      kind: 'created', path, size: 42, executable: false, newSha256: 'a'.repeat(64),
    })));
    let folder: string | null = null;
    const host = vi.fn(async (action: string, input: { name: string }) => {
      if (action === 'file.chooseFolder') return { ok: true, value: folder };
      if (action === 'writeBack.cached') return { ok: true, value: true };
      if (action === 'file.save') return { ok: true, value: { placed: true, path: input.name } };
      throw new Error(action);
    });
    vi.stubGlobal('__ABU_SHELL__', { cloud: host });
    renderStatus();
    expect(screen.getByText('产出 2 个文件')).toBeInTheDocument();
    const save = screen.getByRole('button', { name: '全部保存到电脑' });
    await act(async () => { fireEvent.click(save); });
    expect(host).toHaveBeenCalledTimes(1);
    host.mockClear();
    folder = '/reports';
    await act(async () => { fireEvent.click(save); });
    expect(host.mock.calls.map(([action]) => action)).toEqual(['file.chooseFolder', 'writeBack.cached', 'file.save', 'writeBack.cached', 'file.save']);
    expect(host.mock.calls[2][1]).toMatchObject({ folder, name: 'a.md' });
    expect(host.mock.calls[4][1]).toMatchObject({ folder, name: 'b.md' });
  });
});
