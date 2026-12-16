// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { closeCloudTakeover, getCloudTakeoverState } from '@/core/cloud/takeover';
import { setLanguage } from '@/i18n';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudSendState } from '@/stores/cloudTaskStore';
import { useRunLocationStore } from '@/stores/runLocationStore';
import { runFailureReason } from '@abu/protocol';
import { runFailureText } from '@/core/cloud/runFailure';
import CloudTaskStatus from './CloudTaskStatusCard';
import ConversationLocationBadge from './ConversationLocationBadge';

const LOCAL_ID = 'local-1';
const TASK = { message: '整理这个文件夹', permissionMode: 'smart' as const, model: { providerId: 'p', modelId: 'm' } };

function emptyStore() {
  useCloudTaskStore.setState({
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
      <CloudTaskStatus conversationId={LOCAL_ID} onRunHere={onRunHere} />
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
    setLanguage('system');
  });

  it('shows 正在上传 with sent and total sizes while the folder uploads', () => {
    useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'preparing' }));
    renderStatus();
    expect(screen.getByTestId('cloud-task-status')).toHaveTextContent('正在上传');

    act(() => {
      useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'uploading', sentBytes: 4 * 1024 * 1024, totalBytes: 8 * 1024 * 1024 }));
    });
    expect(screen.getByText('正在上传（4.0 MB / 8.0 MB）')).toBeInTheDocument();
  });

  it('follows the linked cloud task: queue place, hand-off, a wait for the person, its end and a failure', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'queued', queuePosition: 3 });
    renderStatus();
    expect(screen.getByText('排队中，前面还有 3 个任务')).toBeInTheDocument();

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'running' }));
    expect(screen.getByText('已交给云端，可以合上电脑了')).toBeInTheDocument();

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'waiting', waitingFor: 'approval' }));
    expect(screen.getByText('等你确认')).toBeInTheDocument();

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'finished' }));
    expect(screen.getByTestId('cloud-task-status')).toHaveTextContent('已结束');

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'stopped' }));
    expect(screen.getByTestId('cloud-task-status')).toHaveTextContent('已结束');

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'failed' }));
    expect(screen.getByTestId('cloud-task-status')).toHaveTextContent('出错了');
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

    for (const value of [undefined, '   ', 42]) {
      act(() => store.applyRunState({ ...wait, pendingDetail: { reason: value, summary: 'read_device_file' } }));
      expect(screen.getByRole('status').textContent).toBe(label);
    }
    act(() => store.applyRunState({ ...wait, waitingFor: 'login', pendingDetail: { site: 'example.org', reason } }));
    expect(screen.getByRole('status')).toHaveTextContent('example.org');
    expect(screen.queryByText(reason)).toBeNull();
  });

  it('shows after 出错了 the reason the server named for a failed run, and 出错了 alone without one', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'running' });
    renderStatus();
    const status = () => screen.getByTestId('cloud-task-status');
    for (const reason of runFailureReason.options) {
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', runId: 'r1', state: 'failed', reason }));
      expect(status()).toHaveTextContent(`出错了${runFailureText(reason)}`);
    }

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'running' }));
    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', runId: 'r2', state: 'failed' }));
    expect(status().textContent).toBe('出错了');
  });

  it('shows the reason of a failed run the conversation list reports', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().setConversations([{
      id: 'cloud-1', title: '整理', location: 'cloud', locationCurrent: true, status: 'failed', updatedAt: 1, contentRevision: 1, reason: 'environmentLost',
    }]);
    renderStatus();
    expect(screen.getByTestId('cloud-task-status')).toHaveTextContent(`出错了${runFailureText('environmentLost')}`);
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

  it('shows why the upload stopped, offers 重新上传, and 改用这台电脑 runs the message on this computer instead', async () => {
    useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null });
    const deleteMessagesFrom = vi.spyOn(useChatStore.getState(), 'deleteMessagesFrom').mockImplementation(() => {});
    useRunLocationStore.setState({ lastRunLocation: 'cloud' });
    useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'failed', failure: { kind: 'offline' } }));
    const onRunHere = renderStatus();

    expect(screen.getByText('上传失败：服务器没有在线')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新上传' })).toBeInTheDocument();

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
    expect(screen.getByText('上传失败：和另一个文件只差大小写或写法，在有些电脑上会被当成同一个文件')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新上传' })).toBeInTheDocument();
  });

  it('says a folder of the same name is in the cloud folder when it refused an attachment for that', () => {
    useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'failed', failure: { kind: 'nameTakenByFolder' } }));
    renderStatus();
    expect(screen.getByText('上传失败：已经有同名的文件夹')).toBeInTheDocument();
  });

  it('says a file of the same name is in the cloud folder when it holds the name of a folder on the way', () => {
    useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'failed', failure: { kind: 'nameTakenByFile' } }));
    renderStatus();
    expect(screen.getByText('上传失败：已经有同名的文件')).toBeInTheDocument();
  });

  it('shows both sizes when the folder does not fit, with 改用这台电脑 and no 重新上传', () => {
    useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'noSpace', neededBytes: 20 * 1024 * 1024, freeBytes: 5 * 1024 * 1024 }));
    renderStatus();
    const status = screen.getByTestId('cloud-task-status');
    expect(status).toHaveTextContent('20.0 MB');
    expect(status).toHaveTextContent('5.0 MB');
    expect(screen.queryByRole('button', { name: '重新上传' })).toBeNull();
    expect(screen.getByRole('button', { name: '改用这台电脑' })).toBeInTheDocument();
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
    expect(screen.getByText('Report.md')).toBeInTheDocument();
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
    expect(list).toHaveTextContent('summary.md');
    expect(list).toHaveTextContent('2.0 KB');
    expect(screen.getByRole('button', { name: '保存到电脑' })).toBeInTheDocument();
  });
});
