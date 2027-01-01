import type { Conversation, Message, ToolExecutionContext } from '@/types';
import type { SettingsState } from '@/stores/settingsStore';
import type { ActiveSkillInfo } from '@/core/skill/activeSkillInstructions';
import type { CapsPort } from '@/core/agent/ports/capsPort';
import type { ToolInvoker } from '@/core/agent/ports/toolInvoker';
import type { PrecomputedOrchestration } from '@/core/agent/entryOrchestrationCore';
import type { resolveEffectiveLlmCreds } from '@/core/enterprise/llm-resolver';
import { getActiveProvider, getEffectiveModel, getModelUnavailableReason } from '@/utils/settingsSelectors';
import { adapterKindFor } from '@/core/llm/adapterKind';
import { createAdapterForKind } from '@/core/llm/createAdapter';
import { providerChatOptions } from '@/core/llm/providerChatOptions';
import { resolveModelDeclared } from '@/core/llm/resolveModelDeclared';
import { resolveRequestBudget } from '@/core/llm/requestBudget';
import { resolveAgentModelCapabilities, resolveCapabilities } from '@/core/llm/modelCapabilities';
import { applyDeclaredCapabilities } from '@/core/llm/applyDeclaredCapabilities';
import { resolveModelProfile } from '@/core/llm/modelProfile';
import { rejectedCapabilities } from '@/core/llm/rejectionMemory';
import { composeRequestPromptSections } from '@/core/agent/requestPrompt';
import { mergeSections, sectionsToString } from '@/core/llm/promptSections';
import { memoryRequestAdapter } from '@/core/memdir/requestMemory';
import { selectToolsForProfile } from '@/core/tools/toolSelection';
import { buildDeferredToolsSummary } from '@/core/tools/toolSearch';
import { adaptComputerToolForTier } from '@/core/tools/definitions/computerToolText';
import { getBuiltinSearchConfig } from '@/core/capabilities';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import { isWindows } from '@/utils/platform';
import { compactHistory, readFileThroughTool } from './compaction';
import { getMessageText } from './contextUtils';
import { computeInputBudget, enforceContextBudget } from './contextManager';
import { estimateTokens, estimateToolSchemaTokens } from './tokenEstimator';

/** One conversation to compact on request, with what its host resolves for it. */
export interface ConversationCompaction {
  conversation: Pick<Conversation, 'id' | 'messages' | 'workspacePath' | 'goal'>;
  /** The settings with the conversation's own model as the active one. */
  settings: SettingsState;
  credentials: ReturnType<typeof resolveEffectiveLlmCreds>;
  orchestrate: (userInput: string, toolContext: ToolExecutionContext) => Promise<Pick<PrecomputedOrchestration, 'route' | 'systemPromptSections'>>;
  toolInvoker: ToolInvoker;
  activeSkills: readonly ActiveSkillInfo[];
  /** Limits learnt from the provider's earlier answers. */
  discoveredCaps?: CapsPort['get'];
  /** An identity for each file read, for a host that runs a call only under one. */
  readCallId?: () => string;
  signal?: AbortSignal;
}

export type ConversationCompactionResult =
  | { reason: 'ok'; marker: Message }
  | { reason: 'too-few' | 'model-unavailable' };

/**
 * Manual /compact of one conversation: summarize it on its own model, keeping
 * only the newest step verbatim. The caller adds the marker.
 *
 * Model name and provider identity (adapter / baseUrl / apiKey) all derive from
 * the one scoped `settings` so they can never diverge.
 *
 * Enterprise gateway mode forces the OpenAI-compatible adapter (LiteLLM exposes
 * that interface) — matching llmCall.ts. Missing the `forceOpenAiCompatible`
 * term would pick the Claude adapter under an enforced gateway and fail the call.
 *
 * A model that can no longer be used (provider removed/turned off, model no
 * longer listed) is never called, and no other model is used. Throws when the
 * summary request fails or `signal` ends it.
 */
