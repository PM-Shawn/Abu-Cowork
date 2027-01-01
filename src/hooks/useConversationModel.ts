import { useCloudTaskSettings } from '@/hooks/useCloudTaskSettings';
import { useChatStore } from '@/stores/chatStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { resolveConversationModel } from '@/utils/conversationModel';

/** Omit the id for the open conversation; null addresses the new-task page. A conversation in the cloud has the model the server holds. */
export function useConversationModel(conversationId?: string | null) {
  const defaultModel = useSettingsStore((state) => state.activeModel);
  const id = useChatStore((state) => (conversationId === undefined ? state.activeConversationId : conversationId));
  const cloudModel = useCloudTaskSettings(id)?.model;
  const model = useChatStore((state) => resolveConversationModel(state, defaultModel, conversationId));
  return cloudModel ?? model;
}
