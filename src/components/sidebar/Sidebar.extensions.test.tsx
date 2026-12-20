// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DesignSystemProvider } from '@/components/ds/provider';
import { keepClosingLayersOnScreen } from '@/test/dsWindows';
import { initLanguage } from '@/i18n';
import { useSettingsStore } from '@/stores/settingsStore';
import { usePluginStore } from '@/stores/pluginStore';
import { useAppStore } from '@/stores/appStore';
import { LABS_APPS } from '@/core/labs/registry';
import { DEFAULT_APP_CONFIG } from '@/data/defaultAppConfig';
import { GENERAL_APP_ID, type AppDefinition } from '@/types/app';
import { cloudConnection } from '@/core/cloud/connection';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';

// The sidebar's main navigation carries ONE entry for the Extensions view —
// 「扩展」 / "Extensions" — which replaced the retired 工具箱 / Toolbox. This
// file pins the entry's label, that it opens the view, and that the
// plugin-update dot rides on it; it also pins the sidebar frame (no painted
// background, entry order, the selected entry) and the Recents row menu.
// Everything else the sidebar renders (projects, modals, account menu) is stubbed.

const chat = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
}));

vi.mock('@/stores/chatStore', () => {
  const useChatStore = (selector: (state: Record<string, unknown>) => unknown) => selector(chat.state);
  useChatStore.getState = () => chat.state;
  return { useChatStore };
});
vi.mock('@/stores/projectStore', () => ({
  useProjectStore: (selector: (state: Record<string, unknown>) => unknown) => selector({
    projects: {
      p1: { id: 'p1', name: 'Launch plan', archived: false },
      p2: { id: 'p2', name: 'Old work', archived: true },
    },
    addConversationToProject: vi.fn(),
    removeConversationFromProject: vi.fn(),
  }),
}));
vi.mock('@/stores/noticeBadgeStore', () => ({
  useNoticeBadgeStore: (selector: (state: Record<string, unknown>) => unknown) => selector({ clear: vi.fn() }),
}));
vi.mock('@/stores/inboxStore', () => ({
  useInboxStore: (selector: (state: Record<string, unknown>) => unknown) => selector({ getPendingCount: () => 0 }),
}));
vi.mock('@/components/common/GuideModal', () => ({ default: () => null }));
vi.mock('@/components/common/ProfileEditModal', () => ({ default: () => null }));
vi.mock('@/components/sidebar/AccountMenu', () => ({ default: () => null }));
vi.mock('@/components/sidebar/ProjectsSection', async () => {
  const { Button } = await import('@/components/ds/button');
  return {
    default: ({ onCreateProject }: { onCreateProject: () => void }) => <Button onClick={onCreateProject}>Stub: create a project</Button>,
  };
});
// Stands in for the create project window: in the page whether open or closed, as the real one is.
vi.mock('@/components/common/CreateProjectDialog', async () => {
  const { Button } = await import('@/components/ds/button');
  return {
    default: ({ open, onClose }: { open: boolean; onClose: () => void }) => (
      <div data-testid="create-project-window" data-open={String(open)}>
        <Button onClick={onClose}>Stub: close the window</Button>
      </div>
    ),
  };
});
// Stands in for the export window: it shows which conversation it was opened for.
vi.mock('@/components/share/ShareExportDialog', () => ({
  default: ({ convId }: { convId: string }) => <div data-testid="share-export-window" data-conversation={convId} />,
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', () => ({ readTextFile: vi.fn() }));
vi.mock('@/utils/platform', () => ({ isMacOS: () => true, isWindows: () => false }));
const handoff = vi.hoisted(() => ({
  handoffToCloud: vi.fn(async (_id: string) => {}),
  moveBackToThisComputer: vi.fn(async (_id: string) => {}),
  cancelHandoff: vi.fn(async (_id: string) => {}),
  getHandoffDeviceConnectors: vi.fn(async (_id: string): Promise<{ id: string; name: string }[]> => []),
}));
vi.mock('@/core/cloud/handoff', () => handoff);

import Sidebar from './Sidebar';
import { UNDO_OFFER_MS } from './undoOffer';
import ToasterMount from '@/components/common/ToasterMount';
import { setToastPlacesForDecision, useToastStore } from '@/stores/toastStore';

const CONVERSATION = { id: 'c1', title: 'Quarterly summary', createdAt: 1, messageCount: 2 };

function resetChat(overrides: Record<string, unknown> = {}) {
  chat.state = {
    conversationIndex: {},
    conversations: {},
    unreadResults: {},
    loadFailures: {},
    activeConversationId: null,
    startNewConversation: vi.fn(),
    switchConversation: vi.fn(),
    deleteConversation: vi.fn(),
    renameConversation: vi.fn(),
    clearCompletedStatus: vi.fn(),
    exportConversation: vi.fn(),
    importConversation: vi.fn(),
    loadConversation: vi.fn(),
    setConversationProject: vi.fn(),
    ...overrides,
  };
}

function renderSidebar() {
  return render(<Sidebar />, { wrapper: DesignSystemProvider });
}

function mainNav(): HTMLElement {
  return screen.getByRole('navigation', { name: 'Main navigation' });
}

beforeAll(() => {
  // happy-dom lacks the pointer-capture and scroll APIs Radix menus call.
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
});

describe('Sidebar — Extensions entry', () => {
  beforeEach(() => {
    initLanguage('zh-CN');
    resetChat();
    useSettingsStore.setState({ viewMode: 'chat', activeExtensionsTab: 'plugins', guideOpen: false });
    usePluginStore.setState({ updateAvailableKeys: [], updateAvailableCount: 0 });
  });
  afterEach(() => cleanup());

  it('shows a single 「扩展」 entry and no 「工具箱」', () => {
    renderSidebar();
    const nav = within(mainNav());
    expect(nav.getByRole('button', { name: '扩展' })).toBeInTheDocument();
    expect(nav.queryByRole('button', { name: /工具箱|插件/ })).not.toBeInTheDocument();
  });

  it('reads "Extensions" in en-US', () => {
    initLanguage('en-US');
    renderSidebar();
    expect(within(mainNav()).getByRole('button', { name: 'Extensions' })).toBeInTheDocument();
    expect(within(mainNav()).queryByRole('button', { name: 'Toolbox' })).not.toBeInTheDocument();
  });

  it('opens the Extensions view on its default (plugins) tab', () => {
    useSettingsStore.setState({ activeExtensionsTab: 'mcp' });
    renderSidebar();
    fireEvent.click(within(mainNav()).getByRole('button', { name: '扩展' }));
    expect(useSettingsStore.getState().viewMode).toBe('extensions');
    expect(useSettingsStore.getState().activeExtensionsTab).toBe('plugins');
  });

  it('carries the plugin-update count when updates are available', () => {
    // The sidebar entry is the only permanently visible one, so it is where a
    // user who never opens the market learns an update exists.
    usePluginStore.setState({ updateAvailableKeys: ['a@market', 'b@market', 'c@market'], updateAvailableCount: 3 });
    renderSidebar();
    const badge = within(mainNav()).getByTestId('extensions-update-badge');
    expect(badge).toHaveTextContent('3');
    expect(badge).toHaveAttribute('aria-label', '3 个插件可更新');
  });

  it('names itself for a screen reader, pluralised, on an element that can hold a name', () => {
    initLanguage('en-US');
    usePluginStore.setState({ updateAvailableCount: 1 });
    renderSidebar();
    const one = within(mainNav()).getByTestId('extensions-update-badge');
    // A bare <span> is a generic element: an `aria-label` on it is not
    // guaranteed to be exposed at all. `role="status"` both allows the name
    // and makes the badge the polite live region it actually is.
    expect(one).toHaveAttribute('role', 'status');
    expect(one).toHaveAttribute('aria-label', '1 plugin update available');

    cleanup();
    usePluginStore.setState({ updateAvailableCount: 2 });
    renderSidebar();
    expect(within(mainNav()).getByTestId('extensions-update-badge'))
      .toHaveAttribute('aria-label', '2 plugin updates available');
  });

  it('caps the count at 9+', () => {
    usePluginStore.setState({ updateAvailableCount: 12 });
    renderSidebar();
    expect(within(mainNav()).getByTestId('extensions-update-badge')).toHaveTextContent('9+');
  });

  it('shows nothing when there is no update', () => {
    renderSidebar();
    expect(within(mainNav()).queryByTestId('extensions-update-badge')).toBeNull();
  });
});

describe('Sidebar — frame and navigation', () => {
  beforeEach(() => {
    initLanguage('zh-CN');
    resetChat();
    useSettingsStore.setState({ viewMode: 'chat', guideOpen: false });
    usePluginStore.setState({ updateAvailableKeys: [], updateAvailableCount: 0 });
  });
  afterEach(() => cleanup());

  it('paints no background of its own, so the desk shows through', () => {
    renderSidebar();
    const root = mainNav().parentElement!;
    expect(root.className.split(/\s+/).filter((name) => name.startsWith('bg-'))).toEqual([]);
  });

  // An app adds its web pages after Abu's own entries; it never takes one away.
  it('keeps Abu\'s entries inside an app and lists the app\'s pages after them', () => {
    const shop: AppDefinition = {
      appId: 'shop@m', name: '店铺', version: '1.0.0', origin: { kind: 'market', market: 'm' }, plugins: [],
      config: {
        ...DEFAULT_APP_CONFIG,
        allowedOrigins: ['https://erp.example.com', 'https://scm.example.com'],
        nav: { items: [
          { id: 'scm', title: '供应链', order: 2, target: 'url:https://scm.example.com/' },
          { id: 'erp', title: 'ERP', order: 1, target: 'url:https://erp.example.com/' },
        ] },
      },
    };
    useSettingsStore.setState({ labs: { [LABS_APPS]: true } });
    useAppStore.setState({ addedApps: [shop], managedApps: {}, selectedAppId: shop.appId });
    renderSidebar();
    const names = within(mainNav()).getAllByRole('button').map((button) => button.textContent);
    expect(names).toEqual(['新任务', '专家', '扩展', '自动化', 'ERP', '供应链']);
    act(() => useSettingsStore.setState({ labs: { [LABS_APPS]: false } }));
    expect(within(mainNav()).getAllByRole('button').map((button) => button.textContent)).toEqual(['新任务', '专家', '扩展', '自动化']);
    useAppStore.setState({ addedApps: [], selectedAppId: GENERAL_APP_ID });
    useSettingsStore.setState({ labs: {} });
  });

  it('keeps the entries, their names and their order', () => {
    renderSidebar();
    const names = within(mainNav()).getAllByRole('button').map((button) => button.textContent);
    expect(names).toEqual(['新任务', '专家', '扩展', '自动化']);
    expect(within(mainNav()).getByRole('button', { name: '新任务' })).toHaveAttribute('data-sidebar-action', 'new-task');
    expect(within(mainNav()).getByRole('button', { name: '专家' })).toHaveAttribute('data-testid', 'sidebar-team');
  });

  it('marks 新任务 as the current view on a blank chat, and only it', () => {
    renderSidebar();
    const current = within(mainNav()).getAllByRole('button').filter((button) => button.getAttribute('aria-current') === 'page');
    expect(current.map((button) => button.textContent)).toEqual(['新任务']);
    expect(current[0]).toHaveClass('bg-fill-selected');
  });

  it('moves the current mark to the view the user opened', () => {
    useSettingsStore.setState({ viewMode: 'automation' });
    renderSidebar();
    const nav = within(mainNav());
    expect(nav.getByRole('button', { name: '自动化' })).toHaveAttribute('aria-current', 'page');
    expect(nav.getByRole('button', { name: '新任务' })).not.toHaveAttribute('aria-current');
  });

  it('marks no entry while an existing task is open', () => {
    resetChat({ activeConversationId: 'c1', conversationIndex: { c1: CONVERSATION } });
    renderSidebar();
    expect(within(mainNav()).getAllByRole('button').filter((button) => button.hasAttribute('aria-current'))).toEqual([]);
  });

  it('lists the task the user last wrote in first, whenever it was created', () => {
    resetChat({
      conversationIndex: {
        c1: { ...CONVERSATION, lastUserMessageAt: 900 },
        c2: { id: 'c2', title: 'Travel plan', createdAt: 500, lastUserMessageAt: 500, messageCount: 1 },
      },
    });
    renderSidebar();
    const older = screen.getByText('Quarterly summary');
    const newer = screen.getByText('Travel plan');
    expect(older.compareDocumentPosition(newer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows the Tasks header and its import action by name', () => {
    renderSidebar();
    expect(screen.getByRole('button', { name: '任务' })).toHaveClass('text-ui-sm', 'font-medium', 'text-label-tertiary');
    // The hover reveal only adds opacity classes; the button keeps its own colour transition.
    expect(screen.getByRole('button', { name: '导入会话' })).toHaveClass('opacity-0', 'transition-colors', 'duration-fast');
  });
});

describe('Sidebar — Recents row menu', () => {
  beforeEach(() => {
    initLanguage('zh-CN');
    resetChat({ conversationIndex: { c1: CONVERSATION } });
    useSettingsStore.setState({ viewMode: 'chat', guideOpen: false });
    usePluginStore.setState({ updateAvailableKeys: [], updateAvailableCount: 0 });
  });
  afterEach(() => cleanup());

  it('clears local completion when the user is already reading the conversation', () => {
    resetChat({ activeConversationId: 'c1', conversationIndex: { c1: CONVERSATION }, unreadResults: { c1: 'completed' } });
    renderSidebar();
    expect(screen.queryByLabelText('已完成')).toBeNull();
    expect(chat.state.clearCompletedStatus).toHaveBeenCalledWith('c1');
  });

  it.each(['completed', 'error'])('keeps a local %s indicator until the row is opened', (status) => {
    vi.useFakeTimers();
    try {
      resetChat({ conversationIndex: { c1: CONVERSATION }, unreadResults: { c1: status } });
      renderSidebar();
      act(() => vi.advanceTimersByTime(11000));
      expect(chat.state.clearCompletedStatus).not.toHaveBeenCalled();
      if (status === 'completed') expect(screen.getByLabelText('已完成')).toHaveClass('bg-success');
      else expect(screen.getByText('出错了')).toBeVisible();
      fireEvent.click(screen.getByTitle('Quarterly summary'));
      expect(chat.state.clearCompletedStatus).toHaveBeenCalledWith('c1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the row menu from 更多操作 without opening the task', async () => {
    const user = userEvent.setup();
    renderSidebar();
    await user.click(screen.getByRole('button', { name: '更多操作' }));
    const menu = await screen.findByRole('menu');
    expect(menu).toHaveAccessibleName('更多操作');
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      '重命名', '导出对话', '移入项目', '删除对话',
    ]);
    // An open menu hides the rest of the page from screen readers.
    expect(screen.getByRole('button', { name: '更多操作', hidden: true })).toHaveAttribute('aria-expanded', 'true');
    expect(chat.state.switchConversation).not.toHaveBeenCalled();
  });

  describe('with a server connected', () => {
    beforeEach(() => {
      vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({
        status: 'connected', server: { deviceId: 'office', serverId: 'server', serverName: '我的服务器', serverEndpointId: 'e1' }, revision: 1,
      });
      vi.spyOn(cloudConnection, 'subscribe').mockReturnValue(() => {});
    });
    afterEach(() => {
      vi.restoreAllMocks();
      useCloudTaskStore.setState({ conversations: {}, links: {}, runHistory: {} });
      handoff.handoffToCloud.mockClear();
    });

    it('asks before deleting a waiting task listed only by the server', async () => {
      resetChat();
      const item = {
        id: 'remote', title: 'Weekly report', location: 'cloud', status: 'waiting', waitingFor: 'approval',
        updatedAt: 1, serverId: 'server', listRevision: 1,
      } as const;
      useCloudTaskStore.setState({ conversations: { remote: item } });
      renderSidebar();
      fireEvent.contextMenu(screen.getByTitle('Weekly report'));
      const remove = screen.getByRole('menuitem', { name: '删除对话' });
      expect(remove).not.toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(remove);
      const question = await screen.findByRole('alertdialog');
      expect(question).toHaveTextContent('Weekly report');
      fireEvent.keyDown(question, { key: 'Escape' });
      expect(chat.state.deleteConversation).not.toHaveBeenCalled();
      expect(useCloudTaskStore.getState().conversations.remote).toBe(item);
    });

    it('moves waiting rows back to recents after approval and keeps their location and menu', async () => {
      const user = userEvent.setup();
      const store = useCloudTaskStore.getState();
      store.link('c1', 'remote', 'server');
      store.applyRunState({ conversationId: 'remote', state: 'waiting', waitingFor: 'approval' });
      renderSidebar();
      expect(screen.queryByText('暂无会话')).toBeNull();
      const section = screen.getByRole('region', { name: '等你处理' });
      expect(within(section).getByTitle('Quarterly summary')).toBeVisible();
      await user.click(within(section).getByRole('button', { name: '更多操作' }));
      expect(screen.getByRole('menuitem', { name: '重命名' })).toBeVisible();
      await user.keyboard('{Escape}');
      act(() => store.applyRunState({ conversationId: 'remote', state: 'running' }));
      expect(screen.queryByRole('region', { name: '等你处理' })).toBeNull();
      expect(screen.getByTitle('在云端运行')).toBeVisible();
      expect(screen.getByText('运行中')).toBeVisible();
      act(() => store.applyRunState({ conversationId: 'remote', state: 'finished' }));
      expect(screen.getByTitle('Quarterly summary')).toHaveClass('font-medium');
      vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({ ...cloudConnection.getSnapshot(), status: 'offline' });
      act(() => store.markRunRead('remote'));
      expect(screen.getByTitle('在云端运行 · 服务器没有在线')).toBeVisible();
    });

    it('offers 交给云端继续 for a task on this computer and starts it once the menu has gone', async () => {
      const user = userEvent.setup();
      renderSidebar();
      await user.click(screen.getByRole('button', { name: '更多操作' }));
      const menu = await screen.findByRole('menu');
      expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
        '重命名', '导出对话', '移入项目', '交给云端继续', '删除对话',
      ]);
      await user.click(within(menu).getByRole('menuitem', { name: '交给云端继续' }));
      expect(screen.queryByRole('menu')).toBeNull();
      await waitFor(() => expect(handoff.handoffToCloud).toHaveBeenCalledExactlyOnceWith('c1'));
      expect(chat.state.switchConversation).not.toHaveBeenCalled();
    });

    describe('the conversations of another computer paired with the same server', () => {
      const mirror = (id: string, title: string, updatedAt: number, owner: Partial<CloudConversationState> = {}): CloudConversationState => ({
        id, title, updatedAt, location: 'device', status: 'finished', serverId: 'server', listRevision: 1,
        deviceId: 'home', deviceName: '老张的台式机', remoteControl: 'disabled', ...owner,
      });
      const listedUnder = { serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1' };
      const rowTexts = () => [...document.querySelectorAll('[data-conversation-row]')].map((row) => row.textContent);
      beforeEach(() => {
        vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({ hello: { dataEpoch: 'epoch-1' } as never, correction: 0 });
      });
      afterEach(() => useCloudTaskStore.setState({ conversations: {}, links: {}, listedUnder: undefined }));

      it('lists mirrors by last change and offers only export in their menu', async () => {
        resetChat({ activeConversationId: 'm1', conversationIndex: { c1: { ...CONVERSATION, lastUserMessageAt: 500 } } });
        useCloudTaskStore.setState({
          listedUnder,
          conversations: {
            m1: mirror('m1', 'Client list', 900),
            m2: mirror('m2', 'Old notes', 100),
            // This computer's own conversation on the server, a cloud task and one of another server are no other computer's.
            own: mirror('own', 'Synced here', 950, { deviceId: 'office', deviceName: 'Office' }),
            task: mirror('task', 'In the cloud', 950, { location: 'cloud', deviceId: undefined, deviceName: undefined }),
            elsewhere: mirror('elsewhere', 'Other server', 950, { serverId: 'old-server' }),
          },
        });
        const user = userEvent.setup();
        renderSidebar();
        const rows = [...document.querySelectorAll<HTMLElement>('[data-conversation-row]')];
        expect(rows.map((row) => row.textContent)).toEqual([
          'Client list老张的台式机', expect.stringContaining('Quarterly summary'), 'Old notes老张的台式机',
        ]);
        expect(within(rows[0]).getByTitle('Client list')).toBeVisible();
        expect(within(rows[0]).getByTitle('老张的台式机').querySelector('svg')).toBeTruthy();
        expect(within(rows[0]).getByTitle('老张的台式机').closest('.bg-surface')?.closest('[aria-current]')).toHaveClass('bg-fill-selected');
        await user.click(within(rows[0]).getByRole('button', { name: '更多操作' }));
        const menu = screen.getByRole('menu');
        expect(within(menu).getAllByTitle('只能在「老张的台式机」上修改或删除')).toHaveLength(2);
        for (const item of within(menu).getAllByRole('menuitem')) {
          expect(item.getAttribute('aria-disabled') === 'true').toBe(item.textContent !== '导出对话');
        }
        await user.keyboard('{Escape}');
        await user.click(rows[0]);
        expect(chat.state.switchConversation).toHaveBeenCalledExactlyOnceWith('m1');
        expect(useSettingsStore.getState().viewMode).toBe('chat');
        fireEvent.contextMenu(rows[0]);
        await user.click(screen.getByRole('menuitem', { name: '导出对话' }));
        expect(screen.getByTestId('share-export-window')).toHaveAttribute('data-conversation', 'm1');
        expect(chat.state.loadConversation).not.toHaveBeenCalled();
      });

      it('leaves out one this computer holds a conversation of its own for', () => {
        resetChat({ conversationIndex: { local: { id: 'local', title: 'Moved here', createdAt: 1, messageCount: 1 } } });
        useCloudTaskStore.setState({
          listedUnder,
          conversations: {
            m1: mirror('m1', 'Client list', 900), local: mirror('local', 'Moved here', 900), m2: mirror('m2', 'Client notes', 800),
          },
          links: { mine: { cloudId: 'm1', serverId: 'server' } },
        });
        renderSidebar();
        expect(rowTexts()).toEqual(['Client notes老张的台式机', expect.stringContaining('Moved here')]);
      });

      it('shows none until the list is read again after this computer is paired again or the server data is restored', () => {
        resetChat();
        useCloudTaskStore.setState({ listedUnder, conversations: { m1: mirror('m1', 'Client list', 900) } });
        const shown = () => {
          const { unmount } = renderSidebar();
          const texts = rowTexts();
          unmount();
          return texts;
        };
        expect(shown()).toEqual(['Client list老张的台式机']);
        // Paired again, this computer is a new device of the server.
        vi.mocked(cloudConnection.getSnapshot).mockReturnValue({
          status: 'connected', server: { deviceId: 'office-again', serverId: 'server', serverName: '我的服务器', serverEndpointId: 'e1' }, revision: 2,
        });
        expect(shown()).toEqual([]);
        useCloudTaskStore.setState({ listedUnder: { ...listedUnder, deviceId: 'office-again' } });
        expect(shown()).toEqual(['Client list老张的台式机']);
        // A backup restored on the server starts another data epoch.
        vi.mocked(cloudConnection.connectionClock).mockReturnValue({ hello: { dataEpoch: 'epoch-2' } as never, correction: 0 });
        expect(shown()).toEqual([]);
        useCloudTaskStore.setState({ listedUnder: { ...listedUnder, deviceId: 'office-again', dataEpoch: 'epoch-2' } });
        expect(shown()).toEqual(['Client list老张的台式机']);
      });
    });
  });

  it('lists the projects inside the 移入项目 submenu', async () => {
    const user = userEvent.setup();
    renderSidebar();
    await user.click(screen.getByRole('button', { name: '更多操作' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).queryByRole('menuitem', { name: 'Launch plan' })).toBeNull();
    await user.click(within(menu).getByRole('menuitem', { name: '移入项目' }));
    const project = await screen.findByRole('menuitem', { name: 'Launch plan' });
    const submenu = project.closest('[role="menu"]');
    expect(submenu).not.toBe(menu);
    expect(submenu).toHaveAttribute('data-electron-no-drag');
  });

  it('moves the task into a project without also opening it', async () => {
    const user = userEvent.setup();
    renderSidebar();
    await user.click(screen.getByRole('button', { name: '更多操作' }));
    await user.click(await screen.findByRole('menuitem', { name: '移入项目' }));
    // Choose it from the keyboard: happy-dom has no layout for Radix's pointer path into
    // a submenu. The pointer path is covered by the real shell check.
    await user.keyboard('{ArrowRight}');
    expect(await screen.findByRole('menuitem', { name: 'Launch plan' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(chat.state.setConversationProject).toHaveBeenCalledWith('c1', 'p1');
    expect(chat.state.switchConversation).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  describe('rename', () => {
    // The rename field mounts from Radix's focus-scope timer once the menu has gone.
    beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
    afterEach(() => { vi.useRealTimers(); });

    it('renames in place from 更多操作 and keeps the field focused after the menu closes', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderSidebar();
      await user.click(screen.getByRole('button', { name: '更多操作' }));
      await user.click(await screen.findByRole('menuitem', { name: '重命名' }));
      await act(() => vi.runOnlyPendingTimersAsync());
      const field = screen.getByRole('textbox', { name: '重命名' });
      await act(() => vi.runOnlyPendingTimersAsync());
      expect(field).toHaveFocus();
      await user.clear(field);
      await user.type(field, 'Q3 summary{Enter}');
      expect(chat.state.renameConversation).toHaveBeenCalledWith('c1', 'Q3 summary');
    });

    it('renames from the right-click menu and keeps the field focused', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderSidebar();
      const row = screen.getByText('Quarterly summary').closest<HTMLElement>('[role="button"]')!;
      act(() => row.focus());
      fireEvent.contextMenu(row);
      await user.click(await screen.findByRole('menuitem', { name: '重命名' }));
      await act(() => vi.runOnlyPendingTimersAsync());
      const field = screen.getByRole('textbox', { name: '重命名' });
      await act(() => vi.runOnlyPendingTimersAsync());
      expect(field).toHaveFocus();
      expect(field.closest('[role="button"]')).toHaveAttribute('tabindex', '0');
    });
  });

  // The export window is a dialog that gives the focus back to where it was when it opened, so
  // it opens from the menu's close-focus hook, after the menu has returned the focus.
  describe('export', () => {
    beforeEach(() => {
      // The menu's close-focus hook runs from a timer; the tests run it themselves.
      vi.useFakeTimers();
      resetChat({ conversationIndex: { c1: CONVERSATION }, loadConversation: vi.fn(async () => undefined) });
    });
    afterEach(() => { vi.useRealTimers(); });

    const openRowMenu = () => {
      const more = screen.getByRole('button', { name: '更多操作' });
      act(() => more.focus());
      fireEvent.pointerDown(more, { button: 0 });
      return more;
    };

    it('reads the conversation and opens the window only once the menu has gone, with the focus back on the row button', async () => {
      renderSidebar();
      const more = openRowMenu();

      fireEvent.click(screen.getByRole('menuitem', { name: '导出对话' }));
      expect(chat.state.loadConversation).not.toHaveBeenCalled();
      expect(screen.queryByTestId('share-export-window')).toBeNull();

      await act(() => vi.runOnlyPendingTimersAsync());
      expect(chat.state.loadConversation).toHaveBeenCalledWith('c1');
      expect(screen.getByTestId('share-export-window')).toHaveAttribute('data-conversation', 'c1');
      expect(more).toHaveFocus();
    });

    it('opens no window for a choice made in a menu that was opened again before it had gone', async () => {
      const fades = keepClosingLayersOnScreen();
      renderSidebar();
      const more = openRowMenu();
      fireEvent.click(screen.getByRole('menuitem', { name: '导出对话' }));

      // Still on the page, fading: the row button opens it again.
      fireEvent.pointerDown(more, { button: 0 });
      fades.mockRestore();
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      await act(() => vi.runOnlyPendingTimersAsync());

      expect(screen.queryByRole('menu')).toBeNull();
      expect(chat.state.loadConversation).not.toHaveBeenCalled();
      expect(screen.queryByTestId('share-export-window')).toBeNull();
    });
  });

  // The offer is a notification like any other: it is in the app's list, so it takes a press
  // while a window is open and follows the list's rules.
  describe('the undo offer after a delete', () => {
    const OTHER = { id: 'c2', title: 'Travel plan', createdAt: 2, messageCount: 1 };
    const offer = () => within(screen.getByRole('region', { name: '通知' })).queryByText('对话已删除')?.closest('li') ?? null;
    const clearNotices = () => {
      for (const toast of useToastStore.getState().toasts) useToastStore.getState().removeToast(toast.id);
    };
    const renderSidebar = () => render(<><Sidebar /><ToasterMount /></>, { wrapper: DesignSystemProvider });
    beforeEach(() => {
      // Time moves only when a test moves it: the offer's five seconds are counted, not waited for.
      vi.useFakeTimers();
      // Testing Library waits one zero-length timer after each user action and moves a fake
      // clock itself only through a global named `jest`; this hands it Vitest's clock.
      vi.stubGlobal('jest', { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) });
      clearNotices();
      resetChat({
        conversationIndex: { c1: CONVERSATION, c2: OTHER },
        exportConversation: vi.fn((id: string) => `{"id":"${id}"}`),
      });
    });
    afterEach(() => {
      act(() => clearNotices());
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    it('is a notification with 撤销, and the press brings the conversation back', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderSidebar();
      await deleteRow(user, 'Quarterly summary');
      expect(chat.state.deleteConversation).toHaveBeenCalledWith('c1');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(useToastStore.getState().toasts.map((toast) => [toast.type, toast.title, toast.duration, toast.actions?.map((action) => action.label)]))
        .toEqual([['info', '对话已删除', UNDO_OFFER_MS, ['撤销']]]);

      // A notification that has just appeared takes no pointer press for a moment.
      await act(() => vi.advanceTimersByTimeAsync(600));
      await user.click(within(offer()!).getByRole('button', { name: '撤销' }));

      expect(chat.state.importConversation).toHaveBeenCalledWith('{"id":"c1"}', { restoringDeleted: true });
      expect(offer()).toBeNull();
    });

    it('is offered for five seconds', () => {
      expect(UNDO_OFFER_MS).toBe(5000);
    });

    // A touch held on a row opens the right-click menu with no right-click event.
    it('is made for the task a touch was held on, after another task was right-clicked', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderSidebar();
      const rowOf = (title: string) => screen.getByText(title).closest<HTMLElement>('[role="button"]')!;
      fireEvent.contextMenu(rowOf('Quarterly summary'));
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(screen.queryByRole('menu')).toBeNull();

      fireEvent.pointerDown(rowOf('Travel plan'), { button: 0, pointerType: 'touch' });
      await act(() => vi.advanceTimersByTimeAsync(700));
      await user.click(screen.getByRole('menuitem', { name: '删除对话' }));
      await act(() => vi.advanceTimersByTimeAsync(0));

      expect(chat.state.deleteConversation).toHaveBeenCalledTimes(1);
      expect(chat.state.deleteConversation).toHaveBeenCalledWith('c2');
      expect(chat.state.exportConversation).toHaveBeenCalledWith('c2');
      expect(offer()).toHaveTextContent('对话已删除');
    });

    async function deleteRow(user: ReturnType<typeof userEvent.setup>, title: string) {
      const row = screen.getByText(title).closest<HTMLElement>('[role="button"]')!;
      await user.click(within(row).getByRole('button', { name: '更多操作' }));
      await user.click(screen.getByRole('menuitem', { name: '删除对话' }));
      await act(() => vi.advanceTimersByTimeAsync(0));
    }

    it('stays for five seconds and then goes, with nothing restored', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderSidebar();
      await deleteRow(user, 'Quarterly summary');
      expect(offer()).toHaveTextContent('对话已删除');

      await act(() => vi.advanceTimersByTimeAsync(4000));
      expect(offer()).not.toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(1100));
      expect(offer()).toBeNull();
      expect(chat.state.importConversation).not.toHaveBeenCalled();
    });

    it('is one offer for the last delete only, and its five seconds start again', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderSidebar();
      await deleteRow(user, 'Quarterly summary');
      await act(() => vi.advanceTimersByTimeAsync(3000));
      await deleteRow(user, 'Travel plan');
      expect(screen.getAllByRole('button', { name: '撤销' })).toHaveLength(1);

      // Three seconds after the second delete, more than five after the first.
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(offer()).not.toBeNull();
      await user.click(screen.getByRole('button', { name: '撤销' }));

      expect(chat.state.importConversation).toHaveBeenCalledTimes(1);
      expect(chat.state.importConversation).toHaveBeenCalledWith('{"id":"c2"}', { restoringDeleted: true });
      expect(offer()).toBeNull();
    });

    it('stays when another task is opened', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderSidebar();
      await deleteRow(user, 'Quarterly summary');

      await user.click(screen.getByText('Travel plan'));

      expect(chat.state.switchConversation).toHaveBeenCalledWith('c2');
      expect(offer()).not.toBeNull();
    });

    // While an approval or a question shows, the list has one place: a newer notification pushes
    // the offer out, and it returns with the time it had left. An offer that is on screen undoes,
    // however long ago the delete was.
    it('still brings the conversation back when it returns after a newer notification pushed it out', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderSidebar();
      act(() => setToastPlacesForDecision(true));
      try {
        await deleteRow(user, 'Quarterly summary');
        await act(() => vi.advanceTimersByTimeAsync(2000));
        act(() => useToastStore.getState().addToast({ type: 'warning', title: 'A newer notice', duration: 0 }));
        expect(offer()).toBeNull();

        // A minute passes: twelve times the offer's own five seconds.
        await act(() => vi.advanceTimersByTimeAsync(60_000));
        expect(chat.state.importConversation).not.toHaveBeenCalled();
        const newer = useToastStore.getState().toasts.find((toast) => toast.title === 'A newer notice')!;
        act(() => useToastStore.getState().removeToast(newer.id));
        expect(offer()).not.toBeNull();

        await act(() => vi.advanceTimersByTimeAsync(600));
        await user.click(within(offer()!).getByRole('button', { name: '撤销' }));

        expect(chat.state.importConversation).toHaveBeenCalledTimes(1);
        expect(chat.state.importConversation).toHaveBeenCalledWith('{"id":"c1"}', { restoringDeleted: true });
        expect(offer()).toBeNull();
      } finally {
        act(() => setToastPlacesForDecision(false));
      }
    });

    it('is not made when the conversation could not be read for it; the delete still happens', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      resetChat({ conversationIndex: { c1: CONVERSATION, c2: OTHER }, exportConversation: vi.fn(() => null) });
      renderSidebar();
      await deleteRow(user, 'Quarterly summary');

      expect(chat.state.deleteConversation).toHaveBeenCalledWith('c1');
      expect(offer()).toBeNull();
    });

    it('reads the conversation before it deletes it', async () => {
      const order: string[] = [];
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      resetChat({
        conversationIndex: { c1: CONVERSATION, c2: OTHER },
        loadConversation: vi.fn(async () => { order.push('load'); }),
        exportConversation: vi.fn(() => { order.push('export'); return '{"id":"c1"}'; }),
        deleteConversation: vi.fn(() => { order.push('delete'); }),
      });
      renderSidebar();
      await deleteRow(user, 'Quarterly summary');

      expect(order).toEqual(['load', 'export', 'delete']);
    });

    // The row leaves under the focus: it goes on to a row, never to the window and never to the offer.
    describe('and the keyboard focus', () => {
      const page = <><Sidebar /><ToasterMount /></>;
      // The store here is a plain object: the delete takes the conversation out of it, and the
      // test draws the sidebar again, as the store's change does in the app.
      const removesFromTheList = () => vi.fn((id: string) => {
        const index = { ...(chat.state.conversationIndex as Record<string, unknown>) };
        delete index[id];
        chat.state = { ...chat.state, conversationIndex: index };
      });
      const rowOf = (title: string) => screen.getByText(title).closest<HTMLElement>('[role="button"]')!;

      it('goes to the row that took the deleted one\'s place, and the offer is not given it', async () => {
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
        resetChat({
          conversationIndex: { c1: CONVERSATION, c2: OTHER },
          exportConversation: vi.fn((id: string) => `{"id":"${id}"}`),
          deleteConversation: removesFromTheList(),
        });
        const view = renderSidebar();
        // The newest conversation is the first row.
        await deleteRow(user, 'Travel plan');
        act(() => view.rerender(page));

        expect(screen.queryByText('Travel plan')).toBeNull();
        expect(rowOf('Quarterly summary')).toHaveFocus();
        expect(offer()).not.toBeNull();
        expect(offer()!.contains(document.activeElement)).toBe(false);
      });

      it('goes to the row before it when the last row is deleted', async () => {
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
        resetChat({
          conversationIndex: { c1: CONVERSATION, c2: OTHER },
          exportConversation: vi.fn((id: string) => `{"id":"${id}"}`),
          deleteConversation: removesFromTheList(),
        });
        const view = renderSidebar();
        await deleteRow(user, 'Quarterly summary');
        act(() => view.rerender(page));

        expect(rowOf('Travel plan')).toHaveFocus();
      });

      it('goes to 新任务 when no row is left', async () => {
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
        resetChat({
          conversationIndex: { c1: CONVERSATION },
          exportConversation: vi.fn((id: string) => `{"id":"${id}"}`),
          deleteConversation: removesFromTheList(),
        });
        const view = renderSidebar();
        await deleteRow(user, 'Quarterly summary');
        act(() => view.rerender(page));

        expect(within(mainNav()).getByRole('button', { name: '新任务' })).toHaveFocus();
      });

      it('stays where the user has put it meanwhile', async () => {
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
        resetChat({
          conversationIndex: { c1: CONVERSATION, c2: OTHER },
          exportConversation: vi.fn((id: string) => `{"id":"${id}"}`),
          deleteConversation: removesFromTheList(),
        });
        const view = renderSidebar();
        await deleteRow(user, 'Travel plan');
        const elsewhere = within(mainNav()).getByRole('button', { name: '扩展' });
        act(() => { elsewhere.focus(); });
        act(() => view.rerender(page));

        expect(elsewhere).toHaveFocus();
      });
    });
  });

  // A record that is on disk and cannot be read has nothing an undo could bring back: the delete
  // asks first, naming the task.
  describe('deleting a task whose record cannot be read', () => {
    const OTHER = { id: 'c2', title: 'Travel plan', createdAt: 2, messageCount: 1 };
    const page = <><Sidebar /><ToasterMount /></>;
    const renderSidebar = () => render(page, { wrapper: DesignSystemProvider });
    const offer = () => within(screen.getByRole('region', { name: '通知' })).queryByText('对话已删除');
    const question = () => screen.queryByRole('alertdialog', { name: '删除这个任务？' });
    const rowOf = (title: string) => screen.getByText(title).closest<HTMLElement>('[role="button"]')!;
    const moreOf = (title: string) => within(rowOf(title)).getByRole('button', { name: '更多操作' });
    const removesFromTheList = () => vi.fn((id: string) => {
      const index = { ...(chat.state.conversationIndex as Record<string, unknown>) };
      delete index[id];
      chat.state = { ...chat.state, conversationIndex: index };
    });
    const unreadable = (overrides: Record<string, unknown> = {}) => resetChat({
      conversationIndex: { c1: CONVERSATION, c2: OTHER },
      loadFailures: { c1: true },
      exportConversation: vi.fn(() => null),
      ...overrides,
    });
    // The menu goes, hands the focus back to the row's button, and the question opens after that.
    const menuGone = () => act(() => vi.advanceTimersByTimeAsync(10));
    // A question takes no pointer press for a moment after it appeared.
    const settled = () => act(() => vi.advanceTimersByTimeAsync(600));
    async function chooseDelete(user: ReturnType<typeof userEvent.setup>, title: string) {
      await user.click(moreOf(title));
      await user.click(screen.getByRole('menuitem', { name: '删除对话' }));
      await menuGone();
    }

    beforeEach(() => {
      vi.useFakeTimers();
      vi.stubGlobal('jest', { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) });
      for (const toast of useToastStore.getState().toasts) useToastStore.getState().removeToast(toast.id);
      unreadable();
    });
    afterEach(() => {
      act(() => { for (const toast of useToastStore.getState().toasts) useToastStore.getState().removeToast(toast.id); });
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    it('asks first, naming the task, and deletes nothing while the question waits', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderSidebar();
      await chooseDelete(user, 'Quarterly summary');

      expect(chat.state.loadConversation).toHaveBeenCalledWith('c1');
      const asked = question()!;
      expect(asked).toHaveTextContent('「Quarterly summary」的记录目前读不出来，删除后无法恢复。');
      expect(within(asked).getAllByRole('button').map((button) => button.textContent)).toEqual(['取消', '删除']);
      expect(within(asked).getByRole('button', { name: '取消' })).toHaveFocus();
      expect(chat.state.deleteConversation).not.toHaveBeenCalled();
      expect(offer()).toBeNull();
    });

    it('asks in English as well', async () => {
      initLanguage('en-US');
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(page, { wrapper: DesignSystemProvider });
      await user.click(within(rowOf('Quarterly summary')).getByRole('button', { name: 'More actions' }));
      await user.click(screen.getByRole('menuitem', { name: 'Delete conversation' }));
      await menuGone();

      const asked = screen.getByRole('alertdialog', { name: 'Delete this task?' });
      expect(asked).toHaveTextContent('The record of "Quarterly summary" can\'t be read right now. Deleting it can\'t be undone.');
      expect(within(asked).getAllByRole('button').map((button) => button.textContent)).toEqual(['Cancel', 'Delete']);
    });

    it('keeps the task on 取消 and on Escape, with the focus back on the row\'s button, and asks again the next time', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderSidebar();
      await chooseDelete(user, 'Quarterly summary');
      await settled();
      await user.click(within(question()!).getByRole('button', { name: '取消' }));
      await menuGone();

      expect(question()).toBeNull();
      expect(chat.state.deleteConversation).not.toHaveBeenCalled();
      expect(moreOf('Quarterly summary')).toHaveFocus();

      await chooseDelete(user, 'Quarterly summary');
      expect(question()).not.toBeNull();
      await user.keyboard('{Escape}');
      await menuGone();

      expect(question()).toBeNull();
      expect(chat.state.deleteConversation).not.toHaveBeenCalled();
      expect(moreOf('Quarterly summary')).toHaveFocus();
    });

    it('deletes once on 删除, offers no undo, and moves the focus to the row that took its place', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const deleteConversation = removesFromTheList();
      unreadable({ conversationIndex: { c1: CONVERSATION, c2: OTHER, c3: { id: 'c3', title: 'Older notes', createdAt: 0, messageCount: 1 } }, deleteConversation });
      const view = renderSidebar();
      await chooseDelete(user, 'Quarterly summary');
      await settled();
      const confirmButton = within(question()!).getByRole('button', { name: '删除' });
      await user.dblClick(confirmButton);
      // The delete reads the cloud link again once the background commands have stopped.
      await vi.waitFor(() => expect(deleteConversation).toHaveBeenCalled());
      // The store here is a plain object: the test draws the sidebar again, as the store's change does in the app.
      act(() => view.rerender(<><Sidebar /><ToasterMount /></>));
      await menuGone();

      expect(deleteConversation).toHaveBeenCalledExactlyOnceWith('c1');
      expect(chat.state.exportConversation).toHaveBeenCalledWith('c1');
      expect(offer()).toBeNull();
      expect(screen.queryByText('Quarterly summary')).toBeNull();
      // Newest first: Travel plan, Quarterly summary, Older notes. The row that took its place.
      expect(rowOf('Older notes')).toHaveFocus();
    });

    it('is not answered by the repeats of the Enter that chose 删除对话: the question waits on 取消', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderSidebar();
      act(() => moreOf('Quarterly summary').focus());
      await user.keyboard('{Enter}');
      const item = await screen.findByRole('menuitem', { name: '删除对话' });
      act(() => item.focus());
      fireEvent.keyDown(item, { key: 'Enter', code: 'Enter' });
      await menuGone();
      const cancel = within(question()!).getByRole('button', { name: '取消' });
      expect(cancel).toHaveFocus();

      for (let i = 0; i < 10; i += 1) {
        // fireEvent returns false once the default was prevented: the browser makes no click.
        expect(fireEvent.keyDown(document.activeElement!, { key: 'Enter', code: 'Enter', repeat: true })).toBe(false);
      }
      await menuGone();

      expect(question()).not.toBeNull();
      expect(cancel).toHaveFocus();
      expect(chat.state.deleteConversation).not.toHaveBeenCalled();
    });

    it('asks one question for one task, however often 删除对话 is chosen for it', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      let read!: () => void;
      unreadable({ loadConversation: vi.fn(() => new Promise<void>((resolve) => { read = resolve; })) });
      renderSidebar();
      // Chosen twice while the first read is still in flight.
      await chooseDelete(user, 'Quarterly summary');
      await chooseDelete(user, 'Quarterly summary');
      expect(chat.state.loadConversation).toHaveBeenCalledTimes(1);
      await act(async () => { read(); });
      await menuGone();

      expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
      fireEvent.click(within(question()!).getByRole('button', { name: '删除' }));
      await menuGone();
      expect(chat.state.deleteConversation).toHaveBeenCalledExactlyOnceWith('c1');
    });

    it('leaves a task alone that has gone by the time the question is answered', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderSidebar();
      await chooseDelete(user, 'Quarterly summary');
      // Deleted from elsewhere while the question was on the page.
      chat.state = { ...chat.state, conversationIndex: { c2: OTHER }, loadFailures: {} };
      fireEvent.click(within(question()!).getByRole('button', { name: '删除' }));
      await menuGone();

      expect(chat.state.deleteConversation).not.toHaveBeenCalled();
      expect(offer()).toBeNull();
    });

    it('deletes a task that could be read meanwhile like any other: with the offer to undo', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderSidebar();
      await chooseDelete(user, 'Quarterly summary');
      // 重试 on the task's page read the record while the question was on the page.
      chat.state = {
        ...chat.state,
        loadFailures: {},
        conversations: { c1: { id: 'c1', messages: [] } },
        exportConversation: vi.fn((id: string) => `{"id":"${id}"}`),
      };
      fireEvent.click(within(question()!).getByRole('button', { name: '删除' }));
      await menuGone();

      expect(chat.state.deleteConversation).toHaveBeenCalledExactlyOnceWith('c1');
      expect(offer()).not.toBeNull();
    });

    it('asks nothing for a task whose record can be read, and nothing when the task could be read by the time the menu has gone', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      unreadable({ loadFailures: {}, exportConversation: vi.fn((id: string) => `{"id":"${id}"}`) });
      renderSidebar();
      await chooseDelete(user, 'Quarterly summary');

      expect(question()).toBeNull();
      expect(chat.state.deleteConversation).toHaveBeenCalledExactlyOnceWith('c1');
      expect(offer()).not.toBeNull();
    });

    it('drops a question that still waited for a menu which was opened again, and deletes nothing', async () => {
      const fades = keepClosingLayersOnScreen();
      renderSidebar();
      const more = moreOf('Quarterly summary');
      act(() => more.focus());
      fireEvent.pointerDown(more, { button: 0 });
      fireEvent.click(screen.getByRole('menuitem', { name: '删除对话' }));
      // The record was read and cannot be: the question waits for the menu to go.
      await act(async () => { await Promise.resolve(); });
      expect(question()).toBeNull();

      // Still on the page, fading: the row button opens it again.
      fireEvent.pointerDown(more, { button: 0 });
      fades.mockRestore();
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      await act(() => vi.runOnlyPendingTimersAsync());

      expect(screen.queryByRole('menu')).toBeNull();
      expect(question()).toBeNull();
      expect(chat.state.deleteConversation).not.toHaveBeenCalled();
    });
  });

  it('opens the same menu on right-click', async () => {
    renderSidebar();
    fireEvent.contextMenu(screen.getByText('Quarterly summary'));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: '删除对话' })).toBeInTheDocument();
  });

  it('still opens the task when the row itself is clicked', async () => {
    const user = userEvent.setup();
    renderSidebar();
    await user.click(screen.getByText('Quarterly summary'));
    expect(chat.state.switchConversation).toHaveBeenCalledWith('c1');
  });

  // Tab reaches a row; Enter and Space on the row open the task as a click does.
  describe('from the keyboard', () => {
    const row = () => screen.getByText('Quarterly summary').closest<HTMLElement>('[role="button"]')!;

    it.each([['Enter', 'Enter'], [' ', 'Space']])('opens the task with %j pressed on the row, and the page does not scroll', (key, code) => {
      renderSidebar();
      expect(row().tabIndex).toBe(0);

      // fireEvent returns false once the default was prevented.
      expect(fireEvent.keyDown(row(), { key, code })).toBe(false);

      expect(chat.state.switchConversation).toHaveBeenCalledExactlyOnceWith('c1');
      expect(useSettingsStore.getState().viewMode).toBe('chat');
    });

    // The focus is handed to the neighbouring row after a delete; a key still down repeats there.
    it('opens nothing on the repeats of a held Enter or Space', () => {
      renderSidebar();

      expect(fireEvent.keyDown(row(), { key: 'Enter', code: 'Enter', repeat: true })).toBe(false);
      expect(fireEvent.keyDown(row(), { key: ' ', code: 'Space', repeat: true })).toBe(false);

      expect(chat.state.switchConversation).not.toHaveBeenCalled();
    });

    it('leaves keys pressed on the row\'s 更多操作 to that button, and other keys alone', () => {
      renderSidebar();

      fireEvent.keyDown(screen.getByRole('button', { name: '更多操作' }), { key: 'Enter', code: 'Enter' });
      expect(fireEvent.keyDown(row(), { key: 'Tab', code: 'Tab' })).toBe(true);
      expect(fireEvent.keyDown(row(), { key: 'ArrowDown', code: 'ArrowDown' })).toBe(true);

      expect(chat.state.switchConversation).not.toHaveBeenCalled();
    });
  });
});

describe('Sidebar — the create project window', () => {
  beforeEach(() => {
    initLanguage('zh-CN');
    resetChat();
    useSettingsStore.setState({ viewMode: 'chat', guideOpen: false });
  });
  afterEach(() => {
    cleanup();
  });

  const createWindow = () => screen.getByTestId('create-project-window');

  it('opens from the projects section and closes when the window says so', () => {
    renderSidebar();
    expect(createWindow()).toHaveAttribute('data-open', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'Stub: create a project' }));
    expect(createWindow()).toHaveAttribute('data-open', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Stub: close the window' }));
    expect(createWindow()).toHaveAttribute('data-open', 'false');
  });
});
