/**
 * Tool Executor — handles execution of tool call batches within the agent loop.
 *
 * Extracted from agentLoop.ts to reduce file size and improve modularity.
 * Responsibilities:
 * - Execute individual tools with abort support, hooks, and input validation
 * - Classify tool batches (computer / command / parallel) and execute accordingly
 * - Process results: update chatStore, eventRouter, and planned step tracking
 */

import type {
  ToolCall,
  ToolResultContent,
  ToolExecutionContext,
  ToolExecutionMetadata,
  ToolResult,
} from '../../types';
import type { ConfirmationInfo } from '../tools/commandSafety';
import type { FilePermissionCallback, ToolInvoker } from './ports/toolInvoker';
import type { SettingsReader } from './ports/settingsReader';
import { writeToolResultFile } from '../session/sessionMemory';
import { boundToolResult } from '../context/toolResultSpill';
import { outcomesAfterSpill } from '../tools/helpers/toolOutcomes';
import { evaluatePlanGate, getPlanMode } from './planMode';
import { emitHook } from './lifecycleHooks';
import type { PreToolCallEvent } from './lifecycleHooks';
import { setComputerUseBatchMode, setSkipAutoScreenshot } from '../tools/builtins';
import { setComputerUseActive, incrementComputerUseStep, setCurrentAction, isSessionWindowHidden, setSessionWindowHidden, pauseComputerUseStatus } from './computerUseStatus';
import { getI18n } from '../../i18n';
import { TOOL_NAMES } from '../tools/toolNames';
import { withOfferedToolsHint } from '../tools/offeredToolsHint';
import { isReadOnlyCommand } from '../tools/readOnlyDetector';
import { invoke } from '@tauri-apps/api/core';
import { getChatDelta } from './ports/chatDelta';
import { getConversationReader } from './ports/conversationReader';
import { setLoopContext, clearLoopContext } from './permissionBridge';
import type { EventRouter } from './eventRouter';
import type { IMContext } from './orchestrator';
import { createLogger } from '../logging/logger';
import { startToolSpan } from '../observability/langfuse';
import { checkAgentToolCall, type AgentToolPolicy } from './agentToolPolicy';
import { matchesToolPattern, matchesToolName } from '../skill/toolFilter';
import { groupToolCallsByConcurrency, resolveToolConcurrencySafety } from './toolConcurrency';
import { isMacOS } from '../../utils/platform';
import { isToolResultError } from './toolResultErrors';
import { isBrowserToolName } from '../permissions/browserToolPolicy';
import { TOOL_RESULT_CANCELLED_MARKER, TOOL_RESULT_HOOK_BLOCKED_MARKER } from './toolResultMarkers';
import { batchSummaryHasNonSuccess } from './batchTerminalSummary';
import { getExecutionPort } from './ports/executionPort';
import { firstImageContent, imageIdentities } from '../tools/toolResultContent';
import { snapshotResultImage } from '../session/outputSnapshots';
import { checkRuntimeActive, isRuntimeControlSignal, RuntimeContinuationFailure, type RuntimeToolJournal } from './runtimeContinuation';
import { FileOperationDenied } from '@/core/tools/fileOperation';

const logger = createLogger('toolExecutor');

export { TOOL_RESULT_CANCELLED_MARKER, TOOL_RESULT_HOOK_BLOCKED_MARKER };

/** Human-readable description of a computer use action for the status bar. */
function actionToDescription(action: string, input: Record<string, unknown>): string {
  switch (action) {
    case 'screenshot': return '截屏';
    case 'click': return `点击 (${input.x}, ${input.y})`;
    case 'move': return `移动鼠标 (${input.x}, ${input.y})`;
    case 'scroll': return `滚动 ${input.direction}`;
    case 'drag': return `拖拽 (${input.startX},${input.startY}) → (${input.endX},${input.endY})`;
    case 'type': return '输入文本';
    case 'key': return `按键: ${input.modifiers ? (input.modifiers as string[]).join('+') + '+' : ''}${input.key}`;
    case 'wait': return `等待 ${input.duration ?? 1000}ms`;
    default: return action;
  }
}

