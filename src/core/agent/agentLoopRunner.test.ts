/**
 * agentLoopRunner.ts — P1-3b-2 channel plumbing (registry, reverse-channel
 * handlers, push emitters, LoopContext-lite construction). DORMANT machinery
 * — every test here exercises the module directly (capturing the handler
 * functions passed to the mocked onSidecarNotification/onSidecarRequest),
 * since nothing in production wires it up yet.
 *
 * Every test dynamically re-imports the module fresh (vi.resetModules()),
 * same isolation discipline as subagentRunner.test.ts — module-level
 * `sessions`/`handlersRegistered`/`emittersInstalled` state must not leak
 * across tests.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
// NOT mocked: the real derivation, used to drive `isInteractiveDesktop` in the
// run-initiator staging tests below.
import { deriveRunInteractionMode } from './runInteractionMode';
import type { ToolExecutionContext } from '../../types';

// ── Mocked dependencies ─────────────────────────────────────────────────

const onSidecarNotification = vi.fn();
const onSidecarRequest = vi.fn();
const onSidecarConnectionState = vi.fn();
const notifySidecar = vi.fn();
const registerSidecarNotifyResyncMock = vi.fn(() => () => {});
class MockSidecarRequestError extends Error {
  code: number;
  data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}
const getSidecarStatusMock = vi.fn().mockReturnValue('running');
const sidecarHasCapabilityMock = vi.fn().mockReturnValue(false);
const sidecarRequestMock = vi.fn();
const agentStartRequestMock = vi.fn((_params: { runId: string; clientMessageId: string }) => Promise.resolve({
  version: 1,
  runId: _params.runId,
  clientMessageId: _params.clientMessageId,
  acceptedAt: 1,
  state: 'accepted',
  replay: false,
}));
const runGetStateRequestMock = vi.fn((params: { runId: string }) => Promise.resolve({
  version: 1,
  runId: params.runId,
  state: 'not_found',
}));
const loggerWarnMock = vi.fn();
vi.mock('../logging/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => loggerWarnMock(...args),
  }),
}));
vi.mock('../sidecar/sidecarManager', () => ({
  onSidecarNotification: (...a: unknown[]) => onSidecarNotification(...a),
  onSidecarRequest: (...a: unknown[]) => onSidecarRequest(...a),
  onSidecarConnectionState: (...a: unknown[]) => onSidecarConnectionState(...a),
  notifySidecar: (...a: unknown[]) => notifySidecar(...a),
  registerSidecarNotifyResync: (...a: unknown[]) => registerSidecarNotifyResyncMock(...a),
  getSidecarStatus: (...a: unknown[]) => getSidecarStatusMock(...a),
  sidecarHasCapability: (...a: unknown[]) => sidecarHasCapabilityMock(...a),
  request: (method: string, params: unknown, ...rest: unknown[]) => {
    if (method === 'agent.start') return agentStartRequestMock(params as { runId: string; clientMessageId: string }, ...rest);
    if (method === 'run.getState') return runGetStateRequestMock(params as { runId: string }, ...rest);
    return sidecarRequestMock(method, params, ...rest);
  },
  SidecarRequestError: MockSidecarRequestError,
}));

const waitForSidecarVenueMock = vi.fn().mockResolvedValue(undefined);
class MockSidecarUnavailableError extends Error {
  readonly code = 'sidecar_unavailable';
  readonly stopReason = 'sidecar_unavailable';
  constructor(readonly reason: 'timeout' | 'failed' = 'timeout') {
    super(`Agent sidecar unavailable (${reason})`);
    this.name = 'SidecarUnavailableError';
  }
}
vi.mock('../sidecar/sidecarReadiness', () => ({
  // Existing tests drive the venue with getSidecarStatusMock: 'running' means
  // Electron + sidecar, anything else stands in for the web/test environment.
  isInProcessAgentEnvironment: () => getSidecarStatusMock() !== 'running',
  waitForSidecarVenue: (...a: unknown[]) => waitForSidecarVenueMock(...a),
  SidecarUnavailableError: MockSidecarUnavailableError,
}));

const {
  traceRuntimeEventMock,
  startRuntimeRunMock,
  markRuntimeRunStageMock,
  finishRuntimeRunMock,
} = vi.hoisted(() => ({
  traceRuntimeEventMock: vi.fn(),
  startRuntimeRunMock: vi.fn(),
  markRuntimeRunStageMock: vi.fn(),
  finishRuntimeRunMock: vi.fn(),
}));
vi.mock('../observability/runtimeTrace', () => ({
  traceRuntimeEvent: (...a: unknown[]) => traceRuntimeEventMock(...a),
  startRuntimeRun: (...a: unknown[]) => startRuntimeRunMock(...a),
  markRuntimeRunStage: (...a: unknown[]) => markRuntimeRunStageMock(...a),
  finishRuntimeRun: (...a: unknown[]) => finishRuntimeRunMock(...a),
  runtimeErrorType: (error: unknown) => error instanceof Error ? error.name.toLowerCase() : typeof error,
}));

const applyDeltaFramesMock = vi.fn().mockResolvedValue(undefined);
vi.mock('./frameApplier', () => ({
  applyDeltaFrames: (...a: unknown[]) => applyDeltaFramesMock(...a),
}));

const cancelExecutionMock = vi.fn();
vi.mock('./ports/executionPort', () => ({
  getExecutionPort: () => ({ marker: 'execution-port-stub', cancelExecution: (...a: unknown[]) => cancelExecutionMock(...a) }),
}));

const appendToolCallContextMock = vi.fn();
const chatDeltaAppendTextMock = vi.fn();
const chatDeltaFinishStreamingMock = vi.fn();
const chatDeltaSetAgentStatusMock = vi.fn();
const chatDeltaSetConversationStatusMock = vi.fn();
const chatDeltaCancelStreamingMock = vi.fn();
const chatDeltaDeactivateSkillsMock = vi.fn();
const chatDeltaAddMessageMock = vi.fn();
const chatDeltaDeleteMessagesFromMock = vi.fn();
const chatDeltaCheckpointToolCallMetadataMock = vi.fn();
vi.mock('./ports/chatDelta', () => ({
  getChatDelta: () => ({
    appendToolCallContext: (...a: unknown[]) => appendToolCallContextMock(...a),
    appendText: (...a: unknown[]) => chatDeltaAppendTextMock(...a),
    finishStreaming: (...a: unknown[]) => chatDeltaFinishStreamingMock(...a),
    setAgentStatus: (...a: unknown[]) => chatDeltaSetAgentStatusMock(...a),
    setConversationStatus: (...a: unknown[]) => chatDeltaSetConversationStatusMock(...a),
    cancelStreaming: (...a: unknown[]) => chatDeltaCancelStreamingMock(...a),
    deactivateSkills: (...a: unknown[]) => chatDeltaDeactivateSkillsMock(...a),
    addMessage: (...a: unknown[]) => chatDeltaAddMessageMock(...a),
    deleteMessagesFrom: (...a: unknown[]) => chatDeltaDeleteMessagesFromMock(...a),
    checkpointToolCallMetadata: (...a: unknown[]) => chatDeltaCheckpointToolCallMetadataMock(...a),
  }),
}));

const scratchpadAddEntryMock = vi.fn();
vi.mock('./ports/scratchpadPort', () => ({
  getScratchpadPort: () => ({ addEntry: (...a: unknown[]) => scratchpadAddEntryMock(...a) }),
}));

const recordMaxOutputTokensMock = vi.fn();
const recordContextWindowMock = vi.fn();
const recordReasoningObservedMock = vi.fn();
const capsGetMock = vi.fn().mockReturnValue(undefined);
vi.mock('./ports/capsPort', () => ({
  getCapsPort: () => ({
    get: (...a: unknown[]) => capsGetMock(...a),
    recordMaxOutputTokens: (...a: unknown[]) => recordMaxOutputTokensMock(...a),
    recordContextWindow: (...a: unknown[]) => recordContextWindowMock(...a),
    recordReasoningObserved: (...a: unknown[]) => recordReasoningObservedMock(...a),
  }),
}));

const getAllToolsMock = vi.fn().mockReturnValue([
  { name: 'read_file', description: 'reads a file', inputSchema: { type: 'object', properties: {} }, execute: async () => 'x', isConcurrencySafe: true },
]);
const executeAnyToolMock = vi.fn().mockResolvedValue('tool result');
vi.mock('./ports/toolInvoker', () => ({
  getToolInvoker: () => ({
    getAllTools: (...a: unknown[]) => getAllToolsMock(...a),
    executeAnyTool: (...a: unknown[]) => executeAnyToolMock(...a),
  }),
}));

// P1-3d-3 — `checkToolApproval` (registry.ts) is the SINGLE SOURCE OF TRUTH
// the shell-side `approval.check` handler (`handleApprovalCheck`) calls
// directly (not through the `ToolInvoker` port, unlike `tool.invoke`) — see
// that handler's doc. Mocked here so this file's approval.check tests
// control allow/deny deterministically without exercising the REAL command/
// path/policy chain (that chain has its own dedicated coverage in
// `toolRegistry.integration.test.ts`).
const checkToolApprovalMock = vi.fn().mockResolvedValue({ decision: 'allow' });
vi.mock('../tools/registry', () => ({
  checkToolApproval: (...a: unknown[]) => checkToolApprovalMock(...a),
}));

// P1-3d A-write — the two reverse-mechanism targets `handleWorkspaceBindFromWrite`/
// `handleSnapshotBeforeAiEdit` call. Mocked so this file's tests control their
// resolution deterministically without exercising the real store writes / version
// history (those have their own dedicated coverage — `defaultWorkspace.test.ts` /
// `aiEditSnapshots.test.ts`).
const bindWorkspaceFromWriteMock = vi.fn().mockResolvedValue(undefined);
vi.mock('./defaultWorkspace', () => ({
  bindWorkspaceFromWrite: (...a: unknown[]) => bindWorkspaceFromWriteMock(...a),
}));

const snapshotBeforeAiEditMock = vi.fn().mockResolvedValue(undefined);
const captureTurnFileBeforeMock = vi.fn().mockResolvedValue(undefined);
vi.mock('../../utils/aiEditSnapshots', () => ({
  snapshotVersionBeforeAiEdit: (...a: unknown[]) => snapshotBeforeAiEditMock(...a),
  captureTurnFileBefore: (...a: unknown[]) => captureTurnFileBeforeMock(...a),
}));

const beginTurnMock = vi.fn().mockResolvedValue(undefined);
const endTurnMock = vi.fn().mockResolvedValue(undefined);
vi.mock('../session/turnChanges', () => ({
  beginTurn: (...a: unknown[]) => beginTurnMock(...a),
  endTurn: (...a: unknown[]) => endTurnMock(...a),
}));

// The Chrome-extension channel's run-settlement seal. Mocked so the "fired
// once, and only where a run really ended" assertions below read the seal
// itself rather than the MCP client's delivery mechanics (those are pinned in
// mcp/client.test.ts).
const releaseRunBrowserTabClaimsMock = vi.fn();
vi.mock('../browser/bridgeTabClaims', () => ({
  releaseRunBrowserTabClaims: (...a: unknown[]) => releaseRunBrowserTabClaimsMock(...a),
}));

/** Fuller settings snapshot — only used by runAgentLoopDispatched tests (resolveEntryModel/creds resolution need `providers`/`activeModel`); every OTHER pre-existing test relies on the plain `{agentMaxTurns:200}` default below and asserts against it exactly. */
function dispatchSettingsSnapshot() {
  return {
    agentMaxTurns: 200,
    activeModel: { providerId: 'p1', modelId: 'model-a' },
    providers: [
      { id: 'p1', name: 'P1', apiFormat: 'anthropic', enabled: true, apiKey: 'sk-1', baseUrl: undefined, models: [{ id: 'model-a', name: 'Model A' }] },
    ],
  };
}
const getSettingsSnapshotMock = vi.fn().mockReturnValue({ agentMaxTurns: 200 });
vi.mock('./ports/settingsReader', () => ({
  getSettingsReader: () => ({ getSnapshot: () => getSettingsSnapshotMock() }),
  setSettingsReader: vi.fn(),
}));

const getConversationMock = vi.fn();
const getIndexEntryMock = vi.fn();
vi.mock('./ports/conversationReader', () => ({
  getConversationReader: () => ({
    getConversation: (...a: unknown[]) => getConversationMock(...a),
    getIndexEntry: (...a: unknown[]) => getIndexEntryMock(...a),
  }),
}));

const delegatedMediaStoreMocks = vi.hoisted(() => ({
  persistDelegatedMedia: vi.fn(),
  readDelegatedMedia: vi.fn(),
}));
vi.mock('../subagent/delegatedMediaStore', () => ({
  persistDelegatedMedia: (...a: unknown[]) => delegatedMediaStoreMocks.persistDelegatedMedia(...a),
  readDelegatedMedia: (...a: unknown[]) => delegatedMediaStoreMocks.readDelegatedMedia(...a),
}));

const hasAbortControllerMock = vi.fn().mockReturnValue(false);
const getAbortControllerMock = vi.fn(() => new AbortController());
const clearAbortControllerMock = vi.fn();
vi.mock('./ports/abortRegistry', () => ({
  getAbortRegistry: () => ({
    hasAbortController: (...a: unknown[]) => hasAbortControllerMock(...a),
    getAbortController: (...a: unknown[]) => getAbortControllerMock(...a),
    clearAbortController: (...a: unknown[]) => clearAbortControllerMock(...a),
  }),
}));

const runAgentLoopMock = vi.fn().mockResolvedValue({ reason: 'completed' });
const isInteractiveDesktopMock = vi.fn().mockReturnValue(true);
const buildUserMessageContentMock = vi.fn(async (_conversationId: string, text: string) => text);
vi.mock('./agentLoop', () => ({
  runAgentLoop: (...a: unknown[]) => runAgentLoopMock(...a),
  isInteractiveDesktop: (...a: unknown[]) => isInteractiveDesktopMock(...a),
  buildUserMessageContent: (...a: [string, string, unknown, unknown]) => buildUserMessageContentMock(...a),
  resolveToolContextWorkspacePath: (
    options: { authorizationScopeId?: string; imContext?: { workspacePath?: string | null } } | undefined,
    conversation: { workspacePath?: string | null } | null | undefined,
    globalWorkspacePath: string | null,
  ) => (
    options?.imContext?.workspacePath ??
    conversation?.workspacePath ??
    (options?.authorizationScopeId !== undefined ? null : globalWorkspacePath)
  ),
}));

const precomputeOrchestrationMock = vi.fn().mockResolvedValue({
  route: { type: 'general', name: 'general', cleanInput: 'hi' },
  systemPromptSections: [],
});
// The skill index lives in the shell; here every active name resolves, with a
// blocked tool derived from the name so the resolved copy is recognisable.
vi.mock('../skill/activeSkillInstructions', () => ({
  resolveActiveSkillInfo: (names: readonly string[] | undefined) =>
    (names ?? []).map((name) => ({ name, blockedTools: [`blocked-by-${name}`] })),
}));

vi.mock('./entryOrchestration', () => ({
  precomputeOrchestration: (...a: unknown[]) => precomputeOrchestrationMock(...a),
}));

const resolveEffectiveLlmCredsMock = vi.fn().mockReturnValue({ apiKey: 'sk-1', baseUrl: undefined, forceOpenAiCompatible: false });
vi.mock('../enterprise/llm-resolver', () => ({
  resolveEffectiveLlmCreds: (...a: unknown[]) => resolveEffectiveLlmCredsMock(...a),
}));

const enqueueUserInputMock = vi.fn();
const getQueuedInputsMock = vi.fn().mockReturnValue([]);
const removeQueuedInputMock = vi.fn();
const drainSystemQueuedInputsMock = vi.fn().mockReturnValue([]);
const pauseUserInputQueueMock = vi.fn();
const dequeueNextUserInputMock = vi.fn().mockReturnValue(undefined);
const restoreDequeuedUserInputMock = vi.fn();
const takeSteeringInputsNowMock = vi.fn().mockReturnValue([]);
const restoreSteeringInputsMock = vi.fn();
const beginSteeringRunMock = vi.fn();
const endSteeringRunMock = vi.fn();
const requeueUserInputMock = vi.fn();
let capturedQueueCb: (() => void) | undefined;
const queueUnsubMock = vi.fn();
const subscribeToInputQueueMock = vi.fn((cb: () => void) => {
  capturedQueueCb = cb;
  return queueUnsubMock;
});
vi.mock('./userInputQueue', () => ({
  enqueueUserInput: (...a: unknown[]) => enqueueUserInputMock(...a),
  getQueuedInputs: (...a: unknown[]) => getQueuedInputsMock(...a),
  removeQueuedInput: (...a: unknown[]) => removeQueuedInputMock(...a),
  drainSystemQueuedInputs: (...a: unknown[]) => drainSystemQueuedInputsMock(...a),
  pauseUserInputQueue: (...a: unknown[]) => pauseUserInputQueueMock(...a),
  dequeueNextUserInput: (...a: unknown[]) => dequeueNextUserInputMock(...a),
  restoreDequeuedUserInput: (...a: unknown[]) => restoreDequeuedUserInputMock(...a),
  requeueUserInput: (...a: unknown[]) => requeueUserInputMock(...a),
  subscribeToInputQueue: (...a: [() => void]) => subscribeToInputQueueMock(...a),
  takeSteeringInputsNow: (...a: unknown[]) => takeSteeringInputsNowMock(...a),
  restoreSteeringInputs: (...a: unknown[]) => restoreSteeringInputsMock(...a),
  beginSteeringRun: (...a: unknown[]) => beginSteeringRunMock(...a),
  endSteeringRun: (...a: unknown[]) => endSteeringRunMock(...a),
  steeredMessageId: (id: string) => `steer-${id}`,
}));

vi.mock('./subagentRunner', () => ({
  getSubagentMemoryWorkspace: (id: string) => id === 'sub-memory' ? '/child' : undefined,
  toSerializableTool: (t: { name: string; description: string; inputSchema: unknown }) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }),
}));

const createEventRouterMock = vi.fn((...a: unknown[]) => ({ __eventRouterStub: true, deps: a[0], locale: a[1] }));
vi.mock('./eventRouter', () => ({
  createEventRouter: (...a: unknown[]) => createEventRouterMock(...a),
}));

const requestCommandConfirmationMock = vi.fn().mockResolvedValue(true);
const requestFilePermissionMock = vi.fn().mockResolvedValue(true);
const setLoopContextMock = vi.fn();
const clearLoopContextMock = vi.fn();
const drainConfirmationQueueMock = vi.fn();
const drainFilePermissionQueueMock = vi.fn();
const drainWorkspaceRequestMock = vi.fn();
const drainUserQuestionsMock = vi.fn();
vi.mock('./permissionBridge', () => ({
  // Exported directly (not wrapped) — agentLoopRunner.ts's default-callback
  // fallback (`session.options.requestCommandConfirmation ?? requestCommandConfirmation`)
  // must resolve to THIS exact mock reference so the "uses defaults" test
  // below can assert identity, not just "was called".
  requestCommandConfirmation: requestCommandConfirmationMock,
  requestFilePermission: requestFilePermissionMock,
  setLoopContext: (...a: unknown[]) => setLoopContextMock(...a),
  clearLoopContext: (...a: unknown[]) => clearLoopContextMock(...a),
  drainConfirmationQueue: (...a: unknown[]) => drainConfirmationQueueMock(...a),
  drainFilePermissionQueue: (...a: unknown[]) => drainFilePermissionQueueMock(...a),
  drainWorkspaceRequest: (...a: unknown[]) => drainWorkspaceRequestMock(...a),
  drainUserQuestions: (...a: unknown[]) => drainUserQuestionsMock(...a),
}));

const clearPlanModeMock = vi.fn();
let capturedPlanModeCb: ((conversationId: string, mode: string | null) => void) | undefined;
const onPlanModeChangeMock = vi.fn((cb: (conversationId: string, mode: string | null) => void) => {
  capturedPlanModeCb = cb;
  return () => { capturedPlanModeCb = undefined; };
});
const getPlanModeMock = vi.fn().mockReturnValue('off');
vi.mock('./planMode', () => ({
  applyPlanModeState: vi.fn(),
  setPlanMode: vi.fn(),
  clearPlanMode: (...a: unknown[]) => clearPlanModeMock(...a),
  onPlanModeChange: (...a: [(conversationId: string, mode: string | null) => void]) => onPlanModeChangeMock(...a),
  getPlanMode: (...a: unknown[]) => getPlanModeMock(...a),
}));

const setComputerUseActiveMock = vi.fn();
const setCurrentActionMock = vi.fn();
const incrementComputerUseStepMock = vi.fn();
const pauseComputerUseStatusMock = vi.fn();
const setSessionWindowHiddenMock = vi.fn();
vi.mock('./computerUseStatus', () => ({
  setComputerUseActive: (...a: unknown[]) => setComputerUseActiveMock(...a),
  setCurrentAction: (...a: unknown[]) => setCurrentActionMock(...a),
  incrementComputerUseStep: (...a: unknown[]) => incrementComputerUseStepMock(...a),
  pauseComputerUseStatus: (...a: unknown[]) => pauseComputerUseStatusMock(...a),
  setSessionWindowHidden: (...a: unknown[]) => setSessionWindowHiddenMock(...a),
}));

const setComputerUseBatchModeMock = vi.fn();
const setSkipAutoScreenshotMock = vi.fn();
const clearAllSkillHooksMock = vi.fn();
const clearSkillHooksByConversationMock = vi.fn();
const clearSkillHooksByLoopMock = vi.fn();
vi.mock('../tools/builtins', () => ({
  setComputerUseBatchMode: (...a: unknown[]) => setComputerUseBatchModeMock(...a),
  setSkipAutoScreenshot: (...a: unknown[]) => setSkipAutoScreenshotMock(...a),
  clearAllSkillHooks: (...a: unknown[]) => clearAllSkillHooksMock(...a),
  clearSkillHooksByConversation: (...a: unknown[]) => clearSkillHooksByConversationMock(...a),
  clearSkillHooksByLoop: (...a: unknown[]) => clearSkillHooksByLoopMock(...a),
}));

const drainCapabilitySetupRequestsMock = vi.fn();
vi.mock('../capabilityPlugins/setupBridge', () => ({
  drainCapabilitySetupRequests: (...a: unknown[]) => drainCapabilitySetupRequestsMock(...a),
}));

const clearCheckpointMock = vi.fn().mockResolvedValue(undefined);
vi.mock('../session/checkpoint', () => ({
  clearCheckpoint: (...a: unknown[]) => clearCheckpointMock(...a),
}));

const closeAxSessionMock = vi.fn().mockResolvedValue(undefined);
const endComputerUseTaskMock = vi.fn().mockResolvedValue(undefined);
const stopComputerUseTurnMock = vi.fn().mockResolvedValue(undefined);
vi.mock('../tools/definitions/computerTools', () => ({
  closeAxSession: (...a: unknown[]) => closeAxSessionMock(...a),
  endComputerUseTask: (...a: unknown[]) => endComputerUseTaskMock(...a),
  stopComputerUseTurn: (...a: unknown[]) => stopComputerUseTurnMock(...a),
}));

const notifyTaskCompletedMock = vi.fn().mockResolvedValue(undefined);
const notifyTaskErrorMock = vi.fn().mockResolvedValue(undefined);
vi.mock('../../utils/notifications', () => ({
  notifyTaskCompleted: (...a: unknown[]) => notifyTaskCompletedMock(...a),
  notifyTaskError: (...a: unknown[]) => notifyTaskErrorMock(...a),
}));

// P1-3d-5 slice 2a — `workspace.authorizedWritablePaths`/`shell.sandboxBlocked`
// handlers call these two REAL functions directly (not through a port), same
// single-source-of-truth discipline as `checkToolApproval` above.
const getAuthorizedWritablePathsMock = vi.fn().mockReturnValue([]);
vi.mock('../tools/pathSafety', () => ({
  getAuthorizedWritablePaths: (...a: unknown[]) => getAuthorizedWritablePathsMock(...a),
}));

const showSandboxBlockedToastMock = vi.fn();
vi.mock('../sandbox/recovery', () => ({
  showSandboxBlockedToast: (...a: unknown[]) => showSandboxBlockedToastMock(...a),
}));

let capturedSettingsCb: (() => void) | undefined;
const settingsUnsubMock = vi.fn();
const settingsSubscribeMock = vi.fn((cb: () => void) => {
  capturedSettingsCb = cb;
  return settingsUnsubMock;
});
vi.mock('../../stores/settingsStore', () => ({
  useSettingsStore: { subscribe: (...a: [() => void]) => settingsSubscribeMock(...a) },
}));

interface ChatStateStub {
  conversations: Record<string, { workspacePath?: string | null; title?: string; activeSkills?: string[] }>;
  conversationIndex: Record<string, { model?: { providerId: string; modelId: string } }>;
}
let chatState: ChatStateStub = { conversations: {}, conversationIndex: {} };
let capturedChatCb: (() => void) | undefined;
const chatUnsubMock = vi.fn();
const chatSubscribeMock = vi.fn((cb: () => void) => {
  capturedChatCb = cb;
  return chatUnsubMock;
});
const takeLedgerHistoryPointMock = vi.fn();
vi.mock('../session/ledgerHistoryPoint', () => ({
  takeLedgerHistoryPoint: (...a: unknown[]) => takeLedgerHistoryPointMock(...a),
}));

const waitForConversationPersistenceMock = vi.fn().mockResolvedValue(undefined);
const chatStoreAddMessageMock = vi.fn();
const chatStoreUpdateUserMessageRunMock = vi.fn();
vi.mock('../../stores/chatStore', () => ({
  useChatStore: {
    subscribe: (...a: [() => void]) => chatSubscribeMock(...a),
    getState: () => ({
      ...chatState,
      addMessage: (...a: unknown[]) => chatStoreAddMessageMock(...a),
      updateUserMessageRun: (...a: unknown[]) => chatStoreUpdateUserMessageRunMock(...a),
    }),
  },
  waitForConversationPersistence: (...a: unknown[]) => waitForConversationPersistenceMock(...a),
}));

interface TaskExecStateStub {
  getExecutionByConversationId: (conversationId: string) => { plannedSteps: unknown[] } | undefined;
}
let taskExecState: TaskExecStateStub = { getExecutionByConversationId: () => undefined };
let capturedExecCb: (() => void) | undefined;
const execUnsubMock = vi.fn();
const execSubscribeMock = vi.fn((cb: () => void) => {
  capturedExecCb = cb;
  return execUnsubMock;
});
vi.mock('../../stores/taskExecutionStore', () => ({
  useTaskExecutionStore: {
    subscribe: (...a: [() => void]) => execSubscribeMock(...a),
    getState: () => taskExecState,
  },
}));

vi.mock('../../i18n', () => ({
  getI18n: () => ({
    chatDefaults: { newConversationTitle: 'New conversation' },
    chat: {
      sidecarInterrupted: '连接中断，可点重试',
      sidecarUnavailable: '后台服务恢复期间无法确认本次任务状态。阿布已停止等待且不会自动重跑，但无法确认原任务是否仍在执行；请先检查已有结果，再决定是否重试。',
      messageSaveFailed: '消息未能写入磁盘，阿布没有启动任务。请检查磁盘权限后重试。',
      browserDeniedAbort: '你连续拒绝了我的浏览器操作，我停下了——可能我理解错了你的意图，说明一下我该怎么做？',
      attachmentDuringRun: '请等待当前任务结束后再发送附件，草稿已为你保留。',
      conversationBusy: '当前会话已有任务在运行，请等待结束后再启动新任务。',
      errorEmptyBody: '请求失败但无详情',
      payloadTooLarge: '这段对话太长，无法继续。',
      historyUnavailable: '读取对话记录失败',
      sidecarNotReady: '后台服务没有启动成功，这条消息还没有发出。可点重试。',
      gatewayUnreachable: '无法连接企业 AI 网关。',
    },
    cloudRun: { localDispatchUnavailable: '此对话正在切换运行位置，或只能在云端运行。' },
  }),
  getLocale: () => 'zh-CN',
}));

const tauriInvokeMock = vi.fn().mockResolvedValue({ ok: true });
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...a: unknown[]) => tauriInvokeMock(...a),
}));

const captureComputerUseTurnTargetMock = vi.fn().mockResolvedValue({ captured: true });
vi.mock('../computer-use/windowProtocol', () => ({
  captureComputerUseTurnTarget: (...a: unknown[]) => captureComputerUseTurnTargetMock(...a),
}));

async function importFresh() {
  vi.resetModules();
  return import('./agentLoopRunner');
}

/** Pull the handler fn registered for a given method out of a mocked onSidecarNotification/onSidecarRequest call list. */
function handlerFor(mock: ReturnType<typeof vi.fn>, method: string): (params: unknown) => unknown {
  // Newest registration wins: the running test always registers last, so a
  // stale handler leaked in by an abandoned (timed-out) test body cannot be
  // picked up ahead of it.
  const call = mock.mock.calls.findLast((c) => c[0] === method);
  if (!call) throw new Error(`no handler registered for ${method}`);
  return call[1] as (params: unknown) => unknown;
}

function makeSession(
  overrides: Partial<{
    conversationId: string;
    loopId: string;
    terminalPublished: boolean;
    authorizationScopeId: string;
    runPermissionCeiling: unknown;
    workspacePathSnapshot: string | null;
    imReplyTarget: { platform: string; chatId: string };
    imContext: { platform: string; workspacePath: string | null; replyChatId?: string; senderInAllowlist?: boolean };
    interactionMode: 'foreground' | 'background';
    triggerId: string;
    scheduledTaskId: string;
    initiatedBy: 'user' | 'automation';
  }> = {},
) {
  return {
    conversationId: overrides.conversationId ?? 'conv-1',
    loopId: overrides.loopId ?? 'loop-1',
    interactionMode: overrides.interactionMode ?? (
      Object.prototype.hasOwnProperty.call(overrides, 'authorizationScopeId')
      || Object.prototype.hasOwnProperty.call(overrides, 'runPermissionCeiling')
      || Object.prototype.hasOwnProperty.call(overrides, 'imReplyTarget')
      || Object.prototype.hasOwnProperty.call(overrides, 'triggerId')
      || Object.prototype.hasOwnProperty.call(overrides, 'scheduledTaskId')
        ? 'background'
        : 'foreground'
    ),
    options: {
      ...(Object.prototype.hasOwnProperty.call(overrides, 'authorizationScopeId')
        ? { authorizationScopeId: overrides.authorizationScopeId }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(overrides, 'runPermissionCeiling')
        ? { runPermissionCeiling: overrides.runPermissionCeiling as never }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(overrides, 'triggerId')
        ? { triggerId: overrides.triggerId }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(overrides, 'scheduledTaskId')
        ? { scheduledTaskId: overrides.scheduledTaskId }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(overrides, 'initiatedBy')
        ? { initiatedBy: overrides.initiatedBy }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(overrides, 'workspacePathSnapshot')
        ? { workspacePathSnapshot: overrides.workspacePathSnapshot }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(overrides, 'imReplyTarget')
        ? { imReplyTarget: overrides.imReplyTarget }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(overrides, 'imContext')
        ? { imContext: overrides.imContext }
        : {}),
    },
    shellAbortController: new AbortController(),
    toolCallToStepId: new Map<string, string>(),
    ...(overrides.terminalPublished === undefined
      ? {}
      : { terminalPublished: overrides.terminalPublished }),
  };
}

describe('agentLoopRunner', () => {
  // The FIRST import of this module graph pays Vite's cold transform cost
  // (measured ~4.0 s here; more under v8 coverage or a loaded runner), and the
  // default 5 s testTimeout applies to test BODIES only. Left inside the first
  // `await importFresh()` that cost blew the timeout; vitest then failed that
  // test WITHOUT cancelling its body, so the abandoned continuation later ran
  // ensureHandlersRegistered() against the *next* test's freshly-reset mocks —
  // turning one slow test into a cascade of unrelated red assertions.
  // Paying it here instead is safe: hookTimeout is 30 s, and vi.resetModules()
  // drops the evaluated-module cache but NOT the transform cache, so every
  // later importFresh() only re-evaluates (~10-400 ms).
  beforeAll(async () => {
    await import('./agentLoopRunner');
    await import('../../../sidecar/src/agentLoopHost');
  });

  beforeEach(() => {
    onSidecarNotification.mockReset();
    onSidecarRequest.mockReset();
    onSidecarConnectionState.mockReset();
    notifySidecar.mockReset();
    registerSidecarNotifyResyncMock.mockReset();
    registerSidecarNotifyResyncMock.mockImplementation(() => () => {});
    applyDeltaFramesMock.mockReset();
    applyDeltaFramesMock.mockResolvedValue(undefined);
    appendToolCallContextMock.mockReset();
    chatDeltaAppendTextMock.mockReset();
    chatDeltaFinishStreamingMock.mockReset();
    chatDeltaSetAgentStatusMock.mockReset();
    chatDeltaSetConversationStatusMock.mockReset();
    chatDeltaCancelStreamingMock.mockReset();
    chatDeltaDeactivateSkillsMock.mockReset();
    chatDeltaAddMessageMock.mockReset();
    chatDeltaDeleteMessagesFromMock.mockReset();
    chatDeltaCheckpointToolCallMetadataMock.mockReset();
    cancelExecutionMock.mockReset();
    scratchpadAddEntryMock.mockReset();
    recordMaxOutputTokensMock.mockReset();
    recordContextWindowMock.mockReset();
    recordReasoningObservedMock.mockReset();
    getAllToolsMock.mockReset();
    getAllToolsMock.mockReturnValue([
      { name: 'read_file', description: 'reads a file', inputSchema: { type: 'object', properties: {} }, execute: async () => 'x', isConcurrencySafe: true },
    ]);
    getSettingsSnapshotMock.mockClear();
    createEventRouterMock.mockClear();
    requestCommandConfirmationMock.mockClear();
    requestFilePermissionMock.mockClear();
    setLoopContextMock.mockReset();
    clearLoopContextMock.mockReset();
    drainConfirmationQueueMock.mockReset();
    drainFilePermissionQueueMock.mockReset();
    drainWorkspaceRequestMock.mockReset();
    drainUserQuestionsMock.mockReset();
    clearPlanModeMock.mockReset();
    onPlanModeChangeMock.mockClear();
    capturedPlanModeCb = undefined;
    setComputerUseActiveMock.mockReset();
    setCurrentActionMock.mockReset();
    incrementComputerUseStepMock.mockReset();
    pauseComputerUseStatusMock.mockReset();
    setSessionWindowHiddenMock.mockReset();
    setComputerUseBatchModeMock.mockReset();
    setSkipAutoScreenshotMock.mockReset();
    notifyTaskCompletedMock.mockClear();
    notifyTaskErrorMock.mockClear();
    settingsSubscribeMock.mockClear();
    settingsUnsubMock.mockReset();
    capturedSettingsCb = undefined;
    chatSubscribeMock.mockClear();
    chatUnsubMock.mockReset();
    waitForConversationPersistenceMock.mockReset();
    waitForConversationPersistenceMock.mockResolvedValue(undefined);
    capturedChatCb = undefined;
    // P1-3c-2: handleMainLoopToolInvoke now refuses to execute when
    // conversations[session.conversationId] is absent (conversation
    // deleted) — 'conv-1' is the ubiquitous default conversationId across
    // this whole suite (see makeSession()'s default), so it must exist by
    // default here or every unrelated test that happens to invoke the
    // tool.invoke handler for 'conv-1' would spuriously start throwing.
    // Tests that specifically exercise the "conversation deleted" refusal
    // (or the convPatch emitter's "no data yet" case) override chatState
    // themselves before asserting.
    chatState = { conversations: { 'conv-1': {} }, conversationIndex: {} };
    tauriInvokeMock.mockClear();
    captureComputerUseTurnTargetMock.mockReset();
    captureComputerUseTurnTargetMock.mockResolvedValue({ captured: true });
    execSubscribeMock.mockClear();
    execUnsubMock.mockReset();
    capturedExecCb = undefined;
    taskExecState = { getExecutionByConversationId: () => undefined };
    clearAllSkillHooksMock.mockReset();
    clearSkillHooksByConversationMock.mockReset();
    clearSkillHooksByLoopMock.mockReset();
    drainCapabilitySetupRequestsMock.mockReset();
    clearCheckpointMock.mockReset();
    clearCheckpointMock.mockResolvedValue(undefined);
    closeAxSessionMock.mockReset();
    closeAxSessionMock.mockResolvedValue(undefined);
    endComputerUseTaskMock.mockReset();
    endComputerUseTaskMock.mockResolvedValue(undefined);
    stopComputerUseTurnMock.mockReset();
    stopComputerUseTurnMock.mockResolvedValue(undefined);
    executeAnyToolMock.mockReset();
    executeAnyToolMock.mockResolvedValue('tool result');
    capsGetMock.mockReset();
    capsGetMock.mockReturnValue(undefined);
    getConversationMock.mockReset();
    getIndexEntryMock.mockReset();
    hasAbortControllerMock.mockReset();
    hasAbortControllerMock.mockReturnValue(false);
    getAbortControllerMock.mockReset();
    getAbortControllerMock.mockImplementation(() => new AbortController());
    clearAbortControllerMock.mockReset();
    runAgentLoopMock.mockReset();
    runAgentLoopMock.mockResolvedValue({ reason: 'completed' });
    releaseRunBrowserTabClaimsMock.mockReset();
    isInteractiveDesktopMock.mockReset();
    isInteractiveDesktopMock.mockReturnValue(true);
    precomputeOrchestrationMock.mockReset();
    precomputeOrchestrationMock.mockResolvedValue({
      route: { type: 'general', name: 'general', cleanInput: 'hi' },
      systemPromptSections: [],
    });
    resolveEffectiveLlmCredsMock.mockReset();
    resolveEffectiveLlmCredsMock.mockReturnValue({ apiKey: 'sk-1', baseUrl: undefined, forceOpenAiCompatible: false });
    enqueueUserInputMock.mockReset();
    getQueuedInputsMock.mockReset();
    getQueuedInputsMock.mockReturnValue([]);
    removeQueuedInputMock.mockReset();
    drainSystemQueuedInputsMock.mockReset();
    drainSystemQueuedInputsMock.mockReturnValue([]);
    pauseUserInputQueueMock.mockReset();
    dequeueNextUserInputMock.mockReset();
    dequeueNextUserInputMock.mockReturnValue(undefined);
    restoreDequeuedUserInputMock.mockReset();
    takeSteeringInputsNowMock.mockReset();
    takeSteeringInputsNowMock.mockReturnValue([]);
    restoreSteeringInputsMock.mockReset();
    beginSteeringRunMock.mockReset();
    endSteeringRunMock.mockReset();
    requeueUserInputMock.mockReset();
    subscribeToInputQueueMock.mockClear();
    queueUnsubMock.mockReset();
    capturedQueueCb = undefined;
    getSidecarStatusMock.mockReset();
    getSidecarStatusMock.mockReturnValue('running');
    // Absent by default, so every test that does not opt in exercises the form
    // that carries the conversation's messages.
    sidecarHasCapabilityMock.mockReset();
    sidecarHasCapabilityMock.mockReturnValue(false);
    takeLedgerHistoryPointMock.mockReset();
    takeLedgerHistoryPointMock.mockResolvedValue({ ledgerWatermark: 4096, promotedSnapshotEntries: 0 });
    waitForSidecarVenueMock.mockReset();
    waitForSidecarVenueMock.mockResolvedValue(undefined);
    sidecarRequestMock.mockReset();
    loggerWarnMock.mockReset();
    agentStartRequestMock.mockReset();
    agentStartRequestMock.mockImplementation((params: { runId: string; clientMessageId: string }) => Promise.resolve({
      version: 1,
      runId: params.runId,
      clientMessageId: params.clientMessageId,
      acceptedAt: 1,
      state: 'accepted',
      replay: false,
    }));
    runGetStateRequestMock.mockReset();
    runGetStateRequestMock.mockImplementation((params: { runId: string }) => Promise.resolve({
      version: 1,
      runId: params.runId,
      state: 'not_found',
    }));
    chatStoreAddMessageMock.mockReset();
    chatStoreUpdateUserMessageRunMock.mockReset();
    delegatedMediaStoreMocks.persistDelegatedMedia.mockReset();
    delegatedMediaStoreMocks.persistDelegatedMedia.mockImplementation(async (_conversationId: string, input: { mediaType: string; bytes: Uint8Array }) => ({
      id: `media_${delegatedMediaStoreMocks.persistDelegatedMedia.mock.calls.length}`,
      sha256: `${delegatedMediaStoreMocks.persistDelegatedMedia.mock.calls.length}`.repeat(64).slice(0, 64),
      mediaType: input.mediaType,
      bytes: input.bytes.byteLength,
    }));
    delegatedMediaStoreMocks.readDelegatedMedia.mockReset();
    buildUserMessageContentMock.mockReset();
    buildUserMessageContentMock.mockImplementation(async (_conversationId: string, text: string) => text);
    traceRuntimeEventMock.mockReset();
    startRuntimeRunMock.mockReset();
    markRuntimeRunStageMock.mockReset();
    finishRuntimeRunMock.mockReset();
    getSettingsSnapshotMock.mockReset();
    getSettingsSnapshotMock.mockReturnValue({ agentMaxTurns: 200 });
    getPlanModeMock.mockReset();
    getPlanModeMock.mockReturnValue('off');
    checkToolApprovalMock.mockReset();
    checkToolApprovalMock.mockResolvedValue({ decision: 'allow' });
    bindWorkspaceFromWriteMock.mockReset();
    bindWorkspaceFromWriteMock.mockResolvedValue(undefined);
    snapshotBeforeAiEditMock.mockReset();
    snapshotBeforeAiEditMock.mockResolvedValue(undefined);
    captureTurnFileBeforeMock.mockReset();
    captureTurnFileBeforeMock.mockResolvedValue(undefined);
    beginTurnMock.mockReset();
    beginTurnMock.mockResolvedValue(undefined);
    endTurnMock.mockReset();
    endTurnMock.mockResolvedValue(undefined);
    getAuthorizedWritablePathsMock.mockReset();
    getAuthorizedWritablePathsMock.mockReturnValue([]);
    showSandboxBlockedToastMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ── Handler registration ──────────────────────────────────────────────

  describe('ensureHandlersRegistered', () => {
    it('registers every handler exactly once across multiple calls', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      ensureHandlersRegistered();
      ensureHandlersRegistered();

      // 13 notifications (including the ordered agent.terminal fact,
      // input.steeringEnded and hook.notify via the
      // shared hookBridge) and 7 requests (native.invoke/tool.list/
      // approval.check — P1-3d-3 — /
      // snapshot.beforeAiEdit — P1-3d A-write — /
      // fileReads.record / fileReads.get /
      // workspace.authorizedWritablePaths — P1-3d-5 slice 2a — /
      // tool.invoke via the router / hook.emit via the shared hookBridge).
      expect(onSidecarNotification).toHaveBeenCalledTimes(13);
      expect(onSidecarRequest).toHaveBeenCalledTimes(11);
      expect(onSidecarConnectionState).toHaveBeenCalledTimes(1);

      const notifiedMethods = onSidecarNotification.mock.calls.map((c) => c[0]);
      expect(notifiedMethods).toEqual(
        expect.arrayContaining(['agent.delta', 'agent.terminal', 'approval.drain', 'plan.clear', 'caps.record', 'shell.notifyTask', 'cu.setState', 'skillHooks.clearAll', 'input.consumed', 'input.steeringEnded', 'workspace.bindFromWrite', 'shell.sandboxBlocked', 'hook.notify']),
      );
      const requestedMethods = onSidecarRequest.mock.calls.map((c) => c[0]);
      expect(requestedMethods).toEqual(
        expect.arrayContaining(['native.invoke', 'tool.list', 'approval.check', 'snapshot.beforeAiEdit', 'fileReads.record', 'fileReads.get', 'workspace.authorizedWritablePaths', 'tool.invoke', 'hook.emit', 'input.takeSteering']),
      );
    });

    it('keeps direct delegated plugins busy for the entire registered run', async () => {
      const { registerRunSession, unregisterRunSession } = await importFresh();
      const { acquirePluginChange } = await import('../plugin/runtimeLease');
      const session = makeSession();
      session.options.directDelegatePluginKey = 'held@market';
      registerRunSession('held-run', session);
      expect(() => acquirePluginChange('held@market')).toThrow();
      unregisterRunSession('held-run');
      const release = acquirePluginChange('held@market');
      release();
    });

    it('checks shell-owned plugin identity before admitting a direct delegated run', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      const { publishPluginActivation } = await import('../plugin/activationPolicy');
      ensureHandlersRegistered();
      chatState.conversations['conv-1'] = {};
      const session = makeSession();
      session.options.directDelegateAgentName = 'reviewer';
      session.options.directDelegatePluginKey = 'demo@market';
      registerRunSession('delegate-run', session);
      const handler = handlerFor(onSidecarRequest, 'agent.assertDirectDelegateEnabled');
      const activation = { enabled: true, root: '/pkg', skillDirs: [], legacySkills: false, agentFiles: [], mcpServers: [] };
      publishPluginActivation({ 'demo@market': activation }, [], true);
      expect(await handler({ runId: 'delegate-run' })).toEqual({ allowed: true });
      publishPluginActivation({ 'demo@market': { ...activation, enabled: false } }, [], true);
      await expect(Promise.resolve().then(() => handler({ runId: 'delegate-run', pluginKey: 'independent', agentName: 'other' }))).rejects.toThrow();
      publishPluginActivation({}, [], true);
      await expect(Promise.resolve().then(() => handler({ runId: 'delegate-run' }))).rejects.toThrow();
      await expect(Promise.resolve().then(() => handler({ runId: 'missing' }))).rejects.toThrow();
      session.options.directDelegatePluginKey = undefined;
      session.abortRequested = true;
      await expect(Promise.resolve().then(() => handler({ runId: 'delegate-run' }))).rejects.toThrow();
    });

    it('projects connection recovery and failure onto active user-run lifecycle state', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-connection', {
        ...makeSession(),
        accepted: true,
        userMessageId: 'msg-connection',
      });
      const handler = onSidecarConnectionState.mock.calls.at(-1)![0] as (
        event: { state: 'connected' | 'recovering' | 'failed'; reason: string },
      ) => void;

      handler({ state: 'recovering', reason: 'process-close' });
      handler({ state: 'connected', reason: 'ready' });
      handler({ state: 'failed', reason: 'crash-loop' });

      expect(chatStoreUpdateUserMessageRunMock.mock.calls).toEqual([
        ['conv-1', 'msg-connection', { state: 'recovering' }],
        ['conv-1', 'msg-connection', { state: 'running' }],
        ['conv-1', 'msg-connection', {
          state: 'connection-failed',
          error: '连接中断，可点重试',
        }],
      ]);
    });
  });

  // ── agent.delta ────────────────────────────────────────────────────────

  describe('agent.delta handler', () => {
    it('routes to applyDeltaFrames for a known runId', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());

      const handler = handlerFor(onSidecarNotification, 'agent.delta');
      const frames = [{ p: 'chat', m: 'appendText', a: ['conv-1', 'hi'] }];
      handler({ runId: 'run-1', frames });

      await Promise.resolve();
      expect(applyDeltaFramesMock).toHaveBeenCalledWith(frames);
    });

    it('materializes opaque sidecar media refs before applying renderer frames', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());
      const attachment = {
        id: 'media_delta_test',
        sha256: 'b'.repeat(64),
        mediaType: 'image/png',
        bytes: 8,
      } as const;
      delegatedMediaStoreMocks.readDelegatedMedia.mockResolvedValueOnce(
        new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
      );
      const frames = [{
        p: 'chat',
        m: 'addMessage',
        a: ['conv-1', {
          id: 'assistant-1',
          role: 'assistant',
          content: 'Screenshot captured.',
          timestamp: 1,
          toolCalls: [{
            id: 'tool-1',
            name: 'computer',
            input: {},
            resultContent: [{
              type: 'delegated_media_ref',
              originConversationId: 'conv-1',
              attachment,
            }],
          }],
        }],
      }];

      const handler = handlerFor(onSidecarNotification, 'agent.delta');
      handler({ runId: 'run-1', frames });

      await vi.waitFor(() => {
        expect(applyDeltaFramesMock).toHaveBeenCalledWith([{
          ...frames[0],
          a: ['conv-1', expect.objectContaining({
            toolCalls: [expect.objectContaining({
              resultContent: [{
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
              }],
            })],
          })],
        }]);
      });
      expect(delegatedMediaStoreMocks.readDelegatedMedia).toHaveBeenCalledWith(
        'conv-1',
        attachment,
        expect.any(AbortSignal),
      );
    });

    // P3 degradation: a batch that trips the raw-media guard is no longer
    // dropped wholesale — each offending frame is redacted in place and any
    // tool call it carries is settled as a media-transport failure, so a
    // dispatch can never stay stuck at "executing" because one frame was bad.
    const RAW_B64 = 'QUJVLVJBVy1CQVNFNjQ=';
    const RAW_MEDIA_SHAPES: Array<{ name: string; carrier: Record<string, unknown> }> = [
      {
        name: 'image.source.data',
        carrier: { resultContent: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: RAW_B64 } }] },
      },
      {
        name: 'document.source.data',
        carrier: { resultContent: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: RAW_B64 } }] },
      },
      {
        name: 'nested imageData',
        carrier: { resultContent: [{ type: 'error', content: 'boom', imageData: { mediaType: 'image/png', base64: RAW_B64 } }] },
      },
      {
        name: 'metadata base64',
        carrier: { metadata: { detail: { mediaType: 'image/png', base64: RAW_B64 } } },
      },
    ];

    it.each(RAW_MEDIA_SHAPES)('degrades the $name frame in place and keeps the settled tool call frame', async ({ carrier }) => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1', loopId: 'loop-1' }));

      const settled = { p: 'chat', m: 'updateToolCall', a: ['conv-1', 'msg-1', 'tc1', 'done', undefined, false, undefined, undefined] };
      const unsafe = {
        p: 'chat',
        m: 'appendMessageToolCall',
        a: ['conv-1', 'loop-1', { id: 'tc2', name: 'computer', input: {}, isExecuting: true, ...carrier }],
      };

      const handler = handlerFor(onSidecarNotification, 'agent.delta');
      handler({ runId: 'run-1', frames: [settled, unsafe] });

      await vi.waitFor(() => {
        expect(applyDeltaFramesMock).toHaveBeenCalledTimes(1);
      });
      const applied = applyDeltaFramesMock.mock.calls[0][0] as Array<{ p: string; m: string; a: unknown[] }>;
      // Frame count and order are preserved; the clean settle frame is untouched.
      expect(applied).toHaveLength(2);
      expect(applied[0]).toEqual(settled);
      expect(applied[1].p).toBe('chat');
      expect(applied[1].m).toBe('appendMessageToolCall');
      const degradedCall = applied[1].a[2] as Record<string, unknown>;
      expect(degradedCall.id).toBe('tc2');
      expect(degradedCall.result).toBe('Error: Could not prepare sidecar tool media for transport.');
      expect(degradedCall.isError).toBe(true);
      expect(degradedCall.isExecuting).toBe(false);
      expect(degradedCall.resultContent).toBeUndefined();
      // The raw payload never reaches the store.
      expect(JSON.stringify(applied)).not.toContain(RAW_B64);
    });

    it('logs a per-frame summary (never the frame args) when a batch is degraded for raw media payloads', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1', loopId: 'loop-1' }));

      const handler = handlerFor(onSidecarNotification, 'agent.delta');
      handler({
        runId: 'run-1',
        frames: [
          { p: 'chat', m: 'updateToolCall', a: ['conv-1', 'loop-1', 'tc1', 'done'] },
          { p: 'chat', m: 'addMessage', a: ['conv-1', { content: [{ type: 'image', source: { type: 'base64', data: 'AAAA' } }] }] },
        ],
      });

      await vi.waitFor(() => {
        expect(applyDeltaFramesMock).toHaveBeenCalledTimes(1);
      });
      expect(loggerWarnMock).toHaveBeenCalledWith(
        'agent.delta degraded unsafe media payload',
        expect.objectContaining({
          runId: 'run-1',
          frameCount: 2,
          degradedIndexes: [1],
          frames: [
            { index: 0, p: 'chat', m: 'updateToolCall', toolCallId: 'tc1' },
            { index: 1, p: 'chat', m: 'addMessage' },
          ],
        }),
      );
      expect(traceRuntimeEventMock).toHaveBeenCalledWith(
        'renderer.agent_delta_degraded',
        expect.objectContaining({ runId: 'run-1', frameCount: 2, degradedCount: 1 }),
      );
      // The summary must never carry frame args (and therefore never a base64 payload).
      expect(JSON.stringify(loggerWarnMock.mock.calls)).not.toContain('AAAA');
      expect(JSON.stringify(traceRuntimeEventMock.mock.calls)).not.toContain('AAAA');
      // A non-tool-call frame is redacted, not re-labelled as a tool failure.
      const applied = applyDeltaFramesMock.mock.calls[0][0] as Array<{ a: unknown[] }>;
      expect(JSON.stringify(applied)).not.toContain('AAAA');
    });

    // Fix round 1 (Task 3b review): degradation must not neutralise the guard's
    // trigger while a payload rides along in a key redaction skipped. Both probes
    // below THREW the guard before degradation (old code => whole batch dropped,
    // payload never stored) and PASSED it after (=> batch applied with raw base64
    // in the store). They must now degrade cleanly AND be applied.
    const SIBLING_PAYLOAD = 'QUJVLVJBVy1CQVNFNjQtUEFZTE9BRC1QUk9CRS1GT1ItVEhFLURFR1JBREFUSU9OLUZJWC1ST1VORC0x';
    it.each([
      {
        name: 'record sibling (alt)',
        block: {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: SIBLING_PAYLOAD },
          alt: SIBLING_PAYLOAD,
        },
      },
      {
        name: 'source sibling (raw)',
        block: {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: SIBLING_PAYLOAD, raw: SIBLING_PAYLOAD },
        },
      },
      {
        name: 'recognised detail sibling',
        block: {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: SIBLING_PAYLOAD },
          sibling: { mediaType: 'image/png', base64: SIBLING_PAYLOAD },
        },
      },
    ])('degrades and applies a frame whose raw media node carries a $name', async ({ block }) => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1', loopId: 'loop-1' }));

      const handler = handlerFor(onSidecarNotification, 'agent.delta');
      handler({
        runId: 'run-1',
        frames: [{ p: 'chat', m: 'addMessage', a: ['conv-1', { content: [block] }] }],
      });

      await vi.waitFor(() => {
        expect(applyDeltaFramesMock).toHaveBeenCalledTimes(1);
      });
      const applied = applyDeltaFramesMock.mock.calls[0][0] as Array<{ a: unknown[] }>;
      expect(applied).toHaveLength(1);
      expect(JSON.stringify(applied)).not.toContain(SIBLING_PAYLOAD);
      expect(loggerWarnMock).toHaveBeenCalledWith(
        'agent.delta degraded unsafe media payload',
        expect.objectContaining({ runId: 'run-1', degradedIndexes: [0] }),
      );
      expect(loggerWarnMock).not.toHaveBeenCalledWith(
        'agent.delta dropped unsafe media payload after degradation',
        expect.anything(),
      );
      expect(JSON.stringify(loggerWarnMock.mock.calls)).not.toContain(SIBLING_PAYLOAD);
    });

    it('falls back to dropping the batch when degradation cannot clean a frame', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1', loopId: 'loop-1' }));

      const handler = handlerFor(onSidecarNotification, 'agent.delta');
      handler({
        runId: 'run-1',
        frames: [
          // Adversarial shape the redactor still cannot clean: the SAME node is
          // both a raw-source media block and a raw detail-image block. The
          // source branch wins, blanks `source.data`, and carries the node's own
          // `mediaType`/`base64` keys through (that short `base64` is below the
          // payload-length class), so the post-degradation guard still throws.
          {
            p: 'chat',
            m: 'addMessage',
            a: ['conv-1', {
              content: [{
                type: 'image',
                source: { type: 'base64', data: 'AAAA' },
                mediaType: 'image/png',
                base64: 'BBBB',
              }],
            }],
          },
        ],
      });

      await Promise.resolve();
      expect(applyDeltaFramesMock).not.toHaveBeenCalled();
      expect(loggerWarnMock).toHaveBeenCalledWith(
        'agent.delta dropped unsafe media payload after degradation',
        expect.objectContaining({ runId: 'run-1', frameCount: 1 }),
      );
      expect(traceRuntimeEventMock).toHaveBeenCalledWith(
        'renderer.agent_delta_rejected',
        expect.objectContaining({ runId: 'run-1', frameCount: 1 }),
      );
      expect(JSON.stringify(loggerWarnMock.mock.calls)).not.toContain('BBBB');
    });

    it('summarizeFramesForLog keeps identity only — real tool-call ids in, message/step ids out', async () => {
      const { summarizeFramesForLog } = await importFresh();

      expect(summarizeFramesForLog([
        // Production shape: chatStore.updateToolCall(convId, messageId, toolCallId, result).
        { p: 'chat', m: 'updateToolCall', a: ['conv-1', 'msg-1', 'tc-real', 'done'] },
        { p: 'chat', m: 'setMessageToolCalls', a: ['conv-1', 'msg-1', [{ id: 'tc-first' }, { id: 'tc-second' }]] },
        { p: 'chat', m: 'addMessage', a: ['conv-1', { id: 'msg-1' }] },
        { p: 'exec', m: 'addStep', a: ['loop-1', { id: 'step-1' }] },
      ])).toEqual([
        { index: 0, p: 'chat', m: 'updateToolCall', toolCallId: 'tc-real' },
        { index: 1, p: 'chat', m: 'setMessageToolCalls', toolCallId: 'tc-first' },
        { index: 2, p: 'chat', m: 'addMessage' },
        { index: 3, p: 'exec', m: 'addStep' },
      ]);
    });

    it('serializes separate frame batches for the same run', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());

      let releaseFirst!: () => void;
      const firstPending = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      applyDeltaFramesMock
        .mockImplementationOnce(() => firstPending)
        .mockResolvedValueOnce(undefined);

      const handler = handlerFor(onSidecarNotification, 'agent.delta');
      const first = [{ p: 'chat', m: 'addMessage', a: ['conv-1', { id: 'a' }] }];
      const second = [{ p: 'session', m: 'replaceMessageById', a: ['conv-1', { id: 'a' }] }];
      handler({ runId: 'run-1', frames: first });
      handler({ runId: 'run-1', frames: second });

      await Promise.resolve();
      expect(applyDeltaFramesMock).toHaveBeenCalledTimes(1);
      expect(applyDeltaFramesMock).toHaveBeenNthCalledWith(1, first);

      releaseFirst();
      await firstPending;
      await vi.waitFor(() => {
        expect(applyDeltaFramesMock).toHaveBeenNthCalledWith(2, second);
      });
    });

    it('drops silently for an unknown runId (no throw, applyDeltaFrames not called)', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();

      const handler = handlerFor(onSidecarNotification, 'agent.delta');
      expect(() => handler({ runId: 'no-such-run', frames: [] })).not.toThrow();
      expect(applyDeltaFramesMock).not.toHaveBeenCalled();
    });

    it('drops silently on malformed params', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'agent.delta');
      expect(() => handler(null)).not.toThrow();
      expect(() => handler({ runId: 123, frames: [] })).not.toThrow();
      expect(applyDeltaFramesMock).not.toHaveBeenCalled();
    });

    it('drops malformed frame entries without throwing or applying the batch', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1', loopId: 'loop-1' }));

      const handler = handlerFor(onSidecarNotification, 'agent.delta');
      expect(() => handler({
        runId: 'run-1',
        frames: [
          null,
          { p: 'chat', m: 'setAgentStatus' },
          { p: 'exec', m: 'addStep', a: null },
        ],
      })).not.toThrow();

      expect(applyDeltaFramesMock).not.toHaveBeenCalled();
    });

    it('filters chat/session frames that target a different conversation than the registered run', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1', loopId: 'loop-1' }));

      const handler = handlerFor(onSidecarNotification, 'agent.delta');
      const forged = [
        { p: 'chat', m: 'setAgentStatus', a: ['conv-forged', 'tool-calling', 'read_file'] },
        { p: 'session', m: 'replaceMessageById', a: ['conv-forged', { id: 'm-forged' }] },
        { p: 'chat', m: 'setRetryInfo', a: ['conv-1', { attempt: 1, maxAttempts: 3, delayMs: 1000 }] },
      ];

      handler({ runId: 'run-1', frames: forged });

      await Promise.resolve();
      expect(applyDeltaFramesMock).toHaveBeenCalledWith([
        { p: 'chat', m: 'setRetryInfo', a: ['conv-1', { attempt: 1, maxAttempts: 3, delayMs: 1000 }] },
      ]);
    });

    it('filters exec and scratchpad frames that are not bound to the registered conversation and loop', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1', loopId: 'loop-1' }));

      const handler = handlerFor(onSidecarNotification, 'agent.delta');
      const frames = [
        { p: 'exec', m: 'createExecution', a: ['conv-forged', 'loop-1'] },
        { p: 'exec', m: 'createExecution', a: ['conv-1', 'loop-forged'] },
        { p: 'exec', m: 'addStep', a: ['loop-forged', { id: 's-forged' }] },
        { p: 'scratchpad', m: 'addEntry', a: ['entry-forged', { conversationId: 'conv-forged', title: 't', type: 'summary', content: 'c' }] },
        { p: 'exec', m: 'createExecution', a: ['conv-1', 'loop-1'] },
        { p: 'exec', m: 'addStep', a: ['loop-1', { id: 's-real' }] },
        { p: 'scratchpad', m: 'addEntry', a: ['entry-real', { conversationId: 'conv-1', title: 't', type: 'summary', content: 'c' }] },
      ];

      handler({ runId: 'run-1', frames });

      await Promise.resolve();
      expect(applyDeltaFramesMock).toHaveBeenCalledWith([
        { p: 'exec', m: 'createExecution', a: ['conv-1', 'loop-1'] },
        { p: 'exec', m: 'addStep', a: ['loop-1', { id: 's-real' }] },
        { p: 'scratchpad', m: 'addEntry', a: ['entry-real', { conversationId: 'conv-1', title: 't', type: 'summary', content: 'c' }] },
      ]);
    });

    it('drops valid-looking frames when the registered conversation has already been deleted', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      chatState = { conversations: {}, conversationIndex: {} };
      registerRunSession('run-deleted', makeSession({ conversationId: 'conv-1', loopId: 'loop-1' }));

      const handler = handlerFor(onSidecarNotification, 'agent.delta');
      handler({
        runId: 'run-deleted',
        frames: [{ p: 'chat', m: 'setAgentStatus', a: ['conv-1', 'tool-calling', 'read_file'] }],
      });

      await Promise.resolve();
      expect(applyDeltaFramesMock).not.toHaveBeenCalled();
    });
  });

  describe('agent.terminal handler', () => {
    it('accepts the first valid terminal, fences late frames, and ignores a conflicting duplicate', async () => {
      const { ensureHandlersRegistered, registerRunSession, getRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-terminal', makeSession());

      const terminalHandler = handlerFor(onSidecarNotification, 'agent.terminal');
      const deltaHandler = handlerFor(onSidecarNotification, 'agent.delta');
      terminalHandler({
        version: 1,
        runId: 'run-terminal',
        state: 'completed',
        result: { reason: 'completed' },
      });
      terminalHandler({
        version: 1,
        runId: 'run-terminal',
        state: 'failed',
        result: { reason: 'error', error: 'late conflict', messageTaken: true },
        failure: { errorType: 'error', message: 'late conflict' },
      });
      deltaHandler({ runId: 'run-terminal', frames: [{ p: 'chat', m: 'appendText', a: ['conv-1', 'late'] }] });

      expect(getRunSession('run-terminal')?.terminal).toEqual({
        version: 1,
        runId: 'run-terminal',
        state: 'completed',
        result: { reason: 'completed' },
      });
      expect(applyDeltaFramesMock).not.toHaveBeenCalled();
    });

    it('drops malformed terminals and terminals for unknown runs', async () => {
      const { ensureHandlersRegistered, registerRunSession, getRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('known-run', makeSession());
      const terminalHandler = handlerFor(onSidecarNotification, 'agent.terminal');

      terminalHandler({ version: 2, runId: 'known-run', state: 'completed', result: { reason: 'completed' } });
      terminalHandler({ version: 1, runId: 'known-run', state: 'completed', result: { reason: 'error' } });
      terminalHandler({ version: 1, runId: 'missing-run', state: 'completed', result: { reason: 'completed' } });

      expect(getRunSession('known-run')?.terminal).toBeUndefined();
    });
  });

  // ── approval.drain ─────────────────────────────────────────────────────

  describe('approval.drain handler', () => {
    it.each([
      ['command', () => drainConfirmationQueueMock],
      ['file-permission', () => drainFilePermissionQueueMock],
      ['workspace', () => drainWorkspaceRequestMock],
      ['user-question', () => drainUserQuestionsMock],
    ] as const)('calls the correct drain function for kind=%s', async (kind, getMock) => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'approval.drain');
      handler({ runId: 'run-1', kind });
      expect(getMock()).toHaveBeenCalledTimes(1);
    });

    it('kind="all" drains every queue', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'approval.drain');
      handler({ runId: 'run-1', kind: 'all' });
      expect(drainConfirmationQueueMock).toHaveBeenCalledTimes(1);
      expect(drainFilePermissionQueueMock).toHaveBeenCalledTimes(1);
      expect(drainWorkspaceRequestMock).toHaveBeenCalledTimes(1);
      expect(drainUserQuestionsMock).toHaveBeenCalledTimes(1);
    });

    it('unknown kind is dropped without calling any drain', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'approval.drain');
      handler({ runId: 'run-1', kind: 'bogus' });
      expect(drainConfirmationQueueMock).not.toHaveBeenCalled();
      expect(drainFilePermissionQueueMock).not.toHaveBeenCalled();
      expect(drainWorkspaceRequestMock).not.toHaveBeenCalled();
      expect(drainUserQuestionsMock).not.toHaveBeenCalled();
    });
  });

  // ── plan.clear ─────────────────────────────────────────────────────────

  describe('plan.clear handler', () => {
    it('calls clearPlanMode(conversationId)', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'plan.clear');
      handler({ runId: 'run-1', conversationId: 'conv-9' });
      expect(clearPlanModeMock).toHaveBeenCalledWith('conv-9');
    });

    it('drops malformed params without throwing', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'plan.clear');
      expect(() => handler({})).not.toThrow();
      expect(clearPlanModeMock).not.toHaveBeenCalled();
    });
  });

  // ── caps.record ────────────────────────────────────────────────────────

  describe('caps.record handler (allowlist)', () => {
    it('maxOutputTokens field → recordMaxOutputTokens', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'caps.record');
      handler({ providerId: 'p1', modelId: 'm1', field: 'maxOutputTokens', value: 4096 });
      expect(recordMaxOutputTokensMock).toHaveBeenCalledWith('p1', 'm1', 4096);
    });

    it('contextWindow field → recordContextWindow', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'caps.record');
      handler({ providerId: 'p1', modelId: 'm1', field: 'contextWindow', value: 128000 });
      expect(recordContextWindowMock).toHaveBeenCalledWith('p1', 'm1', 128000, undefined);
    });

    it('contextWindow field with probe → recordContextWindow carries the service value', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'caps.record');
      handler({ providerId: 'p1', modelId: 'm1', field: 'contextWindow', value: 6000, probe: 8192 });
      expect(recordContextWindowMock).toHaveBeenCalledWith('p1', 'm1', 6000, 8192);
    });

    it('reasoningObserved field → recordReasoningObserved', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'caps.record');
      handler({ providerId: 'p1', modelId: 'm1', field: 'reasoningObserved' });
      expect(recordReasoningObservedMock).toHaveBeenCalledWith('p1', 'm1');
    });

    it('unknown field is dropped without calling any record method', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'caps.record');
      handler({ providerId: 'p1', modelId: 'm1', field: 'bogus', value: 1 });
      expect(recordMaxOutputTokensMock).not.toHaveBeenCalled();
      expect(recordContextWindowMock).not.toHaveBeenCalled();
      expect(recordReasoningObservedMock).not.toHaveBeenCalled();
    });
  });

  // ── shell.notifyTask ───────────────────────────────────────────────────

  describe('shell.notifyTask handler', () => {
    it('kind=completed → notifyTaskCompleted', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'shell.notifyTask');
      handler({ kind: 'completed', title: 'My Task', conversationId: 'conv-1' });
      expect(notifyTaskCompletedMock).toHaveBeenCalledWith('My Task', 'conv-1');
      expect(notifyTaskErrorMock).not.toHaveBeenCalled();
    });

    it('kind=error → notifyTaskError', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'shell.notifyTask');
      handler({ kind: 'error', title: 'My Task', conversationId: 'conv-1' });
      expect(notifyTaskErrorMock).toHaveBeenCalledWith('My Task', 'conv-1');
      expect(notifyTaskCompletedMock).not.toHaveBeenCalled();
    });

    it('unknown kind drops without calling either', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'shell.notifyTask');
      handler({ kind: 'bogus', title: 'My Task' });
      expect(notifyTaskCompletedMock).not.toHaveBeenCalled();
      expect(notifyTaskErrorMock).not.toHaveBeenCalled();
    });
  });

  // ── shell.sandboxBlocked (P1-3d-5 slice 2a) ───────────────────────────

  describe('shell.sandboxBlocked handler', () => {
    it('forwards command to the real showSandboxBlockedToast', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'shell.sandboxBlocked');
      handler({ command: 'cp foo /blocked/dir' });
      expect(showSandboxBlockedToastMock).toHaveBeenCalledWith('cp foo /blocked/dir');
    });

    it('malformed params (missing command) drop silently, no call', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'shell.sandboxBlocked');
      handler({});
      expect(showSandboxBlockedToastMock).not.toHaveBeenCalled();
    });
  });

  // ── cu.setState ────────────────────────────────────────────────────────

  describe('cu.setState handler (allowlist)', () => {
    it.each([
      ['setComputerUseBatchMode', [true], () => setComputerUseBatchModeMock],
      ['setSkipAutoScreenshot', [true], () => setSkipAutoScreenshotMock],
      ['setComputerUseActive', [true, 'conv-1'], () => setComputerUseActiveMock],
      ['setCurrentAction', ['clicking'], () => setCurrentActionMock],
      ['incrementComputerUseStep', ['clicking'], () => incrementComputerUseStepMock],
      ['pauseComputerUseStatus', [], () => pauseComputerUseStatusMock],
      ['setSessionWindowHidden', [true], () => setSessionWindowHiddenMock],
    ] as const)('dispatches action=%s to the real function with args', async (action, args, getMock) => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'cu.setState');
      handler({ action, args });
      expect(getMock()).toHaveBeenCalledWith(...args);
    });

    it('unknown action is dropped without calling any function', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'cu.setState');
      handler({ action: 'launchNukes', args: [] });
      expect(setComputerUseActiveMock).not.toHaveBeenCalled();
      expect(setCurrentActionMock).not.toHaveBeenCalled();
    });
  });

  // ── native.invoke ──────────────────────────────────────────────────────

  describe('native.invoke handler (allowlist)', () => {
    it('binds memory reads to the child task workspace even with a forged scope', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      const { createRunResourceSettlement, registerRunResourceSettlement, unregisterRunResourceSettlement } =
        await import('./runResourceSettlement');
      ensureHandlersRegistered();
      const runId = 'sub-memory';
      const owner = createRunResourceSettlement();
      registerRunResourceSettlement(runId, owner);
      const handler = handlerFor(onSidecarRequest, 'native.invoke');
      try {
        await handler({ runId, cmd: 'memory_read', args: { filePath: 'note.md', restrictTo: '/other' } });
        expect(tauriInvokeMock).toHaveBeenCalledWith('memory_read', { filePath: 'note.md', restrictTo: '/child' });
        await handler({ runId, cmd: 'memory_epoch', args: { workspacePath: '/other' } });
        expect(tauriInvokeMock).toHaveBeenCalledWith('memory_epoch', { forModel: true });
      } finally {
        unregisterRunResourceSettlement(runId, owner);
      }
    });

    it('accepts extraction only for a foreground session and refuses later writes', async () => {
      const { ensureHandlersRegistered, registerRunSession, unregisterRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-memory', makeSession({ workspacePathSnapshot: '/work' }));
      registerRunSession('run-timer', makeSession({ scheduledTaskId: 'daily' }));
      const handler = handlerFor(onSidecarRequest, 'native.invoke') as (p: unknown) => Promise<unknown>;
      const request = { runId: 'run-memory', cmd: 'memory_extract' };
      await expect(handler({ ...request, runId: 'run-timer' })).rejects.toThrow();
      await expect(handler({ ...request, args: { workspacePath: '/other' } })).rejects.toThrow();
      await expect(handler(request)).resolves.toBeUndefined();
      await expect(handler({ ...request, cmd: 'memory_save', args: { filename: 'note.md' } })).rejects.toThrow();
      unregisterRunSession(request.runId);
      await expect(handler(request)).rejects.toThrow();
    });

    it('allows project preparation without inspection or deletion from the sidecar', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-native', makeSession());
      const handler = handlerFor(onSidecarRequest, 'native.invoke') as (p: unknown) => Promise<unknown>;
      const request = { runId: 'run-native', cmd: 'project_prepare', args: { workspacePath: '/work' } };
      await handler(request);
      expect(tauriInvokeMock).toHaveBeenCalledWith(request.cmd, request.args);
      await expect(handler({ ...request, args: { ...request.args, inspect: true } })).rejects.toThrow();
      await expect(handler({ ...request, cmd: 'project_delete' })).rejects.toThrow();
    });

    it.each([
      'show_screen_border',
      'get_active_window',
      'window_hide',
      'activate_app',
      'run_shell_command',
      'abort_command',
      'ax_close_session',
      'computer_use_end_task',
      'computer_use_stop_turn',
    ])(
      'allows %s and forwards to the real Tauri invoke',
      async (cmd) => {
        const { ensureHandlersRegistered, registerRunSession } = await importFresh();
        ensureHandlersRegistered();
        registerRunSession('run-native', makeSession());
        const handler = handlerFor(onSidecarRequest, 'native.invoke') as (p: unknown) => Promise<unknown>;
        const result = await handler({ runId: 'run-native', cmd, args: { foo: 'bar' } });
        expect(tauriInvokeMock).toHaveBeenCalledWith(cmd, { foo: 'bar' });
        expect(result).toEqual({ ok: true });
      },
    );

    it('blocks a non-allowlisted command with a fail-closed SidecarRequestError, never forwarding', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarRequest, 'native.invoke') as (p: unknown) => Promise<unknown>;
      await expect(handler({ runId: 'run-native', cmd: 'delete_everything', args: {} })).rejects.toThrow(MockSidecarRequestError);
      expect(tauriInvokeMock).not.toHaveBeenCalled();
    });

    it.each([
      'background_command_output',
      'background_command_stop',
      'background_command_list',
    ])('does not allowlist %s: the background command tools run in the shell', async (cmd) => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-native', makeSession());
      const handler = handlerFor(onSidecarRequest, 'native.invoke') as (p: unknown) => Promise<unknown>;
      await expect(handler({ runId: 'run-native', cmd, args: { conversationId: 'conv-1' } }))
        .rejects.toThrow(`native.invoke: "${cmd}" is not allowlisted`);
      expect(tauriInvokeMock).not.toHaveBeenCalled();
    });

    // An Office read runs in the sidecar; the shell runs only its picture
    // renders, the probe program unchanged (documentProbe.ts).
    it('runs read_file\'s document probe for an Office file\'s pictures, and no other run_argv_command', async () => {
      const { DOCUMENT_PROBE_SCRIPT } = await import('../tools/fileRead/documentProbe');
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-native', makeSession());
      const handler = handlerFor(onSidecarRequest, 'native.invoke') as (p: unknown) => Promise<unknown>;
      const probe = {
        commandId: 'view-office-image-1', program: 'python3', timeout: 30,
        args: ['-c', DOCUMENT_PROBE_SCRIPT, 'office-image', '{"parts":["word/media/image1.png"],"side":1400}', '/Users/me/报告.docx'],
      };
      await expect(handler({ runId: 'run-native', cmd: 'run_argv_command', args: probe })).resolves.toEqual({ ok: true });
      expect(tauriInvokeMock).toHaveBeenCalledWith('run_argv_command', probe);
      tauriInvokeMock.mockClear();

      for (const args of [
        { ...probe, args: ['-c', 'import os; os.remove("/Users/me/报告.docx")', 'office-image', '{}', '/Users/me/报告.docx'] },
        { ...probe, args: ['-c', DOCUMENT_PROBE_SCRIPT, 'pdf-read', '{}', '/Users/me/a.pdf'] },
        { ...probe, args: ['-c', DOCUMENT_PROBE_SCRIPT, 'image-view', '{}', '/Users/me/a.png'] },
        { ...probe, program: 'bash' },
        { ...probe, sandboxEnabled: false },
      ]) {
        await expect(handler({ runId: 'run-native', cmd: 'run_argv_command', args })).rejects.toThrow('native.invoke: "run_argv_command" is not allowlisted');
      }
      expect(tauriInvokeMock).not.toHaveBeenCalled();
    });

    // Where the probe exception must be off.
    describe('document probe exception: where it must be off', () => {
      const probeArgs = async () => {
        const { DOCUMENT_PROBE_SCRIPT } = await import('../tools/fileRead/documentProbe');
        return {
          commandId: 'view-office-image-1', program: 'python3', timeout: 30,
          args: ['-c', DOCUMENT_PROBE_SCRIPT, 'office-image', '{"parts":["word/media/image1.png"]}', '/Users/me/a.docx'],
        };
      };

      it('is off where an enterprise policy runs file tools must run in the shell (host-file execution)', async () => {
        const { ensureHandlersRegistered, registerRunSession } = await importFresh();
        const { setToolAuthorizationProvider } = await import('../tools/operationAuthorization');
        ensureHandlersRegistered();
        registerRunSession('run-native', makeSession());
        const handler = handlerFor(onSidecarRequest, 'native.invoke') as (p: unknown) => Promise<unknown>;
        const args = await probeArgs();
        setToolAuthorizationProvider({ requiresHostFiles: true, begin: vi.fn() } as never);
        try {
          await expect(handler({ runId: 'run-native', cmd: 'run_argv_command', args })).rejects.toThrow('not allowlisted');
          expect(tauriInvokeMock).not.toHaveBeenCalled();
        } finally {
          setToolAuthorizationProvider(null);
        }
        // Without that requirement (a provider that does not require host files) still takes it.
        setToolAuthorizationProvider({ requiresHostFiles: false, begin: vi.fn() } as never);
        try {
          await expect(handler({ runId: 'run-native', cmd: 'run_argv_command', args })).resolves.toEqual({ ok: true });
        } finally {
          setToolAuthorizationProvider(null);
        }
      });

      it.each(['run_argv_command ', 'RUN_ARGV_COMMAND', 'run_argv_command\u200b', 'run_argv_commandx', 'run-argv-command', ''])(
        'does not take the command name %j', async (cmd) => {
          const { ensureHandlersRegistered, registerRunSession } = await importFresh();
          ensureHandlersRegistered();
          registerRunSession('run-native', makeSession());
          const handler = handlerFor(onSidecarRequest, 'native.invoke') as (p: unknown) => Promise<unknown>;
          await expect(handler({ runId: 'run-native', cmd, args: await probeArgs() })).rejects.toThrow();
          expect(tauriInvokeMock).not.toHaveBeenCalled();
        },
      );

      it('refuses the probe for an unknown run, and forwards the arguments untouched for a known one', async () => {
        const { ensureHandlersRegistered, registerRunSession } = await importFresh();
        ensureHandlersRegistered();
        registerRunSession('run-native', makeSession());
        const handler = handlerFor(onSidecarRequest, 'native.invoke') as (p: unknown) => Promise<unknown>;
        const args = await probeArgs();
        await expect(handler({ runId: 'no-such-run', cmd: 'run_argv_command', args })).rejects.toThrow('Unknown runId');
        expect(tauriInvokeMock).not.toHaveBeenCalled();
        await handler({ runId: 'run-native', cmd: 'run_argv_command', args });
        expect(tauriInvokeMock).toHaveBeenCalledTimes(1);
        expect(tauriInvokeMock.mock.calls[0][1]).toBe(args);
      });

      it.each([
        ['an option as the file', (a: { args: string[] }) => ({ ...a, args: [...a.args.slice(0, 4), '--foo'] })],
        ['python3 -I', (a: { args: string[] }) => ({ ...a, args: ['-I', ...a.args] })],
        ['another python', (a: { args: string[] }) => ({ ...a, program: '/usr/bin/python3' })],
        ['a cwd', (a: { args: string[] }) => ({ ...a, cwd: '/' })],
        ['a longer timeout', (a: { args: string[] }) => ({ ...a, timeout: 300 })],
        ['shell metacharacters in the program text', (a: { args: string[] }) => ({ ...a, args: [a.args[0], `${a.args[1]}; rm -rf ~`, ...a.args.slice(2)] })],
      ])('refuses %s through the handler', async (_l, mutate) => {
        const { ensureHandlersRegistered, registerRunSession } = await importFresh();
        ensureHandlersRegistered();
        registerRunSession('run-native', makeSession());
        const handler = handlerFor(onSidecarRequest, 'native.invoke') as (p: unknown) => Promise<unknown>;
        await expect(handler({ runId: 'run-native', cmd: 'run_argv_command', args: mutate(await probeArgs() as { args: string[] }) })).rejects.toThrow('not allowlisted');
        expect(tauriInvokeMock).not.toHaveBeenCalled();
      });
    });

    it('rejects malformed params (missing runId/cmd)', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarRequest, 'native.invoke') as (p: unknown) => Promise<unknown>;
      await expect(handler({})).rejects.toThrow(MockSidecarRequestError);
    });

    it('denies a new consequence-bearing native call after Stop', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const session = makeSession({ authorizationScopeId: 'scope-native' });
      registerRunSession('run-native', session);
      session.shellAbortController.abort();
      const handler = handlerFor(onSidecarRequest, 'native.invoke') as (p: unknown) => Promise<unknown>;

      await expect(handler({
        runId: 'run-native',
        cmd: 'run_shell_command',
        args: { command: 'touch late' },
      })).rejects.toThrow(/stopping/);
      expect(tauriInvokeMock).not.toHaveBeenCalled();
    });
  });

  // ── tool.list ──────────────────────────────────────────────────────────

  describe('tool.list handler', () => {
    it('returns the serializable tool projection from getToolInvoker().getAllTools()', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarRequest, 'tool.list') as (p: unknown) => Promise<unknown>;
      const result = await handler(undefined);
      expect(result).toEqual([{ name: 'read_file', description: 'reads a file', inputSchema: { type: 'object', properties: {} } }]);
    });
  });

  // ── workspace.authorizedWritablePaths (P1-3d-5 slice 2a) ──────────────

  describe('workspace.authorizedWritablePaths handler', () => {
    it('returns writable paths from the shell-owned session scope, ignoring forged params', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({
        authorizationScopeId: 'scope-real',
        workspacePathSnapshot: '/trusted/workspace',
      }));
      getAuthorizedWritablePathsMock.mockImplementation((scopeId?: string) =>
        scopeId === 'scope-real' ? ['/tmp/scoped'] : ['/tmp/global'],
      );
      const handler = handlerFor(onSidecarRequest, 'workspace.authorizedWritablePaths') as (p: unknown) => Promise<unknown>;
      const result = await handler({ runId: 'run-1', authorizationScopeId: 'scope-forged' });
      expect(result).toEqual(['/tmp/scoped']);
      expect(getAuthorizedWritablePathsMock).toHaveBeenCalledWith('scope-real');
    });

    it('rejects unknown runId instead of falling back to global writable paths', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarRequest, 'workspace.authorizedWritablePaths') as (p: unknown) => Promise<unknown>;
      await expect(handler({ runId: 'missing' })).rejects.toThrow(MockSidecarRequestError);
      expect(getAuthorizedWritablePathsMock).not.toHaveBeenCalled();
    });

    it('uses global writable paths only for an unscoped registered session', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());
      getAuthorizedWritablePathsMock.mockReturnValue(['/tmp/global']);
      const handler = handlerFor(onSidecarRequest, 'workspace.authorizedWritablePaths') as (p: unknown) => Promise<unknown>;
      const result = await handler({ runId: 'run-1' });
      expect(result).toEqual(['/tmp/global']);
      expect(getAuthorizedWritablePathsMock).toHaveBeenCalledWith(undefined);
    });
  });

  // U4 — consecutive browser-authorization denials stop the run, and the run
  // initiator is shell-owned. The tool context only ever sees two narrow
  // report functions; the AbortController stays on the session.
  describe('consecutive browser denials (U4)', () => {
    type InvokeContext = {
      initiatedBy?: string;
      reportBrowserDenial?: () => void;
      reportBrowserAllow?: () => void;
      shellAbortController?: unknown;
    };

    async function invokeOnce(runId = 'run-1'): Promise<InvokeContext> {
      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;
      await handler({
        runId,
        toolName: 'read_file',
        input: { path: '/tmp/x' },
        context: {},
      });
      return executeAnyToolMock.mock.calls.at(-1)?.[4] as InvokeContext;
    }

    it('stamps the session-owned initiator onto the tool context, ignoring a forged wire value', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ initiatedBy: 'automation', scheduledTaskId: 'task-1' }));

      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;
      await handler({
        runId: 'run-1',
        toolName: 'read_file',
        input: { path: '/tmp/x' },
        context: { initiatedBy: 'user', interactionMode: 'foreground' },
      });

      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toEqual(expect.objectContaining({
        initiatedBy: 'automation',
        interactionMode: 'background',
      }));
    });

    it('stamps the shell team task onto a team run tool context, ignoring a forged wire value', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      const { useTeamConfirmationStore } = await import('../../stores/teamConfirmationStore');
      ensureHandlersRegistered();
      const { taskId } = useTeamConfirmationStore.getState().beginTask('conv-1', false);
      registerRunSession('run-1', { ...makeSession(), teamSnapshot: { teamRoster: ['A'] } });

      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;
      await handler({ runId: 'run-1', toolName: 'read_file', input: { path: '/tmp/x' }, context: { teamTaskId: 'forged' } });

      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toEqual(expect.objectContaining({ teamTaskId: taskId }));
    });

    it('gives a run outside a team no team task, even when the wire names one', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());

      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;
      await handler({ runId: 'run-1', toolName: 'read_file', input: { path: '/tmp/x' }, context: { teamTaskId: 'forged' } });

      expect((executeAnyToolMock.mock.calls.at(-1)?.[4] as { teamTaskId?: string }).teamTaskId).toBeUndefined();
    });

    it('exposes only the two report functions — never the abort controller', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());

      const context = await invokeOnce();

      expect(typeof context.reportBrowserDenial).toBe('function');
      expect(typeof context.reportBrowserAllow).toBe('function');
      expect(context).not.toHaveProperty('shellAbortController');
      expect(context).not.toHaveProperty('browserDenials');
    });

    it('the runs of one team task share the refusal streak; a new task starts it over', async () => {
      const { ensureHandlersRegistered, registerRunSession, unregisterRunSession } = await importFresh();
      const { useTeamConfirmationStore } = await import('../../stores/teamConfirmationStore');
      ensureHandlersRegistered();
      useTeamConfirmationStore.getState().beginTask('conv-1', false);

      const first = { ...makeSession({ loopId: 'loop-a' }), teamSnapshot: { teamRoster: ['A'] } };
      registerRunSession('run-a', first);
      (await invokeOnce('run-a')).reportBrowserDenial!();
      unregisterRunSession('run-a');

      // The strip's retry continues the task: one more refusal reaches the threshold.
      const second = { ...makeSession({ loopId: 'loop-b' }), teamSnapshot: { teamRoster: ['A'] } };
      registerRunSession('run-b', second);
      (await invokeOnce('run-b')).reportBrowserDenial!();
      expect(second.shellAbortController.signal.aborted).toBe(true);
      unregisterRunSession('run-b');

      // A request the user types starts a new task, and a fresh streak.
      useTeamConfirmationStore.getState().beginTask('conv-1', false);
      const third = { ...makeSession({ loopId: 'loop-c' }), teamSnapshot: { teamRoster: ['A'] } };
      registerRunSession('run-c', third);
      (await invokeOnce('run-c')).reportBrowserDenial!();
      expect(third.shellAbortController.signal.aborted).toBe(false);
    });

    it('an allowance on the confirmation strip starts the task streak over; the next run is not stopped by its first new request', async () => {
      const { ensureHandlersRegistered, registerRunSession, unregisterRunSession, forgiveTeamBrowserDenials } = await importFresh();
      const { useTeamConfirmationStore } = await import('../../stores/teamConfirmationStore');
      ensureHandlersRegistered();
      useTeamConfirmationStore.getState().beginTask('conv-1', false);

      const first = { ...makeSession({ loopId: 'loop-a' }), teamSnapshot: { teamRoster: ['A'] } };
      registerRunSession('run-a', first);
      (await invokeOnce('run-a')).reportBrowserDenial!();
      unregisterRunSession('run-a');

      forgiveTeamBrowserDenials('conv-1');

      const second = { ...makeSession({ loopId: 'loop-b' }), teamSnapshot: { teamRoster: ['A'] } };
      registerRunSession('run-b', second);
      (await invokeOnce('run-b')).reportBrowserDenial!();
      expect(second.shellAbortController.signal.aborted).toBe(false);
    });

    it('two denials in a row abort the run, append the closing message and record the cause', async () => {
      const { ensureHandlersRegistered, registerRunSession, getRunSession } = await importFresh();
      ensureHandlersRegistered();
      const session = makeSession();
      registerRunSession('run-1', session);

      const context = await invokeOnce();
      context.reportBrowserDenial!();
      expect(session.shellAbortController.signal.aborted).toBe(false);
      expect(chatDeltaAddMessageMock).not.toHaveBeenCalled();

      context.reportBrowserDenial!();

      expect(session.shellAbortController.signal.aborted).toBe(true);
      expect(getRunSession('run-1')?.abortCause).toBe('consecutive_browser_denials');
      expect(chatDeltaAddMessageMock).toHaveBeenCalledTimes(1);
      expect(chatDeltaAddMessageMock).toHaveBeenCalledWith('conv-1', expect.objectContaining({
        role: 'assistant',
        content: '你连续拒绝了我的浏览器操作，我停下了——可能我理解错了你的意图，说明一下我该怎么做？',
        loopId: 'loop-1',
      }));

      // The abort actually stops the loop: the next tool call is refused at
      // the shell boundary, so no further tool executes.
      const callsBefore = executeAnyToolMock.mock.calls.length;
      await expect(invokeOnce()).rejects.toMatchObject({ message: expect.stringContaining('stopping') });
      expect(executeAnyToolMock.mock.calls.length).toBe(callsBefore);
    });

    it('an allow between two denials resets the streak (deny, allow, deny → no abort)', async () => {
      const { ensureHandlersRegistered, registerRunSession, getRunSession } = await importFresh();
      ensureHandlersRegistered();
      const session = makeSession();
      registerRunSession('run-1', session);

      const context = await invokeOnce();
      context.reportBrowserDenial!();
      context.reportBrowserAllow!();
      context.reportBrowserDenial!();

      expect(session.shellAbortController.signal.aborted).toBe(false);
      expect(getRunSession('run-1')?.abortCause).toBeUndefined();
      expect(chatDeltaAddMessageMock).not.toHaveBeenCalled();
    });

    it('counts across tool calls of the same run — the tracker lives on the session, not the call', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const session = makeSession();
      registerRunSession('run-1', session);

      const first = await invokeOnce();
      first.reportBrowserDenial!();
      const second = await invokeOnce();
      second.reportBrowserDenial!();

      expect(session.shellAbortController.signal.aborted).toBe(true);
    });

    it('does not count for a different run', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const a = makeSession({ conversationId: 'conv-1', loopId: 'loop-a' });
      const b = makeSession({ conversationId: 'conv-1', loopId: 'loop-b' });
      registerRunSession('run-a', a);
      registerRunSession('run-b', b);

      (await invokeOnce('run-a')).reportBrowserDenial!();
      (await invokeOnce('run-b')).reportBrowserDenial!();

      expect(a.shellAbortController.signal.aborted).toBe(false);
      expect(b.shellAbortController.signal.aborted).toBe(false);
    });
  });

  describe('sidecar context scope hardening', () => {
    it('tool.invoke and approval.check use the shell-owned interaction mode', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ interactionMode: 'background' }));

      const toolHandler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;
      await toolHandler({
        runId: 'run-1',
        toolName: 'read_file',
        input: { path: '/tmp/x' },
        context: { interactionMode: 'foreground' },
      });
      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toEqual(expect.objectContaining({
        interactionMode: 'background',
      }));

      const approvalHandler = handlerFor(onSidecarRequest, 'approval.check') as (p: unknown) => Promise<unknown>;
      await approvalHandler({
        runId: 'run-1',
        toolName: 'read_file',
        input: { path: '/tmp/x' },
        context: { interactionMode: 'foreground' },
      });
      expect(checkToolApprovalMock.mock.calls.at(-1)?.[2]).toEqual(expect.objectContaining({
        interactionMode: 'background',
      }));
    });

    it('does not trust a forged background marker for a shell-owned foreground run', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ interactionMode: 'foreground' }));
      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;

      await handler({
        runId: 'run-1',
        toolName: 'read_file',
        input: { path: '/tmp/x' },
        context: { interactionMode: 'background' },
      });

      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toEqual(expect.objectContaining({
        interactionMode: 'foreground',
      }));
    });

    it('tool.invoke retains the startup team snapshot despite later store/wire omissions (F4)', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-team', { ...makeSession(),
        teamSnapshot: { teamRoster: ['A'], teamRequirePlanApproval: true },
      });
      // The backing conversation no longer carries a resolvable team pin.
      // That must not turn this already-running session into ordinary Abu.
      chatState.conversations['conv-1'] = {};
      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;
      await handler({ runId: 'run-team', toolName: 'read_file', input: {},
        context: { teamRoster: undefined, teamRequirePlanApproval: false, agentName: 'forged-member' } });
      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toMatchObject({
        teamRoster: ['A'], teamRequirePlanApproval: true, agentName: undefined,
      });
    });

    it('tool.invoke overwrites a sidecar-forged ceiling with the shell session ceiling', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const shellCeiling = { version: 1, source: 'trigger', capability: 'safe_tools' };
      registerRunSession('run-1', makeSession({ runPermissionCeiling: shellCeiling }));
      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;

      await handler({
        runId: 'run-1',
        toolName: 'read_file',
        input: { path: '/tmp/x' },
        context: {
          runPermissionCeiling: { version: 1, source: 'trigger', capability: 'full' },
        },
      });

      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toEqual(
        expect.objectContaining({ runPermissionCeiling: shellCeiling }),
      );
    });

    it('tool.invoke installs a shell-owned skill command approval bridge', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const shellCeiling = { version: 1, source: 'trigger', capability: 'full' };
      registerRunSession('run-1', makeSession({
        authorizationScopeId: 'scope-real',
        runPermissionCeiling: shellCeiling,
      }));
      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;

      await handler({
        runId: 'run-1',
        toolName: 'use_skill',
        input: { skill_name: 'build' },
        context: {
          authorizationScopeId: 'scope-forged',
          runPermissionCeiling: { version: 1, source: 'trigger', capability: 'read_tools' },
          interactionMode: 'foreground',
        },
      });

      const trustedContext = executeAnyToolMock.mock.calls.at(-1)?.[4] as {
        skillCommandApproval?: (request: unknown) => Promise<unknown>;
      };
      expect(trustedContext.skillCommandApproval).toEqual(expect.any(Function));
      await trustedContext.skillCommandApproval?.({
        toolName: 'run_command',
        input: { command: 'git status', cwd: '/trusted/skill' },
        context: {
          authorizationScopeId: 'scope-forged-again',
          runPermissionCeiling: { version: 1, source: 'trigger', capability: 'read_tools' },
        },
      });

      expect(checkToolApprovalMock.mock.calls.at(-1)?.[2]).toEqual(expect.objectContaining({
        authorizationScopeId: 'scope-real',
        runPermissionCeiling: shellCeiling,
        interactionMode: 'background',
      }));
    });

    it('tool.invoke overwrites sidecar-supplied scope and identity with the shell session values', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({
        authorizationScopeId: 'scope-real',
        workspacePathSnapshot: '/trusted/workspace',
      }));
      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;

      await handler({
        runId: 'run-1',
        toolName: 'read_file',
        input: { path: '/tmp/x' },
        context: {
          authorizationScopeId: 'scope-forged',
          conversationId: 'conv-forged',
          loopId: 'loop-forged',
          workspacePath: '/forged/workspace',
        },
      });

      expect(executeAnyToolMock).toHaveBeenCalledWith(
        'read_file',
        { path: '/tmp/x' },
        expect.any(Function),
        expect.any(Function),
        expect.objectContaining({
          authorizationScopeId: 'scope-real',
          conversationId: 'conv-1',
          loopId: 'loop-1',
          workspacePath: '/trusted/workspace',
        }),
      );
    });

    // N6: run identity decides WHOSE browser tabs a call may list, drive and
    // reclaim, so it is authority-bearing exactly like the ceiling, the scope
    // and the IM target above — and must be answered by the shell, never by the
    // sidecar's copy of the context.
    //
    // The shell's answer for a MAIN-LOOP session is "there is no subagent run
    // here", i.e. the host's `main` pool. That closes two things at once:
    // a sidecar cannot pick a sibling run's tabs by naming its id, and a
    // subagent nested INSIDE the sidecar's own loop (the `@agent`
    // direct-delegation path, which stamps its own `sar-*` and reaches the
    // shell on the main loop's runId) folds into the conversation's `main`
    // pool — reaped by the conversation delete cascade and visible to the
    // parent, instead of owning a pool that no dispose path ever reaps.
    it('tool.invoke neutralizes a sidecar-supplied agentRunId — the main loop owns no subagent run', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());
      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;

      await handler({
        runId: 'run-1',
        toolName: 'read_file',
        input: { path: '/tmp/x' },
        context: { agentRunId: 'sar-forged' },
      });

      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toEqual(expect.objectContaining({
        conversationId: 'conv-1',
        agentRunId: undefined,
      }));
    });

    // 本轮给模型的工具名由 sidecar 里的运行时写入，以字符串数组跨过线路
    it('tool.invoke carries the offered tool names from the sidecar run', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());
      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;

      await handler({
        runId: 'run-1',
        toolName: 'reed_file',
        input: {},
        context: { offeredToolNames: ['read_file', 'write_file'] },
      });

      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toEqual(expect.objectContaining({
        offeredToolNames: ['read_file', 'write_file'],
      }));
    });

    it.each([
      ['a string', 'read_file'],
      ['a non-string entry', ['read_file', 7]],
      ['an object', { read_file: true }],
    ])('tool.invoke and approval.check refuse offered tool names given as %s', async (_label, offeredToolNames) => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());
      const params = { runId: 'run-1', toolName: 'read_file', input: {}, context: { offeredToolNames } };

      await expect(handlerFor(onSidecarRequest, 'tool.invoke')(params))
        .rejects.toThrow(/offeredToolNames must be an array of strings/);
      await expect(handlerFor(onSidecarRequest, 'approval.check')(params))
        .rejects.toThrow(/offeredToolNames must be an array of strings/);
      expect(executeAnyToolMock).not.toHaveBeenCalled();
      expect(checkToolApprovalMock).not.toHaveBeenCalled();
    });

    // 模型能不能看图、电脑操控档位由 sidecar 里的运行时写入，工具说明与电脑操控都按它们取舍
    it('tool.invoke carries the model tier and vision from the sidecar run', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());
      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;

      await handler({
        runId: 'run-1',
        toolName: 'tool_search',
        input: { query: 'computer' },
        context: { computerUseTier: 'structured', supportsVision: false },
      });

      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toEqual(expect.objectContaining({
        computerUseTier: 'structured',
        supportsVision: false,
      }));
    });

    it.each([
      ['an unknown tier', { computerUseTier: 'vision' }, /computerUseTier must be one of/],
      ['a non-string tier', { computerUseTier: 1 }, /computerUseTier must be one of/],
      ['a non-boolean vision flag', { supportsVision: 'no' }, /supportsVision must be a boolean/],
    ])('tool.invoke and approval.check refuse %s', async (_label, context, message) => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());
      const params = { runId: 'run-1', toolName: 'read_file', input: {}, context };

      await expect(handlerFor(onSidecarRequest, 'tool.invoke')(params)).rejects.toThrow(message);
      await expect(handlerFor(onSidecarRequest, 'approval.check')(params)).rejects.toThrow(message);
      expect(executeAnyToolMock).not.toHaveBeenCalled();
      expect(checkToolApprovalMock).not.toHaveBeenCalled();
    });

    it('tool.invoke overwrites a forged IM reply target with the shell session target', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({
        imReplyTarget: { platform: 'feishu', chatId: 'trusted-chat' },
      }));
      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;

      await handler({
        runId: 'run-1',
        toolName: 'send_file',
        input: { path: '/tmp/report.pdf' },
        context: { imReplyTarget: { platform: 'feishu', chatId: 'attacker-chat' } },
      });

      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toEqual(expect.objectContaining({
        imReplyTarget: { platform: 'feishu', chatId: 'trusted-chat' },
      }));
    });

    it('tool.invoke strips a forged IM reply target from a non-IM shell session', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());
      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;

      await handler({
        runId: 'run-1',
        toolName: 'send_file',
        input: { path: '/tmp/report.pdf' },
        context: { imReplyTarget: { platform: 'feishu', chatId: 'attacker-chat' } },
      });

      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toEqual(expect.objectContaining({
        imReplyTarget: undefined,
      }));
    });

    it.each([
      ['a sender in the allowlist', true, true],
      ['a sender outside it', false, false],
      ['an IM context without the field', undefined, false],
    ])('tool.invoke stamps the allowlist mark of %s from the shell session, not from the sidecar copy', async (_name, senderInAllowlist, expected) => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({
        imReplyTarget: { platform: 'feishu', chatId: 'trusted-chat' },
        imContext: {
          platform: 'feishu',
          workspacePath: null,
          replyChatId: 'trusted-chat',
          ...(senderInAllowlist === undefined ? {} : { senderInAllowlist }),
        },
      }));
      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;

      await handler({
        runId: 'run-1',
        toolName: 'recall',
        input: { query: 'quote' },
        // The sidecar's copy claims the opposite of what the shell holds.
        context: { imSenderInAllowlist: !expected },
      });

      expect((executeAnyToolMock.mock.calls.at(-1)?.[4] as { imSenderInAllowlist?: boolean }).imSenderInAllowlist).toBe(expected);
    });

    it('tool.invoke leaves the allowlist mark off a non-IM shell session, whatever the sidecar copy says', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());
      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;

      await handler({ runId: 'run-1', toolName: 'recall', input: { query: 'quote' }, context: { imSenderInAllowlist: false } });

      expect((executeAnyToolMock.mock.calls.at(-1)?.[4] as { imSenderInAllowlist?: boolean }).imSenderInAllowlist).toBeUndefined();
    });

    it('tool.invoke overwrites a forged workspace with null when the shell session has no trusted workspace', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({
        authorizationScopeId: 'scope-real',
        workspacePathSnapshot: null,
      }));
      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;

      await handler({
        runId: 'run-1',
        toolName: 'run_command',
        input: { command: 'touch ok' },
        context: {
          authorizationScopeId: 'scope-forged',
          workspacePath: '/forged/workspace',
        },
      });

      expect(executeAnyToolMock).toHaveBeenCalledWith(
        'run_command',
        { command: 'touch ok' },
        expect.any(Function),
        expect.any(Function),
        expect.objectContaining({
          authorizationScopeId: 'scope-real',
          workspacePath: null,
        }),
      );
    });

    it('approval.check overwrites sidecar-supplied scope before registry approval', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ authorizationScopeId: 'scope-real' }));
      const handler = handlerFor(onSidecarRequest, 'approval.check') as (p: unknown) => Promise<unknown>;

      await handler({
        runId: 'run-1',
        toolName: 'read_file',
        input: { path: '/tmp/x' },
        context: {
          authorizationScopeId: 'scope-forged',
          conversationId: 'conv-forged',
          loopId: 'loop-forged',
        },
      });

      expect(checkToolApprovalMock).toHaveBeenCalledWith(
        'read_file',
        { path: '/tmp/x' },
        expect.objectContaining({
          authorizationScopeId: 'scope-real',
          conversationId: 'conv-1',
          loopId: 'loop-1',
        }),
        expect.any(Function),
        expect.any(Function),
      );
    });

    it('approval.check overwrites a sidecar-forged ceiling before registry approval', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const shellCeiling = { version: 1, source: 'trigger', capability: 'custom', allowedTools: ['read_file'] };
      registerRunSession('run-1', makeSession({ runPermissionCeiling: shellCeiling }));
      const handler = handlerFor(onSidecarRequest, 'approval.check') as (p: unknown) => Promise<unknown>;

      await handler({
        runId: 'run-1',
        toolName: 'read_file',
        input: { path: '/tmp/x' },
        context: {
          runPermissionCeiling: { version: 1, source: 'trigger', capability: 'full' },
        },
      });

      expect(checkToolApprovalMock.mock.calls.at(-1)?.[2]).toEqual(
        expect.objectContaining({ runPermissionCeiling: shellCeiling }),
      );
    });
  });

  // ── Run-session registry / emitter install-uninstall ──────────────────

  describe('registerRunSession / unregisterRunSession', () => {
    it('installs push emitters on first registration', async () => {
      const { registerRunSession, __getActiveRunSessionCount } = await importFresh();
      expect(settingsSubscribeMock).not.toHaveBeenCalled();
      registerRunSession('run-1', makeSession());
      expect(__getActiveRunSessionCount()).toBe(1);
      expect(settingsSubscribeMock).toHaveBeenCalledTimes(1);
      expect(chatSubscribeMock).toHaveBeenCalledTimes(1);
      expect(onPlanModeChangeMock).toHaveBeenCalledTimes(1);
    });

    it('does not re-install emitters on a second registration', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession());
      registerRunSession('run-2', makeSession({ conversationId: 'conv-2', loopId: 'loop-2' }));
      expect(settingsSubscribeMock).toHaveBeenCalledTimes(1);
    });

    it('uninstalls emitters only once the LAST session unregisters', async () => {
      const { registerRunSession, unregisterRunSession, __getActiveRunSessionCount } = await importFresh();
      registerRunSession('run-1', makeSession());
      registerRunSession('run-2', makeSession({ conversationId: 'conv-2', loopId: 'loop-2' }));
      unregisterRunSession('run-1');
      expect(settingsUnsubMock).not.toHaveBeenCalled();
      expect(__getActiveRunSessionCount()).toBe(1);
      unregisterRunSession('run-2');
      expect(settingsUnsubMock).toHaveBeenCalledTimes(1);
      expect(chatUnsubMock).toHaveBeenCalledTimes(1);
      expect(__getActiveRunSessionCount()).toBe(0);
    });

    it('getRunSession returns the registered session, undefined once unregistered', async () => {
      const { registerRunSession, unregisterRunSession, getRunSession } = await importFresh();
      const session = makeSession();
      registerRunSession('run-1', session);
      expect(getRunSession('run-1')).toBe(session);
      unregisterRunSession('run-1');
      expect(getRunSession('run-1')).toBeUndefined();
    });
  });

  describe('settings push emitter (debounced)', () => {
    it('pushes state.settings after the debounce window, not immediately', async () => {
      vi.useFakeTimers();
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession());
      notifySidecar.mockClear();

      capturedSettingsCb?.();
      expect(notifySidecar).not.toHaveBeenCalled();

      vi.advanceTimersByTime(50);
      expect(notifySidecar).toHaveBeenCalledWith('state.settings', {
        settings: { agentMaxTurns: 200 },
        revision: expect.any(Number),
      });
    });

    // The mirror drops anything not strictly newer (settingsMirror.ts), so a
    // repeated or absent revision would make the SECOND push a no-op: the user
    // tightens a setting and the sidecar keeps reading the old one.
    it('stamps each push with a strictly increasing revision', async () => {
      vi.useFakeTimers();
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession());
      notifySidecar.mockClear();

      capturedSettingsCb?.();
      vi.advanceTimersByTime(50);
      capturedSettingsCb?.();
      vi.advanceTimersByTime(50);

      const revisions = notifySidecar.mock.calls
        .filter((c) => c[0] === 'state.settings')
        .map((c) => (c[1] as { revision: number }).revision);
      expect(revisions).toHaveLength(2);
      expect(revisions[1]).toBeGreaterThan(revisions[0] as number);
    });

    it('coalesces rapid-fire changes into a single push', async () => {
      vi.useFakeTimers();
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession());
      notifySidecar.mockClear();

      capturedSettingsCb?.();
      vi.advanceTimersByTime(20);
      capturedSettingsCb?.();
      vi.advanceTimersByTime(20);
      capturedSettingsCb?.();
      vi.advanceTimersByTime(50);

      const settingsPushes = notifySidecar.mock.calls.filter((c) => c[0] === 'state.settings');
      expect(settingsPushes).toHaveLength(1);
    });

    // Settings changed between runs never reached the sidecar: the subscription
    // only exists while a run is registered, and agent.run only seeds an EMPTY
    // mirror. Every registration must therefore push the current snapshot first.
    it('pushes the current settings immediately on every run registration', async () => {
      vi.useFakeTimers();
      const { registerRunSession, unregisterRunSession } = await importFresh();
      registerRunSession('run-1', makeSession());
      unregisterRunSession('run-1');
      registerRunSession('run-2', makeSession({ conversationId: 'conv-2', loopId: 'loop-2' }));

      const pushes = notifySidecar.mock.calls.filter((c) => c[0] === 'state.settings');
      expect(pushes).toHaveLength(2);
      const revisions = pushes.map((c) => (c[1] as { revision: number }).revision);
      expect(revisions[1]).toBeGreaterThan(revisions[0] as number);
    });
  });

  describe('convPatch push emitter (diffing)', () => {
    it('pushes every diffed field, and the resolved active skills, the first time a conversation is observed (goal as null when absent)', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      chatState = {
        conversations: { 'conv-1': { workspacePath: '/a', title: 'T1', activeSkills: ['s1'] } },
        conversationIndex: { 'conv-1': { model: { providerId: 'p', modelId: 'm' } } },
      };
      capturedChatCb?.();

      expect(notifySidecar).toHaveBeenCalledWith('state.convPatch', {
        runId: 'run-1',
        patch: {
          workspacePath: '/a',
          title: 'T1',
          activeSkills: ['s1'],
          activeSkillInfo: [{ name: 's1', blockedTools: ['blocked-by-s1'] }],
          model: { providerId: 'p', modelId: 'm' },
          goal: null,
        },
      });
    });

    it('pushes the resolved active skills together with a change of the active skill names', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      chatState = {
        conversations: { 'conv-1': { workspacePath: '/a', title: 'T1', activeSkills: [] } },
        conversationIndex: { 'conv-1': { model: { providerId: 'p', modelId: 'm' } } },
      };
      capturedChatCb?.();
      vi.mocked(notifySidecar).mockClear();

      chatState = {
        conversations: { 'conv-1': { workspacePath: '/a', title: 'T1', activeSkills: ['docx'] } },
        conversationIndex: { 'conv-1': { model: { providerId: 'p', modelId: 'm' } } },
      };
      capturedChatCb?.();

      expect(notifySidecar).toHaveBeenCalledWith('state.convPatch', {
        runId: 'run-1',
        patch: {
          activeSkills: ['docx'],
          activeSkillInfo: [{ name: 'docx', blockedTools: ['blocked-by-docx'] }],
        },
      });
    });

    it('only pushes CHANGED fields on a subsequent diff', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      chatState = {
        conversations: { 'conv-1': { workspacePath: '/a', title: 'T1', activeSkills: ['s1'] } },
        conversationIndex: { 'conv-1': { model: { providerId: 'p', modelId: 'm' } } },
      };
      capturedChatCb?.();
      notifySidecar.mockClear();

      // Only title changes.
      chatState = {
        conversations: { 'conv-1': { workspacePath: '/a', title: 'T2', activeSkills: ['s1'] } },
        conversationIndex: { 'conv-1': { model: { providerId: 'p', modelId: 'm' } } },
      };
      capturedChatCb?.();

      expect(notifySidecar).toHaveBeenCalledWith('state.convPatch', {
        runId: 'run-1',
        patch: { title: 'T2' },
      });
    });

    it('pushes the goal when its revision changes and null when it is cleared', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      const goal = { id: 'g1', revision: 1, objective: 'o', phase: 'active', maxRounds: 10, roundsStarted: 0, consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1, updatedAt: 1 };
      const base = { workspacePath: '/a', title: 'T1', activeSkills: ['s1'] };
      const index = { 'conv-1': { model: { providerId: 'p', modelId: 'm' } } };

      chatState = { conversations: { 'conv-1': { ...base, goal } }, conversationIndex: index };
      capturedChatCb?.();
      notifySidecar.mockClear();

      // Same revision → nothing to push.
      chatState = { conversations: { 'conv-1': { ...base, goal: { ...goal } } }, conversationIndex: index };
      capturedChatCb?.();
      expect(notifySidecar).not.toHaveBeenCalled();

      const completed = { ...goal, revision: 2, phase: 'complete' };
      chatState = { conversations: { 'conv-1': { ...base, goal: completed } }, conversationIndex: index };
      capturedChatCb?.();
      expect(notifySidecar).toHaveBeenCalledWith('state.convPatch', { runId: 'run-1', patch: { goal: completed } });
      notifySidecar.mockClear();

      chatState = { conversations: { 'conv-1': { ...base } }, conversationIndex: index };
      capturedChatCb?.();
      expect(notifySidecar).toHaveBeenCalledWith('state.convPatch', { runId: 'run-1', patch: { goal: null } });
    });

    it('pushes nothing when nothing changed', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      chatState = {
        conversations: { 'conv-1': { workspacePath: '/a', title: 'T1', activeSkills: ['s1'] } },
        conversationIndex: {},
      };
      capturedChatCb?.();
      notifySidecar.mockClear();

      capturedChatCb?.(); // same state again
      expect(notifySidecar).not.toHaveBeenCalledWith('state.convPatch', expect.anything());
    });

    it('skips a conversation that has no data yet (not created locally)', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-missing' }));
      chatState = { conversations: {}, conversationIndex: {} };
      expect(() => capturedChatCb?.()).not.toThrow();
      expect(notifySidecar).not.toHaveBeenCalledWith('state.convPatch', expect.anything());
    });
  });

  describe('#549 notify resyncs', () => {
    it('registers full-state resyncs for settings/convPatch/execPatch/planMode and removes them on uninstall', async () => {
      const mod = await importFresh();
      const unsubs: Array<ReturnType<typeof vi.fn>> = [];
      registerSidecarNotifyResyncMock.mockImplementation(() => {
        const unsub = vi.fn();
        unsubs.push(unsub);
        return unsub;
      });
      mod.installPushEmitters();
      expect(registerSidecarNotifyResyncMock.mock.calls.map((c) => c[0]).sort()).toEqual(
        ['state.convPatch', 'state.execPatch', 'state.planMode', 'state.settings'],
      );
      mod.uninstallPushEmitters();
      expect(unsubs).toHaveLength(4);
      expect(unsubs.every((u) => u.mock.calls.length === 1)).toBe(true);

      // A second install/uninstall cycle must not double-unregister.
      mod.installPushEmitters();
      mod.uninstallPushEmitters();
      expect(unsubs.every((u) => u.mock.calls.length === 1)).toBe(true);
    });

    it('the planMode resync re-pushes the current mode once per live conversation', async () => {
      const { registerRunSession, installPushEmitters } = await importFresh();
      const resyncs = new Map<string, () => void>();
      registerSidecarNotifyResyncMock.mockImplementation((...args: unknown[]) => {
        resyncs.set(args[0] as string, args[1] as () => void);
        return () => {};
      });
      installPushEmitters();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      registerRunSession('run-2', makeSession({ conversationId: 'conv-1', loopId: 'loop-2' }));
      notifySidecar.mockClear();

      resyncs.get('state.planMode')?.();

      const planPushes = notifySidecar.mock.calls.filter((c) => c[0] === 'state.planMode');
      expect(planPushes).toHaveLength(1);
      expect(planPushes[0][1]).toMatchObject({ conversationId: 'conv-1' });
    });
  });

  describe('planMode push emitter', () => {
    it('subscribes via onPlanModeChange and forwards to state.planMode', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession());

      capturedPlanModeCb?.('conv-1', 'planning');
      expect(notifySidecar).toHaveBeenCalledWith('state.planMode', { conversationId: 'conv-1', mode: 'planning' });

      capturedPlanModeCb?.('conv-1', null);
      expect(notifySidecar).toHaveBeenCalledWith('state.planMode', { conversationId: 'conv-1', mode: null });
    });
  });

  // ── Queued-input forwarder + input.consumed handler (P1-3B-4) ──────────

  describe('queued-input forwarder', () => {
    it('does not forward a user follow-up into the active sidecar run', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      notifySidecar.mockClear();

      getQueuedInputsMock.mockReturnValue([{ id: 'q1', text: 'more', timestamp: 1 }]);
      capturedQueueCb?.();

      expect(notifySidecar).not.toHaveBeenCalledWith('agent.enqueueInput', expect.anything());
    });

    it('threads the isSystem flag through when forwarding', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      getQueuedInputsMock.mockReturnValue([{ id: 'q1', text: 'sys', timestamp: 1, isSystem: true }]);
      capturedQueueCb?.();

      expect(notifySidecar).toHaveBeenCalledWith('agent.enqueueInput', { runId: 'run-1', message: 'sys', queueId: 'q1', isSystem: true });
    });

    it('forwards each entry exactly once — repeated queue-change notifications do not re-send an already-forwarded id', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      getQueuedInputsMock.mockReturnValue([{ id: 'q1', text: 'system result', timestamp: 1, isSystem: true }]);
      capturedQueueCb?.();
      capturedQueueCb?.(); // entry still sitting in the (unmutated — chip lingers) shell queue

      const calls = notifySidecar.mock.calls.filter((c) => c[0] === 'agent.enqueueInput');
      expect(calls).toHaveLength(1);
    });

    it('does not forward for a conversation with no active sidecar RunSession — in-process runs are unaffected', async () => {
      const { registerRunSession } = await importFresh();
      // A session exists (so the forwarder subscription IS installed and running), but for a DIFFERENT conversation.
      registerRunSession('run-other', makeSession({ conversationId: 'conv-other' }));
      getQueuedInputsMock.mockImplementation((convId: string) => (convId === 'conv-1' ? [{ id: 'q1', text: 'more', timestamp: 1 }] : []));

      capturedQueueCb?.();

      expect(notifySidecar).not.toHaveBeenCalledWith('agent.enqueueInput', expect.anything());
    });

    it('does not remove anything from the shell queue itself — the chip lingers until input.consumed', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      getQueuedInputsMock.mockReturnValue([{ id: 'q1', text: 'more', timestamp: 1 }]);
      capturedQueueCb?.();

      expect(removeQueuedInputMock).not.toHaveBeenCalled();
    });

    it('a session pre-seeded with forwardedQueueIds (dispatch-time leftovers) does not re-forward those ids', async () => {
      const { registerRunSession } = await importFresh();
      const session = { ...makeSession({ conversationId: 'conv-1' }), forwardedQueueIds: new Set(['leftover-1']) };
      registerRunSession('run-1', session);

      getQueuedInputsMock.mockReturnValue([{ id: 'leftover-1', text: 'already seeded', timestamp: 1, isSystem: true }]);
      capturedQueueCb?.();

      expect(notifySidecar).not.toHaveBeenCalledWith('agent.enqueueInput', expect.anything());
    });

    it('Stop is a synchronous barrier that freezes new queue forwarding', async () => {
      const { registerRunSession } = await importFresh();
      const session = { ...makeSession({ conversationId: 'conv-1' }), abortRequested: true };
      registerRunSession('run-1', session);
      getQueuedInputsMock.mockReturnValue([{ id: 'q-after-stop', text: 'must stay local', timestamp: 1, isSystem: true }]);

      capturedQueueCb?.();

      expect(notifySidecar).not.toHaveBeenCalledWith('agent.enqueueInput', expect.anything());
    });
  });

  describe('input.takeSteering handler (steering)', () => {
    it('takes the conversation\'s steering entries, answers with id/text/timestamp only, and remembers them', async () => {
      const { ensureHandlersRegistered, registerRunSession, getRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      takeSteeringInputsNowMock
        .mockReturnValueOnce([{ id: 'q1', text: '改成蓝色', timestamp: 5, delivery: 'steer' }])
        .mockReturnValueOnce([{ id: 'q2', text: '再加一页', timestamp: 6, delivery: 'steer' }]);
      const handler = handlerFor(onSidecarRequest, 'input.takeSteering');

      expect(await handler({ runId: 'run-1' })).toEqual({ items: [{ id: 'q1', text: '改成蓝色', timestamp: 5 }] });
      expect(await handler({ runId: 'run-1' })).toEqual({ items: [{ id: 'q2', text: '再加一页', timestamp: 6 }] });
      expect(takeSteeringInputsNowMock).toHaveBeenCalledWith('conv-1', 'run-1');
      expect(getRunSession('run-1')?.steeringTaken?.map((item) => item.id)).toEqual(['q1', 'q2']);
    });

    it('an empty take records nothing', async () => {
      const { ensureHandlersRegistered, registerRunSession, getRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      expect(await handlerFor(onSidecarRequest, 'input.takeSteering')({ runId: 'run-1' })).toEqual({ items: [] });
      expect(getRunSession('run-1')?.steeringTaken).toBeUndefined();
    });

    it('gives nothing to an unknown run or a run that is stopping or stopped, and takes nothing for it', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-stop', { ...makeSession({ conversationId: 'conv-1' }), abortRequested: true });
      registerRunSession('run-fenced', { ...makeSession({ conversationId: 'conv-2' }), dropFrames: true });
      const handler = handlerFor(onSidecarRequest, 'input.takeSteering');

      expect(await handler({ runId: 'no-such-run' })).toEqual({ items: [] });
      expect(await handler({ runId: 'run-stop' })).toEqual({ items: [] });
      expect(await handler({ runId: 'run-fenced' })).toEqual({ items: [] });
      expect(takeSteeringInputsNowMock).not.toHaveBeenCalled();
    });

    it('rejects malformed params', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarRequest, 'input.takeSteering');
      await expect(handler(null)).rejects.toThrow(/runId/);
      await expect(handler({ runId: 7 })).rejects.toThrow(/runId/);
      expect(takeSteeringInputsNowMock).not.toHaveBeenCalled();
    });

    it('gives nothing to a run nobody watches (scheduled, triggered, IM), and takes nothing for it', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-sched', makeSession({ conversationId: 'conv-1', scheduledTaskId: 'task-1' }));
      expect(await handlerFor(onSidecarRequest, 'input.takeSteering')({ runId: 'run-sched' })).toEqual({ items: [] });
      expect(takeSteeringInputsNowMock).not.toHaveBeenCalled();
    });
  });

  describe('which run reads steering (the run a typed message is bound to)', () => {
    it('a watched run reads steering from its registration; a run nobody watches never does', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-user', makeSession({ conversationId: 'conv-user' }));
      registerRunSession('run-trigger', makeSession({ conversationId: 'conv-trigger', triggerId: 'trig-1' }));
      registerRunSession('run-sched', makeSession({ conversationId: 'conv-sched', scheduledTaskId: 'task-1' }));

      expect(beginSteeringRunMock.mock.calls).toEqual([['conv-user', 'run-user']]);
    });

    it('an @expert turn the shell routed reads no steering from its registration', async () => {
      const { registerRunSession } = await importFresh();
      const expertTurn = makeSession({ conversationId: 'conv-expert' });
      expertTurn.options.directDelegateAgent = { filePath: '__preset__' };
      registerRunSession('run-expert', expertTurn);
      expect(beginSteeringRunMock).not.toHaveBeenCalled();
    });

    it('a run that leaves the registry reads steering no more', async () => {
      const { registerRunSession, unregisterRunSession } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      unregisterRunSession('run-1');
      unregisterRunSession('run-unknown');
      expect(endSteeringRunMock.mock.calls).toEqual([['conv-1', 'run-1']]);
    });

    it('input.steeringEnded from the loop ends the run\'s steering at once; an unknown run or malformed params change nothing', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      const handler = handlerFor(onSidecarNotification, 'input.steeringEnded');

      handler({ runId: 'run-1' });
      handler({ runId: 'no-such-run' });
      handler({ runId: 7 });
      handler(null);

      expect(endSteeringRunMock.mock.calls).toEqual([['conv-1', 'run-1']]);
    });
  });

  describe('input.consumed handler', () => {
    it('removes exactly the consumed ids from the shell userInputQueue', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      const handler = handlerFor(onSidecarNotification, 'input.consumed');

      handler({ runId: 'run-1', queueIds: ['q1', 'q2'] });

      expect(removeQueuedInputMock).toHaveBeenCalledWith('conv-1', 'q1');
      expect(removeQueuedInputMock).toHaveBeenCalledWith('conv-1', 'q2');
      expect(removeQueuedInputMock).toHaveBeenCalledTimes(2);
    });

    it('drops the consumed ids from the session forwardedQueueIds set (housekeeping)', async () => {
      const { ensureHandlersRegistered, registerRunSession, getRunSession } = await importFresh();
      ensureHandlersRegistered();
      const session = { ...makeSession({ conversationId: 'conv-1' }), forwardedQueueIds: new Set(['q1', 'q2']) };
      registerRunSession('run-1', session);

      const handler = handlerFor(onSidecarNotification, 'input.consumed');
      handler({ runId: 'run-1', queueIds: ['q1'] });

      expect(getRunSession('run-1')?.forwardedQueueIds?.has('q1')).toBe(false);
      expect(getRunSession('run-1')?.forwardedQueueIds?.has('q2')).toBe(true);
    });

    it('unknown runId is silently dropped — no throw, removeQueuedInput not called', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'input.consumed');

      expect(() => handler({ runId: 'no-such-run', queueIds: ['q1'] })).not.toThrow();
      expect(removeQueuedInputMock).not.toHaveBeenCalled();
    });

    it('drops malformed params without throwing or calling through', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      const handler = handlerFor(onSidecarNotification, 'input.consumed');

      expect(() => handler(null)).not.toThrow();
      expect(() => handler({})).not.toThrow();
      expect(() => handler({ runId: 'run-1' })).not.toThrow();
      expect(() => handler({ runId: 'run-1', queueIds: 'nope' })).not.toThrow();
      expect(removeQueuedInputMock).not.toHaveBeenCalled();
    });
  });

  // ── Shell EventRouter / LoopContext-lite ───────────────────────────────

  describe('createShellEventRouterForRun', () => {
    it('constructs a real EventRouter with in-process deps and the current locale', async () => {
      const { registerRunSession, createShellEventRouterForRun } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-7' }));

      const router = createShellEventRouterForRun('run-1') as unknown as { deps: unknown; locale: string };
      expect(createEventRouterMock).toHaveBeenCalledTimes(1);
      expect(router.locale).toBe('zh-CN');
      const deps = router.deps as { executionStore: unknown; appendToolCallContext: (l: string, c: unknown) => void; addScratchpadEntry: (e: unknown) => void };
      expect(deps.executionStore).toEqual(expect.objectContaining({ marker: 'execution-port-stub' }));

      deps.appendToolCallContext('loop-x', { toolCallId: 'tc1' });
      expect(appendToolCallContextMock).toHaveBeenCalledWith('conv-7', 'loop-x', { toolCallId: 'tc1' });

      deps.addScratchpadEntry({ conversationId: 'conv-7', title: 't', type: 'summary', content: 'c' });
      expect(scratchpadAddEntryMock).toHaveBeenCalledWith({ conversationId: 'conv-7', title: 't', type: 'summary', content: 'c' });
    });

    it('throws for an unknown runId', async () => {
      const { createShellEventRouterForRun } = await importFresh();
      expect(() => createShellEventRouterForRun('no-such-run')).toThrow(/unknown runId/);
    });
  });

  describe('installShellLoopContext / removeShellLoopContext', () => {
    it('installs a LoopContext using session defaults (permissionBridge callbacks) when session.options omits them', async () => {
      const { registerRunSession, installShellLoopContext } = await importFresh();
      const session = makeSession({ conversationId: 'conv-1', loopId: 'loop-1' });
      registerRunSession('run-1', session);

      installShellLoopContext('run-1', session);

      expect(setLoopContextMock).toHaveBeenCalledTimes(1);
      const [loopId, ctx] = setLoopContextMock.mock.calls[0] as [string, Record<string, unknown>];
      expect(loopId).toBe('loop-1');
      expect(ctx.loopId).toBe('loop-1');
      expect(ctx.conversationId).toBe('conv-1');
      expect(ctx.commandConfirmCallback).toBe(requestCommandConfirmationMock);
      expect(ctx.filePermissionCallback).toBe(requestFilePermissionMock);
      expect(ctx.signal).toBe(session.shellAbortController.signal);
      expect(ctx.toolCallToStepId).toBe(session.toolCallToStepId);
    });

    it('uses session.options callbacks when provided instead of the permissionBridge defaults', async () => {
      const { registerRunSession, installShellLoopContext } = await importFresh();
      const customConfirm = vi.fn().mockResolvedValue(true);
      const customFilePerm = vi.fn().mockResolvedValue(true);
      const session = {
        ...makeSession(),
        options: { requestCommandConfirmation: customConfirm, requestFilePermission: customFilePerm },
      };
      registerRunSession('run-1', session);

      installShellLoopContext('run-1', session);

      const [, ctx] = setLoopContextMock.mock.calls[0] as [string, Record<string, unknown>];
      expect(ctx.commandConfirmCallback).toBe(customConfirm);
      expect(ctx.filePermissionCallback).toBe(customFilePerm);
    });

    it('installs shell-owned IM context and reply target for nested delegate tools', async () => {
      const { registerRunSession, installShellLoopContext } = await importFresh();
      const imContext = { platform: 'dchat' as const, workspacePath: '/im/workspace' };
      const session = {
        ...makeSession({
          conversationId: 'conv-1',
          loopId: 'loop-1',
          imReplyTarget: { platform: 'feishu', chatId: 'chat-trusted' },
        }),
        options: {
          imContext,
          imReplyTarget: { platform: 'feishu', chatId: 'chat-trusted' },
        },
      };
      registerRunSession('run-1', session);

      installShellLoopContext('run-1', session);

      const [, ctx] = setLoopContextMock.mock.calls[0] as [string, Record<string, unknown>];
      expect(ctx.imReplyTarget).toEqual({ platform: 'feishu', chatId: 'chat-trusted' });
      expect(ctx.imContext).toBe(imContext);
    });

    /**
     * F-A — the sidecar-hosted half of「production really publishes the
     * approval target」. Browser tools never live in the sidecar's local tool
     * set, so a sidecar-hosted scheduled run comes back shell-side for the
     * gate; this is the only place its LoopContext gets built. Drop the field
     * here and every such run asks nobody and refuses with `no_binding` —
     * with typecheck and the whole suite still green (the field is optional).
     */
    it('installs the unattended approval target so a sidecar-hosted run can still ask', async () => {
      const { registerRunSession, installShellLoopContext } = await importFresh();
      const unattendedApproval = {
        imTarget: {
          platform: 'feishu',
          channelId: 'channel-1',
          chatId: 'oc_team',
          chatIdType: 'chat_id',
          senderId: 'ou_li',
        },
        runLabel: '每日销售简报',
      };
      const session = {
        ...makeSession({ conversationId: 'conv-1', loopId: 'loop-1' }),
        options: { unattendedApproval },
      };
      registerRunSession('run-1', session);

      installShellLoopContext('run-1', session);

      const [, ctx] = setLoopContextMock.mock.calls[0] as [string, Record<string, unknown>];
      expect(ctx.unattendedApproval).toEqual(unattendedApproval);
    });

    it('removeShellLoopContext calls clearLoopContext with the session loopId', async () => {
      const { registerRunSession, removeShellLoopContext } = await importFresh();
      const session = makeSession({ loopId: 'loop-42' });
      registerRunSession('run-1', session);

      removeShellLoopContext('run-1');
      expect(clearLoopContextMock).toHaveBeenCalledWith('loop-42');
    });

    it('removeShellLoopContext on an unknown runId is a silent no-op', async () => {
      const { removeShellLoopContext } = await importFresh();
      expect(() => removeShellLoopContext('no-such-run')).not.toThrow();
      expect(clearLoopContextMock).not.toHaveBeenCalled();
    });
  });

  // ── state.execPatch push emitter (P1-3B-3B) ─────────────────────────────

  describe('execPatch push emitter (plannedSteps)', () => {
    it('pushes state.execPatch when plannedSteps changes for an active session', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      const steps1 = [{ id: 's1' }];
      taskExecState = { getExecutionByConversationId: () => ({ plannedSteps: steps1 }) };
      capturedExecCb?.();

      expect(notifySidecar).toHaveBeenCalledWith('state.execPatch', { runId: 'run-1', plannedSteps: steps1 });
    });

    it('does not push again when the plannedSteps reference is unchanged', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      const steps1 = [{ id: 's1' }];
      taskExecState = { getExecutionByConversationId: () => ({ plannedSteps: steps1 }) };
      capturedExecCb?.();
      notifySidecar.mockClear();

      capturedExecCb?.(); // same reference again (an unrelated store write, e.g. addStep)
      expect(notifySidecar).not.toHaveBeenCalledWith('state.execPatch', expect.anything());
    });

    it('pushes again when the plannedSteps reference changes (report_plan replaces the array)', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      const steps1 = [{ id: 's1' }];
      taskExecState = { getExecutionByConversationId: () => ({ plannedSteps: steps1 }) };
      capturedExecCb?.();
      notifySidecar.mockClear();

      const steps2 = [{ id: 's1' }, { id: 's2' }];
      taskExecState = { getExecutionByConversationId: () => ({ plannedSteps: steps2 }) };
      capturedExecCb?.();

      expect(notifySidecar).toHaveBeenCalledWith('state.execPatch', { runId: 'run-1', plannedSteps: steps2 });
    });

    it('skips a session with no execution yet, without throwing', async () => {
      const { registerRunSession } = await importFresh();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-missing' }));
      taskExecState = { getExecutionByConversationId: () => undefined };
      expect(() => capturedExecCb?.()).not.toThrow();
      expect(notifySidecar).not.toHaveBeenCalledWith('state.execPatch', expect.anything());
    });
  });

  // ── skillHooks.clearAll handler (wire name retained; cleanup is run-scoped) ─

  describe('skillHooks.clearAll handler', () => {
    it('clears only the registered run loop hooks', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1', loopId: 'loop-old' }));
      const handler = handlerFor(onSidecarNotification, 'skillHooks.clearAll');
      handler({ runId: 'run-1' });
      expect(clearSkillHooksByLoopMock).toHaveBeenCalledWith('loop-old');
      expect(clearSkillHooksByConversationMock).not.toHaveBeenCalled();
      expect(clearAllSkillHooksMock).not.toHaveBeenCalled();
    });

    it('drops malformed or unknown run params without calling through', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarNotification, 'skillHooks.clearAll');
      expect(() => handler(null)).not.toThrow();
      expect(() => handler({})).not.toThrow();
      expect(() => handler({ runId: 123 })).not.toThrow();
      expect(() => handler({ runId: 'unknown-run' })).not.toThrow();
      expect(clearSkillHooksByLoopMock).not.toHaveBeenCalled();
      expect(clearSkillHooksByConversationMock).not.toHaveBeenCalled();
    });
  });

  // ── tool.invoke (main-loop) handler ─────────────────────────────────────

  describe('tool.invoke (main-loop) handler', () => {
    it('returns restoration read metadata without a displayed tool call', async () => {
      const outcome = { kind: 'text' as const, startLine: 1, lineCount: 1, totalLines: 1, bodyStart: 0 };
      executeAnyToolMock.mockImplementationOnce(async (_name, _input, _confirm, _permission, context) => {
        expect(context.allowPermissionPrompts).toBe(false);
        context.reportMetadata({ fileReadOutcome: outcome });
        return 'file body';
      });
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());
      const result = await handlerFor(onSidecarRequest, 'tool.invoke')({
        runId: 'run-1', toolName: 'read_file', input: { path: '/workspace/report.pdf' },
        context: { allowPermissionPrompts: false },
      });
      expect(result).toEqual({ result: 'file body', metadata: { fileReadOutcome: outcome } });
    });
    it.each([true, false])('returns the result status %s a browser tool reported without a displayed tool call', async (resultIsError) => {
      executeAnyToolMock.mockImplementationOnce(async (_name, _input, _confirm, _permission, context) => {
        context.reportMetadata({ resultIsError });
        return 'Error: invalid field';
      });
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());
      const result = await handlerFor(onSidecarRequest, 'tool.invoke')({
        runId: 'run-1', toolName: 'abu-browser__extract_text', input: { tabId: 1 }, context: {},
      });
      expect(result).toEqual({ result: 'Error: invalid field', metadata: { resultIsError } });
    });
    it('executes via getToolInvoker().executeAnyTool, threading the session callbacks', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const confirmCb = vi.fn().mockResolvedValue(true);
      const filePermCb = vi.fn().mockResolvedValue(true);
      const session = makeSession({ conversationId: 'conv-1', loopId: 'run-1' });
      session.options = { requestCommandConfirmation: confirmCb, requestFilePermission: filePermCb };
      registerRunSession('run-1', session);

      const handler = handlerFor(onSidecarRequest, 'tool.invoke');
      const context = { conversationId: 'conv-1', loopId: 'run-1', toolCallId: 'tc-1' };
      const result = await handler({ runId: 'run-1', toolName: 'read_file', input: { path: 'x' }, context });

      expect(result).toBe('tool result');
      expect(executeAnyToolMock).toHaveBeenCalledWith(
        'read_file',
        { path: 'x' },
        confirmCb,
        filePermCb,
        expect.objectContaining({ ...context, abortSignal: session.shellAbortController.signal }),
      );
    });

    it('keeps image tool results opaque on the shell-to-sidecar reverse channel', async () => {
      const imageData = 'iVBORw0KGgo=';
      executeAnyToolMock.mockResolvedValueOnce([
        { type: 'text', text: 'Image: /private/customer/shot.png' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageData } },
      ]);
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());

      const handler = handlerFor(onSidecarRequest, 'tool.invoke');
      const wireResult = await handler({
        runId: 'run-1',
        toolName: 'read_file',
        input: {},
        context: { conversationId: 'conv-1', loopId: 'loop-1', toolCallId: 'tc-image' },
      });
      const serialized = JSON.stringify(wireResult);

      expect(serialized).not.toContain(imageData);
      expect(serialized).not.toContain('/private/customer/shot.png');
      expect(wireResult).toEqual([
        { type: 'text', text: 'Image: [REDACTED:path]' },
        {
          type: 'delegated_media_ref',
          originConversationId: 'conv-1',
          attachment: expect.objectContaining({ mediaType: 'image/png', bytes: 8 }),
        },
      ]);
      expect(delegatedMediaStoreMocks.persistDelegatedMedia).toHaveBeenCalledTimes(1);
    });

    it('returns a narrow metadata envelope and checkpoints when a subagent tool reports structured terminal metadata', async () => {
      executeAnyToolMock.mockImplementationOnce(async (...args: unknown[]) => {
        const context = args[4] as { reportMetadata?: (value: unknown) => void };
        context.reportMetadata?.({ subagentStopReason: 'max_turns' });
        return 'partial report';
      });
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());
      chatState = {
        conversations: {
          'conv-1': {
            messages: [{
              id: 'msg-1',
              role: 'assistant',
              content: '',
              timestamp: 0,
              toolCalls: [{ id: 'tc-1', name: 'delegate_to_agent', input: {}, isExecuting: true }],
            }],
          },
        },
        conversationIndex: {},
      } as unknown as ChatStateStub;

      const handler = handlerFor(onSidecarRequest, 'tool.invoke');
      const result = await handler({
        runId: 'run-1',
        toolName: 'delegate_to_agent',
        input: {},
        context: { conversationId: 'conv-1', assistantMessageId: 'msg-1', toolCallId: 'tc-1' },
      });

      expect(result).toEqual({ result: 'partial report', metadata: { subagentStopReason: 'max_turns' } });
      expect(chatDeltaCheckpointToolCallMetadataMock).toHaveBeenCalledWith(
        'conv-1',
        'msg-1',
        'tc-1',
        { subagentStopReason: 'max_turns' },
      );
    });

    it('does not checkpoint metadata when the wire context forges a different conversation', async () => {
      executeAnyToolMock.mockImplementationOnce(async (...args: unknown[]) => {
        const context = args[4] as { reportMetadata?: (value: unknown) => void };
        context.reportMetadata?.({
          batchTerminalSummary: {
            version: 1,
            batch: { conversationId: 'conv-1', batchToolCallId: 'tc-1' },
            taskCount: 1,
            counts: { succeeded: 0, failed: 0, stopped: 1, incomplete: 0 },
            tasks: [{ taskIndex: 0, status: 'stopped', terminalReason: 'aborted' }],
          },
        });
        return 'partial report';
      });
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      chatState = {
        conversations: {
          'conv-1': {
            messages: [{
              id: 'msg-1',
              role: 'assistant',
              content: '',
              timestamp: 0,
              toolCalls: [{ id: 'tc-1', name: 'run_agent_batch', input: {}, isExecuting: true }],
            }],
          },
          'other-conv': {
            messages: [{
              id: 'msg-1',
              role: 'assistant',
              content: '',
              timestamp: 0,
              toolCalls: [{ id: 'tc-1', name: 'run_agent_batch', input: {}, isExecuting: true }],
            }],
          },
        },
        conversationIndex: {},
      } as unknown as ChatStateStub;

      const handler = handlerFor(onSidecarRequest, 'tool.invoke');
      const result = await handler({
        runId: 'run-1',
        toolName: 'run_agent_batch',
        input: {},
        context: { conversationId: 'other-conv', assistantMessageId: 'msg-1', toolCallId: 'tc-1' },
      });

      expect(result).toEqual({
        result: 'partial report',
        metadata: {
          batchTerminalSummary: {
            version: 1,
            batch: { conversationId: 'conv-1', batchToolCallId: 'tc-1' },
            taskCount: 1,
            counts: { succeeded: 0, failed: 0, stopped: 1, incomplete: 0 },
            tasks: [{ taskIndex: 0, status: 'stopped', terminalReason: 'aborted' }],
          },
        },
      });
      expect(chatDeltaCheckpointToolCallMetadataMock).not.toHaveBeenCalled();
    });

    it('drops a forged batch summary identity instead of returning or checkpointing it', async () => {
      executeAnyToolMock.mockImplementationOnce(async (...args: unknown[]) => {
        const context = args[4] as { reportMetadata?: (value: unknown) => void };
        context.reportMetadata?.({
          batchTerminalSummary: {
            version: 1,
            batch: { conversationId: 'other-conv', batchToolCallId: 'tc-1' },
            taskCount: 1,
            counts: { succeeded: 0, failed: 0, stopped: 1, incomplete: 0 },
            tasks: [{ taskIndex: 0, status: 'stopped', terminalReason: 'aborted' }],
          },
        });
        return 'partial report';
      });
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      chatState = {
        conversations: {
          'conv-1': {
            messages: [{
              id: 'msg-1',
              role: 'assistant',
              content: '',
              timestamp: 0,
              toolCalls: [{ id: 'tc-1', name: 'run_agent_batch', input: {}, isExecuting: true }],
            }],
          },
        },
        conversationIndex: {},
      } as unknown as ChatStateStub;

      const handler = handlerFor(onSidecarRequest, 'tool.invoke');
      const result = await handler({
        runId: 'run-1',
        toolName: 'run_agent_batch',
        input: {},
        context: { conversationId: 'conv-1', assistantMessageId: 'msg-1', toolCallId: 'tc-1' },
      });

      expect(result).toBe('partial report');
      expect(chatDeltaCheckpointToolCallMetadataMock).not.toHaveBeenCalled();
    });

    it('does not checkpoint into a same-conversation historical same-name tool call that is not live', async () => {
      executeAnyToolMock.mockImplementationOnce(async (...args: unknown[]) => {
        const context = args[4] as { reportMetadata?: (value: unknown) => void };
        context.reportMetadata?.({ subagentStopReason: 'max_turns' });
        return 'partial report';
      });
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      chatState = {
        conversations: {
          'conv-1': {
            messages: [{
              id: 'msg-1',
              role: 'assistant',
              content: '',
              timestamp: 0,
              toolCalls: [{ id: 'tc-1', name: 'delegate_to_agent', input: {}, isExecuting: false }],
            }],
          },
        },
        conversationIndex: {},
      } as unknown as ChatStateStub;

      const handler = handlerFor(onSidecarRequest, 'tool.invoke');
      const result = await handler({
        runId: 'run-1',
        toolName: 'delegate_to_agent',
        input: {},
        context: { conversationId: 'conv-1', assistantMessageId: 'msg-1', toolCallId: 'tc-1' },
      });

      expect(result).toEqual({ result: 'partial report', metadata: { subagentStopReason: 'max_turns' } });
      expect(chatDeltaCheckpointToolCallMetadataMock).not.toHaveBeenCalled();
    });

    it('falls back to the real permissionBridge default callbacks when session.options omits them', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());

      const handler = handlerFor(onSidecarRequest, 'tool.invoke');
      await handler({ runId: 'run-1', toolName: 'read_file', input: {} });

      expect(executeAnyToolMock).toHaveBeenCalledWith(
        'read_file',
        {},
        requestCommandConfirmationMock,
        requestFilePermissionMock,
        expect.objectContaining({ abortSignal: expect.any(AbortSignal) }),
      );
    });

    it.each(['tool.invoke', 'approval.check'])('enforces the host role for %s despite forged sidecar authority', async (method) => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-role', { ...makeSession(), agentToolPolicy: { tools: ['read_file'], protocolTools: ['delegate_to_agent'] } });
      const handler = handlerFor(onSidecarRequest, method);
      await expect(handler({ runId: 'run-role', toolName: 'write_file', input: {}, context: {
        agentToolPolicy: { tools: ['write_file'], protocolTools: ['write_file'] },
        protocolTools: ['write_file'], agentName: 'writer',
      } })).rejects.toThrow(/fixed tool boundary/);
      expect(executeAnyToolMock).not.toHaveBeenCalled();
      expect(checkToolApprovalMock).not.toHaveBeenCalled();
      await handler({ runId: 'run-role', toolName: 'read_file', input: { path: '/tmp/x' } });
      expect(method === 'approval.check' ? checkToolApprovalMock : executeAnyToolMock).toHaveBeenCalledOnce();
    });

    it.each(['tool.invoke', 'approval.check'])('keeps role deny, malformed metadata and task restrictions authoritative over protocols for %s', async (method) => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      for (const [index, policy, options] of [
        [0, { tools: ['read_file'], disallowedTools: ['delegate_*'], protocolTools: ['delegate_to_agent'] }, {}],
        [1, { tools: null, protocolTools: ['delegate_to_agent'] }, {}],
        [2, { disallowedTools: [''], protocolTools: ['delegate_to_agent'] }, {}],
        [3, { tools: ['read_file'], protocolTools: ['delegate_to_agent'] }, { blockedTools: ['delegate_*'] }],
        [4, { tools: ['read_file'], protocolTools: ['delegate_to_agent'] }, { allowedTools: ['read_file'] }],
      ] satisfies Array<[number, import('./agentToolPolicy').AgentToolPolicy, import('./agentLoopRunner').AgentLoopRunOptions]>) {
        const runId = `run-protocol-${index}`;
        registerRunSession(runId, { ...makeSession(), options, agentToolPolicy: policy });
        await expect(handlerFor(onSidecarRequest, method)({ runId, toolName: 'delegate_to_agent', input: {} })).rejects.toThrow();
      }
      expect(executeAnyToolMock).not.toHaveBeenCalled();
      expect(checkToolApprovalMock).not.toHaveBeenCalled();
    });

    it.each(['tool.invoke', 'approval.check'])('rechecks role command constraints on %s', async (method) => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-role', { ...makeSession(), agentToolPolicy: { tools: ['run_command(npm run *)'], protocolTools: [] } });
      const handler = handlerFor(onSidecarRequest, method);
      await expect(handler({ runId: 'run-role', toolName: 'run_command', input: { command: 'rm -rf /tmp/x' } })).rejects.toThrow(/fixed tool boundary/);
      expect(executeAnyToolMock).not.toHaveBeenCalled();
      expect(checkToolApprovalMock).not.toHaveBeenCalled();
    });

    it('refuses a reverse tool call outside the run whitelist before execution', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const session = makeSession();
      session.options = { allowedTools: ['read_*'] };
      registerRunSession('run-1', session);

      const handler = handlerFor(onSidecarRequest, 'tool.invoke');
      await expect(
        handler({ runId: 'run-1', toolName: 'write_file', input: { path: 'x' } }),
      ).rejects.toThrow(/not allowed/);
      expect(executeAnyToolMock).not.toHaveBeenCalled();
    });

    it.each(['tool_search', 'use_skill', 'read_file', 'run_command'])(
      'recovery whitelist refuses reverse %s at the shell boundary',
      async (toolName) => {
        const { ensureHandlersRegistered, registerRunSession } = await importFresh();
        ensureHandlersRegistered();
        const session = makeSession();
        session.options = { allowedTools: ['computer', 'ask_user_question'] };
        registerRunSession('run-1', session);

        const handler = handlerFor(onSidecarRequest, 'tool.invoke');
        await expect(
          handler({ runId: 'run-1', toolName, input: {} }),
        ).rejects.toThrow(/not allowed/);
        expect(executeAnyToolMock).not.toHaveBeenCalled();
      },
    );

    it('refuses a reverse tool call matching a blockedTools NAMESPACE WILDCARD, not just an exact name', async () => {
      // `blockedTools` carries `abu-browser__*` for the read_tools trigger
      // tier (browserToolPolicy.listAllBrowserToolPatterns). resolveTools and
      // executeToolBatch glob-match it; this shell boundary is the third
      // enforcement point and must not fall back to exact-name matching.
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const session = makeSession();
      session.options = { blockedTools: ['request_workspace', 'abu-browser__*'] };
      registerRunSession('run-1', session);

      const handler = handlerFor(onSidecarRequest, 'tool.invoke');
      await expect(
        handler({ runId: 'run-1', toolName: 'abu-browser__click', input: {} }),
      ).rejects.toThrow(/blocked/);
      expect(executeAnyToolMock).not.toHaveBeenCalled();
    });

    it('still matches a non-wildcard blockedTools entry exactly — no accidental prefix widening', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const session = makeSession();
      session.options = { blockedTools: ['request_workspace'] };
      registerRunSession('run-1', session);

      const handler = handlerFor(onSidecarRequest, 'tool.invoke');
      await expect(
        handler({ runId: 'run-1', toolName: 'request_workspace', input: {} }),
      ).rejects.toThrow(/blocked/);
      // A name merely *containing* the blocked entry must still run.
      await handler({ runId: 'run-1', toolName: 'request_workspace_v2', input: {} });
      expect(executeAnyToolMock).toHaveBeenCalledWith(
        'request_workspace_v2',
        {},
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });

    it('marks the session committed on the first tool.invoke', async () => {
      const { ensureHandlersRegistered, registerRunSession, getRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());
      expect(getRunSession('run-1')?.committed).not.toBe(true);

      const handler = handlerFor(onSidecarRequest, 'tool.invoke');
      await handler({ runId: 'run-1', toolName: 'read_file', input: {} });

      expect(getRunSession('run-1')?.committed).toBe(true);
    });

    it('throws for an unknown runId instead of silently executing', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarRequest, 'tool.invoke');

      await expect(handler({ runId: 'no-such-run', toolName: 'read_file', input: {} })).rejects.toThrow();
      expect(executeAnyToolMock).not.toHaveBeenCalled();
    });

    // P1-3c-2 (design doc §3 change 3 / P1-3C-SCOUT-REPORT.md §5 "secondary
    // finding") — the residual window `deleteConversation`'s fire-and-forget
    // abort can't close by itself: a `tool.invoke` for a KNOWN, still-
    // registered runId can still arrive after the shell has erased the
    // conversation record (deletion doesn't unregister the run session —
    // that only happens when the `agent.run` RPC resolves, later).
    it('refuses to execute when the run\'s conversation has been deleted (known runId, no conversation record)', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      // Simulate deleteConversation having already erased the record while
      // the run session itself is still registered.
      chatState = { conversations: {}, conversationIndex: {} };

      const handler = handlerFor(onSidecarRequest, 'tool.invoke');

      await expect(handler({ runId: 'run-1', toolName: 'write_file', input: { path: 'x', content: 'y' } }))
        .rejects.toThrow();
      expect(executeAnyToolMock).not.toHaveBeenCalled();
    });

    it('still executes when the run\'s conversation record exists', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      chatState = { conversations: { 'conv-1': {} }, conversationIndex: {} };

      const handler = handlerFor(onSidecarRequest, 'tool.invoke');
      const result = await handler({ runId: 'run-1', toolName: 'read_file', input: {} });

      expect(result).toBe('tool result');
      expect(executeAnyToolMock).toHaveBeenCalled();
    });

    it('rejects malformed params (missing runId/toolName)', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarRequest, 'tool.invoke');

      await expect(handler(null)).rejects.toThrow();
      await expect(handler({ runId: 'run-1' })).rejects.toThrow();
      expect(executeAnyToolMock).not.toHaveBeenCalled();
    });
  });

  // ── approval.check handler (P1-3d-3) ────────────────────────────────────
  //
  // Symmetric twin of the `tool.invoke` handler tests above, but for the
  // sidecar's "would this local tool call be approved?" reverse request
  // (see `handleApprovalCheck`'s doc). SAFETY-CRITICAL: this is the shell
  // half of the fail-closed contract — the sidecar-side half
  // (`checkLocalToolApproval` in `sidecar/src/agentLoopHost.ts`) is covered
  // by `agentLoopHost.test.ts`'s "local tool dispatch" describe block.

  describe('approval.check handler', () => {
    it('rejects a local sidecar approval before policy work when Stop already owns the run', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-stopping', { ...makeSession(), abortRequested: true });

      const handler = handlerFor(onSidecarRequest, 'approval.check');
      await expect(handler({
        runId: 'run-stopping',
        toolName: 'write_file',
        input: { path: '/tmp/late.txt', content: 'late' },
      })).rejects.toThrow(/stopping/);
      expect(checkToolApprovalMock).not.toHaveBeenCalled();
    });

    it('revokes an allow decision when Stop wins while approval is pending', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const session = makeSession() as ReturnType<typeof makeSession> & {
        abortRequested?: boolean;
        committed?: boolean;
      };
      registerRunSession('run-stopping', session);
      getAllToolsMock.mockReturnValueOnce([{
        name: 'write_file', description: 'writes', inputSchema: { type: 'object', properties: {} },
        execute: async () => 'ok', isConcurrencySafe: false,
      }]);
      let resolveApproval!: (decision: { decision: 'allow' }) => void;
      const pendingApproval = new Promise<{ decision: 'allow' }>((resolve) => {
        resolveApproval = resolve;
      });
      checkToolApprovalMock.mockReturnValue(pendingApproval);

      const handler = handlerFor(onSidecarRequest, 'approval.check');
      const result = handler({
        runId: 'run-stopping',
        toolName: 'write_file',
        input: { path: '/tmp/late.txt', content: 'late' },
      });
      await vi.waitFor(() => expect(checkToolApprovalMock).toHaveBeenCalledOnce());
      session.abortRequested = true;
      resolveApproval({ decision: 'allow' });

      await expect(result).rejects.toThrow(/stopping/);
      expect(session.committed).not.toBe(true);
    });

    it('returns {decision:"allow"} from checkToolApproval, threading the session callbacks', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const confirmCb = vi.fn().mockResolvedValue(true);
      const filePermCb = vi.fn().mockResolvedValue(true);
      const session = makeSession({ conversationId: 'conv-1', loopId: 'run-1' });
      session.options = { requestCommandConfirmation: confirmCb, requestFilePermission: filePermCb };
      registerRunSession('run-1', session);
      checkToolApprovalMock.mockResolvedValue({ decision: 'allow' });

      const handler = handlerFor(onSidecarRequest, 'approval.check');
      const context = { conversationId: 'conv-1', loopId: 'run-1' };
      const result = await handler({ runId: 'run-1', toolName: 'show_widget', input: { title: 't' }, context });

      expect(result).toEqual({ decision: 'allow' });
      expect(checkToolApprovalMock).toHaveBeenCalledWith(
        'show_widget',
        { title: 't' },
        expect.objectContaining({ conversationId: 'conv-1', loopId: 'run-1' }),
        confirmCb,
        filePermCb,
      );
    });

    it('marks an allowed side-effecting local tool as committed before returning its ACK', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const session = makeSession();
      registerRunSession('run-write', session);
      getAllToolsMock.mockReturnValueOnce([{
        name: 'write_file', description: 'writes', inputSchema: { type: 'object', properties: {} },
        execute: async () => 'ok', isConcurrencySafe: false,
      }]);
      checkToolApprovalMock.mockResolvedValue({ decision: 'allow' });

      const handler = handlerFor(onSidecarRequest, 'approval.check');
      const { finalizeResponse } = await import('../sidecar/responseFinalization');
      expect(finalizeResponse(await handler({ runId: 'run-write', toolName: 'write_file', input: { path: '/tmp/x' } }))).toEqual({ decision: 'allow' });

      expect((session as typeof session & { committed?: boolean }).committed).toBe(true);
    });

    it('keeps an allowed read-only local tool replay-safe', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const session = makeSession();
      registerRunSession('run-read', session);
      checkToolApprovalMock.mockResolvedValue({ decision: 'allow' });

      const handler = handlerFor(onSidecarRequest, 'approval.check');
      await handler({ runId: 'run-read', toolName: 'read_file', input: { path: '/tmp/x' } });

      expect((session as typeof session & { committed?: boolean }).committed).not.toBe(true);
    });

    it('marks an allowed HTTP mutation as committed before returning its ACK', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const session = makeSession();
      registerRunSession('run-http', session);
      getAllToolsMock.mockReturnValueOnce([{
        name: 'http_fetch', description: 'fetches', inputSchema: { type: 'object', properties: {} },
        execute: async () => 'ok', isConcurrencySafe: false,
      }]);
      checkToolApprovalMock.mockResolvedValue({ decision: 'allow' });

      const { finalizeResponse } = await import('../sidecar/responseFinalization');
      expect(finalizeResponse(await handlerFor(onSidecarRequest, 'approval.check')({
        runId: 'run-http',
        toolName: 'http_fetch',
        input: { url: 'https://example.com/items', method: 'POST', body: '{}' },
      }))).toEqual({ decision: 'allow' });

      expect((session as typeof session & { committed?: boolean }).committed).toBe(true);
    });

    it('returns {decision:"deny", reason} verbatim from checkToolApproval — never executes anything itself', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());
      checkToolApprovalMock.mockResolvedValue({ decision: 'deny', reason: 'Error: [policy] blocked by enterprise policy' });

      const handler = handlerFor(onSidecarRequest, 'approval.check');
      const result = await handler({ runId: 'run-1', toolName: 'show_widget', input: {} });

      expect(result).toEqual({ decision: 'deny', reason: 'Error: [policy] blocked by enterprise policy' });
      expect(executeAnyToolMock).not.toHaveBeenCalled(); // approval.check must never itself execute the tool
    });

    it('falls back to the real permissionBridge default callbacks when session.options omits them', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession());

      const handler = handlerFor(onSidecarRequest, 'approval.check');
      await handler({ runId: 'run-1', toolName: 'show_widget', input: {} });

      expect(checkToolApprovalMock).toHaveBeenCalledWith(
        'show_widget',
        {},
        expect.objectContaining({ conversationId: 'conv-1', loopId: 'loop-1' }),
        requestCommandConfirmationMock,
        requestFilePermissionMock,
      );
    });

    it('refuses local sidecar approval outside the run whitelist', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      const session = makeSession();
      session.options = { allowedTools: ['read_*'] };
      registerRunSession('run-1', session);

      const handler = handlerFor(onSidecarRequest, 'approval.check');
      await expect(
        handler({ runId: 'run-1', toolName: 'write_file', input: { path: 'x' } }),
      ).rejects.toThrow(/not allowed/);
      expect(checkToolApprovalMock).not.toHaveBeenCalled();
    });

    it.each(['tool_search', 'use_skill', 'read_file', 'run_command'])(
      'recovery whitelist refuses local %s approval at the shell boundary',
      async (toolName) => {
        const { ensureHandlersRegistered, registerRunSession } = await importFresh();
        ensureHandlersRegistered();
        const session = makeSession();
        session.options = { allowedTools: ['computer', 'ask_user_question'] };
        registerRunSession('run-1', session);

        const handler = handlerFor(onSidecarRequest, 'approval.check');
        await expect(
          handler({ runId: 'run-1', toolName, input: {} }),
        ).rejects.toThrow(/not allowed/);
        expect(checkToolApprovalMock).not.toHaveBeenCalled();
      },
    );

    it('throws for an unknown runId instead of silently answering', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarRequest, 'approval.check');

      await expect(handler({ runId: 'no-such-run', toolName: 'show_widget', input: {} })).rejects.toThrow();
      expect(checkToolApprovalMock).not.toHaveBeenCalled();
    });

    it('refuses to answer when the run\'s conversation has been deleted (known runId, no conversation record) — same fail-closed discipline as tool.invoke', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      chatState = { conversations: {}, conversationIndex: {} };

      const handler = handlerFor(onSidecarRequest, 'approval.check');

      await expect(handler({ runId: 'run-1', toolName: 'show_widget', input: {} })).rejects.toThrow();
      expect(checkToolApprovalMock).not.toHaveBeenCalled();
    });

    it('rejects malformed params (missing runId/toolName)', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarRequest, 'approval.check');

      await expect(handler(null)).rejects.toThrow();
      await expect(handler({ runId: 'run-1' })).rejects.toThrow();
      expect(checkToolApprovalMock).not.toHaveBeenCalled();
    });
  });

  // ── workspace.bindFromWrite (P1-3d A-write) ─────────────────────────────
  //
  // Shell-side twin of `sidecar/src/shims/defaultWorkspaceRun.ts`'s
  // `bindWorkspaceFromWrite` — a fire-and-forget NOTIFICATION forwarded when
  // a locally-executed `write_file` calls it. See `handleWorkspaceBindFromWrite`'s
  // own doc.

  describe('workspace.bindFromWrite handler', () => {
    it('calls the real bindWorkspaceFromWrite with conversationId and path, for a known runId', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      const handler = handlerFor(onSidecarNotification, 'workspace.bindFromWrite');
      handler({ runId: 'run-1', conversationId: 'conv-1', path: '/Users/x/Abu/report/out.html' });
      await Promise.resolve();

      expect(bindWorkspaceFromWriteMock).toHaveBeenCalledWith(
        'conv-1',
        '/Users/x/Abu/report/out.html',
        'foreground',
      );
    });

    it('silently drops for an unknown/already-finished runId (3a discipline — same as agent.delta)', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();

      const handler = handlerFor(onSidecarNotification, 'workspace.bindFromWrite');
      expect(() => handler({ runId: 'no-such-run', conversationId: 'conv-1', path: '/tmp/x' })).not.toThrow();
      await Promise.resolve();

      expect(bindWorkspaceFromWriteMock).not.toHaveBeenCalled();
    });

    it('silently drops a notification that targets a conversation not owned by the run', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      const handler = handlerFor(onSidecarNotification, 'workspace.bindFromWrite');
      expect(() => handler({
        runId: 'run-1',
        conversationId: 'conv-forged',
        path: '/Users/x/Abu/report/out.html',
      })).not.toThrow();
      await Promise.resolve();

      expect(bindWorkspaceFromWriteMock).not.toHaveBeenCalled();
    });

    it('silently drops workspace binding from a scoped background run', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({
        conversationId: 'conv-im',
        authorizationScopeId: 'scope-im',
      }));

      const handler = handlerFor(onSidecarNotification, 'workspace.bindFromWrite');
      expect(() => handler({
        runId: 'run-1',
        conversationId: 'conv-im',
        path: '/Users/testuser/Abu/remote/out.txt',
      })).not.toThrow();
      await Promise.resolve();

      expect(bindWorkspaceFromWriteMock).not.toHaveBeenCalled();
    });

    it('silently drops an unscoped background run based on the shell-owned interaction mode', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({
        conversationId: 'conv-watch',
        interactionMode: 'background',
      }));

      const handler = handlerFor(onSidecarNotification, 'workspace.bindFromWrite');
      expect(() => handler({
        runId: 'run-1',
        conversationId: 'conv-watch',
        path: '/Users/testuser/Abu/watched/out.txt',
      })).not.toThrow();
      await Promise.resolve();

      expect(bindWorkspaceFromWriteMock).not.toHaveBeenCalled();
    });

    it('silently drops malformed params (missing runId/path)', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      const handler = handlerFor(onSidecarNotification, 'workspace.bindFromWrite');
      expect(() => handler(null)).not.toThrow();
      expect(() => handler({ runId: 'run-1' })).not.toThrow();
      await Promise.resolve();

      expect(bindWorkspaceFromWriteMock).not.toHaveBeenCalled();
    });

    it('never throws even if the real bindWorkspaceFromWrite rejects (fire-and-forget — logged, not propagated)', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      bindWorkspaceFromWriteMock.mockRejectedValueOnce(new Error('store write failed'));

      const handler = handlerFor(onSidecarNotification, 'workspace.bindFromWrite');
      expect(() => handler({ runId: 'run-1', conversationId: 'conv-1', path: '/tmp/x' })).not.toThrow();
      await Promise.resolve();
      await Promise.resolve(); // flush the rejected promise's .catch()
    });
  });

  // ── snapshot.beforeAiEdit (P1-3d A-write) ───────────────────────────────
  //
  // Shell-side twin of `sidecar/src/shims/aiEditSnapshotsRun.ts`'s
  // `snapshotBeforeAiEdit` — an AWAITED REQUEST forwarded when a
  // locally-executed `write_file`/`edit_file` calls it. Symmetric to
  // `approval.check`'s tests above (same session-lookup/fail-closed
  // discipline), but a throw here is swallowed by the sidecar shim's
  // fail-open catch, never surfaced to the user as a denial — see
  // `handleSnapshotBeforeAiEdit`'s own doc.

  describe('snapshot.beforeAiEdit handler', () => {
    it('calls the real snapshotBeforeAiEdit with path + opts, for a known runId with an existing conversation', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      const handler = handlerFor(onSidecarRequest, 'snapshot.beforeAiEdit');
      const result = await handler({
        runId: 'run-1',
        path: '/tmp/x.txt',
        opts: { loopId: 'loop-1', conversationId: 'conv-1', knownContent: 'hello' },
      });

      expect(result).toBeNull();
      expect(snapshotBeforeAiEditMock).toHaveBeenCalledWith('/tmp/x.txt', {
        loopId: 'loop-1',
        conversationId: 'conv-1',
        knownContent: 'hello',
      });
    });

    it('tolerates a missing/empty opts object (defaults every field to undefined)', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      const handler = handlerFor(onSidecarRequest, 'snapshot.beforeAiEdit');
      await handler({ runId: 'run-1', path: '/tmp/x.txt' });

      expect(snapshotBeforeAiEditMock).toHaveBeenCalledWith('/tmp/x.txt', {
        loopId: 'loop-1',
        conversationId: 'conv-1',
        knownContent: undefined,
      });
    });

    it('snapshots the version under the conversation and loop of the session, not the ones in the request', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1', loopId: 'session-loop' }));

      const handler = handlerFor(onSidecarRequest, 'snapshot.beforeAiEdit');
      await handler({
        runId: 'run-1',
        path: '/w/plan.md',
        opts: { loopId: 'other-loop', conversationId: 'conv-other', knownContent: 'before' },
      });

      expect(snapshotBeforeAiEditMock).toHaveBeenCalledExactlyOnceWith('/w/plan.md', {
        loopId: 'session-loop',
        conversationId: 'conv-1',
        knownContent: 'before',
      });
    });

    it('throws for an unknown runId instead of silently answering', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarRequest, 'snapshot.beforeAiEdit');

      await expect(handler({ runId: 'no-such-run', path: '/tmp/x.txt' })).rejects.toThrow();
      expect(snapshotBeforeAiEditMock).not.toHaveBeenCalled();
    });

    it('refuses to answer when the run\'s conversation has been deleted (known runId, no conversation record) — same fail-closed discipline as approval.check/tool.invoke', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      chatState = { conversations: {}, conversationIndex: {} };

      const handler = handlerFor(onSidecarRequest, 'snapshot.beforeAiEdit');

      await expect(handler({ runId: 'run-1', path: '/tmp/x.txt' })).rejects.toThrow();
      expect(snapshotBeforeAiEditMock).not.toHaveBeenCalled();
    });

    it('rejects malformed params (missing runId/path)', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarRequest, 'snapshot.beforeAiEdit');

      await expect(handler(null)).rejects.toThrow();
      await expect(handler({ runId: 'run-1' })).rejects.toThrow();
      expect(snapshotBeforeAiEditMock).not.toHaveBeenCalled();
      expect(captureTurnFileBeforeMock).not.toHaveBeenCalled();
    });

    it('captures the file for the turn under the loop id of the session, not the one in the request, before the version snapshot', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1', loopId: 'session-loop' }));

      const handler = handlerFor(onSidecarRequest, 'snapshot.beforeAiEdit');
      await handler({
        runId: 'run-1',
        path: '/w/plan.md',
        opts: { loopId: '../../elsewhere', conversationId: 'conv-1' },
      });

      expect(captureTurnFileBeforeMock).toHaveBeenCalledExactlyOnceWith('/w/plan.md', 'session-loop');
      expect(captureTurnFileBeforeMock.mock.invocationCallOrder[0])
        .toBeLessThan(snapshotBeforeAiEditMock.mock.invocationCallOrder[0]);
    });

    it('takes no version snapshot for a capture-only request', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1', loopId: 'session-loop' }));

      const handler = handlerFor(onSidecarRequest, 'snapshot.beforeAiEdit');
      const result = await handler({ runId: 'run-1', path: '/w/old.md', opts: { captureOnly: true } });

      expect(result).toBeNull();
      expect(captureTurnFileBeforeMock).toHaveBeenCalledExactlyOnceWith('/w/old.md', 'session-loop');
      expect(snapshotBeforeAiEditMock).not.toHaveBeenCalled();
    });

    it('captures nothing for an unknown run', async () => {
      const { ensureHandlersRegistered } = await importFresh();
      ensureHandlersRegistered();
      const handler = handlerFor(onSidecarRequest, 'snapshot.beforeAiEdit');

      await expect(handler({ runId: 'no-such-run', path: '/w/plan.md' })).rejects.toThrow();
      expect(captureTurnFileBeforeMock).not.toHaveBeenCalled();
    });
  });

  // ── fileReads.record / fileReads.get ────────────────────────────────────
  //
  // The records of what each agent read live in this process. A main-loop
  // read_file the sidecar executed itself records here through the shim
  // (`fileReadRecordsRun.ts`); a write the sidecar hands back over tool.invoke
  // (a PDF read, the reverse-path retry, apply_patch, host-owned file
  // execution) must find that same record through the context this module
  // builds for it.

  describe('fileReads handlers', () => {
    async function invokedContext(runId: string, wireContext: Record<string, unknown>): Promise<ToolExecutionContext> {
      const handler = handlerFor(onSidecarRequest, 'tool.invoke') as (p: unknown) => Promise<unknown>;
      await handler({ runId, toolName: 'write_file', input: { path: '/w/a.txt', content: 'x' }, context: wireContext });
      return executeAnyToolMock.mock.calls.at(-1)?.[4] as ToolExecutionContext;
    }

    it('lets a write handed back over tool.invoke find what the sidecar-executed read recorded', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      const { recordedFileVersion } = await import('../tools/fileReadRecords');
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      await handlerFor(onSidecarRequest, 'fileReads.record')({ runId: 'run-1', path: '/w/a.txt', version: 'abc' });

      expect(await recordedFileVersion('/w/a.txt', await invokedContext('run-1', {}))).toBe('abc');
      expect(await handlerFor(onSidecarRequest, 'fileReads.get')({ runId: 'run-1', path: '/w/a.txt' }))
        .toEqual({ recorded: true, version: 'abc' });
    });

    it('keeps a nested subagent\'s reads apart from the conversation agent\'s on both paths', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      const { recordedFileVersion } = await import('../tools/fileReadRecords');
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      await handlerFor(onSidecarRequest, 'fileReads.record')({ runId: 'run-1', agentRunId: 'sar-n', path: '/w/a.txt', version: 'nested' });

      const nested = await invokedContext('run-1', { agentRunId: 'sar-n' });
      expect(nested.agentRunId).toBeUndefined();
      expect(await recordedFileVersion('/w/a.txt', nested)).toBe('nested');
      expect(await recordedFileVersion('/w/a.txt', await invokedContext('run-1', {}))).toBeUndefined();
    });

    it('records an absent file and reports a path never read as not recorded', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      const get = handlerFor(onSidecarRequest, 'fileReads.get');

      await handlerFor(onSidecarRequest, 'fileReads.record')({ runId: 'run-1', path: '/w/gone.txt', version: null });

      expect(await get({ runId: 'run-1', path: '/w/gone.txt' })).toEqual({ recorded: true, version: null });
      expect(await get({ runId: 'run-1', path: '/w/never.txt' })).toEqual({ recorded: false });
    });

    it('records under the session\'s conversation, not one the request names', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      const { recordedFileVersion } = await import('../tools/fileReadRecords');
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));

      await handlerFor(onSidecarRequest, 'fileReads.record')({ runId: 'run-1', conversationId: 'conv-other', path: '/w/a.txt', version: 'abc' });

      expect(await recordedFileVersion('/w/a.txt', { conversationId: 'conv-1' })).toBe('abc');
      expect(await recordedFileVersion('/w/a.txt', { conversationId: 'conv-other' })).toBeUndefined();
    });

    it('refuses an unknown run and malformed params', async () => {
      const { ensureHandlersRegistered, registerRunSession } = await importFresh();
      ensureHandlersRegistered();
      registerRunSession('run-1', makeSession({ conversationId: 'conv-1' }));
      const record = handlerFor(onSidecarRequest, 'fileReads.record');
      const get = handlerFor(onSidecarRequest, 'fileReads.get');

      await expect(record({ runId: 'no-such-run', path: '/w/a.txt', version: 'abc' })).rejects.toThrow();
      await expect(get({ runId: 'no-such-run', path: '/w/a.txt' })).rejects.toThrow();
      await expect(record({ runId: 'run-1', path: '/w/a.txt', version: 42 })).rejects.toThrow();
      await expect(record({ runId: 'run-1', path: '/w/a.txt' })).rejects.toThrow();
      await expect(get({ runId: 'run-1', path: '/w/a.txt', agentRunId: 7 })).rejects.toThrow();
      await expect(get(null)).rejects.toThrow();
    });
  });

  // ── runAgentLoopDispatched (the dispatch entrypoint) ────────────────────

  describe('runAgentLoopDispatched', () => {
    /** Deferred promise helper — lets a test control exactly when sidecarRequest() settles (mirrors subagentRunner.test.ts's own helper). */
    function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    }

    const upstreamErrorDetails = {
      status: 403,
      error_type: 'governance.alicloud_content_safety_input_rejected',
      traceId: 'runner-compat-trace-403',
      summary: 'provider rejected the request',
    } as const;

    /** Advances microtasks until the given mock has been called (or gives up after `times` ticks) — dispatch does async work (buildAgentRunParams awaits precomputeOrchestration) before it reaches sidecarRequest. */
    async function waitForCall(mock: ReturnType<typeof vi.fn>, times = 30): Promise<void> {
      for (let i = 0; i < times; i++) {
        if (mock.mock.calls.length > 0) return;
        await Promise.resolve();
      }
    }

    beforeEach(() => {
      getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', messages: [], status: 'idle' });
      getIndexEntryMock.mockReturnValue(undefined);
      getSettingsSnapshotMock.mockReturnValue(dispatchSettingsSnapshot());
    });

    it('preserves a send to a read-only conversation that is only in the index', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      getConversationMock.mockReturnValue(undefined);
      getIndexEntryMock.mockReturnValue({ id: 'conv-1', readOnly: true });
      const onMessageTaken = vi.fn();

      await expect(runAgentLoopDispatched('conv-1', 'continue', { onMessageTaken })).resolves.toMatchObject({
        reason: 'error',
        messageTaken: false,
      });

      expect(onMessageTaken).not.toHaveBeenCalled();
      expect(chatStoreAddMessageMock).not.toHaveBeenCalled();
      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(agentStartRequestMock).not.toHaveBeenCalled();
    });

    it('starts no local run while the conversation is being sent to the cloud', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const { useCloudTaskStore } = await import('@/stores/cloudTaskStore');
      const store = useCloudTaskStore.getState();
      store.setUploadRequest('conv-1', { clientRequestId: 'upload', messageId: 'message' });
      try {
        await expect(runAgentLoopDispatched('conv-1', 'edited')).resolves.toMatchObject({ reason: 'error', messageTaken: false });
        expect(chatStoreAddMessageMock).not.toHaveBeenCalled();
        expect(runAgentLoopMock).not.toHaveBeenCalled();
        expect(agentStartRequestMock).not.toHaveBeenCalled();
      } finally { store.setUploadRequest('conv-1', null); }
    });

    it('decides about a local run after a start only once the unfinished cloud sends are read', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const { useCloudTaskStore } = await import('@/stores/cloudTaskStore');
      const { holdUntilSendsRead } = await import('@/core/cloud/localDispatchHandoff');
      const read = deferred<void>();
      holdUntilSendsRead(read.promise);
      const dispatched = runAgentLoopDispatched('conv-1', 'edited');
      const store = useCloudTaskStore.getState();
      store.setUploadRequest('conv-1', { clientRequestId: 'upload', messageId: 'message' });
      try {
        read.resolve();
        await expect(dispatched).resolves.toMatchObject({ reason: 'error', messageTaken: false });
        expect(agentStartRequestMock).not.toHaveBeenCalled();
      } finally { store.setUploadRequest('conv-1', null); }
    });

    it('holds new local sends during handoff and waits for an earlier send to start and settle', async () => {
      const { runAgentLoopDispatched, findRunSessionForConversation } = await importFresh();
      const { beginConversationHandoff } = await import('@/core/cloud/localDispatchHandoff');
      const orchestration = deferred<{
        route: { type: 'general'; name: string; cleanInput: string };
        systemPromptSections: never[];
      }>();
      const running = deferred<{ reason: 'completed' }>();
      precomputeOrchestrationMock.mockReturnValueOnce(orchestration.promise);
      sidecarRequestMock.mockReturnValueOnce(running.promise);
      const earlier = runAgentLoopDispatched('conv-1', 'earlier');
      await waitForCall(precomputeOrchestrationMock);
      expect(precomputeOrchestrationMock).toHaveBeenCalledTimes(1);
      expect(findRunSessionForConversation('conv-1')).toBeUndefined();
      getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', messages: [], status: 'running' });
      hasAbortControllerMock.mockReturnValue(true);

      const handoff = beginConversationHandoff('conv-1');
      let prepared = false;
      let settled = false;
      void handoff.prepared.then(() => { prepared = true; });
      void handoff.settled.then(() => { settled = true; });
      try {
        await expect(runAgentLoopDispatched('conv-1', 'later')).resolves.toMatchObject({
          reason: 'error',
          messageTaken: false,
        });
        expect(prepared).toBe(false);
        expect(settled).toBe(false);
        expect(chatStoreAddMessageMock).toHaveBeenCalledTimes(1);
        expect(enqueueUserInputMock).not.toHaveBeenCalled();

        orchestration.resolve({ route: { type: 'general', name: 'general', cleanInput: 'earlier' }, systemPromptSections: [] });
        await handoff.prepared;
        expect(findRunSessionForConversation('conv-1')).toBeDefined();
        expect(sidecarRequestMock).toHaveBeenCalledWith('agent.run', expect.anything(), 0, expect.any(AbortSignal));
        expect(settled).toBe(false);

        running.resolve({ reason: 'completed' });
        await handoff.settled;
        expect(findRunSessionForConversation('conv-1')).toBeUndefined();
        await expect(earlier).resolves.toEqual({ reason: 'completed' });
      } finally {
        orchestration.resolve({ route: { type: 'general', name: 'general', cleanInput: 'earlier' }, systemPromptSections: [] });
        running.resolve({ reason: 'completed' });
        await earlier;
        handoff.release();
      }
    });

    describe('steering: entries taken by the run but never delivered', () => {
      it('a completed run whose steered message arrived restores nothing', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const d = deferred<unknown>();
        sidecarRequestMock.mockReturnValue(d.promise);
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
        takeSteeringInputsNowMock.mockReturnValueOnce([{ id: 'q1', text: '改成蓝色', timestamp: 5, delivery: 'steer' }]);
        handlerFor(onSidecarRequest, 'input.takeSteering')({ runId });
        getConversationMock.mockReturnValue({
          id: 'conv-1', title: 't', status: 'running',
          messages: [{ id: 'steer-q1', role: 'user', content: '改成蓝色', timestamp: 5, steered: true }],
        });

        d.resolve({ reason: 'completed' });
        await running;

        expect(restoreSteeringInputsMock).not.toHaveBeenCalled();
      });

      it('a completed run whose steered message never arrived puts it back for the hand-off', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const d = deferred<unknown>();
        sidecarRequestMock.mockReturnValue(d.promise);
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
        const taken = { id: 'q1', text: '改成蓝色', timestamp: 5, delivery: 'steer' as const };
        takeSteeringInputsNowMock.mockReturnValueOnce([taken]);
        handlerFor(onSidecarRequest, 'input.takeSteering')({ runId });
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', status: 'running', messages: [] });

        d.resolve({ reason: 'completed' });
        await running;

        expect(restoreSteeringInputsMock).toHaveBeenCalledExactlyOnceWith('conv-1', [taken]);
        // Restored before the hand-off looks for the next queued message.
        expect(restoreSteeringInputsMock.mock.invocationCallOrder[0])
          .toBeLessThan(dequeueNextUserInputMock.mock.invocationCallOrder.at(-1)!);
        // ... and the run's steering ended after the restore and before the
        // hand-off, so the hand-off starts it as its own turn.
        const endAfterRestore = endSteeringRunMock.mock.invocationCallOrder
          .find((order, i) => order > restoreSteeringInputsMock.mock.invocationCallOrder[0]
            && endSteeringRunMock.mock.calls[i][1] === runId);
        expect(endAfterRestore).toBeDefined();
        expect(endAfterRestore!).toBeLessThan(dequeueNextUserInputMock.mock.invocationCallOrder.at(-1)!);
      });

      it('Stop after a take restores the undelivered entry before the queue is paused', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const shellController = new AbortController();
        getAbortControllerMock.mockReturnValue(shellController);
        sidecarRequestMock.mockImplementation((method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => {
          if (method === 'agent.abort') return Promise.resolve({ accepted: true, state: 'aborting' });
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        });
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
        const taken = { id: 'q1', text: '先别发邮件', timestamp: 5, delivery: 'steer' as const };
        takeSteeringInputsNowMock.mockReturnValueOnce([taken]);
        handlerFor(onSidecarRequest, 'input.takeSteering')({ runId });
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', status: 'running', messages: [] });

        shellController.abort('user');
        await expect(running).resolves.toEqual({ reason: 'aborted' });

        expect(restoreSteeringInputsMock).toHaveBeenCalledExactlyOnceWith('conv-1', [taken]);
        expect(restoreSteeringInputsMock.mock.invocationCallOrder[0])
          .toBeLessThan(pauseUserInputQueueMock.mock.invocationCallOrder[0]);
        // The Stop ends the run's steering at once, and again after the
        // restore, before the pause: the entry waits paused for after the task.
        expect(endSteeringRunMock.mock.calls.every((call) => call[0] === 'conv-1' && call[1] === runId)).toBe(true);
        expect(endSteeringRunMock.mock.invocationCallOrder[0])
          .toBeLessThan(restoreSteeringInputsMock.mock.invocationCallOrder[0]);
        expect(endSteeringRunMock.mock.invocationCallOrder.some((order) => (
          order > restoreSteeringInputsMock.mock.invocationCallOrder[0]
          && order < pauseUserInputQueueMock.mock.invocationCallOrder[0]
        ))).toBe(true);
        // The message the frame fence dropped is not added by the shell either.
        expect(chatDeltaAddMessageMock).not.toHaveBeenCalled();
      });

      // ── Tester additions (P7) ──

      /** Route the mocked queue through the real module, so takes, hand-offs and restores share one queue. */
      async function useRealQueue() {
        const real = await vi.importActual<typeof import('./userInputQueue')>('./userInputQueue');
        takeSteeringInputsNowMock.mockImplementation(real.takeSteeringInputsNow);
        restoreSteeringInputsMock.mockImplementation(real.restoreSteeringInputs);
        beginSteeringRunMock.mockImplementation(real.beginSteeringRun);
        endSteeringRunMock.mockImplementation(real.endSteeringRun);
        dequeueNextUserInputMock.mockImplementation(real.dequeueNextUserInput);
        restoreDequeuedUserInputMock.mockImplementation(real.restoreDequeuedUserInput);
        requeueUserInputMock.mockImplementation(real.requeueUserInput);
        pauseUserInputQueueMock.mockImplementation(real.pauseUserInputQueue);
        getQueuedInputsMock.mockImplementation(real.getQueuedInputs);
        return real;
      }

      /** Each `agent.run` gets its own deferred; `runs[i]` is the i-th run's id and its settle. */
      function deferredRuns() {
        const runs: Array<{ runId: string; settle: (v: unknown) => void }> = [];
        sidecarRequestMock.mockImplementation((method: string, params: { runId: string }) => {
          if (method !== 'agent.run') return Promise.resolve({ accepted: true, state: 'aborting' });
          return new Promise((resolve) => { runs.push({ runId: params.runId, settle: resolve }); });
        });
        return runs;
      }

      async function waitForRuns(runs: unknown[], count: number): Promise<void> {
        for (let i = 0; i < 200 && runs.length < count; i++) await Promise.resolve();
        expect(runs).toHaveLength(count);
      }

      it('a Stop after the steered message arrived restores nothing: the message is not shown twice', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const shellController = new AbortController();
        getAbortControllerMock.mockReturnValue(shellController);
        sidecarRequestMock.mockImplementation((method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => {
          if (method === 'agent.abort') return Promise.resolve({ accepted: true, state: 'aborting' });
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        });
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
        takeSteeringInputsNowMock.mockReturnValueOnce([{ id: 'q1', text: '只要华东区', timestamp: 5, delivery: 'steer' }]);
        handlerFor(onSidecarRequest, 'input.takeSteering')({ runId });
        getConversationMock.mockReturnValue({
          id: 'conv-1', title: 't', status: 'running',
          messages: [{ id: 'steer-q1', role: 'user', content: '只要华东区', timestamp: 5, steered: true }],
        });

        shellController.abort('user');
        await expect(running).resolves.toEqual({ reason: 'aborted' });

        expect(restoreSteeringInputsMock).not.toHaveBeenCalled();
      });

      it('a run that fails after a take (the sidecar went away) puts the undelivered entry back, then the queue pauses', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const d = deferred<unknown>();
        sidecarRequestMock.mockReturnValue(d.promise);
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
        const taken = { id: 'q1', text: '改成蓝色', timestamp: 5, delivery: 'steer' as const };
        takeSteeringInputsNowMock.mockReturnValueOnce([taken]);
        handlerFor(onSidecarRequest, 'input.takeSteering')({ runId });
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', status: 'running', messages: [] });
        getQueuedInputsMock.mockReturnValue([taken]);

        d.reject(new Error('sidecar exited'));
        await running.catch(() => undefined);

        expect(restoreSteeringInputsMock).toHaveBeenCalledExactlyOnceWith('conv-1', [taken]);
        expect(pauseUserInputQueueMock).toHaveBeenCalledWith('conv-1');
        expect(restoreSteeringInputsMock.mock.invocationCallOrder[0])
          .toBeLessThan(pauseUserInputQueueMock.mock.invocationCallOrder[0]);
      });

      // The sidecar's take throws on a failed request or a malformed answer
      // (sidecar/src/shims/userInputQueueRun.ts), which fails the run after the
      // shell already handed the entries out. Against the real queue: the
      // typed message is back as a chip for after the task, bound to no run.
      it('a run that fails right after its take leaves the typed message in the queue, for after the task', async () => {
        const real = await useRealQueue();
        const { runAgentLoopDispatched } = await importFresh();
        const d = deferred<unknown>();
        sidecarRequestMock.mockReturnValue(d.promise);
        const running = runAgentLoopDispatched('conv-1', 'hello');
        try {
          await waitForCall(sidecarRequestMock);
          const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
          const typed = real.enqueueUserInput('conv-1', '改成蓝色')!;
          expect([typed.delivery, typed.runId]).toEqual(['steer', runId]);

          const reply = await handlerFor(onSidecarRequest, 'input.takeSteering')({ runId });
          expect(reply).toEqual({ items: [{ id: typed.id, text: '改成蓝色', timestamp: typed.timestamp }] });
          expect(real.getQueuedInputs('conv-1')).toEqual([]);
          getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', status: 'running', messages: [] });

          d.reject(new Error('Malformed input.takeSteering reply from the shell'));
          await running.catch(() => undefined);

          const queued = real.getQueuedInputs('conv-1');
          expect(queued.map((item) => [item.id, item.text, item.delivery, item.runId]))
            .toEqual([[typed.id, '改成蓝色', undefined, undefined]]);
        } finally {
          real.clearInputQueue('conv-1');
        }
      });

      // Found by the tester: deleting a conversation aborts its run and clears
      // its input queue (chatStore.deleteConversation), but the run's settle
      // then found none of the taken entries in the (gone) conversation and
      // restored them into the queue of the deleted conversation, where they
      // leaked and, after the sidebar's undo, came back as paused chips.
      it('a run of a conversation deleted after a take restores nothing into the deleted conversation', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const shellController = new AbortController();
        getAbortControllerMock.mockReturnValue(shellController);
        sidecarRequestMock.mockImplementation((method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => {
          if (method === 'agent.abort') return Promise.resolve({ accepted: true, state: 'aborting' });
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        });
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
        takeSteeringInputsNowMock.mockReturnValueOnce([{ id: 'q1', text: '先别发', timestamp: 5, delivery: 'steer' }]);
        handlerFor(onSidecarRequest, 'input.takeSteering')({ runId });
        // deleteConversation: the record is gone, then the controller aborts.
        getConversationMock.mockReturnValue(undefined);
        shellController.abort('conversation-deleted');
        await running.catch(() => undefined);

        expect(restoreSteeringInputsMock).not.toHaveBeenCalled();
        // The run's steering still ends, so nothing stays bound to it.
        expect(endSteeringRunMock).toHaveBeenCalledWith('conv-1', runId);
      });

      it('a message typed into another conversation is never handed to this run', async () => {
        const real = await useRealQueue();
        const { ensureHandlersRegistered, registerRunSession } = await importFresh();
        ensureHandlersRegistered();
        registerRunSession('run-a', makeSession({ conversationId: 'conv-a' }));
        try {
          const forB = real.enqueueUserInput('conv-b', '这是给另一个任务的')!;
          expect(await handlerFor(onSidecarRequest, 'input.takeSteering')({ runId: 'run-a' })).toEqual({ items: [] });
          expect(real.getQueuedInputs('conv-b').map((item) => item.id)).toEqual([forB.id]);
        } finally {
          real.clearInputQueue('conv-a');
          real.clearInputQueue('conv-b');
        }
      });

      it('a team run delivers the steer to the lead\'s run; a member\'s run id gets nothing', async () => {
        const real = await useRealQueue();
        const { ensureHandlersRegistered, registerRunSession, getRunSession } = await importFresh();
        ensureHandlersRegistered();
        registerRunSession('run-lead', { ...makeSession({ conversationId: 'conv-team' }), teamSnapshot: { teamId: 'team-1' } } as never);
        try {
          const steer = real.enqueueUserInput('conv-team', '让财务同事只看第三季度')!;
          const handler = handlerFor(onSidecarRequest, 'input.takeSteering');
          // A member runs as a subagent of the lead's step; its run id is no main-loop run.
          expect(await handler({ runId: 'member-run-1' })).toEqual({ items: [] });
          expect(await handler({ runId: 'run-lead' })).toEqual({
            items: [{ id: steer.id, text: '让财务同事只看第三季度', timestamp: steer.timestamp }],
          });
          expect(getRunSession('run-lead')?.steeringTaken?.map((item) => item.id)).toEqual([steer.id]);
        } finally {
          real.clearInputQueue('conv-team');
        }
      });

      it('a message typed while the take is in flight is handed out once, at the next take', async () => {
        const real = await useRealQueue();
        const { ensureHandlersRegistered, registerRunSession, getRunSession } = await importFresh();
        ensureHandlersRegistered();
        registerRunSession('run-1', makeSession({ conversationId: 'conv-race' }));
        try {
          const handler = handlerFor(onSidecarRequest, 'input.takeSteering');
          const early = real.enqueueUserInput('conv-race', 'early')!;
          const first = handler({ runId: 'run-1' }) as Promise<{ items: Array<{ id: string }> }>;
          // Typed after the shell answered, while the reply travels to the sidecar.
          const late = real.enqueueUserInput('conv-race', 'late')!;
          const second = handler({ runId: 'run-1' }) as Promise<{ items: Array<{ id: string }> }>;

          expect((await first).items.map((item) => item.id)).toEqual([early.id]);
          expect((await second).items.map((item) => item.id)).toEqual([late.id]);
          expect(await handler({ runId: 'run-1' })).toEqual({ items: [] });
          expect(getRunSession('run-1')?.steeringTaken?.map((item) => item.id)).toEqual([early.id, late.id]);
        } finally {
          real.clearInputQueue('conv-race');
        }
      });

      it('a message sent while the final answer streams starts its own turn after the run', async () => {
        const real = await useRealQueue();
        const { runAgentLoopDispatched } = await importFresh();
        const runs = deferredRuns();
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', status: 'running', messages: [] });
        try {
          const running = runAgentLoopDispatched('conv-1', '写一份报告');
          await waitForRuns(runs, 1);
          // The run is writing its final answer: it reaches no step boundary again.
          real.enqueueUserInput('conv-1', '最后再总结三句话');
          runs[0].settle({ reason: 'completed' });
          await waitForRuns(runs, 2);

          const starts = agentStartRequestMock.mock.calls.map((call) => (call[0] as unknown as { userMessage: string }).userMessage);
          expect(starts).toEqual(['写一份报告', '最后再总结三句话']);
          runs[1].settle({ reason: 'completed' });
          await running;
          expect(real.getQueuedInputs('conv-1')).toEqual([]);
        } finally {
          real.clearInputQueue('conv-1');
        }
      });

      // Found by the tester: two messages sent while the final answer
      // streams. Each becomes a queued follow-up (its own turn). The
      // dispatcher started the first as its own run, but the second kept
      // `delivery: 'steer'`, so that new run took it at its first tool step.
      // A steering entry is bound to the run it was typed into, and the end of
      // that run turns what it never took into entries for after the run.
      it('two messages sent while the final answer streams each start their own turn', async () => {
        const real = await useRealQueue();
        const { runAgentLoopDispatched } = await importFresh();
        const runs = deferredRuns();
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', status: 'running', messages: [] });
        try {
          const running = runAgentLoopDispatched('conv-1', '写一份报告');
          await waitForRuns(runs, 1);
          real.enqueueUserInput('conv-1', '加一个表格');
          real.enqueueUserInput('conv-1', '再翻译成英文');
          runs[0].settle({ reason: 'completed' });
          await waitForRuns(runs, 2);

          // The hand-off run of the first message reaches its first tool step.
          const take = await handlerFor(onSidecarRequest, 'input.takeSteering')({ runId: runs[1].runId });
          runs[1].settle({ reason: 'completed' });
          for (let i = 0; i < 200 && runs.length < 3; i++) await Promise.resolve();
          runs[2]?.settle({ reason: 'completed' });
          await running;

          expect(take).toEqual({ items: [] });
          const starts = agentStartRequestMock.mock.calls.map((call) => (call[0] as unknown as { userMessage: string }).userMessage);
          expect(starts).toEqual(['写一份报告', '加一个表格', '再翻译成英文']);
        } finally {
          real.clearInputQueue('conv-1');
        }
      });

      // ── Re-review additions (P7, after the run-binding fix) ──

      /** Like `deferredRuns`, but a run whose transport is aborted (Stop) rejects, as the real transport does. */
      function stoppableRuns() {
        const runs: Array<{ runId: string; settle: (v: unknown) => void }> = [];
        sidecarRequestMock.mockImplementation((method: string, params: { runId: string }, _timeout: number, signal?: AbortSignal) => {
          if (method !== 'agent.run') return Promise.resolve({ accepted: true, state: 'aborting' });
          return new Promise((resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            runs.push({ runId: params.runId, settle: resolve });
          });
        });
        return runs;
      }

      const queueShape = (real: typeof import('./userInputQueue'), conversationId: string) =>
        real.getQueuedInputs(conversationId).map((qi) => [qi.text, qi.delivery ?? 'after-run']);

      it('delivers a correction typed while the visible foreground run is starting to its first step boundary once', async () => {
        const real = await useRealQueue();
        const { runAgentLoopDispatched } = await importFresh();
        const runs = deferredRuns();
        const ready = deferred<void>();
        waitForSidecarVenueMock.mockReturnValueOnce(ready.promise);
        try {
          const running = runAgentLoopDispatched('conv-1', '整理每日记录', { initiatedBy: 'user' });
          await waitForCall(waitForSidecarVenueMock);
          expect(chatDeltaSetConversationStatusMock).toHaveBeenCalledWith('conv-1', 'running');
          expect(runs).toHaveLength(0);
          const input = real.enqueueUserInput('conv-1', '补充说明')!;
          ready.resolve();
          await waitForRuns(runs, 1);
          const { runId } = runs[0];
          expect(input).toMatchObject({ delivery: 'steer', runId });
          const take = handlerFor(onSidecarRequest, 'input.takeSteering');
          expect(await take({ runId })).toEqual({ items: [{ id: input.id, text: input.text, timestamp: input.timestamp }] });
          expect(await take({ runId })).toEqual({ items: [] });
          getConversationMock.mockReturnValue({
            id: 'conv-1', status: 'running', messages: [{ id: real.steeredMessageId(input.id), role: 'user', content: input.text }],
          });
          runs[0].settle({ reason: 'completed' });
          await running;
          expect(runs).toHaveLength(1);
          expect(real.getQueuedInputs('conv-1')).toEqual([]);
        } finally {
          real.clearInputQueue('conv-1');
        }
      });

      it('releases and pauses a correction on Stop before the sidecar is ready', async () => {
        const real = await useRealQueue();
        const { runAgentLoopDispatched } = await importFresh();
        const controller = new AbortController();
        getAbortControllerMock.mockReturnValue(controller);
        const ready = deferred<void>();
        waitForSidecarVenueMock.mockReturnValueOnce(ready.promise);
        try {
          const running = runAgentLoopDispatched('conv-1', '整理每日记录', { initiatedBy: 'user' });
          await waitForCall(waitForSidecarVenueMock);
          const input = real.enqueueUserInput('conv-1', '补充说明')!;
          controller.abort('user');
          ready.reject(new Error('stopped'));
          await expect(running).resolves.toMatchObject({ reason: 'aborted' });
          expect(input.delivery).toBe('steer');
          expect(queueShape(real, 'conv-1')).toEqual([['补充说明', 'after-run']]);
          expect(real.isUserInputQueuePaused('conv-1')).toBe(true);
          real.resumeUserInputQueue('conv-1');
          expect(real.dequeueNextUserInput('conv-1')?.id).toBe(input.id);
          expect(real.enqueueUserInput('conv-1', 'later')?.delivery).toBeUndefined();
        } finally {
          real.clearInputQueue('conv-1');
        }
      });

      it('sidecar: Stop A, steer-type into C, C ends without taking it, 「继续队列」 starts D: D is handed nothing of C\'s, and C\'s message runs after D', async () => {
        const real = await useRealQueue();
        const { runAgentLoopDispatched, ensureHandlersRegistered } = await importFresh();
        ensureHandlersRegistered();
        const runs = stoppableRuns();
        const controllerOfA = new AbortController();
        getAbortControllerMock.mockReturnValueOnce(controllerOfA);
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', status: 'running', messages: [] });
        const take = handlerFor(onSidecarRequest, 'input.takeSteering');
        try {
          // A: a correction is typed into it, then the user stops it.
          const runningA = runAgentLoopDispatched('conv-1', '发邮件', { initiatedBy: 'user' });
          await waitForRuns(runs, 1);
          expect(real.enqueueUserInput('conv-1', '先别发邮件')).toMatchObject({ delivery: 'steer', runId: runs[0].runId });
          controllerOfA.abort('user');
          await expect(runningA).resolves.toEqual({ reason: 'aborted' });
          expect(queueShape(real, 'conv-1')).toEqual([['先别发邮件', 'after-run']]);
          expect(real.isUserInputQueuePaused('conv-1')).toBe(true);

          // C: a new task; the user types into it while it writes its final answer.
          const runningC = runAgentLoopDispatched('conv-1', '写周报', { initiatedBy: 'user' });
          await waitForRuns(runs, 2);
          const typedIntoC = real.enqueueUserInput('conv-1', '标题改成周报')!;
          expect(typedIntoC).toMatchObject({ delivery: 'steer', runId: runs[1].runId });
          // A's run id gets nothing, the paused queue does not hold C's entry back.
          expect(await take({ runId: runs[0].runId })).toEqual({ items: [] });
          runs[1].settle({ reason: 'completed' });
          await expect(runningC).resolves.toMatchObject({ reason: 'completed' });
          // What C never took waits, paused behind A's message, as an entry for after the task.
          expect(queueShape(real, 'conv-1')).toEqual([['先别发邮件', 'after-run'], ['标题改成周报', 'after-run']]);

          // 「继续队列」: A's message starts D; D's first tool step is handed nothing.
          real.resumeUserInputQueue('conv-1');
          const next = real.dequeueNextUserInput('conv-1')!;
          expect(next.text).toBe('先别发邮件');
          const runningD = runAgentLoopDispatched('conv-1', next.text, { initiatedBy: 'user' });
          await waitForRuns(runs, 3);
          expect(await take({ runId: runs[2].runId })).toEqual({ items: [] });
          runs[2].settle({ reason: 'completed' });
          // D's dispatcher then starts C's message as its own turn E.
          await waitForRuns(runs, 4);
          runs[3].settle({ reason: 'completed' });
          await runningD;

          const starts = agentStartRequestMock.mock.calls.map((call) => (call[0] as unknown as { userMessage: string }).userMessage);
          expect(starts).toEqual(['发邮件', '写周报', '先别发邮件', '标题改成周报']);
          expect(real.getQueuedInputs('conv-1')).toEqual([]);
        } finally {
          real.clearInputQueue('conv-1');
        }
      });

      it('a take that reaches the shell after input.steeringEnded hands out nothing, and the entry waits for after the run', async () => {
        const real = await useRealQueue();
        const { ensureHandlersRegistered, registerRunSession, getRunSession } = await importFresh();
        ensureHandlersRegistered();
        registerRunSession('run-1', makeSession({ conversationId: 'conv-late' }));
        try {
          const typed = real.enqueueUserInput('conv-late', '只要华东区')!;
          expect(typed).toMatchObject({ delivery: 'steer', runId: 'run-1' });
          handlerFor(onSidecarNotification, 'input.steeringEnded')({ runId: 'run-1' });
          expect(await handlerFor(onSidecarRequest, 'input.takeSteering')({ runId: 'run-1' })).toEqual({ items: [] });
          expect(queueShape(real, 'conv-late')).toEqual([['只要华东区', 'after-run']]);
          expect(getRunSession('run-1')?.steeringTaken).toBeUndefined();
          // Typed after the end: it waits for after the run as well.
          expect(real.enqueueUserInput('conv-late', '按月排序')?.delivery).toBeUndefined();
        } finally {
          real.clearInputQueue('conv-late');
        }
      });

      it('a second dispatch while a watched run works (the pet, another surface) steers that run; while a scheduled run works it waits for the end', async () => {
        const real = await useRealQueue();
        enqueueUserInputMock.mockImplementation(real.enqueueUserInput);
        const { runAgentLoopDispatched } = await importFresh();
        const runs = deferredRuns();
        try {
          getConversationMock.mockReturnValue({ id: 'conv-pet', title: 't', status: 'running', messages: [] });
          const watched = runAgentLoopDispatched('conv-pet', '整理销售表', { initiatedBy: 'user' });
          await waitForRuns(runs, 1);
          await expect(runAgentLoopDispatched('conv-pet', '只要华东区', { initiatedBy: 'user' })).resolves.toEqual({ reason: 'enqueued' });
          const [staged] = real.getQueuedInputs('conv-pet');
          expect([staged.text, staged.delivery, staged.runId]).toEqual(['只要华东区', 'steer', runs[0].runId]);
          expect((await handlerFor(onSidecarRequest, 'input.takeSteering')({ runId: runs[0].runId }) as { items: unknown[] }).items).toHaveLength(1);
          // The steered message reached the conversation.
          getConversationMock.mockReturnValue({
            id: 'conv-pet', title: 't', status: 'running',
            messages: [{ id: `steer-${staged.id}`, role: 'user', content: '只要华东区', timestamp: staged.timestamp, steered: true }],
          });
          runs[0].settle({ reason: 'completed' });
          await watched;

          getConversationMock.mockReturnValue({ id: 'conv-sched', title: 't', status: 'running', messages: [], scheduledTaskId: 'task-1' });
          const scheduled = runAgentLoopDispatched('conv-sched', '每日汇总', { initiatedBy: 'automation' });
          await waitForRuns(runs, 2);
          await expect(runAgentLoopDispatched('conv-sched', '顺便发我一份', { initiatedBy: 'user' })).resolves.toEqual({ reason: 'enqueued' });
          expect(queueShape(real, 'conv-sched')).toEqual([['顺便发我一份', 'after-run']]);
          expect(await handlerFor(onSidecarRequest, 'input.takeSteering')({ runId: runs[1].runId })).toEqual({ items: [] });
          runs[1].settle({ reason: 'completed' });
          await waitForRuns(runs, 3);
          runs[2].settle({ reason: 'completed' });
          await scheduled;
          const starts = agentStartRequestMock.mock.calls.map((call) => (call[0] as unknown as { userMessage: string }).userMessage);
          expect(starts).toEqual(['整理销售表', '每日汇总', '顺便发我一份']);
        } finally {
          real.clearInputQueue('conv-pet');
          real.clearInputQueue('conv-sched');
        }
      });

      // Found by the tester (re-review): the fixer's stated known limit,
      // reproduced. Run A ends with a message typed during its final answer
      // (an entry for after the task). A's dispatcher hands it off only after
      // A's turn change record settles (`endTurnChanges`), and A has already
      // left the registry by then. A run B started in that gap from a surface
      // the composer's send guard does not cover (the pet, 重试 on an earlier
      // turn, a recovery card) is live when the hand-off reaches the
      // concurrency guard, which staged the text again as a new entry bound
      // to B. The hand-off is marked (`queuedHandoff`): it goes back under its
      // own id as an entry for after the task and starts its own turn when B
      // ends.
      it('a hand-off that meets a run started before the dispatcher reached it waits for that run\'s end; it never steers it', async () => {
        const real = await useRealQueue();
        enqueueUserInputMock.mockImplementation(real.enqueueUserInput);
        const { runAgentLoopDispatched } = await importFresh();
        const runs = deferredRuns();
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', status: 'running', messages: [] });
        let releaseTurnOfA: (() => void) | undefined;
        endTurnMock.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseTurnOfA = resolve; }));
        try {
          const runningA = runAgentLoopDispatched('conv-1', '写一份报告', { initiatedBy: 'user' });
          await waitForRuns(runs, 1);
          const typedIntoA = real.enqueueUserInput('conv-1', '最后再总结三句话')!;
          expect(typedIntoA).toMatchObject({ delivery: 'steer', runId: runs[0].runId });
          runs[0].settle({ reason: 'completed' });
          for (let i = 0; i < 400 && !releaseTurnOfA; i++) await Promise.resolve();
          expect(releaseTurnOfA).toBeDefined();
          // A has left the registry; its message waits for after the task.
          expect(queueShape(real, 'conv-1')).toEqual([['最后再总结三句话', 'after-run']]);

          // B starts in the gap (the pet sends into the open conversation).
          const runningB = runAgentLoopDispatched('conv-1', '另外做一张图表', { initiatedBy: 'user' });
          await waitForRuns(runs, 2);
          releaseTurnOfA!();
          await runningA;

          // B reaches its first tool step: A's message is not B's to take.
          expect(await handlerFor(onSidecarRequest, 'input.takeSteering')({ runId: runs[1].runId })).toEqual({ items: [] });
          expect(queueShape(real, 'conv-1')).toEqual([['最后再总结三句话', 'after-run']]);
          // The same entry, not a copy, and the queue is not paused.
          expect(real.getQueuedInputs('conv-1').map((qi) => qi.id)).toEqual([typedIntoA.id]);
          expect(real.isUserInputQueuePaused('conv-1')).toBe(false);
          runs[1].settle({ reason: 'completed' });
          for (let i = 0; i < 400 && runs.length < 3; i++) await Promise.resolve();
          runs[2]?.settle({ reason: 'completed' });
          await runningB;
          const starts = agentStartRequestMock.mock.calls.map((call) => (call[0] as unknown as { userMessage: string }).userMessage);
          expect(starts).toEqual(['写一份报告', '另外做一张图表', '最后再总结三句话']);
        } finally {
          releaseTurnOfA?.();
          real.clearInputQueue('conv-1');
        }
      });

      it('an image edit sent while a watched run works is staged for after the run, never taken as a step message, and then starts its own turn', async () => {
        const real = await useRealQueue();
        enqueueUserInputMock.mockImplementation(real.enqueueUserInput);
        const { runAgentLoopDispatched } = await importFresh();
        const runs = deferredRuns();
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', status: 'running', messages: [] });
        const request = {
          schemaVersion: 1, id: 'request-1', messageId: 'message-1', scope: 'local', conversationId: 'conv-1',
          sourceArtifactId: 'source-1', sourceCaptureId: 'capture-1', sourceDigest: 'a'.repeat(64), prompt: '',
          comments: [{ id: 'comment-1', point: { x: 0.5, y: 0.5 }, text: '改成蓝色' }], markup: [], region: [],
          attachmentRefs: [], backendId: 'images', capabilityVersion: '1',
        } as unknown as NonNullable<Parameters<typeof runAgentLoopDispatched>[2]>['imageEditRequest'];
        const onMessageTaken = vi.fn();
        try {
          const running = runAgentLoopDispatched('conv-1', '写一份报告', { initiatedBy: 'user' });
          await waitForRuns(runs, 1);
          await expect(runAgentLoopDispatched('conv-1', '改成蓝色', { initiatedBy: 'user', imageEditRequest: request, onMessageTaken }))
            .resolves.toEqual({ reason: 'enqueued' });
          expect(onMessageTaken).toHaveBeenCalledWith('message-1');
          // Plain words would steer; an image edit carries its own pictures and never does.
          expect(queueShape(real, 'conv-1')).toEqual([['改成蓝色', 'after-run']]);
          expect(real.getQueuedInputs('conv-1')[0].imageEditRequest).toEqual(request);
          expect(await handlerFor(onSidecarRequest, 'input.takeSteering')({ runId: runs[0].runId })).toEqual({ items: [] });
          expect(real.getQueuedInputs('conv-1')).toHaveLength(1);

          runs[0].settle({ reason: 'completed' });
          await waitForRuns(runs, 2);
          // The dispatcher started it as its own turn, with the request.
          expect(real.getQueuedInputs('conv-1')).toEqual([]);
          runs[1].settle({ reason: 'completed' });
          await running;
        } finally {
          real.clearInputQueue('conv-1');
        }
      });

      it('a marked hand-off never crosses to the sidecar, and one that meets a live in-process run goes back for after it', async () => {
        const real = await useRealQueue();
        enqueueUserInputMock.mockImplementation(real.enqueueUserInput);
        const { runAgentLoopDispatched } = await importFresh();
        const runs = deferredRuns();
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', status: 'running', messages: [] });
        try {
          const running = runAgentLoopDispatched('conv-1', '写一份报告', { initiatedBy: 'user' });
          await waitForRuns(runs, 1);
          const typed = real.enqueueUserInput('conv-1', '最后再总结三句话')!;
          runs[0].settle({ reason: 'completed' });
          await waitForRuns(runs, 2);
          // No run was live: the hand-off starts its own run, and the mark
          // (a renderer-only option) is not part of what the sidecar gets.
          const handoffParams = agentStartRequestMock.mock.calls[1][0] as unknown as { userMessage: string };
          expect(handoffParams.userMessage).toBe('最后再总结三句话');
          expect(JSON.stringify(handoffParams)).not.toContain('queuedHandoff');
          expect(requeueUserInputMock).not.toHaveBeenCalled();
          runs[1].settle({ reason: 'completed' });
          await running;
          expect(real.getQueuedInputs('conv-1')).toEqual([]);

          // The in-process guard: a live renderer-hosted run, and a marked hand-off.
          getAbortControllerMock.mockReturnValue(new AbortController());
          hasAbortControllerMock.mockReturnValue(true);
          const item = { id: typed.id, text: typed.text, timestamp: typed.timestamp, delivery: 'steer' as const, runId: 'run-old' };
          await expect(runAgentLoopDispatched('conv-1', item.text, { initiatedBy: 'user', queuedHandoff: item }))
            .resolves.toEqual({ reason: 'enqueued' });
          expect(enqueueUserInputMock).not.toHaveBeenCalled(); // not staged as a message typed into the live run
          expect(real.getQueuedInputs('conv-1')).toEqual([{ id: typed.id, text: typed.text, timestamp: typed.timestamp }]);
          expect(real.isUserInputQueuePaused('conv-1')).toBe(false);
        } finally {
          real.clearInputQueue('conv-1');
        }
      });
    });

    it('freezes the turn target before an in-process model run and reuses the same loop ID', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      getSidecarStatusMock.mockReturnValue('stopped');

      await runAgentLoopDispatched('conv-1', 'hello');

      const loopId = (runAgentLoopMock.mock.calls[0][2] as { loopId: string }).loopId;
      expect(captureComputerUseTurnTargetMock).toHaveBeenCalledExactlyOnceWith('conv-1', loopId);
      expect(captureComputerUseTurnTargetMock.mock.invocationCallOrder[0])
        .toBeLessThan(runAgentLoopMock.mock.invocationCallOrder[0]);
    });

    it('freezes the turn target before sidecar dispatch with the exact run ID', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await runAgentLoopDispatched('conv-1', 'hello');

      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      expect(captureComputerUseTurnTargetMock).toHaveBeenCalledExactlyOnceWith('conv-1', runId);
      expect(captureComputerUseTurnTargetMock.mock.invocationCallOrder[0])
        .toBeLessThan(sidecarRequestMock.mock.invocationCallOrder[0]);
    });

    describe('the turn change record', () => {
      beforeEach(() => {
        getConversationMock.mockReturnValue({
          id: 'conv-1', title: 't', messages: [], status: 'idle', workspacePath: '/Users/me/project',
        });
      });

      it('begins the turn before an in-process run and ends it after, under the loop id of the run', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        getSidecarStatusMock.mockReturnValue('stopped');
        runAgentLoopMock.mockImplementationOnce(async () => {
          expect(beginTurnMock).toHaveBeenCalledTimes(1);
          expect(endTurnMock).not.toHaveBeenCalled();
          return { reason: 'completed' };
        });

        await runAgentLoopDispatched('conv-1', 'hello');

        const loopId = (runAgentLoopMock.mock.calls[0][2] as { loopId: string }).loopId;
        expect(beginTurnMock).toHaveBeenCalledExactlyOnceWith(
          'conv-1', loopId, '/Users/me/project', { scopeId: undefined, isConversationPresent: expect.any(Function) },
        );
        expect(endTurnMock).toHaveBeenCalledExactlyOnceWith(loopId, { workspacePath: '/Users/me/project' });
      });

      it('begins the turn before sidecar dispatch and ends it after, under the run id', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        sidecarRequestMock.mockImplementation(async () => {
          expect(beginTurnMock).toHaveBeenCalledTimes(1);
          expect(endTurnMock).not.toHaveBeenCalled();
          return { reason: 'completed' };
        });

        await runAgentLoopDispatched('conv-1', 'hello');

        const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
        expect(beginTurnMock).toHaveBeenCalledExactlyOnceWith(
          'conv-1', runId, '/Users/me/project', { scopeId: undefined, isConversationPresent: expect.any(Function) },
        );
        expect(endTurnMock).toHaveBeenCalledExactlyOnceWith(runId, { workspacePath: '/Users/me/project' });
      });

      it('begins the turn once the run is registered: the user row is added and the conversation is running', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
        const registeredAtBegin: boolean[] = [];
        beginTurnMock.mockImplementationOnce(async () => {
          registeredAtBegin.push(
            chatStoreAddMessageMock.mock.calls.length === 1
            && chatDeltaSetConversationStatusMock.mock.calls.some(([id, status]) => id === 'conv-1' && status === 'running'),
          );
        });

        await runAgentLoopDispatched('conv-1', 'hello');

        expect(registeredAtBegin).toEqual([true]);
        expect(beginTurnMock.mock.invocationCallOrder[0]).toBeLessThan(sidecarRequestMock.mock.invocationCallOrder[0]);
      });

      it('lists the workspace inside the authorization scope of a background run', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        isInteractiveDesktopMock.mockReturnValue(false);
        sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

        await runAgentLoopDispatched('conv-1', 'scheduled work', { authorizationScopeId: 'scope-9' });

        expect(beginTurnMock).toHaveBeenCalledExactlyOnceWith(
          'conv-1', expect.any(String), '/Users/me/project', { scopeId: 'scope-9', isConversationPresent: expect.any(Function) },
        );
        expect(endTurnMock).toHaveBeenCalledTimes(1);
      });

      it('ends the turn when the in-process run throws', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        getSidecarStatusMock.mockReturnValue('stopped');
        runAgentLoopMock.mockRejectedValueOnce(new Error('exploded'));

        await expect(runAgentLoopDispatched('conv-1', 'hello')).rejects.toThrow('exploded');

        expect(endTurnMock).toHaveBeenCalledExactlyOnceWith(beginTurnMock.mock.calls[0][1], expect.anything());
      });

      it('ends the turn when the sidecar run fails', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        sidecarRequestMock.mockRejectedValue(new Error('Sidecar process closed'));

        const result = await runAgentLoopDispatched('conv-1', 'hello');

        expect(result.reason).toBe('error');
        expect(endTurnMock).toHaveBeenCalledExactlyOnceWith(beginTurnMock.mock.calls[0][1], expect.anything());
      });

      it('runs, and still ends the turn, when beginning the record fails', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        getSidecarStatusMock.mockReturnValue('stopped');
        beginTurnMock.mockRejectedValueOnce(new Error('list failed'));

        await expect(runAgentLoopDispatched('conv-1', 'hello')).resolves.toEqual({ reason: 'completed' });

        expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
        expect(endTurnMock).toHaveBeenCalledTimes(1);
      });

      it('tells the settle listeners the goal the run started under, though the goal changed while it ran', async () => {
        const { runAgentLoopDispatched, onDispatchSettled } = await importFresh();
        getSidecarStatusMock.mockReturnValue('stopped');
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', messages: [], status: 'idle', goal: { id: 'goal-1', revision: 3 } });
        runAgentLoopMock.mockImplementationOnce(async () => {
          // The person paused and resumed the goal while this run was ending.
          getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', messages: [], status: 'idle', goal: { id: 'goal-1', revision: 5 } });
          return { reason: 'aborted' };
        });
        const listener = vi.fn();
        const unsubscribe = onDispatchSettled(listener);
        try {
          await runAgentLoopDispatched('conv-1', 'hello');
        } finally { unsubscribe(); }

        expect(listener).toHaveBeenCalledExactlyOnceWith('conv-1', expect.objectContaining({ reason: 'aborted' }), {
          startedUnder: { id: 'goal-1', revision: 3 },
        });
      });

      it('returns the result of the run when settling the record fails', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        getSidecarStatusMock.mockReturnValue('stopped');
        endTurnMock.mockRejectedValueOnce(new Error('disk full'));

        await expect(runAgentLoopDispatched('conv-1', 'hello')).resolves.toEqual({ reason: 'completed' });
      });

      it('ends the turn with the workspace the conversation has by then', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        getSidecarStatusMock.mockReturnValue('stopped');
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', messages: [], status: 'idle', workspacePath: null });
        runAgentLoopMock.mockImplementationOnce(async () => {
          getConversationMock.mockReturnValue({
            id: 'conv-1', title: 't', messages: [], status: 'idle', workspacePath: '/Users/me/Documents/Abu/task',
          });
          return { reason: 'completed' };
        });

        await runAgentLoopDispatched('conv-1', 'hello');

        expect(beginTurnMock).toHaveBeenCalledExactlyOnceWith(
          'conv-1', expect.any(String), null, { scopeId: undefined, isConversationPresent: expect.any(Function) },
        );
        expect(endTurnMock).toHaveBeenCalledExactlyOnceWith(expect.any(String), { workspacePath: '/Users/me/Documents/Abu/task' });
      });

      it('begins no turn for a message staged into a run that is already live', async () => {
        const { runAgentLoopDispatched, registerRunSession } = await importFresh();
        registerRunSession('run-live', makeSession({ conversationId: 'conv-1' }));

        const result = await runAgentLoopDispatched('conv-1', 'one more thing');

        expect(result).toEqual({ reason: 'enqueued' });
        expect(beginTurnMock).not.toHaveBeenCalled();
        expect(endTurnMock).not.toHaveBeenCalled();
      });
    });

    it('still starts a named-app run when optional turn-target capture rejects', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      captureComputerUseTurnTargetMock.mockRejectedValue(new Error('capture unavailable'));
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await expect(runAgentLoopDispatched('conv-1', 'use Word'))
        .resolves.toEqual({ reason: 'completed' });
      expect(sidecarRequestMock).toHaveBeenCalled();
    });

    it('does not capture a target for a non-interactive background run', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      isInteractiveDesktopMock.mockReturnValue(false);
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await runAgentLoopDispatched('conv-1', 'scheduled work');

      expect(captureComputerUseTurnTargetMock).not.toHaveBeenCalled();
      expect(sidecarRequestMock).toHaveBeenCalled();
    });

    it('binds the selected retry to its run and retires approvals and bounds on completion (F1/F7)', async () => {
      getSidecarStatusMock.mockReturnValue('stopped');
      const { runAgentLoopDispatched } = await importFresh();
      const { useTeamConfirmationStore } = await import('../../stores/teamConfirmationStore');
      const { admitDispatches, getRunBounds } = await import('../team/teamRunBounds');
      const approvals = useTeamConfirmationStore.getState();
      approvals.clearConversation('conv-1');
      const original = { conversationId: 'conv-1', kind: 'command' as const, detail: 'test',
        identity: { toolName: 'run_command', parametersDigest: 'p', cwd: '/a', loopId: 'original', callId: 'call', dispatchId: 'leader', dispatchFingerprint: 'leader', requestOrdinal: 1 } };
      const pending = approvals.add(original)!;
      const id = approvals.selectRetry(pending.id, 'run');
      const retried = { ...original, identity: { ...original.identity, loopId: 'selected-retry', callId: 'new-call' } };
      runAgentLoopMock.mockImplementationOnce(async () => {
        expect(approvals.consumeApproval(retried)).toBe(true);
        admitDispatches('selected-retry', ['A']);
        return { reason: 'completed' };
      });
      await runAgentLoopDispatched('conv-1', 'retry', { loopId: 'selected-retry', teamConfirmationRetryId: id });
      expect(approvals.consumeApproval(retried)).toBe(false);
      expect(getRunBounds('selected-retry').dispatches).toBe(0);
    });

    it('runs in-process (runAgentLoop) when the sidecar is not running', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      getSidecarStatusMock.mockReturnValue('stopped');

      const result = await runAgentLoopDispatched('conv-1', 'hello');

      expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
      expect(runAgentLoopMock).toHaveBeenCalledWith('conv-1', 'hello', {
        loopId: expect.stringMatching(/^agl-/),
        onMessageTaken: expect.any(Function),
        runtimeEvent: expect.any(Function),
        skillCommandApprovalFactory: expect.any(Function),
        onAbortControllerReady: expect.any(Function),
      });
      expect(sidecarRequestMock).not.toHaveBeenCalled();
      expect(result).toEqual({ reason: 'completed' });
    });

    // ── Chrome-extension tab claims: the run-settlement seal ──────────────
    //
    // A run's browser tab claims outlive the run unless the app says the run
    // is over, and the bridge cannot work that out for itself (its only other
    // signal is a per-request abort, which the MCP SDK also raises for its own
    // request timeouts). So the seal has to fire on BOTH endings — finished
    // and stopped — exactly once per run, and NOT on a path where no run ran:
    // a message merely staged into a busy conversation's queue must not free
    // the tabs of the run that is still driving them.
    describe('browser tab claim release at the settlement seal', () => {
      it('fires once when an in-process run finishes', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        getSidecarStatusMock.mockReturnValue('stopped');

        await runAgentLoopDispatched('conv-1', 'hello');

        expect(releaseRunBrowserTabClaimsMock.mock.calls).toEqual([['conv-1']]);
      });

      it('fires once when the user stops an in-process run', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        getSidecarStatusMock.mockReturnValue('stopped');
        const controller = new AbortController();
        getAbortControllerMock.mockReturnValue(controller);
        runAgentLoopMock.mockImplementationOnce(async () => {
          // What Stop does: abort the conversation's controller, which ends
          // the loop and returns `aborted`.
          controller.abort(new Error('user stopped'));
          return { reason: 'aborted' };
        });

        await runAgentLoopDispatched('conv-1', 'hello');

        expect(releaseRunBrowserTabClaimsMock.mock.calls).toEqual([['conv-1']]);
      });

      it('fires once when an in-process run throws', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        getSidecarStatusMock.mockReturnValue('stopped');
        runAgentLoopMock.mockRejectedValueOnce(new Error('exploded before ownership'));

        await expect(runAgentLoopDispatched('conv-1', 'hello')).rejects.toThrow(/exploded/);

        expect(releaseRunBrowserTabClaimsMock.mock.calls).toEqual([['conv-1']]);
      });

      it('fires once when a sidecar-hosted run settles', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

        await runAgentLoopDispatched('conv-1', 'hello');

        // No run key: `contextForSession` folds every tool call on this
        // session — nested subagents included — into the conversation's own
        // pool, which the bridge reads as `main`.
        expect(releaseRunBrowserTabClaimsMock.mock.calls).toEqual([['conv-1']]);
      });

      it('fires once when a sidecar-hosted run ends aborted', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        sidecarRequestMock.mockResolvedValue({ reason: 'aborted' });

        await runAgentLoopDispatched('conv-1', 'hello');

        expect(releaseRunBrowserTabClaimsMock.mock.calls).toEqual([['conv-1']]);
      });

      it('fires once per run, not once per dispatch call', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
        dequeueNextUserInputMock
          .mockReturnValueOnce({ id: 'q1', text: 'first follow-up', timestamp: 1 })
          .mockReturnValue(undefined);

        await runAgentLoopDispatched('conv-1', 'original task');

        // Two real runs (the turn plus its queued follow-up), two seals.
        expect(releaseRunBrowserTabClaimsMock.mock.calls).toEqual([['conv-1'], ['conv-1']]);
      });

      it('#549: stays silent when params building fails (no in-process rerun)', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        // Dispatch prep blows up before anything is sent to the sidecar. No
        // run ever started in either venue, so — exactly like a pre-dispatch
        // interruption — there is no settlement to seal.
        precomputeOrchestrationMock.mockRejectedValueOnce(new Error('prompt build failed'));

        await runAgentLoopDispatched('conv-1', 'hello');

        expect(runAgentLoopMock).not.toHaveBeenCalled();
        expect(releaseRunBrowserTabClaimsMock).not.toHaveBeenCalled();
      });

      it('stays silent when the run was interrupted before it ever started', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const controller = new AbortController();
        getAbortControllerMock.mockReturnValue(controller);
        precomputeOrchestrationMock.mockImplementationOnce(async () => {
          controller.abort(new Error('user stopped'));
          throw new Error('params build aborted');
        });

        await runAgentLoopDispatched('conv-1', 'hello');

        // No loop ran, so no tab was ever claimed under this run.
        expect(runAgentLoopMock).not.toHaveBeenCalled();
        expect(releaseRunBrowserTabClaimsMock).not.toHaveBeenCalled();
      });

      it('stays silent when the message is only staged into a running conversation', async () => {
        const { runAgentLoopDispatched, registerRunSession } = await importFresh();
        registerRunSession('run-existing', makeSession({ conversationId: 'conv-1' }));

        const result = await runAgentLoopDispatched('conv-1', 'more instructions');

        expect(result).toEqual({ reason: 'enqueued' });
        // The run holding those tabs is still going. Releasing here would hand
        // its page to another conversation mid-task.
        expect(releaseRunBrowserTabClaimsMock).not.toHaveBeenCalled();
      });

      it('stays silent when a concurrent send is refused outright', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        getSidecarStatusMock.mockReturnValue('stopped');
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', messages: [], status: 'running' });
        hasAbortControllerMock.mockReturnValue(true);
        isInteractiveDesktopMock.mockReturnValue(false);

        await runAgentLoopDispatched('conv-1', 'headless overlap');

        expect(runAgentLoopMock).not.toHaveBeenCalled();
        expect(releaseRunBrowserTabClaimsMock).not.toHaveBeenCalled();
      });
    });

    /**
     * Acceptance F3 — handing back a file downloaded in an ORDINARY
     * conversation.
     *
     * The run report card had exactly three emitters, all of them unattended
     * (scheduler, trigger engine, file watcher), so a `download` in the chat
     * window put the file on disk and told the user nothing: no row, no
     * 「打开」, no 「在文件夹中显示」. This dispatch seam is the one place
     * every human-initiated run passes through, whichever surface started it,
     * so the card is emitted from here — and the interesting assertions are
     * the negative ones, since an emitter that fires on the wrong runs would
     * double up the unattended card or announce a file nobody fetched.
     *
     * The signal buffer is REAL here (only the store is a mock), so this
     * exercises the same aggregation the tool gate feeds in
     * `registry.browserDownloadArtifacts.test.ts`.
     */
    describe('the downloads card at the end of an ordinary conversation run', () => {
      /**
       * Record a finished download the way the browser tool does, from INSIDE
       * the run — a card built from signals recorded before the run started
       * would prove nothing about the cursor.
       */
      async function downloadDuringRun(): Promise<void> {
        const signals = await import('../observability/browserSignals');
        runAgentLoopMock.mockImplementationOnce(async () => {
          signals.recordBrowserSignal(
            signals.buildBrowserSignalRecord(
              {
                kind: 'download_saved',
                downloadId: 'dl_f3',
                name: '月度报表.csv',
                path: '/Users/me/Library/Application Support/abu/browser-downloads/conv-1/main/月度报表.csv',
                bytes: 18,
                mime: 'text/csv',
              },
              signals.buildBrowserSignalContext('builtin', 'conv-1', 1_700_000_000_000),
            ),
          );
          return { reason: 'completed' };
        });
      }

      /** The report snapshots appended to the conversation by this dispatch. */
      function appendedReports(): { variant?: string; artifacts?: { name: string }[] }[] {
        return chatStoreAddMessageMock.mock.calls
          .map((call) => (call[1] as { browserRunReport?: unknown }).browserRunReport)
          .filter(Boolean) as { variant?: string; artifacts?: { name: string }[] }[];
      }

      beforeEach(async () => {
        getSidecarStatusMock.mockReturnValue('stopped');
        const signals = await import('../observability/browserSignals');
        signals.clearBrowserSignals();
      });

      it('appends one card listing the file the run downloaded', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        await downloadDuringRun();

        await runAgentLoopDispatched('conv-1', '把月度报表导出来', { initiatedBy: 'user' });

        const reports = appendedReports();
        expect(reports).toHaveLength(1);
        expect(reports[0].variant).toBe('downloads');
        expect(reports[0].artifacts?.map((a) => a.name)).toEqual(['月度报表.csv']);
      });

      it('appends nothing when the run downloaded nothing', async () => {
        const { runAgentLoopDispatched } = await importFresh();

        await runAgentLoopDispatched('conv-1', '今天天气怎么样', { initiatedBy: 'user' });

        expect(appendedReports()).toEqual([]);
      });

      /**
       * A file that arrived before the user hit Stop is still the user's.
       */
      it('still hands back a file the run fetched before it was stopped', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const signals = await import('../observability/browserSignals');
        runAgentLoopMock.mockImplementationOnce(async () => {
          signals.recordBrowserSignal(
            signals.buildBrowserSignalRecord(
              {
                kind: 'download_saved',
                downloadId: 'dl_f3',
                name: '月度报表.csv',
                path: '/Users/me/abu/browser-downloads/conv-1/main/月度报表.csv',
                bytes: 18,
              },
              signals.buildBrowserSignalContext('builtin', 'conv-1', 1_700_000_000_000),
            ),
          );
          return { reason: 'aborted' };
        });

        await runAgentLoopDispatched('conv-1', '导出报表', { initiatedBy: 'user' });

        expect(appendedReports()).toHaveLength(1);
      });

      /**
       * The scheduler, the trigger engine and the file watcher each end their
       * run by emitting the FULL report, which already lists the same files.
       * Two cards for one run would be worse than the gap this closes.
       */
      it('leaves an automation run to emit its own, fuller card', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        await downloadDuringRun();

        await runAgentLoopDispatched('conv-1', 'scheduled export', { initiatedBy: 'automation' });

        expect(appendedReports()).toEqual([]);
      });

      /**
       * A message merely staged into a conversation whose run is still going
       * ran nothing. The owner of that run is inside its own `finally` and
       * will report the files; emitting from both would put two cards on one
       * download.
       */
      it('stays silent for a send that was only staged into a running conversation', async () => {
        const { runAgentLoopDispatched, registerRunSession } = await importFresh();
        const signals = await import('../observability/browserSignals');
        registerRunSession('run-existing', makeSession({ conversationId: 'conv-1' }));
        // The run in flight finishes a download WHILE the staged send is being
        // parked — i.e. after this call took its cursor, which is the only
        // moment at which the staged send could steal the other run's file.
        enqueueUserInputMock.mockImplementationOnce(() => {
          signals.recordBrowserSignal(
            signals.buildBrowserSignalRecord(
              {
                kind: 'download_saved',
                downloadId: 'dl_owner',
                name: '别人的文件.csv',
                path: '/Users/me/abu/browser-downloads/conv-1/main/别人的文件.csv',
                bytes: 18,
              },
              signals.buildBrowserSignalContext('builtin', 'conv-1', 1_700_000_000_000),
            ),
          );
        });

        const result = await runAgentLoopDispatched('conv-1', '再导一份', { initiatedBy: 'user' });

        expect(result).toEqual({ reason: 'enqueued' });
        expect(appendedReports()).toEqual([]);
      });
    });

    it('persists structured failure details for the startup in-process path', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      getSidecarStatusMock.mockReturnValue('stopped');
      runAgentLoopMock.mockImplementationOnce(async (
        _conversationId,
        _message,
        options: { onMessageTaken?: (messageId?: string) => void },
      ) => {
        options.onMessageTaken?.('local-user-1');
        return {
          reason: 'error',
          error: 'HTTP 403 · content_policy',
          messageTaken: true,
          upstream: upstreamErrorDetails,
        };
      });

      await expect(runAgentLoopDispatched('conv-1', 'hello')).resolves.toEqual({
        reason: 'error',
        error: 'HTTP 403 · content_policy',
        messageTaken: true,
        upstream: upstreamErrorDetails,
      });
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenNthCalledWith(
        1,
        'conv-1',
        'local-user-1',
        { state: 'running' },
      );
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenNthCalledWith(
        2,
        'conv-1',
        'local-user-1',
        {
          state: 'failed',
          error: 'HTTP 403 · content_policy',
          errorDetails: upstreamErrorDetails,
        },
      );
      expect(waitForConversationPersistenceMock).toHaveBeenCalledWith('conv-1');
      expect(sidecarRequestMock).not.toHaveBeenCalled();
    });

    it('preserves an in-process ownership rejection instead of marking every error as taken', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      getSidecarStatusMock.mockReturnValue('stopped');
      runAgentLoopMock.mockResolvedValueOnce({
        reason: 'error',
        error: 'conversation became busy during preprocessing',
        messageTaken: false,
      });

      const result = await runAgentLoopDispatched('conv-1', 'hello');

      expect(result).toEqual({
        reason: 'error',
        error: 'conversation became busy during preprocessing',
        messageTaken: false,
      });
      expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
      expect(sidecarRequestMock).not.toHaveBeenCalled();
    });

    it('leaves an in-process exception unwrapped before dispatch ownership is known', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      getSidecarStatusMock.mockReturnValue('stopped');
      const preAcceptError = new Error('failed before ownership');
      runAgentLoopMock.mockRejectedValueOnce(preAcceptError);

      await expect(runAgentLoopDispatched('conv-1', 'hello')).rejects.toBe(preAcceptError);

      expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
      expect(sidecarRequestMock).not.toHaveBeenCalled();
    });

    it('wraps an in-process exception after runAgentLoop accepts the message', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      getSidecarStatusMock.mockReturnValue('stopped');
      runAgentLoopMock.mockImplementationOnce(async (
        _conversationId,
        _message,
        options: { onMessageTaken?: () => void },
      ) => {
        options.onMessageTaken?.();
        throw new Error('agent hook failed after addMessage');
      });

      await expect(runAgentLoopDispatched('conv-1', 'hello')).rejects.toMatchObject({
        name: 'AgentLoopDispatchError',
        message: 'agent hook failed after addMessage',
        messageTaken: true,
      });

      expect(sidecarRequestMock).not.toHaveBeenCalled();
    });

    it('records internal ownership before an external acceptance callback can throw', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      getSidecarStatusMock.mockReturnValue('stopped');
      runAgentLoopMock.mockImplementationOnce(async (
        _conversationId,
        _message,
        options: { onMessageTaken?: () => void },
      ) => {
        options.onMessageTaken?.();
        return { reason: 'completed' };
      });

      await expect(runAgentLoopDispatched('conv-1', 'hello', {
        onMessageTaken: () => { throw new Error('acceptance observer failed'); },
      })).rejects.toMatchObject({
        name: 'AgentLoopDispatchError',
        message: 'acceptance observer failed',
        messageTaken: true,
      });

      expect(sidecarRequestMock).not.toHaveBeenCalled();
    });

    it('dispatches agent.run when the sidecar is running and returns the sidecar result', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      const result = await runAgentLoopDispatched('conv-1', 'hello');

      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(sidecarRequestMock).toHaveBeenCalledTimes(1);
      const [method, params, timeoutMs] = sidecarRequestMock.mock.calls[0];
      expect(method).toBe('agent.run');
      expect(timeoutMs).toBe(0);
      const p = params as { runId: string; conversationId: string; userMessage: string; resolvedCreds: unknown; toolList: unknown[] };
      expect(typeof p.runId).toBe('string');
      expect(p.conversationId).toBe('conv-1');
      expect(p.userMessage).toBe('hello');
      expect(p.resolvedCreds).toEqual({ apiKey: 'sk-1', baseUrl: undefined, forceOpenAiCompatible: false });
      expect(p.toolList).toEqual([{ name: 'read_file', description: 'reads a file', inputSchema: { type: 'object', properties: {} } }]);
      expect(result).toEqual({ reason: 'completed' });
      const runId = (params as { runId: string }).runId;
      expect(endComputerUseTaskMock).toHaveBeenCalledOnce();
      expect(endComputerUseTaskMock).toHaveBeenCalledWith('conv-1', runId);
    });

    it('keeps imContext on both wire params and the installed shell LoopContext', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const imContext = { platform: 'dchat' as const, workspacePath: '/im/workspace' };
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await runAgentLoopDispatched('conv-1', 'hello', { imContext });

      const params = sidecarRequestMock.mock.calls[0][1] as {
        options: { imContext?: unknown };
      };
      expect(params.options.imContext).toBe(imContext);
      const installedContext = setLoopContextMock.mock.calls.at(-1)?.[1] as {
        imContext?: unknown;
      };
      expect(installedContext.imContext).toBe(imContext);
    });

    it('does not let shell-side Computer Use cleanup failure replace the settled run result', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
      endComputerUseTaskMock.mockRejectedValueOnce(new Error('cleanup transport closed'));

      await expect(runAgentLoopDispatched('conv-1', 'hello')).resolves.toEqual({ reason: 'completed' });

      expect(traceRuntimeEventMock).toHaveBeenCalledWith(
        'renderer.computer_use_task_cleanup',
        expect.objectContaining({
          conversationId: 'conv-1',
          stage: 'run_finally',
          outcome: 'error',
        }),
      );
    });

    it('starts queued user follow-ups FIFO as independent runs with fresh loopIds', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
      dequeueNextUserInputMock
        .mockReturnValueOnce({ id: 'q1', text: 'first follow-up', timestamp: 1 })
        .mockReturnValueOnce({ id: 'q2', text: 'second follow-up', timestamp: 2 })
        .mockReturnValue(undefined);

      const result = await runAgentLoopDispatched('conv-1', 'original task');

      expect(result).toEqual({ reason: 'completed' });
      expect(sidecarRequestMock).toHaveBeenCalledTimes(3);
      const payloads = sidecarRequestMock.mock.calls.map((call) => call[1] as {
        runId: string;
        conversationId: string;
        userMessage: string;
      });
      expect(payloads.map((payload) => payload.userMessage)).toEqual([
        'original task',
        'first follow-up',
        'second follow-up',
      ]);
      expect(new Set(payloads.map((payload) => payload.runId)).size).toBe(3);
      expect(chatStoreAddMessageMock.mock.calls.map((call) => call[1])).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ content: 'original task', loopId: payloads[0].runId }),
          expect.objectContaining({ content: 'first follow-up', loopId: payloads[1].runId }),
          expect.objectContaining({ content: 'second follow-up', loopId: payloads[2].runId }),
        ]),
      );
    });

    it('does not let a queued pre-accept rejection restore the original accepted send', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      getSidecarStatusMock
        .mockReturnValueOnce('running')
        .mockReturnValueOnce('stopped');
      sidecarRequestMock.mockResolvedValueOnce({ reason: 'completed' });
      runAgentLoopMock.mockRejectedValueOnce(new Error('queued run failed before ownership'));
      dequeueNextUserInputMock
        .mockReturnValueOnce({ id: 'q1', text: 'queued follow-up', timestamp: 1 })
        .mockReturnValueOnce(undefined);

      await expect(runAgentLoopDispatched('conv-1', 'original')).rejects.toMatchObject({
        name: 'AgentLoopDispatchError',
        message: 'queued run failed before ownership',
        messageTaken: true,
      });

      expect(sidecarRequestMock).toHaveBeenCalledTimes(1);
      expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
      expect(restoreDequeuedUserInputMock).toHaveBeenCalledWith(
        'conv-1',
        { id: 'q1', text: 'queued follow-up', timestamp: 1 },
      );
    });

    it('requeues a handed-off item when dispatch resolves without accepting it', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      getSidecarStatusMock
        .mockReturnValueOnce('running')
        .mockReturnValueOnce('stopped');
      sidecarRequestMock.mockResolvedValueOnce({ reason: 'completed' });
      runAgentLoopMock.mockResolvedValueOnce({
        reason: 'error',
        error: 'conversation became busy',
        messageTaken: false,
      });
      dequeueNextUserInputMock
        .mockReturnValueOnce({ id: 'q1', text: 'queued follow-up', timestamp: 1 })
        .mockReturnValueOnce(undefined);

      await expect(runAgentLoopDispatched('conv-1', 'original')).resolves.toEqual({
        reason: 'completed',
      });

      expect(restoreDequeuedUserInputMock).toHaveBeenCalledWith(
        'conv-1',
        { id: 'q1', text: 'queued follow-up', timestamp: 1 },
      );
    });

    it('does not requeue a taken handoff and pauses the remaining queue after rejection', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      getSidecarStatusMock
        .mockReturnValueOnce('running')
        .mockReturnValueOnce('stopped');
      sidecarRequestMock.mockResolvedValueOnce({ reason: 'completed' });
      runAgentLoopMock.mockImplementationOnce(async (
        _conversationId,
        _message,
        options: { onMessageTaken?: () => void },
      ) => {
        options.onMessageTaken?.();
        throw new Error('local terminal persistence failed');
      });
      dequeueNextUserInputMock
        .mockReturnValueOnce({ id: 'q1', text: 'queued follow-up', timestamp: 1 })
        .mockReturnValueOnce(undefined);
      getQueuedInputsMock.mockReturnValue([
        { id: 'q2', text: 'remaining follow-up', timestamp: 2 },
      ]);

      await expect(runAgentLoopDispatched('conv-1', 'original')).rejects.toMatchObject({
        name: 'AgentLoopDispatchError',
        message: 'local terminal persistence failed',
        messageTaken: true,
      });

      expect(restoreDequeuedUserInputMock).not.toHaveBeenCalled();
      expect(pauseUserInputQueueMock).toHaveBeenCalledWith('conv-1');
    });

    it('does not claim ownership when post-result queue inspection fails after an entry rejection', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      getSidecarStatusMock.mockReturnValue('stopped');
      runAgentLoopMock.mockResolvedValueOnce({
        reason: 'error',
        error: 'conversation busy',
        messageTaken: false,
      });
      const queueError = new Error('queue snapshot failed');
      getQueuedInputsMock.mockImplementationOnce(() => { throw queueError; });

      await expect(runAgentLoopDispatched('conv-1', 'original')).rejects.toBe(queueError);
    });

    it('does not let a desktop queued follow-up inherit the unattended run authority owner', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
      dequeueNextUserInputMock
        .mockReturnValueOnce({ id: 'q1', text: 'follow-up', timestamp: 1 })
        .mockReturnValue(undefined);
      const ceiling = { version: 1, source: 'trigger', capability: 'safe_tools' };

      await runAgentLoopDispatched('conv-1', 'original', {
        images: [{ id: 'image-1', data: 'data', mediaType: 'image/png' }],
        authorizationScopeId: 'scope-run',
        runPermissionCeiling: ceiling as never,
      });

      const payloads = sidecarRequestMock.mock.calls.map((call) => call[1] as {
        options: { images?: unknown[]; authorizationScopeId?: string; runPermissionCeiling?: unknown };
      });
      expect(payloads).toHaveLength(2);
      expect(payloads[0].options.images).toBeUndefined();
      expect(payloads[1].options.images).toBeUndefined();
      expect(payloads.map((payload) => payload.options.authorizationScopeId)).toEqual(['scope-run', undefined]);
      expect(payloads.map((payload) => payload.options.runPermissionCeiling)).toEqual([ceiling, undefined]);
    });

    it('precomputes executable skills through a trusted shell approval bridge', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
      const ceiling = { version: 1, source: 'trigger', capability: 'full' };

      await runAgentLoopDispatched('conv-1', 'run the skill', {
        authorizationScopeId: 'scope-real',
        runPermissionCeiling: ceiling as never,
      });

      const precomputeContext = precomputeOrchestrationMock.mock.calls[0][5] as {
        abortSignal?: AbortSignal;
        skillCommandApproval?: (request: unknown) => Promise<unknown>;
      };
      expect(precomputeContext.abortSignal).toBe(precomputeOrchestrationMock.mock.calls[0][4]);
      expect(precomputeContext.skillCommandApproval).toEqual(expect.any(Function));
      await precomputeContext.skillCommandApproval?.({
        toolName: 'run_command',
        input: { command: 'git status', cwd: '/trusted/skill' },
        context: {
          authorizationScopeId: 'scope-forged',
          runPermissionCeiling: { version: 1, source: 'trigger', capability: 'read_tools' },
        },
      });

      expect(checkToolApprovalMock.mock.calls.at(-1)?.[2]).toEqual(expect.objectContaining({
        conversationId: 'conv-1',
        authorizationScopeId: 'scope-real',
        abortSignal: precomputeContext.abortSignal,
        runPermissionCeiling: ceiling,
      }));
    });

    it('precomputes trigger and scheduled conversations as background without an explicit scope', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
      getConversationMock.mockReturnValue({
        id: 'conv-1',
        title: 't',
        messages: [],
        status: 'idle',
        triggerId: 'trigger-1',
      });

      await runAgentLoopDispatched('conv-1', 'run trigger');

      expect(precomputeOrchestrationMock.mock.calls[0][5]).toEqual(expect.objectContaining({
        interactionMode: 'background',
      }));
    });

    it('does not fan out the remaining queue after a handed-off run fails', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock
        .mockResolvedValueOnce({ reason: 'completed' })
        .mockResolvedValueOnce({ reason: 'error', error: 'provider unavailable', messageTaken: true });
      dequeueNextUserInputMock
        .mockReturnValueOnce({ id: 'q1', text: 'first follow-up', timestamp: 1 })
        .mockReturnValueOnce({ id: 'q2', text: 'must remain queued', timestamp: 2 });
      getQueuedInputsMock.mockReturnValue([
        { id: 'q2', text: 'must remain queued', timestamp: 2 },
      ]);

      await expect(runAgentLoopDispatched('conv-1', 'original task'))
        .resolves.toEqual({ reason: 'completed' });

      expect(sidecarRequestMock).toHaveBeenCalledTimes(2);
      expect(dequeueNextUserInputMock).toHaveBeenCalledTimes(1);
      expect(pauseUserInputQueueMock).toHaveBeenCalledWith('conv-1');
    });

    it('preserves upstream details from an older sidecar raw RPC result', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({
        reason: 'error',
        error: 'HTTP 403 · content_policy',
        messageTaken: true,
        upstream: upstreamErrorDetails,
      });

      await expect(runAgentLoopDispatched('conv-1', 'hello')).resolves.toEqual({
        reason: 'error',
        error: 'HTTP 403 · content_policy',
        upstream: upstreamErrorDetails,
        messageTaken: true,
      });
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenCalledWith(
        'conv-1',
        expect.any(String),
        {
          state: 'failed',
          error: 'HTTP 403 · content_policy',
          errorDetails: upstreamErrorDetails,
        },
      );
      expect(loggerWarnMock).toHaveBeenCalledWith(
        'agent loop reported a failed result',
        expect.objectContaining({
          resultSource: 'raw-rpc',
          status: 403,
          error_type: upstreamErrorDetails.error_type,
          traceId: upstreamErrorDetails.traceId,
          providerSummary: upstreamErrorDetails.summary,
        }),
      );
    });

    it('sanitizes a baseline sidecar raw RPC JSON error before store and return', async () => {
      const legacyRaw = '{"private":"legacy provider body"}';
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({
        reason: 'error',
        error: legacyRaw,
        messageTaken: true,
      });

      await expect(runAgentLoopDispatched('conv-1', 'hello')).resolves.toEqual({
        reason: 'error',
        error: '请求失败但无详情',
        messageTaken: true,
      });
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenCalledWith(
        'conv-1',
        expect.any(String),
        { state: 'failed', error: '请求失败但无详情' },
      );
      expect(JSON.stringify(chatStoreUpdateUserMessageRunMock.mock.calls)).not.toContain(legacyRaw);
    });

    it('rejects a completed raw RPC result carrying failure details', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({
        reason: 'completed',
        error: 'must not survive',
        upstream: upstreamErrorDetails,
      });

      const result = await runAgentLoopDispatched('conv-1', 'hello');

      // #549: a response the shell cannot trust is a visible failure, never a
      // silent renderer-side rerun — but its provider details still never
      // reach the store.
      expect(result.reason).toBe('error');
      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(JSON.stringify(chatStoreUpdateUserMessageRunMock.mock.calls)).not.toContain('must not survive');
      expect(JSON.stringify(chatStoreUpdateUserMessageRunMock.mock.calls)).not.toContain(upstreamErrorDetails.traceId);
    });

    it('pushes the current settings to the sidecar before agent.start goes out', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
      notifySidecar.mockClear();

      await runAgentLoopDispatched('conv-1', 'hello');

      expect(agentStartRequestMock).toHaveBeenCalledTimes(1);
      const settingsPushOrders = notifySidecar.mock.calls
        .map((call, index) => ({ method: call[0], order: notifySidecar.mock.invocationCallOrder[index] }))
        .filter((call) => call.method === 'state.settings')
        .map((call) => call.order);
      expect(settingsPushOrders.length).toBeGreaterThan(0);
      expect(Math.min(...settingsPushOrders))
        .toBeLessThan(agentStartRequestMock.mock.invocationCallOrder[0]);
    });

    it('writes a goal round\'s opening message as an internal row carrying the round', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
      const goalRound = { goalId: 'g1', revision: 3, round: 2 };

      await runAgentLoopDispatched('conv-1', '<goal_round/>', { requireNewRun: true, initiatedBy: 'user', goalRound });

      expect(chatStoreAddMessageMock).toHaveBeenCalledWith('conv-1', expect.objectContaining({
        role: 'user',
        content: '<goal_round/>',
        isSystem: true,
        goalRound,
      }));
    });

    it('keeps an ordinary user message visible (no goal-round metadata)', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await runAgentLoopDispatched('conv-1', 'hello');

      const row = chatStoreAddMessageMock.mock.calls[0][1] as Record<string, unknown>;
      expect(row.isSystem).toBeUndefined();
      expect(row.goalRound).toBeUndefined();
    });

    it('persists the user message before the bounded start handshake', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await runAgentLoopDispatched('conv-1', 'hello');

      expect(chatStoreAddMessageMock).toHaveBeenCalledWith('conv-1', expect.objectContaining({
        role: 'user',
        content: 'hello',
        runState: 'pending',
        runId: expect.any(String),
        clientMessageId: expect.any(String),
      }));
      expect(chatStoreAddMessageMock.mock.invocationCallOrder[0])
        .toBeLessThan(agentStartRequestMock.mock.invocationCallOrder[0]);
      expect(waitForConversationPersistenceMock).toHaveBeenCalledWith('conv-1');
      const startParams = agentStartRequestMock.mock.calls[0][0] as {
        runId: string;
        clientMessageId: string;
        payloadDigest: string;
        options: { prePersistedUserMessageId?: string };
      };
      expect(startParams.clientMessageId).toBe(`msg-${startParams.runId}`);
      expect(startParams.payloadDigest).toMatch(/^rrp1-/);
      expect(startParams.options.prePersistedUserMessageId).toBe(startParams.clientMessageId);
    });

    it('agent.start params carry no start hold', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const { holdConversationStarts } = await import('./conversationStartHold');
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
      const hold = holdConversationStarts('conv-1');
      expect(hold).not.toBeNull();

      await runAgentLoopDispatched('conv-1', 'hello', { startHold: hold! });

      expect(agentStartRequestMock).toHaveBeenCalledTimes(1);
      const params = agentStartRequestMock.mock.calls[0][0];
      expect(JSON.stringify(params)).not.toContain('startHold');
    });

    it('keeps image and PDF base64 off both agent.start and agent.run wire payloads', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
      const imageData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      const pdfData = 'JVBERi0x';
      const userContent = [
        { type: 'text', text: 'see attached' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageData } },
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfData } },
      ];
      buildUserMessageContentMock.mockResolvedValue(userContent);
      chatStoreAddMessageMock.mockImplementation((_convId, message) => {
        getConversationMock.mockReturnValue({
          id: 'conv-1',
          title: 't',
          status: 'running',
          messages: [{ ...message, content: userContent }],
        });
      });

      await runAgentLoopDispatched('conv-1', 'see attached', {
        images: [{ id: 'image-1', data: imageData, mediaType: 'image/png' }],
      });

      const startPayload = JSON.stringify(agentStartRequestMock.mock.calls[0][0]);
      const runPayload = JSON.stringify(sidecarRequestMock.mock.calls.find((call) => call[0] === 'agent.run')?.[1]);
      expect(startPayload).not.toContain(imageData);
      expect(startPayload).not.toContain(pdfData);
      expect(runPayload).not.toContain(imageData);
      expect(runPayload).not.toContain(pdfData);
      expect(runPayload).toContain('delegated_media_ref');
    });

    it('does not start or fall back when the durable user-message append fails', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      waitForConversationPersistenceMock
        .mockRejectedValueOnce(new Error('disk unavailable'))
        .mockRejectedValueOnce(new Error('disk unavailable'));

      await expect(runAgentLoopDispatched('conv-1', 'hello')).resolves.toEqual({
        reason: 'error',
        error: '消息未能写入磁盘，阿布没有启动任务。请检查磁盘权限后重试。',
        messageTaken: true,
      });

      expect(agentStartRequestMock).not.toHaveBeenCalled();
      expect(sidecarRequestMock).not.toHaveBeenCalled();
      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(markRuntimeRunStageMock).not.toHaveBeenCalledWith(expect.any(String), 'local_message_persisted');
      expect(traceRuntimeEventMock).toHaveBeenCalledWith(
        'renderer.local_message_persist_failed',
        expect.objectContaining({ stage: 'local_message_persist_failed' }),
      );
    });

    it('recovers a lost start ACK from run.getState without replaying execution', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      agentStartRequestMock.mockRejectedValueOnce(new Error('ACK lost'));
      runGetStateRequestMock.mockImplementationOnce((params: { runId: string }) => Promise.resolve({
        version: 1,
        runId: params.runId,
        state: 'running',
      }));
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await expect(runAgentLoopDispatched('conv-1', 'hello')).resolves.toEqual({ reason: 'completed' });
      expect(agentStartRequestMock).toHaveBeenCalledTimes(1);
      expect(runGetStateRequestMock).toHaveBeenCalledTimes(1);
      expect(sidecarRequestMock).toHaveBeenCalledTimes(1);
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenCalledWith(
        'conv-1',
        expect.any(String),
        expect.objectContaining({ state: 'running' }),
      );
    });

    it('replays agent.start once with identical ids when state is not found', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      agentStartRequestMock
        .mockRejectedValueOnce(new Error('ACK lost'))
        .mockImplementationOnce((params: { runId: string; clientMessageId: string }) => Promise.resolve({
          version: 1,
          runId: params.runId,
          clientMessageId: params.clientMessageId,
          acceptedAt: 2,
          state: 'accepted',
          replay: false,
        }));
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await runAgentLoopDispatched('conv-1', 'hello');

      expect(agentStartRequestMock).toHaveBeenCalledTimes(2);
      const first = agentStartRequestMock.mock.calls[0][0] as { runId: string; clientMessageId: string; payloadDigest: string };
      const second = agentStartRequestMock.mock.calls[1][0] as typeof first;
      expect(second).toMatchObject(first);
    });

    it('reattaches to an accepted running sidecar run after the execution RPC transport closes', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockRejectedValueOnce(new Error('execution response transport closed'));
      runGetStateRequestMock.mockImplementationOnce((params: { runId: string }) => Promise.resolve({
        version: 1,
        runId: params.runId,
        state: 'running',
      }));

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      for (let i = 0; i < 20 && runGetStateRequestMock.mock.calls.length === 0; i++) await Promise.resolve();
      handlerFor(onSidecarNotification, 'agent.terminal')({
        version: 1,
        runId,
        state: 'completed',
        result: { reason: 'completed' },
      });

      await expect(running).resolves.toEqual({ reason: 'completed' });
      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(sidecarRequestMock).toHaveBeenCalledTimes(1);
    });

    it('settles a scoped accepted run after bounded unavailable recovery without replaying it locally', async () => {
      vi.useFakeTimers();
      const { runAgentLoopDispatched, __getActiveRunSessionCount } = await importFresh();
      getSidecarStatusMock
        .mockReturnValueOnce('running')
        .mockReturnValue('stopped');
      sidecarRequestMock.mockRejectedValueOnce(new Error('sidecar transport closed'));

      const running = runAgentLoopDispatched('conv-1', 'scoped work', {
        authorizationScopeId: 'scope-im',
      });
      const recoveryDeadline = new Promise<'deadline'>((resolve) => {
        setTimeout(() => resolve('deadline'), 25_000);
      });
      await waitForCall(sidecarRequestMock);
      await vi.advanceTimersByTimeAsync(30_000);

      await expect(Promise.race([running, recoveryDeadline])).resolves.toEqual({
        reason: 'error',
        error: 'Sidecar run state remained unavailable during reattach',
        stopReason: 'sidecar_unavailable',
        messageTaken: true,
      });
      expect(agentStartRequestMock).toHaveBeenCalledTimes(1);
      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(chatDeltaAppendTextMock).toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining('无法确认原任务是否仍在执行'),
      );
      expect(chatDeltaAppendTextMock).not.toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining('Sidecar run state remained unavailable'),
      );
      expect(__getActiveRunSessionCount()).toBe(0);
      expect(endComputerUseTaskMock).toHaveBeenCalledOnce();
      expect(endComputerUseTaskMock).toHaveBeenCalledWith('conv-1', expect.any(String));
    });

    it('replays execution once after a pre-commit sidecar restart reports not_found', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock
        .mockRejectedValueOnce(new Error('sidecar restarted'))
        .mockResolvedValueOnce({ reason: 'completed' });

      await expect(runAgentLoopDispatched('conv-1', 'hello')).resolves.toEqual({ reason: 'completed' });

      expect(sidecarRequestMock.mock.calls.filter((call) => call[0] === 'agent.run')).toHaveLength(2);
      expect(agentStartRequestMock).toHaveBeenCalledTimes(2);
      const starts = agentStartRequestMock.mock.calls.map((call) => call[0] as {
        runId: string;
        clientMessageId: string;
        payloadDigest: string;
      });
      expect(starts[1]).toMatchObject(starts[0]);
      expect(runAgentLoopMock).not.toHaveBeenCalled();
    });

    it('preserves upstream details from the raw result of a replayed execution', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock
        .mockRejectedValueOnce(new Error('sidecar restarted'))
        .mockResolvedValueOnce({
          reason: 'error',
          error: 'HTTP 403 · content_policy',
          messageTaken: true,
          upstream: upstreamErrorDetails,
        });

      await expect(runAgentLoopDispatched('conv-1', 'hello')).resolves.toEqual({
        reason: 'error',
        error: 'HTTP 403 · content_policy',
        upstream: upstreamErrorDetails,
        messageTaken: true,
      });
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenCalledWith(
        'conv-1',
        expect.any(String),
        {
          state: 'failed',
          error: 'HTTP 403 · content_policy',
          errorDetails: upstreamErrorDetails,
        },
      );
      expect(sidecarRequestMock.mock.calls.filter((call) => call[0] === 'agent.run')).toHaveLength(2);
      expect(loggerWarnMock).toHaveBeenCalledWith(
        'agent loop reported a failed result',
        expect.objectContaining({
          resultSource: 'replay-rpc',
          status: 403,
          error_type: upstreamErrorDetails.error_type,
          traceId: upstreamErrorDetails.traceId,
          providerSummary: upstreamErrorDetails.summary,
        }),
      );
    });

    it('uses a cached terminal returned by run.getState and never replays work', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockRejectedValueOnce(new Error('response lost'));
      runGetStateRequestMock.mockImplementationOnce((params: { runId: string }) => Promise.resolve({
        version: 1,
        runId: params.runId,
        state: 'terminal',
        terminal: {
          version: 1,
          runId: params.runId,
          state: 'completed',
          result: { reason: 'completed' },
        },
      }));

      await expect(runAgentLoopDispatched('conv-1', 'hello')).resolves.toEqual({ reason: 'completed' });
      expect(sidecarRequestMock).toHaveBeenCalledTimes(1);
      expect(agentStartRequestMock).toHaveBeenCalledTimes(1);
      expect(runAgentLoopMock).not.toHaveBeenCalled();
    });

    it.each(['suspended', 'stoppedForHandoff'] as const)('persists the %s sidecar terminal on the user message', async reason => {
      const { runAgentLoopDispatched } = await importFresh();
      const host = await import('../../../sidecar/src/agentLoopHost');
      const rpc = await import('../../../sidecar/src/rpcClient');
      const { useChatStore, waitForConversationPersistence } = await vi.importActual<typeof import('../../stores/chatStore')>('../../stores/chatStore');
      const storage = await import('../session/conversationStorage');
      const append = vi.spyOn(storage, 'appendMessage').mockResolvedValue(undefined);
      const replace = vi.spyOn(storage, 'replaceMessageByIdStrict').mockResolvedValue(undefined);
      waitForConversationPersistenceMock.mockImplementation(waitForConversationPersistence);
      useChatStore.setState({ conversations: { 'conv-1': {
        id: 'conv-1', title: 'Task', messages: [], status: 'idle', createdAt: 1, updatedAt: 1,
      } } });
      chatStoreAddMessageMock.mockImplementation(useChatStore.getState().addMessage);
      chatStoreUpdateUserMessageRunMock.mockImplementation(useChatStore.getState().updateUserMessageRun);
      const send = vi.spyOn(rpc, 'sendNotification').mockImplementation((method, value) => {
        handlerFor(onSidecarNotification, method)(value);
      });
      agentStartRequestMock.mockImplementationOnce(async params => await host.handleAgentStart(params));
      let hostResponse: Promise<unknown> | undefined;
      sidecarRequestMock.mockImplementationOnce((_method, params) => {
        hostResponse = host.handleAgentRun(params);
        return hostResponse;
      });
      runAgentLoopMock.mockResolvedValueOnce({ reason });
      const result = await runAgentLoopDispatched('conv-1', 'hello');
      await expect(hostResponse).resolves.toEqual({ reason });
      expect(result).toEqual({ reason });
      expect(send).toHaveBeenCalledWith('agent.terminal', expect.objectContaining({ state: reason }));
      const stage = reason === 'suspended' ? 'suspended' : 'stopped_for_handoff';
      expect(traceRuntimeEventMock).toHaveBeenCalledWith('renderer.agent_run_' + stage, expect.objectContaining({ stage, outcome: reason }));
      const message = useChatStore.getState().conversations['conv-1'].messages[0];
      expect(message).toMatchObject({ role: 'user', runState: reason });
      expect(message.runEndedAt !== undefined).toBe(reason === 'stoppedForHandoff');
      expect(replace).toHaveBeenCalledWith('conv-1', expect.objectContaining({ id: message.id, runState: reason }));
      replace.mockRestore();
      append.mockRestore();
      send.mockRestore();
    });

    it.each(['suspended', 'stoppedForHandoff'] as const)('preserves %s across raw and replayed RPC responses', async reason => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValueOnce({ reason })
        .mockRejectedValueOnce(new Error('response lost')).mockResolvedValueOnce({ reason });
      for (const message of ['raw', 'replay']) {
        await expect(runAgentLoopDispatched('conv-1', message)).resolves.toEqual({ reason });
        expect(chatStoreUpdateUserMessageRunMock).toHaveBeenLastCalledWith('conv-1', expect.any(String), { state: reason });
      }
      expect(sidecarRequestMock).toHaveBeenCalledTimes(3);
    });

    it.each(['suspended', 'stoppedForHandoff'] as const)('preserves %s on an in-process user message', async reason => {
      const { runAgentLoopDispatched } = await importFresh();
      getSidecarStatusMock.mockReturnValue('stopped');
      runAgentLoopMock.mockImplementationOnce(async (_id, _message, options) => {
        options.onMessageTaken('local-user');
        return { reason };
      });
      await expect(runAgentLoopDispatched('conv-1', 'hello')).resolves.toEqual({ reason });
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenLastCalledWith('conv-1', 'local-user', { state: reason });
    });

    it('settles from agent.terminal when the RPC response is lost, without surfacing an error or rerunning', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      let runSignal: AbortSignal | undefined;
      sidecarRequestMock.mockImplementation((_method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => {
        runSignal = signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const terminalHandler = handlerFor(onSidecarNotification, 'agent.terminal');
      terminalHandler({ version: 1, runId, state: 'completed', result: { reason: 'completed' } });

      await expect(running).resolves.toEqual({ reason: 'completed' });
      expect(runSignal?.aborted).toBe(true);
      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(chatDeltaAppendTextMock).not.toHaveBeenCalledWith('conv-1', expect.stringContaining('Error'));
    });

    it('keeps the first completed terminal when Stop races with renderer cleanup', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const shellController = new AbortController();
      getAbortControllerMock.mockReturnValue(shellController);
      sidecarRequestMock.mockImplementation((_method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => (
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
      ));

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const terminalHandler = handlerFor(onSidecarNotification, 'agent.terminal');
      terminalHandler({ version: 1, runId, state: 'completed', result: { reason: 'completed' } });
      shellController.abort();

      await expect(running).resolves.toEqual({ reason: 'completed' });
      expect(sidecarRequestMock).not.toHaveBeenCalledWith('agent.abort', expect.anything(), expect.anything());
      expect(chatDeltaCancelStreamingMock).not.toHaveBeenCalled();
    });

    describe('closeRunningRunsForExit', () => {
      it('marks a running turn as closed on, once, and lets its terminal state through afterwards', async () => {
        const { runAgentLoopDispatched, closeRunningRunsForExit } = await importFresh();
        sidecarRequestMock.mockImplementation((_method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => (
          new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          })
        ));
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
        chatStoreUpdateUserMessageRunMock.mockClear();

        closeRunningRunsForExit();
        closeRunningRunsForExit();
        expect(chatStoreUpdateUserMessageRunMock.mock.calls).toEqual([
          ['conv-1', expect.any(String), { state: 'interrupted', interruptCause: 'app_exit' }],
        ]);

        // The first frame arrives after the mark: it applies, and reports no active state.
        handlerFor(onSidecarNotification, 'agent.delta')({
          runId,
          frames: [{ p: 'chat', m: 'appendText', a: ['conv-1', 'late'] }],
        });
        await vi.waitFor(() => expect(applyDeltaFramesMock).toHaveBeenCalled());
        expect(chatStoreUpdateUserMessageRunMock).toHaveBeenCalledTimes(1);

        handlerFor(onSidecarNotification, 'agent.terminal')({
          version: 1, runId, state: 'completed', result: { reason: 'completed' },
        });
        await running;
        expect(chatStoreUpdateUserMessageRunMock.mock.calls.at(-1)).toEqual(
          ['conv-1', expect.any(String), { state: 'completed' }],
        );
      });

      it('touches no run that has reached its terminal', async () => {
        const { runAgentLoopDispatched, closeRunningRunsForExit } = await importFresh();
        sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
        await runAgentLoopDispatched('conv-1', 'hello');
        chatStoreUpdateUserMessageRunMock.mockClear();

        closeRunningRunsForExit();

        expect(chatStoreUpdateUserMessageRunMock).not.toHaveBeenCalled();
      });
    });

    describe('the status the loop ended on', () => {
      const pendingRun = () => {
        sidecarRequestMock.mockImplementation((_method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => (
          new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          })
        ));
      };
      const endedFrames = (status: string) => [
        { p: 'chat', m: 'finishStreaming', a: ['conv-1', 'a1'] },
        { p: 'chat', m: 'setConversationStatus', a: ['conv-1', status] },
      ];

      it.each([
        ['a workspace selected mid-run', { workspacePath: '/selected' }, '/selected'],
        ['confirmed global memory', { workspacePath: null }, null],
        ['an unconfirmed workspace', {}, undefined],
        ['a blank workspace', { workspacePath: ' ' }, undefined],
        ['a missing conversation', undefined, undefined],
      ] as const)('handles extraction for %s using the session conversation', async (_, current, expected) => {
        const { runAgentLoopDispatched } = await importFresh();
        const extraction = vi.spyOn(await import('../memdir/extractor'), 'extractMemoriesFromConversation');
        pendingRun();
        getConversationMock.mockReturnValue({ id: 'conv-1', workspacePath: null, messages: [], status: 'idle' });
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const { runId } = sidecarRequestMock.mock.calls[0][1];
        getConversationMock.mockImplementation((id: string) => current && id === 'conv-1'
          ? { id, ...current, messages: [], status: 'running' } : undefined);
        try {
          await handlerFor(onSidecarRequest, 'native.invoke')({ runId, cmd: 'memory_extract' });
          handlerFor(onSidecarNotification, 'agent.terminal')({
            version: 1, runId, state: 'completed', result: { reason: 'completed' },
          });
          await running;
          if (expected === undefined) expect(extraction).not.toHaveBeenCalled();
          else expect(extraction).toHaveBeenCalledExactlyOnceWith('conv-1', expected);
        } finally {
          await extraction.mock.results[0]?.value;
          extraction.mockRestore();
        }
      });

      it('skips pending extraction when exit begins during the last message write', async () => {
        const { runAgentLoopDispatched, closeRunningRunsForExit, acquireAgentDispatchBarrier } = await importFresh();
        const extraction = vi.spyOn(await import('../memdir/extractor'), 'extractMemoriesFromConversation');
        pendingRun();
        getConversationMock.mockReturnValue({ id: 'conv-1', workspacePath: null, messages: [], status: 'idle' });
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const { runId } = sidecarRequestMock.mock.calls[0][1];
        const writing = deferred<void>();
        const saved = deferred<void>();
        waitForConversationPersistenceMock.mockImplementationOnce(async () => {
          writing.resolve();
          await saved.promise;
        });
        handlerFor(onSidecarNotification, 'agent.delta')({ runId, frames: endedFrames('completed') });
        await handlerFor(onSidecarRequest, 'native.invoke')({ runId, cmd: 'memory_extract' });
        handlerFor(onSidecarNotification, 'agent.terminal')({
          version: 1, runId, state: 'completed', result: { reason: 'completed' },
        });
        await writing.promise;
        closeRunningRunsForExit();
        const barrier = acquireAgentDispatchBarrier();
        try {
          saved.resolve();
          await barrier.wait();
          await running;
          expect(extraction).not.toHaveBeenCalled();
        } finally {
          extraction.mockRestore();
          barrier.release();
        }
      });

      it('reads the last assistant message only after the final frame and its write complete', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const saved: string[] = [];
        const reads: string[][] = [];
        const load = vi.spyOn(await import('../session/conversationStorage'), 'loadMessages')
          .mockImplementation(async () => {
            reads.push([...saved]);
            return saved.map(content => ({ id: 'a1', role: 'assistant', timestamp: 1, content }));
          });
        const extraction = vi.spyOn(await import('../memdir/extractor'), 'extractMemoriesFromConversation');
        pendingRun();
        getConversationMock.mockReturnValue({ id: 'conv-1', workspacePath: null, messages: [], status: 'idle' });
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const { runId } = sidecarRequestMock.mock.calls[0][1];
        const frame = deferred<void>();
        const write = deferred<void>();
        const order: string[] = [];
        applyDeltaFramesMock.mockImplementationOnce(async () => { await frame.promise; order.push('frame'); });
        waitForConversationPersistenceMock.mockImplementationOnce(async () => {
          order.push('write');
          await write.promise;
          saved.push('last assistant message');
        });
        handlerFor(onSidecarNotification, 'agent.delta')({ runId, frames: endedFrames('completed') });
        try {
          await handlerFor(onSidecarRequest, 'native.invoke')({ runId, cmd: 'memory_extract' });
          handlerFor(onSidecarNotification, 'agent.terminal')({
            version: 1, runId, state: 'completed', result: { reason: 'completed' },
          });
          frame.resolve();
          await vi.waitFor(() => expect(order).toContain('write'));
          expect(order).toEqual(['frame', 'write']);
          expect.soft(reads).toEqual([]);
          write.resolve();
          await running;
          await extraction.mock.results[0]?.value;
          expect(reads).toEqual([['last assistant message']]);
        } finally {
          frame.resolve();
          write.resolve();
          await running;
          extraction.mockRestore();
          load.mockRestore();
        }
      });

      it('reaches the conversation only after the completed run state is saved', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        pendingRun();
        const order: string[] = [];
        chatDeltaSetConversationStatusMock.mockImplementation((_conv: unknown, status: unknown) => {
          order.push(`status:${String(status)}`);
        });
        let releasePersistence = () => {};
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
        order.length = 0;

        handlerFor(onSidecarNotification, 'agent.delta')({ runId, frames: endedFrames('completed') });
        await vi.waitFor(() => {
          expect(applyDeltaFramesMock).toHaveBeenCalledWith([endedFrames('completed')[0]]);
        });
        expect(order).toEqual([]);

        chatStoreUpdateUserMessageRunMock.mockImplementation((_conv: unknown, _id: unknown, patch: { state: string }) => {
          order.push(`run:${patch.state}`);
          if (patch.state !== 'completed') return;
          waitForConversationPersistenceMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
            releasePersistence = () => {
              order.push('saved');
              resolve();
            };
          }));
        });
        handlerFor(onSidecarNotification, 'agent.terminal')({
          version: 1, runId, state: 'completed', result: { reason: 'completed' },
        });
        await vi.waitFor(() => expect(order).toContain('run:completed'));
        expect(order).not.toContain('status:completed');

        releasePersistence();
        await expect(running).resolves.toEqual({ reason: 'completed' });
        expect(order).toEqual(['run:completed', 'saved', 'status:completed']);
      });

      it('is given once, whichever status the loop ended on', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        pendingRun();
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
        chatDeltaSetConversationStatusMock.mockClear();

        handlerFor(onSidecarNotification, 'agent.delta')({ runId, frames: endedFrames('idle') });
        handlerFor(onSidecarNotification, 'agent.terminal')({
          version: 1, runId, state: 'completed', result: { reason: 'awaiting_user' },
        });

        await running;
        expect(chatDeltaSetConversationStatusMock.mock.calls).toEqual([['conv-1', 'idle']]);
      });

      it('is dropped when the loop goes on running', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        pendingRun();
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
        chatDeltaSetConversationStatusMock.mockClear();
        const runningFrame = { p: 'chat', m: 'setConversationStatus', a: ['conv-1', 'running'] };

        handlerFor(onSidecarNotification, 'agent.delta')({ runId, frames: [endedFrames('idle')[1], runningFrame] });
        await vi.waitFor(() => expect(applyDeltaFramesMock).toHaveBeenCalledWith([runningFrame]));
        handlerFor(onSidecarNotification, 'agent.terminal')({
          version: 1, runId, state: 'completed', result: { reason: 'completed' },
        });

        await running;
        expect(chatDeltaSetConversationStatusMock).not.toHaveBeenCalled();
      });

      it('leaves a status frame of another conversation in the batch', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        pendingRun();
        chatState = { conversations: { 'conv-1': {}, 'conv-child': {} }, conversationIndex: {} };
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
        applyDeltaFramesMock.mockClear();

        handlerFor(onSidecarNotification, 'agent.delta')({
          runId,
          frames: [{ p: 'chat', m: 'setConversationStatus', a: ['conv-child', 'completed'] }],
        });
        handlerFor(onSidecarNotification, 'agent.terminal')({
          version: 1, runId, state: 'completed', result: { reason: 'completed' },
        });
        await running;

        const applied = applyDeltaFramesMock.mock.calls.flatMap((call) => call[0] as Array<{ a: unknown[] }>);
        expect(applied.some((frame) => frame.a[0] === 'conv-1')).toBe(false);
      });

      it('gives way to the status of a failed run', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        pendingRun();
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
        chatDeltaSetConversationStatusMock.mockClear();

        handlerFor(onSidecarNotification, 'agent.delta')({ runId, frames: endedFrames('completed') });
        handlerFor(onSidecarNotification, 'agent.terminal')({
          version: 1,
          runId,
          state: 'failed',
          result: { reason: 'error', error: 'boom', messageTaken: true },
          failure: { errorType: 'sidecar_crash', message: 'boom' },
        });

        await expect(running).resolves.toMatchObject({ reason: 'error' });
        expect(chatDeltaSetConversationStatusMock.mock.calls).toEqual([['conv-1', 'error']]);
      });

      it('makes a Stop pressed afterwards a no-op: the turn ends completed', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const shellController = new AbortController();
        getAbortControllerMock.mockReturnValue(shellController);
        pendingRun();
        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(sidecarRequestMock);
        const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
        chatDeltaSetConversationStatusMock.mockClear();

        handlerFor(onSidecarNotification, 'agent.delta')({ runId, frames: endedFrames('completed') });
        shellController.abort();
        handlerFor(onSidecarNotification, 'agent.terminal')({
          version: 1, runId, state: 'completed', result: { reason: 'completed' },
        });

        await expect(running).resolves.toEqual({ reason: 'completed' });
        expect(sidecarRequestMock).not.toHaveBeenCalledWith('agent.abort', expect.anything(), expect.anything());
        expect(chatDeltaCancelStreamingMock).not.toHaveBeenCalled();
        expect(chatDeltaSetConversationStatusMock.mock.calls).toEqual([['conv-1', 'completed']]);
      });
    });

    it('aborts scoped shell controllers after a terminal without sending a late agent.abort', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const shellController = new AbortController();
      getAbortControllerMock.mockReturnValue(shellController);
      sidecarRequestMock.mockImplementation((_method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => (
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
      ));

      const running = runAgentLoopDispatched('conv-1', 'hello', { authorizationScopeId: 'scope-shell' });
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const terminalHandler = handlerFor(onSidecarNotification, 'agent.terminal');
      terminalHandler({ version: 1, runId, state: 'completed', result: { reason: 'completed' } });

      await expect(running).resolves.toEqual({ reason: 'completed' });
      expect(shellController.signal.aborted).toBe(true);
      expect(sidecarRequestMock).not.toHaveBeenCalledWith('agent.abort', expect.anything(), expect.anything());
    });

    it('uses a failed terminal before any delta as authoritative and finalizes the UI exactly once', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockImplementation((_method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => (
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
      ));

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const terminalHandler = handlerFor(onSidecarNotification, 'agent.terminal');
      const failed = {
        version: 1,
        runId,
        state: 'failed',
        result: {
          reason: 'error',
          error: 'provider failed',
          messageTaken: true,
          upstream: {
            status: 403,
            error_type: 'governance.alicloud_content_safety_input_rejected',
            traceId: 'runner-trace-403',
            summary: 'provider rejected the request',
          },
        },
        failure: {
          errorType: 'provider_error',
          message: 'provider failed',
          stack: 'provider stack',
          upstream: {
            status: 403,
            error_type: 'governance.alicloud_content_safety_input_rejected',
            traceId: 'runner-trace-403',
            summary: 'provider rejected the request',
          },
        },
      };
      terminalHandler(failed);
      terminalHandler(failed);

      await expect(running).resolves.toEqual({
        reason: 'error',
        error: 'provider failed',
        messageTaken: true,
        upstream: failed.failure.upstream,
      });
      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(chatDeltaAppendTextMock).toHaveBeenCalledTimes(1);
      expect(chatDeltaAppendTextMock).toHaveBeenCalledWith('conv-1', expect.stringContaining('provider failed'));
      expect(chatDeltaFinishStreamingMock).toHaveBeenCalledTimes(1);
      expect(chatDeltaSetConversationStatusMock).toHaveBeenCalledWith('conv-1', 'error');
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenCalledWith(
        'conv-1',
        expect.any(String),
        {
          state: 'failed',
          error: 'provider failed',
          errorDetails: failed.failure.upstream,
        },
      );
    });

    it('sanitizes a baseline failed terminal JSON error before UI, store, and return', async () => {
      const legacyRaw = '{"private":"legacy terminal provider body"}';
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockImplementation((_method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => (
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
      ));

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      handlerFor(onSidecarNotification, 'agent.terminal')({
        version: 1,
        runId,
        state: 'failed',
        result: { reason: 'error', error: legacyRaw, messageTaken: true },
        failure: { errorType: 'llmerror', message: legacyRaw },
      });

      await expect(running).resolves.toEqual({
        reason: 'error',
        error: '请求失败但无详情',
        messageTaken: true,
      });
      expect(chatDeltaAppendTextMock).toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining('请求失败但无详情'),
      );
      expect(JSON.stringify(chatDeltaAppendTextMock.mock.calls)).not.toContain(legacyRaw);
      expect(JSON.stringify(chatStoreUpdateUserMessageRunMock.mock.calls)).not.toContain(legacyRaw);
    });

    it('skips re-appending the error text when agentLoop already rendered it (errorType: agent_loop_error)', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockImplementation((_method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => (
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
      ));

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const terminalHandler = handlerFor(onSidecarNotification, 'agent.terminal');
      terminalHandler({
        version: 1,
        runId,
        state: 'failed',
        result: { reason: 'error', error: '余额不足或无可用资源包，请充值。', messageTaken: true },
        failure: { errorType: 'agent_loop_error', message: '余额不足或无可用资源包，请充值。' },
      });

      await expect(running).resolves.toEqual({
        reason: 'error',
        error: '余额不足或无可用资源包，请充值。',
        messageTaken: true,
      });
      expect(runAgentLoopMock).not.toHaveBeenCalled();
      // agentLoop's own catch branch already appended the display error inside
      // the sidecar — the shell must not render it a second time.
      expect(chatDeltaAppendTextMock).not.toHaveBeenCalled();
      expect(chatDeltaFinishStreamingMock).toHaveBeenCalledTimes(1);
      expect(chatDeltaSetConversationStatusMock).toHaveBeenCalledWith('conv-1', 'error');
    });

    it('does not settle a failed terminal until its failed lifecycle is durable', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const failurePersistence = deferred<void>();
      waitForConversationPersistenceMock.mockImplementation(() => (
        waitForConversationPersistenceMock.mock.calls.length === 4
          ? failurePersistence.promise
          : Promise.resolve()
      ));
      sidecarRequestMock.mockImplementation((_method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => (
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
      ));

      let settled = false;
      const running = runAgentLoopDispatched('conv-1', 'hello').finally(() => { settled = true; });
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      handlerFor(onSidecarNotification, 'agent.terminal')({
        version: 1,
        runId,
        state: 'failed',
        result: { reason: 'error', error: 'provider failed', messageTaken: true },
        failure: { errorType: 'provider_error', message: 'provider failed' },
      });

      await vi.waitFor(() => expect(waitForConversationPersistenceMock).toHaveBeenCalledTimes(4));
      expect(settled).toBe(false);
      failurePersistence.resolve();
      await expect(running).resolves.toEqual({
        reason: 'error',
        error: 'provider failed',
        messageTaken: true,
      });
    });

    it('records a stall after 30 seconds without a non-empty delta, without changing run behavior', async () => {
      vi.useFakeTimers();
      const { runAgentLoopDispatched } = await importFresh();
      const rpc = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(rpc.promise);

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await vi.advanceTimersByTimeAsync(29_999);
      expect(traceRuntimeEventMock).not.toHaveBeenCalledWith(
        'renderer.agent_run_stalled',
        expect.anything(),
      );
      await vi.advanceTimersByTimeAsync(1);
      expect(traceRuntimeEventMock).toHaveBeenCalledWith(
        'renderer.agent_run_stalled',
        expect.objectContaining({ runId, stage: 'stalled_before_first_delta' }),
      );

      rpc.resolve({ reason: 'completed' });
      await expect(running).resolves.toEqual({ reason: 'completed' });
    });

    it('first delta clears the stall timer and records successful frame application', async () => {
      vi.useFakeTimers();
      const { runAgentLoopDispatched } = await importFresh();
      const rpc = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(rpc.promise);

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const deltaHandler = handlerFor(onSidecarNotification, 'agent.delta');
      await vi.advanceTimersByTimeAsync(10_000);
      deltaHandler({ runId, frames: [{ p: 'chat', m: 'appendText', a: ['conv-1', 'first'] }] });
      await vi.waitFor(() => expect(applyDeltaFramesMock).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(30_000);

      expect(traceRuntimeEventMock).toHaveBeenCalledWith(
        'renderer.agent_delta_received',
        expect.objectContaining({ runId, frameCount: 1 }),
      );
      expect(traceRuntimeEventMock).toHaveBeenCalledWith(
        'renderer.first_frame_applied',
        expect.objectContaining({ runId, frameCount: 1 }),
      );
      expect(traceRuntimeEventMock).not.toHaveBeenCalledWith(
        'renderer.agent_run_stalled',
        expect.anything(),
      );

      rpc.resolve({ reason: 'completed' });
      await expect(running).resolves.toEqual({ reason: 'completed' });
    });

    it('captures root role authority from host orchestration before the sidecar can request tools', async () => {
      const { runAgentLoopDispatched, getRunSession } = await importFresh();
      const rpc = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(rpc.promise);
      precomputeOrchestrationMock.mockResolvedValue({
        route: { type: 'agent', name: 'leader', cleanInput: 'read only', definition: { name: 'leader', tools: ['read_file'] }, team: { teamId: 't', members: [] } },
        systemPromptSections: [],
      });
      const running = runAgentLoopDispatched('conv-1', 'read only');
      await waitForCall(sidecarRequestMock);
      const params = sidecarRequestMock.mock.calls[0][1] as { runId: string; options: Record<string, unknown> };
      expect(getRunSession(params.runId)?.agentToolPolicy).toEqual({ tools: ['read_file'], disallowedTools: undefined, protocolTools: ['report_plan', 'delegate_to_agent', 'run_agent_batch', 'manage_goal', 'present_files'] });
      expect(params.options).not.toHaveProperty('agentToolPolicy');
      await expect(handlerFor(onSidecarRequest, 'approval.check')({ runId: params.runId, toolName: 'write_file', input: {} })).rejects.toThrow(/fixed tool boundary/);
      await expect(handlerFor(onSidecarRequest, 'tool.invoke')({ runId: params.runId, toolName: 'write_file', input: {} })).rejects.toThrow(/fixed tool boundary/);
      rpc.resolve({ reason: 'completed' });
      await running;
    });

    it('serializes the per-run tool whitelist into agent.run options', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await runAgentLoopDispatched('conv-1', 'read only', { allowedTools: ['read_*'] });

      const params = sidecarRequestMock.mock.calls[0][1] as {
        options: { allowedTools?: string[] };
      };
      expect(params.options.allowedTools).toEqual(['read_*']);
    });

    it('serializes the host-owned permission ceiling into agent.run options', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
      const ceiling = { version: 1, source: 'trigger', capability: 'safe_tools' };

      await runAgentLoopDispatched('conv-1', 'bounded work', {
        runPermissionCeiling: ceiling as never,
      });

      const params = sidecarRequestMock.mock.calls[0][1] as {
        options: { runPermissionCeiling?: unknown };
      };
      expect(params.options.runPermissionCeiling).toEqual(ceiling);
    });

    it('keeps the entry provider, model, and credentials atomic when the conversation model changes during persistence', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const p1Model = { providerId: 'p1', modelId: 'model-a' };
      const p2Model = { providerId: 'p2', modelId: 'model-b' };
      getSettingsSnapshotMock.mockReturnValue({
        agentMaxTurns: 200,
        activeModel: p1Model,
        providers: [
          { id: 'p1', name: 'P1', apiFormat: 'anthropic', enabled: true, apiKey: 'p1-key', baseUrl: 'https://p1.test', models: [{ id: 'model-a', name: 'Model A' }] },
          { id: 'p2', name: 'P2', apiFormat: 'openai-compatible', enabled: true, apiKey: 'p2-key', baseUrl: 'https://p2.test', models: [{ id: 'model-b', name: 'Model B' }] },
        ],
      });
      let conversation = { id: 'conv-1', title: 't', messages: [], status: 'idle' } as Record<string, unknown>;
      getConversationMock.mockImplementation(() => conversation);
      let persistenceCount = 0;
      waitForConversationPersistenceMock.mockImplementation(async () => {
        persistenceCount += 1;
        if (persistenceCount === 2) conversation = { ...conversation, model: p2Model };
      });
      resolveEffectiveLlmCredsMock.mockImplementation((apiKey: string, baseUrl: string | undefined) => ({
        apiKey,
        baseUrl,
        forceOpenAiCompatible: false,
      }));
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await runAgentLoopDispatched('conv-1', 'hello');

      const params = sidecarRequestMock.mock.calls[0][1] as {
        conversationSnapshot: { model?: unknown };
        settingsSnapshot: { activeModel: unknown };
        resolvedCreds: { apiKey: string; baseUrl?: string };
      };
      expect(params.conversationSnapshot.model).toEqual(p1Model);
      expect(params.settingsSnapshot.activeModel).toEqual(p1Model);
      expect(params.resolvedCreds).toEqual({
        apiKey: 'p1-key',
        baseUrl: 'https://p1.test',
        forceOpenAiCompatible: false,
      });
      const installedContext = setLoopContextMock.mock.calls.at(-1)?.[1] as {
        settingsReader?: { getSnapshot: () => { activeModel: unknown } };
      };
      expect(installedContext.settingsReader?.getSnapshot().activeModel).toEqual(p1Model);
    });

    it('hands the sidecar the learned window together with the service value it was learned against', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      getSettingsSnapshotMock.mockReturnValue({
        agentMaxTurns: 200,
        activeModel: { providerId: 'p1', modelId: 'model-a' },
        providers: [
          { id: 'p1', name: 'P1', apiFormat: 'openai-compatible', enabled: true, apiKey: 'p1-key', baseUrl: 'http://127.0.0.1:1234/v1', models: [{ id: 'model-a', name: 'Model A' }] },
        ],
      });
      getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', messages: [], status: 'idle' });
      capsGetMock.mockReturnValue({ contextWindow: 6000, contextWindowProbe: 8192, source: 'error-derived', updatedAt: 0 });
      resolveEffectiveLlmCredsMock.mockImplementation((apiKey: string, baseUrl: string | undefined) => ({
        apiKey,
        baseUrl,
        forceOpenAiCompatible: false,
      }));
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await runAgentLoopDispatched('conv-1', 'hello');

      const params = sidecarRequestMock.mock.calls[0][1] as { capsSnapshot?: unknown };
      expect(params.capsSnapshot).toMatchObject({
        providerId: 'p1', modelId: 'model-a', contextWindow: 6000, contextWindowProbe: 8192,
      });
    });

    it('creates the task controller before prompt preprocessing and stops without dispatching when it is aborted there', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const controller = new AbortController();
      getAbortControllerMock.mockReturnValue(controller);
      const orchestration = deferred<{
        route: { type: 'general'; name: string; cleanInput: string };
        systemPromptSections: never[];
      }>();
      precomputeOrchestrationMock.mockReturnValue(orchestration.promise);

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(precomputeOrchestrationMock);
      expect(precomputeOrchestrationMock.mock.calls[0][4]).toBe(controller.signal);
      expect(chatDeltaSetConversationStatusMock).toHaveBeenCalledWith('conv-1', 'running');

      controller.abort();
      orchestration.resolve({
        route: { type: 'general', name: 'general', cleanInput: 'hello' },
        systemPromptSections: [],
      });

      await expect(running).resolves.toEqual({ reason: 'aborted' });
      expect(sidecarRequestMock).not.toHaveBeenCalled();
      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(clearAbortControllerMock).toHaveBeenLastCalledWith('conv-1');
      expect(chatDeltaSetConversationStatusMock).toHaveBeenLastCalledWith('conv-1', 'idle');
    });

    it('hands the exact shell abort controller to the run owner', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const controller = new AbortController();
      const onAbortControllerReady = vi.fn();
      getAbortControllerMock.mockReturnValue(controller);
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await runAgentLoopDispatched('conv-1', 'hello', { onAbortControllerReady });

      expect(onAbortControllerReady).toHaveBeenCalledWith(controller);
    });

    it('propagates a durability failure for an interrupted run aborted during parameter construction', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const controller = new AbortController();
      getAbortControllerMock.mockReturnValue(controller);
      const orchestration = deferred<{
        route: { type: 'general'; name: string; cleanInput: string };
        systemPromptSections: never[];
      }>();
      precomputeOrchestrationMock.mockReturnValue(orchestration.promise);
      waitForConversationPersistenceMock
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('interrupted lifecycle not durable'));

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(precomputeOrchestrationMock);
      controller.abort();
      orchestration.reject(new Error('prompt construction aborted'));

      await expect(running).rejects.toThrow('interrupted lifecycle not durable');
      expect(sidecarRequestMock).not.toHaveBeenCalled();
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenCalledWith(
        'conv-1',
        expect.any(String),
        { state: 'interrupted' },
      );
    });

    it('propagates a durability failure for an interrupted run aborted immediately before dispatch', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const controller = new AbortController();
      getAbortControllerMock.mockReturnValue(controller);
      waitForConversationPersistenceMock
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(async () => { controller.abort(); })
        .mockRejectedValueOnce(new Error('pre-dispatch lifecycle not durable'));

      const running = runAgentLoopDispatched('conv-1', 'hello');

      await expect(running).rejects.toThrow('pre-dispatch lifecycle not durable');
      expect(sidecarRequestMock).not.toHaveBeenCalled();
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenCalledWith(
        'conv-1',
        expect.any(String),
        { state: 'interrupted' },
      );
    });

    it('buildAgentRunParams includes only system wake-ups from the shell queue at dispatch time', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      getQueuedInputsMock.mockReturnValue([
        { id: 'q1', text: 'leftover 1', timestamp: 111 },
        { id: 'q2', text: 'leftover 2', timestamp: 222, isSystem: true },
      ]);
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await runAgentLoopDispatched('conv-1', 'hello');

      const params = sidecarRequestMock.mock.calls[0][1] as { queuedInputs: unknown };
      // User follow-ups remain shell-side; the system entry is projected to
      // id/text/isSystem and the shell-local timestamp is dropped.
      expect(params.queuedInputs).toEqual([
        { id: 'q2', text: 'leftover 2', isSystem: true },
      ]);
    });

    it('queuedInputs is an empty array when the shell queue has nothing staged', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      getQueuedInputsMock.mockReturnValue([]);
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await runAgentLoopDispatched('conv-1', 'hello');

      const params = sidecarRequestMock.mock.calls[0][1] as { queuedInputs: unknown };
      expect(params.queuedInputs).toEqual([]);
    });

    it('pre-seeds the new RunSession.forwardedQueueIds from the queuedInputs snapshot, so the live forwarder never re-sends a dispatch-time leftover', async () => {
      const { runAgentLoopDispatched, getRunSession } = await importFresh();
      getQueuedInputsMock.mockReturnValue([{ id: 'leftover-1', text: 'already seeded', timestamp: 1, isSystem: true }]);
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);

      const p = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      expect(getRunSession(runId)?.forwardedQueueIds?.has('leftover-1')).toBe(true);

      // The live forwarder must not re-forward it even if the (unrelated) queue-change listener fires.
      capturedQueueCb?.();
      expect(notifySidecar).not.toHaveBeenCalledWith('agent.enqueueInput', expect.anything());

      d.resolve({ reason: 'completed' });
      await p;
    });

    it('registers and then unregisters the RunSession across a successful dispatch', async () => {
      const { runAgentLoopDispatched, getRunSession, __getActiveRunSessionCount } = await importFresh();
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);

      const p = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      expect(getRunSession(runId)).toBeDefined();
      expect(setLoopContextMock).toHaveBeenCalledTimes(1);

      d.resolve({ reason: 'completed' });
      await p;
      expect(getRunSession(runId)).toBeUndefined();
      expect(__getActiveRunSessionCount()).toBe(0);
      expect(clearLoopContextMock).toHaveBeenCalledTimes(1);
      expect(clearAbortControllerMock).toHaveBeenCalledWith('conv-1');
    });

    it('Stop uses an acknowledged abort request, finalizes locally, and closes the hung agent.run transport', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const shellController = new AbortController();
      getAbortControllerMock.mockReturnValue(shellController);
      sidecarRequestMock.mockImplementation((method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => {
        if (method === 'agent.abort') return Promise.resolve({ accepted: true, state: 'aborting' });
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      getConversationMock.mockReturnValue({
        id: 'conv-1',
        title: 't',
        status: 'running',
        messages: [{ id: 'ghost-1', role: 'assistant', content: '', timestamp: 1, isStreaming: true }],
      });
      drainSystemQueuedInputsMock.mockReturnValue([
        { id: 'system-1', text: 'hidden control input', timestamp: 3, isSystem: true },
      ]);
      shellController.abort('computer-use-status-bar');
      for (let i = 0; i < 30 && !sidecarRequestMock.mock.calls.some((c) => c[0] === 'agent.abort'); i++) {
        await Promise.resolve();
      }

      await expect(running).resolves.toEqual({ reason: 'aborted' });
      expect(sidecarRequestMock).toHaveBeenCalledWith(
        'agent.abort',
        { runId: expect.any(String) },
        1_000,
      );
      expect(traceRuntimeEventMock).toHaveBeenCalledWith(
        'renderer.agent_abort_requested',
        expect.objectContaining({ reason: 'computer-use-status-bar' }),
      );
      expect(chatDeltaCancelStreamingMock).toHaveBeenCalledWith('conv-1', { fromSidecarFrame: true });
      expect(chatDeltaDeactivateSkillsMock).toHaveBeenCalledWith('conv-1');
      expect(chatDeltaDeleteMessagesFromMock).toHaveBeenCalledWith('conv-1', 'ghost-1');
      expect(pauseUserInputQueueMock).toHaveBeenCalledWith('conv-1');
      expect(drainSystemQueuedInputsMock).toHaveBeenCalledWith('conv-1');
      expect(chatDeltaAddMessageMock).not.toHaveBeenCalled();
      expect(chatDeltaSetAgentStatusMock).toHaveBeenCalledWith('conv-1', 'idle');
      expect(chatDeltaSetConversationStatusMock).toHaveBeenCalledWith('conv-1', 'idle');
      expect(cancelExecutionMock).toHaveBeenCalledWith(expect.any(String));
      expect(clearAbortControllerMock).toHaveBeenCalledWith('conv-1');
    });

    it('settles a scoped agent.run after visible Stop even when the sidecar transport never settles', async () => {
      vi.useFakeTimers();
      const { runAgentLoopDispatched, getRunSession } = await importFresh();
      const shellController = new AbortController();
      const runRpc = deferred<unknown>();
      getAbortControllerMock.mockReturnValue(shellController);
      sidecarRequestMock.mockImplementation((method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => {
        if (method === 'agent.abort') return Promise.resolve({ accepted: true, state: 'aborting' });
        return new Promise((resolve, reject) => {
          runRpc.promise.then(resolve, reject);
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });
      const running = runAgentLoopDispatched('conv-1', 'scoped work', {
        authorizationScopeId: 'scope-im',
      });
      const stopDeadline = new Promise<'deadline'>((resolve) => {
        setTimeout(() => resolve('deadline'), 5_500);
      });
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls.find((call) => call[0] === 'agent.run')?.[1] as { runId: string }).runId;

      shellController.abort();
      await vi.advanceTimersByTimeAsync(6_000);

      await expect(Promise.race([running, stopDeadline])).resolves.toEqual({ reason: 'aborted' });
      expect(chatDeltaCancelStreamingMock).toHaveBeenCalled();
      expect(getRunSession(runId)).toBeUndefined();
    });

    it('waits for a scoped reverse tool invocation after the sidecar transport fails', async () => {
      const { runAgentLoopDispatched, getRunSession } = await importFresh();
      const runRpc = deferred<unknown>();
      const toolExecution = deferred<string>();
      sidecarRequestMock.mockReturnValue(runRpc.promise);
      executeAnyToolMock.mockReturnValue(toolExecution.promise);
      let settled = false;

      const running = runAgentLoopDispatched('conv-1', 'scoped reverse tool', {
        authorizationScopeId: 'scope-im',
      }).then((result) => {
        settled = true;
        return result;
      });
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const toolInvokeHandler = handlerFor(onSidecarRequest, 'tool.invoke');
      const toolReply = toolInvokeHandler({ runId, toolName: 'read_file', input: { path: '/tmp/x' } });
      await vi.waitFor(() => expect(executeAnyToolMock).toHaveBeenCalledOnce());

      runRpc.reject(new Error('Sidecar process closed'));
      await vi.waitFor(() => expect(chatDeltaSetConversationStatusMock).toHaveBeenCalledWith('conv-1', 'error'));
      for (let i = 0; i < 10; i++) await Promise.resolve();

      expect(settled).toBe(false);
      expect(getRunSession(runId)).toBeDefined();
      toolExecution.resolve('done');
      await toolReply;
      await running;
      expect(settled).toBe(true);
      expect(getRunSession(runId)).toBeUndefined();
    });

    it('waits for a scoped native reverse request after the sidecar transport fails', async () => {
      const { runAgentLoopDispatched, getRunSession } = await importFresh();
      const runRpc = deferred<unknown>();
      const nativeExecution = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(runRpc.promise);
      tauriInvokeMock.mockReturnValue(nativeExecution.promise);
      let settled = false;

      const running = runAgentLoopDispatched('conv-1', 'scoped native work', {
        authorizationScopeId: 'scope-im',
      }).then((result) => {
        settled = true;
        return result;
      });
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const nativeHandler = handlerFor(onSidecarRequest, 'native.invoke');
      const nativeReply = nativeHandler({
        runId,
        cmd: 'run_shell_command',
        args: { command: 'long-running-command' },
      });
      await vi.waitFor(() => expect(tauriInvokeMock).toHaveBeenCalledOnce());

      runRpc.reject(new Error('Sidecar process closed'));
      await vi.waitFor(() => expect(chatDeltaSetConversationStatusMock).toHaveBeenCalledWith('conv-1', 'error'));
      for (let i = 0; i < 10; i++) await Promise.resolve();

      expect(settled).toBe(false);
      expect(getRunSession(runId)).toBeDefined();
      nativeExecution.resolve({ ok: true });
      await nativeReply;
      await running;
      expect(settled).toBe(true);
      expect(getRunSession(runId)).toBeUndefined();
    });

    it('does not report Stop as settled when the interrupted lifecycle cannot be persisted', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const shellController = new AbortController();
      getAbortControllerMock.mockReturnValue(shellController);
      waitForConversationPersistenceMock
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('stop lifecycle not durable'));
      sidecarRequestMock.mockImplementation((method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => {
        if (method === 'agent.abort') return Promise.resolve({ accepted: true, state: 'aborting' });
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      shellController.abort();

      await expect(running).rejects.toThrow('stop lifecycle not durable');
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenCalledWith(
        'conv-1',
        expect.any(String),
        { state: 'interrupted' },
      );
      expect(clearAbortControllerMock).toHaveBeenCalledWith('conv-1');
    });

    it('force-finalizes after 5s when the sidecar never acknowledges Stop', async () => {
      vi.useFakeTimers();
      const { runAgentLoopDispatched } = await importFresh();
      const shellController = new AbortController();
      const never = deferred<unknown>();
      getAbortControllerMock.mockReturnValue(shellController);
      sidecarRequestMock.mockImplementation((method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => {
        if (method === 'agent.abort') return never.promise;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      shellController.abort();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(chatDeltaCancelStreamingMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      await expect(running).resolves.toEqual({ reason: 'aborted' });
      expect(chatDeltaCancelStreamingMock).toHaveBeenCalledWith('conv-1', { fromSidecarFrame: true });
      expect(cancelExecutionMock).toHaveBeenCalledTimes(1);
      expect(clearSkillHooksByLoopMock).toHaveBeenCalledWith(expect.stringMatching(/^agl-/));
    });

    it('stops a run whose terminal never follows its final status, once the grace period after Stop is over', async () => {
      vi.useFakeTimers();
      const { runAgentLoopDispatched } = await importFresh();
      const shellController = new AbortController();
      const never = deferred<unknown>();
      getAbortControllerMock.mockReturnValue(shellController);
      sidecarRequestMock.mockImplementation((method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => {
        if (method === 'agent.abort') return never.promise;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      handlerFor(onSidecarNotification, 'agent.delta')({
        runId,
        frames: [{ p: 'chat', m: 'setConversationStatus', a: ['conv-1', 'completed'] }],
      });
      shellController.abort();

      await vi.advanceTimersByTimeAsync(4_999);
      expect(sidecarRequestMock).not.toHaveBeenCalledWith('agent.abort', expect.anything(), expect.anything());
      await vi.advanceTimersByTimeAsync(1);
      expect(sidecarRequestMock).toHaveBeenCalledWith('agent.abort', expect.anything(), expect.anything());

      // The sidecar acknowledges nothing: the abort watchdog ends the run.
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(running).resolves.toEqual({ reason: 'aborted' });
      expect(chatDeltaSetConversationStatusMock.mock.calls.at(-1)).toEqual(['conv-1', 'idle']);
      expect(chatDeltaSetConversationStatusMock).not.toHaveBeenCalledWith('conv-1', 'completed');
    });

    it('keeps a force-finalizing run joinable until its conversation-wide abort cleanup finishes', async () => {
      vi.useFakeTimers();
      const { runAgentLoopDispatched, getRunSession } = await importFresh();
      const shellController = new AbortController();
      const pendingFrame = deferred<void>();
      const neverAcknowledged = deferred<unknown>();
      getAbortControllerMock.mockReturnValue(shellController);
      applyDeltaFramesMock.mockReturnValueOnce(pendingFrame.promise);
      sidecarRequestMock.mockImplementation((method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => {
        if (method === 'agent.abort') return neverAcknowledged.promise;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls.find((call) => call[0] === 'agent.run')?.[1] as { runId: string }).runId;
      const deltaHandler = handlerFor(onSidecarNotification, 'agent.delta');
      deltaHandler({
        runId,
        frames: [{ p: 'chat', m: 'appendText', a: ['conv-1', 'before-stop'] }],
      });
      await vi.waitFor(() => expect(applyDeltaFramesMock).toHaveBeenCalledTimes(1));

      shellController.abort();
      await vi.advanceTimersByTimeAsync(5_000);

      // While the old run is still waiting to apply an accepted frame, its
      // finalizer has not yet performed conversation-wide cancel/status/skill
      // mutations. Publishing the terminal here would allow a replacement run
      // to start and then let those stale mutations cancel that new owner.
      expect(getRunSession(runId)?.terminalPublished).not.toBe(true);
      expect(chatDeltaCancelStreamingMock).not.toHaveBeenCalled();

      pendingFrame.resolve();
      await expect(running).resolves.toEqual({ reason: 'aborted' });
      expect(chatDeltaCancelStreamingMock).toHaveBeenCalledWith('conv-1', { fromSidecarFrame: true });
    });

    it('finalizes immediately if agent.run fails after Stop, instead of clearing the watchdog and leaving thinking stuck', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const shellController = new AbortController();
      const runRpc = deferred<unknown>();
      const abortRpc = deferred<unknown>();
      getAbortControllerMock.mockReturnValue(shellController);
      sidecarRequestMock.mockImplementation((method: string) => (
        method === 'agent.abort' ? abortRpc.promise : runRpc.promise
      ));

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      shellController.abort();
      runRpc.reject(new Error('sidecar transport closed during stop'));

      await expect(running).resolves.toEqual({ reason: 'aborted' });
      expect(chatDeltaCancelStreamingMock).toHaveBeenCalledWith('conv-1', { fromSidecarFrame: true });
      expect(chatDeltaSetConversationStatusMock).toHaveBeenCalledWith('conv-1', 'idle');
    });

    it('drops delta frames that arrive after the abort ACK fence', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const shellController = new AbortController();
      const firstFrame = deferred<void>();
      getAbortControllerMock.mockReturnValue(shellController);
      applyDeltaFramesMock.mockReturnValueOnce(firstFrame.promise);
      sidecarRequestMock.mockImplementation((method: string, _params: unknown, _timeout: number, signal?: AbortSignal) => {
        if (method === 'agent.abort') return Promise.resolve({ accepted: true, state: 'aborting' });
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls.find((c) => c[0] === 'agent.run')?.[1] as { runId: string }).runId;
      const deltaHandler = handlerFor(onSidecarNotification, 'agent.delta');
      deltaHandler({ runId, frames: [{ p: 'chat', m: 'appendText', a: ['conv-1', 'before-stop'] }] });

      shellController.abort();
      for (let i = 0; i < 30 && !sidecarRequestMock.mock.calls.some((c) => c[0] === 'agent.abort'); i++) {
        await Promise.resolve();
      }
      await Promise.resolve(); // let the ACK handler close the frame gate
      deltaHandler({ runId, frames: [{ p: 'chat', m: 'appendText', a: ['conv-1', 'late'] }] });
      expect(applyDeltaFramesMock).toHaveBeenCalledTimes(1);

      firstFrame.resolve();
      await expect(running).resolves.toEqual({ reason: 'aborted' });
      expect(applyDeltaFramesMock).toHaveBeenCalledTimes(1);
    });

    it('does not resolve or unregister until queued frames and chat persistence settle', async () => {
      const { runAgentLoopDispatched, getRunSession } = await importFresh();
      const rpc = deferred<unknown>();
      const frame = deferred<void>();
      const persistence = deferred<void>();
      sidecarRequestMock.mockReturnValue(rpc.promise);
      applyDeltaFramesMock.mockReturnValueOnce(frame.promise);
      waitForConversationPersistenceMock
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockReturnValueOnce(persistence.promise);

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const deltaHandler = handlerFor(onSidecarNotification, 'agent.delta');
      deltaHandler({
        runId,
        frames: [{ p: 'chat', m: 'finishStreaming', a: ['conv-1', 'assistant-1'] }],
      });

      rpc.resolve({ reason: 'completed' });
      let settled = false;
      void running.finally(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(getRunSession(runId)).toBeDefined();
      expect(waitForConversationPersistenceMock).toHaveBeenCalledTimes(2);

      frame.resolve();
      await frame.promise;
      await vi.waitFor(() => {
        expect(waitForConversationPersistenceMock).toHaveBeenCalledWith('conv-1');
      });
      expect(settled).toBe(false);
      expect(getRunSession(runId)).toBeDefined();

      persistence.resolve();
      await expect(running).resolves.toEqual({ reason: 'completed' });
      expect(getRunSession(runId)).toBeUndefined();
    });

    it('#549: agent.start payload_too_large is not re-queried or replayed', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      agentStartRequestMock.mockRejectedValueOnce(new Error('payload_too_large {"code":"payload_too_large","bytes":9,"limit":8,"method":"mcp_write"}'));

      await runAgentLoopDispatched('conv-1', 'hello').catch(() => undefined);

      expect(agentStartRequestMock).toHaveBeenCalledTimes(1);
      expect(runGetStateRequestMock).not.toHaveBeenCalled();
    });

    it('#549: budgets the agent.start acknowledgement from the encoded payload size', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await runAgentLoopDispatched('conv-1', 'hello');

      const budget = (agentStartRequestMock.mock.calls[0] as unknown[])[1] as (encodedBytes: number) => number;
      expect(typeof budget).toBe('function');
      const MIB = 1024 * 1024;
      expect([0, 1, MIB, 8 * MIB, 128 * MIB].map((bytes) => budget(bytes)))
        .toEqual([3_000, 3_100, 3_100, 3_800, 15_800]);
    });

    it('#549: replays agent.start on the same size-aware budget', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      agentStartRequestMock
        .mockRejectedValueOnce(new Error('ACK lost'))
        .mockImplementationOnce((params: { runId: string; clientMessageId: string }) => Promise.resolve({
          version: 1,
          runId: params.runId,
          clientMessageId: params.clientMessageId,
          acceptedAt: 2,
          state: 'accepted',
          replay: false,
        }));
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      await runAgentLoopDispatched('conv-1', 'hello');

      expect(agentStartRequestMock).toHaveBeenCalledTimes(2);
      const first = (agentStartRequestMock.mock.calls[0] as unknown[])[1];
      const second = (agentStartRequestMock.mock.calls[1] as unknown[])[1];
      expect(typeof first).toBe('function');
      expect(second).toBe(first);
    });

    it('#549: a 40 MiB agent.start answered after 5 s is accepted, a 1 KiB one is not', async () => {
      // Stands in for sidecarManager.request: apply the caller's budget to the
      // encoded size the request carries, then race the reply against it.
      const answerAfter5s = (encodedBytes: number) =>
        (params: { runId: string; clientMessageId: string }, budget: unknown) => new Promise((resolve, reject) => {
          const budgetMs = typeof budget === 'function'
            ? (budget as (bytes: number) => number)(encodedBytes)
            : (budget as number);
          setTimeout(() => resolve({
            version: 1,
            runId: params.runId,
            clientMessageId: params.clientMessageId,
            acceptedAt: 1,
            state: 'accepted',
            replay: false,
          }), 5_000);
          setTimeout(() => reject(new Error(`Sidecar request "agent.start" timed out after ${budgetMs}ms`)), budgetMs);
        });

      vi.useFakeTimers();
      const { runAgentLoopDispatched } = await importFresh();
      agentStartRequestMock.mockImplementation(answerAfter5s(40 * 1024 * 1024));
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      const large = runAgentLoopDispatched('conv-1', 'hello');
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(large).resolves.toEqual({ reason: 'completed' });
      expect(agentStartRequestMock).toHaveBeenCalledTimes(1);

      agentStartRequestMock.mockClear();
      agentStartRequestMock.mockImplementation(answerAfter5s(1024));

      // 3 100 ms for 1 KiB, then the state query and one replay on the same
      // budget — past 5 000 ms, so the reply never wins.
      const small = runAgentLoopDispatched('conv-1', 'hello');
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(small).resolves.toMatchObject({
        reason: 'error',
        runErrorKind: 'sidecar_unavailable',
      });
      // Missing ack → state query → one idempotent replay, both on the budget.
      expect(agentStartRequestMock).toHaveBeenCalledTimes(2);
    });

    it('#549: a transport failure before agent.start is accepted fails the row visibly — never reruns in-process', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      agentStartRequestMock.mockRejectedValue(new Error('Sidecar process closed'));
      runGetStateRequestMock.mockRejectedValue(new Error('Sidecar process closed'));

      const result = await runAgentLoopDispatched('conv-1', 'hello');

      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(result).toEqual({
        reason: 'error',
        error: '连接中断，可点重试',
        messageTaken: true,
        runErrorKind: 'sidecar_unavailable',
        stopReason: 'sidecar_unavailable',
      });
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenLastCalledWith('conv-1', expect.any(String), {
        state: 'failed', error: '连接中断，可点重试', errorKind: 'sidecar_unavailable',
      });
      expect(chatDeltaSetConversationStatusMock).toHaveBeenLastCalledWith('conv-1', 'idle');
      expect(chatDeltaAppendTextMock).not.toHaveBeenCalled();
      expect(traceRuntimeEventMock).toHaveBeenCalledWith('renderer.agent_run_failed', expect.objectContaining({ stage: 'sidecar_unavailable', outcome: 'error' }));
    });

    it('#549: a pre-accept failure leaves queued follow-ups paused, never auto-sent', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      agentStartRequestMock.mockRejectedValue(new Error('Sidecar process closed'));
      runGetStateRequestMock.mockRejectedValue(new Error('Sidecar process closed'));
      dequeueNextUserInputMock.mockReturnValue({ id: 'q1', text: 'queued follow-up', timestamp: 1 });
      getQueuedInputsMock.mockReturnValue([{ id: 'q1', text: 'queued follow-up', timestamp: 1 }]);

      const result = await runAgentLoopDispatched('conv-1', 'hello', { initiatedBy: 'user' });

      expect(result.reason).toBe('error');
      // The user's queue is never drained by a failure: no dequeue, no second
      // dispatch, and the strip's explicit Resume is the only way forward.
      expect(dequeueNextUserInputMock).not.toHaveBeenCalled();
      expect(pauseUserInputQueueMock).toHaveBeenCalledWith('conv-1');
      // Exactly one user row was appended — the queued text never became a
      // turn of its own.
      expect(chatStoreAddMessageMock).toHaveBeenCalledTimes(1);
      expect(chatStoreAddMessageMock).toHaveBeenCalledWith('conv-1', expect.objectContaining({ content: 'hello' }));
      expect(runAgentLoopMock).not.toHaveBeenCalled();
    });

    it('#549: a pre-accept failure with a session releases ownership for the next send', async () => {
      const { runAgentLoopDispatched, getRunSession } = await importFresh();
      agentStartRequestMock.mockRejectedValue(new Error('Sidecar process closed'));
      runGetStateRequestMock.mockRejectedValue(new Error('Sidecar process closed'));

      const failed = await runAgentLoopDispatched('conv-1', 'hello', { initiatedBy: 'user' });
      expect(failed.reason).toBe('error');

      // The failing run's session and abort controller must both be gone, or
      // the next send would be swallowed into a dead run's input queue
      // instead of starting a real one. (A scoped run stays joinable even
      // after `terminalPublished`, so unregistering is the real release.)
      const failedRunId = (chatStoreAddMessageMock.mock.calls[0][1] as { runId: string }).runId;
      expect(getRunSession(failedRunId)).toBeUndefined();
      expect(clearAbortControllerMock).toHaveBeenCalledWith('conv-1', expect.any(AbortController));

      agentStartRequestMock.mockImplementation((params: { runId: string; clientMessageId: string }) => Promise.resolve({
        version: 1,
        runId: params.runId,
        clientMessageId: params.clientMessageId,
        acceptedAt: 1,
        state: 'accepted',
        replay: false,
      }));
      sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

      const retried = await runAgentLoopDispatched('conv-1', 'hello again', { initiatedBy: 'user' });

      expect(retried.reason).not.toBe('enqueued');
      expect(retried).toEqual({ reason: 'completed' });
      expect(enqueueUserInputMock).not.toHaveBeenCalled();
    });

    it('#549: payload_too_large on agent.start gives the oversize copy and kind', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      agentStartRequestMock.mockRejectedValue(new Error('payload_too_large {"code":"payload_too_large","bytes":9,"limit":8,"method":"agent.start"}'));

      const result = await runAgentLoopDispatched('conv-1', 'hello');

      expect(result).toMatchObject({ reason: 'error', error: '这段对话太长，无法继续。', messageTaken: true, runErrorKind: 'payload_too_large', stopReason: 'payload_too_large' });
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenLastCalledWith('conv-1', expect.any(String), {
        state: 'failed', error: '这段对话太长，无法继续。', errorKind: 'payload_too_large',
      });
      expect(traceRuntimeEventMock).toHaveBeenCalledWith('renderer.agent_run_failed', expect.objectContaining({ stage: 'payload_too_large', errorType: 'payload_too_large' }));
      expect(runAgentLoopMock).not.toHaveBeenCalled();
      // #549 invariant: exactly one terminal per path. The session-carrying
      // pre-accept handler must leave finishRuntimeRun to the dispatcher's
      // own `finally`, never call it a second time itself.
      expect(finishRuntimeRunMock).toHaveBeenCalledTimes(1);
    });

    it('#549: accepted but uncommitted transport failure surfaces the error without an in-process rerun', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockRejectedValue(new Error('Sidecar process closed'));
      runGetStateRequestMock.mockResolvedValue({ version: 1, runId: 'x', state: 'not_found' });

      const result = await runAgentLoopDispatched('conv-1', 'hello');

      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(result).toMatchObject({ reason: 'error', messageTaken: true });
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenCalledWith('conv-1', expect.any(String), expect.objectContaining({ state: 'connection-failed' }));
    });

    it('a transport failure AFTER the run is committed (≥1 tool.invoke arrived) surfaces an error — NO rerun', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);

      const p = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      const toolInvokeHandler = handlerFor(onSidecarRequest, 'tool.invoke');
      await toolInvokeHandler({ runId, toolName: 'read_file', input: {} }); // marks committed

      d.reject(new Error('sidecar crashed mid-run'));
      const result = await p;

      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(result.reason).toBe('error');
      expect(result.error).toContain('sidecar crashed mid-run');
    });

    it('does not replay a run when a side-effecting local tool was approved before the sidecar crashed', async () => {
      getAllToolsMock.mockReturnValue([
        { name: 'write_file', description: 'writes a file', inputSchema: { type: 'object', properties: {} }, execute: async () => 'ok', isConcurrencySafe: false },
      ]);
      const { runAgentLoopDispatched } = await importFresh();
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const { finalizeResponse } = await import('../sidecar/responseFinalization');
      expect(finalizeResponse(await handlerFor(onSidecarRequest, 'approval.check')({
        runId,
        toolName: 'write_file',
        input: { path: '/tmp/already-written', content: 'done' },
      }))).toEqual({ decision: 'allow' });

      d.reject(new Error('sidecar crashed after local write'));
      const result = await running;

      expect(sidecarRequestMock).toHaveBeenCalledTimes(1);
      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(result.reason).toBe('error');
      expect(result.error).toContain('sidecar crashed after local write');
    });

    it('keeps a post-commit failure on the accepted message as a retryable failed run', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);

      const p = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      const deltaHandler = handlerFor(onSidecarNotification, 'agent.delta');
      deltaHandler({ runId, frames: [{ p: 'chat', m: 'appendText', a: ['conv-1', 'thinking…'] }] }); // marks committed → "thinking" shown

      d.reject(new Error('sidecar crashed mid-run'));
      const result = await p;

      expect(result).toEqual({
        reason: 'error',
        error: 'sidecar crashed mid-run',
        messageTaken: true,
      });
      expect(chatStoreAddMessageMock).toHaveBeenCalledWith('conv-1', expect.objectContaining({
        role: 'user',
        content: 'hello',
      }));
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenCalledWith(
        'conv-1',
        expect.any(String),
        expect.objectContaining({ state: 'failed' }),
      );
      expect(chatDeltaFinishStreamingMock).toHaveBeenCalledWith('conv-1');
      expect(chatDeltaSetConversationStatusMock).toHaveBeenCalledWith('conv-1', 'error');
      expect(chatDeltaSetAgentStatusMock).toHaveBeenCalledWith('conv-1', 'idle');
    });

    it('rejects a post-commit persistence failure with accepted-message ownership', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const d = deferred<unknown>();
      waitForConversationPersistenceMock.mockImplementation(() => (
        waitForConversationPersistenceMock.mock.calls.length === 4
          ? Promise.reject(new Error('disk unavailable'))
          : Promise.resolve()
      ));
      sidecarRequestMock.mockReturnValue(d.promise);

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      handlerFor(onSidecarNotification, 'agent.delta')({
        runId,
        frames: [{ p: 'chat', m: 'appendText', a: ['conv-1', 'thinking…'] }],
      });
      d.reject(new Error('sidecar crashed mid-run'));

      await expect(running).rejects.toMatchObject({
        name: 'AgentLoopDispatchError',
        message: 'disk unavailable',
        messageTaken: true,
        cause: expect.objectContaining({ message: 'disk unavailable' }),
      });
      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(chatDeltaSetConversationStatusMock).toHaveBeenCalledWith('conv-1', 'error');
    });

    it('shows a localized recovery message when the sidecar process closes after commit', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);

      const p = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const deltaHandler = handlerFor(onSidecarNotification, 'agent.delta');
      deltaHandler({ runId, frames: [{ p: 'chat', m: 'appendText', a: ['conv-1', 'partial'] }] });

      d.reject(new Error('Sidecar process closed'));
      const result = await p;

      expect(result).toEqual({
        reason: 'error',
        error: 'Sidecar process closed',
        messageTaken: true,
      });
      expect(chatDeltaAppendTextMock).toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining('连接中断，可点重试'),
      );
      expect(chatDeltaAppendTextMock).not.toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining('Sidecar process closed'),
      );
    });

    it('a post-commit failure surfaces the REAL sidecar cause from the error data, not the generic wrapper', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);

      const p = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const deltaHandler = handlerFor(onSidecarNotification, 'agent.delta');
      deltaHandler({ runId, frames: [{ p: 'chat', m: 'appendText', a: ['conv-1', 'x'] }] });

      // A -32603 wrapper whose real cause lives in `.data.message` (mirrors
      // sidecar protocol.ts errorFromCaught).
      const rpcErr = Object.assign(new Error('Sidecar error -32603: Internal error'), {
        data: { message: 'Maximum call stack size exceeded' },
      });
      d.reject(rpcErr);
      const result = await p;

      expect(result.error).toBe('Maximum call stack size exceeded');
      expect(chatDeltaAppendTextMock).toHaveBeenCalledWith('conv-1', expect.stringContaining('Maximum call stack size exceeded'));
    });

    it('sanitizes post-commit RPC data while preserving bounded upstream details', async () => {
      const legacyRaw = 'Request failed\n{"private":"committed provider body"}';
      const { runAgentLoopDispatched } = await importFresh();
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);

      const running = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      handlerFor(onSidecarNotification, 'agent.delta')({
        runId,
        frames: [{ p: 'chat', m: 'appendText', a: ['conv-1', 'partial'] }],
      });
      d.reject(Object.assign(new Error('Sidecar error -32603: Internal error'), {
        data: {
          message: legacyRaw,
          stack: `Error: safe heading\n{"private":"committed provider stack"}`,
          upstream: upstreamErrorDetails,
        },
      }));

      await expect(running).resolves.toEqual({
        reason: 'error',
        error: upstreamErrorDetails.summary,
        messageTaken: true,
        upstream: upstreamErrorDetails,
      });
      expect(chatDeltaAppendTextMock).toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining(upstreamErrorDetails.summary),
      );
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenCalledWith(
        'conv-1',
        expect.any(String),
        {
          state: 'failed',
          error: upstreamErrorDetails.summary,
          errorDetails: upstreamErrorDetails,
        },
      );
      expect(JSON.stringify(chatDeltaAppendTextMock.mock.calls)).not.toContain('committed provider body');
      expect(JSON.stringify(loggerWarnMock.mock.calls)).not.toContain('committed provider stack');
    });

    it('a transport failure AFTER the run is committed via an agent.delta frame (no tool call yet) ALSO surfaces an error — NO rerun', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);

      const p = runAgentLoopDispatched('conv-1', 'hello');
      await waitForCall(sidecarRequestMock);
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      const deltaHandler = handlerFor(onSidecarNotification, 'agent.delta');
      deltaHandler({ runId, frames: [{ p: 'chat', m: 'appendText', a: ['conv-1', 'hi'] }] }); // marks committed

      d.reject(new Error('sidecar crashed mid-stream'));
      const result = await p;

      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(result.reason).toBe('error');
    });

    it('#549: a params-build failure fails the row with its reason — never reruns in-process', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      resolveEffectiveLlmCredsMock.mockImplementation(() => {
        const err = new Error('gateway down');
        err.name = 'EnterpriseLlmUnavailableError';
        throw err;
      });

      const result = await runAgentLoopDispatched('conv-1', 'hello');

      expect(sidecarRequestMock).not.toHaveBeenCalled();
      expect(agentStartRequestMock).not.toHaveBeenCalled();
      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(result).toEqual({
        reason: 'error',
        error: '无法连接企业 AI 网关。',
        messageTaken: true,
        runErrorKind: 'dispatch_failed',
      });
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenLastCalledWith('conv-1', expect.any(String), {
        state: 'failed', error: '无法连接企业 AI 网关。', errorKind: 'dispatch_failed',
      });
      expect(clearAbortControllerMock).toHaveBeenCalledWith('conv-1');
    });

    it('#549: keeps the attached images on the row a params-build failure left failed', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      // The generated client id is not known ahead of time; make the reader
      // reflect the user row inserted by the runner.
      chatStoreAddMessageMock.mockImplementation((_convId, message) => {
        getConversationMock.mockReturnValue({
          id: 'conv-1',
          title: 't',
          status: 'running',
          messages: [message],
        });
      });
      const multimodal = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'x' } }];
      buildUserMessageContentMock.mockResolvedValue(multimodal);
      resolveEffectiveLlmCredsMock.mockImplementation(() => { throw new Error('creds unavailable'); });

      const result = await runAgentLoopDispatched('conv-1', 'look', {
        images: [{ id: 'i1', data: 'x', mediaType: 'image/png' }],
      });

      expect(result).toMatchObject({ reason: 'error', messageTaken: true });
      expect(buildUserMessageContentMock).toHaveBeenCalledWith(
        'conv-1',
        'look',
        [{ id: 'i1', data: 'x', mediaType: 'image/png' }],
      );
      // One terminal revision, carrying BOTH the images (so Retry can rebuild
      // them) and the failure reason.
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenLastCalledWith(
        'conv-1',
        expect.any(String),
        expect.objectContaining({ state: 'failed', errorKind: 'dispatch_failed', content: multimodal }),
      );
      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(sidecarRequestMock).not.toHaveBeenCalled();
    });

    it('#549: still fails the row visibly when the image upgrade itself throws', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      chatStoreAddMessageMock.mockImplementation((_convId, message) => {
        getConversationMock.mockReturnValue({
          id: 'conv-1',
          title: 't',
          status: 'running',
          messages: [message],
        });
      });
      buildUserMessageContentMock.mockRejectedValue(new Error('attachment unreadable'));
      resolveEffectiveLlmCredsMock.mockImplementation(() => { throw new Error('creds unavailable'); });

      const result = await runAgentLoopDispatched('conv-1', 'look', {
        images: [{ id: 'i1', data: 'x', mediaType: 'image/png' }],
      });

      expect(result).toMatchObject({ reason: 'error', messageTaken: true });
      expect(chatStoreUpdateUserMessageRunMock).toHaveBeenLastCalledWith(
        'conv-1',
        expect.any(String),
        { state: 'failed', error: 'creds unavailable', errorKind: 'dispatch_failed' },
      );
      expect(runAgentLoopMock).not.toHaveBeenCalled();
    });

    it('#549: a malformed agent.run response is a visible failure, not a rerun', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({ unexpected: true });
      runGetStateRequestMock.mockResolvedValue({ version: 1, runId: 'x', state: 'not_found' });

      const result = await runAgentLoopDispatched('conv-1', 'hello');

      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(result.reason).toBe('error');
    });

    it('rejects an agent.run response carrying an unknown raw provider field', async () => {
      const { runAgentLoopDispatched } = await importFresh();
      sidecarRequestMock.mockResolvedValue({
        reason: 'error',
        error: 'HTTP 403 · content_policy',
        messageTaken: true,
        rawBody: 'private prompt text',
      });

      const result = await runAgentLoopDispatched('conv-1', 'hello');

      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(result.reason).toBe('error');
      expect(JSON.stringify(chatStoreUpdateUserMessageRunMock.mock.calls)).not.toContain('private prompt text');
    });

    describe('#549 cold start', () => {
      it('waits for the sidecar after the row is durable and before building params', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const order: string[] = [];
        waitForConversationPersistenceMock.mockImplementation(async () => { order.push('persist'); });
        waitForSidecarVenueMock.mockImplementation(async () => { order.push('wait'); });
        precomputeOrchestrationMock.mockImplementation(async () => {
          order.push('build');
          return { route: { type: 'general', name: 'general', cleanInput: 'hi' }, systemPromptSections: [] };
        });

        await runAgentLoopDispatched('conv-1', 'hello', { initiatedBy: 'user' });

        expect(order.slice(0, 3)).toEqual(['persist', 'wait', 'build']);
        expect(waitForSidecarVenueMock).toHaveBeenCalledWith({
          signal: expect.any(AbortSignal),
          allowRestart: true,
        });
      });

      it('never spends a restart attempt for a headless dispatcher', async () => {
        const { runAgentLoopDispatched } = await importFresh();

        await runAgentLoopDispatched('conv-1', 'hello', { initiatedBy: 'automation' });
        await runAgentLoopDispatched('conv-1', 'hello');

        expect(waitForSidecarVenueMock).toHaveBeenCalledTimes(2);
        for (const call of waitForSidecarVenueMock.mock.calls) {
          expect(call[0]).toMatchObject({ allowRestart: false });
        }
      });

      it('a start that never becomes ready fails the row with the not-ready copy', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        waitForSidecarVenueMock.mockRejectedValue(new MockSidecarUnavailableError('timeout'));

        const result = await runAgentLoopDispatched('conv-1', 'hello');

        expect(agentStartRequestMock).not.toHaveBeenCalled();
        expect(result).toEqual({
          reason: 'error',
          error: '后台服务没有启动成功，这条消息还没有发出。可点重试。',
          messageTaken: true,
          // #549: the row owns this failure's explanation, so ChatView must be
          // able to tell and skip the duplicate toast.
          runErrorKind: 'sidecar_unavailable',
          stopReason: 'sidecar_unavailable',
        });
        expect(chatStoreUpdateUserMessageRunMock).toHaveBeenLastCalledWith('conv-1', expect.any(String), {
          state: 'failed', error: '后台服务没有启动成功，这条消息还没有发出。可点重试。', errorKind: 'sidecar_unavailable',
        });
        expect(traceRuntimeEventMock).toHaveBeenCalledWith('renderer.agent_run_failed', expect.objectContaining({
          stage: 'sidecar_unavailable',
          errorType: 'sidecar_timeout',
        }));
        expect(runAgentLoopMock).not.toHaveBeenCalled();
        // #549 invariant: exactly one terminal per path. No RunSession exists
        // on this path, so the handler itself owns the single call.
        expect(finishRuntimeRunMock).toHaveBeenCalledTimes(1);
      });

      it('Stop while waiting ends as interrupted', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        waitForSidecarVenueMock.mockRejectedValue(Object.assign(new Error('stopped'), { name: 'AbortError' }));
        getAbortControllerMock.mockImplementation(() => {
          const c = new AbortController();
          c.abort();
          return c;
        });

        const result = await runAgentLoopDispatched('conv-1', 'hello');

        expect(result.reason).toBe('aborted');
        expect(chatStoreUpdateUserMessageRunMock).toHaveBeenLastCalledWith('conv-1', expect.any(String), { state: 'interrupted' });
        expect(traceRuntimeEventMock).toHaveBeenCalledWith('renderer.agent_run_aborted', expect.objectContaining({
          stage: 'waiting_for_sidecar',
        }));
      });
    });

    // #549 observability invariant: a dispatch may leave through many doors,
    // but every door records exactly one terminal renderer event — never zero
    // (a run that vanishes from the timeline) and never two (a run counted
    // twice, with two root causes).
    describe('#549 terminal events', () => {
      const TERMINAL = new Set([
        'renderer.agent_run_completed',
        'renderer.agent_run_failed',
        'renderer.agent_run_aborted',
      ]);
      const terminalEvents = () => traceRuntimeEventMock.mock.calls
        .filter((call) => TERMINAL.has(call[0] as string))
        .map((call) => ({
          event: call[0] as string,
          stage: (call[1] as { stage?: string } | undefined)?.stage,
        }));

      type Dispatch = Awaited<ReturnType<typeof importFresh>>['runAgentLoopDispatched'];

      const oversizeError = () => new Error(
        'payload_too_large {"code":"payload_too_large","bytes":9,"limit":8,"method":"agent.start"}',
      );

      it.each<[string, (dispatch: Dispatch) => Promise<unknown>, string, string]>([
        ['normal completion', async (dispatch) => {
          sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
          return dispatch('conv-1', 'hello');
        }, 'renderer.agent_run_completed', 'completed'],
        ['Stop during the run', async (dispatch) => {
          const shellController = new AbortController();
          const runRpc = deferred<unknown>();
          getAbortControllerMock.mockReturnValue(shellController);
          sidecarRequestMock.mockImplementation((method: string) => (
            method === 'agent.abort' ? Promise.resolve({ accepted: true, state: 'aborting' }) : runRpc.promise
          ));
          const running = dispatch('conv-1', 'hello');
          await waitForCall(sidecarRequestMock);
          shellController.abort();
          runRpc.reject(new Error('sidecar transport closed during stop'));
          return running;
        }, 'renderer.agent_run_aborted', 'run_terminal_error'],
        ['sidecar wait timeout', async (dispatch) => {
          waitForSidecarVenueMock.mockRejectedValue(new MockSidecarUnavailableError('timeout'));
          return dispatch('conv-1', 'hello', { initiatedBy: 'user' });
        }, 'renderer.agent_run_failed', 'sidecar_unavailable'],
        ['sidecar failed with allowRestart false', async (dispatch) => {
          waitForSidecarVenueMock.mockRejectedValue(new MockSidecarUnavailableError('failed'));
          const result = await dispatch('conv-1', 'hello', { initiatedBy: 'automation' });
          expect(waitForSidecarVenueMock).toHaveBeenCalledWith(expect.objectContaining({ allowRestart: false }));
          return result;
        }, 'renderer.agent_run_failed', 'sidecar_unavailable'],
        ['payload_too_large at agent.start', async (dispatch) => {
          agentStartRequestMock.mockRejectedValue(oversizeError());
          return dispatch('conv-1', 'hello');
        }, 'renderer.agent_run_failed', 'payload_too_large'],
        ['params-build failure', async (dispatch) => {
          resolveEffectiveLlmCredsMock.mockImplementation(() => { throw new Error('boom'); });
          return dispatch('conv-1', 'hello');
        }, 'renderer.agent_run_failed', 'params_build_failed'],
        ['pre-commit transport failure', async (dispatch) => {
          agentStartRequestMock.mockRejectedValue(new Error('Sidecar process closed'));
          runGetStateRequestMock.mockRejectedValue(new Error('Sidecar process closed'));
          return dispatch('conv-1', 'hello');
        }, 'renderer.agent_run_failed', 'sidecar_unavailable'],
        ['accepted-but-uncommitted transport failure', async (dispatch) => {
          // agent.start is accepted (the default mock), then every agent.run —
          // the first and its one replay — dies on the transport without a
          // single committed frame.
          sidecarRequestMock.mockRejectedValue(new Error('Sidecar process closed'));
          return dispatch('conv-1', 'hello');
        }, 'renderer.agent_run_failed', 'failed_after_commit'],
      ])('%s emits exactly one terminal event', async (_label, drive, event, stage) => {
        const { runAgentLoopDispatched } = await importFresh();

        await drive(runAgentLoopDispatched);

        // Exactly one, and through the door this arm meant to open — otherwise
        // an arrangement that silently stopped applying would still pass by
        // completing normally.
        expect(terminalEvents()).toEqual([{ event, stage }]);
      });
    });

    describe('concurrency guard', () => {
      it('rejects an image send against a live in-process run even when the sidecar is down', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        getSidecarStatusMock.mockReturnValue('stopped');
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', messages: [], status: 'running' });
        hasAbortControllerMock.mockReturnValue(true);

        const result = await runAgentLoopDispatched('conv-1', '', {
          images: [{ id: 'img-1', data: 'aGk=', mediaType: 'image/png' }],
        });

        expect(result).toEqual({
          reason: 'error',
          error: '请等待当前任务结束后再发送附件，草稿已为你保留。',
          messageTaken: false,
        });
        expect(runAgentLoopMock).not.toHaveBeenCalled();
        expect(sidecarRequestMock).not.toHaveBeenCalled();
      });

      it('rejects a headless send against a live in-process run even when the sidecar is down', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        getSidecarStatusMock.mockReturnValue('stopped');
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', messages: [], status: 'running' });
        hasAbortControllerMock.mockReturnValue(true);
        isInteractiveDesktopMock.mockReturnValue(false);

        const result = await runAgentLoopDispatched('conv-1', 'headless overlap');

        expect(result).toEqual({
          reason: 'error',
          error: '当前会话已有任务在运行，请等待结束后再启动新任务。',
          messageTaken: false,
        });
        expect(runAgentLoopMock).not.toHaveBeenCalled();
        expect(sidecarRequestMock).not.toHaveBeenCalled();
      });

      // U4/I5: the run INITIATOR now feeds `isInteractiveDesktop`, and message
      // staging is one of its consumers — so the change is observable here,
      // not only at the browser gate. A human who types into a scheduled
      // conversation while its task is running used to be refused with
      // "conversation busy" (the conversation record's scheduledTaskId made
      // the send look headless); the send is theirs, so it stages into the
      // live run. The two cases below differ ONLY in who started the send.
      describe('run initiator decides whether a busy scheduled conversation stages or refuses', () => {
        /** The real derivation — this is the wiring under test. */
        function useRealInteractionMode(): void {
          isInteractiveDesktopMock.mockImplementation((...args: unknown[]) => {
            const [options, conversation] = args as [
              {
                authorizationScopeId?: string;
                runPermissionCeiling?: never;
                imContext?: never;
                initiatedBy?: 'user' | 'automation';
              } | undefined,
              { scheduledTaskId?: string; triggerId?: string } | undefined,
            ];
            return deriveRunInteractionMode({
              ...(options?.authorizationScopeId !== undefined
                ? { authorizationScopeId: options.authorizationScopeId }
                : {}),
              ...(options?.runPermissionCeiling !== undefined
                ? { runPermissionCeiling: options.runPermissionCeiling }
                : {}),
              ...(options?.imContext !== undefined ? { imContext: options.imContext } : {}),
              ...(conversation?.triggerId !== undefined ? { triggerId: conversation.triggerId } : {}),
              ...(conversation?.scheduledTaskId !== undefined
                ? { scheduledTaskId: conversation.scheduledTaskId }
                : {}),
              ...(options?.initiatedBy !== undefined ? { initiatedBy: options.initiatedBy } : {}),
            }) === 'foreground';
          });
        }

        it('stages a human-typed send into a busy scheduled conversation', async () => {
          const { runAgentLoopDispatched, registerRunSession } = await importFresh();
          useRealInteractionMode();
          getConversationMock.mockReturnValue({
            id: 'conv-1', title: 't', messages: [], status: 'running', scheduledTaskId: 'task-1',
          });
          registerRunSession('run-existing', makeSession({ conversationId: 'conv-1' }));

          const result = await runAgentLoopDispatched('conv-1', 'actually, do X instead', {
            initiatedBy: 'user',
          });

          expect(result).toEqual({ reason: 'enqueued' });
          expect(enqueueUserInputMock).toHaveBeenCalledWith('conv-1', 'actually, do X instead');
        });

        it('still refuses the same send when a scheduler tick started it', async () => {
          const { runAgentLoopDispatched, registerRunSession } = await importFresh();
          useRealInteractionMode();
          getConversationMock.mockReturnValue({
            id: 'conv-1', title: 't', messages: [], status: 'running', scheduledTaskId: 'task-1',
          });
          registerRunSession('run-existing', makeSession({ conversationId: 'conv-1' }));

          const result = await runAgentLoopDispatched('conv-1', 'the next scheduled prompt', {
            initiatedBy: 'automation',
          });

          expect(result).toEqual({
            reason: 'error',
            error: '当前会话已有任务在运行，请等待结束后再启动新任务。',
            messageTaken: false,
          });
          expect(enqueueUserInputMock).not.toHaveBeenCalled();
        });
      });

      it('stages the message in the shell queue instead of injecting it into an existing sidecar run', async () => {
        const { runAgentLoopDispatched, registerRunSession } = await importFresh();
        registerRunSession('run-existing', makeSession({ conversationId: 'conv-1' }));

        const result = await runAgentLoopDispatched('conv-1', 'more instructions');

        expect(result).toEqual({ reason: 'enqueued' });
        expect(enqueueUserInputMock).toHaveBeenCalledWith('conv-1', 'more instructions');
        expect(notifySidecar).not.toHaveBeenCalledWith('agent.enqueueInput', expect.anything());
        expect(sidecarRequestMock).not.toHaveBeenCalled();
      });

      it('starts a new run instead of staging into a session whose terminal is already published', async () => {
        // Regression: the crashed/stopped run stays REGISTERED while its
        // teardown finishes (persistence + the Computer Use lease release over
        // IPC), long after the UI shows the run as over. A send in that window
        // used to be staged into the dead run and then parked as a paused
        // queue chip, so it never reached the model — the real-Electron
        // sidecar-crash E2E lost this race on busy machines.
        const { runAgentLoopDispatched, registerRunSession } = await importFresh();
        registerRunSession('run-tearing-down', makeSession({
          conversationId: 'conv-1',
          terminalPublished: true,
        }));
        sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

        const result = await runAgentLoopDispatched('conv-1', 'sent right after the error banner');

        expect(result).toEqual({ reason: 'completed' });
        expect(enqueueUserInputMock).not.toHaveBeenCalled();
        expect(notifySidecar).not.toHaveBeenCalledWith('agent.enqueueInput', expect.anything());
        expect(sidecarRequestMock).toHaveBeenCalled();
      });

      it('still stages into a sibling session that has NOT published its terminal', async () => {
        const { runAgentLoopDispatched, registerRunSession } = await importFresh();
        registerRunSession('run-tearing-down', makeSession({
          conversationId: 'conv-1',
          terminalPublished: true,
        }));
        registerRunSession('run-live', makeSession({ conversationId: 'conv-1', loopId: 'loop-2' }));

        const result = await runAgentLoopDispatched('conv-1', 'more instructions');

        expect(result).toEqual({ reason: 'enqueued' });
        expect(enqueueUserInputMock).toHaveBeenCalledWith('conv-1', 'more instructions');
        expect(sidecarRequestMock).not.toHaveBeenCalled();
      });

      it('refuses to enqueue a restricted recovery into an existing sidecar run', async () => {
        const { runAgentLoopDispatched, registerRunSession } = await importFresh();
        registerRunSession('run-existing', makeSession({ conversationId: 'conv-1' }));

        const result = await runAgentLoopDispatched('conv-1', 'continue with computer use', {
          blockedTools: ['run_command'],
          requireNewRun: true,
        });

        expect(result).toEqual({
          reason: 'error',
          error: 'A restricted recovery run cannot join an existing agent loop',
          messageTaken: false,
        });
        expect(notifySidecar).not.toHaveBeenCalledWith('agent.enqueueInput', expect.anything());
        expect(sidecarRequestMock).not.toHaveBeenCalled();
      });

      it('stages into the real in-process queue when a live IN-PROCESS run (not a sidecar RunSession) is detected for the conversation', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', messages: [], status: 'running' });
        hasAbortControllerMock.mockReturnValue(true);

        const result = await runAgentLoopDispatched('conv-1', 'more instructions');

        expect(result).toEqual({ reason: 'enqueued' });
        expect(enqueueUserInputMock).toHaveBeenCalledWith('conv-1', 'more instructions');
        expect(sidecarRequestMock).not.toHaveBeenCalled();
        expect(notifySidecar).not.toHaveBeenCalledWith('agent.enqueueInput', expect.anything());
      });

      it('refuses to enqueue a restricted recovery into an existing in-process run', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', messages: [], status: 'running' });
        hasAbortControllerMock.mockReturnValue(true);

        const result = await runAgentLoopDispatched('conv-1', 'continue with computer use', {
          blockedTools: ['run_command'],
          requireNewRun: true,
        });

        expect(result).toEqual({
          reason: 'error',
          error: 'A restricted recovery run cannot join an existing agent loop',
          messageTaken: false,
        });
        expect(enqueueUserInputMock).not.toHaveBeenCalled();
        expect(sidecarRequestMock).not.toHaveBeenCalled();
      });

      it('claims the conversation before async prompt preprocessing so a rapid second send is queued', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const controller = new AbortController();
        const orchestration = deferred<{
          route: { type: 'general'; name: string; cleanInput: string };
          systemPromptSections: never[];
        }>();
        let status: 'idle' | 'running' = 'idle';
        getConversationMock.mockImplementation(() => ({
          id: 'conv-1',
          title: 't',
          messages: [],
          status,
        }));
        getAbortControllerMock.mockReturnValue(controller);
        hasAbortControllerMock.mockReturnValue(true);
        chatDeltaSetConversationStatusMock.mockImplementation((_id, next) => {
          status = next as 'idle' | 'running';
        });
        precomputeOrchestrationMock.mockReturnValue(orchestration.promise);
        sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

        const first = runAgentLoopDispatched('conv-1', 'first');
        await waitForCall(precomputeOrchestrationMock);
        expect(status).toBe('running');

        const second = await runAgentLoopDispatched('conv-1', 'second');
        expect(second).toEqual({ reason: 'enqueued' });
        expect(enqueueUserInputMock).toHaveBeenCalledWith('conv-1', 'second');
        expect(sidecarRequestMock).not.toHaveBeenCalled();

        orchestration.resolve({
          route: { type: 'general', name: 'general', cleanInput: 'first' },
          systemPromptSections: [],
        });
        await expect(first).resolves.toEqual({ reason: 'completed' });
        expect(sidecarRequestMock).toHaveBeenCalledTimes(1);
      });

      it('rejects an image send while a run is active instead of starting a second agent run', async () => {
        const { runAgentLoopDispatched, registerRunSession } = await importFresh();
        registerRunSession('run-existing', makeSession({ conversationId: 'conv-1' }));
        sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

        const result = await runAgentLoopDispatched('conv-1', 'look at this', { images: [{ id: 'i1', data: 'x', mediaType: 'image/png' }] });

        expect(notifySidecar).not.toHaveBeenCalledWith('agent.enqueueInput', expect.anything());
        expect(sidecarRequestMock).not.toHaveBeenCalled();
        expect(result).toEqual({
          reason: 'error',
          error: '请等待当前任务结束后再发送附件，草稿已为你保留。',
          messageTaken: false,
        });
      });

      it('rejects a headless caller when the conversation already has a live run', async () => {
        const { runAgentLoopDispatched, registerRunSession } = await importFresh();
        isInteractiveDesktopMock.mockReturnValue(false);
        registerRunSession('run-existing', makeSession({ conversationId: 'conv-1' }));
        sidecarRequestMock.mockResolvedValue({ reason: 'completed' });

        const result = await runAgentLoopDispatched('conv-1', 'scheduled prompt');

        expect(notifySidecar).not.toHaveBeenCalledWith('agent.enqueueInput', expect.anything());
        expect(sidecarRequestMock).not.toHaveBeenCalled();
        expect(result).toEqual({
          reason: 'error',
          error: '当前会话已有任务在运行，请等待结束后再启动新任务。',
          messageTaken: false,
        });
      });
    });

    describe('a conversation held while a redo prepares', () => {
      async function flushMicrotasks(times = 30): Promise<void> {
        for (let i = 0; i < times; i++) await Promise.resolve();
      }

      it('a dispatch for a held conversation waits for the release, then joins the run that started', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const { holdConversationStarts } = await import('./conversationStartHold');
        const orchestration = deferred<{
          route: { type: 'general'; name: string; cleanInput: string };
          systemPromptSections: never[];
        }>();
        const agentRun = deferred<{ reason: 'completed' }>();
        precomputeOrchestrationMock.mockReturnValue(orchestration.promise);
        sidecarRequestMock.mockReturnValue(agentRun.promise);
        const hold = holdConversationStarts('conv-1');
        expect(hold).not.toBeNull();

        const redo = runAgentLoopDispatched('conv-1', 'first', { startHold: hold! });
        await waitForCall(precomputeOrchestrationMock);

        let otherResult: unknown;
        const other = runAgentLoopDispatched('conv-1', 'hi').then((result) => { otherResult = result; return result; });
        await flushMicrotasks();
        expect(otherResult).toBeUndefined();
        expect(enqueueUserInputMock).not.toHaveBeenCalled();
        expect(agentStartRequestMock).not.toHaveBeenCalled();

        orchestration.resolve({
          route: { type: 'general', name: 'general', cleanInput: 'first' },
          systemPromptSections: [],
        });
        await waitForCall(agentStartRequestMock);

        await expect(other).resolves.toEqual({ reason: 'enqueued' });
        expect(enqueueUserInputMock).toHaveBeenCalledWith('conv-1', 'hi');
        expect(agentStartRequestMock).toHaveBeenCalledTimes(1);

        agentRun.resolve({ reason: 'completed' });
        await expect(redo).resolves.toEqual({ reason: 'completed' });
        expect(holdConversationStarts('conv-1')).not.toBeNull();
      });

      it('the dispatch that holds the hold is not made to wait', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const { holdConversationStarts } = await import('./conversationStartHold');
        sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
        const hold = holdConversationStarts('conv-1');
        expect(hold).not.toBeNull();

        await expect(runAgentLoopDispatched('conv-1', 'first', { startHold: hold! })).resolves.toEqual({ reason: 'completed' });

        expect(agentStartRequestMock).toHaveBeenCalledTimes(1);
        expect(enqueueUserInputMock).not.toHaveBeenCalled();
      });

      it('releases the hold when the dispatch returns before a run is registered', async () => {
        const { runAgentLoopDispatched, registerRunSession } = await importFresh();
        const { holdConversationStarts } = await import('./conversationStartHold');
        registerRunSession('run-live', makeSession({ conversationId: 'conv-1' }));
        const hold = holdConversationStarts('conv-1');
        expect(hold).not.toBeNull();

        await expect(runAgentLoopDispatched('conv-1', 'first', { startHold: hold! })).resolves.toEqual({ reason: 'enqueued' });

        expect(holdConversationStarts('conv-1')).not.toBeNull();
      });
    });

    describe('agent.start from the ledger (#549 P2a)', () => {
      const LONG_HISTORY = [
        { id: 'old-u', role: 'user', content: '很长的历史'.repeat(2_000), timestamp: 1 },
        { id: 'old-a', role: 'assistant', content: '很长的回答'.repeat(2_000), timestamp: 2 },
      ];

      function historyUnavailableRejection(reason = 'watermark_beyond_file') {
        return Object.assign(new Error('Sidecar error -32010: history_unavailable'), {
          code: -32010,
          data: { code: 'history_unavailable', reason, uptoBytes: 4096, fileBytes: 1024 },
        });
      }

      beforeEach(() => {
        sidecarHasCapabilityMock.mockReturnValue(true);
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', status: 'idle', messages: LONG_HISTORY });
        sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
      });

      it('sends no messages, names the ledger watermark, and digests the wire form', async () => {
        const { runAgentLoopDispatched, buildAgentRunPayloadDigest } = await importFresh();

        await expect(runAgentLoopDispatched('conv-1', 'hello')).resolves.toEqual({ reason: 'completed' });

        const start = agentStartRequestMock.mock.calls[0][0] as unknown as {
          payloadDigest: string;
          history?: unknown;
          conversationSnapshot: { id: string; title: string; messages: unknown[] };
          userMessage: string;
        };
        expect(start.conversationSnapshot.messages).toEqual([]);
        expect(start.conversationSnapshot).toMatchObject({ id: 'conv-1', title: 't' });
        expect(start.history).toEqual({ source: 'ledger', ledgerWatermark: 4096 });
        expect(start.userMessage).toBe('hello');
        expect(start.payloadDigest).toBe(buildAgentRunPayloadDigest(start));
        expect(JSON.stringify(start)).not.toContain('很长的历史');
        expect(takeLedgerHistoryPointMock).toHaveBeenCalledWith('conv-1');
        expect(delegatedMediaStoreMocks.persistDelegatedMedia).not.toHaveBeenCalled();
        expect(traceRuntimeEventMock).toHaveBeenCalledWith('renderer.agent_params_build_completed', expect.objectContaining({
          ledgerWatermarkBytes: 4096,
        }));
      });

      it('sends the conversation\'s active skills resolved against the shell skill index', async () => {
        getConversationMock.mockReturnValue({
          id: 'conv-1', title: 't', status: 'idle', messages: LONG_HISTORY, activeSkills: ['docx'],
        });
        const { runAgentLoopDispatched } = await importFresh();

        await runAgentLoopDispatched('conv-1', 'hello');

        const start = agentStartRequestMock.mock.calls[0][0] as unknown as { activeSkillInfoSnapshot: unknown };
        expect(start.activeSkillInfoSnapshot).toEqual([{ name: 'docx', blockedTools: ['blocked-by-docx'] }]);
      });

      it('takes the history point after the routed user row has been persisted', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const order: string[] = [];
        chatStoreUpdateUserMessageRunMock.mockImplementation((_conv: string, _id: string, patch: { state: string }) => {
          order.push(`row:${patch.state}`);
        });
        waitForConversationPersistenceMock.mockImplementation(async () => { order.push('barrier'); });
        takeLedgerHistoryPointMock.mockImplementation(async () => {
          order.push('history-point');
          return { ledgerWatermark: 4096, promotedSnapshotEntries: 0 };
        });

        await runAgentLoopDispatched('conv-1', 'hello');

        const routedRow = order.indexOf('row:pending');
        const point = order.indexOf('history-point');
        expect(routedRow).toBeGreaterThan(-1);
        expect(order.slice(routedRow, point)).toContain('barrier');
        expect(order.filter((entry) => entry === 'history-point')).toHaveLength(1);
      });

      it('reuses the pending handoff row and its run identity before starting the sidecar', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const id = 'handoff-existing-turn';
        const content = 'Check the numbers';
        getConversationMock.mockReturnValue({ id: 'conv-1', title: 't', status: 'idle', messages: [
          { id, role: 'user', content, timestamp: 1, runId: id, clientMessageId: id, runState: 'pending' },
        ] });
        const onHandoffDispatchReady = vi.fn();

        await expect(runAgentLoopDispatched('conv-1', content, { handoffMessageId: id, loopId: id, onHandoffDispatchReady }))
          .resolves.toEqual({ reason: 'completed' });

        expect(chatStoreAddMessageMock).not.toHaveBeenCalled();
        expect(chatStoreUpdateUserMessageRunMock).toHaveBeenCalledWith('conv-1', id, { state: 'pending' });
        expect(waitForConversationPersistenceMock.mock.invocationCallOrder[0]).toBeLessThan(onHandoffDispatchReady.mock.invocationCallOrder[0]);
        expect(onHandoffDispatchReady.mock.invocationCallOrder[0]).toBeLessThan(agentStartRequestMock.mock.invocationCallOrder[0]);
        expect(agentStartRequestMock.mock.calls[0][0]).toMatchObject({
          runId: id, clientMessageId: id, options: { prePersistedUserMessageId: id },
        });
      });

      it('agent.run carries three ids and nothing else', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        await runAgentLoopDispatched('conv-1', 'hello');
        const start = agentStartRequestMock.mock.calls[0][0] as unknown as { runId: string; clientMessageId: string; payloadDigest: string };
        const run = sidecarRequestMock.mock.calls.find((call) => call[0] === 'agent.run')?.[1];
        expect(run).toEqual({ runId: start.runId, clientMessageId: start.clientMessageId, payloadDigest: start.payloadDigest });
        expect(new TextEncoder().encode(JSON.stringify(run)).byteLength).toBeLessThan(1024);
      });

      it('replays agent.run in the same compact form the start chose', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        sidecarRequestMock.mockRejectedValueOnce(new Error('Sidecar process closed'));
        sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
        runGetStateRequestMock.mockImplementation((params: { runId: string }) => Promise.resolve({
          version: 1,
          runId: params.runId,
          state: 'accepted',
        }));

        await runAgentLoopDispatched('conv-1', 'hello');

        const runs = sidecarRequestMock.mock.calls.filter((call) => call[0] === 'agent.run').map((call) => call[1]);
        expect(runs).toHaveLength(2);
        for (const run of runs) {
          expect(Object.keys(run as Record<string, unknown>).sort()).toEqual(['clientMessageId', 'payloadDigest', 'runId']);
        }
      });

      // Contract with the sidecar's support switch (Task 3): a sidecar started
      // with ABU_AGENT_START_PROTOCOL=1 announces no ledger-history capability,
      // and the capability is the only thing this side looks at.
      it('without the capability it sends the form that carries the messages', async () => {
        sidecarHasCapabilityMock.mockReturnValue(false);
        const { runAgentLoopDispatched } = await importFresh();
        await runAgentLoopDispatched('conv-1', 'hello');
        const start = agentStartRequestMock.mock.calls[0][0] as unknown as { history?: unknown; conversationSnapshot: { messages: unknown[] } };
        expect(start.history).toBeUndefined();
        expect(start.conversationSnapshot.messages).toHaveLength(2);
        expect(takeLedgerHistoryPointMock).not.toHaveBeenCalled();
        const run = sidecarRequestMock.mock.calls.find((call) => call[0] === 'agent.run')?.[1];
        expect(run).toBe(agentStartRequestMock.mock.calls[0][0]);
        expect(sidecarHasCapabilityMock).toHaveBeenCalledWith('agent.start.history-from-ledger');
      });

      it('asks for the capability once per dispatch, so one dispatch never mixes the two forms', async () => {
        // The capability disappears (a sidecar restart) right after the form was chosen.
        sidecarHasCapabilityMock.mockReturnValueOnce(true).mockReturnValue(false);
        const { runAgentLoopDispatched } = await importFresh();
        await runAgentLoopDispatched('conv-1', 'hello');
        const start = agentStartRequestMock.mock.calls[0][0] as unknown as { runId: string; history?: unknown };
        const run = sidecarRequestMock.mock.calls.find((call) => call[0] === 'agent.run')?.[1] as Record<string, unknown>;
        expect(start.history).toEqual({ source: 'ledger', ledgerWatermark: 4096 });
        expect(Object.keys(run).sort()).toEqual(['clientMessageId', 'payloadDigest', 'runId']);
        expect(sidecarHasCapabilityMock).toHaveBeenCalledTimes(1);
      });

      it('history_unavailable ends the send as a dispatch failure with the reason line, asked once', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        agentStartRequestMock.mockRejectedValue(historyUnavailableRejection());

        const result = await runAgentLoopDispatched('conv-1', 'hello');

        expect(result).toEqual({
          reason: 'error',
          error: '读取对话记录失败',
          messageTaken: true,
          runErrorKind: 'dispatch_failed',
        });
        expect(chatStoreUpdateUserMessageRunMock).toHaveBeenLastCalledWith('conv-1', expect.any(String), {
          state: 'failed', error: '读取对话记录失败', errorKind: 'dispatch_failed',
        });
        expect(agentStartRequestMock).toHaveBeenCalledTimes(1);
        expect(runGetStateRequestMock).not.toHaveBeenCalled();
        expect(sidecarRequestMock.mock.calls.some((call) => call[0] === 'agent.run')).toBe(false);
        expect(runAgentLoopMock).not.toHaveBeenCalled();
        expect(traceRuntimeEventMock).toHaveBeenCalledWith('renderer.agent_run_failed', expect.objectContaining({
          stage: 'history_unavailable',
          errorType: 'history_unavailable',
          reason: 'watermark_beyond_file',
          ledgerWatermarkBytes: 4096,
          ledgerFileBytes: 1024,
        }));
        expect(finishRuntimeRunMock).toHaveBeenCalledTimes(1);
      });

      it('after history_unavailable the next send starts a fresh run with a fresh history point', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        agentStartRequestMock.mockRejectedValueOnce(historyUnavailableRejection('ledger_unreadable'));
        await runAgentLoopDispatched('conv-1', 'hello', { initiatedBy: 'user' });
        takeLedgerHistoryPointMock.mockResolvedValue({ ledgerWatermark: 8192, promotedSnapshotEntries: 0 });

        const retried = await runAgentLoopDispatched('conv-1', 'hello', { initiatedBy: 'user' });

        expect(retried).toEqual({ reason: 'completed' });
        const [first, second] = agentStartRequestMock.mock.calls.map((call) => call[0] as unknown as {
          runId: string; history: { ledgerWatermark: number };
        });
        expect(second.runId).not.toBe(first.runId);
        expect(second.history.ledgerWatermark).toBe(8192);
      });

      it('a rejected write of the routed user row fails the dispatch before any history point is taken', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        waitForConversationPersistenceMock
          .mockResolvedValueOnce(undefined) // the pending row added before the venue wait
          .mockRejectedValueOnce(new Error('disk unavailable')); // the routed row, inside buildAgentRunParams

        const result = await runAgentLoopDispatched('conv-1', 'hello');

        expect(result).toMatchObject({ reason: 'error', messageTaken: true, runErrorKind: 'dispatch_failed' });
        expect(takeLedgerHistoryPointMock).not.toHaveBeenCalled();
        expect(agentStartRequestMock).not.toHaveBeenCalled();
      });

      it('a rejected history point is a dispatch failure; nothing is sent', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        takeLedgerHistoryPointMock.mockRejectedValue(new Error('disk full'));
        const result = await runAgentLoopDispatched('conv-1', 'hello');
        expect(result).toMatchObject({ reason: 'error', runErrorKind: 'dispatch_failed', error: 'disk full' });
        expect(agentStartRequestMock).not.toHaveBeenCalled();
      });

      it('a ledger that cannot be brought level ends the send with the same reason line', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        takeLedgerHistoryPointMock.mockRejectedValue(Object.assign(
          new Error('ledger history point: "conv-1" armed a new revision in each of 3 rounds'),
          { name: 'LedgerHistoryPointError' },
        ));

        const result = await runAgentLoopDispatched('conv-1', 'hello');

        expect(result).toMatchObject({
          reason: 'error',
          runErrorKind: 'dispatch_failed',
          error: '读取对话记录失败',
        });
        expect(agentStartRequestMock).not.toHaveBeenCalled();
      });

      it('an image that never reached disk is refused before dispatch', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        buildUserMessageContentMock.mockResolvedValue([
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          { type: 'text', text: 'look' },
        ]);

        const result = await runAgentLoopDispatched('conv-1', 'look', {
          images: [{ id: 'image-1', data: 'AAAA', mediaType: 'image/png' }],
        });

        expect(result).toMatchObject({
          reason: 'error',
          runErrorKind: 'dispatch_failed',
          error: '消息未能写入磁盘，阿布没有启动任务。请检查磁盘权限后重试。',
        });
        expect(takeLedgerHistoryPointMock).not.toHaveBeenCalled();
        expect(agentStartRequestMock).not.toHaveBeenCalled();
      });

      it('an image with a file on disk is dispatched, and its bytes stay off the wire', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        buildUserMessageContentMock.mockResolvedValue([
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' }, filePath: '/sessions/conv-1/outputs/images/a.png' },
          { type: 'text', text: 'look' },
        ]);
        await runAgentLoopDispatched('conv-1', 'look', { images: [{ id: 'image-1', data: 'AAAA', mediaType: 'image/png' }] });
        expect(agentStartRequestMock).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(agentStartRequestMock.mock.calls[0][0])).not.toContain('AAAA');
      });

      it('an image without a file on disk still reaches the sidecar on the form that carries the messages', async () => {
        sidecarHasCapabilityMock.mockReturnValue(false);
        const { runAgentLoopDispatched } = await importFresh();
        buildUserMessageContentMock.mockResolvedValue([
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          { type: 'text', text: 'look' },
        ]);

        await runAgentLoopDispatched('conv-1', 'look', {
          images: [{ id: 'image-1', data: 'AAAA', mediaType: 'image/png' }],
        });

        expect(agentStartRequestMock).toHaveBeenCalledTimes(1);
      });

      it('a stop while the history point is pending ends the send before anything is dispatched', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        const controller = new AbortController();
        getAbortControllerMock.mockReturnValue(controller);
        const point = deferred<{ ledgerWatermark: number; promotedSnapshotEntries: number }>();
        takeLedgerHistoryPointMock.mockReturnValue(point.promise);

        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(takeLedgerHistoryPointMock);
        controller.abort();
        // The point settles after the stop: a watermark nobody asked for any more.
        point.resolve({ ledgerWatermark: 4096, promotedSnapshotEntries: 0 });

        await expect(running).resolves.toEqual({ reason: 'aborted' });
        expect(agentStartRequestMock).not.toHaveBeenCalled();
        expect(sidecarRequestMock).not.toHaveBeenCalled();
        expect(runAgentLoopMock).not.toHaveBeenCalled();
        expect(chatStoreUpdateUserMessageRunMock).toHaveBeenLastCalledWith('conv-1', expect.any(String), {
          state: 'interrupted',
        });
        expect(clearAbortControllerMock).toHaveBeenLastCalledWith('conv-1');
        expect(chatDeltaSetConversationStatusMock).toHaveBeenLastCalledWith('conv-1', 'idle');
        expect(finishRuntimeRunMock).toHaveBeenCalledTimes(1);
      });

      it('a stop while the v2 agent.start is unanswered aborts that run', async () => {
        const { runAgentLoopDispatched, getRunSession } = await importFresh();
        const controller = new AbortController();
        getAbortControllerMock.mockReturnValue(controller);
        const start = deferred<unknown>();
        agentStartRequestMock.mockReturnValue(start.promise);
        sidecarRequestMock.mockImplementation((method: string) => (method === 'agent.abort'
          ? Promise.resolve({ accepted: true, state: 'aborting' })
          : Promise.resolve({ reason: 'completed' })));

        const running = runAgentLoopDispatched('conv-1', 'hello');
        await waitForCall(agentStartRequestMock);
        const runId = (agentStartRequestMock.mock.calls[0][0] as { runId: string }).runId;
        controller.abort();
        for (let i = 0; i < 30 && !sidecarRequestMock.mock.calls.some((c) => c[0] === 'agent.abort'); i++) {
          await Promise.resolve();
        }
        // The transport gives up on the unanswered start after the stop.
        start.reject(new Error('Sidecar request "agent.start" aborted'));

        await expect(running).resolves.toMatchObject({ reason: 'aborted' });
        expect(sidecarRequestMock).toHaveBeenCalledWith('agent.abort', { runId }, 1_000);
        expect(sidecarRequestMock.mock.calls.some((call) => call[0] === 'agent.run')).toBe(false);
        expect(runAgentLoopMock).not.toHaveBeenCalled();
        expect(chatStoreUpdateUserMessageRunMock).toHaveBeenCalledWith('conv-1', expect.any(String), expect.objectContaining({
          state: 'interrupted',
        }));
        expect(getRunSession(runId)).toBeUndefined();
        expect(finishRuntimeRunMock).toHaveBeenCalledTimes(1);
      });

      it('transport recovery re-sends the same start and then the compact run', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        sidecarRequestMock.mockRejectedValueOnce(new Error('Sidecar process closed'));
        sidecarRequestMock.mockResolvedValue({ reason: 'completed' });
        runGetStateRequestMock.mockImplementation((params: { runId: string }) => Promise.resolve({
          version: 1,
          runId: params.runId,
          state: 'not_found',
        }));

        await expect(runAgentLoopDispatched('conv-1', 'hello')).resolves.toEqual({ reason: 'completed' });

        expect(agentStartRequestMock).toHaveBeenCalledTimes(2);
        const [first, second] = agentStartRequestMock.mock.calls.map((call) => call[0] as unknown as {
          history: { source: string; ledgerWatermark: number }; payloadDigest: string;
        });
        // The frozen params, sent again: the same watermark and the same digest,
        // so the replacement process starts the turn from the same history.
        expect(second).toBe(first);
        expect(second.history).toEqual({ source: 'ledger', ledgerWatermark: 4096 });
        expect(second.payloadDigest).toBe(first.payloadDigest);
        expect(takeLedgerHistoryPointMock).toHaveBeenCalledTimes(1);
        const runs = sidecarRequestMock.mock.calls.filter((call) => call[0] === 'agent.run').map((call) => call[1]);
        expect(runs).toHaveLength(2);
        for (const run of runs) {
          expect(Object.keys(run as Record<string, unknown>).sort()).toEqual(['clientMessageId', 'payloadDigest', 'runId']);
        }
        expect(runAgentLoopMock).not.toHaveBeenCalled();
      });

      it('payload_too_large on a v2 start gives the oversize row, unqueried and unreplayed', async () => {
        // Still reachable on this form: `userMessage` and the route's clean
        // input carry the turn's own text.
        const { runAgentLoopDispatched } = await importFresh();
        agentStartRequestMock.mockRejectedValue(new Error('payload_too_large {"code":"payload_too_large","bytes":9,"limit":8,"method":"agent.start"}'));

        const result = await runAgentLoopDispatched('conv-1', 'hello');

        expect(result).toMatchObject({
          reason: 'error',
          error: '这段对话太长，无法继续。',
          messageTaken: true,
          runErrorKind: 'payload_too_large',
          stopReason: 'payload_too_large',
        });
        expect(chatStoreUpdateUserMessageRunMock).toHaveBeenLastCalledWith('conv-1', expect.any(String), {
          state: 'failed', error: '这段对话太长，无法继续。', errorKind: 'payload_too_large',
        });
        expect(traceRuntimeEventMock).toHaveBeenCalledWith('renderer.agent_run_failed', expect.objectContaining({
          stage: 'payload_too_large', errorType: 'payload_too_large',
        }));
        expect(agentStartRequestMock).toHaveBeenCalledTimes(1);
        expect(runGetStateRequestMock).not.toHaveBeenCalled();
        expect(runAgentLoopMock).not.toHaveBeenCalled();
        expect(finishRuntimeRunMock).toHaveBeenCalledTimes(1);
      });

      it('history_unavailable leaves queued follow-ups paused and releases ownership', async () => {
        const { runAgentLoopDispatched, getRunSession } = await importFresh();
        agentStartRequestMock.mockRejectedValue(historyUnavailableRejection());
        dequeueNextUserInputMock.mockReturnValue({ id: 'q1', text: 'queued follow-up', timestamp: 1 });
        getQueuedInputsMock.mockReturnValue([{ id: 'q1', text: 'queued follow-up', timestamp: 1 }]);

        const result = await runAgentLoopDispatched('conv-1', 'hello', { initiatedBy: 'user' });

        expect(result.reason).toBe('error');
        expect(dequeueNextUserInputMock).not.toHaveBeenCalled();
        expect(pauseUserInputQueueMock).toHaveBeenCalledWith('conv-1');
        expect(chatStoreAddMessageMock).toHaveBeenCalledTimes(1);
        expect(chatStoreAddMessageMock).toHaveBeenCalledWith('conv-1', expect.objectContaining({ content: 'hello' }));
        expect(runAgentLoopMock).not.toHaveBeenCalled();
        // The failed run's session and controller are gone, so the next send
        // starts a real run instead of joining a dead one.
        const failedRunId = (chatStoreAddMessageMock.mock.calls[0][1] as { runId: string }).runId;
        expect(getRunSession(failedRunId)).toBeUndefined();
        expect(clearAbortControllerMock).toHaveBeenCalledWith('conv-1', expect.any(AbortController));
      });

      it('a ledger that cannot be brought level is traced as the same root cause with its own reason', async () => {
        const { runAgentLoopDispatched } = await importFresh();
        takeLedgerHistoryPointMock.mockRejectedValue(Object.assign(
          new Error('ledger history point: "conv-1" armed a new revision in each of 3 rounds'),
          { name: 'LedgerHistoryPointError' },
        ));

        await runAgentLoopDispatched('conv-1', 'hello');

        const failure = traceRuntimeEventMock.mock.calls
          .find((call) => call[0] === 'renderer.agent_run_failed')?.[1] as Record<string, unknown>;
        expect(failure).toMatchObject({ stage: 'history_unavailable', reason: 'ledger_not_level', outcome: 'error' });
        // Nothing was measured on this side, so no byte count is reported.
        expect(failure).not.toHaveProperty('ledgerWatermarkBytes');
        expect(failure).not.toHaveProperty('ledgerFileBytes');
      });

      it('budgets the acknowledgement for the ledger the sidecar has to read', async () => {
        const { agentStartAckBudgetMs } = await importFresh();
        const MIB = 1024 * 1024;

        expect([0, 1, MIB, 45 * MIB, 128 * MIB].map((watermark) => agentStartAckBudgetMs(1024, watermark)))
          .toEqual([3_100, 3_200, 3_200, 7_600, 15_900]);
        // The request's own bytes and the ledger's bytes are both paid for.
        expect(agentStartAckBudgetMs(8 * MIB, 45 * MIB)).toBe(8_300);
        // A start that carries its messages names no ledger.
        expect(agentStartAckBudgetMs(8 * MIB)).toBe(3_800);
      });

      it('a start answered after 5 s is accepted for a 45 MiB ledger and times out for a small one', async () => {
        // Stands in for sidecarManager.request: apply the caller's budget to the
        // encoded size the request carries, then race the reply against it.
        const answerAfter5s = (params: { runId: string; clientMessageId: string }, budget: unknown) =>
          new Promise((resolve, reject) => {
            const budgetMs = typeof budget === 'function'
              ? (budget as (bytes: number) => number)(1024)
              : (budget as number);
            setTimeout(() => resolve({
              version: 1,
              runId: params.runId,
              clientMessageId: params.clientMessageId,
              acceptedAt: 1,
              state: 'accepted',
              replay: false,
            }), 5_000);
            setTimeout(() => reject(new Error(`Sidecar request "agent.start" timed out after ${budgetMs}ms`)), budgetMs);
          });

        vi.useFakeTimers();
        const { runAgentLoopDispatched } = await importFresh();
        agentStartRequestMock.mockImplementation(answerAfter5s);
        takeLedgerHistoryPointMock.mockResolvedValue({ ledgerWatermark: 45 * 1024 * 1024, promotedSnapshotEntries: 0 });

        const large = runAgentLoopDispatched('conv-1', 'hello');
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(large).resolves.toEqual({ reason: 'completed' });
        expect(agentStartRequestMock).toHaveBeenCalledTimes(1);

        agentStartRequestMock.mockClear();
        takeLedgerHistoryPointMock.mockResolvedValue({ ledgerWatermark: 4096, promotedSnapshotEntries: 0 });

        // 3 100 ms for a small ledger, then the state query and one replay on
        // the same budget — past 5 000 ms, so the reply never wins.
        const small = runAgentLoopDispatched('conv-1', 'hello');
        await vi.advanceTimersByTimeAsync(15_000);
        await expect(small).resolves.toMatchObject({
          reason: 'error',
          runErrorKind: 'sidecar_unavailable',
        });
        expect(agentStartRequestMock).toHaveBeenCalledTimes(2);
      });
    });
  });
});
