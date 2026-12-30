import { localIdForCloud, useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useInboxStore } from '@/stores/inboxStore';
import { localConversationId } from './handoffStore';
import type { AutomationSession } from './scheduleLocation';

/**
 * Puts the to-dos that cloud tasks proposed into the inbox of this computer. The server keeps each
 * one until the inbox has it, and an item takes the id of its proposal, so one read twice shows once.
 */
export async function receiveCloudTodos({ serverId, call }: AutomationSession): Promise<void> {
  for (;;) {
    const { items } = await call('todos.pull', {});
    if (!items.length) return;
    for (const { id, conversationId, title, summary } of items) {
      useInboxStore.getState().addItem({
        id, type: 'agent_proposed_todo', summary, payload: { draft: { title } },
        conversationId: localIdForCloud(useCloudTaskStore.getState().links, conversationId, serverId)
          ?? localConversationId(conversationId, serverId),
      });
    }
    await call('todos.ack', { ids: items.map(({ id }) => id), clientRequestId: crypto.randomUUID() });
  }
}
