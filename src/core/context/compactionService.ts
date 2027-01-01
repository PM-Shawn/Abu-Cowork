import { createFailedCompactBoundaryMarker } from './compactBoundary';
import { compactConversation, type ConversationCompactionResult } from './conversationCompaction';
import { useChatStore } from '@/stores/chatStore';
import { getActiveProvider, getActiveApiKey } from '@/stores/settingsStore';
import { getSettingsReader } from '@/core/agent/ports/settingsReader';
import { resolveEffectiveLlmCreds } from '@/core/enterprise/llm-resolver';
import { getCapsPort } from '@/core/agent/ports/capsPort';
import { getToolInvoker } from '@/core/agent/ports/toolInvoker';
import { getConversationReader } from '@/core/agent/ports/conversationReader';
import { precomputeOrchestration } from '@/core/agent/entryOrchestration';

export type CompactionReason = 'ok' | 'too-few' | 'summarize-failed' | 'no-conversation' | 'model-unavailable';

export interface CompactionResult {
  compacted: boolean;
  reason: CompactionReason;
}

/**
 * Manual /compact of a conversation on this computer. The divider shows between
 * turns (no loopId). A failed summary is recorded as a failed divider and
 * reported to the caller, which tells the user.
 *
 * It runs on the conversation's own model — the same pin → index → global
 * fallback agentLoop uses (#545).
 */
export async function compactConversationManually(
  convId: string,
): Promise<CompactionResult> {
  const chat = useChatStore.getState();
  const conv = chat.conversations[convId];
  if (!conv) return { compacted: false, reason: 'no-conversation' };

  useChatStore.getState().setIsCompressing(convId, true);
  let result: ConversationCompactionResult;
  try {
    const snapshot = getSettingsReader().getSnapshot();
    const model = conv.model ?? chat.conversationIndex?.[convId]?.model ?? snapshot.activeModel;
    const settings = model === snapshot.activeModel ? snapshot : { ...snapshot, activeModel: model };
    result = await compactConversation({
      conversation: conv,
      settings,
      credentials: resolveEffectiveLlmCreds(getActiveApiKey(settings), getActiveProvider(settings)?.baseUrl || undefined),
      orchestrate: (userInput, toolContext) => precomputeOrchestration(
        convId, userInput, undefined, { settingsForModel: settings, purpose: 'compaction' }, undefined, toolContext,
      ),
      toolInvoker: getToolInvoker(),
      activeSkills: getConversationReader().getActiveSkills(convId),
      discoveredCaps: (providerId, modelId) => getCapsPort().get(providerId, modelId),
    });
  } catch (err) {
    console.warn('[compaction] manual /compact summary failed', { error: err instanceof Error ? err.message : String(err) });
    useChatStore.getState().addMessage(convId, createFailedCompactBoundaryMarker({ source: 'manual', timestamp: Date.now() }));
    return { compacted: false, reason: 'summarize-failed' };
  } finally {
    useChatStore.getState().setIsCompressing(convId, false);
  }

  if (result.reason !== 'ok') return { compacted: false, reason: result.reason };
  useChatStore.getState().addMessage(convId, result.marker);
  return { compacted: true, reason: 'ok' };
}
