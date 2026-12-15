import { useEffect, useCallback, useState, useRef } from 'react';
import { useChatStore } from '@/stores/chatStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useProjectStore } from '@/stores/projectStore';
import { useNoticeBadgeStore } from '@/stores/noticeBadgeStore';
import { useInboxStore } from '@/stores/inboxStore';
import { usePluginStore } from '@/stores/pluginStore';
import { useI18n } from '@/i18n';
import PluginUpdateBadge from '@/components/common/PluginUpdateBadge';
import { useLabsFlag } from '@/core/labs/resolve';
import { LABS_TODOS_INBOX } from '@/core/labs/registry';
import { Button, IconButton } from '@/components/ds/button';
import { AppIcons } from '@/components/ds/icons';
import { MenuItem, MenuSeparator, MenuSub } from '@/components/ds/menu';
import { NavItem } from '@/components/ds/nav-item';
import { ScrollArea } from '@/components/ds/scroll-area';
import { FOCUS_RING } from '@/components/ds/styles';
import { Tag } from '@/components/ds/tag';
import { TextField } from '@/components/ds/text-field';
import { Tooltip } from '@/components/ds/tooltip';
import AppSwitcher from '@/components/sidebar/AppSwitcher';
import AppLogo from '@/components/app/AppLogo';
import { appBindingShown, useAppStore, useAppsLabOn, useSelectedApp } from '@/stores/appStore';
import { DEFAULT_APP_CONFIG } from '@/data/defaultAppConfig';
import { resolveText } from '@/core/app/appBinding';
import type { AppNavItem } from '@/types/app';
import CreateProjectDialog from '@/components/common/CreateProjectDialog';
import GuideModal from '@/components/common/GuideModal';
import ProfileEditModal from '@/components/common/ProfileEditModal';
import AccountMenu from '@/components/sidebar/AccountMenu';
import { cn } from '@/lib/utils';
import { getPlatformShortLabel } from '@/core/im/platformLabels';
import { compareByRecentActivity, conversationActivityAt } from '@/core/session/conversationActivity';
import type { ConversationMeta } from '@/core/session/conversationWriter';
import type { ConversationStatus } from '@/types';
import type { CloudConversationState } from '@/stores/cloudTaskStore';
import ProjectsSection from '@/components/sidebar/ProjectsSection';
import CloudNeedsActionSection, { CloudRunStatusText } from '@/components/cloud/CloudNeedsActionSection';
import { useCloudWaitingConversations, useOtherComputerConversations } from '@/hooks/useConversationMove';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { readTextFile } from '@tauri-apps/plugin-fs';
import ShareExportDialog from '@/components/share/ShareExportDialog';
import ImportedBadge from './ImportedBadge';
import ConversationMoveMenuItems from '@/components/cloud/ConversationMoveMenuItems';
import { RowMenus } from './RowMenus';
import { conversationRowElement, conversationRowProps, useConversationRowFocus } from './conversationRowFocus';
import { opensOnKey } from './rowKeys';
import { useDeleteConversation } from './useDeleteConversation';
import { isMacOS, isWindows } from '@/utils/platform';

/** A nav item's label: the package's own title when it gives one, else Abu's name for that entry. */
function navTitle(item: AppNavItem, fallback: string): string {
  return item.title === undefined ? fallback : resolveText(item.title);
}

interface StatusIndicatorProps {
  status: ConversationStatus;
  onComplete: () => void;
}

function StatusIndicator({ status, onComplete }: StatusIndicatorProps) {
  useEffect(() => {
    if (status === 'completed') {
      const timer = setTimeout(onComplete, 3000);
      return () => clearTimeout(timer);
    }
    if (status === 'error') {
      // Auto-clear error indicator after 10 seconds (user has seen it)
      const timer = setTimeout(onComplete, 10_000);
      return () => clearTimeout(timer);
    }
  }, [status, onComplete]);

  if (status === 'running') {
    return <span className="w-2 h-2 rounded-full bg-warning animate-pulse shrink-0" />;
  }
  if (status === 'completed') {
    return <span className="w-2 h-2 rounded-full bg-success shrink-0" />;
  }
  if (status === 'error') {
    return <span className="w-2 h-2 rounded-full bg-danger shrink-0" />;
  }
  return null;
}

