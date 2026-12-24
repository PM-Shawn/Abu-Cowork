import { acquirePluginUse } from '../plugin/runtimeLease';
import { prepareProject } from '@/core/memdir/projectAccess';
import { invoke } from '@tauri-apps/api/core';
import { assertPluginEnabled, assertPluginAgentEnabled, pluginOwnerForAgent } from '../plugin/activationPolicy';
import { agentToolPolicyForRoute, checkAgentToolCall, type AgentToolPolicy } from './agentToolPolicy';
import { clearRunBounds } from '../team/teamRunBounds';
import { taskIdFor, useTeamConfirmationStore } from '@/stores/teamConfirmationStore';
/**
 * Shell-side channel handler module for the main agent loop's sidecar run —
 * the main-loop twin of `subagentRunner.ts` (P1-3a). Built up in two
 * batches: P1-3b-2 (design doc §5 "3b-2 信道件") landed the channel
 * plumbing — run-session registry, reverse-channel handlers, shell→sidecar
 * push emitters, and the shell-side LoopContext/EventRouter construction
 * seam, all dormant until wired to a dispatch path. P1-3B-3B (this batch,
 * design doc §5 "3b-3B") adds the LIVE dispatch entrypoint
 * (`runAgentLoopDispatched`, a drop-in `runAgentLoop` replacement — see its
 * own doc for the concurrency-guard/fallback discipline), `buildAgentRunParams`,
 * the main-loop `tool.invoke` handler (routed through `toolInvokeRouter.ts`
 * to avoid colliding with subagentRunner.ts's own `tool.invoke` handler),
 * the `state.execPatch`/`skillHooks.clearAll` emitters/handlers that close
 * two P1-3B-3A escalations, and the 9-call-site caller switch. Every export
 * here is now LIVE once the sidecar is `'running'`.
 *
 * See docs/2026-07-20-phase1-p3b-loop-entry-design.md §4 for the wire
 * protocol this implements (the sidecar→shell half — `agent.delta` /
 * `approval.drain` / `plan.clear` / `caps.record` / `shell.notifyTask` /
 * `cu.setState` / `native.invoke` / `tool.list` / `tool.invoke` /
 * `skillHooks.clearAll` /
 * `approval.check` — P1-3d-3 — / `workspace.bindFromWrite` /
 * `snapshot.beforeAiEdit` — both P1-3d A-write, see those handlers' own docs /
 * `workspace.authorizedWritablePaths` / `shell.sandboxBlocked` — both P1-3d-5
 * slice 2a, `commandTools.ts` plumbing landed ahead of `run_command` itself
 * running locally — see those handlers' own docs)
 * and the shell→sidecar push half (`agent.run` / `agent.abort` /
 * `agent.enqueueInput` / `state.settings` / `state.convPatch` /
 * `state.execPatch` / `state.planMode`).
 */
import type { ConfirmationInfo, FilePermissionCallback } from '../tools/registry';
import { checkToolApproval, type ToolApprovalDecision } from '../tools/registry';
import { finalizeToolApproval } from '../tools/approvalFinalization';
import { captureToolOperationOwner } from '../tools/operationAuthorization';
import { requiresHostFileExecution } from '../tools/fileToolTargets';
import { isDocumentProbeCommand, SIDECAR_PROBE_OPERATIONS } from '../tools/fileRead/documentProbe';
import { TOOL_NAMES } from '../tools/toolNames';
import { withResponseFinalizer } from '../sidecar/responseFinalization';
import type { ToolExecutionContext, Conversation, ConversationStatus, Message, MessageContent, ToolExecutionMetadata, UpstreamErrorDetails } from '../../types';
import { goalRef, type GoalRef, type GoalState } from '../goal/goalTypes';
import type { ComputerUseModelTier } from '../llm/modelCapabilities';
import {
  onSidecarNotification,
  onSidecarRequest,
  onSidecarConnectionState,
  notifySidecar,
  getSidecarStatus,
  registerSidecarNotifyResync,
  request as sidecarRequest,
  sidecarHasCapability,
  SidecarRequestError,
} from '../sidecar/sidecarManager';
import { CAPABILITY_AGENT_START_HISTORY_FROM_LEDGER } from '../sidecar/sidecarProtocol';
import { takeLedgerHistoryPoint } from '../session/ledgerHistoryPoint';
import { parseHistoryUnavailableError, type HistoryUnavailableData } from '../ipc/historyUnavailable';
import { applyDeltaFrames, type PortFrame } from './frameApplier';
import { ACTIVE_RUN_STATES } from '../session/loadedMessageSanitizer';
import { getExecutionPort } from './ports/executionPort';
import { getChatDelta } from './ports/chatDelta';
import { getConversationReader } from './ports/conversationReader';
import { resolveTeamRouteContext } from '../team/teamRouteResolver';
import { captureTeamExecutionSnapshot } from '../team/leaderRoute';
import { getScratchpadPort } from './ports/scratchpadPort';
import { getCapsPort } from './ports/capsPort';
import { getAbortRegistry } from './ports/abortRegistry';
import { getToolInvoker } from './ports/toolInvoker';
import { getSettingsReader, type SettingsReader } from './ports/settingsReader';
import { effectivePermissionMode } from '../permissions/effectivePermissionMode';
import { getWorkspaceReader } from './ports/workspaceReader';
import { getSubagentMemoryWorkspace, toSerializableTool } from './subagentRunner';
import { registerToolInvokeSource, ensureToolInvokeRouterRegistered } from './toolInvokeRouter';
import { ensureHookBridgeRegistered, registerHookSignalSource } from './hookBridge';
import { createEventRouter, type EventRouter } from './eventRouter';
import { normalizeBatchTerminalSummary } from './batchTerminalSummary';
import {
  requestCommandConfirmation,
  requestFilePermission,
  setLoopContext,
  clearLoopContext,
  drainConfirmationQueue,
  drainFilePermissionQueue,
  drainWorkspaceRequest,
  drainUserQuestions,
} from './permissionBridge';
import { clearPlanMode, setPlanMode, onPlanModeChange, getPlanMode } from './planMode';
import {
  setComputerUseActive,
  setCurrentAction,
  incrementComputerUseStep,
  pauseComputerUseStatus,
  setSessionWindowHidden,
} from './computerUseStatus';
import { setComputerUseBatchMode, setSkipAutoScreenshot, clearSkillHooksByLoop } from '../tools/builtins';
import { notifyTaskCompleted, notifyTaskError } from '../../utils/notifications';
import { useSettingsStore, type SettingsState } from '../../stores/settingsStore';
import { useChatStore, waitForConversationPersistence } from '../../stores/chatStore';
import { useTaskExecutionStore } from '../../stores/taskExecutionStore';
import type { PlannedStep } from '../../types/execution';
import { getI18n, getLocale } from '../../i18n';
import { createLogger } from '../logging/logger';
import {
  runAgentLoop,
  buildUserMessageContent,
  isInteractiveDesktop,
  resolveToolContextWorkspacePath,
  type AgentLoopOptions,
  type AgentLoopResult,
  type AgentLoopExitReason,
} from './agentLoop';
import {
  materializeSidecarMediaRefsForShell,
  prepareConversationSnapshotForSidecarWire,
  prepareToolResultForSidecarWire,
  sidecarValueHasOpaqueMediaRefs,
} from '../subagent/delegatedUserTurnMaterializer';
import { degradeDeltaFramesForMediaFailure } from '../subagent/mediaTransportFailure';
import {
  areAgentRunTerminalsEqual,
  AGENT_LOOP_EXIT_REASONS,
  terminalStateForAgentLoopResult,
  settledRunTraceStage,
  isAgentRunTerminal,
  sanitizeReceivedAgentRunTerminal,
  type AgentRunTerminal,
} from './agentRunTerminal';
import { precomputeOrchestration } from './entryOrchestration';
import type { RouteResult, IMContext } from './orchestrator';
import type { PromptSection } from '../llm/promptSections';
import {
  isUpstreamErrorDetails,
  isUnsafeStructuredLlmErrorText,
  normalizeUpstreamErrorDetails,
  sanitizeUntrustedLlmErrorText,
} from '../llm/adapter';
import type { ConversationMeta } from '../session/conversationStorage';
import { resolveActiveSkillInfo, type ActiveSkillInfo } from '../skill/activeSkillInstructions';
import { resolveEntryModel } from './resolveEntryModel';
import { getActiveApiKey, getActiveProvider } from '../../utils/settingsSelectors';
import { resolveEffectiveLlmCreds } from '../enterprise/llm-resolver';
import {
  dequeueNextUserInput,
  drainSystemQueuedInputs,
  enqueueUserInput,
  getQueuedInputs,
  pauseUserInputQueue,
  removeQueuedInput,
  restoreDequeuedUserInput,
  requeueUserInput,
  restoreSteeringInputs,
  steeredMessageId,
  subscribeToInputQueue,
  takeSteeringInputsNow,
  beginSteeringRun,
  endSteeringRun,
  type QueuedInput,
} from './userInputQueue';
import { dispatchQueuedInput } from '@/core/cloud/opRunner';
import { registerSidecarRunPredicate } from './sidecarRunPredicate';
import { bindWorkspaceFromWrite } from './defaultWorkspace';
import { captureTurnFileBefore, snapshotVersionBeforeAiEdit } from '../../utils/aiEditSnapshots';
import { beginTurn as beginTurnChanges, endTurn as endTurnChanges } from '../session/turnChanges';
import { getAuthorizedWritablePaths } from '../tools/pathSafety';
import { deriveRunInteractionMode, type RunInitiator } from './runInteractionMode';
import {
  BROWSER_DENIAL_ABORT_CAUSE,
  createBrowserDenialStreak,
  createBrowserDenialTracker,
  type BrowserDenialAbortCause,
  type BrowserDenialStreak,
  type BrowserDenialTracker,
} from './browserDenialTracker';
import { showSandboxBlockedToast } from '../sandbox/recovery';
import { ensureBuiltinBrowserRuntime } from '../browser/builtinBrowserRuntime';
import { releaseRunBrowserTabClaims } from '../browser/bridgeTabClaims';
import { matchesToolPattern, matchesToolName } from '../skill/toolFilter';
import {
  finishRuntimeRun,
  markRuntimeRunStage,
  runtimeErrorType,
  startRuntimeRun,
  traceRuntimeEvent,
} from '../observability/runtimeTrace';
import { getBrowserSignalCursor } from '../observability/browserSignals';
import { emitBrowserDownloadsCard } from '../observability/browserRunReportEmitter';
import { getElectronSidecarRunFact } from '../../utils/electronHost';
import { attachTrustedSkillCommandApproval } from './skillCommandApproval';
import { AgentLoopDispatchError, wrapAgentLoopDispatchError } from './agentLoopDispatchError';
import { isPayloadTooLargeError } from '../ipc/payloadTooLarge';
import { paramsBuildDisplayMessage } from './paramsBuildFailure';
import { waitForConversationStarts } from './conversationStartHold';
import { isConversationHandoffActive, locallyWritable, sendsBeingRead, trackLocalDispatch } from '@/core/cloud/localDispatchHandoff';
import { recordFileVersion, recordedFileVersion, type FileVersion } from '../tools/fileReadRecords';
import { imSenderInAllowlistOf } from '../permissions/imSenderTrust';
import {
  isInProcessAgentEnvironment,
  waitForSidecarVenue,
  SidecarUnavailableError,
} from '../sidecar/sidecarReadiness';
import {
  createRunResourceSettlement,
  getRunResourceSettlement,
  registerRunResourceSettlement,
  unregisterRunResourceSettlement,
  __resetRunResourceSettlementsForTests,
  type RunResourceSettlement,
} from './runResourceSettlement';

/**
 * Renderer dispatch result with an explicit ownership answer for failed sends.
 * `false` means the composer still owns the draft because the dispatch was
 * rejected; `true` means the message already lives in the queue/transcript and
 * its failed bubble is now the sole recovery path.
 */
export type AgentLoopDispatchResult = AgentLoopResult;

function markReturnedErrorAsTaken(result: AgentLoopResult): AgentLoopDispatchResult {
  return result.reason === 'error'
    ? { ...result, messageTaken: true }
    : result;
}

const logger = createLogger('agent-loop-runner');
const AGENT_ABORT_ACK_TIMEOUT_MS = 1_000;
const AGENT_ABORT_FORCE_FINALIZE_MS = 5_000;
const AGENT_FIRST_FRAME_STALL_MS = 30_000;
const AGENT_START_ACK_BASE_TIMEOUT_MS = 3_000;
const AGENT_START_ACK_MS_PER_MIB = 100;
const AGENT_STATE_QUERY_TIMEOUT_MS = 2_000;

/**
 * How long the `agent.start` acknowledgement may take, as a function of the
 * two sizes the sidecar works through before it answers.
 *
 * The clock starts before the write, so the budget has to cover the IPC
 * transfer, the boundary validation, the stdin pipe, the sidecar's framing and
 * `JSON.parse`, and the digest check — all of which scale with the request
 * body. A start that names a ledger watermark hands the sidecar a tiny request
 * and a whole ledger prefix to read, fold and sanitise before it acknowledges,
 * so those bytes are paid for at the same rate: a 45 MiB history is 4 500 ms on
 * top of the base allowance. A base allowance plus a per-started-MiB allowance
 * for each size gives 3 000 ms for an ordinary turn and 15 800 ms at the
 * 128 MiB raw-body ceiling. Exported for the table test; production passes
 * `agentStartAckBudget` to `sidecarRequest` so the encoded length is taken from
 * the bytes that request already produced (#549).
 */
export function agentStartAckBudgetMs(encodedBytes: number, ledgerWatermarkBytes = 0): number {
  const startedMib = (bytes: number): number => Math.ceil(bytes / (1024 * 1024));
  return AGENT_START_ACK_BASE_TIMEOUT_MS
    + startedMib(encodedBytes) * AGENT_START_ACK_MS_PER_MIB
    + startedMib(ledgerWatermarkBytes) * AGENT_START_ACK_MS_PER_MIB;
}
const MAX_REATTACH_UNAVAILABLE_CHECKS = 3;

function warnFailedAgentResult(params: {
  runId: string;
  conversationId: string;
  cause: string;
  source: 'terminal' | 'raw-rpc' | 'replay-rpc';
  upstream?: UpstreamErrorDetails;
  errorType?: string;
  stack?: string;
}): void {
  logger.warn('agent loop reported a failed result', {
    runId: params.runId,
    conversationId: params.conversationId,
    resultSource: params.source,
    sidecarCause: params.cause,
    sidecarErrorType: params.errorType,
    sidecarStack: params.stack,
    status: params.upstream?.status,
    error_type: params.upstream?.error_type,
    traceId: params.upstream?.traceId,
    providerSummary: params.upstream?.summary,
  });
}

class SidecarRunStateUnavailableError extends Error {
  readonly stopReason = 'sidecar_unavailable' as const;

  constructor() {
    super('Sidecar run state remained unavailable during reattach');
    this.name = 'SidecarRunStateUnavailableError';
  }
}

function rendererRuntimeOptions(
  options?: AgentLoopOptions,
  onMessageTaken?: (messageId?: string) => void,
): AgentLoopOptions {
  return {
    ...options,
    onMessageTaken: onMessageTaken || options?.onMessageTaken
      ? (messageId) => {
          onMessageTaken?.(messageId);
          options?.onMessageTaken?.(messageId);
        }
      : undefined,
    // This function never crosses the wire. Rebuild it for every in-process
    // fallback so skill directives use the same registry/policy chain as a
    // normal tool call.
    skillCommandApprovalFactory: (context) =>
      attachTrustedSkillCommandApproval(context, {
        commandConfirmCallback: options?.commandConfirmCallback ?? requestCommandConfirmation,
        filePermissionCallback: options?.filePermissionCallback ?? requestFilePermission,
      }).skillCommandApproval!,
    runtimeEvent: (event, attributes) => {
      traceRuntimeEvent(`renderer.${event}`, attributes);
      options?.runtimeEvent?.(event, attributes);
    },
  };
}

// ── Run-session registry ────────────────────────────────────────────────
//
// Callbacks and the AbortSignal stay HERE (never serialized) — same
// discipline as subagentRunner.ts's RunSession. `options` is a placeholder
// shape this batch (just the two approval callbacks the shell-side
// LoopContext needs) — 3b-3 will extend it with the full agent.run
// params/callback set once dispatch exists; this batch's channel plumbing
// only needs these two.

export interface AgentLoopRunOptions {
  operationOwner?: import('../tools/operationAuthorization').ToolOperationOwner;
  requestCommandConfirmation?: (info: ConfirmationInfo, loopId?: string) => Promise<boolean>;
  requestFilePermission?: FilePermissionCallback;
  blockedTools?: string[];
  allowedTools?: string[];
  imContext?: IMContext;
  authorizationScopeId?: string;
  runPermissionCeiling?: import('../permissions/runPermissionCeiling').RunPermissionCeiling;
  triggerId?: string;
  scheduledTaskId?: string;
  /** Who started the run — shell-owned, from the dispatch entry point. */
  initiatedBy?: RunInitiator;
  workspacePathSnapshot?: string | null;
  /** Shell-owned outbound identity for IM tools; never accepted from sidecar context. */
  imReplyTarget?: { platform: string; chatId: string };
  /**
   * F1 — shell-owned approval destination for this unattended run. Like
   * `imReplyTarget` it is authority-bearing outbound identity, so it is kept
   * on the shell session and never accepted from a sidecar-supplied context.
   *
   * REQUIRED, `| undefined` rather than `?:` — see `ToolBatchParams`'s copy of
   * this field for why. Dropping the hand-off into the session's options is
   * the sidecar-hosted twin of that silent failure: `installShellLoopContext`
   * then publishes `undefined` and the gate refuses with `no_binding`.
   */
  unattendedApproval: import('../permissions/unattendedConfirmation').UnattendedApprovalContext | undefined;
  /** Explicit @member route identity, resolved by shell entry orchestration. */
  directDelegateAgentName?: string;
  /** Ownership captured by the shell, never accepted from reverse RPC params. */
  directDelegatePluginKey?: string | null;
  directDelegateAgent?: { filePath: string };
  /** Frozen provider/model snapshot inherited by nested shell-side agents. */
  settingsReader?: SettingsReader;
}

export interface RunSession {
  releasePluginUse?: () => void;
  /** Captured exactly once, before any reverse request can execute. */
  teamSnapshot?: Pick<ToolExecutionContext, 'teamRoster' | 'teamRequirePlanApproval'>;
  /** Derived by the host from its own orchestration route before dispatch. */
  agentToolPolicy?: AgentToolPolicy;
  conversationId: string;
  loopId: string;
  options: AgentLoopRunOptions;
  shellAbortController: AbortController;
  /** Trusted shell-owned mode; sidecar reverse requests cannot override it. */
  interactionMode: NonNullable<ToolExecutionContext['interactionMode']>;
  /**
   * Consecutive browser-authorization denial counter for this run. Lazily
   * created by `browserDenialsForSession` on the first tool call; the tool
   * context only ever sees its two report functions, never this object or
   * the controller it aborts (see `ToolExecutionContext.reportBrowserDenial`).
   */
  browserDenials?: BrowserDenialTracker;
  /** Set when the run aborted ITSELF (not a Stop click); copied onto the result. */
  abortCause?: BrowserDenialAbortCause;
  /** Live map the tool.invoke handler will append to in 3b-3 (stored on the session now, per the design doc's LoopContext-lite wiring). */
  toolCallToStepId: Map<string, string>;
  /** Lazily constructed by createShellEventRouterForRun/installShellLoopContext — cached so a run's EventRouter identity is stable across calls. */
  eventRouter?: EventRouter;
  /**
   * Populated by `registerRunSession` (the map key, mirrored onto the
   * session object itself) — P1-3B-3B's concurrency guard and dispatch
   * fallback discipline need to go from "a session for conversationId X" to
   * "its runId" without a second registry. Optional so pre-3B-3B test
   * fixtures that build a `RunSession` literal without this field keep
   * compiling — `registerRunSession` always sets it regardless of what the
   * caller passed.
   */
  runId?: string;
  clientMessageId?: string;
  userMessageId?: string;
  payloadDigest?: string;
  accepted?: boolean;
  transportReplayCount?: number;
  /**
   * Flips `true` the instant EITHER the first `tool.invoke` for this run
   * arrives OR the first `agent.delta` frame is applied — P1-3B-3B's
   * fallback discipline (mirrors subagentRunner.ts's
   * `firstToolInvokeArrived`, widened to cover the delta-frame trigger too,
   * since a main-loop run can stream text/thinking frames well before its
   * first tool call — those are ALSO observable side effects already
   * committed to the shell's real stores, so a transport failure after
   * either must surface as an error, never re-run).
   */
  committed?: boolean;
  /** Populated once at run start by `installShellLoopContext` — the exact
   *  same `shellAbortController` also registered into the real
   *  `AbortRegistry` for this conversationId (§ concurrency-guard/abort
   *  wiring in `runAgentLoopDispatched`), so removing this listener on
   *  settle avoids leaking a dangling `abort` handler. */
  onShellAbort?: () => void;
  /**
   * P1-3B-4 — ids of shell SYSTEM queue entries already forwarded to this
   * run's sidecar-side queue (via `agent.enqueueInput`), so
   * `forwardQueuedInputsForActiveSessions` (below) forwards each entry
   * EXACTLY ONCE per run — otherwise every `subscribeToInputQueue` change
   * notification would re-scan the whole (unmutated, still-lingering-for-
   * the-chip) shell queue and re-send entries already in flight/consumed.
   * Pre-seeded by `runAgentLoopDispatched` with the ids from
   * `buildAgentRunParams`'s `queuedInputs` snapshot (those were already
   * seeded into the sidecar's OWN queue at dispatch time — see
   * `agentLoopHost.ts`'s `handleAgentRun` — so the live forwarder must not
   * re-send them). Lazily initialized (`??=`) by the forwarder/consumed
   * handler for sessions built via `makeSession`-style test fixtures that
   * don't set it upfront.
   */
  forwardedQueueIds?: Set<string>;
  /**
   * Steering entries this run took from the shell queue (`input.takeSteering`,
   * see `handleTakeSteering`). The sidecar turns each into a user message
   * right after the take; one whose message never reaches the conversation
   * (Stop landed between the take and the message, the frame was fenced off,
   * the reply was lost) is put back as a chip by `closeRunSteering` when the
   * run settles, so a typed message is never silently lost.
   */
  steeringTaken?: QueuedInput[];
  /**
   * Per-run FIFO for asynchronous `agent.delta` application. JSON-RPC
   * notifications arrive in order, but their handlers are synchronous and
   * cannot await `applyDeltaFrames`; without this chain, separate batches
   * race each other and the final response can resolve before disk frames.
   */
  frameApplyTail?: Promise<void>;
  memoryExtractionRequested?: boolean;
  /**
   * The status the sidecar's loop gave the conversation when it ended, held
   * back until this run's terminal state is in the ledger. The conversation
   * stays `running` in between, so a composer that shows Send means the turn
   * is saved: a quit at that moment loses nothing. Released by the
   * dispatcher's teardown; a failed or stopped run sets its own status and
   * drops this one.
   */
  heldFinalStatus?: ConversationStatus;
  /** Armed by a Stop pressed while `heldFinalStatus` is held; see `onShellAbort`. */
  heldStopTimer?: ReturnType<typeof setTimeout>;
  /**
   * The application is leaving and this run's user row says so
   * (`closeRunningRunsForExit`). An active state reported after that no
   * longer reaches the row; a terminal state still does, so a run that ends
   * while the last writes go out is recorded as it ended.
   */
  closedOnExit?: boolean;
  /** Dedicated cancellation for the long-lived `agent.run` transport. The
   * UI AbortController must not cancel it immediately: we first wait for the
   * sidecar's ordered abort ACK, then fence frames and end the transport. */
  transportAbortController?: AbortController;
  abortRequested?: boolean;
  dropFrames?: boolean;
  abortWatchdog?: ReturnType<typeof setTimeout>;
  abortRequestPromise?: Promise<void>;
  abortFinalizationPromise?: Promise<void>;
  /** First valid terminal fact wins. Later duplicates are idempotent and a
   * conflicting terminal is ignored, so transport retries cannot rewrite an
   * already-observed outcome. */
  terminal?: AgentRunTerminal;
  terminalPromise?: Promise<AgentRunTerminal>;
  resolveTerminal?: (terminal: AgentRunTerminal) => void;
  failureFinalizationPromise?: Promise<void>;
  /**
   * Set only after this run has completed every conversation-wide terminal
   * mutation (stream cancellation, skill/status cleanup, queue handling).
   * From that point a replacement run may safely start while this session is
   * still REGISTERED to await durability and release run-owned resources.
   * Publishing earlier would let the stale finalizer mutate or cancel that
   * replacement; publishing only at unregister time would park a user send in
   * an already-dead run. `findJoinableRunSessionForConversation` reads this
   * boundary when deciding whether a send joins or starts a new run.
   */
  terminalPublished?: boolean;
  runtimeStartedAt?: number;
  firstDeltaAt?: number;
  firstFrameApplied?: boolean;
  firstFrameStallTimer?: ReturnType<typeof setTimeout>;
  /** Shell requests already entered on behalf of this sidecar run. Scoped
   * runs keep their authority/session owner until all of them settle. */
  resourceSettlement?: RunResourceSettlement;
}

const sessions = new Map<string, RunSession>();

/** Register a run session — exported for 3b-3 (the `agent.run` dispatch path) and this batch's own tests. Idempotent overwrite (a second register for the same runId replaces the first). Installs the push emitters on the FIRST registration. */
export function registerRunSession(runId: string, session: RunSession): void {
  const previous = sessions.get(runId);
  session.releasePluginUse ??= acquirePluginUse(session.options.directDelegatePluginKey);
  if (previous && previous !== session) previous.releasePluginUse?.();
  if (previous?.resourceSettlement && previous !== session) {
    previous.resourceSettlement.seal();
    unregisterRunResourceSettlement(runId, previous.resourceSettlement);
  }
  session.teamSnapshot ??= trustedTeamContext(session.conversationId);
  if (session.teamSnapshot.teamRequirePlanApproval && session.interactionMode !== 'background') {
    setPlanMode(session.conversationId, 'planning');
  }
  session.runId = runId;
  // Routing is known now. Keep the inputs bound during startup for a watched
  // run, or release them for after a turn with no step of its own (@expert).
  if (session.interactionMode === 'foreground' && !session.options.directDelegateAgent) {
    beginSteeringRun(session.conversationId, runId);
  } else {
    endSteeringRun(session.conversationId, runId);
  }
  session.resourceSettlement ??= createRunResourceSettlement(
    session.shellAbortController.signal,
    () => { session.committed = true; },
  );
  registerRunResourceSettlement(runId, session.resourceSettlement);
  sessions.set(runId, session);
  installPushEmitters();
  pushSettingsNow();
}

