import { getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { configureCloudTask } from './cloudTaskSettings';
import { cloudConnection } from './connection';
import { cloudConversationOf } from './conversationPlace';
import { lineOf } from './dataLine';
import { useHandoffStore } from './handoffStore';

/**
 * The person names the conversation `id`. The server holds the name of one in the cloud: the page
 * shows the new name at once, and the former one again, with a notice, when the server did not take it.
 */
export async function renameConversation(id: string, title: string): Promise<void> {
  const chat = useChatStore.getState();
  const former = chat.conversationIndex[id]?.title ?? chat.conversations[id]?.title;
  const snapshot = cloudConnection.getSnapshot();
  const cloudId = cloudConversationOf(id, { snapshot, handoff: useHandoffStore.getState(), cloudTasks: useCloudTaskStore.getState() });
  chat.renameConversation(id, title);
  if (cloudId === undefined) return;
  const line = lineOf(snapshot);
  const failure = line
    ? await configureCloudTask(cloudId, { title }, cloudConnection.on(line).call)
    : { message: getI18n().cloud.renameOffline };
  if (!failure) return;
  const shown = useChatStore.getState().conversationIndex[id]?.title;
  if (former !== undefined && shown === title) useChatStore.getState().renameConversation(id, former);
  useToastStore.getState().addToast({ type: 'error', title: failure.message, ...(failure.detail && { message: failure.detail }) });
}
