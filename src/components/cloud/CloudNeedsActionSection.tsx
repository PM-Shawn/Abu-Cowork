import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { FOCUS_RING } from '@/components/ds/styles';
import { Tag } from '@/components/ds/tag';
import { opensOnKey } from '@/components/sidebar/rowKeys';
import { cloudRunStatusLabel } from '@/core/cloud/cloudTaskRuntime';
import { useCloudConversationState, useCloudWaitingConversations } from '@/hooks/useConversationMove';
import { useChatStore } from '@/stores/chatStore';

/** A sidebar row's state of its cloud task: the same words the conversation shows (S4), for a queued or waiting task. */
export function CloudRunStatusText({ conversationId }: { conversationId: string }) {
  const { t } = useI18n();
  const conversation = useCloudConversationState(conversationId);
  if (!conversation) return null;
  const label = cloudRunStatusLabel(t.cloud, conversation.status, conversation.waitingFor, conversation.pendingDetail);
  if (!label) return null;
  return (
    <span className="inline-flex shrink-0 items-center">
      <Tag tone={conversation.status === 'waiting' ? 'warning' : 'neutral'}>{label}</Tag>
    </span>
  );
}

function WaitingRow({ conversationId, selected, onSelect }: { conversationId: string; selected: boolean; onSelect: (id: string) => void }) {
  const localTitle = useChatStore((state) => state.conversationIndex[conversationId]?.title);
  const title = useCloudConversationState(conversationId)?.title || localTitle;
  const open = () => onSelect(conversationId);
  if (title === undefined) return null;
  return (
    <div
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
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <CloudRunStatusText conversationId={conversationId} />
    </div>
  );
}

/**
 * 「等你处理」 at the top of the conversation list (S4, S7, flow 2.3): every conversation in the
 * cloud whose run waits for the person. The group is gone once none waits.
 */
export default function CloudNeedsActionSection({
  activeConversationId,
  onSelect,
}: {
  activeConversationId: string | null;
  onSelect: (conversationId: string) => void;
}) {
  const { t } = useI18n();
  const waiting = useCloudWaitingConversations();
  if (waiting.length === 0) return null;
  return (
    <section aria-label={t.cloud.needsActionSection} className="px-4 pt-2 pb-1" data-testid="cloud-needs-action-section">
      <div className="flex h-7 items-center px-2 text-ui-sm font-medium text-label-tertiary">
        {t.cloud.needsActionSection}
      </div>
      <div className="space-y-1">
        {waiting.map((conversationId) => (
          <WaitingRow
            key={conversationId}
            conversationId={conversationId}
            selected={conversationId === activeConversationId}
            onSelect={onSelect}
          />
        ))}
      </div>
    </section>
  );
}
