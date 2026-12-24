/**
 * Orchestration tools — deterministic fan-out + join for multi-agent workflows.
 *
 * `run_agent_batch`: runs N sub-agent tasks in parallel via Promise.allSettled
 * over runSubagentLoop, then joins and returns ONE aggregated text result.
 *
 * This is the synchronous alternative to the lossy fire-and-forget
 * `delegate_to_agent async:true` path — it blocks until all sub-agents finish.
 *
 * What the tool offers the model and how results are reported lives in
 * `core/agent/agentBatch.ts`, shared with the cloud worker.
 */

import type {
  BatchIdentity,
  BatchTaskTerminalReason,
  BatchTaskTerminalStatus,
  BatchTerminalSummary,
  ToolDefinition,
  ToolExecutionContext,
  SubagentDefinition,
} from '../../../types';
import {
  agentBatchSpec,
  aggregateStructuredResults,
  aggregateSubagentTextResults,
  batchTaskLabel,
  parseBatchInput,
  resolveBatchStopReason,
  runWithConcurrency,
  runWithTimeout,
  structuredEntryForSettledResult,
  SUBAGENT_WALLCLOCK_TIMEOUT_MS,
  terminalForSettledResult,
  type StructuredEntry,
} from '../../agent/agentBatch';
import { buildPresetAgent, PRESET_AGENTS } from '../../agent/presetAgent';
import { withDispatchController } from '../../agent/subagentAbort';
import { takeDispatchInstructionReport } from '../../agent/dispatchInstructionReport';
import { isTeamRosterMember } from '../../team/leaderRoute';
import { admitDispatches, recordDispatchOutcome } from '../../team/teamRunBounds';
import { surfaceStoppedDispatch } from '../../team/stoppedDispatch';
import { findMissingExpectedFiles, parseExpectedFiles } from '../../team/expectedFiles';
import { createParentStepResolver } from '../../agent/delegateParentStep';
import { createDelegateProgressRecorder } from '../../agent/delegateProgressRecorder';
import { agentRegistry } from '../../agent/registry';
import { getSubagentRunInheritance, runSubagent } from '../../agent/subagentRunner';
import { getCurrentLoopContext, getLoopContext } from '../../agent/permissionBridge';
import type { SubagentResult } from '../../agent/subagentLoop';
import { resolveParentConversationSummary } from '../../agent/parentConversationSummary';
import { materializeDelegatedUserTurn } from '../../subagent/delegatedUserTurnMaterializer';
import { buildSchemaInstruction } from '../../agent/structuredOutput';
import { useBatchProgressStore } from '../../../stores/batchProgressStore';
import { getI18n, format } from '../../../i18n';

