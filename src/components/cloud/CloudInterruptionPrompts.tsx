import { useEffect, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';
import { useI18n } from '@/i18n';
import { cloudConnection } from '@/core/cloud/connection';
import { conversationPlace } from '@/core/cloud/conversationPlace';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { watchInterruptions, type InterruptedEntry } from '@/core/cloud/interruptionPrompts';
import { loadIndex } from '@/core/session/conversationStorage';
import { useConversationMoves } from '@/hooks/useConversationMove';
import { useChatStore } from '@/stores/chatStore';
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

const promptKey = (id: string) => `cloud-interruption:${id}`;

function placeNow(id: string, entry: InterruptedEntry | undefined) {
  return conversationPlace(id, {
    snapshot: cloudConnection.getSnapshot(), entry, handoff: useHandoffStore.getState(), cloudTasks: useCloudTaskStore.getState(),
  });
}

/**
 * An offer stays while the conversation is on this computer with no move under way; a server that
 * is away for a while keeps it. A conversation deleted, in the cloud or moving loses it.
 */
function offerStands(id: string): boolean {
  const entry = useChatStore.getState().conversationIndex[id];
  if (!entry) return false;
  const place = placeNow(id, entry);
  return place.location === 'device' && (place.move !== 'toCloud' || place.moveAvailable);
}

/**
 * After a quit or a sleep of this computer interrupted a conversation, offers 「交给云端继续」 for it
 * once the server is connected (PRD S7): a notice named by the conversation's title that stays
 * until it is answered or closed, or until a move of the conversation starts, it is in the cloud or
 * it is deleted. Renders nothing; mounted where the cloud bridge is available.
 */
export default function CloudInterruptionPrompts() {
  const { t } = useI18n();
  const moves = useConversationMoves();
  // The watch starts once; the notices it adds read the words and the move as they are then.
  const latest = useRef({ t, moves });
  useEffect(() => { latest.current = { t, moves }; });
  useEffect(() => {
    const offered = new Set<string>();
    const withdraw = () => {
      for (const id of offered) {
        const toast = useToastStore.getState().toasts.find((item) => item.dedupeKey === promptKey(id));
        if (!toast) offered.delete(id);
        else if (!offerStands(id)) {
          offered.delete(id);
          useToastStore.getState().removeToast(toast.id);
        }
      }
    };
    const stops = [
      cloudConnection.subscribe(withdraw), useHandoffStore.subscribe(withdraw),
      useCloudTaskStore.subscribe(withdraw), useChatStore.subscribe(withdraw),
    ];
    const stopWatch = watchInterruptions({
      connection: cloudConnection,
      list: async () => (await import('@/core/cloud/handoff')).interruptedConversations(),
      dismiss: async (id) => (await import('@/core/cloud/handoff')).dismissInterruption(id),
      onWake,
      entry: async (id) => (await loadIndex()).entries[id],
      canHandOff: (id, entry) => {
        const place = placeNow(id, entry);
        return place.move === 'toCloud' && place.moveAvailable;
      },
      prompt: (id, title) => {
        const label = latest.current.t.cloud.moveToCloud;
        offered.add(id);
        useToastStore.getState().addToast({
          type: 'info', title, duration: 0, dedupeKey: promptKey(id),
          actions: [{ label, onClick: () => { void latest.current.moves.toCloud(id); } }],
        });
      },
    });
    return () => {
      stopWatch();
      for (const stop of stops) stop();
    };
  }, []);
  return null;
}