export interface ToolBatchParams {
  collectedToolCalls: ToolCall[];
  toolCallToStepId: Map<string, string>;
  conversationId: string;
  assistantMsgId: string;
  loopId: string;
  abortController: AbortController;
  eventRouter: EventRouter;
  executionId: string;
  inputValidators: Map<string, (input: Record<string, unknown>) => boolean>;
  /** Trusted root role policy; never inherited as a task-global member ceiling. */
  agentToolPolicy?: AgentToolPolicy;
  /** Per-run execution denylist. This is an enforcement boundary, not only a
   * model-visible tool filter: hallucinated or malformed tool calls fail closed. */
  blockedTools?: string[];
  /** Per-run execution whitelist. Pattern matching follows skill allowedTools
   * semantics and is enforced before hooks or tool invocation. */
  allowedTools?: string[];
  /** Headless IM context to pass through delegate tools into subagent runs. */
  imContext?: IMContext;
  /**
   * F1 — where an unattended run may ask, published on the loop context so
   * gates that build their own approval request (the browser gate) can reach
   * the automation's own chat instead of refusing with `no_binding`.
   *
   * REQUIRED, `| undefined` rather than `?:`, and deliberately so (batch-8
   * review F8-6). The two end-to-end pins for this field install their own
   * `LoopContext`, so deleting the production hand-off at `agentLoop.ts`'s
   * `executeToolBatch` call left `tsc` and all 8000+ tests green while every
   * unattended browser 「每次询问」 in the real app fell back to `no_binding`.
   * A caller that has no target must now say so out loud; a caller that
   * forgets fails typecheck. Cheaper than the harness the alternative needed,
   * and `npm run verify` covers it for free.
   */
  unattendedApproval: import('../permissions/unattendedConfirmation').UnattendedApprovalContext | undefined;
  confirmCb: (info: ConfirmationInfo) => Promise<boolean>;
  filePermCb: FilePermissionCallback;
  toolContext: ToolExecutionContext;
  conversationReads?: Set<string>;
  /** ToolInvoker port instance, resolved once by the caller (agentLoop.ts)
   *  and threaded in — same discipline as the other resolve-once locals. */
  toolInvoker: ToolInvoker;
  /** Frozen provider/model snapshot for nested delegate tools. */
  settingsReader: SettingsReader;
  /** Whether the loop will continue (tool_use stop reason) */
  continueLoop: boolean;
  /**
   * The model profile's `capabilities.parallelToolCalls`. `false` runs every
   * call of the batch one after another, in the model's order, whatever the
   * tools' own concurrency verdicts say. Omitted means `true`.
   */
  parallelToolCalls?: boolean;
  continuation?: RuntimeToolJournal;
}

export interface ToolBatchResult {
  /** Whether MCP tools changed (server installed/uninstalled) */
  mcpChanged: boolean;
  /** A trusted tool requested an explicit user recovery choice. */
  requiresUserRecovery: boolean;
  /** Transient, in-memory observations for deterministic loop governance. */
  observations: import('./loopGuards').ToolLoopObservation[];
}

type ToolExecResult = {
  id: string;
  result: string;
  resultContent: ToolResultContent[] | undefined;
  error: boolean;
  duration: number;
  metadata?: ToolExecutionMetadata;
};

/**
 * Execute a batch of tool calls collected from the LLM response.
 *
 * Handles:
 * 1. Setting/clearing loop context for delegate_to_agent
 * 2. Single-tool execution with abort, hooks, and validation
 * 3. Batch classification: computer (sequential + window hide/show),
 *    run_command (sequential), or parallel
 * 4. Result processing: updating chatStore, eventRouter, and planned steps
 * 5. MCP tool change detection
 */
