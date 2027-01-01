// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { events, methods } from '@abu/protocol';
import { DesignSystemProvider } from '@/components/ds/provider';
import { cloudConnection } from '@/core/cloud/connection';
import * as storage from '@/core/session/conversationStorage';
import ChatView from '@/components/chat/ChatView';
import { getLanguageSetting, initLanguage } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useProjectStore } from '@/stores/projectStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { fakeRequests } from '@/test/cloudRequests';
import Sidebar from './Sidebar';
import { conversationRowElement } from './conversationRowFocus';

// The delete of a cloud conversation is a record of its own (`conversationDeletion.contract.test.ts`).
// Here it is a boundary that does on this computer what its end does.
vi.mock('@/core/cloud/conversationDeletion', async (original) => ({
  ...await original<typeof import('@/core/cloud/conversationDeletion')>(),
  deleteCloudConversation: async (cloudId: string) => {
    const localId = Object.entries(tasks().links).find(([, link]) => link.cloudId === cloudId)?.[0];
    tasks().forgetConversation(cloudId, { deletedHere: true });
    if (localId) {
      await invoke('background_command_stop_conversation', { conversationId: localId });
      chat().deleteConversation(localId);
    }
    return 'deleted';
  },
}));

const chat = useChatStore.getState;
const tasks = useCloudTaskStore.getState;
const language = getLanguageSetting();
let call: ReturnType<typeof fakeRequests>['call'];
const server = { deviceId: 'office', serverId: 'server', serverName: 'Server', serverEndpointId: 'endpoint' };
const project = {
  id: 'p', name: 'Reports', workspacePath: '/reports', pinned: false, archived: false,
  createdAt: 1, updatedAt: 1, lastActiveAt: 1,
};
const row = (id: string) => conversationRowElement(id)!;
const tick = () => act(() => vi.advanceTimersByTimeAsync(20));
const show = () => render(<Sidebar />, { wrapper: DesignSystemProvider });

function local(id: string, updatedAt: number, projectId?: string) {
  const meta = { id, title: 'Report ' + id, createdAt: updatedAt, updatedAt, messageCount: 1, projectId };
  useChatStore.setState(state => {
    state.conversationIndex[id] = meta;
    state.conversations[id] = { ...meta, status: 'idle', messages: [] };
  });
}

function waiting(id: string, title: string, updatedAt = 1) {
  useCloudTaskStore.setState({ conversations: {
    ...tasks().conversations,
    [id]: { id, title, location: 'cloud', serverId: 'server', status: 'waiting', waitingFor: 'approval', updatedAt },
  } });
}

function openMenu(id: string) {
  const more = within(row(id)).getByRole('button');
  more.focus();
  fireEvent.keyDown(more, { key: 'Enter' });
}

function delayStop() {
  let release!: () => void;
  const stop = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(invoke).mockImplementation(async cmd => {
    if (cmd === 'background_command_stop_conversation') await stop;
    return 0;
  });
  return release;
}

beforeAll(async () => {
  await import('@/core/cloud/conversationDeletion');
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  initLanguage('zh-CN');
  vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({ status: 'connected', server, revision: 1, dataEpoch: 'epoch-1' });
  ({ call } = fakeRequests());
  call.mockResolvedValue({ ok: true });
  useChatStore.setState({ conversations: {}, unreadResults: {}, conversationIndex: {}, activeConversationId: null });
  useCloudTaskStore.setState({ conversations: {}, links: {}, runHistory: {} });
  useProjectStore.setState({ projects: { p: project }, expandedProjectIds: ['p'] });
  useSettingsStore.setState({ viewMode: 'chat', guideOpen: false, guideShown: true });
});

afterEach(() => {
  cleanup();
  vi.mocked(invoke).mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
  initLanguage(language);
});

