import { useCallback } from 'react';
import { applyModelPick } from '@/components/chat/modelPick';
import { useChangeCloudTaskSettings } from '@/hooks/useCloudTaskSettings';
import { useChatStore } from '@/stores/chatStore';
import { useSettingsStore } from '@/stores/settingsStore';

/**
 * The person's pick of a model for the conversation `conversationId` (null: the new-task page),
 * kept for new conversations as well. A conversation in the cloud has its model on the server.
 */
export function useModelPick(conversationId: string | null): (providerId: string, modelId: string) => void {
  const selectModel = useSettingsStore((s) => s.selectModel);
  const setConversationModel = useChatStore((s) => s.setConversationModel);
  const { change } = useChangeCloudTaskSettings(conversationId);
  return useCallback((providerId, modelId) => {
    if (change) {
      void change({ model: { providerId, modelId } }).then((saved) => { if (saved) selectModel(providerId, modelId); });
      return;
    }
    applyModelPick({ activeConversationId: conversationId, providerId, modelId }, { selectModel, setConversationModel });
  }, [change, conversationId, selectModel, setConversationModel]);
}