/** The live session for a conversationId, or undefined — P1-3B-3B's concurrency guard (`runAgentLoopDispatched`) and the `state.execPatch` emitter both need this conversationId→runId lookup. Linear scan — the sessions map is bounded by concurrently-running conversations (small in practice, same discipline as `pushConvPatchesForActiveSessions` below). */
export function findRunSessionForConversation(conversationId: string): RunSession | undefined {
  for (const session of sessions.values()) {
    if (session.conversationId === conversationId) return session;
  }
  return undefined;
}

export function findHandoffRunSessions(conversationId: string): RunSession[] {
  return [...sessions.values()].filter(session =>
    session.conversationId === conversationId && !session.terminal && !session.terminalPublished);
}

/**
 * The still-joinable session for a conversationId — the concurrency guard's
 * view of "is a run live for this conversation right now". Unlike
 * `findRunSessionForConversation` it skips sessions whose terminal has
 * already been safely published (see `RunSession.terminalPublished`), so a
 * send made after all old conversation-wide cleanup starts its own run
 * instead of being staged into a session that remains registered only for
 * durability/resource teardown. Full scan rather than filtering the first
 * match: during that teardown window a newer, genuinely live session for the
 * same conversation can already be registered behind the dying one.
 */
function findJoinableRunSessionForConversation(conversationId: string): RunSession | undefined {
  for (const session of sessions.values()) {
    if (
      session.conversationId === conversationId
      && (!session.terminalPublished || session.options.authorizationScopeId !== undefined)
    ) return session;
  }
  return undefined;
}

/**
 * Cheap, synchronous predicate — true iff `conversationId` has an active
 * sidecar-hosted `RunSession` registered right now. P1-3c-1 (design doc §3):
 * `chatStore.ts`'s `cancelStreaming` uses this (via `sidecarRunPredicate.ts`'s
 * cycle-breaking indirection — chatStore.ts can't import THIS module
 * directly, see that file's doc) to decide whether it owns the "stopped"
 * decoration itself or defers to the sidecar's own `cancelStreaming` frame.
 * An in-process run never registers a `RunSession` here (see
 * `findRunSessionForConversation`'s doc), so this is always `false` while no
 * sidecar run is live for the conversation.
 */
export function isConversationRunningInSidecar(conversationId: string): boolean {
  return findRunSessionForConversation(conversationId) !== undefined;
}

// Self-register into the cycle-breaking slot at module load — see
// sidecarRunPredicate.ts's doc for why chatStore.ts reads through that file
// instead of importing this one.
registerSidecarRunPredicate(isConversationRunningInSidecar);

/** Unregister a run session. Uninstalls the push emitters once the LAST session is gone. */
export function unregisterRunSession(runId: string): void {
  const session = sessions.get(runId);
  if (session?.abortWatchdog) clearTimeout(session.abortWatchdog);
  if (session?.firstFrameStallTimer) clearTimeout(session.firstFrameStallTimer);
  // Last line of defence: a run that is gone reads no steering message.
  if (session) endSteeringRun(session.conversationId, runId);
  session?.resourceSettlement?.seal();
  unregisterRunResourceSettlement(runId, session?.resourceSettlement);
  session?.releasePluginUse?.();
  sessions.delete(runId);
  if (sessions.size === 0) uninstallPushEmitters();
}

export function getRunSession(runId: string): RunSession | undefined {
  return sessions.get(runId);
}

/** Test-only accessor (mirrors subagentHost.ts's `__getActiveSubagentRunCount`). */
export function __getActiveRunSessionCount(): number {
  return sessions.size;
}

/** Test-only reset — clears the registry and uninstalls emitters without going through unregisterRunSession's one-at-a-time bookkeeping. */
export function __resetAgentLoopRunnerForTests(): void {
  for (const session of sessions.values()) {
    session.releasePluginUse?.();
    if (session.abortWatchdog) clearTimeout(session.abortWatchdog);
    if (session.firstFrameStallTimer) clearTimeout(session.firstFrameStallTimer);
  }
  sessions.clear();
  __resetRunResourceSettlementsForTests();
  uninstallPushEmitters();
}

// ── Reverse-channel handlers (registered ONCE at module init) ──────────

function isPortFrame(value: unknown): value is PortFrame {
  if (typeof value !== 'object' || value === null) return false;
  const frame = value as { p?: unknown; m?: unknown; a?: unknown };
  return (
    (frame.p === 'chat' || frame.p === 'exec' || frame.p === 'scratchpad' || frame.p === 'session')
    && typeof frame.m === 'string'
    && Array.isArray(frame.a)
  );
}

function frameConversationId(frame: PortFrame): string | undefined {
  if (frame.p === 'chat') {
    if (frame.m === 'setCurrentUsage') return undefined;
    return typeof frame.a[0] === 'string' ? frame.a[0] : undefined;
  }
  if (frame.p === 'session') {
    return typeof frame.a[0] === 'string' ? frame.a[0] : undefined;
  }
  if (frame.p === 'exec' && frame.m === 'createExecution') {
    return typeof frame.a[0] === 'string' ? frame.a[0] : undefined;
  }
  if (frame.p === 'scratchpad') {
    const entry = frame.a[1] as { conversationId?: unknown } | undefined;
    return typeof entry?.conversationId === 'string' ? entry.conversationId : undefined;
  }
  return undefined;
}

function frameLoopId(frame: PortFrame): string | undefined {
  if (frame.p !== 'exec') return undefined;
  if (frame.m === 'createExecution') {
    return typeof frame.a[1] === 'string' ? frame.a[1] : undefined;
  }
  return typeof frame.a[0] === 'string' ? frame.a[0] : undefined;
}

function isDeltaFrameTrustedForSession(frame: PortFrame, session: RunSession): boolean {
  switch (frame.p) {
    case 'chat': {
      if (frame.m === 'setCurrentUsage') return true;
      return frameConversationId(frame) === session.conversationId;
    }
    case 'session':
    case 'scratchpad':
      return frameConversationId(frame) === session.conversationId;
    case 'exec':
      if (frame.m === 'createExecution') {
        return frameConversationId(frame) === session.conversationId
          && frameLoopId(frame) === session.loopId;
      }
      return frameLoopId(frame) === session.loopId;
    default:
      return false;
  }
}

function trustedDeltaFramesForSession(session: RunSession, frames: PortFrame[]): PortFrame[] {
  if (!useChatStore.getState().conversations[session.conversationId]) return [];
  return frames.filter((frame) => isDeltaFrameTrustedForSession(frame, session));
}

/** chat-port frames whose third arg identifies the tool call being mutated (see chatDelta.ts signatures). */
const TOOL_CALL_FRAME_METHODS = new Set([
  'updateToolCall',
  'appendMessageToolCall',
  'appendToolCallContext',
  'setMessageToolCalls',
  'checkpointToolCallMetadata',
]);
const TOOL_CALL_FRAME_ARG_INDEX = 2;

function toolCallIdFromObject(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as { id?: unknown; toolCallId?: unknown };
  if (typeof record.id === 'string' && record.id) return record.id;
  if (typeof record.toolCallId === 'string' && record.toolCallId) return record.toolCallId;
  return undefined;
}

function toolCallIdFromFrame(frame: PortFrame): string | undefined {
  if (frame.p !== 'chat' || !TOOL_CALL_FRAME_METHODS.has(frame.m)) return undefined;
  const arg = frame.a[TOOL_CALL_FRAME_ARG_INDEX];
  if (typeof arg === 'string') return arg || undefined;
  if (Array.isArray(arg)) {
    for (const entry of arg) {
      const id = toolCallIdFromObject(entry);
      if (id) return id;
    }
    return undefined;
  }
  return toolCallIdFromObject(arg);
}

/**
 * Identity-only summary of a frame batch for logs: port, method, position and
 * (when the method carries one) the tool call id. Frame args are NEVER
 * serialized — a batch is summarized precisely because it may carry a raw
 * base64 media payload.
 *
 * `index` is the position in the array passed in — for `agent.delta` that is
 * the position AFTER `trustedDeltaFramesForSession`, not the sidecar's wire
 * index. Two summaries of the same run are comparable only when the same
 * frames survived the trust filter.
 */
export function summarizeFramesForLog(
  frames: readonly PortFrame[],
): Array<{ index: number; p: string; m: string; toolCallId?: string }> {
  return frames.map((frame, index) => {
    const toolCallId = toolCallIdFromFrame(frame);
    return toolCallId === undefined
      ? { index, p: frame.p, m: frame.m }
      : { index, p: frame.p, m: frame.m, toolCallId };
  });
}

const CONVERSATION_STATUSES: ReadonlySet<unknown> = new Set<ConversationStatus>([
  'idle', 'running', 'completed', 'error',
]);

/**
 * Take the frame that ends the run's `running` status out of a batch and keep
 * its status on the session (`RunSession.heldFinalStatus`). A later `running`
 * frame of the same run means the loop went on: it is applied and the held
 * status dropped.
 */
function holdFinalStatusFrames(session: RunSession, frames: PortFrame[]): PortFrame[] {
  return frames.filter((frame) => {
    if (frame.p !== 'chat' || frame.m !== 'setConversationStatus') return true;
    if (frame.a[0] !== session.conversationId || !CONVERSATION_STATUSES.has(frame.a[1])) return true;
    const status = frame.a[1] as ConversationStatus;
    if (status === 'running') {
      session.heldFinalStatus = undefined;
      return true;
    }
    session.heldFinalStatus = status;
    return false;
  });
}

/** Give the conversation the status its loop ended on, once, after the run's terminal state is saved. */
function releaseHeldFinalStatus(session: RunSession): void {
  const status = session.heldFinalStatus;
  if (status === undefined) return;
  session.heldFinalStatus = undefined;
  getChatDelta().setConversationStatus(session.conversationId, status);
}

/** `agent.delta` (NOTIFICATION) → {runId, frames} → applyDeltaFrames. Unknown runId → silent drop (3a discipline, matches handleSubagentAbort's unknown-runId no-op). */
function handleAgentDelta(rawParams: unknown): void {
  const params = rawParams as { runId?: unknown; frames?: unknown } | null;
  if (!params || typeof params.runId !== 'string' || !Array.isArray(params.frames)) return;
  const receivedFrames = params.frames.filter(isPortFrame);
  const session = sessions.get(params.runId);
  if (!session) return; // unknown/already-finished runId — silent drop
  if (session.dropFrames) return; // terminal fence — late frames from an aborted run are stale
  const frames = trustedDeltaFramesForSession(session, receivedFrames);
  if (frames.length === 0) return;
  // P1-3B-3B fallback discipline: the first frame observed for this run is
  // an already-committed, observable side effect (text/thinking streamed to
  // the real chatStore) — see RunSession.committed's doc.
  const isFirstDelta = frames.length > 0 && session.firstDeltaAt === undefined;
  if (frames.length > 0) {
    session.committed = true;
    if (isFirstDelta) {
      updateSessionMessageState(session, 'running');
      session.firstDeltaAt = Date.now();
      if (session.firstFrameStallTimer) {
        clearTimeout(session.firstFrameStallTimer);
        session.firstFrameStallTimer = undefined;
      }
      markRuntimeRunStage(params.runId, 'first_delta_received');
      traceRuntimeEvent('renderer.agent_delta_received', {
        runId: params.runId,
        frameCount: frames.length,
        stage: 'first_delta_received',
        durationMs: session.runtimeStartedAt === undefined
          ? undefined
          : session.firstDeltaAt - session.runtimeStartedAt,
      });
    }
  }
  const framesToApply = holdFinalStatusFrames(session, frames);
  if (framesToApply.length === 0) return;
  const previous = session.frameApplyTail ?? Promise.resolve();
  // P3: degrade, don't drop. A batch that trips the raw-media guard used to
  // be dropped wholesale, which stranded the settle frames it carried (a
  // dispatch stuck at "executing" forever). Now each offending frame is
  // redacted in place and its tool call settled as a transport failure,
  // while every clean frame in the same batch applies untouched.
  const { frames: safeFrames, degradedIndexes } = degradeDeltaFramesForMediaFailure(framesToApply);
  if (degradedIndexes.length > 0) {
    logger.warn('agent.delta degraded unsafe media payload', {
      runId: params.runId,
      frameCount: frames.length,
      degradedIndexes,
      frames: summarizeFramesForLog(frames),
    });
    traceRuntimeEvent('renderer.agent_delta_degraded', {
      runId: params.runId,
      frameCount: frames.length,
      degradedCount: degradedIndexes.length,
    });
  }
  let hasOpaqueMediaRefs: boolean;
  try {
    hasOpaqueMediaRefs = sidecarValueHasOpaqueMediaRefs(safeFrames);
  } catch (err) {
    // Fail closed: redaction could not clean this payload, so the batch is
    // still unsafe to apply. Raw base64 must never reach the store.
    logger.warn('agent.delta dropped unsafe media payload after degradation', {
      runId: params.runId,
      error: err instanceof Error ? err.message : String(err),
      frameCount: frames.length,
      frames: summarizeFramesForLog(frames),
    });
    traceRuntimeEvent('renderer.agent_delta_rejected', {
      runId: params.runId,
      frameCount: frames.length,
    });
    return;
  }
  session.frameApplyTail = previous.then(() => (
    hasOpaqueMediaRefs
      ? materializeSidecarMediaRefsForShell(
          safeFrames,
          session.conversationId,
          session.shellAbortController.signal,
        ).then((shellFrames) => applyDeltaFrames(shellFrames))
      : applyDeltaFrames(safeFrames)
  )).then(() => {
    if (!isFirstDelta || session.firstFrameApplied) return;
    session.firstFrameApplied = true;
    markRuntimeRunStage(params.runId as string, 'first_frame_applied');
    traceRuntimeEvent('renderer.first_frame_applied', {
      runId: params.runId as string,
      frameCount: frames.length,
      stage: 'first_frame_applied',
      firstFrameMs: session.runtimeStartedAt === undefined
        ? undefined
        : Date.now() - session.runtimeStartedAt,
    });
  }).catch((err: unknown) => {
    logger.warn('applyDeltaFrames threw', { runId: params.runId, error: err instanceof Error ? err.message : String(err) });
  });
}

/** `agent.terminal` (NOTIFICATION) — first valid terminal wins per run. */
function handleAgentTerminal(rawParams: unknown): void {
  if (!isAgentRunTerminal(rawParams)) return;
  const terminal = sanitizeReceivedAgentRunTerminal(rawParams, getI18n().chat.errorEmptyBody);
  const session = sessions.get(terminal.runId);
  if (!session) return;

  if (session.terminal) {
    if (!areAgentRunTerminalsEqual(session.terminal, terminal)) {
      logger.warn('conflicting agent terminal ignored', {
        runId: terminal.runId,
        firstState: session.terminal.state,
        conflictingState: terminal.state,
      });
    }
    return;
  }

  session.terminal = terminal;
  session.dropFrames = true;
  if (session.firstFrameStallTimer) {
    clearTimeout(session.firstFrameStallTimer);
    session.firstFrameStallTimer = undefined;
  }
  markRuntimeRunStage(terminal.runId, 'terminal_received');
  traceRuntimeEvent('renderer.agent_terminal_received', {
    runId: terminal.runId,
    executionPath: 'sidecar',
    stage: 'terminal_received',
    outcome: rawParams.result.reason,
    durationMs: session.runtimeStartedAt === undefined
      ? undefined
      : Date.now() - session.runtimeStartedAt,
  });
  session.resolveTerminal?.(terminal);
}

function updateSessionMessageState(
  session: RunSession,
  state: NonNullable<Conversation['messages'][number]['runState']>,
  error?: string,
  errorDetails?: UpstreamErrorDetails,
): void {
  if (!session.userMessageId) return;
  if (session.closedOnExit && ACTIVE_RUN_STATES.has(state)) return;
  useChatStore.getState().updateUserMessageRun(
    session.conversationId,
    session.userMessageId,
    {
      state,
      ...(state === 'interrupted' && session.shellAbortController.signal.reason === 'app-quit'
        ? { interruptCause: 'app_exit' as const } : {}),
      ...(error ? { error } : {}),
      ...(errorDetails ? { errorDetails } : {}),
    },
  );
}

/**
 * The application is about to leave: every run that has not reached its
 * terminal gets `interrupted` with the cause `app_exit` on its user row, so
 * the next start shows what happened to it. Frames keep applying until the
 * process is gone.
 */
export function closeRunningRunsForExit(): void {
  for (const session of sessions.values()) {
    if (session.terminal || session.closedOnExit || !session.userMessageId || session.shellAbortController.signal.aborted) continue;
    session.closedOnExit = true;
    useChatStore.getState().updateUserMessageRun(
      session.conversationId,
      session.userMessageId,
      { state: 'interrupted', interruptCause: 'app_exit' },
    );
  }
}

async function finalizePreDispatchInterruptedRun(
  conversationId: string,
  clientMessageId: string,
  runId: string,
  stage: 'params_build_aborted' | 'before_dispatch' | 'waiting_for_sidecar',
  runtimeStartedAt: number,
  signal: AbortSignal,
): Promise<AgentLoopDispatchResult> {
  useChatStore.getState().updateUserMessageRun(conversationId, clientMessageId, {
    state: 'interrupted',
    ...(signal.reason === 'app-quit' ? { interruptCause: 'app_exit' as const } : {}),
  });
  getAbortRegistry().clearAbortController(conversationId);
  getChatDelta().setConversationStatus(conversationId, 'idle');
  traceRuntimeEvent('renderer.agent_run_aborted', {
    runId,
    executionPath: 'sidecar',
    stage,
    outcome: 'aborted',
    durationMs: Date.now() - runtimeStartedAt,
  });
  try {
    await waitForConversationPersistence(conversationId);
  } finally {
    finishRuntimeRun(runId);
  }
  return { reason: 'aborted' };
}

type PreAcceptFailureKind = NonNullable<Message['runErrorKind']>;

/**
 * May THIS send spend the sidecar's one cold-start restart attempt (#549)?
 *
 * Only a human-initiated dispatch may. `startSidecar()` resets the crash-loop
 * breaker's window, so letting a timer-driven dispatcher (scheduler tick,
 * trigger, file watcher, IM inbound, team resume-after-restart) restart a dead
 * sidecar would re-arm that window on every tick and hide a real crash loop.
 * Every UI entry point stamps `initiatedBy: 'user'`; the headless dispatchers
 * stamp `'automation'` or nothing at all, and an unlabelled run is treated as
 * headless on purpose — a missing label must never widen authority.
 */
function mayRestartSidecarForSend(options: AgentLoopOptions | undefined): boolean {
  return options?.initiatedBy === 'user';
}

/**
 * #549 B: a run the sidecar never accepted ends here — visibly, retryably,
 * and without running anything in this renderer. The user's text stays in
 * the failed row (Retry / 新建对话 read it from there).
 *
 * If the turn carried images and the durable row is still the raw string
 * (params building failed before it could upgrade the row), the images are
 * folded into the SAME terminal revision, so `rebuildImageAttachments` can
 * reconstruct the attachments when the user retries.
 */
async function finalizePreAcceptFailure(params: {
  conversationId: string;
  clientMessageId: string;
  runId: string;
  runtimeStartedAt: number;
  kind: PreAcceptFailureKind;
  displayMessage: string;
  stage: 'sidecar_unavailable' | 'payload_too_large' | 'params_build_failed' | 'history_unavailable';
  errorType: string;
  /** Fixed vocabulary, never free text: which variant of the stage this is. */
  reason?: string;
  /** Present when the sidecar measured the ledger (`history_unavailable`): numbers only. */
  historyUnavailable?: HistoryUnavailableData;
  /** Present only once a RunSession exists; its own `finally` owns teardown. */
  session?: RunSession;
  userMessage?: string;
  images?: AgentLoopOptions['images'];
}): Promise<AgentLoopDispatchResult> {
  const { conversationId, clientMessageId, runId, session } = params;
  if (session) {
    session.dropFrames = true;
    session.terminalPublished = true;
  } else {
    getAbortRegistry().clearAbortController(conversationId);
  }
  const content = await preservedMultimodalContent(params);
  useChatStore.getState().updateUserMessageRun(conversationId, clientMessageId, {
    state: 'failed',
    error: params.displayMessage,
    errorKind: params.kind,
    ...(content ? { content } : {}),
  });
  getChatDelta().setConversationStatus(conversationId, 'idle');
  traceRuntimeEvent('renderer.agent_run_failed', {
    runId,
    clientMessageId,
    executionPath: 'sidecar',
    stage: params.stage,
    outcome: 'error',
    errorType: params.errorType,
    ...(params.reason ? { reason: params.reason } : {}),
    ...(params.historyUnavailable ? {
      ledgerWatermarkBytes: params.historyUnavailable.uptoBytes,
      ledgerFileBytes: params.historyUnavailable.fileBytes,
    } : {}),
    durationMs: Date.now() - params.runtimeStartedAt,
  });
  try {
    await waitForConversationPersistence(conversationId);
  } finally {
    // Only the session-less paths own the runtime-run handle here; once a
    // RunSession exists the dispatcher's own `finally` calls finishRuntimeRun,
    // and calling it twice for one run would be a lie in the trace.
    if (!session) finishRuntimeRun(runId);
  }
  return {
    reason: 'error',
    error: params.displayMessage,
    messageTaken: true,
    runErrorKind: params.kind,
    ...(params.kind === 'dispatch_failed' ? {} : { stopReason: params.kind }),
  };
}

/**
 * Rebuild the multimodal content for a failed row whose durable copy is still
 * the plain string. Best effort: if the attachments can no longer be read, the
 * row still has to end visibly failed, so the failure text wins over the images.
 */
