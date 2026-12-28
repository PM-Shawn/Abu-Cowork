import { memo, useSyncExternalStore } from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { Icon } from '@/components/ds/icon';
import { AppIcons } from '@/components/ds/icons';
import { Pressable } from '@/components/ds/pressable';
import { Spinner } from '@/components/ds/spinner';
import { FOCUS_RING } from '@/components/ds/styles';
import { Tag } from '@/components/ds/tag';
import { TextField } from '@/components/ds/text-field';
import AppLogo from '@/components/app/AppLogo';
import ImportedBadge from '@/components/sidebar/ImportedBadge';
import { conversationRowProps } from '@/components/sidebar/conversationRowFocus';
import { opensOnKey } from '@/components/sidebar/rowKeys';
import type { RowMenuControls } from '@/components/sidebar/RowMenus';
import { cloudRunStatusLabel } from '@/core/cloud/cloudTaskRuntime';
import { cloudConnection } from '@/core/cloud/connection';
import { renameConversation } from '@/core/cloud/renameConversation';
import { resolveText } from '@/core/app/appBinding';
import { getPlatformShortLabel } from '@/core/im/platformLabels';
import type { ConversationMeta } from '@/core/session/conversationWriter';
import { useCloudConversationId, useConversationDeletion, useConversationPlace } from '@/hooks/useConversationMove';
import { appBindingShown } from '@/stores/appStore';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';

function useRowStatus(id: string, cloudId: string | undefined) {
  const { t: { cloud } } = useI18n();
  const task = useCloudTaskStore(s => cloudId ? s.conversations[cloudId] : undefined);
  const blocked = useCloudTaskStore(s => cloudId && s.goals[cloudId]?.state.phase === 'blocked');
  const folder = useCloudTaskStore(s => cloudId && s.needsFolder[id]);
  const unread = useCloudTaskStore(s => cloudId && s.runHistory[cloudId]?.unread);
  const running = useChatStore(s => s.conversations[id]?.status === 'running');
  const local = useChatStore(s => s.unreadResults[id]);
  const deleting = useConversationDeletion(id) !== undefined;
  if (deleting) return { tone: 'neutral', label: cloud.deletingConversation } as const;
  if (task?.status === 'waiting') {
    const label = cloudRunStatusLabel(cloud, task.status, task.waitingFor, task.pendingDetail);
    if (label) return { tone: 'warning', label } as const;
  }
  if (blocked) return { tone: 'warning', label: cloud.waitingGoalBlocked } as const;
  if (folder) return { tone: 'warning', label: cloud.waitingSaveLocation } as const;
  // A compaction is no turn of the conversation, so the row says what it said before.
  const compacting = task?.compaction?.state === 'running';
  if (task?.status === 'queued' && !compacting) return { tone: 'neutral', label: cloud.queuedShort } as const;
  if (running || (!compacting && (task?.status === 'running' || task?.status === 'retrying'))) return { tone: 'running', label: cloud.runningShort } as const;
  if (local === 'error' || (unread && task?.status === 'failed')) return { tone: 'danger', label: cloud.runFailed } as const;
  if (local === 'completed' || (unread && task?.status === 'finished')) return { tone: 'done', label: cloud.runCompleted } as const;
  return null;
}

function RowStatus({ status }: { status: ReturnType<typeof useRowStatus> }) {
  if (!status) return null;
  const { tone, label } = status;
  if (tone === 'done') return <span className="size-2 shrink-0 rounded-full bg-success" role="img" aria-label={label} />;
  if (tone === 'running') return <span className="inline-flex shrink-0 items-center"><Spinner size="sm" label={label} /></span>;
  return (
    <span className="inline-flex min-w-0 max-w-full items-center rounded-control bg-surface [&>span]:max-w-full">
      <Tag tone={tone} title={label}><span className="truncate">{label}</span></Tag>
    </span>
  );
}

interface RowProps {
  id: string;
  conv?: ConversationMeta;
  other?: CloudConversationState;
  selected: boolean;
  project?: boolean;
  waiting?: boolean;
  appsLabOn?: boolean;
  editing?: boolean;
  onFinishEdit?: (id: null) => void;
  menus?: RowMenuControls;
  onSelect: (id: string) => void;
}

