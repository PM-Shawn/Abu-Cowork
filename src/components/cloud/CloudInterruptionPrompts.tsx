import { useEffect, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';
import { useI18n } from '@/i18n';
import { cloudConnection } from '@/core/cloud/connection';
import { conversationPlace } from '@/core/cloud/conversationPlace';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { watchInterruptions } from '@/core/cloud/interruptionPrompts';
import { loadIndex } from '@/core/session/conversationStorage';
import { useConversationMoves } from '@/hooks/useConversationMove';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';

/** Calls `listener` each time the main process reports the conversations a sleep interrupted, on wake. */
function onWake(listener: () => void): () => void {
  let disposed = false;
  let unlisten: (() => void) | undefined;
  void listen('cloud-interruptions', () => {
    if (!disposed) listener();
  }).then((stop) => {
    if (disposed) stop();
    else unlisten = stop;
  });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

/**
 * After a quit or a sleep of this computer interrupted a conversation, offers 「交给云端继续」 for it
 * once the server is connected (PRD S7): a notice named by the conversation's title that stays
 * until it is answered or closed. Renders nothing; mounted where the cloud bridge is available.
 */
export default function CloudInterruptionPrompts() {
  const { t } = useI18n();
  const moves = useConversationMoves();
  // The watch starts once; the notices it adds read the words and the move as they are then.
  const latest = useRef({ t, moves });
  useEffect(() => { latest.current = { t, moves }; });
  useEffect(() => {
    return watchInterruptions({
      connection: cloudConnection,
      list: async () => (await import('@/core/cloud/handoff')).interruptedConversations(),
      dismiss: async (id) => (await import('@/core/cloud/handoff')).dismissInterruption(id),
      onWake,
      entry: async (id) => (await loadIndex()).entries[id],
      canHandOff: (id, entry) => {
        const place = conversationPlace(id, {
          snapshot: cloudConnection.getSnapshot(), entry, handoff: useHandoffStore.getState(), cloudTasks: useCloudTaskStore.getState(),
        });
        return place.move === 'toCloud' && place.moveAvailable;
      },
      prompt: (id, title) => {
        const label = latest.current.t.cloud.moveToCloud;
        useToastStore.getState().addToast({
          type: 'info', title, duration: 0, dedupeKey: `cloud-interruption:${id}`,
          actions: [{ label, onClick: () => { void latest.current.moves.toCloud(id); } }],
        });
      },
    });
  }, []);
  return null;
}
