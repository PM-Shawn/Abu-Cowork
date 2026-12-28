import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useChatStore } from '@/stores/chatStore';
import { useProjectStore } from '@/stores/projectStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useI18n } from '@/i18n';
import ShareExportDialog from '@/components/share/ShareExportDialog';
import { Button, IconButton } from '@/components/ds/button';
import { useConfirm } from '@/components/ds/confirm-context';
import { ContextMenu } from '@/components/ds/context-menu';
import { Icon } from '@/components/ds/icon';
import { AppIcons } from '@/components/ds/icons';
import { Menu, MenuItem, MenuSeparator } from '@/components/ds/menu';
import { NavItem } from '@/components/ds/nav-item';
import ConversationRow from '@/components/cloud/ConversationRow';
import ConversationMoveMenuItems from '@/components/cloud/ConversationMoveMenuItems';
import DeleteConversationMenuItem from '@/components/cloud/DeleteConversationMenuItem';
import RenameConversationMenuItem from '@/components/cloud/RenameConversationMenuItem';
import { RowMenus } from './RowMenus';
import { conversationRowElement, useConversationRowFocus } from './conversationRowFocus';
import { useDeleteConversation } from './useDeleteConversation';
import { projectRowElement, projectRowProps } from './projectRowFocus';
import { cn } from '@/lib/utils';
import { format } from '@/i18n';
import type { Project } from '@/types/project';
import type { ConversationMeta } from '@/core/session/conversationStorage';

const MAX_VISIBLE_CONVERSATIONS = 5;
// Hover-revealed row actions; they stay reachable from the keyboard.
const REVEAL = 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100';

interface ProjectItemProps {
  project: Project;
  conversations: ConversationMeta[];
  waitingIds?: ReadonlySet<string>;
  expanded: boolean;
  onNewTask: (projectId: string) => void;
  onOpenSettings: (projectId: string) => void;
  /** Called right before the project is archived or deleted here: its row is about to leave the list. */
  onLeaving?: (projectId: string) => void;
}

