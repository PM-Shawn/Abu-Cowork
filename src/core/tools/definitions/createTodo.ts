import type { ToolDefinition, ToolExecutionContext } from '../../../types';
import { TOOL_NAMES } from '../toolNames';
import { getI18n, format } from '../../../i18n';

export interface TodoProposalDraft {
  title: string;
  /** The title with its reason, as the inbox shows it. */
  summary: string;
}

/** `submit` hands the proposal to the user's inbox: this computer's own, or through the server. */
export function createCreateTodoTool(submit: (draft: TodoProposalDraft, context: ToolExecutionContext | undefined) => Promise<void>): ToolDefinition {
  return {
    name: TOOL_NAMES.CREATE_TODO,
    description:
      'Submit a "to-do proposal" to the user\'s inbox. Call this when you identify something the user will need to do later in the conversation, or when you want to proactively help the user follow up. The tool call itself does not create the to-do immediately — it only becomes a real to-do item after the user clicks "Add to To-do" in their inbox. Use the title field to summarize the to-do in one sentence, using business language from the user\'s perspective, without mentioning tool names or internal details.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'To-do title. One sentence, at most ~60 characters. Example: "Organize last week\'s three drafts and archive them".',
        },
        reason: {
          type: 'string',
          description: 'Optional: why this to-do is suggested (one sentence), shown to the user to help them decide whether to accept it.',
        },
      },
      required: ['title'],
    },
    execute: async (input, context) => {
      const tt = getI18n().toolResult.todo;
      const title = String(input.title ?? '').trim();
      if (!title) return tt.errTitleEmpty;
      const reasonRaw = input.reason;
      const reason = typeof reasonRaw === 'string' ? reasonRaw.trim() : '';
      await submit({ title, summary: reason ? `${title}（${reason}）` : title }, context);
      return format(tt.proposalAdded, { title });
    },
    isConcurrencySafe: true,
  };
}
