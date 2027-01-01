import type { ToolDefinition } from '../../../types';
import { useInboxStore } from '../../../stores/inboxStore';
import { createCreateTodoTool } from './createTodo';

export const createTodoTool: ToolDefinition = createCreateTodoTool(async ({ title, summary }, context) => {
  useInboxStore.getState().addItem({
    type: 'agent_proposed_todo',
    summary,
    conversationId: context?.conversationId,
    payload: { draft: { title } },
  });
});
