import { useSyncExternalStore } from 'react';
import { AppIcons } from '@/components/ds/icons';
import { MenuItem } from '@/components/ds/menu';
import { cloudConnection } from '@/core/cloud/connection';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { useCloudConversationId, useConversationDeletion } from '@/hooks/useConversationMove';
import { useI18n } from '@/i18n';

/** 「删除对话」 of a row menu. A conversation the server holds is deleted there first, so that needs the connection. */
export default function DeleteConversationMenuItem({ conversationId, disabledReason, onSelect }: {
  conversationId: string;
  disabledReason?: string;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const { status, server } = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const inCloud = useCloudConversationId(conversationId) !== undefined;
  const mayBeInCloud = useHandoffStore(s => s.handOvers[conversationId]?.asked === true);
  const deleting = useConversationDeletion(conversationId) !== undefined;
  const offline = server !== null && (inCloud || mayBeInCloud) && status !== 'connected';
  const reason = disabledReason
    ?? (deleting ? t.cloud.deletingConversation : !offline ? undefined : status === 'connecting' ? t.cloud.connecting : t.cloud.deleteConversationOffline);
  return (
    <MenuItem icon={AppIcons.delete} tone="danger" disabled={reason !== undefined} title={reason} onSelect={onSelect}>
      {t.sidebar.deleteConversation}
    </MenuItem>
  );
}