describe('Waiting conversation names', () => {
  it.each([
    ['zh-CN', '正在读取对话名称…', '尚未读到对话名称，请稍后再试。', '删除对话', '导出对话'],
    ['en-US', 'Loading conversation name…', 'The conversation name is not available yet. Try again shortly.', 'Delete conversation', 'Export conversation'],
  ] as const)('updates the open %s menu when the name arrives', async (locale, title, reason, remove, share) => {
    initLanguage(locale);
    const event = events['run.state'].parse({ conversationId: 'remote', state: 'waiting', waitingFor: 'approval',
      pending: { id: 'a', revision: 2, detail: { toolName: 'run_command', command: 'ls', summary: 'ls' } } });
    tasks().applyRunState({ conversationId: event.conversationId, state: event.state, waitingFor: event.waitingFor,
      pendingId: event.pending?.id, pendingRevision: event.pending?.revision, pendingDetail: event.pending?.detail }, 'server');
    show();
    expect(within(row('remote')).getByTitle(title)).toBeVisible();
    expect(tasks().conversations.remote.title).toBe('');
    openMenu('remote');
    for (const name of [remove, share]) {
      const item = screen.getByRole('menuitem', { name });
      expect(item).toHaveAttribute('aria-disabled', 'true');
      expect(item).toHaveAttribute('title', reason);
    }
    const { items } = methods['conversations.list'].result.parse({
      items: [{ id: 'remote', title: 'April', location: 'cloud', locationCurrent: true, updatedAt: 1, contentRevision: 1,
        status: 'waiting', waitingFor: event.waitingFor, pending: event.pending }], deletedIds: [], deletedCursor: 0,
    });
    act(() => tasks().setConversations(items, cloudConnection.getSnapshot()));
    expect(tasks().conversations.remote).toMatchObject({ pendingId: 'a', pendingRevision: 2, listRevision: 1 });
    expect(within(row('remote')).getByTitle('April')).toBeVisible();
    for (const name of [remove, share]) {
      expect(screen.getByRole('menuitem', { name })).not.toHaveAttribute('aria-disabled', 'true');
    }
    fireEvent.click(screen.getByRole('menuitem', { name: remove }));
    await tick();
    expect(screen.getByRole('alertdialog')).toHaveTextContent('April');
  });

  it('uses the current name at confirmation', async () => {
    waiting('remote', 'April');
    show();
    openMenu('remote');
    fireEvent.click(screen.getByRole('menuitem', { name: '删除对话' }));
    act(() => waiting('remote', 'May'));
    await tick();
    expect(screen.getByRole('alertdialog')).toHaveTextContent('May');
  });

  it('does not confirm a name that becomes blank while closing the menu', async () => {
    waiting('remote', 'April');
    show();
    openMenu('remote');
    fireEvent.click(screen.getByRole('menuitem', { name: '删除对话' }));
    act(() => waiting('remote', '  '));
    await tick();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it('does not confirm a different cloud conversation joined to the same local row', async () => {
    local('a', 1);
    tasks().link('a', 'remote', 'server');
    waiting('remote', 'April');
    show();
    openMenu('a');
    fireEvent.click(screen.getByRole('menuitem', { name: '删除对话' }));
    act(() => {
      waiting('replacement', 'May');
      tasks().link('a', 'replacement', 'server');
    });
    await tick();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it('drops a delete when another server takes the same id before confirmation', async () => {
    waiting('remote', 'April');
    show();
    openMenu('remote');
    fireEvent.click(screen.getByRole('menuitem', { name: '删除对话' }));
    vi.mocked(cloudConnection.getSnapshot).mockReturnValue({ status: 'connected', server: { ...server, serverId: 'another' }, revision: 2, dataEpoch: 'epoch-1' });
    act(() => tasks().applyRunState({ conversationId: 'remote', state: 'waiting', waitingFor: 'approval' }, 'another'));
    await tick();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });
});

describe('Waiting projects', () => {
  it('removes a waiting task from its project until it returns to recents', async () => {
    local('a', 1, 'p');
    tasks().link('a', 'remote', 'server');
    waiting('remote', 'April');
    show();
    openMenu('a');
    expect(screen.queryByRole('menuitem', { name: /移回这台电脑/ })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: '移出项目' }));
    await tick();
    expect(chat().conversationIndex.a.projectId).toBeUndefined();
    expect(screen.getByTestId('cloud-needs-action-section')).toContainElement(row('a'));
    act(() => tasks().applyRunState({ conversationId: 'remote', state: 'running' }));
    expect(screen.queryByTestId('cloud-needs-action-section')).toBeNull();
    expect(row('a')).toBeVisible();
  });

  it('moves a waiting task into a project while keeping it in the waiting list', async () => {
    local('a', 1);
    tasks().link('a', 'remote', 'server');
    waiting('remote', 'April');
    show();
    openMenu('a');
    fireEvent.click(screen.getByRole('menuitem', { name: '移入项目' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reports' }));
    await tick();
    expect(chat().conversationIndex.a.projectId).toBe('p');
    expect(screen.getByTestId('cloud-needs-action-section')).toContainElement(row('a'));
    act(() => tasks().applyRunState({ conversationId: 'remote', state: 'running' }));
    expect(row('a')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Reports' }));
    expect(row('a')).toBeNull();
  });
});

describe('Background results', () => {
  it.each(['completed', 'error'] as const)('keeps %s when a second click supersedes a pending read', async status => {
    local('a', 1);
    local('b', 2);
    let finish!: (messages: never[]) => void;
    let start!: () => void;
    const pending = new Promise<never[]>(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => { start = resolve; });
    vi.spyOn(storage, 'loadMessages').mockImplementationOnce(() => {
      start();
      return pending;
    });
    useChatStore.setState(state => {
      delete state.conversations.a;
      state.unreadResults.a = status;
    });
    show();
    fireEvent.click(row('a'));
    await started;
    expect.soft(chat().unreadResults.a).toBe(status);
    fireEvent.click(row('b'));
    await act(async () => { finish([]); });
    expect(chat().activeConversationId).toBe('b');
    expect(chat().conversations.a).toBeDefined();
    expect(chat().unreadResults.a).toBe(status);
  });

  it.each(['completed', 'error'] as const)('shows %s in recents and projects after eviction until opened', async status => {
    local('a', 1);
    local('b', 2, 'p');
    for (let i = 3; i <= 9; i++) local(String(i), i);
    render(<><Sidebar /><ChatView /></>, { wrapper: DesignSystemProvider });
    await act(async () => {
      for (const id of ['a', 'b']) chat().setConversationStatus(id, status);
      await chat().switchConversation('9');
    });
    for (const id of ['a', 'b']) {
      expect(chat().conversations[id]).toBeUndefined();
      const mark = () => status === 'completed' ? within(row(id)).queryByLabelText('已完成') : within(row(id)).queryByText('出错了');
      expect(mark()).toBeVisible();
      await act(() => chat().loadConversation(id));
      expect(mark()).toBeVisible();
      fireEvent.click(row(id));
      await tick();
      expect(chat().activeConversationId).toBe(id);
      await act(() => chat().switchConversation('9'));
      expect(mark()).toBeNull();
    }
  });
});

describe('Deletion focus', () => {
  it('returns to the next waiting task when only the server listed the deleted task', async () => {
    waiting('remote', 'April', 3);
    waiting('other', 'Other');
    show();
    openMenu('remote');
    fireEvent.click(screen.getByRole('menuitem', { name: '删除对话' }));
    await tick();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '删除' }));
    await tick();
    expect(row('remote')).toBeNull();
    expect(row('other')).toHaveFocus();
  });

  it.each(['cancel', 'failure'])('discards the original position after %s', async outcome => {
    vi.mocked(invoke).mockImplementation(async cmd => {
      if (cmd === 'background_command_stop_conversation') throw new Error('Stop failed');
      return 1;
    });
    local('a', 2);
    local('next', 1);
    show();
    openMenu('a');
    fireEvent.click(screen.getByRole('menuitem', { name: '删除对话' }));
    await tick();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: outcome === 'cancel' ? '取消' : '删除' }));
    await tick();
    expect(chat().conversationIndex.a).toBeDefined();
    act(() => chat().deleteConversation('a'));
    expect(row('next')).not.toHaveFocus();
  });

  it('uses the waiting list even when it empties and reappears before the stop finishes', async () => {
    const release = delayStop();
    local('a', 3);
    tasks().link('a', 'remote', 'server');
    waiting('remote', 'April');
    show();
    openMenu('a');
    fireEvent.click(screen.getByRole('menuitem', { name: '删除对话' }));
    await tick();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '删除' }));
    await tick();
    expect(screen.queryByTestId('cloud-needs-action-section')).toBeNull();
    act(() => waiting('other', 'Other'));
    await act(async () => release());
    await tick();
    expect(row('other')).toHaveFocus();
  });

  it('keeps focus on a different control chosen during the stop', async () => {
    const release = delayStop();
    local('a', 3);
    local('next', 2);
    local('chosen', 1, 'p');
    show();
    openMenu('a');
    fireEvent.click(screen.getByRole('menuitem', { name: '删除对话' }));
    await tick();
    row('chosen').focus();
    await act(async () => release());
    await tick();
    expect(row('a')).toBeNull();
    expect(row('chosen')).toHaveFocus();
  });

  it.each(['recent', 'waiting', 'project'] as const)('returns to the original %s position after a delayed stop', async group => {
    const release = delayStop();
    local('a', 4, group === 'project' ? 'p' : undefined);
    local('recent', 1);
    local('project', 2, 'p');
    waiting('waiting', 'Waiting', 1);
    if (group === 'waiting') {
      tasks().link('a', 'remote', 'server');
      waiting('remote', 'April', 3);
    }
    show();
    openMenu('a');
    fireEvent.click(screen.getByRole('menuitem', { name: '删除对话' }));
    await tick();
    if (group === 'waiting') {
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '删除' }));
      await tick();
      expect(tasks().conversations.remote).toBeUndefined();
    } else {
      act(() => chat().setConversationProject('a', group === 'project' ? undefined : 'p'));
    }
    expect(invoke).toHaveBeenCalledWith('background_command_stop_conversation', { conversationId: 'a' });
    expect(row('a')).toBeVisible();
    expect(row(group)).not.toHaveFocus();
    await act(async () => release());
    await tick();
    expect(row('a')).toBeNull();
    expect(row(group)).toHaveFocus();
  });
});
