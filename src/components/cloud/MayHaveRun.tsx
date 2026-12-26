import { useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Pressable } from '@/components/ds/pressable';
import { cloudConnection } from '@/core/cloud/connection';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { placeOfRun } from '@/core/cloud/ranIn';
import { useI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { mayHaveRunText } from './sendAgain';

/** The hint of a message that may have run, with the way to the conversation it may have run in. */
export default function MayHaveRun({ conversationId, ranIn }: { conversationId: string; ranIn: string | undefined }) {
  const { t } = useI18n();
  const snapshot = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot);
  const index = useChatStore(state => state.conversationIndex);
  const handoff = useHandoffStore(useShallow(({ conversations, moveBacks, handOvers, sent, serverConversations }) =>
    ({ conversations, moveBacks, handOvers, sent, serverConversations })));
  const cloudTasks = useCloudTaskStore(useShallow(({ links, sends, uploadRequests, conversations, copies, deletions }) =>
    ({ links, sends, uploadRequests, conversations, copies, deletions })));
  const { where, opens } = placeOfRun(conversationId, ranIn, { snapshot, index, handoff, cloudTasks });
  return (
    <>
      {mayHaveRunText(t, where)}
      {opens !== undefined && (
        <Pressable className="ml-1 rounded-control text-link" onClick={() => void useChatStore.getState().switchConversation(opens)}>
          {t.cloud.openThatConversation}
        </Pressable>
      )}
    </>
  );
}
