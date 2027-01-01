import { expertKey, legacyExpertTurn, scopedId } from '../toolUseId';
import type { SettingsState } from '@/stores/settingsStore';
import type { BatchTerminalTaskSummary, SubagentDefinition, ToolDefinition, ToolExecutionContext } from '@/types';
import { z } from 'zod';
import { isCloudToolUseId, type RuntimeHost } from '@/core/agent/runtimeHost';
import type { OrchestrationResources } from '@/core/agent/orchestrationResources';
import type { RouteResult } from '@/core/agent/orchestratorCore';
import {
  agentBatchSpec, aggregateStructuredResults, aggregateSubagentTextResults, batchTaskLabel, parseBatchInput,
  resolveBatchStopReason, runWithConcurrency, structuredEntryForSettledResult, SUBAGENT_WALLCLOCK_TIMEOUT_MS,
  terminalForSettledResult,
} from '@/core/agent/agentBatch';
import { agentToolPolicyForRoute, checkAgentToolCall } from '@/core/agent/agentToolPolicy';
import { createBatchTerminalSummary } from '@/core/agent/batchTerminalSummary';
import { buildPresetAgent, PRESET_AGENTS } from '@/core/agent/presetAgent';
import { createEventRouter } from '@/core/agent/eventRouter';
import { snapshotExecutionSteps } from '@/core/agent/executionSnapshot';
import { isRuntimeControlSignal, RuntimeContinuationFailure } from '@/core/agent/runtimeContinuation';
import { buildSchemaInstruction } from '@/core/agent/structuredOutput';
import { extractParentConversationSummary, runSubagentLoop, type SubagentResult } from '@/core/agent/subagentLoop';
import { resolveRuntimeModelIdentity } from '@/core/agent/runtimeModelIdentity';
import { materializeDelegatedUserTurn } from '@/core/subagent/delegatedUserTurnMaterializer';
import { resolvePreloadedSkills } from '@/core/agent/prompts/preloadedSkills';
import { dispatchFailureReason } from '@/core/team/dispatchOutcome';
import { parseExpectedFiles, resolveExpectedFile } from '@/core/team/expectedFiles';
import { isTeamRosterMember, teamRosterNames } from '@/core/team/leaderRoute';
import { admitDispatches, recordDispatchOutcome } from '@/core/team/teamRunBounds';
import { format, getI18n } from '@/i18n';
import type { BatchTaskRef } from '@/types/execution';
import { getCurrentAgentRunContext } from '../../../../sidecar/src/agentRunContext';
import type { createNodeContinuation } from './nodeContinuation';
import type { EnvFiles } from './envFiles';
import type { ExpertStops } from '../expertStops';
import type { ExpertWork } from './expertWork';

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

export const batchDefinition: Omit<ToolDefinition, 'execute'> = { ...agentBatchSpec, externalEffect: 'none', location: 'server' };

const WORK_TICK_MS = 1_000;

/** Aborts once an expert has worked for `limitMs`. The time in which a page is with the person is no part of its work. */
export function workLimit(limitMs: number, withPerson: () => boolean): { signal: AbortSignal; clear(): void } {
  const expired = new AbortController();
  let worked = 0;
  const timer = setInterval(() => {
    if (!withPerson()) worked += WORK_TICK_MS;
    if (worked >= limitMs) {
      clearInterval(timer);
      expired.abort();
    }
  }, WORK_TICK_MS);
  return { signal: expired.signal, clear: () => clearInterval(timer) };
}

export interface WorkerExpertsOptions {
  host: RuntimeHost;
  continuation: Awaited<ReturnType<typeof createNodeContinuation>>;
  resources: OrchestrationResources;
  route: RouteResult;
  settings: SettingsState;
  env: EnvFiles;
  /** Whether a browser page is with the person now. */
  withPerson(): boolean;
  expertWork: ExpertWork;
  expertStops: ExpertStops;
}

interface ExpertTask { agent: SubagentDefinition; task: string; context?: string }