function IMPlatformDot({ platform }: { platform: string }) {
  return (
    <Tooltip content={platform}>
      <span className="inline-flex shrink-0">
        <Tag>{getPlatformShortLabel(platform)}</Tag>
      </span>
    </Tooltip>
  );
}

/**
 * A row of the recent tasks for a conversation another computer runs (S18): its title and that
 * computer's name. It opens the copy the server keeps; this computer has nothing to rename,
 * export, move or delete for it, so it has no menu.
 */
function OtherComputerRow({ item, selected, onOpen }: { item: CloudConversationState; selected: boolean; onOpen: (id: string) => void }) {
  const open = () => onOpen(item.id);
  return (
    <div
      {...conversationRowProps(item.id)}
      role="button"
      tabIndex={0}
      onClick={open}
      onKeyDown={opensOnKey(open)}
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'flex h-sidebar-row w-full cursor-pointer items-center gap-2 rounded-control px-2 text-left text-nav text-label transition-colors duration-fast',
        FOCUS_RING,
        selected ? 'bg-fill-selected' : 'hover:bg-fill-hover',
      )}
    >
      <span className="min-w-0 flex-1 truncate">{item.title}</span>
      {item.deviceName && <span className="shrink-0"><Tag>{item.deviceName}</Tag></span>}
    </div>
  );
}

/** A row of the recent tasks: a conversation of this computer, or one another computer runs. */
type RecentRow = { id: string; at: number } & ({ local: ConversationMeta; other?: undefined } | { other: CloudConversationState; local?: undefined });

interface SidebarProps {
  windowsWorkspaceHeader?: boolean;
}