export async function compactConversation(input: ConversationCompaction): Promise<ConversationCompactionResult> {
  const { conversation, settings, credentials, toolInvoker, signal } = input;
  const baseModel = settings.activeModel;
  const provider = getActiveProvider(settings);
  const modelIssue = credentials.forceOpenAiCompatible || baseModel.providerId === 'enterprise-gateway'
    ? null
    : getModelUnavailableReason(settings, baseModel);
  if (modelIssue) {
    console.warn('[compaction] manual /compact skipped: model unavailable', {
      reason: modelIssue,
      providerId: baseModel.providerId,
      modelId: baseModel.modelId,
    });
    return { reason: 'model-unavailable' };
  }
  const adapter = createAdapterForKind(adapterKindFor(provider, credentials.forceOpenAiCompatible));
  const model = getEffectiveModel(settings);
  const workspacePath = conversation.workspacePath ?? null;
  const latestUser = [...conversation.messages].reverse().find((message) => message.role === 'user' && !message.isSystem);
  const userInput = latestUser ? getMessageText(latestUser.content) : '';
  const { route, systemPromptSections } = await input.orchestrate(
    userInput, { conversationId: conversation.id, workspacePath, allowPermissionPrompts: false },
  );
  const declared = resolveModelDeclared(provider, model);
  const caps = applyDeclaredCapabilities(resolveCapabilities(model), declared);
  const budget = resolveRequestBudget(model, caps, provider, settings, provider ? input.discoveredCaps?.(provider.id, model) : undefined);
  const builtinWebSearch = provider ? getBuiltinSearchConfig(provider.capabilities, true) : undefined;
  const profile = resolveModelProfile({ modelId: model, provider, declared, overrides: rejectedCapabilities(provider?.id, model) });
  const { resolveTools, prefetchSkills } = await import('@/core/agent/agentLoop');
  const selected = resolveTools(toolInvoker, route, !!builtinWebSearch, undefined, {
    userInput,
    computerUseEnabled: settings.computerUseEnabled ?? false,
    activeSkills: prefetchSkills(route.type === 'skill' ? route.skill : undefined, input.activeSkills),
    turnCount: conversation.messages.filter((message) => message.role === 'assistant').length,
    hasGoal: conversation.goal !== undefined,
  }, undefined, conversation.id);
  const computerUseTier = resolveAgentModelCapabilities({ modelId: model, providerSource: provider?.source, declared }).computerUseTier;
  const adapt = (tool: (typeof selected.tools)[number]) => adaptComputerToolForTier(tool, computerUseTier, isWindows());
  const deferredTools = declared?.supportsTools === false ? [] : selected.deferredTools;
  const tools = selectToolsForProfile((declared?.supportsTools === false ? [] : selected.tools)
    .filter((tool) => deferredTools.length > 0 || tool.name !== TOOL_NAMES.TOOL_SEARCH).map(adapt), profile);
  const sections = composeRequestPromptSections(systemPromptSections, tools, buildDeferredToolsSummary(deferredTools.map(adapt)));
  const systemPrompt = sectionsToString(sections);
  const toolTokens = estimateToolSchemaTokens(tools);
  const marker = await compactHistory({
    history: conversation.messages,
    inputBudget: computeInputBudget(budget.contextWindowSize, budget.reasoningParams.maxTokens).inputBudget,
    fixedTokens: estimateTokens(systemPrompt) + toolTokens,
    retainShare: 0,
    source: 'manual',
    fitSummaryInput: (messages) => enforceContextBudget(messages, systemPrompt, budget.contextWindowSize, budget.reasoningParams.maxTokens, toolTokens).messages,
    summary: {
      adapter: memoryRequestAdapter(adapter, workspacePath, sections),
      chatOptions: {
        model,
        apiKey: credentials.apiKey,
        baseUrl: credentials.baseUrl,
        ...providerChatOptions(provider, model),
        systemPrompt,
        systemPromptSections: mergeSections(sections),
        tools: tools.length > 0 ? tools : undefined,
        ...budget.reasoningParams,
        localServer: budget.localServer,
        requestedContextLength: budget.requestedContextLength,
        supportsVision: caps.vision,
        declaredCapabilities: declared,
        capabilityOverrides: [...rejectedCapabilities(provider?.id, model)],
        builtinWebSearch,
      },
      conversationId: conversation.id,
      providerInstanceId: provider?.id ?? 'unknown',
      signal,
    },
    readFile: readFileThroughTool(
      async (file, context) => toolInvoker.toolResultToString(await toolInvoker.executeAnyTool(
        TOOL_NAMES.READ_FILE,
        file,
        async () => false,
        async () => false,
        input.readCallId ? { ...context, toolCallId: input.readCallId() } : context,
      )),
      { conversationId: conversation.id, workspacePath, ...(signal && { abortSignal: signal }) },
    ),
    now: () => Date.now(),
  });
  return marker ? { reason: 'ok', marker } : { reason: 'too-few' };
}