/** The two calls that hand work to experts: one expert, or several side by side. */
export function createWorkerExperts({ host, continuation, resources, route, settings, env, withPerson, expertWork, expertStops }: WorkerExpertsOptions):
Record<'delegate' | 'batch', ToolDefinition['execute']> {
  const team = route.team;
  const roster = team && teamRosterNames(team);

  function findAgent(name: string): SubagentDefinition | undefined {
    if (team) return team.members.find(member => member.name === name);
    const agent = resources.agents.getAgent(name);
    return agent && agent.name !== 'abu' && !host.settingsReader.getSnapshot().disabledAgents?.includes(agent.name) ? agent : undefined;
  }

  async function missingFiles(files: unknown): Promise<string[]> {
    const missing: string[] = [];
    for (const file of parseExpectedFiles(files)) {
      if (!await env.kind(resolveExpectedFile(file, host.directories.workspaceDir))) missing.push(file);
    }
    return missing;
  }

  /** What the experts of one call share; the returned function runs one of them, from its saved progress when it has some. */
  async function dispatch(context: ToolExecutionContext | undefined) {
    if (context?.conversationId !== host.conversationId || context.loopId !== host.runId || !context.toolCallId || !context.assistantMessageId) {
      throw new Error('Expert delegation requires the calling conversation, turn and tool identity');
    }
    const { toolCallId, assistantMessageId } = context;
    const ctx = getCurrentAgentRunContext();
    const parent = ctx.conversationReader.getConversation(host.conversationId);
    if (!parent) throw new Error('Expert delegation requires the current conversation');
    const signal = context.abortSignal ?? host.signal;
    const userTurn = await materializeDelegatedUserTurn({ conversationId: host.conversationId, loopId: host.runId, signal });
    const execution = ctx.executionPort.getExecutionByLoopId(host.runId);
    const parentStep = execution?.steps.find(step => step.toolCallId === toolCallId);
    if (!execution || !parentStep) throw new Error('Expert progress requires its parent execution step');
    const router = createEventRouter({ executionStore: ctx.executionPort,
      prepareDisplay: host.prepareDisplay,
      appendMessageToolCall: (loopId, call) => ctx.chatDelta.appendMessageToolCall(host.conversationId, loopId, call) }, host.locale);
    const role = agentToolPolicyForRoute(route);
    const offered = new Set(context.offeredToolNames);

    async function run({ agent, task, context: taskContext }: ExpertTask, expertSignal: AbortSignal, batchTask?: BatchTaskRef): Promise<SubagentResult> {
      const agentRunId = batchTask ? scopedId(host.runId, assistantMessageId, toolCallId, String(batchTask.index))
        : scopedId(host.runId, assistantMessageId, toolCallId);
      const name = expertKey(toolCallId, batchTask?.index);
      const progress = continuation.subagent(agentRunId, name);
      const child = { restored: progress.restored, assertActive: progress.assertActive, save: progress.save, duringToolCall: expertWork.call };
      const legacy = legacyExpertTurn(child.restored);
      const preloadedSkills = (await resolvePreloadedSkills(agent, resources.skills)) ?? undefined;
      return expertStops.during(name, expertSignal, signal => runSubagentLoop({
        toolUseId: host.toolUseId,
        agent, task, context: taskContext, agentRunId, signal, authorizationScopeId: host.runId,
        parentConversationId: host.conversationId, parentLoopId: host.runId, parentUserMessageId: userTurn.origin.messageId,
        delegatedUserTurn: userTurn, parentConversationSummary: extractParentConversationSummary(parent!.messages),
        preloadedSkills,
        allowedTools: route.type === 'skill' ? route.skill?.allowedTools : undefined,
        blockedTools: host.toolInvoker.getAllTools().map(tool => tool.name).filter(tool => !offered.has(tool)),
        modelIdentity: resolveRuntimeModelIdentity(settings, settings.activeModel, agent.model), settingsReader: { getSnapshot: () => settings },
        liveSettingsReader: host.settingsReader, capsPort: ctx.capsPort, workspaceReader: ctx.workspaceReader, continuation: child,
        reportBrowserDenial: context!.reportBrowserDenial, reportBrowserAllow: context!.reportBrowserAllow,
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
          if (event.type === 'tool-start') router.addChildStepToDelegate(host.runId, parentStep!.id,
            { toolCallId: id, toolName: event.toolName, toolInput: event.toolInput, ...(batchTask && { batchTask }) }, id);
          else router.completeChildStep(host.runId, parentStep!.id, id, event.result, event.error, event.resultContent);
          ctx.chatDelta.setExecutionStepsSnapshot(host.conversationId, host.runId, snapshotExecutionSteps(execution!.steps));
        },
      }));
    }
    return { run, signal, toolCallId, assistantMessageId };
  }

  return {
    async delegate(input, context) {
      if (context?.agentRunId) return 'Error: nested expert delegation is unavailable';
      const parsed = inputSchema.safeParse(input);
      if (!parsed.success) return 'Error: specify one available expert name or preset role and a task';
      const { agent_name: name, type, task } = parsed.data;
      const t = getI18n().toolResult.agent;
      if (roster && !isTeamRosterMember(roster, name)) {
        return format(t.errNotTeamMember, { agentName: name ?? `type:${type}`, roster: roster.join(', ') });
      }
      const agent = type ? buildPresetAgent(type) : findAgent(name!);
      if (!agent) return `Error: Expert is unavailable: ${name ?? type}`;
      const { run, signal, toolCallId } = await dispatch(context);
      const admission = team && admitDispatches(host.runId, [agent.name], toolCallId);
      if (admission && !admission.ok) {
        return admission.reason === 'run_cap' ? format(t.errDispatchCapReached, { max: admission.max })
          : format(t.errMemberBlocked, { agentName: admission.member, n: admission.failures });
      }
      const result = await expertWork.during(() => run({ agent, task, context: parsed.data.context }, signal));
      const missing = await missingFiles(parsed.data.expected_files);
      context!.reportMetadata?.({ subagentStopReason: missing.length ? 'error' : result.stopReason });
      if (team) {
        recordDispatchOutcome(host.runId, agent.name, result.stopReason === 'completed' && !missing.length,
          dispatchFailureReason(result.stopReason, missing));
      }
      if (missing.length) return `Error: Expert did not produce ${missing.join(', ')}\n${result.text}`;
      const text = result.stopReason === 'completed' ? result.text
        : `${result.text}\n\n${format(t.delegateStoppedNote, { reason: t.stopReasonLabel[result.stopReason] })}`;
      return team && result.toolCallCount === 0 ? `${text}\n\n${t.delegateNoToolCallsNote}` : text;
    },

    async batch(input, context) {
      if (context?.agentRunId) return 'Error: nested expert delegation is unavailable';
      const request = parseBatchInput(input);
      if ('error' in request) return request.error;
      const { concurrency, schema } = request;
      const t = getI18n().toolResult;
      const tasks: (ExpertTask & { label: string; expectedFiles: unknown })[] = [];
      for (const [i, item] of request.tasks.entries()) {
        if (roster && !isTeamRosterMember(roster, item.agent_name)) {
          return format(t.orchestration.errBatchNotTeamMember, { i, agentName: item.agent_name ?? (item.type ? `type:${item.type}` : t.valueNone),
            roster: roster.join(', ') });
        }
        // In a team the roster member the task names does it.
        const preset = roster ? undefined : item.type && Object.hasOwn(PRESET_AGENTS, item.type) ? item.type : item.agent_name ? undefined : 'research';
        const agent = preset ? buildPresetAgent(preset) : findAgent(item.agent_name!);
        if (!agent) {
          const available = resources.agents.getAvailableAgents().map(candidate => candidate.name).filter(findAgent).join(', ');
          return format(t.orchestration.errBatchAgentNotFound, { i, agentName: item.agent_name!, available: available || t.valueNone,
            presetList: Object.keys(PRESET_AGENTS).join(', ') });
        }
        tasks.push({ agent, task: schema ? item.task + buildSchemaInstruction(schema) : item.task, context: item.context,
          label: batchTaskLabel(item.task), expectedFiles: item.expected_files });
      }
      const { run, signal, toolCallId, assistantMessageId } = await dispatch(context);
      const admission = team && admitDispatches(host.runId, tasks.map(task => task.agent.name), toolCallId);
      if (admission && !admission.ok) {
        return admission.reason === 'run_cap' ? format(t.orchestration.errBatchDispatchCapReached, { max: admission.max })
          : format(t.orchestration.errBatchMemberBlocked, { agentName: admission.member, n: admission.failures });
      }
      const ended = new Map<number, BatchTerminalTaskSummary>();
      const structured = (result: PromiseSettledResult<SubagentResult>, index: number) =>
        schema && structuredEntryForSettledResult(result, tasks[index].label, schema);
      const summary = () => createBatchTerminalSummary(
        { conversationId: host.conversationId, assistantMessageId, batchToolCallId: toolCallId }, tasks.length,
        [...ended.values()].sort((a, b) => a.taskIndex - b.taskIndex));
      /** Records how a task ended, for the card that shows the batch. A task that waits for the person has not ended. */
      const record = (result: PromiseSettledResult<SubagentResult>, index: number) => {
        if (result.status === 'rejected' && isRuntimeControlSignal(result.reason)) return;
        const { status, reason } = terminalForSettledResult(result, structured(result, index)?.ok);
        ended.set(index, { taskIndex: index, status, terminalReason: reason });
        context!.reportMetadata?.({ batchTerminalSummary: summary() });
      };
      const settled = await runWithConcurrency(tasks, concurrency, async (task, index) => {
        const limit = workLimit(SUBAGENT_WALLCLOCK_TIMEOUT_MS, withPerson);
        const attempt = async () => {
          const result = await run(task, AbortSignal.any([signal, limit.signal]), { index, label: task.label, agent: task.agent.name });
          if (result.stopReason === 'aborted' && limit.signal.aborted && !signal.aborted) throw new Error(t.orchestration.errTimeout);
          const missing = await missingFiles(task.expectedFiles);
          if (missing.length) {
            throw new Error(format(t.orchestration.errBatchExpectedFilesMissing, { i: index, agentName: task.agent.name, files: missing.join(', ') }));
          }
          return result;
        };
        const result = await expertWork.during(async () => {
          const [outcome] = await Promise.allSettled([attempt()]);
          record(outcome, index);
          return outcome;
        });
        limit.clear();
        if (result.status === 'rejected') throw result.reason;
        return result.value;
      }, signal);
      // The run stops or waits once every expert has: a wait is answered while the others work, and each goes on from its saved progress.
      const signals = settled.flatMap(result => result.status === 'rejected' && isRuntimeControlSignal(result.reason) ? [result.reason] : []);
      const stopped = signals.find(reason => reason instanceof RuntimeContinuationFailure) ?? signals[0];
      if (stopped) throw stopped;
      settled.forEach((result, index) => {
        if (!ended.has(index)) record(result, index);
        if (!team) return;
        const completed = result.status === 'fulfilled' && result.value.stopReason === 'completed';
        recordDispatchOutcome(host.runId, tasks[index].agent.name, completed,
          result.status === 'rejected' ? String(result.reason) : dispatchFailureReason(result.value.stopReason));
      });
      context!.reportMetadata?.({ subagentStopReason: resolveBatchStopReason(summary()!) });
      if (schema) return aggregateStructuredResults(settled.map((result, index) => structured(result, index)!));
      return aggregateSubagentTextResults(settled, tasks.map(task => task.label), { flagNoToolCalls: !!team });
    },
  };
}
