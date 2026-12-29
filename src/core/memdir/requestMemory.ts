import { invoke } from '@tauri-apps/api/core';
import type { Message, ToolCall, ToolCallForContext } from '@/types';
import { format, getI18n } from '@/i18n';
import type { LLMAdapter } from '../llm/adapter';
import { mergeSections, sectionsToString, type PromptSection } from '../llm/promptSections';
import { TOOL_NAMES } from '../tools/toolNames';
import { isTauriEnv } from '@/utils/tauriEnv';
import { loadMemoryIndex } from './scan';
import { memoryIndexSection as formatIndex } from '../agent/prompts/memoryIndex';

export async function memoryIndexSection(workspacePath: string | null, recall = true): Promise<PromptSection | undefined> {
  try {
    const indices = await Promise.all([
      loadMemoryIndex(null),
      workspacePath ? loadMemoryIndex(workspacePath) : Promise.resolve(''),
    ]);
    const index = indices.filter(Boolean).join('\n').trim();
    if (index) return formatIndex(index, recall);
  } catch (err) {
    console.warn('Failed to load memories:', err);
  }
}

async function refreshSections(sections: PromptSection[], workspacePath: string | null, recall: boolean) {
  const position = sections.findIndex(section => section.name === 'memory-index' || section.name === 'memory-mgmt');
  if (position < 0) return {};
  const current = sections.filter(section => section.name !== 'memory-index');
  const index = await memoryIndexSection(workspacePath, recall);
  if (index) current.splice(position, 0, index);
  return { systemPrompt: sectionsToString(current), systemPromptSections: mergeSections(current) };
}

export interface MemoryRequest {
  scope: string;
  conversationReads: Set<string>;
}

export function usesMemory(name: string) {
  return name === TOOL_NAMES.READ_MEMORY || name === TOOL_NAMES.UPDATE_MEMORY || name === TOOL_NAMES.RECALL;
}

/** Keep tool pairs intact on the wire without changing the user's saved conversation. */
function checkedHistory(messages: Message[], issued: Map<string, MemoryRequest> | undefined, scope: string): Message[] {
  function check<T extends ToolCall | ToolCallForContext>(call: T, request?: MemoryRequest) {
    if (!usesMemory(call.name)) return call;
    if (call.name === TOOL_NAMES.RECALL && call.id && request?.conversationReads.has(call.id)) return call;
    const t = getI18n().toolResult.memory;
    const conflict = format(t.memoryUpdateError, { error: t.memoryConflict });
    const result = call.name === TOOL_NAMES.UPDATE_MEMORY && call.result === conflict
      ? conflict : '[Previous memory details withheld. Consult the current memory index.]';
    return { ...call, input: {}, result,
      resultContent: undefined, fullResultRef: undefined, modelContext: undefined };
  }
  return messages.map(message => {
    const request = issued?.get(message.id);
    if ((!message.toolCalls && !message.toolCallsForContext) || request?.scope === scope) return message;
    return { ...message, toolCalls: message.toolCalls?.map(call => check(call, request)),
      toolCallsForContext: message.toolCallsForContext?.map(call => check(call, request)) };
  });
}

/** One check per agent or summary request. Transport retries belong to the adapter. */
export function memoryRequestAdapter(
  adapter: LLMAdapter,
  workspacePath: string | null,
  prompt: PromptSection[] | (() => Promise<string>),
  run?: { responseId: () => string; issued: Map<string, MemoryRequest> },
): LLMAdapter {
  // A web page without the desktop shell has no memories. The sidecar and the cloud worker have no window.
  const webPage = typeof window !== 'undefined' && !isTauriEnv();
  const epoch = async () => webPage ? '' : invoke<string>('memory_epoch', { forModel: true });
  return {
    async chat(messages, options, emit) {
      let before = await epoch();
      for (;;) {
        options.signal?.throwIfAborted();
        const fresh = typeof prompt === 'function'
          ? { systemPrompt: await prompt() } : await refreshSections(prompt, workspacePath,
            options.tools?.some(tool => tool.name === TOOL_NAMES.RECALL) === true);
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
        if (run && options.accounting?.source !== 'compaction') {
          run.issued.set(run.responseId(), { scope, conversationReads: new Set() });
        }
        return adapter.chat(history, { ...options, ...fresh, volatileContextTail: tail }, emit);
      }
    },
  };
}
