import { useSyncExternalStore } from 'react';
import { cloudConnection } from '@/core/cloud/connection';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { useCloudConversationId } from '@/hooks/useConversationMove';
import { useI18n } from '@/i18n';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';

/** Why the conversation `id` cannot be renamed now: the server holds the name of one in the cloud, and one on its way takes its name along. */
export function useRenameBlocked(id: string | null | undefined): string | undefined {
  const { t } = useI18n();
  const { status } = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const cloudId = useCloudConversationId(id);
  const sending = useCloudTaskStore((s) => Boolean(id && !cloudId && s.sends[id]));
  const moving = useHandoffStore((s) => Boolean(id && (s.handOvers[id] || s.moveBacks[id])));
  if (sending) return t.cloud.settingsAfterSend;
  if (moving) return t.cloud.renameWhileMoving;
  if (cloudId === undefined || status === 'connected') return undefined;
  return status === 'connecting' ? t.cloud.connecting : t.cloud.renameOffline;
}
