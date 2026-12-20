import { useChatStore } from '@/stores/chatStore';
import { catalogGetCount } from '../../session/conversationStorage';
import { createRecallTool, resolveDisplayCount } from './recallSpecs';
import { matchConversations } from './recallRows';

export { readMemoryTool } from './recallSpecs';

export const recallTool = createRecallTool(async (tokens, limit) => {
  const rows = matchConversations(Object.values(useChatStore.getState().conversationIndex), tokens, limit);
  return Promise.all(rows.map(async row => ({
    ...row, messageCount: await resolveDisplayCount(row.id, row.messageCount,
      Boolean(useChatStore.getState().conversations[row.id]), catalogGetCount),
  })));
});