export default function ProjectItem({ project, conversations, waitingIds, expanded, onNewTask, onOpenSettings, onLeaving }: ProjectItemProps) {
  const listed = waitingIds?.size ? conversations.filter(c => !waitingIds.has(c.id)) : conversations;
  const { t } = useI18n();
  const confirm = useConfirm();
  const toggleExpanded = useProjectStore((s) => s.toggleExpanded);
  const togglePin = useProjectStore((s) => s.togglePin);
  const archiveProject = useProjectStore((s) => s.archiveProject);
  const deleteProject = useProjectStore((s) => s.deleteProject);
  const switchConversation = useChatStore((s) => s.switchConversation);
  const loadConversation = useChatStore((s) => s.loadConversation);
  const activeConversationId = useChatStore((s) => s.activeConversationId);
  const conversationIndex = useChatStore((s) => s.conversationIndex);
  const setViewMode = useSettingsStore((s) => s.setViewMode);
  const viewMode = useSettingsStore((s) => s.viewMode);

  const setConversationProject = useChatStore((s) => s.setConversationProject);

  // Inline rename state — mirrors Sidebar.tsx's editingId pattern so the
  // UX matches Recents exactly.
  const [editingConvId, setEditingConvId] = useState<string | null>(null);
  // Share export dialog target (conversation id)
  const [shareConvId, setShareConvId] = useState<string | null>(null);
  // Whether to show every conversation under this project, or just the first
  // MAX_VISIBLE_CONVERSATIONS. Toggled by the "+N more" / "show less" button.
  const [showAll, setShowAll] = useState(false);
  // A task of this project opened from the search: the list shows every task when the task is
  // past the first ones, and its row scrolls into view and clears the request.
  const revealConversationId = useProjectStore((s) => s.revealConversationId);
  const clearRevealConversation = useProjectStore((s) => s.clearRevealConversation);
  const revealIndex = revealConversationId ? listed.findIndex((c) => c.id === revealConversationId) : -1;
  if (expanded && revealIndex >= MAX_VISIBLE_CONVERSATIONS && !showAll) setShowAll(true);
  useEffect(() => {
    if (!expanded || revealIndex < 0 || !revealConversationId) return;
    const row = conversationRowElement(revealConversationId);
    if (!row) return;
    row.scrollIntoView({ block: 'nearest' });
    clearRevealConversation();
  }, [expanded, revealIndex, revealConversationId, showAll, clearRevealConversation]);
  // Whether the project row's 「更多操作」 menu is open: its button stays visible meanwhile.
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  // After a task is deleted from its row menu the focus goes on to a row of this project, else to
  // the project's own row, never to the window.
  const rowFocus = useConversationRowFocus(() => projectRowElement(project.id));
  // The project's name names the group of its row's buttons.
  const nameId = useId();
  // 删除会话 for a task of this project: a task whose record cannot be read is deleted only after
  // a question. No undo is offered here.
  const deletion = useDeleteConversation(rowFocus, false);
  // The project's tasks as of the last render: the delete question unlinks those it has at the answer.
  const latestConversations = useRef(conversations);
  useLayoutEffect(() => { latestConversations.current = conversations; });
  // What a menu item starts once its menu has gone: a rename field, a confirmation or
  // a window must not open while the closing menu still holds focus.
  // `holdFocus`: the rename field must not have the menu hand focus back to its trigger or
  // the row, because the field needs it. The confirmations, 项目设置 and 导出会话 are
  // ds dialogs that take focus and give it back themselves.
  const afterMenuClose = useRef<{ run: () => void; holdFocus: boolean } | null>(null);

  // Reopening a menu during its exit animation gives it new content, and the close hook
  // of the content it replaces runs at once. Drop the earlier choice on open, or it would
  // be carried out under the new menu.
  const dropActionOnOpen = (open: boolean) => {
    if (!open) return;
    afterMenuClose.current = null;
    rowFocus.forget();
    deletion.menuOpened();
  };

  // Runs from the menus' close-focus hook, once the menu has gone.
  const runAfterMenuClose = (event: Event) => {
    deletion.menuClosed();
    const pending = afterMenuClose.current;
    if (!pending) {
      // 删除会话 took the row away while the menu was closing: the focus goes on to a row.
      rowFocus.afterMenuClose(event);
      return;
    }
    afterMenuClose.current = null;
    if (pending.holdFocus) event.preventDefault();
    pending.run();
  };

  const handleConvClick = useCallback((convId: string) => {
    switchConversation(convId);
    setViewMode('chat');
  }, [switchConversation, setViewMode]);

  // Whether this row's project is still one of the listed projects, as the store holds it now.
  // The answer to a question arrives later than the question: the project may have been
  // archived or deleted from elsewhere meanwhile, and this row may be gone with it.
  const stillListed = () => {
    const current = useProjectStore.getState().projects[project.id];
    return current !== undefined && !current.archived;
  };

  // Both questions are asked from a menu's close hook, later than the choice: a project that
  // has gone meanwhile is asked nothing about. The answer reads the store once more.
  const confirmArchive = async () => {
    if (!stillListed()) return;
    const confirmed = await confirm({
      title: t.project.archiveProject,
      message: format(t.project.archiveConfirm, { name: project.name }),
      confirmLabel: t.project.archive,
      tone: 'danger',
    });
    if (!confirmed || !stillListed()) return;
    onLeaving?.(project.id);
    archiveProject(project.id);
  };

  const confirmDelete = async () => {
    if (!stillListed()) return;
    const confirmed = await confirm({
      title: t.project.deleteProject,
      // The second line names the project.
      message: `${t.project.deleteConfirm}\n${project.name}`,
      confirmLabel: t.project.delete,
      tone: 'danger',
    });
    if (!confirmed || !stillListed()) return;
    // Unlink conversations → they go back to Recents
    for (const conv of latestConversations.current) {
      setConversationProject(conv.id, undefined);
    }
    onLeaving?.(project.id);
    deleteProject(project.id);
  };

  const projectMenuItems = (
    <>
      <MenuItem icon={project.pinned ? AppIcons.unpin : AppIcons.pin} onSelect={() => togglePin(project.id)}>
        {project.pinned ? t.project.unpin : t.project.pin}
      </MenuItem>
      <MenuItem icon={AppIcons.settings} onSelect={() => { afterMenuClose.current = { run: () => onOpenSettings(project.id), holdFocus: false }; }}>
        {t.project.editSettings}
      </MenuItem>
      <MenuItem
        icon={AppIcons.folderOpen}
        onSelect={() => {
          // Open folder in Finder/Explorer
          import('@tauri-apps/plugin-opener').then(({ revealItemInDir }) => {
            revealItemInDir(project.workspacePath).catch(console.error);
          });
        }}
      >
        {t.project.openInFinder}
      </MenuItem>
      <MenuSeparator />
      <MenuItem icon={AppIcons.archive} onSelect={() => { afterMenuClose.current = { run: () => { void confirmArchive(); }, holdFocus: false }; }}>
        {t.project.archive}
      </MenuItem>
      <MenuItem icon={AppIcons.delete} tone="danger" onSelect={() => { afterMenuClose.current = { run: () => { void confirmDelete(); }, holdFocus: false }; }}>
        {t.project.delete}
      </MenuItem>
    </>
  );

  // Aligned with Sidebar.tsx's recents menu (rename / export / move-out / delete) so
  // users get the same verbs whether or not the conversation lives under a project.
  // One list, shown both by right-click and by the "⋯" button.
  const conversationMenuItems = (convId: string) => (
    <>
      <RenameConversationMenuItem conversationId={convId} onSelect={() => { afterMenuClose.current = { run: () => setEditingConvId(convId), holdFocus: true }; }} />
      <MenuItem
        icon={AppIcons.download}
        onSelect={() => {
          // Pre-load so the share dialog opens straight into ready state,
          // matching Sidebar.handleExport's behavior.
          afterMenuClose.current = {
            run: () => { void loadConversation(convId).then(() => setShareConvId(convId)); },
            holdFocus: false,
          };
        }}
      >
        {t.sidebar.exportConversation}
      </MenuItem>
      <MenuItem icon={AppIcons.remove} onSelect={() => setConversationProject(convId, undefined)}>
        {t.project.removeFromProject}
      </MenuItem>
      <ConversationMoveMenuItems conversationId={convId} onChoose={(run) => { afterMenuClose.current = { run, holdFocus: false }; }} />
      <MenuSeparator />
      <DeleteConversationMenuItem conversationId={convId} onSelect={() => deletion.fromMenu(convId)} />
    </>
  );

  const hasMore = listed.length > MAX_VISIBLE_CONVERSATIONS;
  const visibleConvs = showAll ? listed : listed.slice(0, MAX_VISIBLE_CONVERSATIONS);

  return (
    <div>
      {/* Project header row */}
      <ContextMenu content={projectMenuItems} onOpenChange={dropActionOnOpen} onCloseAutoFocus={runAfterMenuClose}>
        {/* A group named by the project: 新任务 and 更多操作 read the same on every row. */}
        <div role="group" aria-labelledby={nameId} className="group flex items-center gap-1">
          <NavItem
            id={nameId}
            icon={expanded ? AppIcons.folderOpen : AppIcons.folder}
            label={project.name}
            trailing={project.pinned ? <span className="flex"><Icon icon={AppIcons.pin} size="sm" /></span> : undefined}
            onClick={() => toggleExpanded(project.id)}
            className="h-sidebar-row min-w-0 flex-1 text-nav"
            {...projectRowProps(project.id)}
          />
          <IconButton
            icon={AppIcons.add}
            label={t.project.newTask}
            size="sm"
            onClick={(e) => { e.stopPropagation(); onNewTask(project.id); }}
            className={REVEAL}
          />
          {/* The right-click menu's items, for the keyboard and for a screen reader. The row is
              no part of a `RowMenus` list, so this is a menu of its own. */}
          <Menu
            open={projectMenuOpen}
            onOpenChange={(next) => { dropActionOnOpen(next); setProjectMenuOpen(next); }}
            onCloseAutoFocus={runAfterMenuClose}
            trigger={(
              <IconButton
                icon={AppIcons.more}
                label={t.sidebar.moreActions}
                size="sm"
                className={cn(REVEAL, projectMenuOpen && 'opacity-100')}
              />
            )}
          >
            {projectMenuItems}
          </Menu>
        </div>
      </ContextMenu>

      {/* Expanded content */}
      {expanded && (
        <div className="mt-1 space-y-1">
          {/* One right-click menu and one "⋯" menu for all the task rows. */}
          <RowMenus
            items={conversationMenuItems}
            moreLabel={t.sidebar.moreActions}
            onOpenChange={dropActionOnOpen}
            onCloseAutoFocus={runAfterMenuClose}
            className="space-y-1"
          >
            {(menus) => visibleConvs.map(conv => (
              <ConversationRow key={conv.id} id={conv.id} conv={conv} project menus={menus}
                selected={conv.id === activeConversationId && viewMode === 'chat'} onSelect={handleConvClick}
                editing={editingConvId === conv.id} onFinishEdit={setEditingConvId} />
            ))}
          </RowMenus>

          {hasMore && (
            <div className="pl-6">
              <Button
                variant="plain"
                size="sm"
                onClick={() => setShowAll((v) => !v)}
                className="text-label-tertiary hover:text-label"
              >
                {showAll
                  ? t.project.showLess
                  : format(t.project.showMore, { count: listed.length - MAX_VISIBLE_CONVERSATIONS })}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Share export preview — mirrors the one Sidebar renders for Recents */}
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