export async function executeToolBatch(params: ToolBatchParams): Promise<ToolBatchResult> {
  const {
    collectedToolCalls,
    toolCallToStepId,
    conversationId,
    assistantMsgId,
    loopId,
    abortController,
    eventRouter,
    inputValidators,
    confirmCb,
    filePermCb,
    toolContext,
    continueLoop,
    toolInvoker,
    settingsReader,
  } = params;

  const chatDelta = getChatDelta();
  // Pattern-matched (not exact-name Set match) so a `server__*` namespace
  // block from resolveTools' model-visible filter (agentLoop.ts) is equally
  // authoritative here — the fail-closed check has to cover exactly what was
  // hidden from the model, including tool names this module never enumerates
  // (e.g. dynamically-registered MCP tools).
  const blockedTools = params.blockedTools ?? [];
  const allowedTools = params.allowedTools ?? [];
  const computerToolNames = new Set(toolInvoker.getAllTools()
    .filter(tool => tool.execution?.presentation === 'computer-use')
    .map(tool => tool.name));
  const isComputerTool = (tc: ToolCall) => computerToolNames.has(tc.name);
  const isScopedRun = toolContext.authorizationScopeId !== undefined;

  const existingCalls = params.continuation
    ? getConversationReader().getConversation(conversationId)?.messages.find(message => message.id === assistantMsgId)?.toolCalls ?? []
    : [];
  const projectedIds = new Set(existingCalls.filter(call => call.result !== undefined).map(call => call.id));
  chatDelta.setMessageToolCalls(conversationId, assistantMsgId, collectedToolCalls.map(call =>
    projectedIds.has(call.id) ? { ...call, ...existingCalls.find(existing => existing.id === call.id) } : call,
  ));

  // Execute tools in parallel using Promise.allSettled
  chatDelta.setAgentStatus(conversationId, 'tool-calling', `${collectedToolCalls.length} tools`);

  // Expose loop context for delegate_to_agent tool (per-loop, supports concurrent agents)
  setLoopContext(loopId, {
    ...(toolContext.operationOwner ? { operationOwner: toolContext.operationOwner } : {}),
    commandConfirmCallback: confirmCb,
    filePermissionCallback: filePermCb,
    signal: abortController.signal,
    eventRouter,
    loopId,
    conversationId,
    settingsReader,
    toolCallToStepId,
    blockedTools: params.blockedTools,
    allowedTools: params.allowedTools,
    imContext: params.imContext,
    unattendedApproval: params.unattendedApproval,
    authorizationScopeId: params.toolContext.authorizationScopeId,
    runPermissionCeiling: params.toolContext.runPermissionCeiling,
    initiatedBy: params.toolContext.initiatedBy,
    reportBrowserDenial: params.toolContext.reportBrowserDenial,
    reportBrowserAllow: params.toolContext.reportBrowserAllow,
    imReplyTarget: params.toolContext.imReplyTarget,
  });

  let completedCount = 0;
  const totalCount = collectedToolCalls.length;

  const boundaryRefusal = (name: string, input: Record<string, unknown>): string | null => {
    const roleError = params.agentToolPolicy && checkAgentToolCall(params.agentToolPolicy, name, input);
    if (roleError) return roleError;
    if (allowedTools.length > 0 && !allowedTools.some((pattern) => matchesToolPattern(name, pattern, input))) {
      return `Error: tool "${name}" is not allowed for this agent run`;
    }
    if (blockedTools.some((pattern) => matchesToolName(name, pattern))) {
      return `Error: tool "${name}" is blocked for this agent run`;
    }
    return null;
  };
  const checkToolBoundary = (name: string, input: Record<string, unknown>): string | null => {
    const refusal = boundaryRefusal(name, input);
    return refusal && withOfferedToolsHint(refusal, name, toolContext.offeredToolNames);
  };

  const savingTools = new Set<string>();
  let interruption: unknown;
  const savedTool = (id: string) => params.continuation && Object.hasOwn(params.continuation.records, id)
    ? params.continuation.records[id] : undefined;
  const saveTool = async (id: string, update: import('./runtimeContinuation').RuntimeToolRecord): Promise<void> => {
    if (!params.continuation) return;
    Object.defineProperty(params.continuation.records, id, {
      value: { ...savedTool(id), ...update }, enumerable: true, writable: true, configurable: true,
    });
    savingTools.add(id);
    await params.continuation.save();
    savingTools.delete(id);
  };
  const executionInterruption = (error: unknown, id: string): unknown => savingTools.has(id)
    ? new RuntimeContinuationFailure('Tool progress could not be saved', { cause: error })
    : isRuntimeControlSignal(error) ? error : undefined;
  const recordInterruption = (error: unknown, id: string): void => {
    const next = executionInterruption(error, id);
    if (next && !(interruption instanceof RuntimeContinuationFailure)) interruption = next;
  };

  const executeTool = async (tc: typeof collectedToolCalls[number]): Promise<ToolExecResult> => {
    const boundaryError = checkToolBoundary(tc.name, tc.input);
    // A browser call refused before it runs carries the failed status its result would have stated.
    const refused = isBrowserToolName(tc.name) ? { metadata: { resultIsError: true } } : {};
    if (boundaryError) {
      return { id: tc.id, result: boundaryError, resultContent: undefined, error: true, duration: 0, ...refused };
    }

    // Check if cancelled before executing
    if (abortController.signal.aborted) {
      return { id: tc.id, result: TOOL_RESULT_CANCELLED_MARKER, resultContent: undefined, error: false, duration: 0 };
    }
    if (params.continuation?.assertActive) await checkRuntimeActive(() => params.continuation!.assertActive!(), abortController.signal);

    // Emit preToolCall hook (can block or modify input)
    const prepared = savedTool(tc.id)?.input;
    const preEvent: Pick<PreToolCallEvent, 'blocked' | 'blockReason' | 'modifiedInput'> = prepared ? { modifiedInput: prepared } : await emitHook({
      type: 'preToolCall' as const,
      timestamp: Date.now(),
      conversationId,
      toolCallId: tc.id,
      toolName: tc.name,
      toolInput: tc.input,
      abortSignal: abortController.signal,
      toolContext,
    } as PreToolCallEvent);

    if (preEvent.blocked) {
      // If the hook provided a reason, surface it as an error so the agent
      // can read why and adapt (e.g. switch from write_file to edit_file).
      // Without a reason, fall back to legacy generic message (error=false).
      if (preEvent.blockReason) {
        return { id: tc.id, result: preEvent.blockReason, resultContent: undefined, error: true, duration: 0, ...refused };
      }
      return { id: tc.id, result: TOOL_RESULT_HOOK_BLOCKED_MARKER, resultContent: undefined, error: false, duration: 0 };
    }

    // Plan mode gate: while a plan is pending approval ('planning'), block
    // mutating tools; read-only tools and report_plan/ask_user_question pass.
    // Read-only classification comes from planMode's explicit, security-reviewed
    // allowlist (READONLY_FALLBACK_TOOLS). We deliberately do NOT derive it from
    // isConcurrencySafe (a parallelism hint, not a security boundary), and
    // ToolDefinition has no readOnly field — so toolReadOnly stays undefined.
    const planGate = evaluatePlanGate({
      toolName: tc.name,
      toolReadOnly: undefined,
      planMode: getPlanMode(conversationId),
      requirePlanApproval: toolContext?.teamRequirePlanApproval && toolContext.interactionMode !== 'background',
    });
    if (!planGate.allow) {
      return { id: tc.id, result: planGate.reason ?? getI18n().toolResult.memory.planGateBlocked, resultContent: undefined, error: true, duration: 0, ...refused };
    }

    const effectiveInput = preEvent.modifiedInput ?? tc.input;
    const effectiveBoundaryError = checkToolBoundary(tc.name, effectiveInput);
    if (effectiveBoundaryError) {
      return { id: tc.id, result: effectiveBoundaryError, resultContent: undefined, error: true, duration: 0, ...refused };
    }

    // Enforce allowed-tools input constraints (e.g., run_command(npm *))
    const validator = inputValidators.get(tc.name);
    if (validator && !validator(effectiveInput)) {
      return { id: tc.id, result: `此操作被技能的 allowed-tools 限制拦截：工具 ${tc.name} 的输入不符合约束条件`, resultContent: undefined, error: true, duration: 0, ...refused };
    }

    const startTime = Date.now();
    let metadata: ToolExecutionMetadata | undefined;
    const checkpointMetadata = (next: ToolExecutionMetadata): void => {
      metadata = {
        ...metadata,
        ...next,
      };
      chatDelta.checkpointToolCallMetadata(conversationId, assistantMsgId, tc.id, metadata);
    };
    // Observability: record this tool execution as a span (no-op when disabled)
    const toolSpan = startToolSpan(conversationId, { name: tc.name, input: effectiveInput });
    try {
      if (params.continuation && !prepared) await saveTool(tc.id, { input: structuredClone(effectiveInput) });
      const invokeTool = () => toolInvoker.executeAnyTool(tc.name, effectiveInput, confirmCb, filePermCb, {
        ...toolContext,
        toolCallId: tc.id,
        executionStepId: params.toolCallToStepId.get(tc.id)
          ?? getExecutionPort().getExecutionByLoopId(loopId)?.steps.find((step) => step.toolCallId === tc.id)?.id,
        assistantMessageId: assistantMsgId,
        abortSignal: abortController.signal,
        reportMetadata: checkpointMetadata,
      });

      // Foreground Stop keeps its long-standing responsive detach behavior.
      // A scoped/background run is an authority owner, however: its caller
      // must not release the scope or start the next session turn while the
      // already-started MCP/HTTP/native operation is still alive. Keep the
      // original promise joined in that case; UI terminalization is handled
      // independently by the shell-side runner.
      const rawResult: ToolResult = isScopedRun
        ? await invokeTool()
        : await new Promise<ToolResult>((resolve, reject) => {
        if (abortController.signal.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        let settled = false;
        const onAbort = () => {
          if (!settled) {
            settled = true;
            reject(new DOMException('Aborted', 'AbortError'));
          }
        };
        abortController.signal.addEventListener('abort', onAbort, { once: true });
        invokeTool()
          .then((result) => {
            if (!settled) {
              settled = true;
              abortController.signal.removeEventListener('abort', onAbort);
              resolve(result);
            }
          })
          .catch((err) => {
            if (!settled) {
              settled = true;
              abortController.signal.removeEventListener('abort', onAbort);
              reject(err);
            }
          });
        });
      const durationMs = Date.now() - startTime;
      completedCount++;
      if (totalCount > 1) {
        chatDelta.setAgentStatus(conversationId, 'tool-calling', `${completedCount}/${totalCount}: ${tc.name}`);
      }
      // Extract string for display/hooks; keep rich content for LLM
      const resultStr = toolInvoker.toolResultToString(rawResult);
      if (tc.name === TOOL_NAMES.RECALL && metadata?.readConversationText) params.conversationReads?.add(tc.id);
      const resultContent: ToolResultContent[] | undefined =
        typeof rawResult !== 'string' ? rawResult : undefined;
      const requiresUserRecovery = Boolean(
        metadata?.sandboxRecovery || metadata?.requiresUserRecovery,
      );
      const structuredSubagentFailure = metadata?.subagentStopReason !== undefined
        && metadata.subagentStopReason !== 'completed';
      const batchTerminalFailure = batchSummaryHasNonSuccess(metadata?.batchTerminalSummary);
      // A browser tool states its verdict (`resultIsError`) and is taken at its word:
      // page text can begin with "Error:". Computer tools report failures as
      // result-string envelopes rather than throwing, so their flag reads the text.
      const isError = requiresUserRecovery
        || structuredSubagentFailure
        || batchTerminalFailure
        || (metadata?.resultIsError ?? (isComputerTool(tc) && isToolResultError(resultStr)));
      // Emit postToolCall hook
      await emitHook({
        type: 'postToolCall',
        timestamp: Date.now(),
        conversationId,
        toolCallId: tc.id,
        toolName: tc.name,
        toolInput: effectiveInput,
        abortSignal: abortController.signal,
        result: resultStr,
        error: isError,
        durationMs,
        toolContext,
      });
      logger.info('Tool executed', { toolName: tc.name, durationMs, error: isError });
      toolSpan.end({ output: resultStr });
      return {
        id: tc.id,
        result: resultStr,
        resultContent,
        error: isError,
        duration: durationMs / 1000,
        metadata,
      };
    } catch (err) {
      const control = executionInterruption(err, tc.id);
      if (control) throw control;
      // Re-throw AbortError so outer catch handles cancellation properly
      if ((params.continuation && abortController.signal.aborted) || (err instanceof Error && err.name === 'AbortError')) {
        toolSpan.end({ output: '[aborted]', level: 'ERROR', statusMessage: 'aborted' });
        throw err;
      }
      if (toolInvoker.failureMode === 'terminate') throw new RuntimeContinuationFailure(
        err instanceof FileOperationDenied ? err.message : 'Tool execution requires recovery', { cause: err });
      const durationMs = Date.now() - startTime;
      completedCount++;
      if (totalCount > 1) {
        chatDelta.setAgentStatus(conversationId, 'tool-calling', `${completedCount}/${totalCount}: ${tc.name}`);
      }
      const errorMsg = err instanceof Error ? err.message : String(err);
      // Emit postToolCall hook for errors too
      await emitHook({
        type: 'postToolCall',
        timestamp: Date.now(),
        conversationId,
        toolCallId: tc.id,
        toolName: tc.name,
        toolInput: effectiveInput,
        abortSignal: abortController.signal,
        result: `Error: ${errorMsg}`,
        error: true,
        durationMs,
        toolContext,
      });
      logger.info('Tool executed', { toolName: tc.name, durationMs, error: true });
      toolSpan.end({ output: `Error: ${errorMsg}`, level: 'ERROR', statusMessage: errorMsg });
      return {
        id: tc.id, result: `Error: ${errorMsg}`, resultContent: undefined, error: true, duration: durationMs / 1000,
        // A browser call that broke off has failed; it carries the status its result would have stated.
        ...(isBrowserToolName(tc.name) ? { metadata: { ...metadata, resultIsError: true } } : {}),
      };
    }
  };

  const executeSingleTool = async (tc: ToolCall): Promise<ToolExecResult> => {
    if (!params.continuation) return executeTool(tc);
    const completed = savedTool(tc.id)?.result;
    if (completed) return { ...completed, resultContent: completed.resultContent };
    const result = await executeTool(tc);
    await saveTool(tc.id, { result: structuredClone(result) });
    return result;
  };

  // If batch contains any computer tool call, execute ALL sequentially
  // (e.g. click → wait → type must run in order, not race each other)
  const hasComputerTool = collectedToolCalls.some(isComputerTool);

  const allRunCommand = collectedToolCalls.every(tc => tc.name === TOOL_NAMES.RUN_COMMAND);

  // A run_command batch may serialize because commands can have implicit
  // dependencies (npm install → npm build). But when EVERY command in the
  // batch is read-only (grep/ls/cat — same classifier commandTools declares
  // as its isConcurrencySafe predicate), there is no ordering dependency and
  // parallel execution cuts the batch wall-clock from sum-of-latencies to
  // max. isReadOnlyCommand is called directly rather than through the tool
  // registry: the registry's isConcurrencySafe is a function and does not
  // cross the sidecar RPC boundary (SerializableToolDefinition carries only
  // wire-safe schema/execution data), so a registry lookup would silently
  // disable this on the sidecar-hosted loop. The pure classifier works
  // identically in both planes.
  const allCommandsConcurrencySafe = allRunCommand &&
    collectedToolCalls.every(tc =>
      typeof tc.input.command === 'string' &&
      tc.input.command.trim() !== '' &&
      isReadOnlyCommand(tc.input.command),
    );

  // Single source of truth for the batch routing — the execution branches
  // below switch on this same value, so the log can never disagree with
  // what actually ran. 'concurrency-grouped' (not the misleading 'parallel')
  // names the mixed-batch fallback: it does NOT run everything in parallel —
  // it groups calls by each one's isConcurrencySafe verdict
  // (groupToolCallsByConcurrency in toolConcurrency.ts), so a batch mixing
  // safe and unsafe calls still serializes around the unsafe ones.
  // A model whose profile says it cannot take parallel tool calls gets the
  // plain sequential path for every non-computer batch.
  const strategy = hasComputerTool
    ? 'computer-sequential'
    : params.parallelToolCalls === false
      ? 'command-sequential'
      : !allRunCommand
        ? 'concurrency-grouped'
        : allCommandsConcurrencySafe
          ? 'command-parallel'
          : 'command-sequential';
  logger.info('Tool batch started', { toolCount: collectedToolCalls.length, strategy });

  let results: PromiseSettledResult<ToolExecResult>[];
  if (strategy === 'computer-sequential') {
    // Sequential execution for computer use batches.
    // Window hide is only needed when batch contains actions that physically interact
    // with the screen (click, type, etc.) — Abu's window may block the target.
    // Pure screenshot batches use capture_screen_excluding and don't need window hide.
    const ACTION_TYPES = new Set(['click', 'move', 'scroll', 'drag', 'type', 'key']);
    const hasInteractiveAction = collectedToolCalls.some(tc =>
      isComputerTool(tc) && ACTION_TYPES.has(tc.input.action as string)
    );

    // Session-level window management: only hide on first interactive batch.
    // Subsequent batches in the same agent loop skip hide/show to avoid flickering.
    if (hasInteractiveAction && !isSessionWindowHidden()) {
      try {
        await invoke('show_screen_border', {
          stopLabel: getI18n().computerUse.stopControl,
          unresponsiveLabel: getI18n().computerUse.unresponsive,
          pausedLabel: getI18n().computerUse.pausedByTakeover,
          resumeLabel: getI18n().computerUse.resume,
          endLabel: getI18n().computerUse.end,
        });
      } catch { /* ignore */ }
      if (isMacOS()) {
        try { await invoke('window_hide'); } catch { /* ignore */ }
      }
      await new Promise(r => setTimeout(r, 200));
      setSessionWindowHidden(true);
    }
    setComputerUseActive(true, conversationId);
    setComputerUseBatchMode(true);

    const sequentialResults: PromiseSettledResult<ToolExecResult>[] = [];
    try {
      for (let i = 0; i < collectedToolCalls.length; i++) {
        const tc = collectedToolCalls[i];
        // Only auto-screenshot on the last computer tool in the batch
        const hasMoreComputerTools = collectedToolCalls.slice(i + 1).some(isComputerTool);
        setSkipAutoScreenshot(isComputerTool(tc) && hasMoreComputerTools);
        try {
          if (isComputerTool(tc)) {
            const action = tc.input.action as string;
            setCurrentAction(actionToDescription(action, tc.input));
            incrementComputerUseStep(action);
          }
          const value = await executeSingleTool(tc);
          sequentialResults.push({ status: 'fulfilled', value });
          if (value.metadata?.requiresUserRecovery) {
            // A missing explicitly named GUI target is a user precondition,
            // not an invitation for the model to escape through run_command
            // and launch/retarget another app. Fail the rest of this already-
            // emitted batch closed, then agentLoop stops the turn below.
            for (const skipped of collectedToolCalls.slice(i + 1)) {
              sequentialResults.push({
                status: 'fulfilled',
                value: {
                  id: skipped.id,
                  result: 'Error: skipped because Computer Use requires user review before dependent actions can continue.',
                  resultContent: undefined,
                  error: true,
                  duration: 0,
                },
              });
            }
            break;
          }
        } catch (err) {
          sequentialResults.push({ status: 'rejected', reason: err });
          recordInterruption(err, tc.id);
          if (interruption) break;
        }
      }
    } finally {
      setSkipAutoScreenshot(false);
      setComputerUseBatchMode(false);
      // NOTE: window_show and hide_screen_border are NOT called here.
      // They are managed at session level — restored when the agent loop ends
      // (via cancelStreaming cleanup or natural loop completion).
      // This prevents window flickering between consecutive CU batches.
    }
    results = sequentialResults;
  } else {
    // Non-computer batch — pause the CU status bar if it was active from a
    // previous batch.  The session state (window hidden) is preserved so a
    // later computer batch can resume without flickering.
    pauseComputerUseStatus();

    // run_command may have implicit dependencies (e.g. npm install → npm build), serialize them
    // — unless the whole batch was proven concurrency-safe above (read-only commands).
    if (strategy === 'command-sequential') {
      const sequentialResults: PromiseSettledResult<ToolExecResult>[] = [];
      for (const tc of collectedToolCalls) {
        if (abortController.signal.aborted) break;
        try {
          const value = await executeSingleTool(tc);
          sequentialResults.push({ status: 'fulfilled', value });
        } catch (err) {
          sequentialResults.push({ status: 'rejected', reason: err });
          recordInterruption(err, tc.id);
          if (interruption) break;
        }
      }
      results = sequentialResults;
    } else if (strategy === 'command-parallel') {
      // Every call already proven read-only by isReadOnlyCommand (the
      // allCommandsConcurrencySafe check above) — run the whole batch in one
      // parallel pass directly, WITHOUT re-deriving per-call safety through
      // toolInvoker.getAllTools() below: that registry lookup is a function
      // value that does not survive the sidecar RPC boundary (and isn't
      // guaranteed to carry run_command's definition at all in every
      // ToolInvoker implementation), so re-checking it here would silently
      // defeat the whole point of computing allCommandsConcurrencySafe via
      // the RPC-safe classifier in the first place.
      const toolPromises = collectedToolCalls.map(tc => executeSingleTool(tc));
      results = await Promise.allSettled(toolPromises);
    } else {
      // Concurrency-aware scheduling for genuinely mixed batches (not
      // all-run_command): consecutive concurrency-safe calls run in
      // parallel; a concurrency-unsafe call (or a call to an unresolved
      // tool, or one whose isConcurrencySafe throws on this input) runs
      // alone and serially, preserving its position in the model's original
      // order. See toolConcurrency.ts for the grouping/resolution rules.
      const allTools = toolInvoker.getAllTools();
      const batches = groupToolCallsByConcurrency(collectedToolCalls, (tc) =>
        resolveToolConcurrencySafety(
          allTools.find(t => t.name === tc.name),
          tc.input,
        ),
      );

      const batchedResults: PromiseSettledResult<ToolExecResult>[] = [];
      for (const batch of batches) {
        if (abortController.signal.aborted) break;
        if (batch.safe) {
          const settled = await Promise.allSettled(batch.calls.map(tc => executeSingleTool(tc)));
          batchedResults.push(...settled);
          for (let index = 0; index < settled.length; index++) {
            const result = settled[index];
            if (result.status === 'rejected') {
              recordInterruption(result.reason, batch.calls[index].id);
            }
          }
          if (interruption) break;
        } else {
          for (const tc of batch.calls) {
            try {
              const value = await executeSingleTool(tc);
              batchedResults.push({ status: 'fulfilled', value });
            } catch (err) {
              batchedResults.push({ status: 'rejected', reason: err });
              recordInterruption(err, tc.id);
              if (interruption) break;
            }
          }
          if (interruption) break;
        }
      }
      results = batchedResults;
    }
  }

  // The event router adds a call with a progress step to the calls the model reads back. A call
  // without one (report_plan) is added here: once a message holds that list, the model gets
  // nothing outside it.
  const appendStepless = (call: ToolCall, result: string, error: boolean, resultContent?: ToolResultContent[]) => {
    chatDelta.appendToolCallContext(conversationId, loopId, {
      id: call.id, name: call.name, input: call.input,
      ...(error ? { result: isToolResultError(result) ? result : `Error: ${result}`, isError: true } : { result }),
      ...(resultContent ? { resultContent } : {}),
    });
  };

  // Update tool call results via EventRouter (use index to match rejected results)
  // Process results sequentially to handle async offloading
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === 'fulfilled') {
      const { id, result: toolResult, resultContent, error, metadata: fullMetadata } = result.value;
      if (projectedIds.has(id)) continue;
      // Determine hideScreenshot for computer tool
      let hideScreenshot: boolean | undefined;
      const matchedTc = collectedToolCalls[i];
      if (matchedTc && isComputerTool(matchedTc)) {
        const showUser = matchedTc.input.show_user;
        const action = matchedTc.input.action as string;
        if (typeof showUser === 'boolean') {
          hideScreenshot = !showUser;
        } else {
          hideScreenshot = action !== 'screenshot';
        }
      }

      // A result too long for the conversation keeps its beginning and end;
      // the whole text goes to a file under the conversation.
      const storedResult = matchedTc
        ? await boundToolResult({
            toolCallId: id,
            toolName: matchedTc.name,
            input: matchedTc.input,
            result: toolResult,
            writeFile: (toolCallId, text) => writeToolResultFile(conversationId, toolCallId, text),
          })
        : toolResult;
      // Positions the tool recorded point into the whole text.
      const metadata = storedResult === toolResult ? fullMetadata : outcomesAfterSpill(fullMetadata, storedResult);

      // Snapshot any output files this tool produced so they survive original-file deletion.
      // Fire-and-forget: snapshot failures must never block the agent loop.
      // Uses the un-offloaded toolResult so extractFileOutputs can still parse stdout.
      if (!error && matchedTc) {
        const workspacePath = getConversationReader().getConversation(conversationId)?.workspacePath ?? null;
        if (!metadata?.outputSnapshotsHandled) import('../session/outputSnapshots').then(({ snapshotToolOutputs }) => {
          snapshotToolOutputs(conversationId, {
            id,
            name: matchedTc.name,
            input: matchedTc.input,
            result: toolResult,
          }, workspacePath).catch((e) => logger.warn('snapshot tool output failed', { tool: matchedTc.name, err: e }));
        }).catch(() => {});

        const image = firstImageContent(resultContent);
        if (image) {
          // The record is the bytes the tool returned, never the file at
          // read_file's path: that file is the source of the picture (a PDF,
          // an Office file, a picture shown in part or scaled), not the
          // picture, and this record is what later turns send again. A
          // scoped/background run joins the write before the batch settles;
          // other runs do not wait for it.
          const isPersistedExplicitScreenshot = matchedTc.name === TOOL_NAMES.COMPUTER
            && matchedTc.input.action === 'screenshot'
            && resultContent?.some((block) => block.type === 'text' && block.text.includes('Screenshot saved to:'));
          if (!isPersistedExplicitScreenshot) {
            const snapshotPromise = snapshotResultImage(conversationId, id, image)
              .catch((e) => logger.warn('snapshot tool result image failed', { tool: matchedTc.name, err: e }));
            if (isScopedRun || metadata?.outputSnapshotsHandled) {
              await snapshotPromise;
            } else {
              void snapshotPromise;
            }
          }
        }
      }

      chatDelta.updateToolCall(
        conversationId,
        assistantMsgId,
        id,
        storedResult,
        resultContent,
        error,
        hideScreenshot,
        metadata,
      );

      // Update TaskExecutionStore via EventRouter
      const stepId = toolCallToStepId.get(id);
      if (stepId) {
        if (error) {
          eventRouter.route({
            type: 'step-error', loopId, stepId, error: storedResult,
            ...(metadata?.resultIsError === true ? { reportedFailure: true as const } : {}),
          });
        } else {
          eventRouter.route({
            type: 'step-end', loopId, stepId, result: storedResult, resultContent,
            ...(metadata?.resultIsError === false ? { reportedSuccess: true as const } : {}),
          });
        }
      } else if (matchedTc) {
        appendStepless(matchedTc, storedResult, error, resultContent);
      }
    } else {
      // Use index to find the corresponding tool call
      const tc = collectedToolCalls[i];
      if (tc) {
        const control = executionInterruption(result.reason, tc.id);
        if (control) {
          recordInterruption(control, tc.id);
          continue;
        }
        chatDelta.updateToolCall(conversationId, assistantMsgId, tc.id, `Error: ${result.reason}`, undefined, true);

        // Update TaskExecutionStore via EventRouter
        const stepId = toolCallToStepId.get(tc.id);
        if (stepId) {
          eventRouter.route({ type: 'step-error', loopId, stepId, error: String(result.reason) });
        } else {
          appendStepless(tc, String(result.reason), true);
        }
      }
    }
  }

  // Clear loop context after tool execution
  clearLoopContext(loopId);
  if (savingTools.size > 0) throw new RuntimeContinuationFailure('Tool progress could not be saved', { cause: interruption });
  if (interruption) throw interruption;

  // Detect tool changes (e.g. manage_mcp_server install)
  const mcpChanged = continueLoop && collectedToolCalls.some(tc =>
    tc.name === TOOL_NAMES.MANAGE_MCP_SERVER && (tc.input as Record<string, unknown>)?.action === 'install' ||
    tc.name === 'install_mcp_server' || tc.name === 'uninstall_mcp_server'
  );
  const requiresUserRecovery = results.some(
    (result) => result.status === 'fulfilled' && Boolean(
      result.value.metadata?.sandboxRecovery || result.value.metadata?.requiresUserRecovery,
    ),
  );

  const observations = results.map((result, index) => {
    const toolCall = collectedToolCalls[index];
    if (result.status === 'fulfilled') {
      return {
        name: toolCall?.name ?? 'unknown',
        input: toolCall?.input ?? {},
        result: result.value.result,
        images: imageIdentities(result.value.resultContent),
        error: result.value.error,
      };
    }
    return {
      name: toolCall?.name ?? 'unknown',
      input: toolCall?.input ?? {},
      result: String(result.reason),
      images: [],
      error: true,
    };
  });

  return { mcpChanged, requiresUserRecovery, observations };
}