export default function Sidebar({ windowsWorkspaceHeader = false }: SidebarProps) {
  const conversationIndex = useChatStore((s) => s.conversationIndex);
  const conversations = useChatStore((s) => s.conversations);
  const cloudWaitingIds = useCloudWaitingConversations();
  const cloudWaiting = new Set(cloudWaitingIds);
  const activeConversationId = useChatStore((s) => s.activeConversationId);
  const startNewConversation = useChatStore((s) => s.startNewConversation);
  const switchConversation = useChatStore((s) => s.switchConversation);
  const renameConversation = useChatStore((s) => s.renameConversation);
  const clearCompletedStatus = useChatStore((s) => s.clearCompletedStatus);
  const importConversation = useChatStore((s) => s.importConversation);
  const loadConversation = useChatStore((s) => s.loadConversation);
  const openExtensions = useSettingsStore((s) => s.openExtensions);
  const openTeam = useSettingsStore((s) => s.openTeam);
  const openAutomation = useSettingsStore((s) => s.openAutomation);
  const viewMode = useSettingsStore((s) => s.viewMode);
  const setViewMode = useSettingsStore((s) => s.setViewMode);
  const selectedApp = useSelectedApp();
  const appsLabOn = useAppsLabOn();
  const activeAppPage = useAppStore((s) => s.activeAppPage);
  const openAppPage = useAppStore((s) => s.openAppPage);
  // Abu's own entries are always there; an app adds its web pages after them.
  const byOrder = (a: { order?: number }, b: { order?: number }) => (a.order ?? 0) - (b.order ?? 0);
  const navItems = [
    ...[...DEFAULT_APP_CONFIG.nav!.items].sort(byOrder),
    ...(selectedApp.origin === null ? [] : [...(selectedApp.config.nav?.items ?? [])].sort(byOrder)),
  ];
  const clearBadge = useNoticeBadgeStore((s) => s.clear);
  // Badge shows items still requiring user decision (pending), not just unread.
  // Once a user accepts/ignores an item, the count drops even if other items
  // remain unread — matches the "things you still owe a decision on" mental model.
  const pendingInboxCount = useInboxStore((s) => s.getPendingCount());
  const pluginUpdateCount = usePluginStore((s) => s.updateAvailableCount);
  const { t } = useI18n();
  const showTodosInbox = useLabsFlag(LABS_TODOS_INBOX);

  const [shareConvId, setShareConvId] = useState<string | null>(null);
  const projectsMap = useProjectStore((s) => s.projects);
  const [recentsCollapsed, setRecentsCollapsed] = useState(false);
  // Inline rename state
  const [editingId, setEditingId] = useState<string | null>(null);
  const renameAfterClose = useRef<string | null>(null);
  // The conversation whose export window opens once the row menu has gone.
  const exportAfterClose = useRef<string | null>(null);
  // 交给云端继续, 移回这台电脑 or the cancel of a waiting move, started once the row menu has gone.
  const moveAfterClose = useRef<(() => void) | null>(null);
  // After a conversation is deleted the focus goes on to a row, never to the window.
  const rowFocus = useConversationRowFocus();
  // 删除会话: the record is read first, for the offer to undo; a task whose record cannot be read
  // is deleted only after a question.
  const deletion = useDeleteConversation(rowFocus, true);

  // Guide modal state lives in the store so it can be reopened from Settings ›
  // About. Auto-opens on first launch only (below).
  const guideOpen = useSettingsStore((s) => s.guideOpen);
  const openGuide = useSettingsStore((s) => s.openGuide);
  const closeGuide = useSettingsStore((s) => s.closeGuide);
  const guideCheckedRef = useRef(false);

  useEffect(() => {
    if (guideCheckedRef.current) return;
    // Wait for persist rehydration — guideShown stays false (default) until rehydrated
    const unsub = useSettingsStore.persist.onFinishHydration(() => {
      guideCheckedRef.current = true;
      if (!useSettingsStore.getState().guideShown) {
        openGuide();
      }
    });
    // If already hydrated (e.g. hot reload), check immediately
    if (useSettingsStore.persist.hasHydrated()) {
      guideCheckedRef.current = true;
      if (!useSettingsStore.getState().guideShown) {
        openGuide();
      }
    }
    return unsub;
  }, [openGuide]);

  // Profile edit modal state
  const [profileOpen, setProfileOpen] = useState(false);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);

  // Most recently used first: the time the user last sent a message, which status updates and replies leave alone
  // Filter out conversations belonging to projects, scheduled tasks, or triggers — they appear in their own sections
  // Use conversationIndex (lightweight metadata) instead of full conversations for listing
  const sortedConvs = Object.values(conversationIndex)
    .filter((c) => !c.scheduledTaskId && !c.triggerId && !c.projectId)
    // A cloud task waiting for the user is listed in 「等你处理」 above, until it is handled.
    .filter((c) => !cloudWaiting.has(c.id))
    // Hide empty (0-message) conversations from 最近. A first send eagerly
    // persists the index entry (createConversation) BEFORE its message lands,
    // so an interrupted/abandoned send leaves a blank "新任务" row littering the
    // list. Codex encodes the same rule structurally (a partial index
    // `WHERE preview <> ''`); this is the read-side equivalent. Only an
    // EXPLICIT messageCount===0 is hidden (undefined/legacy entries stay
    // visible — never hide a real conversation). Always kept even at 0 messages:
    // the ACTIVE conversation (so a just-created one doesn't flicker out while
    // its first message is in flight) and any IM-channel-bound conversation
    // (imChannelId — a real linked session, created eagerly by sessionMapper
    // with skipActivate before its inbound message is appended; the earlier
    // filter only excludes project/scheduled/trigger, not imChannelId).
    .filter((c) => c.messageCount !== 0 || c.id === activeConversationId || !!c.imChannelId)
    .sort(compareByRecentActivity);
  // The conversations of other computers paired with the same server take their places among them by their last change.
  const otherComputers = useOtherComputerConversations();
  const recentRows: RecentRow[] = [
    ...sortedConvs.map((local) => ({ id: local.id, at: conversationActivityAt(local), local })),
    ...otherComputers.map((other) => ({ id: other.id, at: other.updatedAt, other })),
  ].sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const openOtherComputerConversation = (id: string) => {
    void switchConversation(id);
    setViewMode('chat');
  };

  const handleClearCompletedStatus = useCallback((convId: string) => {
    clearCompletedStatus(convId);
  }, [clearCompletedStatus]);

  // A recent task opened from the search: a collapsed list opens for it, and its row scrolls
  // into view and clears the request. A project's task is brought into view by its project row.
  const revealConversationId = useProjectStore((s) => s.revealConversationId);
  const revealsRecent = revealConversationId !== null && sortedConvs.some((c) => c.id === revealConversationId);
  if (revealsRecent && recentsCollapsed) setRecentsCollapsed(false);
  useEffect(() => {
    if (!revealsRecent || !revealConversationId) return;
    const row = conversationRowElement(revealConversationId);
    if (!row) return;
    row.scrollIntoView({ block: 'nearest' });
    useProjectStore.getState().clearRevealConversation();
  }, [revealsRecent, revealConversationId, recentsCollapsed]);

  const handleExport = async (convId: string) => {
    // Ensure the conversation is loaded before the dialog reads from it;
    // the dialog itself will call exportConversationForShare which also
    // guards with loadConversation, but awaiting here means the dialog
    // opens straight into the "ready" state when possible.
    await loadConversation(convId);
    setShareConvId(convId);
  };

  const activeProjects = Object.values(projectsMap).filter((p) => !p.archived);

  // 重命名 and 导出会话 only mark the row; what they open comes once the menu has gone, from
  // its close-focus hook. For the rename field preventDefault stops the menu handing focus
  // back to the trigger or the row, so the field keeps it. The export window is a dialog
  // that gives the focus back to where it was when it opened: the menu returns it to the
  // row's button or the row first, and the window opens after that.
  const runAfterMenuClose = (event: Event) => {
    deletion.menuClosed();
    const renameId = renameAfterClose.current;
    const exportId = exportAfterClose.current;
    const move = moveAfterClose.current;
    renameAfterClose.current = null;
    exportAfterClose.current = null;
    moveAfterClose.current = null;
    if (renameId) {
      event.preventDefault();
      setEditingId(renameId);
    } else if (exportId) {
      void handleExport(exportId);
    } else if (move) {
      move();
    } else {
      // 删除会话 took the row away while the menu was closing: the focus goes on to a row.
      rowFocus.afterMenuClose(event);
    }
  };
  // Reopening a row menu during its exit animation keeps it mounted, so the close hook
  // never runs for the earlier choice. Drop it on open, or the next Escape would start it.
  const dropActionOnOpen = (open: boolean) => {
    if (!open) return;
    renameAfterClose.current = null;
    exportAfterClose.current = null;
    moveAfterClose.current = null;
    rowFocus.forget();
    deletion.menuOpened();
  };

  // One menu for a row, shown both by right-click and by the "⋯" button.
  const conversationMenuItems = (convId: string) => {
    const convMeta = conversationIndex[convId];
    return (
      <>
        {/* Rename and export start from the menu's close-focus hook; see runAfterMenuClose. */}
        <MenuItem icon={AppIcons.rename} onSelect={() => { renameAfterClose.current = convId; }}>
          {t.sidebar.renameConversation}
        </MenuItem>
        <MenuItem icon={AppIcons.download} onSelect={() => { exportAfterClose.current = convId; }}>
          {t.sidebar.exportConversation}
        </MenuItem>
        {activeProjects.length > 0 && (
          <MenuSub icon={AppIcons.import} label={t.project.moveToProject}>
            {/* A long project list scrolls inside the submenu instead of running off the window. */}
            <div className="max-h-60 overflow-y-auto">
              {activeProjects.map((p) => (
                <MenuItem
                  key={p.id}
                  icon={convMeta?.projectId === p.id ? AppIcons.done : AppIcons.folder}
                  onSelect={() => useChatStore.getState().setConversationProject(convId, p.id)}
                >
                  {p.name}
                </MenuItem>
              ))}
            </div>
            {convMeta?.projectId && (
              <>
                <MenuSeparator />
                <MenuItem
                  icon={AppIcons.remove}
                  onSelect={() => useChatStore.getState().setConversationProject(convId, undefined)}
                >
                  {t.project.removeFromProject}
                </MenuItem>
              </>
            )}
          </MenuSub>
        )}
        <ConversationMoveMenuItems conversationId={convId} onChoose={(run) => { moveAfterClose.current = run; }} />
        <MenuSeparator />
        <MenuItem icon={AppIcons.delete} tone="danger" onSelect={() => deletion.fromMenu(convId)}>
          {t.sidebar.deleteConversation}
        </MenuItem>
      </>
    );
  };

  const handleImport = async () => {
    try {
      const filePath = await openDialog({
        filters: [{ name: 'JSON', extensions: ['json'] }],
        multiple: false,
      });
      if (filePath) {
        const json = await readTextFile(filePath as string);
        importConversation(json);
      }
    } catch (err) {
      console.error('Import failed:', err);
    }
  };

  return (
    // Paints no background: the shell's desk shows through.
    <div className="flex flex-col h-full w-[260px]">
      {/* Electron Windows aligns this brand row with the raised center/right
          headers: 8px desk gutter + 44px header, without a card edge or
          divider. Other hosts retain their existing platform-specific
          clearance. */}
      {windowsWorkspaceHeader ? (
        // Abu's own name keeps the brand row; the switcher sits beside it and
        // reads 发现应用 until the user is inside an app.
        <div
          data-abu-windows-sidebar-header
          className="flex h-[52px] shrink-0 items-center gap-2 px-4 pt-2 pr-[76px]"
        >
          {/* Abu's name only: the version lives in the account menu. The switcher
              is a small pill at the row's far end, as wide as its words. */}
          <span className="shrink-0 whitespace-nowrap text-ui font-semibold text-label">
            {t.common.appName}
          </span>
          <AppSwitcher className="ml-auto min-w-0" />
        </div>
      ) : (
        <>
          <div
            className={
              isMacOS()
                ? 'h-14 shrink-0'
                : isWindows()
                  ? 'h-2 shrink-0'
                  : 'h-8 shrink-0'
            }
          />
          {/* The brand row: Abu's name in line with the navigation icons under it,
              and the switcher as a small pill at the far end. */}
          <div className="flex items-center gap-2 pb-2 pl-6 pr-4">
            <span className="shrink-0 whitespace-nowrap text-ui font-semibold text-label">
              {t.common.appName}
            </span>
            <AppSwitcher className="ml-auto min-w-0" />
          </div>
        </>
      )}
      {/* Top Navigation — Abu's own entries, then the current app's web pages,
          rendered from one table of targets. */}
      <nav className="flex flex-col gap-1 px-4 pb-2" aria-label="Main navigation">
        {navItems.map((item) => {
          const target = item.target;
          if (target === 'builtin:chat') {
            return (
              <NavItem
                key={item.id}
                className="h-sidebar-row text-nav"
                data-sidebar-action="new-task"
                icon={AppIcons.add}
                label={navTitle(item, t.sidebar.newTask)}
                selected={activeConversationId === null && viewMode === 'chat'}
                onClick={() => { startNewConversation(); setViewMode('chat'); }}
              />
            );
          }
          if (target === 'builtin:todos' || target === 'builtin:inbox') {
            if (!showTodosInbox) return null;
            const mode = target === 'builtin:todos' ? 'todos' : 'inbox';
            return (
              <NavItem
                key={item.id}
                className="h-sidebar-row text-nav"
                icon={mode === 'todos' ? AppIcons.todos : AppIcons.inbox}
                label={navTitle(item, mode === 'todos' ? t.sidebar.todos : t.sidebar.inbox)}
                selected={viewMode === mode}
                trailing={mode === 'inbox' && pendingInboxCount > 0
                  ? <Tag tone="info">{pendingInboxCount > 99 ? '99+' : pendingInboxCount}</Tag>
                  : undefined}
                onClick={() => setViewMode(mode)}
              />
            );
          }
          if (target === 'builtin:team') {
            return (
              <NavItem
                key={item.id}
                className="h-sidebar-row text-nav"
                data-testid="sidebar-team"
                icon={AppIcons.team}
                label={navTitle(item, t.sidebar.team)}
                selected={viewMode === 'team'}
                onClick={() => openTeam()}
              />
            );
          }
          if (target === 'builtin:extensions') {
            return (
              <NavItem
                key={item.id}
                className="h-sidebar-row text-nav"
                icon={AppIcons.extensions}
                label={navTitle(item, t.sidebar.extensions)}
                selected={viewMode === 'extensions'}
                trailing={pluginUpdateCount > 0
                  ? <span className="flex"><PluginUpdateBadge testId="extensions-update-badge" /></span>
                  : undefined}
                onClick={() => openExtensions()}
              />
            );
          }
          if (target === 'builtin:automation') {
            return (
              <NavItem
                key={item.id}
                className="h-sidebar-row text-nav"
                icon={AppIcons.automation}
                label={navTitle(item, t.sidebar.automation)}
                selected={viewMode === 'automation'}
                onClick={() => openAutomation()}
              />
            );
          }
          // `url:` — the app's own page, shown in the main area.
          return (
            <NavItem
              key={item.id}
              className="h-sidebar-row text-nav"
              data-testid={`sidebar-app-page-${item.id}`}
              icon={AppIcons.webPage}
              label={navTitle(item, item.id)}
              selected={viewMode === 'app-page' && activeAppPage?.navItemId === item.id}
              onClick={() => openAppPage(item.id)}
            />
          );
        })}
      </nav>

      {/* Scrollable middle section: projects + scheduled + triggers + recents */}
      <ScrollArea className="flex-1 min-h-0">
        <CloudNeedsActionSection
          activeConversationId={viewMode === 'chat' ? activeConversationId : null}
          onSelect={(convId) => {
            void switchConversation(convId);
            setViewMode('chat');
            clearBadge(convId);
          }}
        />

        {/* Projects Section */}
        <ProjectsSection onCreateProject={() => setCreateProjectOpen(true)} />

        {/* Recents Section */}
        <div className="px-4 pt-2">
          <div className="group flex h-7 items-center justify-between pr-2">
            <Button
              variant="plain"
              size="sm"
              onClick={() => setRecentsCollapsed(!recentsCollapsed)}
              className="text-label-tertiary hover:text-label"
            >
              {t.sidebar.recents}
            </Button>
            {!recentsCollapsed && (
              // Import is a rare action — revealed only on row hover (or keyboard focus) to keep the header clean
              <IconButton
                icon={AppIcons.import}
                label={t.sidebar.importSession}
                size="sm"
                onClick={handleImport}
                className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
              />
            )}
          </div>
        </div>

        {/* Conversation List */}
        {!recentsCollapsed && (
        <div className="px-4">
        {recentRows.length === 0 ? (
          <div className="px-4 py-3">
            <p className="text-ui text-label-tertiary">{t.sidebar.noSessionsYet}</p>
          </div>
        ) : (
          // One right-click menu and one "⋯" menu for all the rows.
          <RowMenus
            items={conversationMenuItems}
            moreLabel={t.sidebar.moreActions}
            onOpenChange={dropActionOnOpen}
            onCloseAutoFocus={runAfterMenuClose}
            className="space-y-1"
          >
            {(menus) => recentRows.map((row) => {
              if (row.other) {
                return (
                  <OtherComputerRow key={row.id} item={row.other} selected={row.id === activeConversationId && viewMode === 'chat'}
                    onOpen={openOtherComputerConversation} />
                );
              }
              const conv = row.local;
              // Look up runtime status from loaded conversations (ConversationMeta doesn't have status)
              const convStatus = conversations[conv.id]?.status ?? 'idle';
              const selected = conv.id === activeConversationId && viewMode === 'chat';
              const editing = editingId === conv.id;
              const menuOpen = menus.isMoreOpen(conv.id);
              const open = () => {
                switchConversation(conv.id); setViewMode('chat'); clearBadge(conv.id); if (convStatus === 'error') clearCompletedStatus(conv.id);
              };
              return (
              <div
                key={conv.id}
                {...conversationRowProps(conv.id)}
                role="button"
                tabIndex={0}
                onClick={open}
                onKeyDown={opensOnKey(open)}
                onContextMenu={(e) => menus.onRowContextMenu(e, conv.id)}
                onPointerDown={(e) => menus.onRowPointerDown(e, conv.id)}
                aria-current={selected ? 'true' : undefined}
                className={cn(
                  'group flex h-sidebar-row w-full cursor-pointer items-center gap-2 rounded-control px-2 text-left text-nav text-label transition-colors duration-fast',
                  FOCUS_RING,
                  selected ? 'bg-fill-selected' : 'hover:bg-fill-hover'
                )}
              >
                {conv.imPlatform && (
                  <IMPlatformDot platform={conv.imPlatform} />
                )}
                {conv.importedFrom && (
                  <ImportedBadge importedAt={conv.importedFrom.importedAt} />
                )}
                {conv.appBinding && appBindingShown(conv.appBinding, appsLabOn) && (
                  <span title={resolveText(conv.appBinding.appName)} data-testid="conversation-app-icon">
                    <AppLogo name={resolveText(conv.appBinding.appName)} logo={conv.appBinding.appLogo} logoDark={conv.appBinding.appLogoDark} icon={conv.appBinding.appIcon} size="sm" className="rounded-control" />
                  </span>
                )}
                {editing ? (
                  <TextField
                    autoFocus
                    aria-label={t.sidebar.renameConversation}
                    defaultValue={conv.title}
                    className="min-w-0 flex-1 text-nav"
                    onClick={(e) => e.stopPropagation()}
                    onBlur={(e) => {
                      const val = e.target.value.trim();
                      if (val && val !== conv.title) renameConversation(conv.id, val);
                      setEditingId(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                      if (e.key === 'Escape') setEditingId(null);
                    }}
                  />
                ) : (
                  <span className="min-w-0 flex-1 truncate">{conv.title.replace(/\[Attachment:\s*`[^`]*`\]\s*/g, '').trim() || conv.title}</span>
                )}
                <CloudRunStatusText conversationId={conv.id} />
                <StatusIndicator
                  status={convStatus}
                  onComplete={() => handleClearCompletedStatus(conv.id)}
                />
                {/* The row action steps aside while renaming so the field gets the row's width. */}
                {!editing && (
                  <IconButton
                    icon={AppIcons.more}
                    label={t.sidebar.moreActions}
                    size="sm"
                    {...menus.moreButtonProps(conv.id)}
                    className={cn(
                      'opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
                      menuOpen && 'opacity-100'
                    )}
                  />
                )}
              </div>
              );
            })}
          </RowMenus>
        )}
        </div>
        )}
      </ScrollArea>

      {/* User Section — single avatar trigger opening the account popover */}
      <div className="px-3 py-3 shrink-0">
        <AccountMenu onEditProfile={() => setProfileOpen(true)} />
      </div>

      {/* Guide modal */}
      <GuideModal
        open={guideOpen}
        onClose={() => closeGuide()}
        onNavigateToAIServices={() => {
          useSettingsStore.getState().openSystemSettings('ai-services');
        }}
      />

      {/* Profile edit modal */}
      <ProfileEditModal open={profileOpen} onClose={() => setProfileOpen(false)} />

      {/* Opened from the projects section; kept here so it outlives that section when a new
          project turns the sidebar to its file tree. */}
      <CreateProjectDialog open={createProjectOpen} onClose={() => setCreateProjectOpen(false)} />

      {/* Share export preview: a window per conversation, taken off the page once it says it has closed. */}
      {shareConvId && (
        <ShareExportDialog
          key={shareConvId}
          convId={shareConvId}
          defaultFilename={`abu-conversation-${conversationIndex[shareConvId]?.title || shareConvId}.abu.json`}
          onClose={() => setShareConvId(null)}
        />
      )}

    </div>
  );
}