export default memo(function ConversationRow({
  id, conv, other, selected, project, waiting, appsLabOn, editing, onFinishEdit, menus, onSelect,
}: RowProps) {
  const { t } = useI18n();
  const snapshot = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const place = useConversationPlace(id);
  const online = snapshot.status === 'connected';
  const cloudId = useCloudConversationId(id);
  const status = useRowStatus(id, cloudId);
  const serverTitle = useCloudTaskStore(s => waiting && cloudId ? s.conversations[cloudId]?.title : undefined);
  const rawTitle = conv?.title ?? other?.title ?? serverTitle;
  if (rawTitle === undefined) return null;
  const title = waiting && !rawTitle.trim() ? t.cloud.loadingConversationName
    : rawTitle.replace(/\[Attachment:\s*`[^`]*`\]\s*/g, '').trim() || rawTitle;
  const device = other && (other.deviceName ?? t.cloud.otherComputer);
  const open = () => onSelect(id);
  return (
    <div
      {...conversationRowProps(id, waiting ? 'waiting' : project ? `project:${conv?.projectId}` : 'recent')}
      role="button"
      tabIndex={0}
      onClick={open}
      onKeyDown={opensOnKey(open)}
      onContextMenu={e => menus?.onRowContextMenu(e, id)}
      onPointerDown={e => menus?.onRowPointerDown(e, id)}
      aria-current={selected ? 'true' : undefined}
      title={waiting && status ? `${title} · ${status.label}` : undefined}
      className={cn(
        'group flex w-full cursor-pointer rounded-control pr-2 text-left text-nav transition-colors duration-fast',
        FOCUS_RING, project ? 'pl-8' : 'pl-2',
        waiting ? 'flex-col gap-1 py-1.5' : 'h-sidebar-row items-center gap-2',
        other && 'gap-1.5',
        selected ? 'bg-fill-selected text-label' : 'hover:bg-fill-hover',
        !selected && project ? 'text-label-secondary hover:text-label' : 'text-label',
      )}
    >
      <div className={waiting ? 'flex min-w-0 items-center gap-1.5' : 'contents'}>
        {!other && (waiting || place?.location === 'cloud') && (
          <span className="inline-flex shrink-0" title={online ? t.cloud.locationCloudTooltip : t.cloud.locationCloudOfflineTooltip}>
            <Icon icon={online ? AppIcons.cloud : AppIcons.offline} size="sm" className="text-label-tertiary" />
          </span>
        )}
        {!project && !waiting && conv?.imPlatform && (
          <span className="inline-flex shrink-0 rounded-control bg-surface">
            <Tag title={conv.imPlatform}>{getPlatformShortLabel(conv.imPlatform)}</Tag>
          </span>
        )}
        {conv?.importedFrom && <ImportedBadge importedAt={conv.importedFrom.importedAt} />}
        {conv?.savedCopy && <span className="inline-flex shrink-0 rounded-control bg-surface"><Tag>{t.chat.savedCopyTag}</Tag></span>}
        {conv?.appBinding && appsLabOn !== undefined && appBindingShown(conv.appBinding, appsLabOn) && (
          <span title={resolveText(conv.appBinding.appName)} data-testid="conversation-app-icon">
            <AppLogo name={resolveText(conv.appBinding.appName)} logo={conv.appBinding.appLogo} logoDark={conv.appBinding.appLogoDark} icon={conv.appBinding.appIcon} size="sm" className="rounded-control" />
          </span>
        )}
        {editing ? (
          <TextField
            autoFocus
            aria-label={t.sidebar.renameConversation}
            defaultValue={rawTitle}
            className="min-w-0 flex-1 text-nav"
            onClick={e => e.stopPropagation()}
            onBlur={e => {
              const value = e.target.value.trim();
              if (value && value !== rawTitle) void renameConversation(id, value);
              onFinishEdit?.(null);
            }}
            onKeyDown={e => {
              if (e.key === 'Enter') e.currentTarget.blur();
              if (e.key === 'Escape') onFinishEdit?.(null);
            }}
          />
        ) : (
          <span title={title} className={cn('min-w-0 flex-1 truncate', status?.tone === 'done' && 'font-medium')}>{title}</span>
        )}
        {device && (
          <span className="inline-flex max-w-16 shrink-0 items-center rounded-control bg-surface [&>span]:max-w-full">
            <Tag title={device}>
              <Icon icon={AppIcons.monitor} size="sm" className="shrink-0" />
              <span className="truncate">{device}</span>
            </Tag>
          </span>
        )}
        {!waiting && !other && <RowStatus status={status} />}
        {!editing && menus && (
          <Pressable
            aria-label={t.sidebar.moreActions}
            title={t.sidebar.moreActions}
            {...menus.moreButtonProps(id)}
            className={cn(
              'inline-flex size-6 shrink-0 items-center justify-center rounded-control text-label-secondary opacity-0 hover:bg-fill-hover hover:text-label group-hover:opacity-100 focus-visible:opacity-100',
              menus.isMoreOpen(id) && 'opacity-100',
            )}
          >
            <Icon icon={AppIcons.more} size="sm" />
          </Pressable>
        )}
      </div>
      {waiting && <div className="flex min-w-0 items-center pl-5"><RowStatus status={status} /></div>}
    </div>
  );
});