async function preservedMultimodalContent(params: {
  conversationId: string;
  clientMessageId: string;
  userMessage?: string;
  images?: AgentLoopOptions['images'];
}): Promise<Message['content'] | undefined> {
  const { conversationId, clientMessageId, userMessage, images } = params;
  if (!images?.length || userMessage === undefined) return undefined;
  const persisted = getConversationReader()
    .getConversation(conversationId)
    ?.messages.find((message) => message.id === clientMessageId);
  if (typeof persisted?.content !== 'string') return undefined;
  try {
    return await buildUserMessageContent(conversationId, userMessage, images);
  } catch (error) {
    logger.warn('could not preserve attachments on a pre-accept failure row', {
      conversationId,
      clientMessageId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

async function settleRunPersistence(session: RunSession): Promise<void> {
  const extract = session.memoryExtractionRequested;
  session.memoryExtractionRequested = false;
  await (session.frameApplyTail ?? Promise.resolve());
  closeRunSteering(session);
  await waitForConversationPersistence(session.conversationId);
  if (extract && !session.abortRequested) {
    const { extractMemoriesFromConversation } = await import('../memdir/extractor');
    const current = getConversationReader().getConversation(session.conversationId);
    if (session.shellAbortController.signal.aborted || !current) return;
    const { workspacePath } = current;
    if (workspacePath !== null && (typeof workspacePath !== 'string' || !workspacePath.trim())) return;
    void extractMemoriesFromConversation(session.conversationId, workspacePath);
  }
}

/**
 * The run reads no more steering. Called once every frame the run will
 * deliver has been applied (the frame FIFO has drained and no later frame is
 * accepted), so a missing message is missing for good: the steering entries
 * this run took whose message never reached the conversation are put back,
 * and then every entry typed into this run, those included, becomes an entry
 * for after the task (`endSteeringRun`), which starts its own turn and never
 * joins a later run. A conversation deleted meanwhile gets nothing back: its
 * queue went with it. Idempotent: the taken list is cleared.
 */
function closeRunSteering(session: RunSession): void {
  const taken = session.steeringTaken;
  session.steeringTaken = undefined;
  const conversation = getConversationReader().getConversation(session.conversationId);
  if (taken?.length && conversation) {
    const present = new Set(conversation.messages.map((message) => message.id));
    const undelivered = taken.filter((item) => !present.has(steeredMessageId(item.id)));
    if (undelivered.length > 0) {
      logger.warn('steered input never reached the conversation; restoring it to the queue', {
        runId: session.runId,
        conversationId: session.conversationId,
        count: undelivered.length,
      });
      restoreSteeringInputs(session.conversationId, undelivered);
    }
  }
  if (session.runId) endSteeringRun(session.conversationId, session.runId);
}

/**
 * `skipErrorAppend` is for the case where the sidecar-hosted agent loop already
 * rendered the error text itself (agentLoop.ts's own catch branch appends the
 * display error and finishes streaming before returning a failed result).
 * Appending here again would render the same provider error twice in the
 * bubble. Everything else in the terminal contract still runs.
 */
async function finalizeFailedRun(
  session: RunSession,
  displayMessage: string,
  state: 'failed' | 'connection-failed' = 'failed',
  skipErrorAppend = false,
  errorDetails?: UpstreamErrorDetails,
): Promise<void> {
  if (session.failureFinalizationPromise) return session.failureFinalizationPromise;

  session.failureFinalizationPromise = (async () => {
    session.dropFrames = true;
    session.heldFinalStatus = undefined;
    updateSessionMessageState(session, state, displayMessage, errorDetails);
    await (session.frameApplyTail ?? Promise.resolve());
    closeRunSteering(session);
    try {
      const chatDelta = getChatDelta();
      if (!skipErrorAppend) {
        chatDelta.appendText(session.conversationId, `\n\n**Error:** ${displayMessage}`);
      }
      chatDelta.finishStreaming(session.conversationId);
      chatDelta.setAgentStatus(session.conversationId, 'idle');
      chatDelta.setConversationStatus(session.conversationId, 'error');
    } catch (cleanupErr) {
      logger.warn('terminal UI finalization failed', {
        conversationId: session.conversationId,
        error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
      });
    }
    // A replacement may start only after every conversation-wide mutation
    // above is complete. The remaining durability wait is run-owned teardown.
    session.terminalPublished = true;
    // Both the user lifecycle row and the finalized assistant/error state are
    // part of the terminal contract. Never report a failed run as settled
    // while either write is still pending or has failed.
    await waitForConversationPersistence(session.conversationId);
  })();

  return session.failureFinalizationPromise;
}

/**
 * Shell-owned, idempotent abort terminal. It is intentionally ordered after
 * all frames accepted before the sidecar ACK (or before the watchdog fires),
 * then closes the frame gate before mutating the real stores. This restores
 * the Tauri-era guarantee that Stop always reaches a visible terminal state
 * even when the model reader or sidecar cleanup never settles.
 */
async function finalizeAbortedRun(session: RunSession, source: 'ack' | 'watchdog' | 'run-terminal'): Promise<void> {
  if (session.abortFinalizationPromise) return session.abortFinalizationPromise;

  session.abortFinalizationPromise = (async () => {
    try {
      session.dropFrames = true;
      session.heldFinalStatus = undefined;
      updateSessionMessageState(session, 'interrupted');
      if (session.abortWatchdog) {
        clearTimeout(session.abortWatchdog);
        session.abortWatchdog = undefined;
      }

      // Persist the turn-level Computer Use stop before any process-bound
      // cleanup. The normal end-task call in run.finally releases leases, but
      // must never make this same stopped run executable after a helper,
      // renderer, or sidecar restart.
      try {
        const { stopComputerUseTurn } = await import('../tools/definitions/computerTools');
        await stopComputerUseTurn(
          session.conversationId,
          session.runId ?? session.loopId,
          typeof session.shellAbortController.signal.reason === 'string'
            ? session.shellAbortController.signal.reason
            : `agent-abort-${source}`,
        );
      } catch (error) {
        logger.warn('Computer Use turn-stop marker failed; abort continues', {
          runId: session.runId ?? session.loopId,
          conversationId: session.conversationId,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      await (session.frameApplyTail ?? Promise.resolve());
      // Before the queue is paused below, so a restored entry is paused with it.
      closeRunSteering(session);

      // Permission dialogs live in the shell and must not survive a force-stop.
      drainConfirmationQueue();
      drainFilePermissionQueue();
      drainWorkspaceRequest();
      drainUserQuestions();

      if (getConversationReader().getConversation(session.conversationId)) {
        const chatDelta = getChatDelta();

      // Drop an untouched streaming placeholder before cancelStreaming, so
      // Stop-before-first-token cannot leave a blank assistant bubble.
      const conversation = getConversationReader().getConversation(session.conversationId);
      const streamingAssistant = conversation
        ? [...conversation.messages].reverse().find((message) => message.role === 'assistant' && message.isStreaming)
        : undefined;
      try {
        if (streamingAssistant) {
          const text = typeof streamingAssistant.content === 'string'
            ? streamingAssistant.content
            : streamingAssistant.content
                .filter((part) => part.type === 'text')
                .map((part) => (part as { type: 'text'; text: string }).text)
                .join('');
          const isGhost = text.trim().length === 0
            && !(streamingAssistant.toolCalls?.length)
            && !(streamingAssistant.toolCallsForContext?.length)
            && !streamingAssistant.thinking;
          if (isGhost) {
            // deleteMessagesFrom (plan stage 3) always persists, and its
            // appendTruncateEvent skip guard already tells a never-durable
            // ghost from one with a physical row to cut — no separate
            // isMessageWrittenToDisk check needed here anymore.
            // Tail guard (defense-in-depth, review finding #2): only cut when
            // the ghost really is the conversation tail — a stale isStreaming
            // flag on an earlier message must not truncate real turns.
            if (conversation?.messages.at(-1)?.id === streamingAssistant.id) {
              chatDelta.deleteMessagesFrom(session.conversationId, streamingAssistant.id);
            }
          }
        }
      } catch (err) {
        logger.warn('abort ghost cleanup failed; continuing terminal finalization', {
          runId: session.runId,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // Preserve staged user follow-ups as paused queue chips. They must not
      // become transcript turns owned by this aborted run or execute until the
      // user explicitly resumes. Internal wake-ups can be discarded.
      try {
        pauseUserInputQueue(session.conversationId);
        drainSystemQueuedInputs(session.conversationId);
      } catch (err) {
        logger.warn('abort queued-input cleanup failed; continuing terminal finalization', {
          runId: session.runId,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      chatDelta.cancelStreaming(session.conversationId, { fromSidecarFrame: true });
      chatDelta.deactivateSkills(session.conversationId);
      chatDelta.setAgentStatus(session.conversationId, 'idle');
      chatDelta.setConversationStatus(session.conversationId, 'idle');
      getExecutionPort().cancelExecution(session.loopId);

        // All conversation-wide cleanup is now finished. A new run may start
        // while only this old run's durability/resource teardown remains.
        session.terminalPublished = true;
        await waitForConversationPersistence(session.conversationId);
      }
    } finally {
      // These are best-effort shell resources; a force-finalized sidecar run
      // can no longer be trusted to send its normal cleanup notifications.
      clearSkillHooksByLoop(session.loopId);
      void import('../capabilityPlugins/setupBridge')
        .then(({ drainCapabilitySetupRequests }) => drainCapabilitySetupRequests(session.loopId))
        .catch(() => {});
      void import('../session/checkpoint')
        .then(({ clearCheckpointForLoop }) => clearCheckpointForLoop(session.conversationId, session.loopId))
        .catch(() => {});
      void import('../tools/definitions/computerTools')
        .then(({ closeAxSession }) => closeAxSession(session.conversationId, session.loopId))
        .catch(() => {});

      // Reject only this run's never-ending RPC. This must happen even when
      // the durability barrier fails, while that persistence error still
      // propagates to the caller instead of being disguised as a settled run.
      // Scoped authority stays alive through `resourceSettlement` in the
      // dispatcher's finally block; it does not require an immortal transport.
      if (!session.transportAbortController?.signal.aborted) {
        const error = new Error(`agent.run transport closed after abort ${source}`);
        error.name = 'AbortError';
        session.transportAbortController?.abort(error);
      }
    }
  })().catch((err: unknown) => {
    logger.warn('abort finalization failed', {
      runId: session.runId,
      conversationId: session.conversationId,
      source,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  });

  return session.abortFinalizationPromise;
}

function requestSidecarRunAbort(session: RunSession): Promise<void> {
  if (session.abortRequestPromise) return session.abortRequestPromise;
  session.abortRequested = true;
  // A stopping run takes nothing more (`handleTakeSteering`): what is typed
  // from now on, and what was typed and not taken, waits for after the task.
  if (session.runId) endSteeringRun(session.conversationId, session.runId);
  markRuntimeRunStage(session.runId ?? session.loopId, 'abort_requested');
  traceRuntimeEvent('renderer.agent_abort_requested', {
    runId: session.runId ?? session.loopId,
    method: 'agent.abort',
    stage: 'abort_requested',
    reason: typeof session.shellAbortController.signal.reason === 'string'
      ? session.shellAbortController.signal.reason
      : session.shellAbortController.signal.reason instanceof Error
        ? session.shellAbortController.signal.reason.name
        : 'unspecified',
  });
  session.abortWatchdog = setTimeout(() => {
    traceRuntimeEvent('renderer.agent_abort_watchdog_fired', {
      runId: session.runId ?? session.loopId,
      method: 'agent.abort',
      stage: 'force_finalize',
      outcome: 'stalled',
    });
    void finalizeAbortedRun(session, 'watchdog').catch(() => undefined);
  }, AGENT_ABORT_FORCE_FINALIZE_MS);

  session.abortRequestPromise = sidecarRequest(
    'agent.abort',
    { runId: session.runId },
    AGENT_ABORT_ACK_TIMEOUT_MS,
  ).then(async () => {
    traceRuntimeEvent('renderer.agent_abort_ack_received', {
      runId: session.runId ?? session.loopId,
      method: 'agent.abort',
      stage: 'ack_received',
      outcome: 'success',
    });
    await finalizeAbortedRun(session, 'ack');
  }).catch((err: unknown) => {
    // A pre-ACK timeout is not terminal: the sidecar may have received and
    // acted on the request. The watchdog owns deterministic local cleanup.
    logger.warn('agent.abort ACK unavailable; waiting for force-finalize watchdog', {
      runId: session.runId,
      conversationId: session.conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
    traceRuntimeEvent('renderer.agent_abort_ack_timeout', {
      runId: session.runId ?? session.loopId,
      method: 'agent.abort',
      stage: 'waiting_for_watchdog',
      outcome: 'stalled',
      errorType: runtimeErrorType(err),
    });
  });
  return session.abortRequestPromise;
}

/** The four permissionBridge drain functions, addressable by `approval.drain`'s `kind`. The queues themselves are global (not per-run/per-loop — see permissionBridge.ts), so `runId` in the params is informational only; the drain always executes for the named kind(s) regardless of whether that runId is still a known session. */
const DRAIN_BY_KIND: Record<'command' | 'file-permission' | 'workspace' | 'user-question', () => void> = {
  command: drainConfirmationQueue,
  'file-permission': drainFilePermissionQueue,
  workspace: drainWorkspaceRequest,
  'user-question': drainUserQuestions,
};

/** `approval.drain` (NOTIFICATION) → {runId, kind} → the corresponding permissionBridge drain function(s). `kind: 'all'` drains every queue (used on abort, matching the shell's own today-discipline of clearing every pending dialog). Unknown kind → warn + drop. */
function handleApprovalDrain(rawParams: unknown): void {
  const params = rawParams as { runId?: unknown; kind?: unknown } | null;
  if (!params || typeof params.kind !== 'string') return;
  if (params.kind === 'all') {
    for (const drain of Object.values(DRAIN_BY_KIND)) drain();
    return;
  }
  const drain = DRAIN_BY_KIND[params.kind as keyof typeof DRAIN_BY_KIND];
  if (!drain) {
    logger.warn('approval.drain: unknown kind, dropping', { kind: params.kind });
    return;
  }
  drain();
}

/**
 * `plan.clear` (NOTIFICATION) → {runId, conversationId} → clearPlanMode(conversationId).
 *
 * `clearPlanMode` fires `onPlanModeChange` synchronously — in 3b-3, that
 * subscriber pushes `state.planMode` BACK to the sidecar (see
 * `installPushEmitters` below). That echo is harmless: the sidecar's own
 * plan-mode mirror application is idempotent (setting an already-cleared
 * conversation to cleared again is a no-op), so this handler does NOT
 * special-case the echo — documented here rather than added as bookkeeping
 * that would only exist to suppress a harmless round trip.
 */
function handlePlanClear(rawParams: unknown): void {
  const params = rawParams as { conversationId?: unknown } | null;
  if (!params || typeof params.conversationId !== 'string') return;
  // The sidecar's entry reset must not remove the shell's strict-team gate.
  const session = findJoinableRunSessionForConversation(params.conversationId);
  if (session?.teamSnapshot?.teamRequirePlanApproval && session.interactionMode !== 'background') return;
  clearPlanMode(params.conversationId);
}

/** The three CapsPort record* methods, addressable by `caps.record`'s `field`. */
const CAPS_RECORD_BY_FIELD: Record<string, (providerId: string, modelId: string, value: unknown, probe: unknown) => void> = {
  maxOutputTokens: (providerId, modelId, value) => getCapsPort().recordMaxOutputTokens(providerId, modelId, value as number),
  contextWindow: (providerId, modelId, value, probe) =>
    getCapsPort().recordContextWindow(providerId, modelId, value as number, probe as number | undefined),
  reasoningObserved: (providerId, modelId) => getCapsPort().recordReasoningObserved(providerId, modelId),
};

/** `caps.record` (NOTIFICATION) → {providerId, modelId, field, value, probe?} → getCapsPort().record*. Unknown field → warn + drop. */
function handleCapsRecord(rawParams: unknown): void {
  const params = rawParams as { providerId?: unknown; modelId?: unknown; field?: unknown; value?: unknown; probe?: unknown } | null;
  if (!params || typeof params.providerId !== 'string' || typeof params.modelId !== 'string' || typeof params.field !== 'string') return;
  const record = CAPS_RECORD_BY_FIELD[params.field];
  if (!record) {
    logger.warn('caps.record: unknown field, dropping', { field: params.field });
    return;
  }
  record(params.providerId, params.modelId, params.value, params.probe);
}

/** `shell.notifyTask` (NOTIFICATION) → {kind, title, conversationId} → notifyTaskCompleted/notifyTaskError. Unknown kind → warn + drop. */
function handleShellNotifyTask(rawParams: unknown): void {
  const params = rawParams as { kind?: unknown; title?: unknown; conversationId?: unknown } | null;
  if (!params || typeof params.title !== 'string') return;
  const conversationId = typeof params.conversationId === 'string' ? params.conversationId : undefined;
  if (params.kind === 'completed') {
    void notifyTaskCompleted(params.title, conversationId);
  } else if (params.kind === 'error') {
    void notifyTaskError(params.title, conversationId);
  } else {
    logger.warn('shell.notifyTask: unknown kind, dropping', { kind: params.kind });
  }
}

/**
 * `shell.sandboxBlocked` (NOTIFICATION) — P1-3d-5 slice 2a. Sidecar-side
 * twin: `sidecar/src/shims/sandboxRecoveryRun.ts`'s `showSandboxBlockedToast`,
 * called by a locally-executed `run_command` (LIVE since slice 2b registered
 * it in `localTools/index.ts`) when its stderr contains `[sandbox-blocked]`,
 * mirroring the real `commandTools.ts`'s own guard exactly.
 *
 * Calls the REAL `showSandboxBlockedToast` (`core/sandbox/recovery.ts`,
 * unmoved) — the exact same function a shell-executed `run_command` calls
 * directly — so a locally-executed sandboxed command shows the identical
 * "authorize this directory" recovery toast regardless of which path ran it.
 * Fire-and-forget, matching `handleShellNotifyTask` above: no response is
 * awaited on either side.
 */
function handleShellSandboxBlocked(rawParams: unknown): void {
  const params = rawParams as { command?: unknown } | null;
  if (!params || typeof params.command !== 'string') return;
  showSandboxBlockedToast(params.command);
}

/** The 7 computerUseStatus/builtins actions `cu.setState` may address — explicit allowlist so a malformed/hostile frame can't call arbitrary functions. `isSessionWindowHidden` (a READ) is deliberately NOT here — see P1-3B-2-REPORT.md's escalation on this. */
const CU_SET_STATE_ACTIONS: Record<string, (...args: unknown[]) => void> = {
  setComputerUseBatchMode: (...args) => setComputerUseBatchMode(args[0] as boolean),
  setSkipAutoScreenshot: (...args) => setSkipAutoScreenshot(args[0] as boolean),
  setComputerUseActive: (...args) => setComputerUseActive(args[0] as boolean, args[1] as string | undefined),
  setCurrentAction: (...args) => setCurrentAction(args[0] as string | null),
  incrementComputerUseStep: (...args) => incrementComputerUseStep(args[0] as string | undefined),
  pauseComputerUseStatus: () => pauseComputerUseStatus(),
  setSessionWindowHidden: (...args) => setSessionWindowHidden(args[0] as boolean),
};

/** `cu.setState` (NOTIFICATION) → {action, args} → the allowlisted computer-use status setter. Unknown action → warn + drop (fail-closed, matches native.invoke's discipline). */
function handleCuSetState(rawParams: unknown): void {
  const params = rawParams as { action?: unknown; args?: unknown } | null;
  if (!params || typeof params.action !== 'string') return;
  const fn = CU_SET_STATE_ACTIONS[params.action];
  if (!fn) {
    logger.warn('cu.setState: unknown action, dropping', { action: params.action });
    return;
  }
  fn(...((Array.isArray(params.args) ? params.args : []) as unknown[]));
}

/**
 * `native.invoke` (REQUEST) → {runId, cmd, args} → the real Tauri
 * `invoke(cmd, args)`, ALLOWLISTED and retained by that run's resource owner.
 *
 * Allowlist = the Computer Use window-orchestration commands
 * (`toolExecutor.ts:300/304/310/316`) + `run_shell_command`
 * (`src/core/skill/preprocessor.ts`'s inline-command execution — the ONE
 * `invoke` call that file makes, verified by reading it; `abort_command`
 * (task-scoped cancellation for sidecar-local commands); see
 * P1-3B-2-REPORT.md's inventory), project preparation, memory path checks,
 * the foreground extraction request and the two
 * cleanup-only Computer Use commands used when a sidecar-owned agent loop
 * terminates. The model cannot call `native.invoke`; these entries only let
 * trusted bundled lifecycle code release its own AX session and task lease.
 * Not listed →
 * fail-closed `SidecarRequestError`, never silently forwarded.
 */
const NATIVE_INVOKE_ALLOWLIST: ReadonlySet<string> = new Set([
  'show_screen_border',
  'get_active_window',
  'window_hide',
  'activate_app',
  'run_shell_command',
  'abort_command',
  'atomic_write_text',
  'project_prepare',
  'memory_check',
  'memory_epoch',
  'memory_read',
  'memory_extract',
  'ax_close_session',
  'computer_use_end_task',
  'computer_use_stop_turn',
  // P1-3d-5 slice 3: delete_file runs locally in the sidecar and reverses its
  // OS-Trash move here. Safe to allowlist — move_to_trash is recoverable (lands
  // in Finder Trash, never a permanent delete), delete_file's write-path approval
  // still runs shell-side via approval.check, and its catastrophic-target
  // hard-block (root/home) runs in the tool's own execute() before this call.
  'move_to_trash',
]);

/**
 * `run_argv_command` runs any program, so it is not on the allowlist; the one
 * form the sidecar may send is read_file's document probe rendering an
 * Office file's pictures (the fixed probe program on the platform's Python,
 * reading the file it is given and printing JSON), so that the rest of the
 * read, unzipping and spreadsheet parsing, runs in the sidecar and not on this
 * thread. See `documentProbe.ts`: `isDocumentProbeCommand`, `SIDECAR_PROBE_OPERATIONS`.
 */
function isSidecarDocumentProbe(cmd: string, args: unknown): boolean {
  return cmd === 'run_argv_command'
    && !requiresHostFileExecution(TOOL_NAMES.READ_FILE)
    && isDocumentProbeCommand(args, SIDECAR_PROBE_OPERATIONS);
}

async function handleNativeInvoke(rawParams: unknown): Promise<unknown> {
  const params = rawParams as { runId?: unknown; cmd?: unknown; args?: unknown } | null;
  if (!params || typeof params.runId !== 'string' || typeof params.cmd !== 'string') {
    throw new SidecarRequestError(-32602, 'Invalid native.invoke params: runId and cmd must be strings');
  }
  if (!NATIVE_INVOKE_ALLOWLIST.has(params.cmd) && !isSidecarDocumentProbe(params.cmd, params.args)) {
    throw new SidecarRequestError(-32601, `native.invoke: "${params.cmd}" is not allowlisted`);
  }
  if (params.cmd === 'project_prepare' && (!params.args || typeof params.args !== 'object'
    || !('workspacePath' in params.args) || typeof params.args.workspacePath !== 'string'
    || Object.keys(params.args).length !== 1)) {
    throw new SidecarRequestError(-32602, 'Invalid project preparation request');
  }
  const runId = params.runId;
  const owner = getRunResourceSettlement(runId);
  if (!owner) {
    throw new SidecarRequestError(-32000, `Unknown runId for native.invoke: ${params.runId}`);
  }
  const cleanupAfterAbort = params.cmd === 'abort_command'
    || params.cmd === 'ax_close_session'
    || params.cmd === 'computer_use_end_task';
  const assertMayStart = (): void => {
    if (params.cmd === 'move_to_trash' && requiresHostFileExecution(TOOL_NAMES.DELETE_FILE)) {
      throw new SidecarRequestError(-32000, 'File deletion requires host-owned tool execution');
    }
    if (owner.signal?.aborted && !cleanupAfterAbort) {
      throw new SidecarRequestError(-32000, `Run is stopping; native.invoke denied: ${params.cmd}`);
    }
  };
  return owner.run(async () => {
    // Fence immediately before the native side effect — there is no await
    // between this check and invoke(), so Stop cannot win in between.
    assertMayStart();
    if (params.cmd === 'memory_epoch') return invoke('memory_epoch', { forModel: true });
    if (params.cmd === 'memory_read') {
      const session = getRunSession(runId);
      if (!params.args || typeof params.args !== 'object' || !('filePath' in params.args)
        || typeof params.args.filePath !== 'string') {
        throw new SidecarRequestError(-32602, 'Invalid memory read');
      }
      const current = session && getConversationReader().getConversation(session.conversationId);
      const restrictTo = session
        ? (current ? current.workspacePath : session.options.workspacePathSnapshot)
        : getSubagentMemoryWorkspace(runId);
      if (!session && restrictTo === undefined) throw new SidecarRequestError(-32602, 'Unknown memory owner');
      return invoke('memory_read', { filePath: params.args.filePath, restrictTo: restrictTo ?? null });
    }
    if (params.cmd === 'memory_extract') {
      const session = getRunSession(runId);
      if (session?.interactionMode !== 'foreground' || params.args !== undefined) {
        throw new SidecarRequestError(-32602, 'Invalid memory extraction request');
      }
      // The final assistant frame and its ledger write must settle before extraction.
      session.memoryExtractionRequested = true;
      return;
    }
    if (params.cmd === 'project_prepare') {
      await prepareProject((params.args as { workspacePath: string }).workspacePath);
      return;
    }
    return invoke(params.cmd as string, params.args as Record<string, unknown> | undefined);
  });
}

/** `tool.list` (REQUEST) → the same wire-safe tool projection P1-3a's subagent.run params use, reused via subagentRunner.ts's exported `toSerializableTool`. Unlike 3a's static per-run snapshot, this is a LIVE request — the design doc's §1 finding 7 (mcpChanged mid-loop tool-table refresh) means the sidecar must re-request rather than cache. */
async function handleToolList(): Promise<unknown> {
  return getToolInvoker().getAllTools().map(toSerializableTool);
}

/**
 * `workspace.authorizedWritablePaths` (REQUEST) — P1-3d-5 slice 2a. Sidecar-
 * side twin: `sidecar/src/shims/authorizedPathsReaderRun.ts`. Answers "what
 * paths has the user authorized for write access?" for a locally-executed
 * `run_command` (once slice 2b registers it in `localTools/index.ts`) —
 * `pathSafety.ts`'s authorization maps are shell-only state (populated by
 * `authorizeWorkspace()` / `scopedAuthorizeWorkspace()`), so this is the same
 * real `getAuthorizedWritablePaths()` the in-process `AuthorizedPathsReader`
 * default wraps — single source of truth, no duplicated logic. The request
 * includes a runId and the shell resolves the session-owned scope; unknown
 * runs fail closed rather than falling back to global writable paths.
 */
async function handleWorkspaceAuthorizedPaths(rawParams: unknown): Promise<unknown> {
  const params = rawParams as { runId?: unknown } | null;
  if (!params || typeof params.runId !== 'string') {
    throw new SidecarRequestError(-32602, 'Invalid workspace.authorizedWritablePaths params: runId must be a string');
  }
  const session = sessions.get(params.runId);
  if (!session) {
    throw new SidecarRequestError(-32000, `Unknown agent-loop runId: ${params.runId}`);
  }
  return getAuthorizedWritablePaths(session.options.authorizationScopeId);
}

function trustedTeamContext(conversationId: string): Pick<ToolExecutionContext, 'teamRoster' | 'teamRequirePlanApproval'> {
  const teamId = getConversationReader().getConversation(conversationId)?.teamId;
  return captureTeamExecutionSnapshot(teamId, resolveTeamRouteContext(teamId));
}

/**
 * The run's consecutive browser-denial guard (see browserDenialTracker.ts).
 * On the threshold: record the cause, append the closing assistant message
 * (BEFORE the abort, so it lands after the interrupted turn's bubble and the
 * abort finalizer's ghost cleanup — which only cuts a blank streaming tail —
 * leaves it alone), then abort through the SAME controller the Stop button
 * uses, so every downstream fence (sidecar abort, frame drop, dialog drain,
 * `assertRunNotStopping` on the next tool.invoke) fires exactly as for Stop.
 */
/**
 * Refusal streaks of team tasks. Every run the confirmation strip starts
 * continues its task, so the runs share one streak; a new task retires the
 * previous one's entry (see where `beginTask` is called).
 */
const browserDenialStreaksByTask = new Map<string, BrowserDenialStreak>();

function browserDenialStreakFor(session: RunSession): BrowserDenialStreak | undefined {
  const taskId = session.teamSnapshot?.teamRoster ? taskIdFor(session.conversationId) : undefined;
  if (!taskId) return undefined;
  let streak = browserDenialStreaksByTask.get(taskId);
  if (!streak) {
    streak = createBrowserDenialStreak();
    browserDenialStreaksByTask.set(taskId, streak);
  }
  return streak;
}

/**
 * The user allowed a request on the confirmation strip. In a team task every
 * request still waiting there already counted as a refusal, so an allowance
 * is the same answer a dialog "allow" gives: the streak starts over.
 */
export function forgiveTeamBrowserDenials(conversationId: string): void {
  const taskId = taskIdFor(conversationId);
  const streak = taskId ? browserDenialStreaksByTask.get(taskId) : undefined;
  if (!streak) return;
  streak.consecutiveDenials = 0;
  streak.streakHasScripting = false;
}

function browserDenialsForSession(session: RunSession): BrowserDenialTracker {
  session.browserDenials ??= createBrowserDenialTracker(() => {
    session.abortCause = BROWSER_DENIAL_ABORT_CAUSE;
    if (useChatStore.getState().conversations[session.conversationId]) {
      getChatDelta().addMessage(session.conversationId, {
        id: `msg-${generateRunId()}`,
        role: 'assistant',
        content: getI18n().chat.browserDeniedAbort,
        timestamp: Date.now(),
        loopId: session.loopId,
      });
    }
    logger.info('agent run stopped after consecutive browser denials', {
      runId: session.runId,
      conversationId: session.conversationId,
    });
    session.shellAbortController.abort(new Error('Run stopped after consecutive browser denials'));
  }, undefined, browserDenialStreakFor(session));
  return session.browserDenials;
}

/** `{ reason: 'aborted' }` plus the run's own abort cause, when it has one. */
function abortedResultForSession(session: RunSession): AgentLoopDispatchResult {
  return {
    reason: 'aborted',
    ...(session.abortCause ? { abortCause: session.abortCause } : {}),
  };
}

/**
 * 本轮给模型的工具名只由 sidecar 里的运行时写入，线路上是字符串数组。
 * 类型不对说明两端不一致，就地报错。
 */
function assertWireOfferedToolNames(incoming: ToolExecutionContext | undefined): void {
  const names: unknown = incoming?.offeredToolNames;
  if (names === undefined) return;
  if (!Array.isArray(names) || !names.every((name) => typeof name === 'string')) {
    throw new SidecarRequestError(-32602, 'Invalid tool context: offeredToolNames must be an array of strings');
  }
}

const COMPUTER_USE_TIERS: ReadonlySet<unknown> = new Set<ComputerUseModelTier>(['full', 'structured', 'unsupported', 'unknown']);

/**
 * 电脑操控档位与能否看图同样只由 sidecar 里的运行时写入（agentLoop 按入口模型算出）。
 * 工具说明、截图与坐标动作都按它们取舍，值不在约定范围内说明两端不一致，就地报错。
 */
function assertWireModelCapabilities(incoming: ToolExecutionContext | undefined): void {
  const tier: unknown = incoming?.computerUseTier;
  if (tier !== undefined && !COMPUTER_USE_TIERS.has(tier)) {
    throw new SidecarRequestError(-32602, 'Invalid tool context: computerUseTier must be one of full, structured, unsupported, unknown');
  }
  const vision: unknown = incoming?.supportsVision;
  if (vision !== undefined && typeof vision !== 'boolean') {
    throw new SidecarRequestError(-32602, 'Invalid tool context: supportsVision must be a boolean');
  }
}

function contextForSession(
  session: RunSession,
  incoming: ToolExecutionContext | undefined,
): ToolExecutionContext {
  assertWireOfferedToolNames(incoming);
  assertWireModelCapabilities(incoming);
  const browserDenials = browserDenialsForSession(session);
  const trustedContext: ToolExecutionContext = {
    ...incoming,
    operationOwner: session.options.operationOwner,
    files: undefined,
    conversationId: session.conversationId,
    loopId: session.loopId,
    authorizationScopeId: session.options.authorizationScopeId,
    interactionMode: session.interactionMode,
    // Security boundary: run initiator decides whether a dialog may be
    // offered, so it is shell-owned like `interactionMode`.
    initiatedBy: session.options.initiatedBy,
    // Narrow seam only — the gate may say "denied"/"allowed", nothing else.
    reportBrowserDenial: (kind) => browserDenials.reportDenial(kind),
    reportBrowserAllow: (consent) => browserDenials.reportAllow(consent),
    // Security boundary: the shell session owns the ceiling. Never trust a
    // sidecar-provided context to omit or widen it.
    runPermissionCeiling: session.options.runPermissionCeiling,
    // Security boundary: the team task keys the hand-off bounds and the
    // refusal streak, so it is shell-owned like the run identity above.
    teamTaskId: session.teamSnapshot?.teamRoster ? taskIdFor(session.conversationId) : undefined,
    // Security boundary: outbound identity is authority-bearing. A sidecar may
    // describe a tool call, but it may not choose a different IM recipient or
    // manufacture one for a non-IM run.
    imReplyTarget: session.options.imReplyTarget
      ? { ...session.options.imReplyTarget }
      : undefined,
    // Security boundary: whether the IM sender is in the channel's allowlist
    // decides whether `recall` opens the owner's past conversations. It is
    // read from the shell session's IM context, never from the sidecar's copy.
    imSenderInAllowlist: imSenderInAllowlistOf(session.options.imContext),
    // Security boundary: run identity decides WHOSE browser tabs a call may
    // list, drive and reclaim (N6 keys tab ownership on
    // {conversationId, runKey}), so it is shell-owned like everything above.
    // This session IS the conversation's own loop, so the shell's answer is
    // "no subagent run" — the host reads that as the `main` pool.
    //
    // It also has to be stated rather than left to `...incoming`, because a
    // subagent nested inside the SIDECAR's loop (the `@agent` direct-delegation
    // path: agentLoop.ts → shims/subagentRunnerRun.ts → scopeSubagentLoopProgress
    // stamps its own `sar-*` → subagentLoop's tool context → toWireToolContext,
    // a denylist that passes it through) reaches the shell on THIS main-loop
    // runId. Letting that id survive would mint a pool owned by a run the shell
    // has no session for: `runSubagent`'s per-run release never runs on that
    // path, so nothing would free those tabs at run end. Folding them into
    // `main` puts them back where the conversation delete cascade reaps them
    // and the parent can see them.
    agentRunId: undefined,
    fileReadRunId: typeof incoming?.agentRunId === 'string' ? incoming.agentRunId : undefined,
    agentName: session.options.directDelegateAgentName,
    teamApprovalDispatch: undefined,
    ...(Object.prototype.hasOwnProperty.call(session.options, 'workspacePathSnapshot')
      ? { workspacePath: session.options.workspacePathSnapshot ?? null }
      : {}),
    abortSignal: session.shellAbortController.signal,
    // Security boundary: the team roster restricts whom the leader may
    // dispatch to. Frozen at run entry; neither a wire omission nor a later
    // registry refresh/archive can broaden this roster.
    ...session.teamSnapshot,
  };
  return attachTrustedSkillCommandApproval(trustedContext, {
    commandConfirmCallback: session.options.requestCommandConfirmation ?? requestCommandConfirmation,
    filePermissionCallback: session.options.requestFilePermission ?? requestFilePermission,
  });
}

function findTrustedToolCall(
  conversation: Conversation | undefined,
  assistantMessageId: string | undefined,
  toolCallId: string | undefined,
  toolName: string,
): boolean {
  if (!conversation || !assistantMessageId || !toolCallId) return false;
  if (!Array.isArray(conversation.messages)) return false;
  const message = conversation.messages.find((msg) => msg.id === assistantMessageId);
  if (!message || message.role !== 'assistant' || !Array.isArray(message.toolCalls)) return false;
  const toolCall = message.toolCalls.find((tc) => tc.id === toolCallId);
  return !!toolCall && toolCall.name === toolName && toolCall.isExecuting === true;
}

function normalizeTrustedToolMetadata(
  next: ToolExecutionMetadata,
  expected: { conversationId: string; assistantMessageId?: string; batchToolCallId: string },
): ToolExecutionMetadata | undefined {
  const metadata: ToolExecutionMetadata = { ...next };
  if (next.batchTerminalSummary !== undefined) {
    const summary = normalizeBatchTerminalSummary(next.batchTerminalSummary, expected);
    if (!summary) {
      delete metadata.batchTerminalSummary;
    } else {
      metadata.batchTerminalSummary = summary;
    }
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

/**
 * `tool.invoke` (REQUEST) for a MAIN-LOOP run — the main-loop twin of
 * subagentRunner.ts's `handleToolInvoke`. Registered as a named source with
 * `toolInvokeRouter.ts`'s shared registrar (NEVER directly via
 * `onSidecarRequest` — `onSidecarRequest` allows exactly one handler per
 * method, and subagentRunner.ts also needs `tool.invoke` for SUBAGENT runs;
 * see toolInvokeRouter.ts's doc for the full "why" and the collision this
 * avoids). Executes via the REAL in-process `ToolInvoker` (registry.ts,
 * unmoved — pathSafety/permissions/approvals all run here exactly as they
 * do for an in-process main-loop run), threading the session's confirm/
 * file-permission callbacks (same default-fallback resolution
 * `installShellLoopContext` uses, kept in sync deliberately).
 *
 * `toolCallToStepId` is deliberately NOT populated from the wire here — the
 * sidecar's `tool.invoke` request carries no explicit toolCallId→stepId
 * mapping. The consumers (`delegate_to_agent` / `run_agent_batch`) resolve
 * their step on the REAL shell-side ExecutionPort by `context.toolCallId`
 * (the `addStep` frame carries the step's toolCallId). That step is NOT
 * guaranteed to be visible when this handler runs: frames are flushed before
 * the request on the sidecar side, but the shell applies them in order behind
 * awaited ledger writes (frameApplier.ts), so the lookup is lazy and member
 * progress is queued until it resolves (delegateProgressRecorder.ts,
 * 2026-09-16).
 *
 * P1-3c-2 (design doc §3 change 3 / P1-3C-SCOUT-REPORT.md §5 "secondary
 * finding"): also refuses to execute when the run's `conversationId` no
 * longer has a record in `useChatStore` — i.e. the user deleted the
 * conversation. `deleteConversation` (chatStore.ts) aborts the shared
 * controller BEFORE erasing the record, but that abort is a fire-and-forget
 * cross-process notification (`agent.abort`) — there's a real window where
 * the sidecar dispatches (or already dispatched) another `tool.invoke` for
 * a conversation the shell has since deleted, before the abort lands there.
 * This is the shell-side backstop for that window: even if a real-effect
 * tool call (e.g. `write_file`) arrives after deletion, it's refused here
 * rather than executed against a conversation nobody can see anymore.
 */
function assertRunNotStopping(session: RunSession, runId: string): void {
  if (
    sessions.get(runId) !== session
    || session.abortRequested
    || session.shellAbortController.signal.aborted
    || session.options.operationOwner?.isCurrent() === false
  ) {
    throw new SidecarRequestError(-32000, `Agent-loop run is stopping: ${runId}`);
  }
}

async function handleDirectDelegateAdmission(raw: unknown): Promise<{ allowed: true }> {
  const runId = (raw as { runId?: unknown } | null)?.runId;
  const session = typeof runId === 'string' ? sessions.get(runId) : undefined;
  if (!session || typeof runId !== 'string') throw new SidecarRequestError(-32000, 'Unknown direct delegate run');
  assertRunNotStopping(session, runId);
  if (!useChatStore.getState().conversations[session.conversationId] || !session.options.directDelegateAgentName) {
    throw new SidecarRequestError(-32000, 'No active direct delegate for this run');
  }
  const owner = session.options.directDelegatePluginKey;
  if (owner === null) throw new SidecarRequestError(-32000, 'Conflicting plugin ownership');
  if (owner !== undefined) assertPluginEnabled(owner);
  if (session.options.directDelegateAgent) assertPluginAgentEnabled(session.options.directDelegateAgent);
  return { allowed: true };
}

async function handleMainLoopToolInvoke(rawParams: unknown): Promise<unknown> {
  const params = rawParams as {
    runId?: unknown;
    toolName?: unknown;
    input?: unknown;
    context?: unknown;
  } | null;

  if (!params || typeof params.runId !== 'string' || typeof params.toolName !== 'string') {
    throw new SidecarRequestError(-32602, 'Invalid tool.invoke params: runId and toolName must be strings');
  }
  const { runId, toolName } = params;
  const session = sessions.get(runId);
  if (!session) {
    throw new SidecarRequestError(-32000, `Unknown agent-loop runId: ${runId}`);
  }
  assertRunNotStopping(session, runId);
  if (!useChatStore.getState().conversations[session.conversationId]) {
    throw new SidecarRequestError(-32000, `Conversation no longer exists for agent-loop runId: ${runId}`);
  }
  assertRunToolAllowed(session, toolName, (params.input as Record<string, unknown>) ?? {});
  // P1-3B-3B fallback discipline — see RunSession.committed's doc.
  session.committed = true;

  const invoker = getToolInvoker(); // shell-side in-process default — registry-backed, same as any in-process main-loop run.
  let metadata: ToolExecutionMetadata | undefined;
  const wireContext = (params.context as ToolExecutionContext | undefined) ?? {};
  const trustedConversationId = session.conversationId;
  const trustedAssistantMessageId = typeof wireContext.assistantMessageId === 'string'
    ? wireContext.assistantMessageId
    : undefined;
  const trustedToolCallId = typeof wireContext.toolCallId === 'string'
    ? wireContext.toolCallId
    : undefined;
  const canCheckpointMetadata =
    wireContext.conversationId === trustedConversationId
    && findTrustedToolCall(
      useChatStore.getState().conversations[trustedConversationId],
      trustedAssistantMessageId,
      trustedToolCallId,
      toolName,
    );
  const result = await session.resourceSettlement!.run(() => invoker.executeAnyTool(
    toolName,
    (params.input as Record<string, unknown>) ?? {},
    session.options.requestCommandConfirmation ?? requestCommandConfirmation,
    session.options.requestFilePermission ?? requestFilePermission,
    {
      ...contextForSession(session, wireContext),
      reportMetadata: (next) => {
        if (!trustedToolCallId) {
          if (next.fileReadOutcome) metadata = { ...metadata, fileReadOutcome: next.fileReadOutcome };
          if (next.resultIsError !== undefined) metadata = { ...metadata, resultIsError: next.resultIsError };
          return;
        }
        const normalized = normalizeTrustedToolMetadata(next, {
          conversationId: trustedConversationId,
          assistantMessageId: trustedAssistantMessageId,
          batchToolCallId: trustedToolCallId,
        });
        if (!normalized) return;
        metadata = {
          ...metadata,
          ...normalized,
        };
        if (
          canCheckpointMetadata
          && trustedAssistantMessageId
          && useChatStore.getState().conversations[trustedConversationId]
        ) {
          getChatDelta().checkpointToolCallMetadata(
            trustedConversationId,
            trustedAssistantMessageId,
            trustedToolCallId,
            metadata,
          );
        }
      },
    },
  ));
  const wireResult = await prepareToolResultForSidecarWire(
    trustedConversationId,
    result,
    session.shellAbortController.signal,
  );
  // Only subagent tools need a tiny envelope so the sidecar parent loop can
  // restore trusted terminal metadata onto its original ToolExecutionContext.
  return metadata ? { result: wireResult, metadata } : wireResult;
}

/**
 * `approval.check` (REQUEST) — P1-3d-3
 * (docs/2026-07-21-phase1-p3d-tool-migration-design.md §3). Symmetric twin of
 * `handleMainLoopToolInvoke` above, but for a tool the SIDECAR intends to run
 * LOCALLY (see `sidecar/src/localTools/index.ts`) — asks the shell "would
 * this call be allowed?" WITHOUT executing it. Calls the exact same
 * `checkToolApproval` (registry.ts, P1-3d-3) that `handleMainLoopToolInvoke`
 * reaches transitively via `invoker.executeAnyTool` — same session
 * confirm/file-permission callback resolution, same conversation-existence
 * refusal (see that handler's doc for the deleted-conversation race this
 * guards), so approval decisions are IDENTICAL regardless of which path a
 * given tool call takes. Single source of truth: this handler must never
 * reimplement or duplicate the approval chain — see checkToolApproval's own
 * doc for why that matters (policy-gap regression risk).
 *
 * 🔴 Fail-closed contract with the caller (sidecar's `createReverseToolInvoker`,
 * `agentLoopHost.ts`): the RESULT of this RPC is advisory-only from the
 * transport's point of view — the sidecar treats anything other than a
 * clean `{decision:'allow'}` response (including a thrown/rejected RPC) as
 * "do not run this tool locally", falling back to the always-safe reverse
 * `tool.invoke` path instead of ever defaulting to allow. This handler's job
 * is only to answer honestly; it does not itself need retry/timeout logic —
 * an unhandled throw here becomes an RPC error response, which the sidecar's
 * fail-closed catch already treats as "not approved". For an allowed tool
 * that is not explicitly read-only, this handler also marks the run committed
 * before returning the ACK: after that boundary the shell cannot prove a
 * sidecar-local side effect did not happen, so automatic whole-run replay is
 * forbidden.
 */
async function handleApprovalCheck(rawParams: unknown): Promise<ToolApprovalDecision | { decision: 'host' }> {
  const params = rawParams as {
    runId?: unknown;
    toolName?: unknown;
    input?: unknown;
    context?: unknown;
  } | null;

  if (!params || typeof params.runId !== 'string' || typeof params.toolName !== 'string') {
    throw new SidecarRequestError(-32602, 'Invalid approval.check params: runId and toolName must be strings');
  }

  const session = sessions.get(params.runId);
  if (!session) {
    throw new SidecarRequestError(-32000, `Unknown agent-loop runId: ${params.runId}`);
  }
  assertRunNotStopping(session, params.runId);
  if (!useChatStore.getState().conversations[session.conversationId]) {
    throw new SidecarRequestError(-32000, `Conversation no longer exists for agent-loop runId: ${params.runId}`);
  }
  assertRunToolAllowed(session, params.toolName, (params.input as Record<string, unknown>) ?? {});

  // Old sidecar metadata may omit the route. Choose it before any confirmation.
  if (requiresHostFileExecution(params.toolName)) return { decision: 'host' };

  const decision = await checkToolApproval(
    params.toolName,
    (params.input as Record<string, unknown>) ?? {},
    contextForSession(session, params.context as ToolExecutionContext | undefined),
    session.options.requestCommandConfirmation ?? requestCommandConfirmation,
    session.options.requestFilePermission ?? requestFilePermission,
  );
  // Approval can await AI review, file policy, or a callback while Stop wins
  // concurrently. Never return a stale allow ACK that would let the sidecar
  // begin a new local side effect after this run crossed its abort barrier.
  assertRunNotStopping(session, params.runId);
  const approvalSession = session;
  const approvalRunId = params.runId;
  const approvalToolName = params.toolName;
  const originalInput = params.input;
  function finalize(current: ToolApprovalDecision): ToolApprovalDecision | Promise<ToolApprovalDecision> {
    assertRunNotStopping(approvalSession, approvalRunId);
    const checked = finalizeToolApproval(current);
    if (checked instanceof Promise) {
      return checked.then(value => withResponseFinalizer(value, () => finalize(value)));
    }
    if (checked.decision === 'allow' && !isToolCallReplaySafe(approvalToolName, checked.executionInput ?? originalInput)) {
    // The sidecar executes this tool locally immediately after this ACK. From
    // this point onward a transport failure cannot prove whether the local
    // side effect happened, so the whole run must never be auto-replayed.
    // Mark before returning the allow ACK: a crash between ACK receipt and the
    // first delta is deliberately treated as "possibly committed".
      approvalSession.committed = true;
    }
    return checked;
  }
  return withResponseFinalizer(decision, () => finalize(decision));
}

function isToolCallReplaySafe(toolName: string, input: unknown): boolean {
  const tool = getToolInvoker().getAllTools().find((candidate) => candidate.name === toolName);
  if (!tool) return false;
  try {
    return typeof tool.isConcurrencySafe === 'function'
      ? tool.isConcurrencySafe((input as Record<string, unknown>) ?? {}) === true
      : tool.isConcurrencySafe === true;
  } catch {
    return false;
  }
}

/** Enforce run-scoped restrictions at the shell boundary as well as in the
 * sidecar loop. This protects both reverse tool.invoke and locally executed
 * sidecar tools that first call approval.check. */
function assertRunToolAllowed(
  session: RunSession,
  toolName: string,
  input: Record<string, unknown>,
): void {
  const roleError = session.agentToolPolicy && checkAgentToolCall(session.agentToolPolicy, toolName, input);
  if (roleError) throw new SidecarRequestError(-32602, roleError);
  // Glob-matched, not exact `.includes()`: `blockedTools` may carry namespace
  // wildcards (`abu-browser__*`, the read_tools trigger tier's browser
  // ceiling). resolveTools (agentLoop.ts) and executeToolBatch
  // (toolExecutor.ts) already match these as patterns; this shell-boundary
  // check is the third enforcement point, or a reverse `tool.invoke` for a
  // wildcard-blocked tool would sail through the one gate that is supposed to
  // be authoritative.
  //
  // It covers the run's own restrictions, not the per-iteration list the other
  // two build: a skill the model activates mid-run adds `computer` there, and
  // that addition does not reach here. Not a hole today — the sidecar's own
  // executeToolBatch applies the merged list first, and every skill that
  // blocks `computer` blocks `delegate_to_agent` with it — but the three
  // points are no longer the same set, so do not read this as one.
  if (session.options.blockedTools?.some((pattern) => matchesToolName(toolName, pattern))) {
    throw new SidecarRequestError(-32602, `Tool is blocked for this agent run: ${toolName}`);
  }
  if (
    session.options.allowedTools?.length &&
    !session.options.allowedTools.some((pattern) => matchesToolPattern(toolName, pattern, input))
  ) {
    throw new SidecarRequestError(-32602, `Tool is not allowed for this agent run: ${toolName}`);
  }
}

/**
 * `workspace.bindFromWrite` (NOTIFICATION) — P1-3d A-write
 * (docs/2026-07-21-phase1-p3d-tool-migration-design.md "A-write" task).
 * Sidecar-side twin: `sidecar/src/shims/defaultWorkspaceRun.ts`'s
 * `bindWorkspaceFromWrite`, reached when `write_file` executes LOCALLY
 * (`sidecar/src/localTools/index.ts`) and calls the real tool's
 * `fileTools.ts:264` call site (`void bindWorkspaceFromWrite(...)` —
 * fire-and-forget, matching this being a NOTIFICATION rather than a
 * REQUEST: no response is awaited on either side).
 *
 * Calls the REAL `bindWorkspaceFromWrite` (`defaultWorkspace.ts`, unmoved —
 * the exact same function a shell-executed `write_file`, via the reverse
 * `tool.invoke` path, would call directly) — so a locally-executed write
 * under `~/Abu/` binds/authorizes the default workspace identically
 * regardless of which path ran the write.
 *
 * Session lookup mirrors `handleAgentDelta`'s "unknown/already-finished
 * runId → silent drop" discipline (3a), NOT `handleMainLoopToolInvoke`'s
 * hard-refuse-with-throw (there is no RPC response to fail here — silent
 * drop is the only sensible behavior for a fire-and-forget notification).
 * The notification's conversationId must match the run-owned conversation;
 * otherwise a delayed or forged sidecar notification could bind a different
 * interactive conversation. The real function is itself idempotent and
 * self-guarding on a missing or already-bound conversation
 * (`defaultWorkspace.ts:119-122`).
 */
function handleWorkspaceBindFromWrite(rawParams: unknown): void {
  const params = rawParams as { runId?: unknown; conversationId?: unknown; path?: unknown } | null;
  if (!params || typeof params.runId !== 'string' || typeof params.path !== 'string') return;
  const session = sessions.get(params.runId);
  if (!session) return; // unknown/already-finished runId — silent drop
  if (typeof params.conversationId === 'string' && params.conversationId !== session.conversationId) return;
  // The shell session, not the sidecar notification, owns interaction mode.
  // Scoped/ceiling runs are background runs whose grants must die with the
  // run; never promote their writes into a persistent managed workspace.
  if (session.interactionMode !== 'foreground') return;
  // Defense in depth against a malformed future session whose derived mode
  // disagrees with its unattended-run authority markers.
  if (session.options.runPermissionCeiling || session.options.authorizationScopeId !== undefined) return;
  void bindWorkspaceFromWrite(session.conversationId, params.path, session.interactionMode).catch((err: unknown) => {
    logger.warn('bindWorkspaceFromWrite threw', { error: err instanceof Error ? err.message : String(err) });
  });
}

/**
 * `snapshot.beforeAiEdit` (REQUEST) — P1-3d A-write. Sidecar-side twin:
 * `sidecar/src/shims/aiEditSnapshotsRun.ts`'s `snapshotBeforeAiEdit`,
 * reached when `write_file`/`edit_file` execute LOCALLY and `await` the
 * real tool's `snapshotBeforeAiEdit(...)` call (`fileTools.ts:257`/`:340`)
 * BEFORE writing to disk — a REQUEST (not a notification, unlike
 * `workspace.bindFromWrite` above) because the caller needs the round trip
 * to settle first, matching the real function's own "capture the 'before'
 * state before the write lands" contract.
 *
 * Runs the two steps a shell-executed write/edit runs through
 * `snapshotBeforeAiEdit` (`utils/aiEditSnapshots.ts`): the turn capture
 * (`captureTurnFileBefore`, under this session's loop id) and the version
 * snapshot (`snapshotVersionBeforeAiEdit`), so a locally-executed write/edit
 * leaves the identical revertable "before" state in `canvasVersions` version
 * history. A request with `opts.captureOnly` (`delete_file`) runs the capture
 * alone.
 *
 * Session lookup mirrors `handleApprovalCheck`'s discipline (unknown runId
 * or a since-deleted conversation → throw, refusing to answer) — but unlike
 * that handler, a throw HERE is not user-visible as a denial: the sidecar
 * shim's fail-open catch (see `aiEditSnapshotsRun.ts`'s doc) swallows any
 * rejection and simply skips the snapshot for this turn, exactly mirroring
 * the real function's own "never blocks the edit" contract for a
 * legitimate shell-side call.
 */
async function handleSnapshotBeforeAiEdit(rawParams: unknown): Promise<null> {
  const params = rawParams as { runId?: unknown; path?: unknown; opts?: unknown } | null;
  if (!params || typeof params.runId !== 'string' || typeof params.path !== 'string') {
    throw new SidecarRequestError(-32602, 'Invalid snapshot.beforeAiEdit params: runId and path must be strings');
  }

  const { runId, path } = params;
  const session = sessions.get(runId);
  if (!session) {
    throw new SidecarRequestError(-32000, `Unknown agent-loop runId: ${runId}`);
  }
  if (!useChatStore.getState().conversations[session.conversationId]) {
    throw new SidecarRequestError(-32000, `Conversation no longer exists for agent-loop runId: ${runId}`);
  }

  if (requiresHostFileExecution(TOOL_NAMES.WRITE_FILE)) {
    throw new SidecarRequestError(-32000, 'File snapshots require host-owned tool execution');
  }

  const rawOpts = (params.opts && typeof params.opts === 'object' ? params.opts : {}) as Record<string, unknown>;
  await session.resourceSettlement!.run(async () => {
    // The turn's change record names a directory after the loop id, so the
    // capture takes the id this renderer registered for the run, never the
    // one in the request.
    await captureTurnFileBefore(path, session.loopId);
    if (rawOpts.captureOnly === true) return;
    // The version records the conversation and turn it was left in, so it
    // takes the ones this renderer registered for the run as well.
    await snapshotVersionBeforeAiEdit(path, {
      loopId: session.loopId,
      conversationId: session.conversationId,
      knownContent: typeof rawOpts.knownContent === 'string' ? rawOpts.knownContent : undefined,
    });
  });
  return null;
}

/**
 * Who a sidecar-executed file tool reads for: the run's conversation, and the
 * nested subagent run named by the call's own context, if any (see
 * `ToolExecutionContext.fileReadRunId`). The sidecar twin is
 * `sidecar/src/shims/fileReadRecordsRun.ts`.
 */
function fileReaderForRequest(method: string, params: { runId?: unknown; agentRunId?: unknown; path?: unknown } | null): {
  path: string;
  reader: Pick<ToolExecutionContext, 'conversationId' | 'fileReadRunId'>;
} {
  if (!params || typeof params.runId !== 'string' || typeof params.path !== 'string'
    || (params.agentRunId !== undefined && typeof params.agentRunId !== 'string')) {
    throw new SidecarRequestError(-32602, `Invalid ${method} params: runId and path must be strings`);
  }
  const session = sessions.get(params.runId);
  if (!session) {
    throw new SidecarRequestError(-32000, `Unknown agent-loop runId: ${params.runId}`);
  }
  return {
    path: params.path,
    reader: { conversationId: session.conversationId, fileReadRunId: params.agentRunId },
  };
}

/** `fileReads.record` (REQUEST) → {runId, agentRunId?, path, version} → records what a sidecar-executed file tool saw. */
async function handleFileReadsRecord(rawParams: unknown): Promise<null> {
  const params = rawParams as { runId?: unknown; agentRunId?: unknown; path?: unknown; version?: unknown } | null;
  const { path, reader } = fileReaderForRequest('fileReads.record', params);
  const version = params?.version;
  if (version !== null && typeof version !== 'string') {
    throw new SidecarRequestError(-32602, 'Invalid fileReads.record params: version must be a string or null');
  }
  await recordFileVersion(path, version, reader);
  return null;
}

/** `fileReads.get` (REQUEST) → {runId, agentRunId?, path} → the version recorded for that reader, for write_file's check. */
async function handleFileReadsGet(rawParams: unknown): Promise<{ recorded: false } | { recorded: true; version: FileVersion }> {
  const { path, reader } = fileReaderForRequest('fileReads.get', rawParams as { runId?: unknown; path?: unknown } | null);
  const version = await recordedFileVersion(path, reader);
  return version === undefined ? { recorded: false } : { recorded: true, version };
}

/**
 * `skillHooks.clearAll` (legacy wire name, NOTIFICATION) → {runId} → clear
 * hooks owned by that exact run loop. Closes a P1-3B-3A escalation
 * (`sidecar/src/shims/builtinsRun.ts`'s doc comment / P1-3B-3A-REPORT.md
 * escalation #4): `builtinsRun.ts` already sends this notification on every
 * sidecar-run loop end, but no shell-side handler existed to receive it —
 * skill-scoped PreToolUse/PostToolUse hooks activated during a sidecar-run
 * main loop (via `use_skill`, which — like every tool — always executes
 * shell-side) leaked across turns until this. The runId is authority-bearing:
 * an unknown/stale run is dropped, and one conversation ending must not clear
 * hooks still owned by another concurrent run.
 */
function handleSkillHooksClearAll(rawParams: unknown): void {
  const params = rawParams as { runId?: unknown } | null;
  if (!params || typeof params.runId !== 'string') return;
  const session = sessions.get(params.runId);
  if (!session) return;
  clearSkillHooksByLoop(session.loopId);
}

/**
 * `input.consumed` (NOTIFICATION) → {runId, queueIds} — P1-3B-4: the
 * sidecar's `userInputQueue` shim sends this after `agentLoop.ts` drains or
 * clears queued inputs for a sidecar-run loop, naming exactly the ids it
 * consumed. Removes the SAME ids from the shell's `userInputQueue` — this
 * is what actually clears the `QueuedMessagesStrip` chip (which reads the
 * shell queue via `subscribeToInputQueue`/`getQueuedInputs`, unchanged) at
 * the moment of consumption, not before. Also drops each id from the
 * session's `forwardedQueueIds` (housekeeping — a finished/re-forwarded id
 * has nothing left to dedup against). Unknown runId → silent drop (3a
 * discipline, matches every other reverse-channel handler in this module).
 */
function handleInputConsumed(rawParams: unknown): void {
  const params = rawParams as { runId?: unknown; queueIds?: unknown } | null;
  if (!params || typeof params.runId !== 'string' || !Array.isArray(params.queueIds)) return;
  const session = sessions.get(params.runId);
  if (!session) return; // unknown/already-finished runId — silent drop
  for (const id of params.queueIds) {
    if (typeof id !== 'string') continue;
    removeQueuedInput(session.conversationId, id);
    session.forwardedQueueIds?.delete(id);
  }
}

/**
 * `input.takeSteering` (REQUEST) → {runId} → `{ items }`: the sidecar loop
 * reached a step boundary (`agentLoop.ts`, `takeSteeringInputs`) and asks for
 * the messages the user typed for this run. The shell owns the queue, so the
 * removal and the answer are one synchronous step (nothing is awaited before
 * the take): an entry is handed out once, and a chip's × or "send after the
 * task" either wins before the take or finds the entry gone. Only the entries
 * typed into this run are handed out (`registerRunSession` bound them to it),
 * whether or not the after-run queue is paused. A run that is stopping,
 * stopped, unknown or not watched by the user gets nothing; what it was handed
 * and never delivered is restored when it settles (`closeRunSteering`).
 */
async function handleTakeSteering(rawParams: unknown): Promise<{ items: Array<Pick<QueuedInput, 'id' | 'text' | 'timestamp'>> }> {
  const params = rawParams as { runId?: unknown } | null;
  if (!params || typeof params.runId !== 'string') {
    throw new SidecarRequestError(-32602, 'Invalid input.takeSteering params: runId must be a string');
  }
  const session = sessions.get(params.runId);
  if (!session || session.abortRequested || session.dropFrames || session.terminal) return { items: [] };
  if (session.interactionMode !== 'foreground') return { items: [] };
  const taken = takeSteeringInputsNow(session.conversationId, params.runId);
  if (taken.length === 0) return { items: [] };
  session.steeringTaken = [...(session.steeringTaken ?? []), ...taken];
  return { items: taken.map(({ id, text, timestamp }) => ({ id, text, timestamp })) };
}

/**
 * `input.steeringEnded` (NOTIFICATION) → {runId}: the sidecar loop reads no
 * more steering messages (it handed the turn to an `@expert`, was stopped, or
 * ended). The messages typed into the run become entries for after the task
 * at once, so their chips stop saying they join the next step. The run's
 * settle does the same in any case (`closeRunSteering`). Unknown runId →
 * silent drop.
 */
function handleSteeringEnded(rawParams: unknown): void {
  const params = rawParams as { runId?: unknown } | null;
  if (!params || typeof params.runId !== 'string') return;
  const session = sessions.get(params.runId);
  if (!session) return;
  endSteeringRun(session.conversationId, params.runId);
}

let handlersRegistered = false;

/** Idempotent — registers every reverse-channel handler exactly once, no matter how many times it's called. Mirrors subagentRunner.ts's ensureHandlersRegistered() shape. */
export function ensureHandlersRegistered(): void {
  if (handlersRegistered) return;
  handlersRegistered = true;

  registerToolInvokeSource('agentLoop', { has: (runId) => sessions.has(runId), handle: handleMainLoopToolInvoke });
  ensureToolInvokeRouterRegistered();
  registerHookSignalSource('agentLoop', {
    has: (runId) => sessions.has(runId),
    getAbortSignal: (runId) => sessions.get(runId)?.shellAbortController.signal,
    getToolContext: (runId) => {
      const session = sessions.get(runId);
      return session ? contextForSession(session, undefined) : undefined;
    },
  });
  // hook.emit / hook.notify — shared with the subagent path via the neutral
  // hookBridge (see hookBridge.ts's doc). Without this, a session that runs
  // ONLY a main loop (no subagent) had no hook.emit handler at all, so the
  // first tool call's preToolCall hook failed with "-32601 Method not found:
  // hook.emit" (the bug the real-machine smoke surfaced).
  ensureHookBridgeRegistered();

  onSidecarConnectionState((event) => {
    for (const session of sessions.values()) {
      if (!session.accepted || session.terminal || session.dropFrames) continue;
      if (event.state === 'recovering') {
        updateSessionMessageState(session, 'recovering');
      } else if (event.state === 'connected') {
        updateSessionMessageState(session, 'running');
      } else {
        updateSessionMessageState(session, 'connection-failed', getI18n().chat.sidecarInterrupted);
      }
    }
  });

  onSidecarNotification('agent.delta', handleAgentDelta);
  onSidecarNotification('agent.terminal', handleAgentTerminal);
  onSidecarNotification('approval.drain', handleApprovalDrain);
  onSidecarNotification('plan.clear', handlePlanClear);
  onSidecarNotification('caps.record', handleCapsRecord);
  onSidecarNotification('shell.notifyTask', handleShellNotifyTask);
  onSidecarNotification('cu.setState', handleCuSetState);
  onSidecarNotification('skillHooks.clearAll', handleSkillHooksClearAll);
  onSidecarNotification('input.consumed', handleInputConsumed);
  onSidecarNotification('input.steeringEnded', handleSteeringEnded);
  onSidecarNotification('workspace.bindFromWrite', handleWorkspaceBindFromWrite);
  onSidecarNotification('shell.sandboxBlocked', handleShellSandboxBlocked);

  onSidecarRequest('agent.assertDirectDelegateEnabled', handleDirectDelegateAdmission);
  onSidecarRequest('native.invoke', handleNativeInvoke);
  onSidecarRequest('tool.list', handleToolList);
  onSidecarRequest('approval.check', handleApprovalCheck);
  onSidecarRequest('snapshot.beforeAiEdit', handleSnapshotBeforeAiEdit);
  onSidecarRequest('fileReads.record', handleFileReadsRecord);
  onSidecarRequest('fileReads.get', handleFileReadsGet);
  onSidecarRequest('workspace.authorizedWritablePaths', handleWorkspaceAuthorizedPaths);
  onSidecarRequest('input.takeSteering', handleTakeSteering);
}

/** Test-only — lets tests re-register handlers against fresh mocks. Not used by production code. */
export function __resetHandlersRegisteredForTests(): void {
  handlersRegistered = false;
}

// ── Shell→sidecar push emitters ─────────────────────────────────────────
//
// Installed when the FIRST session registers, removed when the LAST one
// unregisters (registerRunSession/unregisterRunSession above). Uses
// sidecarManager's existing `notifySidecar()` — the same fire-and-forget
// mechanism subagentRunner.ts uses to send `subagent.abort`.

const SETTINGS_DEBOUNCE_MS = 50;

let settingsUnsub: (() => void) | undefined;
let settingsDebounceTimer: ReturnType<typeof setTimeout> | undefined;
/**
 * Monotonic push counter — the ordering the notification channel itself does
 * not provide.
 *
 * `notifySidecar` is fire-and-forget, so two pushes in flight can arrive in
 * either order and the mirror's "latest push wins" would then mean "latest
 * ARRIVAL wins". A snapshot taken BEFORE the user tightened a setting could
 * therefore land after the one taken AFTER it, and the sidecar's gate would go
 * on reading the permission the user had just removed. The revision is stamped
 * at SEND time (not at snapshot time) because that is the order the reader has
 * to reconstruct; `settingsMirror.ts` drops anything not strictly newer.
 *
 * Never reset — a restarted sidecar starts with no applied revision and accepts
 * whatever comes next, so the counter only ever has to be increasing within one
 * shell process.
 *
 * 🔴 THE OTHER DIRECTION IS AN INVARIANT, NOT AN ACCIDENT. This is a
 * module-level variable in the RENDERER, so it restarts at 0 whenever the
 * renderer reloads. If a sidecar could outlive a renderer, its `appliedRevision`
 * would stay high while this counter started over, and `settingsMirror.ts`
 * would then discard EVERY subsequent push — the mirror frozen forever at the
 * pre-reload snapshot, which is this change's own failure mode running
 * backwards.
 *
 * It cannot happen today because a sidecar never outlives its renderer:
 * `sidecarManager.ts` issues `mcp_kill` for the sidecar id BEFORE it spawns
 * one, so every renderer start gets a brand-new process with no applied
 * revision. That kill-then-spawn is the whole load-bearing structure — nothing
 * in `electron/mcpBridge.cjs` cleans up per-webContents, and
 * `electron/sidecarSupervisor.cjs` exists precisely to let the MAIN process own
 * a sidecar (it did once; `mcpBridge.cjs` says so). Any refactor that moves
 * ownership back to main must carry a producer nonce in the push — or reset
 * `appliedRevision` when the producer changes — before it lands, or settings
 * silently stop reaching the sidecar.
 */
let settingsPushRevision = 0;

function scheduleSettingsPush(): void {
  if (settingsDebounceTimer) clearTimeout(settingsDebounceTimer);
  settingsDebounceTimer = setTimeout(() => {
    settingsDebounceTimer = undefined;
    notifySidecar('state.settings', {
      settings: getSettingsReader().getSnapshot(),
      revision: settingsPushRevision++,
    });
  }, SETTINGS_DEBOUNCE_MS);
}

/**
 * Push the current snapshot right now, cancelling any pending debounced push.
 * Called on every run registration, before agent.start goes out on the same
 * ordered mcp_write channel, so the sidecar mirror never starts a run on
 * settings from a previous run.
 */
function pushSettingsNow(): void {
  if (settingsDebounceTimer) {
    clearTimeout(settingsDebounceTimer);
    settingsDebounceTimer = undefined;
  }
  notifySidecar('state.settings', {
    settings: getSettingsReader().getSnapshot(),
    revision: settingsPushRevision++,
  });
}

/** The fields diffed per-conversation for `state.convPatch` — see design doc §5's emitter bullet. */
interface ConvPatchSnapshot {
  workspacePath?: string | null;
  title?: string;
  activeSkills?: string[];
  model?: { providerId: string; modelId: string };
  /** Goal mode: written shell-side by the goal tool / UI mid-run; `null` on the wire = cleared. */
  goal?: GoalState | null;
}

/** A `state.convPatch` payload: the changed fields, plus `activeSkillInfo` (the
 *  same names resolved against the skill index) whenever `activeSkills` changes. */
type ConvPatch = Partial<ConvPatchSnapshot> & { activeSkillInfo?: ActiveSkillInfo[] };

let chatUnsub: (() => void) | undefined;
/** Last-pushed snapshot per conversationId, so only CHANGED fields are ever pushed. */
const lastPushedConvSnapshot = new Map<string, ConvPatchSnapshot>();

function snapshotConv(conversationId: string): ConvPatchSnapshot | undefined {
  const state = useChatStore.getState();
  const conv = state.conversations[conversationId];
  if (!conv) return undefined;
  return {
    workspacePath: conv.workspacePath,
    title: conv.title,
    activeSkills: conv.activeSkills,
    model: state.conversationIndex[conversationId]?.model,
    goal: conv.goal ?? null,
  };
}

function shallowArrayEqual(a: string[] | undefined, b: string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function diffConvSnapshot(prev: ConvPatchSnapshot | undefined, next: ConvPatchSnapshot): ConvPatch | undefined {
  const patch: ConvPatch = {};
  let changed = false;
  if (!prev || prev.workspacePath !== next.workspacePath) {
    patch.workspacePath = next.workspacePath;
    changed = true;
  }
  if (!prev || prev.title !== next.title) {
    patch.title = next.title;
    changed = true;
  }
  if (!prev || !shallowArrayEqual(prev.activeSkills, next.activeSkills)) {
    patch.activeSkills = next.activeSkills;
    patch.activeSkillInfo = resolveActiveSkillInfo(next.activeSkills);
    changed = true;
  }
  if (!prev || prev.model?.providerId !== next.model?.providerId || prev.model?.modelId !== next.model?.modelId) {
    patch.model = next.model;
    changed = true;
  }
  // Every goal write bumps `revision`, so id + revision identify its content.
  if (!prev || prev.goal?.id !== next.goal?.id || prev.goal?.revision !== next.goal?.revision) {
    patch.goal = next.goal ?? null;
    changed = true;
  }
  return changed ? patch : undefined;
}

function pushConvPatchesForActiveSessions(): void {
  const seenConversationIds = new Set<string>();
  for (const session of sessions.values()) {
    if (seenConversationIds.has(session.conversationId)) continue;
    seenConversationIds.add(session.conversationId);

    const next = snapshotConv(session.conversationId);
    if (!next) continue;
    const prev = lastPushedConvSnapshot.get(session.conversationId);
    const patch = diffConvSnapshot(prev, next);
    if (!patch) continue;

    lastPushedConvSnapshot.set(session.conversationId, next);
    // P1-3B-3B bug fix: agentLoopHost.ts's handleStateConvPatch (P1-3B-3A)
    // keys its lookup by `runId` (`activeRuns.get(rawParams.runId)`), NOT
    // `conversationId` — this emitter (built P1-3b-2, before any dispatch
    // path existed to catch the mismatch in a real run) was sending
    // `{conversationId, patch}`, which `handleStateConvPatch`'s own
    // `typeof rawParams.runId !== 'string'` guard would silently drop on
    // EVERY push. `session.runId` (populated by registerRunSession) is the
    // correct key.
    notifySidecar('state.convPatch', { runId: session.runId, patch });
  }
}

let planModeUnsub: (() => void) | undefined;

/**
 * `state.execPatch` emitter — P1-3B-3A §6 / P1-3B-2-REPORT.md §2b's
 * escalation #1 (the sidecar's local execution mirror can never observe
 * `report_plan`'s `plannedSteps` write, since `memoryTools.ts` calls
 * `useTaskExecutionStore.getState().setPlannedSteps(exec.id, ...)` DIRECTLY
 * on the real store — bypassing `ExecutionPort`, hence bypassing every
 * frame — entirely shell-side). Watches `taskExecutionStore` for
 * `plannedSteps` changes on any ACTIVE session's conversation, diffed by
 * reference (the store replaces the array on write, never mutates it in
 * place — verified against `taskExecutionStore.ts`'s `setPlannedSteps`
 * action) so this only fires on an actual change, not every unrelated store
 * update. Keyed by `runId` (not `conversationId` alone) since the sidecar's
 * `activeRuns` map — `handleStateExecPatch`'s lookup target — is keyed by
 * `runId`.
 */
let execUnsub: (() => void) | undefined;
const lastPushedPlannedSteps = new Map<string, PlannedStep[]>();

function pushExecPatchesForActiveSessions(): void {
  const seenConversationIds = new Set<string>();
  for (const session of sessions.values()) {
    if (seenConversationIds.has(session.conversationId)) continue;
    seenConversationIds.add(session.conversationId);
    if (!session.runId) continue;

    const exec = useTaskExecutionStore.getState().getExecutionByConversationId(session.conversationId);
    if (!exec) continue;
    const plannedSteps = exec.plannedSteps;
    if (lastPushedPlannedSteps.get(session.conversationId) === plannedSteps) continue; // unchanged (reference-equal)

    lastPushedPlannedSteps.set(session.conversationId, plannedSteps);
    notifySidecar('state.execPatch', { runId: session.runId, plannedSteps });
  }
}

/**
 * System-input forwarder — relays internal wake-ups into an active sidecar run.
 * (see this module's header comment / P1-3B-4-QUEUEINPUT-FIX-REPORT.md).
 * The shell's `userInputQueue` stays the single UI source of truth (the
 * `QueuedMessagesStrip` chip) — this forwarder relays each NEW entry to the
 * matching active sidecar `RunSession`'s `userInputQueue` instance (via
 * `agent.enqueueInput`, id-preserved) so the loop actually sees it. Fires on
 * EVERY `userInputQueue` mutation, for EVERY active session, so it must
 * dedup per-session via `RunSession.forwardedQueueIds` — otherwise a second,
 * unrelated queue mutation (e.g. a different conversation's chip) would
 * re-scan this conversation's still-lingering (not-yet-consumed) entries and
 * re-send them.
 *
 * User-authored queue entries are deliberately NOT forwarded. A steering
 * entry is pulled by the sidecar loop at its step boundary
 * (`input.takeSteering`, `handleTakeSteering`), so the shell decides in one
 * step who gets it; any other user entry waits for the run to terminate and is
 * then started by the dispatcher as an independent run with a fresh loopId.
 * A user entry forwarded ahead of time would leave a copy in the sidecar
 * that the chip's × or "send after the task" could no longer reach.
 *
 * Deliberately does NOT touch the shell queue itself (no `removeQueuedInput`
 * here) — the chip must linger until the sidecar loop actually CONSUMES the
 * entry (`input.consumed`, handled by `handleInputConsumed` above), not the
 * instant it's forwarded. This is what gives sidecar runs the same "chip
 * lingers until consumed" behavior the in-process path already has (same
 * queue, same drain call, no separate forward step).
 *
 * In-process runs are unaffected: `findRunSessionForConversation`-style
 * iteration here only ever matches conversations with a registered sidecar
 * `RunSession` — an in-process run never registers one.
 */
function forwardQueuedInputsForActiveSessions(): void {
  const seenConversationIds = new Set<string>();
  for (const session of sessions.values()) {
    if (!session.runId) continue;
    // Stop is a synchronous local barrier: once requested, no pending or new
    // composer input may cross into the old run and later "come back to life".
    if (session.abortRequested || session.dropFrames) continue;
    if (seenConversationIds.has(session.conversationId)) continue;
    seenConversationIds.add(session.conversationId);

    const queued = getQueuedInputs(session.conversationId);
    if (queued.length === 0) continue;

    session.forwardedQueueIds ??= new Set();
    for (const qi of queued) {
      if (!qi.isSystem) continue;
      if (session.forwardedQueueIds.has(qi.id)) continue;
      session.forwardedQueueIds.add(qi.id);
      notifySidecar('agent.enqueueInput', {
        runId: session.runId,
        message: qi.text,
        queueId: qi.id,
        ...(qi.isSystem ? { isSystem: qi.isSystem } : {}),
      });
    }
  }
}

let queueForwardUnsub: (() => void) | undefined;

/**
 * #549: how to re-push each `state.*` mirror in full after a notify that never
 * reached the sidecar. Held for the lifetime of the installed emitters and
 * released with them.
 *
 * Deliberately NOT registered: `agent.enqueueInput`, `llm.abort`,
 * `subagent.abort`, `state.cancelDispatch` and `state.dispatchInput` — a
 * re-send there could duplicate the user's input, and the aborts have their own
 * grace timers. Those failures still record `renderer.sidecar_notify_failed`.
 */
let resyncUnsubs: Array<() => void> = [];

let emittersInstalled = false;

/** Exported for tests — install() is normally driven by registerRunSession(). */
export function installPushEmitters(): void {
  if (emittersInstalled) return;
  emittersInstalled = true;

  settingsUnsub = useSettingsStore.subscribe(() => {
    scheduleSettingsPush();
  });
  chatUnsub = useChatStore.subscribe(() => {
    pushConvPatchesForActiveSessions();
  });
  execUnsub = useTaskExecutionStore.subscribe(() => {
    pushExecPatchesForActiveSessions();
  });
  planModeUnsub = onPlanModeChange((conversationId, mode) => {
    notifySidecar('state.planMode', { conversationId, mode });
  });
  queueForwardUnsub = subscribeToInputQueue(() => {
    forwardQueuedInputsForActiveSessions();
  });

  // Each resync re-derives the mirror from scratch (the diffing caches are
  // cleared first) so the sidecar converges even though the lost patch itself
  // is gone (#549).
  resyncUnsubs = [
    registerSidecarNotifyResync('state.settings', () => scheduleSettingsPush()),
    registerSidecarNotifyResync('state.convPatch', () => {
      lastPushedConvSnapshot.clear();
      pushConvPatchesForActiveSessions();
    }),
    registerSidecarNotifyResync('state.execPatch', () => {
      lastPushedPlannedSteps.clear();
      pushExecPatchesForActiveSessions();
    }),
    registerSidecarNotifyResync('state.planMode', () => {
      const seen = new Set<string>();
      for (const session of sessions.values()) {
        if (seen.has(session.conversationId)) continue;
        seen.add(session.conversationId);
        notifySidecar('state.planMode', {
          conversationId: session.conversationId,
          mode: getPlanMode(session.conversationId),
        });
      }
    }),
  ];
}

/** Exported for tests — uninstall() is normally driven by unregisterRunSession() once the last session is gone. */
export function uninstallPushEmitters(): void {
  emittersInstalled = false;
  settingsUnsub?.();
  settingsUnsub = undefined;
  if (settingsDebounceTimer) {
    clearTimeout(settingsDebounceTimer);
    settingsDebounceTimer = undefined;
  }
  chatUnsub?.();
  chatUnsub = undefined;
  lastPushedConvSnapshot.clear();
  execUnsub?.();
  execUnsub = undefined;
  lastPushedPlannedSteps.clear();
  planModeUnsub?.();
  planModeUnsub = undefined;
  queueForwardUnsub?.();
  queueForwardUnsub = undefined;
  for (const unsub of resyncUnsubs) unsub();
  resyncUnsubs = [];
}

// ── Shell EventRouter / LoopContext-lite construction ───────────────────

/**
 * Construct a REAL EventRouter over in-process deps for the LoopContext the
 * shell must expose to tools (design doc §2 雷3). All three deps
 * (`ExecutionPort`, the `appendToolCallContext` callback, the
 * `addScratchpadEntry` callback) are shell-resolvable — verified by reading
 * `createEventRouter`'s `EventRouterDeps` and `agentLoop.ts`'s own in-
 * process call site (`agentLoop.ts:717`), which this mirrors exactly. Locale
 * comes from `getLocale()` (i18n's live resolved locale), same as
 * `agentLoop.ts`'s own construction.
 */
export function createShellEventRouterForRun(runId: string): EventRouter {
  const session = sessions.get(runId);
  if (!session) {
    throw new Error(`createShellEventRouterForRun: unknown runId "${runId}" — register the session first`);
  }
  return createEventRouter(
    {
      executionStore: getExecutionPort(),
      appendToolCallContext: (loopId, context) => {
        getChatDelta().appendToolCallContext(session.conversationId, loopId, context);
      },
      appendMessageToolCall: (loopId, toolCall) => {
        getChatDelta().appendMessageToolCall(session.conversationId, loopId, toolCall);
      },
      addScratchpadEntry: (entry) => {
        getScratchpadPort().addEntry(entry);
      },
    },
    getLocale(),
  );
}

/**
 * Install the shell-side LoopContext-lite for a run (design doc §2 雷3):
 * shell callbacks (session.options's confirm/file-permission callbacks, or
 * the real permissionBridge defaults), signal =
 * session.shellAbortController.signal, eventRouter = the shell EventRouter
 * (constructed via createShellEventRouterForRun, cached on the session),
 * toolCallToStepId = the session's live map (3b-3's tool.invoke handler
 * appends to it). Call at run start, mirroring agentLoop.ts's own
 * setLoopContext discipline.
 */
export function installShellLoopContext(runId: string, session: RunSession): void {
  const eventRouter = session.eventRouter ?? createShellEventRouterForRun(runId);
  session.eventRouter = eventRouter;
  // Same tracker the run's own tool contexts report to — delegated browser
  // refusals count toward THIS run's streak (see browserDenialsForSession).
  const browserDenials = browserDenialsForSession(session);

  setLoopContext(session.loopId, {
    ...(session.options.operationOwner ? { operationOwner: session.options.operationOwner } : {}),
    commandConfirmCallback: session.options.requestCommandConfirmation ?? requestCommandConfirmation,
    filePermissionCallback: session.options.requestFilePermission ?? requestFilePermission,
    signal: session.shellAbortController.signal,
    eventRouter,
    loopId: session.loopId,
    conversationId: session.conversationId,
    settingsReader: session.options.settingsReader,
    toolCallToStepId: session.toolCallToStepId,
    blockedTools: session.options.blockedTools,
    allowedTools: session.options.allowedTools,
    imContext: session.options.imContext,
    authorizationScopeId: session.options.authorizationScopeId,
    runPermissionCeiling: session.options.runPermissionCeiling,
    triggerId: session.options.triggerId,
    scheduledTaskId: session.options.scheduledTaskId,
    initiatedBy: session.options.initiatedBy,
    reportBrowserDenial: (kind) => browserDenials.reportDenial(kind),
    reportBrowserAllow: (consent) => browserDenials.reportAllow(consent),
    imReplyTarget: session.options.imReplyTarget
      ? { ...session.options.imReplyTarget }
      : undefined,
    // F1 — the browser gate reads this off the loop context; without it a
    // sidecar-hosted scheduled run asks nobody and refuses with `no_binding`.
    unattendedApproval: session.options.unattendedApproval,
  });
}

/** Clear the shell-side LoopContext-lite for a run, at run settle (mirrors agentLoop.ts's own clearLoopContext discipline). Unknown runId → silent no-op. */
export function removeShellLoopContext(runId: string): void {
  const session = sessions.get(runId);
  if (!session) return;
  clearLoopContext(session.loopId);
}

// ── Dispatch entrypoint (P1-3B-3B) ───────────────────────────────────────

/**
 * Wire params for `agent.start` (and, for a start that carries its messages,
 * for `agent.run`) — mirrors `sidecar/src/agentLoopHost.ts`'s
 * `AgentRunParams` field-for-field. NEVER imported from there — `src/` must
 * never import from `sidecar/` (same discipline `frameApplier.ts`'s
 * independently-declared `PortFrame` type documents, P1-3b-2). Kept in sync
 * by hand; `handleAgentRun`'s own `parseAgentRunParams` validates the wire
 * shape defensively regardless of what this side sends.
 */
interface AgentRunParams {
  runId: string;
  clientMessageId: string;
  payloadDigest: string;
  conversationId: string;
  userMessage: string;
  options: {
    /**
     * PDF documents are pre-persisted into `conversationSnapshot.messages`
     * before dispatch. Do not send them again through options: that would put
     * redundant base64 on the shell→sidecar wire and create a second source of
     * truth for the same user turn.
     */
    blockedTools?: string[];
    allowedTools?: string[];
    authorizationScopeId?: string;
    runPermissionCeiling?: import('../permissions/runPermissionCeiling').RunPermissionCeiling;
    workspacePathSnapshot?: string | null;
    imContext?: IMContext;
    /** Who started the run; the sidecar loop derives its own interaction mode from it. */
    initiatedBy?: RunInitiator;
    prePersistedUserMessageId?: string;
  };
  orchestration: { route: RouteResult; systemPromptSections: PromptSection[] };
  conversationSnapshot: Conversation;
  indexEntrySnapshot?: ConversationMeta;
  /** The conversation's active skills, resolved here against the skill index (the sidecar has none). */
  activeSkillInfoSnapshot: ActiveSkillInfo[];
  settingsSnapshot: SettingsState;
  capsSnapshot?: { providerId: string; modelId: string; maxOutputTokens?: number; contextWindow?: number; contextWindowProbe?: number; isReasoningModel?: boolean };
  resolvedCreds: { apiKey: string; baseUrl: string | undefined; forceOpenAiCompatible: boolean };
  toolList: ReturnType<typeof toSerializableTool>[];
  planMode?: 'off' | 'planning' | 'approved';
  locale: string;
  /**
   * P1-3B-4 — a snapshot of the shell's SYSTEM queue entries for this
   * conversation, taken at dispatch time (see `buildAgentRunParams` below).
   * `agentLoopHost.ts`'s `handleAgentRun` seeds its own (real, but
   * previously-disconnected) `userInputQueue` instance from this,
   * id-preserved, so an internal wake-up staged before dispatch is picked up
   * by `agentLoop.ts`'s turn-1 selective system drain. User follow-ups never
   * cross this boundary; the shell starts them as independent runs.
   */
  queuedInputs?: { id: string; text: string; isSystem?: boolean }[];
  /**
   * Present when the sidecar reads this run's history from the conversation's
   * ledger: `conversationSnapshot.messages` is then empty on the wire and the
   * sidecar reads `messages.jsonl` up to this byte watermark
   * (`takeLedgerHistoryPoint`). Absent when the params carry the messages.
   */
  history?: { source: 'ledger'; ledgerWatermark: number };
}

/** Defensive validation of the `agent.run` response before trusting it as an `AgentLoopResult` — same discipline as subagentRunner.ts's `isSerializableSubagentResult`. A malformed response is treated identically to any other transport failure by the caller (same committed-flag fallback decision). */
function isAgentLoopResult(v: unknown): v is AgentLoopResult {
  if (typeof v !== 'object' || v === null) return false;
  const candidate = v as Record<string, unknown>;
  const allowedKeys = new Set(['reason', 'error', 'stopReason', 'messageTaken', 'upstream']);
  return Object.keys(candidate).every((key) => allowedKeys.has(key))
    && typeof candidate.reason === 'string'
    && AGENT_LOOP_EXIT_REASONS.has(candidate.reason as AgentLoopExitReason)
    && (candidate.error === undefined || typeof candidate.error === 'string')
    && (candidate.stopReason === undefined || candidate.stopReason === 'sidecar_unavailable')
    && (candidate.reason === 'error' || candidate.stopReason === undefined)
    && (candidate.reason === 'error' || candidate.error === undefined)
    && (candidate.messageTaken === undefined || typeof candidate.messageTaken === 'boolean')
    && (candidate.reason === 'error'
      ? typeof candidate.messageTaken === 'boolean'
      : candidate.messageTaken === undefined)
    && (candidate.reason === 'error' || candidate.upstream === undefined)
    && (candidate.upstream === undefined || isUpstreamErrorDetails(candidate.upstream));
}

function sanitizeReceivedAgentLoopResult(result: AgentLoopResult): AgentLoopResult {
  const upstream = normalizeUpstreamErrorDetails(result.upstream);
  const error = result.error === undefined
    ? undefined
    : sanitizeUntrustedLlmErrorText(result.error, getI18n().chat.errorEmptyBody);
  return {
    reason: result.reason,
    ...(error !== undefined ? { error } : {}),
    ...(result.stopReason !== undefined ? { stopReason: result.stopReason } : {}),
    ...(result.reason === 'error' ? { messageTaken: result.messageTaken } : {}),
    ...(upstream ? { upstream } : {}),
  } as AgentLoopResult;
}

interface AgentStartAck {
  version: 1;
  runId: string;
  clientMessageId: string;
  acceptedAt: number;
  state: 'accepted' | 'running' | 'terminal';
  replay: boolean;
  terminal?: AgentRunTerminal;
}

interface AgentRunStateResult {
  version: 1;
  runId: string;
  state: 'not_found' | 'accepted' | 'running' | 'terminal';
  terminal?: AgentRunTerminal;
}

function isAgentStartAck(value: unknown, runId: string, clientMessageId: string): value is AgentStartAck {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return candidate.version === 1
    && candidate.runId === runId
    && candidate.clientMessageId === clientMessageId
    && typeof candidate.acceptedAt === 'number'
    && (candidate.state === 'accepted' || candidate.state === 'running' || candidate.state === 'terminal')
    && typeof candidate.replay === 'boolean'
    && (candidate.terminal === undefined || isAgentRunTerminal(candidate.terminal));
}

function isAgentRunStateResult(value: unknown, runId: string): value is AgentRunStateResult {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return candidate.version === 1
    && candidate.runId === runId
    && (
      candidate.state === 'not_found'
      || candidate.state === 'accepted'
      || candidate.state === 'running'
      || candidate.state === 'terminal'
    )
    && (candidate.terminal === undefined || isAgentRunTerminal(candidate.terminal));
}

let runIdCounter = 0;
function generateRunId(): string {
  runIdCounter += 1;
  return `agl-${Date.now().toString(36)}-${runIdCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function digestRunPayload(value: string): string {
  let left = 0x811c9dc5;
  let right = 0x9e3779b9;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    left = Math.imul(left ^ code, 0x01000193);
    right = Math.imul(right ^ code, 0x85ebca6b);
  }
  return `rrp1-${value.length.toString(16)}-${(left >>> 0).toString(16).padStart(8, '0')}${(right >>> 0).toString(16).padStart(8, '0')}`;
}

function canonicalizeForRunDigest(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeForRunDigest);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (key === 'payloadDigest' || record[key] === undefined) continue;
      out[key] = canonicalizeForRunDigest(record[key]);
    }
    return out;
  }
  return value;
}

export function buildAgentRunPayloadDigest(params: unknown): string {
  return digestRunPayload(JSON.stringify(canonicalizeForRunDigest(params)));
}

/**
 * Replicates `runAgentLoop`'s own entry-sequence `settings`/
 * `settingsForModel` derivation EXACTLY (agentLoop.ts: `settings =
 * settingsReader.getSnapshot()`; `settingsForModel` = the per-conversation
 * model-pin overlay: `pinnedConv?.model ?? indexEntry?.model ??
 * settings.activeModel`) — read side by side with agentLoop.ts, not
 * guessed. Needed shell-side because `resolveEntryModel`/`resolveEffective
 * LlmCreds`/`precomputeOrchestration` all take this pinned-model-aware
 * snapshot, not the raw global settings.
 */
function resolveEntrySettings(conversationId: string): { settings: SettingsState; settingsForModel: SettingsState } {
  const settings = getSettingsReader().getSnapshot();
  const pinnedConv = getConversationReader().getConversation(conversationId);
  const baseModel =
    pinnedConv?.model ??
    getConversationReader().getIndexEntry(conversationId)?.model ??
    settings.activeModel;
  const settingsForModel: SettingsState =
    baseModel === settings.activeModel ? settings : { ...settings, activeModel: baseModel };
  return { settings, settingsForModel };
}

async function establishAgentStart(
  params: AgentRunParams,
  session: RunSession,
): Promise<AgentStartAck> {
  const accept = (raw: unknown): AgentStartAck => {
    if (!isAgentStartAck(raw, params.runId, params.clientMessageId)) {
      throw new Error('agent.start response did not match the expected acknowledgement shape');
    }
    session.accepted = true;
    updateSessionMessageState(session, raw.state === 'running' ? 'running' : 'accepted');
    markRuntimeRunStage(params.runId, raw.state === 'running' ? 'running' : 'accepted');
    traceRuntimeEvent('renderer.agent_start_accepted', {
      runId: params.runId,
      clientMessageId: params.clientMessageId,
      executionPath: 'sidecar',
      stage: raw.state,
      replayCount: raw.replay ? 1 : 0,
      acceptedAt: raw.acceptedAt,
    });
    if (raw.terminal) handleAgentTerminal(raw.terminal);
    return raw;
  };

  const ackBudget = agentStartAckBudget(params);
  try {
    return accept(await sidecarRequest('agent.start', params, ackBudget));
  } catch (startError) {
    // Neither of these can succeed by asking again with the same bytes: an
    // oversize start, and a start whose history the sidecar could not read at
    // the watermark it was given. No state query, no replay (#549 M2 — the
    // oversize case used to cost 2 more full sends).
    if (isPayloadTooLargeError(startError) || parseHistoryUnavailableError(startError)) throw startError;
    traceRuntimeEvent('renderer.agent_start_ack_missing', {
      runId: params.runId,
      clientMessageId: params.clientMessageId,
      executionPath: 'sidecar',
      stage: 'querying_state',
      errorType: runtimeErrorType(startError),
    });

    try {
      const rawState = await sidecarRequest(
        'run.getState',
        { runId: params.runId },
        AGENT_STATE_QUERY_TIMEOUT_MS,
      );
      if (!isAgentRunStateResult(rawState, params.runId)) {
        throw new Error('run.getState response did not match the expected shape', { cause: startError });
      }
      if (rawState.state !== 'not_found') {
        if (rawState.terminal) handleAgentTerminal(rawState.terminal);
        return accept({
          version: 1,
          runId: params.runId,
          clientMessageId: params.clientMessageId,
          acceptedAt: Date.now(),
          state: rawState.state === 'terminal' ? 'terminal' : rawState.state,
          replay: true,
          ...(rawState.terminal ? { terminal: rawState.terminal } : {}),
        });
      }
    } catch (stateError) {
      logger.warn('run state query failed after missing start ACK; replaying idempotent start', {
        runId: params.runId,
        error: stateError instanceof Error ? stateError.message : String(stateError),
      });
    }

    // Same runId/clientMessageId/payloadDigest: the sidecar either accepts it
    // once or replays the existing fact. It can never execute twice.
    return accept(await sidecarRequest('agent.start', params, ackBudget));
  }
}

type TransportRecovery =
  | { action: 'terminal'; terminal: AgentRunTerminal }
  | { action: 'reattach' }
  | { action: 'replay_execution' }
  | { action: 'not_found' }
  | { action: 'unavailable' };

function recoveryDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function queryRunForTransportRecovery(
  params: AgentRunParams,
): Promise<TransportRecovery> {
  const mirrored = await getElectronSidecarRunFact(params.runId);
  if (mirrored?.state === 'terminal' && isAgentRunTerminal(mirrored.terminal)) {
    return { action: 'terminal', terminal: mirrored.terminal };
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (getSidecarStatus() === 'running') {
      try {
        const raw = await sidecarRequest(
          'run.getState',
          { runId: params.runId },
          AGENT_STATE_QUERY_TIMEOUT_MS,
        );
        if (isAgentRunStateResult(raw, params.runId)) {
          if (raw.terminal) return { action: 'terminal', terminal: raw.terminal };
          if (raw.state === 'running') return { action: 'reattach' };
          if (raw.state === 'accepted') return { action: 'replay_execution' };
          if (raw.state === 'not_found') return { action: 'not_found' };
        }
      } catch {
        // The supervisor may be between process generations. Bounded retry
        // below; no user work is replayed until a concrete state is known.
      }
    }
    if (attempt < 3) await recoveryDelay(500 * attempt);
  }
  return { action: 'unavailable' };
}

async function waitForReattachedTerminal(
  params: AgentRunParams,
  session: RunSession,
): Promise<AgentRunTerminal> {
  let unavailableChecks = 0;
  while (true) {
    const tick = recoveryDelay(2_000).then(() => ({ kind: 'tick' as const }));
    const terminal = session.terminalPromise!.then((value) => ({ kind: 'terminal' as const, value }));
    const outcome = await Promise.race([terminal, tick]);
    if (outcome.kind === 'terminal') return outcome.value;
    if (session.shellAbortController.signal.aborted) {
      throw session.shellAbortController.signal.reason ?? new Error('Agent run aborted while reattaching');
    }
    const recovery = await queryRunForTransportRecovery(params);
    if (recovery.action === 'terminal') {
      handleAgentTerminal(recovery.terminal);
      return recovery.terminal;
    }
    if (recovery.action === 'not_found') {
      throw new Error('Sidecar lost an accepted agent run before terminal state was observed');
    }
    if (recovery.action === 'unavailable') {
      unavailableChecks += 1;
      if (unavailableChecks >= MAX_REATTACH_UNAVAILABLE_CHECKS) {
        throw new SidecarRunStateUnavailableError();
      }
    } else {
      unavailableChecks = 0;
    }
  }
}

/**
 * Whether this dispatch lets the sidecar read the history from the ledger.
 * One rule, asked once per dispatch: the running sidecar announced the
 * capability in its handshake. A sidecar that does not announce it — an older
 * build, or one started with `ABU_AGENT_START_PROTOCOL=1`
 * (`sidecar/src/handshake.ts`) — gets the form that carries the messages. A
 * failure of the chosen form is never answered by sending the other one.
 */
function agentStartReadsHistoryFromLedger(): boolean {
  return sidecarHasCapability(CAPABILITY_AGENT_START_HISTORY_FROM_LEDGER);
}

/**
 * A user image reaches a sidecar that reads the ledger only through the file
 * its `filePath` names: the ledger row keeps the path and drops the bytes.
 * `buildUserMessageContent` leaves `filePath` undefined when the file could
 * not be written, and such a turn is refused here, before anything is
 * dispatched, with the same reason a failed message write gives.
 */
function assertUserImagesAreOnDisk(content: string | MessageContent[]): void {
  if (typeof content === 'string') return;
  if (content.some((block) => block.type === 'image' && !block.filePath)) {
    throw new Error(getI18n().chat.messageSaveFailed);
  }
}

/** What `agent.run` carries: three ids for a ledger start, the start's own params otherwise. */
function agentRunRequestFor(params: AgentRunParams): unknown {
  return params.history
    ? { runId: params.runId, clientMessageId: params.clientMessageId, payloadDigest: params.payloadDigest }
    : params;
}

/**
 * The acknowledgement budget of one `agent.start`, closed over the ledger this
 * start asks the sidecar to read. Both sends of a start use the same instance,
 * so the replay is judged by the budget the first send was judged by.
 */
function agentStartAckBudget(params: AgentRunParams): (encodedBytes: number) => number {
  const ledgerWatermarkBytes = params.history?.ledgerWatermark ?? 0;
  return (encodedBytes: number) => agentStartAckBudgetMs(encodedBytes, ledgerWatermarkBytes);
}

/**
 * Build the `agent.run` wire params — the shell-side "frozen snapshot"
 * projection of everything `runAgentLoop` would otherwise resolve
 * in-process (design doc §4's `AgentRunParams` contract,
 * P1-3B-3A-REPORT.md §4). Every field is resolved ONCE here, at dispatch
 * time (anti-bleed discipline — same principle as subagentRunner.ts's
 * `buildSubagentRunParams`) — frozen for the whole run.
 *
 * Throws if `resolveEffectiveLlmCreds` throws (enterprise gateway
 * unavailable — `EnterpriseLlmUnavailableError`), if the conversation record
 * is missing, if the history point cannot be taken, or if the turn carries an
 * image that never reached disk on the ledger path. The caller
 * (`runAgentLoopDispatched`) treats each of them as
 * a pre-accept failure (#549): the user row ends `failed` with the reason
 * from `paramsBuildDisplayMessage` and the existing Retry. Nothing is re-run
 * in this renderer, so this function still does not duplicate the loop's
 * error-shaping logic (same discipline as subagentRunner.ts's
 * `buildSubagentRunParams`).
 *
 * Deliberately does NOT replicate the loop's OWN "no API key configured"
 * early-return gate (`providerRequiresApiKey(settingsForModel) &&
 * !getActiveApiKey(settingsForModel)`, agentLoop.ts's entry) — that gate
 * has no THROWING failure mode (`resolveEffectiveLlmCreds` returns an
 * empty-string `apiKey` unchanged in personal mode; it only throws for the
 * enterprise-gateway-unavailable case). Dispatching normally and letting
 * the SIDECAR's own unchanged `runAgentLoop` hit that exact gate (writing
 * the identical "configure an API key" conversation turn, via the SAME
 * settings mirror this function's `settingsSnapshot` seeds) is correct and
 * avoids a third hand-copy of that specific check.
 */
async function buildAgentRunParams(
  runId: string,
  clientMessageId: string,
  conversationId: string,
  userMessage: string,
  options: AgentLoopOptions | undefined,
  abortSignal?: AbortSignal,
): Promise<AgentRunParams> {
  const initialConversationSnapshot = getConversationReader().getConversation(conversationId);
  if (!initialConversationSnapshot) {
    throw new Error(`buildAgentRunParams: no conversation record for "${conversationId}"`);
  }
  const indexEntrySnapshot = getConversationReader().getIndexEntry(conversationId);

  const { settingsForModel } = resolveEntrySettings(conversationId);

  // Single source with runAgentLoop's own entry derivation AND
  // entryOrchestration.ts's precomputeOrchestration — see
  // resolveEntryModel.ts's doc for why this is the third (not a fourth,
  // hand-copied) caller of the same pure formula.
  const precomputeToolContext = attachTrustedSkillCommandApproval({
    operationOwner: options?.operationOwner,
    abortSignal,
    workspacePath: resolveToolContextWorkspacePath(
      options,
      initialConversationSnapshot,
      getWorkspaceReader().getCurrentPath(),
    ),
    conversationId,
    loopId: runId,
    interactionMode: deriveRunInteractionMode({
      authorizationScopeId: options?.authorizationScopeId,
      runPermissionCeiling: options?.runPermissionCeiling,
      imContext: options?.imContext,
      triggerId: initialConversationSnapshot.triggerId,
      scheduledTaskId: initialConversationSnapshot.scheduledTaskId,
      initiatedBy: options?.initiatedBy,
    }),
    initiatedBy: options?.initiatedBy,
    permissionMode: effectivePermissionMode(initialConversationSnapshot.permissionMode),
    authorizationScopeId: options?.authorizationScopeId,
    runPermissionCeiling: options?.runPermissionCeiling,
  }, {
    commandConfirmCallback: options?.commandConfirmCallback ?? requestCommandConfirmation,
    filePermissionCallback: options?.filePermissionCallback ?? requestFilePermission,
  });
  const orchestration = await precomputeOrchestration(
    conversationId,
    userMessage,
    options?.imContext,
    { settingsForModel },
    abortSignal,
    precomputeToolContext,
  );
  if (orchestration.route.team?.requirePlanApproval && precomputeToolContext.interactionMode !== 'background') {
    setPlanMode(conversationId, 'planning');
  }
  const { effectiveModelId, provider } = resolveEntryModel(orchestration.route, settingsForModel);

  // May throw — propagates to the caller, see this function's doc.
  const resolvedCreds = resolveEffectiveLlmCreds(
    getActiveApiKey(settingsForModel),
    getActiveProvider(settingsForModel)?.baseUrl || undefined,
  );

  let capsSnapshot: AgentRunParams['capsSnapshot'];
  if (provider) {
    const discovered = getCapsPort().get(provider.id, effectiveModelId);
    if (discovered) {
      capsSnapshot = {
        providerId: provider.id,
        modelId: effectiveModelId,
        maxOutputTokens: discovered.maxOutputTokens,
        contextWindow: discovered.contextWindow,
        contextWindowProbe: discovered.contextWindowProbe,
        isReasoningModel: discovered.isReasoningModel,
      };
    }
  }

  const toolList = getToolInvoker().getAllTools().map(toSerializableTool);

  const userContent = await buildUserMessageContent(
    conversationId,
    orchestration.route.cleanInput,
    options?.images,
  );
  const historyFromLedger = agentStartReadsHistoryFromLedger();
  if (historyFromLedger) assertUserImagesAreOnDisk(userContent);
  useChatStore.getState().updateUserMessageRun(conversationId, clientMessageId, {
    state: 'pending',
    content: userContent,
    skill: orchestration.route.type === 'skill' && orchestration.route.skill ? {
      name: orchestration.route.skill.name,
      description: orchestration.route.skill.description,
    } : undefined,
    delegateAgent: orchestration.route.type === 'delegate' && orchestration.route.delegateAgent ? {
      name: orchestration.route.delegateAgent.name,
      description: orchestration.route.delegateAgent.description,
    } : undefined,
  });
  await waitForConversationPersistence(conversationId);
  const conversationSnapshot = getConversationReader().getConversation(conversationId);
  if (!conversationSnapshot) {
    throw new Error(`buildAgentRunParams: conversation "${conversationId}" disappeared before dispatch`);
  }
  const workspacePathSnapshot = resolveToolContextWorkspacePath(
    options,
    conversationSnapshot,
    getWorkspaceReader().getCurrentPath(),
  );

  // The watermark covers all prior history, any promoted stream-snapshot
  // revision, and this turn's user row in its routed form: the barrier above
  // has awaited that row's write, and a rejected write has already thrown.
  const history = historyFromLedger
    ? { source: 'ledger' as const, ledgerWatermark: (await takeLedgerHistoryPoint(conversationId)).ledgerWatermark }
    : undefined;

  // Snapshot only internal system wake-ups for this conversation at dispatch
  // time. User follow-ups remain shell-side until the current run terminates.
  const queuedInputs = getQueuedInputs(conversationId).filter((qi) => qi.isSystem).map((qi) => ({
    id: qi.id,
    text: qi.text,
    ...(qi.isSystem ? { isSystem: qi.isSystem } : {}),
  }));

  const paramsWithoutDigest: Omit<AgentRunParams, 'payloadDigest'> = {
    runId,
    clientMessageId,
    conversationId,
    userMessage,
    options: {
      blockedTools: options?.blockedTools,
      allowedTools: options?.allowedTools,
      authorizationScopeId: options?.authorizationScopeId,
      runPermissionCeiling: options?.runPermissionCeiling,
      workspacePathSnapshot,
      imContext: options?.imContext,
      initiatedBy: options?.initiatedBy,
      prePersistedUserMessageId: clientMessageId,
    },
    orchestration,
    // Freeze the entry provider/model onto the wire snapshot. A model switch
    // while message persistence is in flight belongs to the next run and must
    // not be combined with this run's already-resolved credentials.
    conversationSnapshot: history
      ? { ...conversationSnapshot, workspacePath: workspacePathSnapshot, model: settingsForModel.activeModel, messages: [] } as Conversation
      : await prepareConversationSnapshotForSidecarWire({
          ...conversationSnapshot,
          workspacePath: workspacePathSnapshot,
          model: settingsForModel.activeModel,
        } as Conversation, abortSignal),
    indexEntrySnapshot: indexEntrySnapshot as ConversationMeta | undefined,
    activeSkillInfoSnapshot: resolveActiveSkillInfo(conversationSnapshot.activeSkills),
    settingsSnapshot: settingsForModel,
    capsSnapshot,
    resolvedCreds,
    toolList,
    planMode: getPlanMode(conversationId),
    locale: getLocale(),
    queuedInputs,
    ...(history ? { history } : {}),
  };
  const payloadDigest = buildAgentRunPayloadDigest(paramsWithoutDigest);
  return { ...paramsWithoutDigest, payloadDigest };
}

/**
 * `runAgentLoopDispatched` — the drop-in dispatch entrypoint. IDENTICAL
 * signature to `runAgentLoop` (design doc §4: "selectAgentLoopRunner only
 * `'running'` walks sidecar... 8 caller-side call sites all switch line" —
 * the 4th reuse of the `selectChatAdapter`/`runSubagent` zero-risk-switch
 * shape). Every existing caller of `runAgentLoop` switches to this.
 *
 * - Web preview / unit tests (no desktop process bridge,
 *   `isInProcessAgentEnvironment()`) → `runAgentLoop` in this renderer. This
 *   is an environment choice, never a recovery path.
 * - Electron → concurrency guard, durable user row, wait for the sidecar
 *   (≤60s, visible), build params, `agent.start` + `agent.run`.
 *
 * ## Concurrency guard
 *
 * `runAgentLoop`'s own in-process guard (`hasAbortController(conversationId)`
 * + `enqueueUserInput`) lives INSIDE `agentLoop.ts`, which for a
 * sidecar-dispatched run executes sidecar-side — but the sidecar's
 * `agentLoopHost.ts` gives each `agent.run` REQUEST its OWN fresh
 * `abortRegistry` (a `Map` scoped to that ONE `handleAgentRun` call, not the
 * conversation), so a SECOND `agent.run` dispatch for the same
 * conversationId would never trip that guard — it would just start a
 * second, fully independent sidecar-side loop racing the first. This
 * function replicates the guard SHELL-SIDE across BOTH venues a "loop is
 * already live for this conversation" can mean:
 *   1. An existing sidecar RunSession (this module's own `sessions`
 *      registry) → stage the message into that run via the NEW
 *      `agent.enqueueInput` notification (sidecar applies it to its own
 *      `userInputQueue.ts`, unchanged/sidecar-resident — see
 *      `agentLoopHost.ts`'s `handleAgentEnqueueInput`).
 *   2. An existing IN-PROCESS run for this conversationId (the real
 *      `AbortRegistry`, e.g. the sidecar came up mid-run, or a narrow race
 *      between the two paths) → stage directly via the real
 *      `enqueueUserInput` (same call the in-process guard itself makes).
 * Same staging preconditions as the in-process guard: interactive-desktop
 * only and non-empty trimmed text. Attachments cannot be represented by the
 * current text-only mid-run queue, so an attachment send is rejected while
 * preserving the composer draft; it must never start a concurrent run.
 *
 * ## Failure discipline (#549)
 *
 * Nothing is ever re-run in-process. Before the sidecar accepts the run
 * (params build failure, sidecar unavailable, transport failure, oversize
 * payload, unreadable history) the user row ends `failed` with a reason and
 * Retry. The form of `agent.start` is chosen once per dispatch from the
 * sidecar's capability list, and a failed start is never repeated in the other
 * form. After accept,
 * the existing recovery (state query, one replay while uncommitted,
 * reattach) runs; if it cannot settle, the run ends with a visible error.
 * The user's turn is never resent automatically.
 */
async function runSingleAgentLoopDispatchedWithOwnership(
  conversationId: string,
  userMessage: string,
  ownership: { messageTaken: boolean },
  markPrepared: () => void,
  options?: AgentLoopOptions,
): Promise<AgentLoopDispatchResult> {
  // A redo holds the conversation while it restores files and starts its own
  // run. Every other dispatch waits here first, so the guard below reads the
  // conversation as it is once the redo's run is registered (or has stopped).
  await waitForConversationStarts(conversationId, options?.startHold);
  if (sendsBeingRead()) await sendsBeingRead();
  const reader = getConversationReader();
  const entryConversation = reader.getConversation(conversationId);
  if (!locallyWritable(conversationId, entryConversation, reader.getIndexEntry(conversationId))) {
    return { reason: 'error', error: getI18n().cloudRun.localDispatchUnavailable, messageTaken: false };
  }
  const inProcessEnvironment = isInProcessAgentEnvironment();

  // ── Concurrency guard — see doc above for the two-venue rationale. This
  // runs before venue selection so a renderer-hosted run cannot bypass the
  // same one-live-run-per-conversation invariant.
  {
    const runningConv = entryConversation;
    const hasAttachments = Boolean(options?.images?.length);
    const stageable = (userMessage.trim().length > 0 || Boolean(options?.imageEditRequest)) && !hasAttachments;
    const getBusyError = (): string => hasAttachments
      ? getI18n().chat.attachmentDuringRun
      : getI18n().chat.conversationBusy;
    const runningSession = findJoinableRunSessionForConversation(conversationId);
    if (runningSession?.runId) {
      const interactive = isInteractiveDesktop(options, runningConv);
      if (!interactive || hasAttachments || !stageable) {
        return { reason: 'error', error: getBusyError(), messageTaken: false };
      }
      if (stageable) {
        if (options?.requireNewRun) {
          return {
            reason: 'error',
            error: 'A restricted recovery run cannot join an existing agent loop',
            messageTaken: false,
          };
        }
        // A queued hand-off was typed for an earlier run: it goes back for
        // after this one (`AgentLoopOptions.queuedHandoff`) and never steers it.
        if (options?.queuedHandoff) {
          requeueUserInput(conversationId, options.queuedHandoff);
        } else if (options?.imageEditRequest) {
          enqueueUserInput(conversationId, userMessage, false, options.teamConfirmationRetryId, options.continuesTeamTask, options.imageEditRequest);
          options.onMessageTaken?.(options.imageEditRequest.messageId);
        } else if (options?.teamConfirmationRetryId || options?.continuesTeamTask) {
          enqueueUserInput(conversationId, userMessage, false, options.teamConfirmationRetryId, options.continuesTeamTask);
        } else enqueueUserInput(conversationId, userMessage);
        return { reason: 'enqueued' };
      }
    }
    if (runningConv?.status === 'running' && getAbortRegistry().hasAbortController(conversationId)) {
      const interactive = isInteractiveDesktop(options, runningConv);
      if (!interactive || hasAttachments || !stageable) {
        return { reason: 'error', error: getBusyError(), messageTaken: false };
      }
      if (stageable) {
        if (options?.requireNewRun) {
          return {
            reason: 'error',
            error: 'A restricted recovery run cannot join an existing agent loop',
            messageTaken: false,
          };
        }
        // A live IN-PROCESS run for this conversation — stage into ITS
        // queue via the same real function the in-process guard itself
        // calls (userInputQueue.ts); a queued hand-off goes back for after it.
        if (options?.queuedHandoff) {
          requeueUserInput(conversationId, options.queuedHandoff);
        } else if (options?.imageEditRequest) {
          enqueueUserInput(conversationId, userMessage, false, options.teamConfirmationRetryId, options.continuesTeamTask, options.imageEditRequest);
          options.onMessageTaken?.(options.imageEditRequest.messageId);
        } else if (options?.teamConfirmationRetryId || options?.continuesTeamTask) {
          enqueueUserInput(conversationId, userMessage, false, options.teamConfirmationRetryId, options.continuesTeamTask);
        } else enqueueUserInput(conversationId, userMessage);
        return { reason: 'enqueued' };
      }
    }
  }

  // Settle the loop identity before choosing an execution venue. The Windows
  // foreground snapshot is task-scoped, so an in-process run, a sidecar run,
  // and any safe pre-commit fallback must all use this exact same identifier.
  const ownedLoopId = options?.loopId ?? generateRunId();
  const existingHandoffMessage = options?.handoffMessageId && entryConversation?.messages.find(message =>
    message.id === options?.handoffMessageId && message.runId === ownedLoopId && message.role === 'user');
  options = { ...options, loopId: ownedLoopId };
  if (isInteractiveDesktop(options, entryConversation)) {
    try {
      const { captureComputerUseTurnTarget } = await import('../computer-use/windowProtocol');
      await captureComputerUseTurnTarget(conversationId, ownedLoopId);
    } catch (error) {
      // This snapshot is an optional selector. A named-app/window_ref request
      // can still resolve explicitly, so capture transport failure must not
      // prevent the model run from starting.
      logger.debug('computer-use turn target capture unavailable', {
        conversationId,
        runId: ownedLoopId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // A team conversation's task spans every run the confirmation strip starts;
  // any other run (a request the user typed, a schedule, an IM message)
  // starts a new task and retires the previous one's rules and bounds.
  const teamTask = entryConversation?.teamId
    ? useTeamConfirmationStore.getState().beginTask(conversationId,
      Boolean(options.teamConfirmationRetryId || options.continuesTeamTask))
    : undefined;
  if (teamTask?.retiredTaskId) {
    clearRunBounds(teamTask.retiredTaskId);
    browserDenialStreaksByTask.delete(teamTask.retiredTaskId);
  }
  useTeamConfirmationStore.getState().beginRetry(conversationId, ownedLoopId, options.teamConfirmationRetryId);
  // The record of what this turn changes on disk is a side write, handled like
  // the output snapshots in toolExecutor.ts: a failure is logged and never
  // decides whether or how the turn runs. Each venue awaits it once its run is
  // registered and before the run can write, so the workspace is listed first.
  // Awaits do run between the concurrency guard and the registration (the
  // computer-use target capture, the in-process browser runtime), so the guard
  // alone does not keep a second dispatch out. During a redo the start hold
  // awaited at the top of this function does: other dispatches wait there
  // until the redo's run is registered or the redo has stopped.
  const turnChangesScopeId = options.authorizationScopeId;
  const beginTurnRecord = (): Promise<void> => beginTurnChanges(
    conversationId,
    ownedLoopId,
    entryConversation?.workspacePath ?? null,
    {
      scopeId: turnChangesScopeId,
      operationOwner: options.operationOwner,
      isConversationPresent: () => Boolean(useChatStore.getState().conversations[conversationId]),
    },
  ).catch((error: unknown) => {
    logger.warn('turn changes: begin failed', {
      conversationId,
      runId: ownedLoopId,
      errorType: runtimeErrorType(error),
    });
  });
  let steeringDuringStartup = false;
  try {
  if (inProcessEnvironment) {
    // Environment choice (web preview / unit tests): there is no desktop
    // process bridge, so the loop runs in this renderer. Not a failure
    // fallback — Electron never reaches this branch (#549).
    options.onHandoffDispatchReady?.();
    await ensureBuiltinBrowserRuntime();
    // The loop registers its own run, so this venue begins the record last
    // before handing over to it.
    await beginTurnRecord();
    let localUserMessageId: string | undefined;
    try {
      const result = await runAgentLoop(
        conversationId,
        userMessage,
        rendererRuntimeOptions({ ...options, ...(teamTask ? { teamTaskId: teamTask.taskId } : {}),
          ...(existingHandoffMessage ? { prePersistedUserMessageId: existingHandoffMessage.id } : {}) }, (messageId) => {
          ownership.messageTaken = true;
          localUserMessageId = messageId;
          if (messageId) {
            useChatStore.getState().updateUserMessageRun(conversationId, messageId, {
              state: 'running',
            });
          }
        }),
      );
      if (localUserMessageId) {
        const upstream = result.reason === 'error'
          ? normalizeUpstreamErrorDetails(result.upstream)
          : undefined;
        const error = result.reason === 'error' && result.error
          ? sanitizeUntrustedLlmErrorText(
              result.error,
              upstream?.summary ?? (upstream ? `HTTP ${upstream.status}` : getI18n().chat.errorEmptyBody),
            )
          : undefined;
        useChatStore.getState().updateUserMessageRun(conversationId, localUserMessageId, {
          state: terminalStateForAgentLoopResult(result),
          ...(error ? { error } : {}),
          ...(upstream ? { errorDetails: upstream } : {}),
        });
        await waitForConversationPersistence(conversationId);
      }
      return result;
    } catch (error) {
      if (localUserMessageId) {
        const errorRecord = error && typeof error === 'object'
          ? error as { message?: unknown; upstream?: unknown }
          : undefined;
        const upstream = normalizeUpstreamErrorDetails(errorRecord?.upstream);
        const rawMessage = typeof errorRecord?.message === 'string'
          ? errorRecord.message
          : String(error);
        useChatStore.getState().updateUserMessageRun(conversationId, localUserMessageId, {
          state: 'failed',
          error: sanitizeUntrustedLlmErrorText(
            rawMessage,
            upstream?.summary ?? (upstream ? `HTTP ${upstream.status}` : getI18n().chat.errorEmptyBody),
          ),
          ...(upstream ? { errorDetails: upstream } : {}),
        });
        await waitForConversationPersistence(conversationId);
      }
      throw error;
    } finally {
      // Settlement seal for the IN-PROCESS path: `runAgentLoop` has returned,
      // so this run can no longer start another tool — the same point the
      // sidecar path seals in its own `finally` below. Both ways a run ends
      // (it finished; the user pressed Stop, which aborts the controller and
      // makes the loop return) come through here, and each run reaches exactly
      // one of the two seals, so the bridge is told once. No run key: this is
      // the conversation's own loop, which the bridge reads as `main`.
      releaseRunBrowserTabClaims(conversationId);
      // The loop ends its own steering on every way it returns; a throw that
      // escaped it must not leave typed messages bound to a run that is gone.
      endSteeringRun(conversationId, ownedLoopId);
    }
  }

  ensureHandlersRegistered();

  const runId = ownedLoopId;
  const clientMessageId = options?.imageEditRequest?.messageId ?? options?.handoffMessageId ?? `msg-${runId}`;
  logger.debug('agent-loop path selected', { path: 'sidecar', runId, conversationId });
  const runtimeStartedAt = Date.now();
  startRuntimeRun(runId, 'sidecar', 'local_message_persisting', conversationId);

  const abortRegistry = getAbortRegistry();
  abortRegistry.clearAbortController(conversationId);
  const shellAbortController = abortRegistry.getAbortController(conversationId);
  options?.onAbortControllerReady?.(shellAbortController);
  const shellChatDelta = getChatDelta();
  if (existingHandoffMessage) {
    useChatStore.getState().updateUserMessageRun(conversationId, clientMessageId, { state: 'pending' });
  } else useChatStore.getState().addMessage(conversationId, {
    id: clientMessageId,
    clientMessageId,
    runId,
    runState: 'pending',
    role: 'user',
    content: userMessage,
    ...(options?.imageEditRequest ? { imageEditRequest: options.imageEditRequest } : {}),
    timestamp: runtimeStartedAt,
    loopId: runId,
    // Goal mode: an automatic round opens with an internal row, rendered as a
    // round marker rather than a user bubble (see AgentLoopOptions.goalRound).
    ...(options?.hiddenHandoffMessage ? { isSystem: true } : {}),
    ...(options?.goalRound ? { isSystem: true, goalRound: options.goalRound } : {}),
  });
  ownership.messageTaken = true;
  // The documented onMessageTaken contract ("invoked once the initial user
  // message is present in the transcript") applies to the sidecar path too —
  // the shell row was just added above.
  options?.onMessageTaken?.(clientMessageId);
  // The composer can receive a correction as soon as it shows this run,
  // including while the row is saving and the sidecar is starting.
  if (isInteractiveDesktop(options, entryConversation)) {
    beginSteeringRun(conversationId, runId);
    steeringDuringStartup = true;
  }
  shellChatDelta.setConversationStatus(conversationId, 'running');
  await beginTurnRecord();
  try {
    await waitForConversationPersistence(conversationId);
  } catch (error) {
    const displayMessage = getI18n().chat.messageSaveFailed;
    useChatStore.getState().updateUserMessageRun(conversationId, clientMessageId, {
      state: 'failed',
      error: displayMessage,
    });
    abortRegistry.clearAbortController(conversationId);
    shellChatDelta.setConversationStatus(conversationId, 'error');
    traceRuntimeEvent('renderer.local_message_persist_failed', {
      runId,
      clientMessageId,
      executionPath: 'sidecar',
      stage: 'local_message_persist_failed',
      outcome: 'error',
      errorType: runtimeErrorType(error),
      durationMs: Date.now() - runtimeStartedAt,
    });
    finishRuntimeRun(runId);
    // Let the failed lifecycle replacement attempt settle in the background;
    // execution remains fenced regardless of whether the disk is still down.
    void waitForConversationPersistence(conversationId).catch(() => undefined);
    return { reason: 'error', error: displayMessage, messageTaken: true };
  }
  markRuntimeRunStage(runId, 'local_message_persisted');
  traceRuntimeEvent('renderer.local_message_persisted', {
    runId,
    clientMessageId,
    executionPath: 'sidecar',
    stage: 'local_message_persisted',
    durationMs: Date.now() - runtimeStartedAt,
  });

  // #549: the venue is decided AFTER the row is durable and BEFORE any work is
  // built for it. A cold or restarting sidecar is waited for (≤60s, under the
  // turn's own 「思考中」 row); a dead one fails this send visibly instead of
  // silently running here. `allowRestart` is spent only for a human-initiated
  // send — see the helper.
  try {
    await waitForSidecarVenue({
      signal: shellAbortController.signal,
      allowRestart: mayRestartSidecarForSend(options),
    });
  } catch (err) {
    if (shellAbortController.signal.aborted) {
      return finalizePreDispatchInterruptedRun(
        conversationId,
        clientMessageId,
        runId,
        'waiting_for_sidecar',
        runtimeStartedAt,
        shellAbortController.signal,
      );
    }
    return finalizePreAcceptFailure({
      conversationId,
      clientMessageId,
      runId,
      runtimeStartedAt,
      kind: 'sidecar_unavailable',
      displayMessage: getI18n().chat.sidecarNotReady,
      stage: 'sidecar_unavailable',
      errorType: err instanceof SidecarUnavailableError ? `sidecar_${err.reason}` : runtimeErrorType(err),
      userMessage,
      images: options?.images,
    });
  }

  traceRuntimeEvent('renderer.agent_params_build_started', {
    runId,
    executionPath: 'sidecar',
    stage: 'building_params',
  });

  // Skill inline commands execute while the system prompt is precomputed, so
  // the task controller and visible conversation ownership must exist before
  // buildAgentRunParams starts. This closes the rapid double-send window:
  // ChatInput shows Stop, while another textual send is routed into the queue.
  let params: AgentRunParams;
  try {
    // Browser readiness and prompt preparation happen only after the user
    // message is visible and durable, so either operation can fail without
    // making the user's input disappear.
    options?.onHandoffDispatchReady?.();
    await ensureBuiltinBrowserRuntime();
    params = await buildAgentRunParams(
      runId,
      clientMessageId,
      conversationId,
      userMessage,
      options,
      shellAbortController.signal,
    );
    markRuntimeRunStage(runId, 'params_built');
    traceRuntimeEvent('renderer.agent_params_build_completed', {
      runId,
      executionPath: 'sidecar',
      stage: 'params_built',
      ...(params.history ? { ledgerWatermarkBytes: params.history.ledgerWatermark } : {}),
      durationMs: Date.now() - runtimeStartedAt,
    });
  } catch (err) {
    const wasAborted = shellAbortController.signal.aborted;
    if (wasAborted) {
      return finalizePreDispatchInterruptedRun(
        conversationId,
        clientMessageId,
        runId,
        'params_build_aborted',
        runtimeStartedAt,
        shellAbortController.signal,
      );
    }
    // Failed before any dispatch. Nothing ran in either venue (#549), so the
    // row ends failed with its reason and Retry — and, like the other
    // pre-dispatch exits, this seals no browser-tab settlement because no run
    // ever claimed a tab. `finalizePreAcceptFailure` clears the abort
    // controller and idles the conversation.
    logger.warn('agent-loop dispatch params build failed', {
      runId,
      conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
    // A ledger that could not be brought level with what the user sees is the
    // same root cause as a history the sidecar could not read; the reason tells
    // the two apart. No byte counts: nothing was measured on this side.
    const ledgerNotLevel = err instanceof Error && err.name === 'LedgerHistoryPointError';
    return finalizePreAcceptFailure({
      conversationId,
      clientMessageId,
      runId,
      runtimeStartedAt,
      kind: 'dispatch_failed',
      displayMessage: paramsBuildDisplayMessage(err),
      stage: ledgerNotLevel ? 'history_unavailable' : 'params_build_failed',
      errorType: runtimeErrorType(err),
      ...(ledgerNotLevel ? { reason: 'ledger_not_level' } : {}),
      userMessage,
      images: options?.images,
    });
  }
  if (shellAbortController.signal.aborted) {
    return finalizePreDispatchInterruptedRun(
      conversationId,
      clientMessageId,
      runId,
      'before_dispatch',
      runtimeStartedAt,
      shellAbortController.signal,
    );
  }

  // ── Shell-side session + abort wiring ────────────────────────────────
  // The controller above is the SAME controller the UI's existing Stop
  // button already targets via the real AbortRegistry
  // (chatStore.ts's `abortControllers` map), so the Stop button needs ZERO
  // changes (design doc §3's abortRegistry row) — its `.abort()` call fires
  // the listener below, which forwards to the sidecar.
  let resolveTerminal!: (terminal: AgentRunTerminal) => void;
  const terminalPromise = new Promise<AgentRunTerminal>((resolve) => {
    resolveTerminal = resolve;
  });
  const session: RunSession = {
    agentToolPolicy: agentToolPolicyForRoute(params.orchestration.route),
    teamSnapshot: captureTeamExecutionSnapshot(params.conversationSnapshot.teamId, params.orchestration.route.team),
    conversationId,
    loopId: runId, // same id as runId by convention — see agentLoop.ts's AgentLoopOptions.loopId doc.
    interactionMode: deriveRunInteractionMode({
      authorizationScopeId: options?.authorizationScopeId,
      runPermissionCeiling: options?.runPermissionCeiling,
      imContext: options?.imContext,
      triggerId: params.conversationSnapshot.triggerId,
      scheduledTaskId: params.conversationSnapshot.scheduledTaskId,
      initiatedBy: options?.initiatedBy,
    }),
    clientMessageId,
    userMessageId: clientMessageId,
    payloadDigest: params.payloadDigest,
    options: {
      requestCommandConfirmation: options?.commandConfirmCallback,
      operationOwner: options?.operationOwner,
      requestFilePermission: options?.filePermissionCallback,
      blockedTools: options?.blockedTools,
      allowedTools: options?.allowedTools,
      imContext: options?.imContext,
      authorizationScopeId: options?.authorizationScopeId,
      runPermissionCeiling: options?.runPermissionCeiling,
      triggerId: params.conversationSnapshot.triggerId,
      scheduledTaskId: params.conversationSnapshot.scheduledTaskId,
      initiatedBy: options?.initiatedBy,
      workspacePathSnapshot: params.options.workspacePathSnapshot,
      imReplyTarget: options?.imContext?.replyChatId
        ? {
            platform: options.imContext.platform,
            chatId: options.imContext.replyChatId,
          }
        : undefined,
      unattendedApproval: options?.unattendedApproval,
      settingsReader: { getSnapshot: () => params.settingsSnapshot },
      directDelegateAgentName: params.orchestration.route.type === 'delegate' ? params.orchestration.route.delegateAgent?.name : undefined,
      directDelegatePluginKey: params.orchestration.route.type === 'delegate' && params.orchestration.route.delegateAgent ? pluginOwnerForAgent(params.orchestration.route.delegateAgent) : undefined,
      directDelegateAgent: params.orchestration.route.type === 'delegate' ? params.orchestration.route.delegateAgent : undefined,
    },
    shellAbortController,
    transportAbortController: new AbortController(),
    terminalPromise,
    resolveTerminal,
    toolCallToStepId: new Map(),
    committed: false,
    runtimeStartedAt,
    // P1-3B-4 — the entries in `params.queuedInputs` were already seeded
    // into the sidecar's OWN queue at dispatch time (agentLoopHost.ts's
    // handleAgentRun), so pre-mark them forwarded BEFORE registerRunSession
    // installs the live forwarder — otherwise the forwarder would re-send
    // these same still-lingering (not-yet-consumed) shell-queue entries the
    // next time ANY queue mutation fires.
    forwardedQueueIds: new Set(params.queuedInputs?.map((qi) => qi.id)),
  };

  const onShellAbort = (): void => {
    // Once the ordered terminal fact has arrived, the run is already over.
    // A click racing with renderer cleanup must not rewrite that first-wins
    // outcome from completed to aborted.
    if (session.terminal) return;
    // The loop has given the conversation its final status and Stop is on
    // screen only until the turn is saved: the terminal is due at once, and a
    // click has no run left to stop. A sidecar that still has not sent it
    // after the abort grace period is stopped like any other.
    if (session.heldFinalStatus !== undefined) {
      session.heldStopTimer = setTimeout(() => {
        session.heldStopTimer = undefined;
        if (!session.terminal) void requestSidecarRunAbort(session);
      }, AGENT_ABORT_FORCE_FINALIZE_MS);
      return;
    }
    void requestSidecarRunAbort(session);
  };
  session.onShellAbort = onShellAbort;
  shellAbortController.signal.addEventListener('abort', onShellAbort, { once: true });

  registerRunSession(runId, session);
  steeringDuringStartup = false;
  // The session is now what `findJoinableRunSessionForConversation` returns,
  // so a dispatch that waited on a redo's hold stages into this run.
  options?.startHold?.release();
  installShellLoopContext(runId, session);
  markRuntimeRunStage(runId, 'waiting_for_first_delta');
  traceRuntimeEvent('renderer.agent_run_dispatched', {
    runId,
    method: 'agent.start',
    executionPath: 'sidecar',
    stage: 'waiting_for_first_delta',
    durationMs: Date.now() - runtimeStartedAt,
  });
  session.firstFrameStallTimer = setTimeout(() => {
    session.firstFrameStallTimer = undefined;
    if (session.firstDeltaAt !== undefined || session.dropFrames) return;
    markRuntimeRunStage(runId, 'stalled_before_first_delta');
    traceRuntimeEvent('renderer.agent_run_stalled', {
      runId,
      method: 'agent.start',
      executionPath: 'sidecar',
      stage: 'stalled_before_first_delta',
      outcome: 'stalled',
      durationMs: Date.now() - runtimeStartedAt,
    });
  }, AGENT_FIRST_FRAME_STALL_MS);
  const scopedRun = options?.authorizationScopeId !== undefined;

  const settleFromTerminal = async (terminal: AgentRunTerminal): Promise<AgentLoopDispatchResult> => {
    terminal = sanitizeReceivedAgentRunTerminal(terminal, getI18n().chat.errorEmptyBody);
    await settleRunPersistence(session);
    if (session.abortRequested) {
      await finalizeAbortedRun(session, 'run-terminal');
      traceRuntimeEvent('renderer.agent_run_aborted', {
        runId,
        executionPath: 'sidecar',
        stage: 'run_terminal',
        outcome: 'aborted',
        durationMs: Date.now() - runtimeStartedAt,
      });
      return abortedResultForSession(session);
    }

    if (terminal.state === 'failed') {
      const realMessage = terminal.result.error || 'Agent run failed';
      const upstream = terminal.failure?.upstream ?? terminal.result.upstream;
      const displayMessage = realMessage === 'Sidecar process closed'
        ? getI18n().chat.sidecarInterrupted
        : realMessage;
      warnFailedAgentResult({
        runId,
        conversationId,
        cause: realMessage,
        source: 'terminal',
        upstream,
        errorType: terminal.failure?.errorType,
        stack: terminal.failure?.stack,
      });
      traceRuntimeEvent('renderer.agent_run_failed', {
        runId,
        executionPath: 'sidecar',
        stage: 'failed_terminal',
        outcome: 'error',
        errorType: terminal.failure?.errorType,
        durationMs: Date.now() - runtimeStartedAt,
      });
      // `agent_loop_error` is the default errorType stamped by
      // createAgentRunTerminal when the sidecar's agentLoop returned a failed
      // result through its own catch branch — which already appended the error
      // text and finished streaming. Any other errorType comes from a sidecar
      // crash / uncaught throw, where nothing rendered and this append is the
      // only chance to surface the failure.
      const alreadyRenderedBySidecar = terminal.failure?.errorType === 'agent_loop_error';
      await finalizeFailedRun(session, displayMessage, 'failed', alreadyRenderedBySidecar, upstream);
      return {
        reason: 'error',
        error: realMessage,
        messageTaken: true,
        ...(upstream ? { upstream } : {}),
      };
    }

    const stage = settledRunTraceStage(terminal.result);
    const eventName = terminal.state === 'interrupted'
      ? 'renderer.agent_run_aborted'
      : 'renderer.agent_run_' + stage;
    traceRuntimeEvent(eventName, {
      runId,
      executionPath: 'sidecar',
      stage: terminal.state === 'interrupted' ? 'interrupted_terminal' : stage,
      outcome: terminal.result.reason,
      durationMs: Date.now() - runtimeStartedAt,
      firstFrameMs: session.firstDeltaAt === undefined
        ? undefined
        : session.firstDeltaAt - runtimeStartedAt,
    });
    updateSessionMessageState(
      session,
      terminal.state,
    );
    await waitForConversationPersistence(conversationId);
    return terminal.result.reason === 'aborted'
      ? { ...terminal.result, ...abortedResultForSession(session) }
      : markReturnedErrorAsTaken(terminal.result);
  };

  try {
    await establishAgentStart(params, session);
    if (session.terminal) return await settleFromTerminal(session.terminal);

    const rpcOutcome = sidecarRequest(
      'agent.run',
      agentRunRequestFor(params),
      0,
      session.transportAbortController!.signal,
    ).then((raw) => ({ source: 'rpc' as const, raw }));
    // The sidecar has accepted the start and can now honor a handoff boundary.
    markPrepared();
    const terminalOutcome = terminalPromise.then((terminal) => ({ source: 'terminal' as const, terminal }));
    const outcome = await Promise.race([rpcOutcome, terminalOutcome]);

    if (outcome.source === 'terminal') {
      // The terminal notification is the primary completion contract. Close
      // the now-redundant pending RPC so a lost response cannot leave a
      // request entry alive indefinitely.
      if (!session.transportAbortController!.signal.aborted) {
        const terminalReceived = new Error('agent.run terminal received');
        terminalReceived.name = 'AbortError';
        session.transportAbortController!.abort(terminalReceived);
      }
      return await settleFromTerminal(outcome.terminal);
    }

    if (!isAgentLoopResult(outcome.raw)) {
      throw new Error('agent.run response did not match the expected AgentLoopResult shape');
    }
    const raw = sanitizeReceivedAgentLoopResult(outcome.raw);
    // The sidecar flushes its coalescer before replying, and the transport
    // preserves byte order. Await the shell-side FIFO plus the store's
    // fire-and-forget JSONL writes before exposing a completed turn.
    await settleRunPersistence(session);
    // A new sidecar always writes agent.terminal before its RPC response.
    // Prefer that first-wins fact if both became observable in the same tick;
    // the raw response remains the compatibility path for older sidecars.
    if (session.terminal) return await settleFromTerminal(session.terminal);
    if (shellAbortController.signal.aborted) {
      await finalizeAbortedRun(session, 'run-terminal');
      traceRuntimeEvent('renderer.agent_run_aborted', {
        runId,
        executionPath: 'sidecar',
        stage: 'run_terminal',
        outcome: 'aborted',
        durationMs: Date.now() - runtimeStartedAt,
      });
      return abortedResultForSession(session);
    }
    const stage = settledRunTraceStage(raw);
    traceRuntimeEvent('renderer.agent_run_' + stage, {
      runId,
      executionPath: 'sidecar',
      stage,
      outcome: raw.reason,
      durationMs: Date.now() - runtimeStartedAt,
      firstFrameMs: session.firstDeltaAt === undefined
        ? undefined
        : session.firstDeltaAt - runtimeStartedAt,
    });
    if (raw.reason === 'error') {
      warnFailedAgentResult({
        runId,
        conversationId,
        cause: raw.error || 'Agent run failed',
        source: 'raw-rpc',
        upstream: raw.upstream,
      });
    }
    updateSessionMessageState(
      session,
      terminalStateForAgentLoopResult(raw),
      raw.error,
      raw.upstream,
    );
    await waitForConversationPersistence(conversationId);
    return markReturnedErrorAsTaken(raw);
  } catch (err) {
    let transportError = err;
    // A failing RPC can still have flushed committed frames immediately
    // before its error response. Land those frames before deciding fallback
    // or applying the shell-owned error finalization.
    await settleRunPersistence(session);
    // The RPC may reject after a terminal notification was already received
    // (for example, the response line is lost or the transport closes between
    // the two). The terminal is authoritative even when no delta/tool call
    // marked the run committed, so never fall back and execute it twice.
    if (session.terminal) {
      return await settleFromTerminal(session.terminal);
    }
    if (shellAbortController.signal.aborted) {
      await finalizeAbortedRun(session, 'run-terminal');
      traceRuntimeEvent('renderer.agent_run_aborted', {
        runId,
        executionPath: 'sidecar',
        stage: 'run_terminal_error',
        outcome: 'aborted',
        durationMs: Date.now() - runtimeStartedAt,
      });
      return abortedResultForSession(session);
    }
    if (session.accepted) {
      const recovery = await queryRunForTransportRecovery(params);
      traceRuntimeEvent('renderer.agent_run_recovery_state', {
        runId,
        clientMessageId,
        executionPath: 'sidecar',
        stage: recovery.action,
        replayCount: session.transportReplayCount ?? 0,
      });
      if (recovery.action === 'terminal') {
        handleAgentTerminal(recovery.terminal);
        return await settleFromTerminal(recovery.terminal);
      }
      if (recovery.action === 'reattach') {
        try {
          return await settleFromTerminal(await waitForReattachedTerminal(params, session));
        } catch (reattachError) {
          transportError = reattachError;
        }
      }
      if (recovery.action === 'unavailable' && scopedRun) {
        try {
          return await settleFromTerminal(await waitForReattachedTerminal(params, session));
        } catch (reattachError) {
          transportError = reattachError;
        }
      }
      if (
        shellAbortController.signal.aborted
        && (recovery.action === 'not_found' || recovery.action === 'replay_execution')
      ) {
        await finalizeAbortedRun(session, 'run-terminal');
        return abortedResultForSession(session);
      }
      if (
        (recovery.action === 'replay_execution' || recovery.action === 'not_found')
        && !session.committed
        && (session.transportReplayCount ?? 0) < 1
      ) {
        session.transportReplayCount = (session.transportReplayCount ?? 0) + 1;
        try {
          if (recovery.action === 'not_found') {
            session.accepted = false;
            await establishAgentStart(params, session);
          }
          traceRuntimeEvent('renderer.agent_run_transport_replayed', {
            runId,
            clientMessageId,
            executionPath: 'sidecar',
            stage: 'replay_execution',
            replayCount: session.transportReplayCount,
          });
          const replayRpc = sidecarRequest(
            'agent.run',
            agentRunRequestFor(params),
            0,
            session.transportAbortController!.signal,
          ).then((raw) => ({ source: 'rpc' as const, raw }));
          const replayTerminal = terminalPromise.then((terminal) => ({ source: 'terminal' as const, terminal }));
          const replayOutcome = await Promise.race([replayRpc, replayTerminal]);
          if (replayOutcome.source === 'terminal') {
            return await settleFromTerminal(replayOutcome.terminal);
          }
          if (!isAgentLoopResult(replayOutcome.raw)) {
            throw new Error('replayed agent.run response did not match the expected result shape', { cause: err });
          }
          const replayResult = sanitizeReceivedAgentLoopResult(replayOutcome.raw);
          await settleRunPersistence(session);
          if (session.terminal) return await settleFromTerminal(session.terminal);
          if (replayResult.reason === 'error') {
            warnFailedAgentResult({
              runId,
              conversationId,
              cause: replayResult.error || 'Agent run failed',
              source: 'replay-rpc',
              upstream: replayResult.upstream,
            });
          }
          updateSessionMessageState(
            session,
            terminalStateForAgentLoopResult(replayResult),
            replayResult.error,
            replayResult.upstream,
          );
          await waitForConversationPersistence(conversationId);
          return markReturnedErrorAsTaken(replayResult);
        } catch (replayError) {
          transportError = replayError;
        }
      }
    }
    if (shellAbortController.signal.aborted) {
      await finalizeAbortedRun(session, 'run-terminal');
      return abortedResultForSession(session);
    }
    if (!session.accepted) {
      // The sidecar never took ownership of this run, so nothing observable
      // happened anywhere: end the row visibly and retryably instead of
      // silently re-running the turn in this renderer (#549).
      const tooLarge = isPayloadTooLargeError(transportError);
      const historyUnavailable = tooLarge ? null : parseHistoryUnavailableError(transportError);
      logger.warn('agent-loop transport failed before the sidecar accepted the run', {
        runId,
        conversationId,
        error: transportError instanceof Error ? transportError.message : String(transportError),
      });
      return await finalizePreAcceptFailure({
        conversationId,
        clientMessageId,
        runId,
        runtimeStartedAt,
        session,
        kind: tooLarge ? 'payload_too_large' : historyUnavailable ? 'dispatch_failed' : 'sidecar_unavailable',
        displayMessage: tooLarge
          ? getI18n().chat.payloadTooLarge
          : historyUnavailable
            ? getI18n().chat.historyUnavailable
            : getI18n().chat.sidecarInterrupted,
        stage: tooLarge ? 'payload_too_large' : historyUnavailable ? 'history_unavailable' : 'sidecar_unavailable',
        errorType: tooLarge
          ? 'payload_too_large'
          : historyUnavailable ? 'history_unavailable' : runtimeErrorType(transportError),
        ...(historyUnavailable ? { reason: historyUnavailable.reason, historyUnavailable } : {}),
        userMessage,
        images: options?.images,
      });
    }
    // Surface the REAL sidecar-side cause: a thrown handler comes back as a
    // generic `-32603 Internal error`, but `errorFromCaught` (sidecar
    // protocol.ts) carries the real message/stack in the error's `data`.
    // Logging only `err.message` (the generic wrapper) threw that away — pull
    // `data` out so the on-disk log names the actual failure.
    const errData = (transportError as { data?: unknown } | null)?.data;
    const errDataRecord = errData && typeof errData === 'object' && !Array.isArray(errData)
      ? errData as Record<string, unknown>
      : undefined;
    const upstream = normalizeUpstreamErrorDetails(errDataRecord?.upstream);
    const rawCause = typeof errDataRecord?.message === 'string'
      ? errDataRecord.message
      : transportError instanceof Error ? transportError.message : String(transportError);
    const realMessage = sanitizeUntrustedLlmErrorText(
      rawCause,
      upstream?.summary ?? (upstream ? `HTTP ${upstream.status}` : getI18n().chat.errorEmptyBody),
    );
    const sidecarStack = typeof errDataRecord?.stack === 'string'
      && !isUnsafeStructuredLlmErrorText(errDataRecord.stack)
      ? errDataRecord.stack
      : undefined;
    const displayMessage =
      isPayloadTooLargeError(transportError)
        ? getI18n().chat.payloadTooLarge
        : transportError instanceof SidecarRunStateUnavailableError
        ? getI18n().chat.sidecarUnavailable
        : realMessage === 'Sidecar process closed'
        ? getI18n().chat.sidecarInterrupted
        : realMessage;
    logger.warn('agent-loop transport failed after commit — surfacing error, no rerun', {
      runId,
      conversationId,
      error: transportError instanceof Error ? transportError.message : String(transportError),
      sidecarCause: realMessage,
      sidecarStack,
      status: upstream?.status,
      error_type: upstream?.error_type,
      traceId: upstream?.traceId,
      providerSummary: upstream?.summary,
    });
    traceRuntimeEvent('renderer.agent_run_failed', {
      runId,
      executionPath: 'sidecar',
      stage: 'failed_after_commit',
      outcome: 'error',
      errorType: runtimeErrorType(transportError),
      durationMs: Date.now() - runtimeStartedAt,
    });
    // The sidecar loop threw uncaught, so its OWN terminal UI-finalization
    // frames (finishStreaming / setConversationStatus) never arrived — the
    // conversation is left mid-stream and hangs on "thinking". Finalize it
    // here, mirroring the in-process error path (agentLoop.ts:2238/2258), so
    // the UI always leaves the thinking state. Best-effort; all in-flight
    // delta frames were already flushed (sidecar handleAgentRun's finally
    // runs coalescer.flush() before the error propagates), so this runs after
    // them, not racing.
    const isConnectionFailure = realMessage === 'Sidecar process closed'
      || realMessage.startsWith('Sidecar event channel');
    await finalizeFailedRun(
      session,
      displayMessage,
      isConnectionFailure ? 'connection-failed' : 'failed',
      false,
      upstream,
    );
    return {
      reason: 'error',
      error: realMessage,
      messageTaken: true,
      ...(upstream ? { upstream } : {}),
      ...(transportError instanceof SidecarRunStateUnavailableError
        ? { stopReason: transportError.stopReason }
        : {}),
      ...(isPayloadTooLargeError(transportError)
        ? { stopReason: 'payload_too_large' as const }
        : {}),
    };
  } finally {
    // Every return above has awaited the ledger write of the run's terminal
    // state; only now does the conversation leave `running`.
    releaseHeldFinalStatus(session);
    if (session.heldStopTimer) clearTimeout(session.heldStopTimer);
    if (session.firstFrameStallTimer) clearTimeout(session.firstFrameStallTimer);
    // From here the dispatcher, not the UI, owns teardown. Remove the Stop
    // forwarder before aborting a scoped controller for normal resource
    // cleanup, otherwise that internal abort emits a spurious agent.abort.
    shellAbortController.signal.removeEventListener('abort', onShellAbort);
    if (scopedRun && !shellAbortController.signal.aborted) {
      shellAbortController.abort(new Error('Scoped agent run finished'));
    }
    // Once the sidecar execution/transport has ended, no new reverse request
    // is legitimate. Seal first (late arrivals fail closed), then keep a
    // scoped run's session, callbacks, loop context, and authorization owner
    // alive until every shell request that already entered really settles.
    session.resourceSettlement?.seal();
    if (scopedRun) {
      await session.resourceSettlement?.settlement;
    }
    // The sidecar normally releases the task-scoped Computer Use lease from
    // agentLoop.ts before it emits agent.terminal. Keep a shell-owned,
    // idempotent release at the process boundary as the authoritative
    // fallback: a reverse-RPC/allowlist regression must not leave the main
    // process holding the global foreground-task lease after the visible run
    // has already settled. Await it so a caller cannot start the next task in
    // the small gap between terminal settlement and lease release.
    // Unconditional since #549: this run is never handed to a renderer-hosted
    // loop that would inherit the same run id and its lease.
    try {
      const { endComputerUseTask } = await import('../tools/definitions/computerTools');
      await endComputerUseTask(conversationId, runId);
      traceRuntimeEvent('renderer.computer_use_task_cleanup', {
        runId,
        conversationId,
        executionPath: 'sidecar',
        stage: 'run_finally',
        outcome: 'success',
      });
    } catch (error) {
      logger.warn('shell-side Computer Use task cleanup failed', {
        runId,
        conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
      traceRuntimeEvent('renderer.computer_use_task_cleanup', {
        runId,
        conversationId,
        executionPath: 'sidecar',
        stage: 'run_finally',
        outcome: 'error',
        errorType: runtimeErrorType(error),
      });
    }
    finishRuntimeRun(runId);
    clearSkillHooksByLoop(session.loopId);
    removeShellLoopContext(runId);
    unregisterRunSession(runId);
    // Ownership-checked: everything above the `finally` can outlive this
    // run's visible terminal (persistence, the Computer Use lease release
    // over IPC), and a send made in that window now legitimately starts a
    // new run — see `RunSession.terminalPublished`. Passing the controller
    // means only THIS run's controller is cleared, never a successor's.
    abortRegistry.clearAbortController(conversationId, shellAbortController);
    // Settlement seal for the SIDECAR path — the run reached this `try`, so
    // it is this seal's, and only this seal's. (The in-process environment
    // branch has its own seal and never reaches here.) Stop arrives as an
    // abort on `shellAbortController`,
    // which ends the run and lands here like any other ending. The run key is
    // `main`: `contextForSession` forces every tool call on this session to
    // the conversation's own pool, nested subagents included.
    releaseRunBrowserTabClaims(conversationId);
  }
  } finally {
    if (steeringDuringStartup) endSteeringRun(conversationId, ownedLoopId);
    useTeamConfirmationStore.getState().clearRun(conversationId, ownedLoopId);
    // A team task's bounds outlive this run and are retired when the next
    // task starts; only a run outside a task owns its own entry.
    if (!teamTask) clearRunBounds(ownedLoopId);
    // Every way a dispatched run ends — finished, failed, round limit, Stop,
    // in this renderer or in the sidecar — leaves through here. Keep the run's
    // local authorization scope alive until its file record has settled.
    await endTurnChanges(ownedLoopId, {
      workspacePath: getConversationReader().getConversation(conversationId)?.workspacePath ?? null,
    }).catch((error: unknown) => {
      logger.warn('turn changes: settle failed', {
        conversationId,
        runId: ownedLoopId,
        errorType: runtimeErrorType(error),
      });
    });
  }
}

async function runSingleAgentLoopDispatched(
  conversationId: string,
  userMessage: string,
  dispatchSettled: Promise<void>,
  options?: AgentLoopOptions,
): Promise<AgentLoopDispatchResult> {
  const markPrepared = trackLocalDispatch(conversationId, dispatchSettled);
  if (!markPrepared) {
    return { reason: 'error', error: getI18n().cloudRun.localDispatchUnavailable, messageTaken: false };
  }
  const ownership = { messageTaken: false };
  try {
    return await runSingleAgentLoopDispatchedWithOwnership(
      conversationId,
      userMessage,
      ownership,
      markPrepared,
      options,
    );
  } catch (error) {
    if (!ownership.messageTaken) throw error;
    throw wrapAgentLoopDispatchError(error, true);
  } finally {
    markPrepared();
  }
}

/**
 * Dispatch one user turn, then hand staged user follow-ups off one-by-one after
 * each completed run. Each follow-up re-enters the full dispatcher and therefore
 * receives a fresh runId/loopId instead of being injected into the previous task.
 *
 * The original caller still receives the result of its own turn. A concurrent
 * sender receives `{ reason: 'enqueued' }` immediately; the owner of the active
 * run performs the FIFO handoff once its session has been fully unregistered.
 */
const dispatchBarriers = new Set<symbol>();
const activeDispatches = new Map<symbol, { conversationId: string; controller?: AbortController; settled: Promise<void> }>();

/** Hold admission and wait for every dispatch, including preparation and final output. */
export function acquireAgentDispatchBarrier(): { wait: () => Promise<void>; release: () => void } {
  const key = Symbol();
  dispatchBarriers.add(key);
  for (const entry of activeDispatches.values()) entry.controller?.abort('app-quit');
  return {
    wait: async () => { await Promise.all([...activeDispatches.values()].map(entry => entry.settled)); },
    release: () => { dispatchBarriers.delete(key); },
  };
}

export function runAgentLoopDispatched(
  conversationId: string,
  userMessage: string,
  options?: AgentLoopOptions,
): Promise<AgentLoopDispatchResult> {
  if (dispatchBarriers.size > 0) {
    options?.startHold?.release();
    return Promise.reject(new Error('Agent dispatch is unavailable during application exit'));
  }
  const reader = getConversationReader();
  if (!locallyWritable(conversationId, reader.getConversation(conversationId), reader.getIndexEntry(conversationId))) {
    options?.startHold?.release();
    return Promise.resolve({ reason: 'error', error: getI18n().cloudRun.localDispatchUnavailable, messageTaken: false });
  }
  const key = Symbol();
  let finish!: () => void;
  const entry = { conversationId, settled: new Promise<void>(resolve => { finish = resolve; }), controller: undefined as AbortController | undefined };
  const operationOwner = options?.operationOwner ?? captureToolOperationOwner();
  const unsubscribeOwner = operationOwner?.onInvalidated?.(() => {
    entry.controller?.abort('operation-owner-changed');
  });
  activeDispatches.set(key, entry);
  let controllerDelivered = false;
  return runAgentLoopDispatchedInternal(conversationId, userMessage, entry.settled, {
    ...options,
    ...(operationOwner ? { operationOwner } : {}),
    onAbortControllerReady: controller => {
      entry.controller = controller;
      if (dispatchBarriers.size > 0) controller.abort('app-quit');
      if (operationOwner?.isCurrent() === false) controller.abort('operation-owner-changed');
      if (!controllerDelivered) {
        controllerDelivered = true;
        options?.onAbortControllerReady?.(controller);
      }
    },
  }).finally(() => {
    // A dispatch that returned before registering a run (the guard refused or
    // staged it, the params build failed, the sidecar was unavailable) still
    // ends the redo's hold here; a release after the registration point does
    // nothing.
    options?.startHold?.release();
    unsubscribeOwner?.();
    activeDispatches.delete(key);
    finish();
  });
}

async function runAgentLoopDispatchedInternal(
  conversationId: string,
  userMessage: string,
  dispatchSettled: Promise<void>,
  options?: AgentLoopOptions,
): Promise<AgentLoopDispatchResult> {
  /**
   * Acceptance F3 — where a file downloaded in an ORDINARY conversation comes
   * back to the person who asked for it.
   *
   * The scheduler, the trigger engine and the file watcher each end their run
   * by emitting the full report card, and that is the only place the card was
   * ever emitted from — so a download in the chat window had no exit at all.
   * Here is the one seam every user-initiated run passes through, whichever
   * surface started it (the composer, a retry, a queued follow-up, the
   * recovery card, the setup dialog), so the cursor is taken here and the
   * downloads card is appended once when the whole dispatch — the initial turn
   * and every queued handoff after it — is finished.
   *
   * Only `'user'`: the three automation entry points above stamp
   * `'automation'` and emit their own, fuller card, and two cards for one run
   * would be worse than none.
   */
  const downloadsSinceSeq = options?.initiatedBy === 'user' ? getBrowserSignalCursor() : null;
  let result: AgentLoopDispatchResult | undefined;
  try {
    result = await runDispatchedTurns(conversationId, userMessage, dispatchSettled, options);
    return result;
  } finally {
    // In `finally` on purpose: a run that was stopped or failed halfway may
    // still have finished a download before it stopped, and that file is the
    // user's whether or not the turn that fetched it ended well.
    //
    // `'enqueued'` is the exception, and the only one: that call ran nothing —
    // it handed its text to the run already in flight and returned. The owner
    // of that run is inside its own `finally` here and will report the files.
    // Emitting from both would put two cards on one download.
    if (downloadsSinceSeq !== null && result?.reason !== 'enqueued') {
      emitBrowserDownloadsCard({ conversationId, sinceSeq: downloadsSinceSeq });
    }
  }
}

/**
 * Called once per dispatch, after the initial run AND every queued user
 * follow-up it handed off to have finished — i.e. when the conversation has
 * nothing left to run. `result` is the LAST run's result (what the
 * conversation is left with). Goal mode's round driver hangs off this seam;
 * registration keeps this module free of a static dependency on it.
 * `startedUnder` is the conversation's goal when that last run started (null
 * when it had none): a run the person's pause stopped can end only after
 * they resumed or replaced the goal.
 */
export type DispatchSettledListener = (
  conversationId: string,
  result: AgentLoopDispatchResult,
  run: { startedUnder: GoalRef | null },
) => void;

const dispatchSettledListeners = new Set<DispatchSettledListener>();

export function onDispatchSettled(listener: DispatchSettledListener): () => void {
  dispatchSettledListeners.add(listener);
  return () => { dispatchSettledListeners.delete(listener); };
}

function notifyDispatchSettled(conversationId: string, result: AgentLoopDispatchResult, startedUnder: GoalRef | null): void {
  for (const listener of dispatchSettledListeners) {
    try {
      listener(conversationId, result, { startedUnder });
    } catch (error) {
      logger.warn('dispatch-settled listener failed', {
        conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

async function runDispatchedTurns(
  conversationId: string,
  userMessage: string,
  dispatchSettled: Promise<void>,
  options?: AgentLoopOptions,
): Promise<AgentLoopDispatchResult> {
  // The goal each run of this dispatch starts under, for the goal driver at the settle.
  const currentGoal = (): GoalRef | null => {
    const goal = getConversationReader().getConversation(conversationId)?.goal;
    return goal ? goalRef(goal) : null;
  };
  let lastRunGoal = currentGoal();
  const initialResult = await runSingleAgentLoopDispatched(conversationId, userMessage, dispatchSettled, options);
  const initialMessageTaken = initialResult.reason !== 'error' || initialResult.messageTaken;
  let previousResult = initialResult;
  let queuedInputInFlight: ReturnType<typeof dequeueNextUserInput>;

  try {
    while (!options?.handoffHasMoreInputs && dispatchBarriers.size === 0 && !isConversationHandoffActive(conversationId) && (
      previousResult.reason === 'completed'
      || previousResult.reason === 'max_turns'
      || previousResult.reason === 'no_progress'
    )) {
      const queuedInput = dequeueNextUserInput(conversationId);
      if (!queuedInput) break;
      queuedInputInFlight = queuedInput;
      lastRunGoal = currentGoal();
      const handoffResult = await dispatchQueuedInput(conversationId, queuedInput, () => runSingleAgentLoopDispatched(
        conversationId,
        queuedInput.text,
        dispatchSettled,
        // User queue entries are authored by the desktop composer (or by the
        // two concurrency guards, which only admit interactive desktop sends).
        // They are not owned by the run that happened to be active when they
        // were staged. Reusing that old run's callbacks/scope/ceiling/IM target
        // would either elevate the desktop message into an unattended full run
        // or incorrectly retain a lower ceiling. System-authored wake-ups never
        // reach this dequeue path (`dequeueNextUserInput` skips them). What
        // they ARE is human-typed, so the handoff run is user-initiated.
        { initiatedBy: 'user', teamConfirmationRetryId: queuedInput.teamConfirmationRetryId,
          ...(queuedInput.images && { images: queuedInput.images }),
          ...(queuedInput.cloudOrigin && { handoffMessageId: queuedInput.id }),
          continuesTeamTask: queuedInput.continuesTeamTask,
          ...(queuedInput.imageEditRequest ? { imageEditRequest: queuedInput.imageEditRequest } : {}),
          operationOwner: options?.operationOwner,
          onAbortControllerReady: options?.onAbortControllerReady,
          // A run another surface started meanwhile does not get it as a
          // message: it goes back for after that run, whose dispatcher starts it.
          queuedHandoff: queuedInput },
      ));
      if (handoffResult.reason === 'enqueued') {
        // Back in the queue, behind the live run; this conversation is still
        // left with the previous run's result.
        queuedInputInFlight = undefined;
        break;
      }
      if (handoffResult.reason === 'error' && !handoffResult.messageTaken) {
        restoreDequeuedUserInput(conversationId, queuedInput);
        queuedInputInFlight = undefined;
        previousResult = handoffResult;
        break;
      }
      queuedInputInFlight = undefined;
      previousResult = handoffResult;
    }

    if (
      (previousResult.reason === 'aborted'
        || previousResult.reason === 'error'
        || previousResult.reason === 'awaiting_user')
      && getQueuedInputs(conversationId).some((queued) => !queued.isSystem)
    ) {
      pauseUserInputQueue(conversationId);
    }
  } catch (error) {
    notifyDispatchSettled(conversationId, {
      reason: 'error',
      error: error instanceof Error ? error.message : String(error),
      messageTaken: error instanceof AgentLoopDispatchError ? error.messageTaken : initialMessageTaken,
    }, lastRunGoal);
    if (queuedInputInFlight) {
      if (!(error instanceof AgentLoopDispatchError) || !error.messageTaken) {
        restoreDequeuedUserInput(conversationId, queuedInputInFlight);
      }
      // A taken q1 owns a failed bubble; an untaken q1 was restored above.
      // In both cases, any remaining q2+ must stop auto-handoff and expose the
      // queue strip's explicit Resume control.
      pauseUserInputQueue(conversationId);
    }
    if (!initialMessageTaken) throw error;
    // This promise still belongs to the original turn. Once that turn is
    // accepted, a later queue-handoff/bookkeeping rejection must not make
    // ChatInput restore (and potentially resend) its original draft.
    throw wrapAgentLoopDispatchError(error, true);
  }

  notifyDispatchSettled(conversationId, previousResult, lastRunGoal);
  return initialResult;
}
