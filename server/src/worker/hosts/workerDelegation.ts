import { legacyExpertTurn, scopedId } from '../toolUseId';
import type { SettingsState } from '@/stores/settingsStore';
import type { ToolDefinition, ToolExecutionContext } from '@/types';
import { z } from 'zod';
import { isCloudToolUseId, type RuntimeHost } from '@/core/agent/runtimeHost';
import type { OrchestrationResources } from '@/core/agent/orchestrationResources';
import type { RouteResult } from '@/core/agent/orchestratorCore';
import { agentToolPolicyForRoute, checkAgentToolCall } from '@/core/agent/agentToolPolicy';
import { buildPresetAgent } from '@/core/agent/presetAgent';
import { createEventRouter } from '@/core/agent/eventRouter';
import { snapshotExecutionSteps } from '@/core/agent/executionSnapshot';
import { extractParentConversationSummary, runSubagentLoop } from '@/core/agent/subagentLoop';
import { resolveRuntimeModelIdentity } from '@/core/agent/runtimeModelIdentity';
import { materializeDelegatedUserTurn } from '@/core/subagent/delegatedUserTurnMaterializer';
import { resolvePreloadedSkills } from '@/core/agent/prompts/preloadedSkills';
import { parseExpectedFiles, resolveExpectedFile } from '@/core/team/expectedFiles';
import { getCurrentAgentRunContext } from '../../../../sidecar/src/agentRunContext';
import type { createNodeContinuation } from './nodeContinuation';
import type { EnvFiles } from './envFiles';

const inputSchema = z.object({
  agent_name: z.string().min(1).optional(), type: z.enum(['research', 'writer', 'executor']).optional(),
  task: z.string().min(1), context: z.string().optional(), expected_files: z.array(z.string()).optional(),
}).refine(input => Boolean(input.type) !== Boolean(input.agent_name), 'Specify one expert name or preset role');

export const delegateDefinition: Omit<ToolDefinition, 'execute'> = {
  name: 'delegate_to_agent', description: 'Delegate a task to a named expert or preset role and wait for its result.',
  inputSchema: { type: 'object', properties: {
    agent_name: { type: 'string', description: 'Name of an available expert, mutually exclusive with type.' },
    type: { type: 'string', enum: ['research', 'writer', 'executor'], description: 'Preset role, mutually exclusive with agent_name.' },
    task: { type: 'string', description: 'Task for the expert.' }, context: { type: 'string', description: 'Additional context.' },
    expected_files: { type: 'array', items: { type: 'string' }, description: 'Files the task must produce.' },
  }, required: ['task'] },
  externalEffect: 'none', location: 'server', isConcurrencySafe: false,
};

