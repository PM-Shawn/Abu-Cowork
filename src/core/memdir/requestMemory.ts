import { invoke } from '@tauri-apps/api/core';
import type { Message, ToolCall, ToolCallForContext } from '@/types';
import type { LLMAdapter } from '../llm/adapter';
import { mergeSections, sectionsToString, type PromptSection } from '../llm/promptSections';
import { TOOL_NAMES } from '../tools/toolNames';
import { loadMemoryIndex } from './scan';

export async function memoryIndexSection(workspacePath: string | null): Promise<PromptSection | undefined> {
  try {
    const indices = await Promise.all([
      loadMemoryIndex(null),
      workspacePath ? loadMemoryIndex(workspacePath) : Promise.resolve(''),
    ]);
    const index = indices.filter(Boolean).join('\n').trim();
    if (index) {
      return { name: 'memory-index', text: `\n## Your Long-term Memory Index
The following is your cross-session memory index. Entries marked [feedback] are behavioral guidance from the user and should be followed. If an index entry's description is not enough to make a judgment, call the recall tool to fetch the full content by keyword.
<memory-index>
${index}
</memory-index>`, cacheable: true };
    }
  } catch (err) {
    console.warn('Failed to load memories:', err);
  }
}

async function refreshSections(sections: PromptSection[], workspacePath: string | null) {
  const position = sections.findIndex(section => section.name === 'memory-index' || section.name === 'memory-mgmt');
  if (position < 0) return {};
  const current = sections.filter(section => section.name !== 'memory-index');
  const index = await memoryIndexSection(workspacePath);
  if (index) current.splice(position, 0, index);
  return { systemPrompt: sectionsToString(current), systemPromptSections: mergeSections(current) };
}

export function usesMemory(name: string, input: Record<string, unknown>) {
  return name === TOOL_NAMES.READ_MEMORY || name === TOOL_NAMES.UPDATE_MEMORY
    || (name === TOOL_NAMES.RECALL && !(typeof input?.conversation_id === 'string' && input.conversation_id.trim()));
}

/** Keep tool pairs intact on the wire without changing the user's saved conversation. */
function checkedHistory(messages: Message[], issued: Map<string, string> | undefined, scope: string): Message[] {
  function check<T extends ToolCall | ToolCallForContext>(call: T) {
    if (!usesMemory(call.name, call.input)) return call;
    return { ...call, input: {}, result: '[Previous memory details withheld. Consult the current memory index.]',
      resultContent: undefined, fullResultRef: undefined, modelContext: undefined };
  }
  return messages.map(message => {
    if ((!message.toolCalls && !message.toolCallsForContext) || issued?.get(message.id) === scope) return message;
    return { ...message, toolCalls: message.toolCalls?.map(check), toolCallsForContext: message.toolCallsForContext?.map(check) };
  });
}

/** One check per agent or summary request. Transport retries belong to the adapter. */
export function memoryRequestAdapter(
  adapter: LLMAdapter,
  workspacePath: string | null,
  prompt: PromptSection[] | (() => Promise<string>),
  run?: { responseId: () => string; issued: Map<string, string> },
): LLMAdapter {
  const epoch = () => invoke<string>('memory_epoch', { forModel: true });
  return {
    async chat(messages, options, emit) {
      let before = await epoch();
      for (;;) {
        options.signal?.throwIfAborted();
        const fresh = typeof prompt === 'function'
          ? { systemPrompt: await prompt() } : await refreshSections(prompt, workspacePath);
        const tail = options.refreshVolatileContextTail ? await options.refreshVolatileContextTail() : options.volatileContextTail;
        const after = await epoch();
        if (before !== after) {
          before = after;
          continue;
        }
        options.signal?.throwIfAborted();
        const scope = JSON.stringify([workspacePath, after]);
        const history = checkedHistory(messages, run?.issued, scope);
        // Provider tool call IDs can repeat across turns. The assistant message belongs to this run.
        if (run && options.accounting?.source !== 'compaction') run.issued.set(run.responseId(), scope);
        return adapter.chat(history, { ...options, ...fresh, volatileContextTail: tail }, emit);
      }
    },
  };
}
