/**
 * Standalone LLM call — equivalent to `claude -p`.
 *
 * Makes a single-turn, stateless call to the user's configured LLM.
 * Model-agnostic: works with Claude, GPT, DeepSeek, Qwen, or any provider.
 *
 * Used by internal tools (test_skill_trigger, improve_skill_description)
 * that need LLM reasoning without going through the full agent loop.
 */

import type { StreamEvent, Message, ToolDefinition } from '../../types';
import type { LLMAdapter } from './adapter';
import { adapterKindFor } from './adapterKind';
import { createAdapterForKind } from './createAdapter';
import { providerChatOptions } from './providerChatOptions';
import { getActiveApiKey, getActiveProvider, getEffectiveModel, getModelUnavailableReason, type ModelUnavailableReason } from '../../utils/settingsSelectors';
import { getSettingsReader } from '../agent/ports/settingsReader';
import { settingsForConversation } from '../agent/conversationSettings';
import { resolveEffectiveLlmCreds } from '../enterprise/llm-resolver';
import { internalCallOptions } from './internalCall';

export interface LLMCallOptions {
  /** System prompt */
  system?: string;
  /** Conversation messages */
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  /** Optional tools for function calling */
  tools?: ToolDefinition[];
  /** Max response tokens (default: 4096) */
  maxTokens?: number;
  /** Abort signal */
  signal?: AbortSignal;
  /**
   * The conversation this call is made for. With it, the call runs on that
   * conversation's model and provider; without it, on the new-conversation
   * default.
   */
  conversationId?: string;
}

export interface LLMCallToolCall {
  name: string;
  input: Record<string, unknown>;
}

export interface LLMCallResult {
  /** Text response from the model */
  text: string;
  /** Tool calls made by the model (if tools were provided) */
  toolCalls: LLMCallToolCall[];
}

/** The settings and credentials a call for `conversationId` runs on, and why it would be refused. */
function resolveCallTarget(conversationId: string | undefined) {
  const snapshot = getSettingsReader().getSnapshot();
  const settings = conversationId
    ? settingsForConversation(conversationId, snapshot)
    : snapshot;

  // Resolve apiKey + baseUrl for the default provider.
  const effectiveCreds = resolveEffectiveLlmCreds(
    getActiveApiKey(settings),
    getActiveProvider(settings)?.baseUrl || undefined,
  )

  // An unusable model (provider removed/turned off, model no longer listed) is
  // never called — no other model, no default endpoint. The enterprise gateway
  // supplies its own credentials and its pins have no personal provider entry.
  const { activeModel } = settings;
  const modelIssue = effectiveCreds.forceOpenAiCompatible || activeModel.providerId === 'enterprise-gateway'
    ? null
    : getModelUnavailableReason(settings, activeModel);
  return { settings, effectiveCreds, modelIssue };
}

/**
 * Why `llmCall` would refuse to call the model of `conversationId` (null: it would go out).
 * For a caller whose call is optional and that would rather not make it than have it refused.
 */
export function llmCallModelIssue(conversationId?: string): ModelUnavailableReason | null {
  return resolveCallTarget(conversationId).modelIssue;
}

/**
 * Make a single-turn LLM call using the user's configured model.
 *
 * This is Abu's equivalent of `claude -p` — a headless, stateless LLM invocation
 * that any tool or script can use without going through the agent loop.
 */
export async function llmCall(options: LLMCallOptions): Promise<LLMCallResult> {
  return callResolvedModel(options, resolveCallTarget(options.conversationId));
}

export async function callResolvedModel(options: LLMCallOptions, target: ReturnType<typeof resolveCallTarget>): Promise<LLMCallResult> {
  const { settings, effectiveCreds, modelIssue } = target;
  const { activeModel } = settings;
  if (modelIssue) {
    console.warn('[llmCall] refused: model unavailable', {
      reason: modelIssue,
      providerId: activeModel.providerId,
      modelId: activeModel.modelId,
    });
    throw new Error(`Model unavailable (${modelIssue}): ${activeModel.providerId}/${activeModel.modelId}`);
  }

  // Enterprise mode always uses OpenAI-compatible adapter (LiteLLM exposes that interface).
  const adapter: LLMAdapter = createAdapterForKind(adapterKindFor(getActiveProvider(settings), effectiveCreds.forceOpenAiCompatible));

  const messages: Message[] = options.messages.map((m, i) => ({
    id: `llmcall-${i}`,
    role: m.role,
    content: m.content,
    timestamp: Date.now(),
  }));

  let text = '';
  const toolCalls: LLMCallToolCall[] = [];

  const eventHandler = (event: StreamEvent) => {
    switch (event.type) {
      case 'text':
        text += event.text;
        break;
      case 'tool_use':
        toolCalls.push({
          name: event.name,
          input: event.input as Record<string, unknown>,
        });
        break;
    }
  };

  await adapter.chat(messages, {
    model: getEffectiveModel(settings),
    apiKey: effectiveCreds.apiKey,
    baseUrl: effectiveCreds.baseUrl,
    systemPrompt: options.system,
    tools: options.tools,
    ...providerChatOptions(getActiveProvider(settings), getEffectiveModel(settings)),
    // An internal one-shot call: the answer gets the budget, not the model's thinking.
    ...internalCallOptions({
      provider: getActiveProvider(settings),
      modelId: getEffectiveModel(settings),
      baseUrl: effectiveCreds.baseUrl,
      answerTokens: options.maxTokens ?? 4096,
    }),
    signal: options.signal,
    // 这条路径是技能与内部工具的单轮调用（test_skill_trigger、
    // improve_skill_description 等），页面上归到「系统辅助」那一组。
    accounting: {
      source: 'skill' as const,
      conversationId: options.conversationId ?? null,
      skill: null,
      providerInstanceId: getActiveProvider(settings)?.id ?? 'unknown',
    },
  }, eventHandler);

  return { text, toolCalls };
}