export function createWorkerDelegate(host: RuntimeHost, continuation: Awaited<ReturnType<typeof createNodeContinuation>>,
  resources: OrchestrationResources, route: RouteResult, settings: SettingsState, env: EnvFiles): ToolDefinition['execute'] {
  return async (input, context?: ToolExecutionContext) => {
    if (context?.agentRunId) return 'Error: nested expert delegation is unavailable';
    if (context?.conversationId !== host.conversationId || context.loopId !== host.runId || !context.toolCallId || !context.assistantMessageId) {
      throw new Error('Expert delegation requires the calling conversation, turn and tool identity');
    }
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) return 'Error: specify one available expert name or preset role and a task';
    const { agent_name: name, type, task } = parsed.data;
    const agent = type ? buildPresetAgent(type) : resources.agents.getAgent(name!);
    if (!agent || agent.name === 'abu' || host.settingsReader.getSnapshot().disabledAgents?.includes(agent.name)) {
      return `Error: Expert is unavailable: ${name ?? type}`;
    }
    const ctx = getCurrentAgentRunContext();
    const parent = ctx.conversationReader.getConversation(host.conversationId);
    if (!parent) throw new Error('Expert delegation requires the current conversation');
    const agentRunId = scopedId(host.runId, context.assistantMessageId, context.toolCallId);
    const child = continuation.subagent(agentRunId, context.toolCallId);
    const legacy = legacyExpertTurn(child.restored);
    const signal = context.abortSignal ?? host.signal;
    const userTurn = await materializeDelegatedUserTurn({ conversationId: host.conversationId, loopId: host.runId, signal });
    const execution = ctx.executionPort.getExecutionByLoopId(host.runId);
    const parentStep = execution?.steps.find(step => step.toolCallId === context.toolCallId);
    if (!execution || !parentStep) throw new Error('Expert progress requires its parent execution step');
    const router = createEventRouter({ executionStore: ctx.executionPort,
      prepareDisplay: host.prepareDisplay,
      appendMessageToolCall: (loopId, call) => ctx.chatDelta.appendMessageToolCall(host.conversationId, loopId, call) }, host.locale);
    const role = agentToolPolicyForRoute(route);
    const offered = new Set(context.offeredToolNames);
    const result = await runSubagentLoop({
      toolUseId: host.toolUseId,
      agent, task, context: parsed.data.context, agentRunId, signal, authorizationScopeId: host.runId,
      parentConversationId: host.conversationId, parentLoopId: host.runId, parentUserMessageId: userTurn.origin.messageId,
      delegatedUserTurn: userTurn, parentConversationSummary: extractParentConversationSummary(parent.messages),
      preloadedSkills: (await resolvePreloadedSkills(agent, resources.skills)) ?? undefined,
      allowedTools: route.type === 'skill' ? route.skill?.allowedTools : undefined,
      blockedTools: host.toolInvoker.getAllTools().map(tool => tool.name).filter(tool => !offered.has(tool)),
      modelIdentity: resolveRuntimeModelIdentity(settings, settings.activeModel, agent.model), settingsReader: { getSnapshot: () => settings },
      liveSettingsReader: host.settingsReader, capsPort: ctx.capsPort, workspaceReader: ctx.workspaceReader, continuation: child,
      reportBrowserDenial: context.reportBrowserDenial, reportBrowserAllow: context.reportBrowserAllow,
      toolInvoker: { ...host.toolInvoker, executeAnyTool(name, input, confirm, permission, childContext) {
        if (!childContext?.toolCallId || !childContext.assistantMessageId) throw new Error('Expert tool identity is unavailable');
        const blocked = role && checkAgentToolCall(role, name, input);
        if (blocked) return Promise.resolve(blocked);
        const id = childContext.toolCallId;
        const scoped = legacy?.assistantMessageId === childContext.assistantMessageId || !isCloudToolUseId(id);
        return host.toolInvoker.executeAnyTool(name, input, confirm, permission, scoped
          ? { ...childContext, toolCallId: scopedId(agentRunId, childContext.assistantMessageId, id) } : childContext);
      } },
      onProgress(event) {
        if (event.type !== 'tool-start' && event.type !== 'tool-end') return;
        const scoped = legacy?.calls.some(call => call.id === event.id) || !isCloudToolUseId(event.id);
        const id = scoped ? scopedId(agentRunId, event.id) : event.id;
        if (event.type === 'tool-start') router.addChildStepToDelegate(host.runId, parentStep.id,
          { toolCallId: id, toolName: event.toolName, toolInput: event.toolInput }, id);
        else router.completeChildStep(host.runId, parentStep.id, id, event.result, event.error, event.resultContent);
        ctx.chatDelta.setExecutionStepsSnapshot(host.conversationId, host.runId, snapshotExecutionSteps(execution.steps));
      },
    });
    const missing = [];
    for (const file of parseExpectedFiles(parsed.data.expected_files)) {
      if (!await env.kind(resolveExpectedFile(file, host.directories.workspaceDir))) missing.push(file);
    }
    context.reportMetadata?.({ subagentStopReason: missing.length ? 'error' : result.stopReason });
    if (missing.length) return `Error: Expert did not produce ${missing.join(', ')}\n${result.text}`;
    return result.stopReason === 'completed' ? result.text : `Expert stopped (${result.stopReason}): ${result.text}`;
  };
}
