import { useMemo, useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { format, useI18n } from '@/i18n';
import { useConfirm } from '@/components/ds/confirm-context';
import { CloudDisconnectedError } from '@/core/cloud/client';
import { cloudConnection } from '@/core/cloud/connection';
import { conversationPlace, type ConversationPlace } from '@/core/cloud/conversationPlace';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';

/** Where the conversation `id` runs and the move its menus offer; null for no conversation. */
export function useConversationPlace(id: string | null): ConversationPlace | null {
  const snapshot = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const entry = useChatStore((s) => (id ? s.conversationIndex[id] : undefined));
  const handoff = useHandoffStore(useShallow((s) => (id ? {
    phase: s.conversations[id], outgoing: s.outgoing[id], incoming: s.incoming[id], installed: s.installed[id],
    sent: s.sent[id], named: s.serverConversations[id],
  } : null)));
  const cloudTasks = useCloudTaskStore(useShallow((s) => (id ? {
    link: s.links[id], send: s.sends[id], uploadRequest: s.uploadRequests[id], listed: s.conversations,
  } : null)));
  if (!id || !handoff || !cloudTasks) return null;
  const only = <T>(value: T | undefined): Record<string, T> => (value === undefined ? {} : { [id]: value });
  return conversationPlace(id, {
    snapshot,
    entry,
    handoff: {
      conversations: only(handoff.phase), outgoing: only(handoff.outgoing), incoming: only(handoff.incoming),
      installed: only(handoff.installed), sent: only(handoff.sent), serverConversations: only(handoff.named),
    },
    cloudTasks: { links: only(cloudTasks.link), sends: only(cloudTasks.send), uploadRequests: only(cloudTasks.uploadRequest), conversations: cloudTasks.listed },
  });
}

/** 「交给云端继续」, 「移回这台电脑」 and the cancel of a move that waits for the step in progress. */
export function useConversationMoves() {
  const { t } = useI18n();
  const confirm = useConfirm();
  const addToast = useToastStore((s) => s.addToast);
  return useMemo(() => {
    const failureText = (error: unknown) => {
      if (error instanceof CloudDisconnectedError || cloudConnection.getSnapshot().status !== 'connected') return t.cloud.serverOffline;
      return error instanceof Error ? error.message : String(error);
    };
    const titleOf = (move: 'toCloud' | 'toDevice') => (move === 'toCloud' ? t.cloud.moveToCloud : t.cloud.moveToDevice);
    return {
      toCloud: async (id: string) => {
        // The move's code loads with the first move: the views that offer it open with the app.
        const { getHandoffDeviceConnectors, handoffToCloud } = await import('@/core/cloud/handoff');
        try {
          // Connectors only this computer has are listed before the conversation leaves it.
          const connectors = await getHandoffDeviceConnectors(id);
          if (connectors.length > 0) {
            const confirmed = await confirm({
              title: t.cloud.moveToCloud,
              message: format(t.cloud.localOnlyConnectorsNotice, { names: connectors.map((connector) => connector.name).join('、') }),
              confirmLabel: t.cloud.moveToCloud,
            });
            if (!confirmed) return;
          }
          await handoffToCloud(id);
        } catch (error) {
          addToast({ type: 'error', title: t.cloud.moveToCloud, message: failureText(error) });
          return;
        }
        // A move cancelled while it waited for the step in progress returns with the conversation here.
        if (useHandoffStore.getState().conversations[id] === 'cloud') addToast({ type: 'success', title: t.cloudRun.movedToCloud });
      },
      toDevice: async (id: string) => {
        const { moveBackToThisComputer } = await import('@/core/cloud/handoff');
        try {
          await moveBackToThisComputer(id);
        } catch (error) {
          addToast({ type: 'error', title: t.cloud.moveToDevice, message: failureText(error) });
        }
      },
      cancel: async (id: string, move: 'toCloud' | 'toDevice') => {
        const { cancelHandoff } = await import('@/core/cloud/handoff');
        try {
          await cancelHandoff(id);
        } catch (error) {
          addToast({ type: 'error', title: titleOf(move), message: failureText(error) });
        }
      },
    };
  }, [t, confirm, addToast]);
}