export const runAgentBatchTool: ToolDefinition = {
  ...agentBatchSpec,

  execute: async (input: Record<string, unknown>, toolExecContext?: ToolExecutionContext): Promise<string> => {
    // ── 1. Parse + validate ────────────────────────────────────────────────
    const ot = getI18n().toolResult.orchestration;
    const request = parseBatchInput(input);
    if ('error' in request) return request.error;
    const { tasks: rawTasks, concurrency, schema } = request;

    // ── 2. Resolve parent loop context for callbacks ───────────────────────
    const loopCtx = toolExecContext?.loopId
      ? getLoopContext(toolExecContext.loopId)
      : getCurrentLoopContext();
    const materializerLoopCtx = toolExecContext?.conversationId !== undefined
      && toolExecContext.loopId !== undefined
      ? getLoopContext(toolExecContext.loopId)
      : undefined;

    // ── Tool call ID for batch progress tracking ──────────────────────────
    const batchIdentity: BatchIdentity = {
      conversationId: toolExecContext?.conversationId ?? '__unknown_conversation__',
      ...(toolExecContext?.assistantMessageId
        ? { assistantMessageId: toolExecContext.assistantMessageId }
        : {}),
      batchToolCallId: toolExecContext?.toolCallId ?? `batch-${Date.now()}`,
    };

    // ── 3. Extract parent conversation summary ─────────────────────────────
    const parentConversationSummary = resolveParentConversationSummary(toolExecContext);

    // The batch shares one immutable snapshot of the shell-owned triggering
    // turn. Materialising inside a worker would duplicate storage work and
    // could bind children to different mutable conversation state.
    if (!materializerLoopCtx
      || toolExecContext?.conversationId !== materializerLoopCtx.conversationId
      || toolExecContext.loopId !== materializerLoopCtx.loopId) {
      throw new Error('Cannot delegate user turn: missing or mismatched trusted loop context');
    }
    const delegatedUserTurn = await materializeDelegatedUserTurn({
      conversationId: materializerLoopCtx.conversationId,
      loopId: materializerLoopCtx.loopId,
      signal: loopCtx?.signal,
    });

    // Persisted per-member process: mirror delegate_to_agent's child-step
    // recording under the (running) run_agent_batch step. The live batch
    // store stays the in-run view; these children are what survives on the
    // message snapshot so a member tab can replay after restart / reopen.
    // Parent step resolved lazily per event (delegateParentStep.ts) and
    // events queued until it resolves (delegateProgressRecorder.ts): over the
    // reverse channel this tool — and a whole member run — can finish before
    // its own step-start frame reached the shell mirror.
    const recorderLoopCtx = loopCtx?.eventRouter
      && typeof loopCtx.eventRouter.addChildStepToDelegate === 'function'
      && typeof loopCtx.eventRouter.completeChildStep === 'function'
      ? loopCtx
      : undefined;
    const resolveBatchParentStepId = recorderLoopCtx
      ? createParentStepResolver(recorderLoopCtx, toolExecContext?.toolCallId)
      : undefined;

    // ── 4. Resolve each task's agent ──────────────────────────────────────
    type ResolvedTask = { agent: SubagentDefinition; task: string; context?: string; label: string; expectedFiles: string[] };

    const resolvedTasks: ResolvedTask[] = [];
    for (let i = 0; i < rawTasks.length; i++) {
      const item = rawTasks[i];
      let agent: SubagentDefinition | undefined;
      const agentType = item.type;
      const agentName = item.agent_name;

      if (toolExecContext?.teamRoster && !isTeamRosterMember(toolExecContext.teamRoster, agentName)) {
        return format(ot.errBatchNotTeamMember, { i, agentName: agentName ?? (agentType ? `type:${agentType}` : getI18n().toolResult.valueNone), roster: toolExecContext.teamRoster.join(', ') });
      }
      // In a team the roster member the task names does it.
      if (!toolExecContext?.teamRoster && agentType && PRESET_AGENTS[agentType]) {
        agent = buildPresetAgent(agentType);
      } else if (agentName) {
        agent = agentRegistry.getAgent(agentName);
        if (!agent) {
          const available = agentRegistry
            .getAvailableAgents()
            .filter((a) => a.name !== 'abu')
            .map((a) => `${a.name}`)
            .join(', ');
          const presetList = Object.keys(PRESET_AGENTS).join(', ');
          return format(ot.errBatchAgentNotFound, { i, agentName, available: available || getI18n().toolResult.valueNone, presetList });
        }
      } else {
        // Default to research when neither type nor agent_name provided
        agent = buildPresetAgent('research');
      }

      resolvedTasks.push({
        agent,
        task: item.task,
        context: item.context,
        label: batchTaskLabel(item.task),
        expectedFiles: parseExpectedFiles(item.expected_files),
      });
    }

    // Hard bounds for a team run (teamRunBounds.ts): the whole batch is admitted
    // or refused as one, so a refusal never starts a partial fan-out.
    // Keyed by the team task, like delegate_to_agent (teamRunBounds.ts).
    const boundsKey = toolExecContext?.teamRoster && toolExecContext.loopId
      ? (toolExecContext.teamTaskId ?? toolExecContext.loopId) : undefined;
    if (boundsKey) {
      const admission = admitDispatches(boundsKey, resolvedTasks.map((task) => task.agent.name));
      if (!admission.ok) {
        surfaceStoppedDispatch(toolExecContext, admission);
        return admission.reason === 'run_cap'
          ? format(ot.errBatchDispatchCapReached, { max: admission.max })
          : format(ot.errBatchMemberBlocked, { agentName: admission.member, n: admission.failures });
      }
    }

    // ── 5. Run all sub-agents with concurrency pool ────────────────────────

    // Initialize batch progress (best-effort — store failure must never break the batch)
    try {
      useBatchProgressStore.getState().initBatch(batchIdentity, resolvedTasks.map((r) => r.label));
    } catch {
      // Best-effort
    }

    const structuredEntries: StructuredEntry[] | undefined = schema === undefined
      ? undefined
      : new Array(resolvedTasks.length);
    let latestTerminalSummary: BatchTerminalSummary | undefined;
    const claimedTaskIndices = new Set<number>();

    const reportTerminalSummary = (summary: BatchTerminalSummary | undefined): void => {
      if (!summary) return;
      latestTerminalSummary = summary;
      toolExecContext?.reportMetadata?.({ batchTerminalSummary: summary });
      if (summary.tasks.length === summary.taskCount) {
        toolExecContext?.reportMetadata?.({ subagentStopReason: resolveBatchStopReason(summary) });
      }
    };

    const terminalizeTask = (
      idx: number,
      terminal: { status: BatchTaskTerminalStatus; reason: BatchTaskTerminalReason },
    ): void => {
      try {
        reportTerminalSummary(useBatchProgressStore.getState().setTaskTerminal(batchIdentity, idx, terminal));
      } catch {
        // Best-effort: progress state must never break the batch.
      }
    };

    const terminalizeUnclaimedAbort = (): void => {
      for (let i = 0; i < resolvedTasks.length; i++) {
        if (!claimedTaskIndices.has(i)) {
          terminalizeTask(i, { status: 'stopped', reason: 'aborted' });
        }
      }
    };

    if (loopCtx?.signal?.aborted) {
      terminalizeUnclaimedAbort();
    } else {
      loopCtx?.signal?.addEventListener('abort', terminalizeUnclaimedAbort, { once: true });
    }

    const settled = await runWithConcurrency(
      resolvedTasks,
      concurrency,
      async (resolved, idx) => {
        // Belt-and-suspenders: if we raced the abort check in the worker loop,
        // bail before starting a fresh sub-agent run.
        if (loopCtx?.signal?.aborted) throw new Error(getI18n().toolResult.orchestration.errCancelled);
        claimedTaskIndices.add(idx);
        // A task can spend its whole run answering directly without calling a
        // tool. Mark it running at worker admission, not at its first
        // tool-start event, so those tasks never appear queued until done.
        try {
          useBatchProgressStore.getState().setTaskRunning(batchIdentity, idx);
        } catch {
          // Best-effort: progress state must never break the batch.
        }
        const effectiveTask =
          schema !== undefined
            ? resolved.task + buildSchemaInstruction(schema)
            : resolved.task;
        let currentTurn = 0;
        const childSteps = recorderLoopCtx && resolveBatchParentStepId
          ? createDelegateProgressRecorder({
            loopCtx: recorderLoopCtx,
            resolveParentStepId: resolveBatchParentStepId,
            batchTask: { index: idx, label: resolved.label, agent: resolved.agent.name },
            logLabel: 'run_agent_batch',
          })
          : undefined;
        try {
          const result = await runWithTimeout(
            (sig) => withDispatchController(resolved.agent.name, sig, `${batchIdentity.batchToolCallId}:${idx}`, (dispatchSignal) => runSubagent({
              agent: resolved.agent,
              task: effectiveTask,
              context: resolved.context,
              parentConversationSummary,
              delegatedUserTurn,
              parentLoopId: delegatedUserTurn.origin.loopId,
              parentConversationId: delegatedUserTurn.origin.conversationId,
              parentUserMessageId: delegatedUserTurn.origin.messageId,
              signal: dispatchSignal,
              commandConfirmCallback: loopCtx?.commandConfirmCallback,
              filePermissionCallback: loopCtx?.filePermissionCallback,
              allowedTools: loopCtx?.allowedTools,
              blockedTools: loopCtx?.blockedTools,
              imContext: loopCtx?.imContext,
              dispatchKey: `${batchIdentity.batchToolCallId}:${idx}`,
              ...getSubagentRunInheritance(loopCtx, toolExecContext?.authorizationScopeId, toolExecContext?.workspacePath),
              onProgress: (event) => {
                try {
                  const store = useBatchProgressStore.getState();
                  childSteps?.record(event);
                  if (event.type === 'tool-start') {
                    store.startTaskStep(batchIdentity, idx, event);
                    store.setTaskActivity(batchIdentity, idx, format(getI18n().toolResult.orchestration.activityCalling, { toolName: event.toolName }), currentTurn);
                  } else if (event.type === 'tool-end') {
                    // Preserve rich blocks verbatim: BatchProgress turns image
                    // blocks into DetailBlockView input while this in-memory
                    // batch card remains open.
                    store.finishTaskStep(batchIdentity, idx, {
                      id: event.id,
                      toolName: event.toolName,
                      result: event.result,
                      resultContent: event.resultContent,
                      error: event.error,
                    });
                  } else if (event.type === 'turn-complete') {
                    currentTurn = event.turn;
                    store.setTaskActivity(batchIdentity, idx, '', currentTurn);
                    if (event.usage) {
                      store.setTaskTokenUsage(batchIdentity, idx, event.usage);
                    }
                  }
                } catch {
                  // Best-effort: never let store errors break the batch
                }
              },
            })),
            SUBAGENT_WALLCLOCK_TIMEOUT_MS,
            loopCtx?.signal,
          );
          await childSteps?.drain();
          // Define-done check: declared artifacts must exist, whatever the text says.
          if (resolved.expectedFiles.length > 0) {
            const missingFiles = await findMissingExpectedFiles(resolved.expectedFiles, toolExecContext?.workspacePath);
            if (missingFiles.length > 0) {
              throw new Error(format(ot.errBatchExpectedFilesMissing, { i: idx, agentName: resolved.agent.name, files: missingFiles.join(', ') }));
            }
          }
          const settledResult = { status: 'fulfilled', value: result } as const satisfies PromiseSettledResult<SubagentResult>;
          if (structuredEntries !== undefined && schema !== undefined) {
            structuredEntries[idx] = structuredEntryForSettledResult(settledResult, resolved.label, schema);
          }
          try {
            useBatchProgressStore.getState().setTaskFinalStats(batchIdentity, idx, {
              toolCallCount: result.toolCallCount,
              tokenUsage: {
                inputTokens: result.tokenUsage.input,
                outputTokens: result.tokenUsage.output,
              },
            });
          } catch {
            // Best-effort
          }
          terminalizeTask(idx, terminalForSettledResult(settledResult, structuredEntries?.[idx]?.ok));
          return result;
        } catch (err) {
          childSteps?.settle();
          const settledResult = { status: 'rejected', reason: err } as const satisfies PromiseSettledResult<SubagentResult>;
          if (structuredEntries !== undefined && schema !== undefined) {
            structuredEntries[idx] = structuredEntryForSettledResult(settledResult, resolved.label, schema);
          }
          terminalizeTask(idx, terminalForSettledResult(settledResult, structuredEntries?.[idx]?.ok));
          throw err;
        }
      },
      loopCtx?.signal,
    );
    loopCtx?.signal?.removeEventListener('abort', terminalizeUnclaimedAbort);

    if (structuredEntries !== undefined && schema !== undefined) {
      settled.forEach((result, i) => {
        structuredEntries[i] ??= structuredEntryForSettledResult(result, resolvedTasks[i].label, schema);
      });
    }

    for (let i = 0; i < settled.length; i++) {
      const result = settled[i];
      if (result.status === 'rejected' && !latestTerminalSummary?.tasks.some((task) => task.taskIndex === i)) {
        terminalizeTask(i, terminalForSettledResult(result, structuredEntries?.[i]?.ok));
      }
      if (boundsKey) {
        recordDispatchOutcome(boundsKey, resolvedTasks[i].agent.name,
          result.status === 'fulfilled' && result.value.stopReason === 'completed',
          result.status === 'rejected'
            ? String(result.reason)
            : result.value.stopReason === 'completed' ? undefined : getI18n().toolResult.agent.stopReasonLabel[result.value.stopReason]);
      }
    }

    // ── 6. Aggregate results ───────────────────────────────────────────────
    const instructionReports = resolvedTasks.map((task, idx) =>
      takeDispatchInstructionReport(`${batchIdentity.batchToolCallId}:${idx}`, task.agent.name));
    if (structuredEntries !== undefined) {
      // Keep valid JSON and the existing result schema; receipt metadata is
      // outside each member's schema-validated data object.
      return aggregateStructuredResults(structuredEntries.map((entry, idx) => ({ ...entry,
        ...(instructionReports[idx] ? { userInstructionReport: instructionReports[idx] } : {}),
      })));
    }

    // Text aggregation path (behavior-preserving, schema absent)
    // Team leaders must not trust a member that never checked anything; an
    // ordinary batch keeps the plain report.
    const report = aggregateSubagentTextResults(settled, resolvedTasks.map((task) => task.label), {
      flagNoToolCalls: !!toolExecContext?.teamRoster,
    });
    return [report, ...instructionReports.filter(Boolean)].join('\n\n');
  },
};
