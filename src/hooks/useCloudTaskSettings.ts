import { useCallback, useContext, useSyncExternalStore } from 'react';
import { configureCloudTask, type CloudTaskChange } from '@/core/cloud/cloudTaskSettings';
import { lineOf } from '@/core/cloud/dataLine';
import { cloudTeamRefusal, cloudTeamRefusalText } from '@/core/cloud/teamSync';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { useCloudConversationId } from '@/hooks/useConversationMove';
import { readOnConnection } from '@/hooks/useCloudRun';
import { useI18n } from '@/i18n';
import { useCloudTaskStore, type CloudTaskSettings } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';

/** The model, the permission mode and the team the server holds for the conversation `id`; undefined for one that is not in the cloud. */
export function useCloudTaskSettings(id: string | null | undefined): CloudTaskSettings | undefined {
  const cloudId = useCloudConversationId(id);
  return useCloudTaskStore((s) => (cloudId ? s.settings[cloudId] : undefined));
}

/**
 * Changing the model, the permission mode or the team of the conversation `id`. `change` is there for a
 * conversation in the cloud, whose settings the server holds; `blocked` is why none can be changed
 * now, and `busy` says that a change is on its way.
 */
export function useChangeCloudTaskSettings(id: string | null | undefined) {
  const { t } = useI18n();
  const cloud = useContext(CloudConnectionContext);
  const snapshot = useSyncExternalStore(cloud.subscribe, cloud.getSnapshot);
  const cloudId = useCloudConversationId(id);
  const listed = useCloudTaskStore((s) => (cloudId ? s.conversations[cloudId] : undefined));
  // The task being sent names its model and permission mode already.
  const sending = useCloudTaskStore((s) => Boolean(id && !cloudId && (s.sends[id] || s.uploadRequests[id])));
  const busy = useCloudTaskStore((s) => Boolean(cloudId && s.savingSettings[cloudId]));
  const waitsForConnection = snapshot.status === 'loading' || snapshot.status === 'connecting' || snapshot.status === 'connected';
  const blocked = sending ? t.cloud.settingsAfterSend
    : !cloudId || readOnConnection(listed, snapshot) ? undefined
      : waitsForConnection ? t.cloud.connecting : t.cloud.serverOffline;

  /** Resolves true once the server saved the change; a failed one gives a notice and leaves the value as it was. */
  const change = useCallback(async (settings: CloudTaskChange): Promise<boolean> => {
    const { addToast } = useToastStore.getState();
    const store = useCloudTaskStore.getState();
    const refusal = settings.teamId ? cloudTeamRefusal(cloud, settings.teamId) : undefined;
    if (refusal) {
      addToast({ type: 'error', title: cloudTeamRefusalText(t, refusal) });
      return false;
    }
    const line = lineOf(snapshot);
    if (blocked || !cloudId || !line) {
      addToast({ type: 'error', title: blocked ?? t.cloud.connecting });
      return false;
    }
    if (store.savingSettings[cloudId]) return false;
    store.setSavingSettings(cloudId, true);
    try {
      const failure = await configureCloudTask(cloudId, settings, cloud.on(line).call);
      if (failure) addToast({ type: 'error', title: failure.message, ...(failure.detail && { message: failure.detail }) });
      return !failure;
    } finally {
      store.setSavingSettings(cloudId, false);
    }
  }, [blocked, cloudId, snapshot, cloud, t]);
  return { change: cloudId ? change : undefined, blocked, busy };
}
