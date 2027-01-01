import { useContext, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Button } from '@/components/ds/button';
import { AppIcons } from '@/components/ds/icons';
import { requestDispatchCancel } from '@/core/agent/dispatchCancel';
import { lineOf } from '@/core/cloud/dataLine';
import { stopCloudExpert } from '@/core/cloud/stopExpert';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { cloudChangeBlocked } from '@/hooks/useCloudRun';
import { useCloudConversationId } from '@/hooks/useConversationMove';
import { format, useI18n } from '@/i18n';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import type { CloudExpert, StopTarget } from './teamDispatches';

/**
 * Stops one hand-off, on this computer or in the cloud; the others and the task go on. Its owner shows
 * it while the hand-off runs and keys it by the hand-off.
 */
export default function StopDispatchButton({ conversationId, target, member, children }: {
  conversationId: string;
  target: StopTarget;
  member: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const cloud = useContext(CloudConnectionContext);
  const snapshot = useSyncExternalStore(cloud.subscribe, cloud.getSnapshot);
  const cloudId = useCloudConversationId(conversationId);
  const listed = useCloudTaskStore((s) => (cloudId ? s.conversations[cloudId] : undefined));
  // From the press on until the hand-off leaves the page: the server ends the expert after its answer.
  const [asked, setAsked] = useState(false);
  const inCloud = 'expert' in target;
  const blocked = inCloud ? cloudChangeBlocked(t, listed, snapshot) : undefined;
  const name = format(t.workspace.teamStopDispatch, { member });

  const stopInCloud = async (expert: CloudExpert) => {
    const line = lineOf(snapshot);
    if (asked || !cloudId || !line) return;
    setAsked(true);
    const failure = await stopCloudExpert(cloudId, expert, cloud.on(line).call);
    if (!failure) return;
    useToastStore.getState().addToast({ type: 'error', title: failure.message, ...(failure.detail && { message: failure.detail }) });
    setAsked(false);
  };

  return (
    <Button
      variant="secondary"
      size="sm"
      icon={AppIcons.stop}
      busy={asked}
      disabled={!!blocked}
      onClick={() => {
        if ('expert' in target) void stopInCloud(target);
        else requestDispatchCancel(target.key);
      }}
      aria-label={name}
      title={blocked ?? name}
    >
      {children}
    </Button>
  );
}
