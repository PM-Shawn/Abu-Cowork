/**
 * subagentRunner.ts — sidecar routing selector + run-session registry.
 *
 * Every test dynamically re-imports the module fresh (`vi.resetModules()` +
 * `await import('./subagentRunner')`) so each test starts with a clean
 * module-level `sessions` map and `handlersRegistered` flag — both are
 * singleton state inside the real module, and the "register handlers
 * exactly once" / "capture the ONE registered tool.invoke handler" tests
 * need that isolation.
 */
import { describe, it, expect, expectTypeOf, vi, beforeAll, beforeEach } from 'vitest';
import type { SubagentDefinition, ToolExecutionContext } from '../../types';
import type { SubagentLoopOptions } from './subagentLoop';
import type { SubagentRunParams } from './subagentRunner';
import { buildTriggerRunPermissionCeiling, isRunPermissionCeiling } from '../permissions/runPermissionCeiling';
import { mayOpenPastConversations } from '../permissions/imSenderTrust';

// ── Mocked dependencies (thin forwarding factories over stable outer
// vi.fn() proxies — survives vi.resetModules() per-test re-import, same
// pattern as sidecarManager.test.ts) ──────────────────────────────────────

const getSidecarStatus = vi.fn();
const sidecarRequestMock = vi.fn();
const notifySidecar = vi.fn();
const onSidecarRequest = vi.fn();
const onSidecarNotification = vi.fn();
class MockSidecarRequestError extends Error {
  code: number;
  data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

vi.mock('../sidecar/sidecarManager', () => ({
  getSidecarStatus: (...a: unknown[]) => getSidecarStatus(...a),
  request: (...a: unknown[]) => sidecarRequestMock(...a),
  notifySidecar: (...a: unknown[]) => notifySidecar(...a),
  onSidecarRequest: (...a: unknown[]) => onSidecarRequest(...a),
  onSidecarNotification: (...a: unknown[]) => onSidecarNotification(...a),
  SidecarRequestError: MockSidecarRequestError,
}));

// #549: the venue is an ENVIRONMENT choice, never a failure fallback. The
// default mirrors the old status-derived routing so the existing suite keeps
// exercising both venues; a test that needs "Electron, but the sidecar is not
// ready yet" overrides `inProcessEnvironmentMock` directly (a `vi.spyOn` on a
// factory-mocked module namespace is not reliable in this Vitest version).
const inProcessEnvironmentMock = vi.fn(() => getSidecarStatus() !== 'running');
const waitForSidecarVenueMock = vi.fn().mockResolvedValue(undefined);
class MockSidecarUnavailableError extends Error {
  readonly reason: 'timeout' | 'failed';
  constructor(reason: 'timeout' | 'failed' = 'timeout') {
    super(`Agent sidecar unavailable (${reason})`);
    this.name = 'SidecarUnavailableError';
    this.reason = reason;
  }
}
vi.mock('../sidecar/sidecarReadiness', () => ({
  isInProcessAgentEnvironment: (...a: unknown[]) => inProcessEnvironmentMock(...a),
  waitForSidecarVenue: (...a: unknown[]) => waitForSidecarVenueMock(...a),
  SidecarUnavailableError: MockSidecarUnavailableError,
}));

const traceRuntimeEventMock = vi.fn();
vi.mock('../observability/runtimeTrace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../observability/runtimeTrace')>();
  return { ...actual, traceRuntimeEvent: (...a: unknown[]) => traceRuntimeEventMock(...a) };
});

const runSubagentLoopMock = vi.fn();
const modelPreflightMock = vi.fn();
vi.mock('./subagentLoop', () => {
  class SubagentResult {
    readonly text: string;
    readonly toolCallCount: number;
    readonly turnCount: number;
    readonly tokenUsage: { input: number; output: number };
    readonly duration: number;
    readonly stopReason: string;
    readonly upstream?: {
      status: number;
      error_type?: string;
      traceId?: string;
      summary?: string;
    };

    constructor(params: {
      text: string;
      toolCallCount: number;
      turnCount: number;
      tokenUsage: { input: number; output: number };
      duration: number;
      stopReason: string;
      upstream?: {
        status: number;
        error_type?: string;
        traceId?: string;
        summary?: string;
      };
    }) {
      this.text = params.text;
      this.toolCallCount = params.toolCallCount;
      this.turnCount = params.turnCount;
      this.tokenUsage = params.tokenUsage;
      this.duration = params.duration;
      this.stopReason = params.stopReason;
      this.upstream = params.upstream;
    }

    toString(): string {
      return this.text;
    }
  }

  const failure = (text: string) => new SubagentResult({
    text,
    toolCallCount: 0,
    turnCount: 0,
    tokenUsage: { input: 0, output: 0 },
    duration: 0,
    stopReason: 'error',
  });

  const malformedListFailure = (
    agentName: string,
    field: 'tools' | 'disallowed-tools',
    value: unknown,
  ): SubagentResult | null => {
    if (value === undefined) return null;
    if (!Array.isArray(value)) return failure(`${agentName}: ${field} must be a list`);
    const invalidPositions = value.flatMap((entry, index) => typeof entry === 'string' ? [] : [index + 1]);
    if (invalidPositions.length > 0) return failure(`${agentName}: invalid ${field} entries at ${invalidPositions.join(', ')}`);
    const emptyPositions = (value as string[]).flatMap((entry, index) => entry.trim() ? [] : [index + 1]);
    return emptyPositions.length > 0
      ? failure(`${agentName}: empty ${field} entries at ${emptyPositions.join(', ')}`)
      : null;
  };

  return {
    runSubagentLoop: (...a: unknown[]) => runSubagentLoopMock(...a),
    buildSubagentModelUnavailableFailure: (...a: unknown[]) => {
      const text = modelPreflightMock(...a) as string | null;
      return text === null ? null : failure(text);
    },
    SubagentResult,
    resolveSubagentInteractionMode: (options: Record<string, unknown>) => [
      'authorizationScopeId',
      'runPermissionCeiling',
      'imContext',
      'triggerId',
      'scheduledTaskId',
    ].some((field) => options[field] !== undefined) ? 'background' : 'foreground',
    buildSubagentMcpPreflightFailure: (
      agentDefinition: { name: string; tools?: unknown; disallowedTools?: unknown },
      availableTools: Array<{ name: string }>,
    ) => {
      const malformedTools = malformedListFailure(agentDefinition.name, 'tools', agentDefinition.tools);
      if (malformedTools) return malformedTools;
      const malformedDisallowedTools = malformedListFailure(
        agentDefinition.name,
        'disallowed-tools',
        agentDefinition.disallowedTools,
      );
      if (malformedDisallowedTools) return malformedDisallowedTools;

      const missing = (agentDefinition.tools as string[] | undefined)?.filter((pattern) =>
        pattern.includes('__')
        && !pattern.includes('*')
        && !availableTools.some((tool) => tool.name === pattern),
      ) ?? [];
      if (missing.length === 0) return null;
      const servers = [...new Set(missing.map((pattern) => pattern.split('__', 1)[0]))];
      return failure(`${agentDefinition.name}: missing ${missing.join(', ')} from ${servers.join(', ')}`);
    },
  };
});

const executeAnyToolMock = vi.fn().mockResolvedValue('tool result');
const getAllToolsMock = vi.fn().mockReturnValue([]);
vi.mock('./ports/toolInvoker', () => ({
  getToolInvoker: () => ({
    getAllTools: getAllToolsMock,
    executeAnyTool: (...a: unknown[]) => executeAnyToolMock(...a),
    toolResultToString: (r: unknown) => String(r),
  }),
}));

const checkToolApprovalMock = vi.fn().mockResolvedValue({ decision: 'allow' });
vi.mock('../tools/registry', () => ({
  checkToolApproval: (...a: unknown[]) => checkToolApprovalMock(...a),
}));

const resolvePreloadedSkillsMock = vi.fn();
vi.mock('./prompts/preloadedSkills', () => ({
  resolvePreloadedSkills: (...a: unknown[]) => resolvePreloadedSkillsMock(...a),
}));

const PRELOADED_SECTION = {
  text: '## Preloaded Skills\nguidance\n\n### weekly-report\nA report skill\n\nbody',
  resolved: ['weekly-report'],
  missing: [],
  truncated: [],
};

const delegatedMediaStoreMocks = vi.hoisted(() => ({
  persistDelegatedMedia: vi.fn(),
  readDelegatedMedia: vi.fn(),
}));
vi.mock('../subagent/delegatedMediaStore', () => ({
  persistDelegatedMedia: (...a: unknown[]) => delegatedMediaStoreMocks.persistDelegatedMedia(...a),
  readDelegatedMedia: (...a: unknown[]) => delegatedMediaStoreMocks.readDelegatedMedia(...a),
}));

const getSettingsSnapshotMock = vi.fn().mockReturnValue({ agentMaxTurns: 200 });
vi.mock('./ports/settingsReader', () => ({
  getSettingsReader: () => ({ getSnapshot: () => getSettingsSnapshotMock() }),
}));

const getCurrentPathMock = vi.fn().mockReturnValue('/tmp/workspace');
vi.mock('./ports/workspaceReader', () => ({
  getWorkspaceReader: () => ({ getCurrentPath: () => getCurrentPathMock() }),
}));

const getActiveApiKeyMock = vi.fn().mockReturnValue('sk-test');
const getActiveProviderMock = vi.fn().mockReturnValue({ id: 'p1', baseUrl: undefined, apiFormat: 'anthropic', models: [] });
const resolveAgentModelMock = vi.fn().mockReturnValue('claude-sonnet-4');
vi.mock('../../utils/settingsSelectors', () => ({
  getActiveApiKey: (...a: unknown[]) => getActiveApiKeyMock(...a),
  getActiveProvider: (...a: unknown[]) => getActiveProviderMock(...a),
  resolveAgentModel: (...a: unknown[]) => resolveAgentModelMock(...a),
}));

const resolveEffectiveLlmCredsMock = vi.fn().mockReturnValue({ apiKey: 'sk-test', baseUrl: undefined, forceOpenAiCompatible: false });
vi.mock('../enterprise/llm-resolver', () => ({
  resolveEffectiveLlmCreds: (...a: unknown[]) => resolveEffectiveLlmCredsMock(...a),
}));

const disposeRunBrowserViewsMock = vi.fn();
vi.mock('../browser/browserViewLifecycle', () => ({
  disposeRunBrowserViews: (...a: unknown[]) => disposeRunBrowserViewsMock(...a),
  disposeOwnedBrowserViews: vi.fn(),
  closeBrowserViews: vi.fn(),
}));

const releaseRunBrowserTabClaimsMock = vi.fn();
vi.mock('../browser/bridgeTabClaims', () => ({
  releaseRunBrowserTabClaims: (...a: unknown[]) => releaseRunBrowserTabClaimsMock(...a),
}));

const emitHookMock = vi.fn((event: unknown) => event);
vi.mock('./lifecycleHooks', () => ({
  emitHook: (...a: unknown[]) => emitHookMock(...a),
}));

// #549 FINAL copy (Shawn 2026-09-17). Kept as constants so the expectations
// below and the i18n mock can never drift apart.
const PAYLOAD_TOO_LARGE_COPY = '这段对话太长，无法继续。';
const SIDECAR_NOT_READY_COPY = '后台服务没有启动成功，这条消息还没有发出。可点重试。';
const GATEWAY_UNREACHABLE = '无法连接企业 AI 网关。';

vi.mock('../../i18n', () => ({
  getLocale: () => 'zh-CN',
  getI18n: () => ({
    chat: {
      subagent: {
        taskCancelled: '任务已取消',
        outputLimitIncomplete: '输出未完成',
        stoppedIncomplete: '已停止',
        cancelled: '已取消',
        hookBlocked: '被拦截',
        noContent: '无内容',
        mcpRequiredUnavailable: 'Error: 无法启动专家“{agentName}”：所需 MCP 工具当前不可用：{requirements}。请连接对应服务器（{servers}）并确认它提供这些工具后再委派。',
        invalidToolDeclarations: 'Error: 无法启动专家“{agentName}”：AGENT.md 的 tools 列表中第 {positions} 项不是字符串。请修正工具配置后重试。',
        invalidToolsField: 'Error: 无法启动专家“{agentName}”：AGENT.md 的 tools 必须是字符串列表，不能写成单个值或对象。请修正工具配置后重试。',
        invalidEmptyToolDeclarations: 'Error: 无法启动专家“{agentName}”：AGENT.md 的 tools 列表中第 {positions} 项为空。请删除或补全这些条目后重试。',
        invalidDisallowedToolDeclarations: 'Error: 无法启动专家“{agentName}”：AGENT.md 的 disallowed-tools 列表中第 {positions} 项不是字符串。请修正工具配置后重试。',
        invalidDisallowedToolsField: 'Error: 无法启动专家“{agentName}”：AGENT.md 的 disallowed-tools 必须是字符串列表，不能写成单个值或对象。请修正工具配置后重试。',
        invalidEmptyDisallowedToolDeclarations: 'Error: 无法启动专家“{agentName}”：AGENT.md 的 disallowed-tools 列表中第 {positions} 项为空。请删除或补全这些条目后重试。',
      },
      errorEmptyBody: '空响应',
      payloadTooLarge: PAYLOAD_TOO_LARGE_COPY,
      sidecarNotReady: SIDECAR_NOT_READY_COPY,
      gatewayUnreachable: GATEWAY_UNREACHABLE,
    },
  }),
  format: (template: string, values: Record<string, string | number>) =>
    template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`)),
}));

const agent: SubagentDefinition = {
  name: 'tester',
  description: 'd',
  systemPrompt: 'sys',
  filePath: '__preset__',
};

const TEST_MEDIA_REF = {
  id: 'media_reverse_test',
  sha256: 'a'.repeat(64),
  mediaType: 'image/png',
  bytes: 8,
} as const;

/** Deferred promise helper — lets a test control exactly when sidecarRequest() settles. */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function importFresh() {
  vi.resetModules();
  const mod = await import('./subagentRunner');
  return mod;
}

describe('subagentRunner', () => {
  it('preserves the execution contract across the wire-safe tool projection', async () => {
    const { toSerializableTool } = await importFresh();
    const wire = JSON.parse(JSON.stringify(toSerializableTool({
      name: 'computer', description: '', inputSchema: { type: 'object', properties: {} },
      execute: async () => '', execution: { presentation: 'computer-use' },
    })));
    expect(wire.execution).toEqual({ presentation: 'computer-use' });
    expect(wire.execute).toBeUndefined();
  });

  // Same cold-transform hazard as agentLoopRunner.test.ts: left in the first
  // test body, the first importFresh() here measured 2.7 s against the 5 s
  // testTimeout — and a timed-out body is not cancelled, so it keeps mutating
  // the shared mocks after vitest has moved on. Pay it under the 30 s
  // hookTimeout instead.
  beforeAll(async () => {
    await import('./subagentRunner');
  });

  beforeEach(() => {
    getSidecarStatus.mockReset();
    inProcessEnvironmentMock.mockReset();
    inProcessEnvironmentMock.mockImplementation(() => getSidecarStatus() !== 'running');
    waitForSidecarVenueMock.mockReset();
    waitForSidecarVenueMock.mockResolvedValue(undefined);
    traceRuntimeEventMock.mockReset();
    sidecarRequestMock.mockReset();
    notifySidecar.mockReset();
    onSidecarRequest.mockReset();
    onSidecarNotification.mockReset();
    runSubagentLoopMock.mockReset();
    runSubagentLoopMock.mockResolvedValue({ text: 'in-process result', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
    modelPreflightMock.mockReset();
    modelPreflightMock.mockReturnValue(null);
    executeAnyToolMock.mockReset();
    executeAnyToolMock.mockResolvedValue('tool result');
    checkToolApprovalMock.mockReset();
    checkToolApprovalMock.mockResolvedValue({ decision: 'allow' });
    resolvePreloadedSkillsMock.mockReset();
    resolvePreloadedSkillsMock.mockResolvedValue(null);
    delegatedMediaStoreMocks.persistDelegatedMedia.mockReset();
    delegatedMediaStoreMocks.persistDelegatedMedia.mockResolvedValue(TEST_MEDIA_REF);
    delegatedMediaStoreMocks.readDelegatedMedia.mockReset();
    getAllToolsMock.mockReset();
    getAllToolsMock.mockReturnValue([
      { name: 'read_file', description: 'reads a file', inputSchema: { type: 'object', properties: {} }, execute: async () => 'x' },
    ]);
    getSettingsSnapshotMock.mockReturnValue({ agentMaxTurns: 200 });
    getCurrentPathMock.mockReturnValue('/tmp/workspace');
    getActiveApiKeyMock.mockReturnValue('sk-test');
    getActiveProviderMock.mockReturnValue({ id: 'p1', baseUrl: undefined, apiFormat: 'anthropic', models: [] });
    resolveAgentModelMock.mockReturnValue('claude-sonnet-4');
    resolveEffectiveLlmCredsMock.mockReset();
    resolveEffectiveLlmCredsMock.mockReturnValue({ apiKey: 'sk-test', baseUrl: undefined, forceOpenAiCompatible: false });
    emitHookMock.mockClear();
    disposeRunBrowserViewsMock.mockReset();
    releaseRunBrowserTabClaimsMock.mockReset();
  });

  describe('wire projection contract', () => {
    it('keeps SubagentRunParams and SubagentLoopOptions projection fields explicit and exhaustive', async () => {
      const {
        SUBAGENT_RUN_WIRE_FIELDS,
        SUBAGENT_LOOP_OPTIONS_INTENTIONALLY_LOCAL_FIELDS,
      } = await importFresh();

      type WireField = typeof SUBAGENT_RUN_WIRE_FIELDS[number];
      type MissingRunParam = Exclude<keyof SubagentRunParams, WireField>;
      expectTypeOf<MissingRunParam>().toEqualTypeOf<never>();

      type LocalOnlyField = typeof SUBAGENT_LOOP_OPTIONS_INTENTIONALLY_LOCAL_FIELDS[number];
      type WireOptionField =
        | 'agent'
        | 'task'
        | 'context'
        | 'parentConversationSummary'
        | 'delegatedUserTurn'
        | 'delegatedMediaFallback'
        | 'parentConversationId'
        | 'parentLoopId'
        | 'parentUserMessageId'
        | 'persistParentToolImages'
        | 'imContext'
        | 'allowedTools'
        | 'blockedTools'
        | 'authorizationScopeId'
        | 'runPermissionCeiling'
        | 'triggerId'
        | 'scheduledTaskId'
        | 'preloadedSkills'
        | 'initiatedBy'
        | 'dispatchKey'
        | 'ownsUserTurn';
      type CoveredOptionField = WireOptionField | LocalOnlyField;
      type MissingLoopOption = Exclude<keyof SubagentLoopOptions, CoveredOptionField>;
      expectTypeOf<MissingLoopOption>().toEqualTypeOf<never>();

      expect(SUBAGENT_RUN_WIRE_FIELDS).toEqual([
        'runId',
        'agent',
        'task',
        'context',
        'parentConversationSummary',
        'delegatedUserTurn',
        'delegatedMediaFallback',
        'parentConversationId',
        'parentLoopId',
        'parentUserMessageId',
        'persistParentToolImages',
        'imContext',
        'allowedTools',
        'blockedTools',
        'authorizationScopeId',
        'runPermissionCeiling',
        'triggerId',
        'scheduledTaskId',
        'preloadedSkills',
        'initiatedBy',
        'dispatchKey',
        'ownsUserTurn',
        'locale',
        'uiStrings',
        'settingsSnapshot',
        'resolvedCreds',
        'tools',
        'workspacePathSnapshot',
      ]);
      expect(SUBAGENT_LOOP_OPTIONS_INTENTIONALLY_LOCAL_FIELDS).toEqual([
        'modelIdentity',
        'toolUseId',
        'continuation',
        'operationOwner',
        'signal',
        'commandConfirmCallback',
        'filePermissionCallback',
        'onProgress',
        'settingsReader',
        'liveSettingsReader',
        'toolInvoker',
        'capsPort',
        'workspaceReader',
        'skillCommandApprovalFactory',
        // U4: the parent run's browser-denial seam is a pair of functions —
        // shell-stamped into the trusted tool context, never serialized.
        'reportBrowserDenial',
        'reportBrowserAllow',
        // N6: run identity is shell-stamped into the trusted tool context, so
        // sending it would create a second, forgeable source of the same fact.
        'agentRunId',
        'teamApprovalDispatch',
      ]);
    });

    it('serializes every shell-side wire field onto subagent.run params and omits per-run ports', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text: 'done',
        toolCallCount: 0,
        turnCount: 1,
        tokenUsage: { input: 0, output: 0 },
        duration: 1,
        stopReason: 'completed',
      });
      const { SUBAGENT_RUN_WIRE_FIELDS, SUBAGENT_LOOP_OPTIONS_INTENTIONALLY_LOCAL_FIELDS, runSubagent } = await importFresh();
      const signal = new AbortController().signal;
      const commandConfirmCallback = vi.fn();
      const filePermissionCallback = vi.fn();
      const onProgress = vi.fn();

      await runSubagent({
        agent,
        task: 'wire everything serializable',
        context: 'ctx',
        parentConversationSummary: 'summary',
        parentConversationId: 'conv-1',
        persistParentToolImages: true,
        ownsUserTurn: true,
        imContext: { workspacePath: '/im/ws' } as never,
        allowedTools: ['read_*'],
        blockedTools: ['abu-browser__*'],
        authorizationScopeId: 'scope-wire',
        signal,
        commandConfirmCallback,
        filePermissionCallback,
        onProgress,
        settingsReader: { getSnapshot: () => ({ agentMaxTurns: 5 }) } as never,
        toolInvoker: {
          getAllTools: () => [],
          executeAnyTool: vi.fn(),
          toolResultToString: String,
        } as never,
        capsPort: { get: () => undefined, recordMaxOutputTokens: vi.fn(), recordContextWindow: vi.fn(), recordReasoningObserved: vi.fn() } as never,
        workspaceReader: { getCurrentPath: () => '/explicit/ws' } as never,
      });

      const wireParams = sidecarRequestMock.mock.calls[0][1] as Record<string, unknown>;
      expect(Object.keys(wireParams).sort()).toEqual([...SUBAGENT_RUN_WIRE_FIELDS].sort());
      expect(wireParams.workspacePathSnapshot).toBe('/im/ws');
      expect(wireParams.persistParentToolImages).toBe(true);
      expect(wireParams.ownsUserTurn).toBe(true);
      for (const localField of SUBAGENT_LOOP_OPTIONS_INTENTIONALLY_LOCAL_FIELDS) {
        expect(wireParams).not.toHaveProperty(localField);
      }
    });

    it('resolves declared skills shell-side and hands the section to the in-process loop', async () => {
      getSidecarStatus.mockReturnValue('stopped');
      resolvePreloadedSkillsMock.mockResolvedValue(PRELOADED_SECTION);
      const { runSubagent } = await importFresh();

      await runSubagent({ agent: { ...agent, skills: ['weekly-report'] }, task: 'preload me' });

      expect(resolvePreloadedSkillsMock).toHaveBeenCalledTimes(1);
      const loopOptions = runSubagentLoopMock.mock.calls[0][0] as SubagentLoopOptions;
      expect(loopOptions.preloadedSkills).toEqual(PRELOADED_SECTION);
    });

    it.each(['running', 'stopped'] as const)('cancels an invalidated owner during skill preparation in %s', async (venue) => {
      getSidecarStatus.mockReturnValue(venue);
      let releasePreparation!: (value: typeof PRELOADED_SECTION) => void;
      resolvePreloadedSkillsMock.mockReturnValue(new Promise((resolve) => { releasePreparation = resolve; }));
      let current = true;
      let invalidate: (() => void) | undefined;
      const unsubscribe = vi.fn();
      const { runSubagent } = await importFresh();
      const pending = runSubagent({
        agent: { ...agent, skills: ['weekly-report'] },
        task: 'prepare under the original account',
        operationOwner: {
          isCurrent: () => current,
          onInvalidated: (listener) => { invalidate = listener; return unsubscribe; },
        },
      });
      expect(resolvePreloadedSkillsMock).toHaveBeenCalledTimes(1);
      current = false;
      invalidate?.();
      releasePreparation(PRELOADED_SECTION);
      expect((await pending).stopReason).toBe('aborted');
      expect(sidecarRequestMock).not.toHaveBeenCalled();
      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(resolveEffectiveLlmCredsMock).not.toHaveBeenCalled();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('carries the resolved section across the sidecar wire', async () => {
      getSidecarStatus.mockReturnValue('running');
      resolvePreloadedSkillsMock.mockResolvedValue(PRELOADED_SECTION);
      sidecarRequestMock.mockResolvedValue({
        text: 'done', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed',
      });
      const { runSubagent } = await importFresh();

      await runSubagent({ agent: { ...agent, skills: ['weekly-report'] }, task: 'preload me' });

      const wireParams = sidecarRequestMock.mock.calls[0][1] as Record<string, unknown>;
      expect(wireParams.preloadedSkills).toEqual(PRELOADED_SECTION);
    });

    it('keeps a caller-supplied section instead of resolving a second time', async () => {
      getSidecarStatus.mockReturnValue('stopped');
      const { runSubagent } = await importFresh();

      await runSubagent({
        agent: { ...agent, skills: ['weekly-report'] },
        task: 'preload me',
        preloadedSkills: PRELOADED_SECTION,
      });

      expect(resolvePreloadedSkillsMock).not.toHaveBeenCalled();
      const loopOptions = runSubagentLoopMock.mock.calls[0][0] as SubagentLoopOptions;
      expect(loopOptions.preloadedSkills).toEqual(PRELOADED_SECTION);
    });

    it('sends only opaque delegated image metadata across the sidecar boundary', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text: 'done', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed',
      });
      const { runSubagent } = await importFresh();
      const delegatedUserTurn = {
        schemaVersion: 1,
        origin: { conversationId: 'conv-1', loopId: 'loop-1', messageId: 'user-1' },
        content: [
          { type: 'text', text: 'Inspect this image.' },
          { type: 'image', attachment: { id: 'attachment_opaque_1', sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 12 } },
        ],
      };

      await runSubagent({ agent, task: 'Describe the image.', delegatedUserTurn } as never);

      const wireParams = sidecarRequestMock.mock.calls[0][1] as Record<string, unknown>;
      expect(wireParams.delegatedUserTurn).toEqual(delegatedUserTurn);
      const payload = JSON.stringify(wireParams);
      expect(payload).not.toContain('data:image/');
      expect(payload).not.toMatch(/(?:\/Users\/|[A-Za-z]:\\\\Users\\\\)/);
    });

    it('preserves the trusted text-only fallback across the sidecar boundary', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text: 'done', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed',
      });
      const { runSubagent } = await importFresh();

      await runSubagent({ agent, task: 'Describe the image.', delegatedMediaFallback: 'text-only' });

      const wireParams = sidecarRequestMock.mock.calls[0][1] as Record<string, unknown>;
      expect(wireParams.delegatedMediaFallback).toBe('text-only');
    });
  });

  describe('routing', () => {
    it.each(['stopped', 'running'])('fails before %s runtime dispatch when the run model is no longer usable', async (sidecarStatus) => {
      getSidecarStatus.mockReturnValue(sidecarStatus);
      modelPreflightMock.mockReturnValue('model unavailable');
      const runSnapshot = { agentMaxTurns: 200, activeModel: { providerId: 'p-conv', modelId: 'conv-model' } };
      const liveSnapshot = { agentMaxTurns: 200, activeModel: { providerId: 'p-global', modelId: 'global-model' } };
      getSettingsSnapshotMock.mockReturnValue(liveSnapshot);
      const { runSubagent } = await importFresh();

      const result = await runSubagent({
        agent,
        task: 'do the thing',
        settingsReader: { getSnapshot: () => runSnapshot as never },
      });

      expect(result.stopReason).toBe('error');
      expect(result.text).toBe('model unavailable');
      expect(modelPreflightMock).toHaveBeenCalledWith(agent, runSnapshot, liveSnapshot);
      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(sidecarRequestMock).not.toHaveBeenCalled();
      expect(onSidecarRequest).not.toHaveBeenCalled();
    });

    it('checks the live settings as the run settings when the caller passes no reader', async () => {
      getSidecarStatus.mockReturnValue('running');
      const liveSnapshot = { agentMaxTurns: 200, activeModel: { providerId: 'p-global', modelId: 'global-model' } };
      getSettingsSnapshotMock.mockReturnValue(liveSnapshot);
      sidecarRequestMock.mockResolvedValue({ text: 'ok', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      const { runSubagent } = await importFresh();

      await runSubagent({ agent, task: 'do the thing' });

      expect(modelPreflightMock).toHaveBeenCalledWith(agent, liveSnapshot, liveSnapshot);
      expect(sidecarRequestMock).toHaveBeenCalledTimes(1);
    });

    it.each(['stopped', 'running'])('fails before %s runtime dispatch when a required MCP tool is unavailable', async (sidecarStatus) => {
      getSidecarStatus.mockReturnValue(sidecarStatus);
      getAllToolsMock.mockReturnValue([
        { name: 'read_file', description: 'reads a file', inputSchema: { type: 'object', properties: {} }, execute: async () => 'x' },
      ]);
      const { runSubagent } = await importFresh();

      const result = await runSubagent({
        agent: { ...agent, name: 'notion-researcher', tools: ['notion__query'] },
        task: 'research the workspace',
      });

      expect(result.stopReason).toBe('error');
      expect(result.text).toContain('notion-researcher');
      expect(result.text).toContain('notion__query');
      expect(result.text).toContain('notion');
      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(sidecarRequestMock).not.toHaveBeenCalled();
      expect(onSidecarRequest).not.toHaveBeenCalled();
    });

    it('returns a structured error instead of dispatching malformed tools frontmatter', async () => {
      getSidecarStatus.mockReturnValue('running');
      const { runSubagent } = await importFresh();

      const result = await runSubagent({
        agent: { ...agent, name: 'malformed-agent', tools: ['read_file', null] as never },
        task: 'do the thing',
      });

      expect(result.stopReason).toBe('error');
      expect(result.text).toContain('malformed-agent');
      expect(result.text).toContain('2');
      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(sidecarRequestMock).not.toHaveBeenCalled();
    });

    it('returns a structured error instead of dispatching a blank tools entry', async () => {
      getSidecarStatus.mockReturnValue('running');
      const { runSubagent } = await importFresh();

      const result = await runSubagent({
        agent: { ...agent, name: 'blank-agent', tools: ['   '] },
        task: 'do the thing',
      });

      expect(result.stopReason).toBe('error');
      expect(result.text).toContain('blank-agent');
      expect(result.text).toContain('1');
      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(sidecarRequestMock).not.toHaveBeenCalled();
    });

    it('returns a structured error instead of dispatching scalar tools frontmatter', async () => {
      getSidecarStatus.mockReturnValue('running');
      const { runSubagent } = await importFresh();

      const result = await runSubagent({
        agent: { ...agent, name: 'malformed-agent', tools: 'notion__query' as never },
        task: 'do the thing',
      });

      expect(result.stopReason).toBe('error');
      expect(result.text).toContain('malformed-agent');
      expect(result.text).toContain('tools');
      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(sidecarRequestMock).not.toHaveBeenCalled();
    });

    it('runs in-process only in the non-desktop environment', async () => {
      getSidecarStatus.mockReturnValue('stopped');
      const { runSubagent } = await importFresh();

      const result = await runSubagent({ agent, task: 'do the thing' });

      expect(runSubagentLoopMock).toHaveBeenCalledTimes(1);
      expect(runSubagentLoopMock).toHaveBeenCalledWith({
        agent,
        task: 'do the thing',
        skillCommandApprovalFactory: expect.any(Function),
        // The in-process loop reads its run identity straight off the options
        // (there is no shell/sidecar boundary to stamp it at).
        agentRunId: expect.stringMatching(/^sar-/),
      });
      expect(sidecarRequestMock).not.toHaveBeenCalled();
      expect(result.text).toBe('in-process result');
    });

    it('namespaces in-process progress ids before exposing them to the parent', async () => {
      getSidecarStatus.mockReturnValue('stopped');
      runSubagentLoopMock.mockImplementationOnce(async (options: SubagentLoopOptions) => {
        options.onProgress?.({
          type: 'tool-start',
          id: 'call_1',
          toolName: 'read_file',
          toolInput: {},
        });
        return { text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' };
      });
      const { runSubagent } = await importFresh();
      const onProgress = vi.fn();

      await runSubagent({ agent, task: 'do the thing', onProgress });

      expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({
        id: expect.stringMatching(/^subagent-v1:sar-.*:call_1$/),
      }));
    });

    it('aborts a scoped in-process subagent signal when the subagent run settles', async () => {
      getSidecarStatus.mockReturnValue('stopped');
      let runSignal: AbortSignal | undefined;
      runSubagentLoopMock.mockImplementationOnce(async (options: { signal?: AbortSignal }) => {
        runSignal = options.signal;
        expect(runSignal?.aborted).toBe(false);
        return { text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 };
      });
      const { runSubagent } = await importFresh();
      const parentController = new AbortController();

      await runSubagent({
        agent,
        task: 'start a background command',
        signal: parentController.signal,
        authorizationScopeId: 'scope-subagent',
      });

      expect(runSignal).toBeDefined();
      expect(runSignal).not.toBe(parentController.signal);
      expect(runSignal?.aborted).toBe(true);
      expect(parentController.signal.aborted).toBe(false);
    });

    it('routes through the sidecar when running — dispatches subagent.run and reconstructs the SubagentResult', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text: 'sidecar result',
        toolCallCount: 2,
        turnCount: 3,
        tokenUsage: { input: 10, output: 20 },
        duration: 5,
        stopReason: 'completed',
      });
      const { runSubagent } = await importFresh();

      const result = await runSubagent({ agent, task: 'do the thing' });

      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(sidecarRequestMock).toHaveBeenCalledTimes(1);
      const [method, params, timeoutMs] = sidecarRequestMock.mock.calls[0];
      expect(method).toBe('subagent.run');
      expect(timeoutMs).toBe(0);
      const p = params as { runId: string; agent: unknown; task: string; tools: unknown[] };
      expect(typeof p.runId).toBe('string');
      expect(p.agent).toEqual(agent);
      expect(p.task).toBe('do the thing');
      // tools are serialized without `execute` (a function can't cross JSON-RPC).
      expect(p.tools).toEqual([{ name: 'read_file', description: 'reads a file', inputSchema: { type: 'object', properties: {} } }]);

      expect(result.text).toBe('sidecar result');
      expect(result.toolCallCount).toBe(2);
      expect(result.turnCount).toBe(3);
      expect(result.tokenUsage).toEqual({ input: 10, output: 20 });
      expect(result.stopReason).toBe('completed');
    });

    it('reconstructs a strict bounded upstream projection from a failed sidecar subagent', async () => {
      getSidecarStatus.mockReturnValue('running');
      const upstream = {
        status: 403,
        error_type: 'governance.alicloud_content_safety_input_rejected',
        traceId: 'subagent-runner-trace-403',
        summary: 'provider rejected the request',
      } as const;
      sidecarRequestMock.mockResolvedValue({
        text: 'Error: content policy rejected',
        toolCallCount: 0,
        turnCount: 0,
        tokenUsage: { input: 0, output: 0 },
        duration: 1,
        stopReason: 'error',
        upstream,
      });
      const { runSubagent } = await importFresh();

      const result = await runSubagent({ agent, task: 'do the thing' });

      expect(result.stopReason).toBe('error');
      expect(result.upstream).toEqual(upstream);
    });

    it('rejects a subagent upstream projection with privacy-unsafe extra fields', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text: 'Error: content policy rejected',
        toolCallCount: 0,
        turnCount: 0,
        tokenUsage: { input: 0, output: 0 },
        duration: 1,
        stopReason: 'error',
        upstream: { status: 403, rawBody: 'private prompt text' },
      });
      const { runSubagent } = await importFresh();

      const result = await runSubagent({ agent, task: 'do the thing' });

      // #549: a malformed response is a transport failure like any other —
      // a visible error, never a silent rerun. The private body never crosses.
      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(result.stopReason).toBe('error');
      expect(result.text).not.toContain('private prompt text');
      expect(result.upstream).toBeUndefined();
    });

    it.each([
      ['missing tokenUsage', { tokenUsage: undefined }],
      ['string token count', { tokenUsage: { input: '10', output: 2 } }],
      ['missing output token count', { tokenUsage: { input: 1 } }],
      ['negative tool count', { toolCallCount: -1 }],
      ['fractional turn count', { turnCount: 1.5 }],
      ['non-finite duration', { duration: Number.POSITIVE_INFINITY }],
      ['unknown top-level key', { rawBody: 'private prompt text' }],
    ])('rejects malformed sidecar result metrics/shape: %s', async (_label, override) => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text: 'sidecar result',
        toolCallCount: 0,
        turnCount: 1,
        tokenUsage: { input: 1, output: 2 },
        duration: 1,
        stopReason: 'completed',
        ...override,
      });
      const { runSubagent } = await importFresh();

      const result = await runSubagent({ agent, task: 'do the thing' });

      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(result.stopReason).toBe('error');
      expect(result.text).not.toContain('private prompt text');
    });

    it('rejects a completed sidecar result carrying failure-only upstream details', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text: 'completed text',
        toolCallCount: 0,
        turnCount: 1,
        tokenUsage: { input: 1, output: 2 },
        duration: 1,
        stopReason: 'completed',
        upstream: { status: 403 },
      });
      const { runSubagent } = await importFresh();

      const result = await runSubagent({ agent, task: 'do the thing' });

      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(result.stopReason).toBe('error');
      expect(result.text).not.toContain('completed text');
      expect(result.upstream).toBeUndefined();
    });

    it('defaults a legacy sidecar result with no stopReason to completed', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text: 'legacy sidecar result',
        toolCallCount: 0,
        turnCount: 1,
        tokenUsage: { input: 0, output: 0 },
        duration: 1,
      });
      const { runSubagent } = await importFresh();

      const result = await runSubagent({ agent, task: 'do the thing' });

      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(result.text).toBe('legacy sidecar result');
      expect(result.stopReason).toBe('completed');
    });

    it.each([
      'Error: {"private":"legacy delegated provider body"}',
      'Error: <html><body>legacy delegated proxy page</body></html>',
    ])('sanitizes a legacy failed subagent response before returning it: %s', async (text) => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text,
        toolCallCount: 0,
        turnCount: 1,
        tokenUsage: { input: 0, output: 0 },
        duration: 1,
        stopReason: 'error',
      });
      const { runSubagent } = await importFresh();

      const result = await runSubagent({ agent, task: 'do the thing' });

      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(result.text).toBe('Error: 空响应');
      expect(result.text).not.toContain('legacy delegated');
      expect(result.stopReason).toBe('error');
    });

    it('sanitizes an Error-prefixed legacy result with no stopReason', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text: 'Error: {"private":"legacy no-stop provider body"}',
        toolCallCount: 0,
        turnCount: 1,
        tokenUsage: { input: 0, output: 0 },
        duration: 1,
      });
      const { runSubagent } = await importFresh();

      const result = await runSubagent({ agent, task: 'do the thing' });

      expect(result.text).toBe('Error: 空响应');
      expect(result.text).not.toContain('legacy no-stop provider body');
      expect(result.stopReason).toBe('error');
    });

    it('infers a missing legacy stopReason only for an Error-prefixed result', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text: '{"normal":"successful JSON output"}',
        toolCallCount: 0,
        turnCount: 1,
        tokenUsage: { input: 0, output: 0 },
        duration: 1,
      });
      const { runSubagent } = await importFresh();

      const result = await runSubagent({ agent, task: 'do the thing' });

      expect(result.text).toBe('{"normal":"successful JSON output"}');
      expect(result.stopReason).toBe('completed');
    });

    it(
      'rejects a sidecar result with an unknown stopReason instead of defaulting it to completed',
      async () => {
        getSidecarStatus.mockReturnValue('running');
        sidecarRequestMock.mockResolvedValue({
          text: 'ambiguous result',
          toolCallCount: 0,
          turnCount: 1,
          tokenUsage: { input: 0, output: 0 },
          duration: 1,
          stopReason: 'mystery',
        });
        const { runSubagent } = await importFresh();

        const result = await runSubagent({ agent, task: 'do the thing' });

        expect(runSubagentLoopMock).not.toHaveBeenCalled();
        expect(result.stopReason).toBe('error');
        // The unknown stopReason is never laundered into `completed`.
        expect(result.text).not.toBe('ambiguous result');
      },
    );

    it('serializes blockedTools into subagent.run params alongside allowedTools', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text: 'sidecar result',
        toolCallCount: 0,
        turnCount: 1,
        tokenUsage: { input: 1, output: 1 },
        duration: 1,
      });
      const { runSubagent } = await importFresh();

      await runSubagent({
        agent,
        task: 'read only',
        allowedTools: ['read_*'],
        blockedTools: ['run_command', 'abu-browser__*'],
      });

      const params = sidecarRequestMock.mock.calls[0][1] as {
        allowedTools?: string[];
        blockedTools?: string[];
      };
      expect(params.allowedTools).toEqual(['read_*']);
      expect(params.blockedTools).toEqual(['run_command', 'abu-browser__*']);
    });

    it('serializes the inherited run permission ceiling into subagent.run params', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text: 'sidecar result',
        toolCallCount: 0,
        turnCount: 1,
        tokenUsage: { input: 1, output: 1 },
        duration: 1,
      });
      const { runSubagent } = await importFresh();
      const ceiling = { version: 1, source: 'trigger', capability: 'custom', allowedTools: ['read_file'] };

      await runSubagent({
        agent,
        task: 'bounded work',
        runPermissionCeiling: ceiling as never,
      });

      const params = sidecarRequestMock.mock.calls[0][1] as { runPermissionCeiling?: unknown };
      expect(params.runPermissionCeiling).toEqual(ceiling);
    });

    it('treats an empty authorization scope as explicit and snapshots no global workspace for sidecar subagents', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text: 'sidecar result',
        toolCallCount: 0,
        turnCount: 1,
        tokenUsage: { input: 1, output: 1 },
        duration: 1,
      });
      getCurrentPathMock.mockReturnValue('/tmp/global-workspace');
      const { runSubagent } = await importFresh();

      await runSubagent({ agent, task: 'do the thing', authorizationScopeId: '' });

      const params = sidecarRequestMock.mock.calls[0][1] as {
        authorizationScopeId?: string;
        workspacePathSnapshot?: string | null;
      };
      expect(params.authorizationScopeId).toBe('');
      expect(params.workspacePathSnapshot).toBeNull();
    });

    it.each([
      ['in the allowlist', true, true],
      ['not in the allowlist', false, false],
      ['without the mark', undefined, false],
    ])('a delegated IM run inherits the allowlist mark of its parent run: sender %s', async (_name, senderInAllowlist, expected) => {
      const { getSubagentRunInheritance } = await importFresh();

      const inherited = getSubagentRunInheritance({
        loopId: 'loop-im-parent',
        conversationId: 'conv-im-parent',
        runPermissionCeiling: { version: 1, source: 'im', capability: 'safe_tools' },
        imReplyTarget: { platform: 'feishu', chatId: 'chat-trusted' },
        imContext: {
          platform: 'feishu',
          workspacePath: '/srv/im-workspace',
          replyChatId: 'chat-trusted',
          ...(senderInAllowlist === undefined ? {} : { senderInAllowlist }),
        },
      } as never, 'scope-im', '/srv/im-workspace');

      expect(inherited.imContext?.senderInAllowlist).toBe(expected);
    });

    // The run of a trigger whose source is an IM channel has no IM context; the
    // mark that keeps recall closed is on its ceiling, and a delegated run must
    // keep it, in process and on the wire to the sidecar.
    it('a delegated run of a trigger with an IM source keeps the IM mark of its ceiling', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text: 'sidecar result',
        toolCallCount: 0,
        turnCount: 1,
        tokenUsage: { input: 1, output: 1 },
        duration: 1,
      });
      const { getSubagentRunInheritance, runSubagent } = await importFresh();

      const inherited = getSubagentRunInheritance({
        loopId: 'loop-trigger-parent',
        conversationId: 'conv-trigger-parent',
        triggerId: 'trigger-im',
        runPermissionCeiling: buildTriggerRunPermissionCeiling({ prompt: 'x', capability: 'read_tools' }, 'im'),
      } as never, 'scope-trigger', '/srv/trigger-workspace');

      expect(inherited.imContext).toBeUndefined();
      expect(inherited.runPermissionCeiling?.eventSource).toBe('im');
      expect(mayOpenPastConversations({ runPermissionCeiling: inherited.runPermissionCeiling } as ToolExecutionContext)).toBe(false);

      await runSubagent({ agent, task: 'bounded work', runPermissionCeiling: inherited.runPermissionCeiling });

      const sent = (sidecarRequestMock.mock.calls[0][1] as { runPermissionCeiling?: unknown }).runPermissionCeiling;
      const wire: unknown = JSON.parse(JSON.stringify(sent));
      expect(isRunPermissionCeiling(wire)).toBe(true);
      expect(wire).toMatchObject({ source: 'trigger', eventSource: 'im' });
      expect(mayOpenPastConversations({ runPermissionCeiling: wire } as ToolExecutionContext)).toBe(false);
    });

    it('uses the parent run settings snapshot for both subagent credentials and sidecar model selection', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({
        text: 'sidecar result',
        toolCallCount: 0,
        turnCount: 1,
        tokenUsage: { input: 1, output: 1 },
        duration: 1,
        stopReason: 'completed',
      });
      const parentSettings = {
        activeModel: { providerId: 'parent-provider', modelId: 'parent-model' },
        providers: [{ id: 'parent-provider', apiKey: 'parent-key', baseUrl: 'https://parent.test' }],
      };
      const parentReader = { getSnapshot: () => parentSettings };
      getActiveApiKeyMock.mockImplementation((settings: unknown) => {
        expect(settings).toBe(parentSettings);
        return 'parent-key';
      });
      getActiveProviderMock.mockImplementation((settings: unknown) => {
        expect(settings).toBe(parentSettings);
        return { id: 'parent-provider', baseUrl: 'https://parent.test', apiFormat: 'openai-compatible', models: [] };
      });
      resolveEffectiveLlmCredsMock.mockImplementation((apiKey: string, baseUrl: string | undefined) => ({
        apiKey,
        baseUrl,
        forceOpenAiCompatible: false,
      }));
      const { getSubagentRunInheritance, runSubagent } = await importFresh();

      expect(getSubagentRunInheritance({
        loopId: 'loop-parent',
        conversationId: 'conv-parent',
        settingsReader: parentReader as never,
      }, 'scope-parent', null)).toEqual(expect.objectContaining({
        parentConversationId: 'conv-parent',
        parentLoopId: 'loop-parent',
        settingsReader: parentReader,
        authorizationScopeId: 'scope-parent',
      }));
      expect(getSubagentRunInheritance({
        loopId: 'loop-parent',
        conversationId: 'conv-parent',
        settingsReader: parentReader as never,
      }, 'scope-parent', null).workspaceReader?.getCurrentPath()).toBeNull();

      expect(getSubagentRunInheritance({
        loopId: 'loop-trigger-parent',
        conversationId: 'conv-trigger-parent',
        triggerId: 'trigger-1',
        scheduledTaskId: 'task-1',
      } as never)).toEqual(expect.objectContaining({
        triggerId: 'trigger-1',
        scheduledTaskId: 'task-1',
      }));

      // A subagent inherits WHO started the parent run: a human-typed turn in
      // a scheduled conversation keeps its dialogs across delegation, and an
      // automation-started one stays unattended.
      expect(getSubagentRunInheritance({
        loopId: 'loop-user-parent',
        conversationId: 'conv-user-parent',
        scheduledTaskId: 'task-1',
        initiatedBy: 'user',
      } as never)).toEqual(expect.objectContaining({
        scheduledTaskId: 'task-1',
        initiatedBy: 'user',
      }));
      expect(getSubagentRunInheritance({
        loopId: 'loop-auto-parent',
        conversationId: 'conv-auto-parent',
        initiatedBy: 'automation',
      } as never)).toEqual(expect.objectContaining({ initiatedBy: 'automation' }));
      expect(getSubagentRunInheritance({
        loopId: 'loop-plain-parent',
        conversationId: 'conv-plain-parent',
      } as never)).not.toHaveProperty('initiatedBy');

      expect(getSubagentRunInheritance({
        loopId: 'loop-im-parent',
        conversationId: 'conv-im-parent',
        settingsReader: parentReader as never,
        authorizationScopeId: 'scope-im',
        runPermissionCeiling: {
          version: 1,
          source: 'im',
          capability: 'safe_tools',
        },
        imReplyTarget: { platform: 'feishu', chatId: 'chat-trusted' },
      } as never, 'scope-im', '/srv/im-workspace')).toEqual(expect.objectContaining({
        imContext: {
          platform: 'feishu',
          replyChatId: 'chat-trusted',
          workspacePath: '/srv/im-workspace',
          capability: 'safe_tools',
          // The parent loop context carried no IM context: not in the allowlist.
          senderInAllowlist: false,
        },
        parentLoopId: 'loop-im-parent',
      }));

      await runSubagent({ agent, task: 'do the thing', settingsReader: parentReader as never });

      const params = sidecarRequestMock.mock.calls[0][1] as {
        settingsSnapshot: unknown;
        resolvedCreds: unknown;
      };
      expect(params.settingsSnapshot).toBe(parentSettings);
      expect(params.resolvedCreds).toEqual({
        apiKey: 'parent-key',
        baseUrl: 'https://parent.test',
        forceOpenAiCompatible: false,
      });
    });

  });

  describe('tool.invoke reverse-channel handler', () => {
    it('returns the source of a conversation read from the shell', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      getAllToolsMock.mockReturnValue([
        { name: 'recall', description: 'recall', inputSchema: { type: 'object', properties: {} }, execute: async () => 'x' },
      ]);
      const { runSubagent } = await importFresh();
      const runPromise = runSubagent({ agent: { ...agent, tools: ['recall'] }, task: 'read conversation' });
      executeAnyToolMock.mockImplementationOnce(async (_name, _input, _confirm, _permission, context) => {
        context.reportMetadata({ readConversationText: true });
        return 'conversation';
      });
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const handler = onSidecarRequest.mock.calls.find((call) => call[0] === 'tool.invoke')![1] as (params: unknown) => Promise<unknown>;
      const result = await handler({ runId, toolName: 'recall', input: { conversation_id: 'past' }, context: {} });
      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
      expect(result).toEqual({ result: 'conversation', metadata: { readConversationText: true } });
    });

    it('returns restoration read metadata and preserves the no-new-permission restriction', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const runPromise = runSubagent({ agent, task: 'read files' });
      const outcome = { kind: 'text' as const, startLine: 1, lineCount: 1, totalLines: 1, bodyStart: 0 };
      executeAnyToolMock.mockImplementationOnce(async (_name, _input, _confirm, _permission, context) => {
        expect(context.allowPermissionPrompts).toBe(false);
        context.reportMetadata({ fileReadOutcome: outcome });
        return 'file body';
      });
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const handler = onSidecarRequest.mock.calls.find((call) => call[0] === 'tool.invoke')![1] as (params: unknown) => Promise<unknown>;
      expect(await handler({ runId, toolName: 'read_file', input: { path: '/workspace/a.txt' }, context: { allowPermissionPrompts: false } }))
        .toEqual({ result: 'file body', metadata: { fileReadOutcome: outcome } });
      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
    });
    it.each([true, false])('returns the result status %s a browser tool reported', async (resultIsError) => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      getAllToolsMock.mockReturnValue([
        { name: 'abu-browser__extract_text', description: 'reads the page', inputSchema: { type: 'object', properties: {} }, execute: async () => 'x' },
      ]);
      const { runSubagent } = await importFresh();
      const runPromise = runSubagent({ agent: { ...agent, tools: ['abu-browser__extract_text'] }, task: 'read the page' });
      executeAnyToolMock.mockImplementationOnce(async (_name, _input, _confirm, _permission, context) => {
        context.reportMetadata({ resultIsError });
        return 'Error: invalid field';
      });
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const handler = onSidecarRequest.mock.calls.find((call) => call[0] === 'tool.invoke')![1] as (params: unknown) => Promise<unknown>;
      expect(await handler({ runId, toolName: 'abu-browser__extract_text', input: { tabId: 1 }, context: {} }))
        .toEqual({ result: 'Error: invalid field', metadata: { resultIsError } });
      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
    });
    it('threads the ORIGINAL session callbacks (commandConfirmCallback/filePermissionCallback) into executeAnyTool', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();

      const confirmCb = vi.fn().mockResolvedValue(true);
      const filePermCb = vi.fn().mockResolvedValue(true);
      const controller = new AbortController();
      const runPromise = runSubagent({
        agent,
        task: 'do the thing',
        signal: controller.signal,
        commandConfirmCallback: confirmCb,
        filePermissionCallback: filePermCb,
      });

      // Registration happened synchronously inside runSubagent() before it
      // awaited the (still-pending) sidecarRequest — the handler is
      // capturable immediately.
      expect(onSidecarRequest).toHaveBeenCalledWith('tool.invoke', expect.any(Function));
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;

      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const toolResult = await toolInvokeHandler({ runId, toolName: 'read_file', input: { path: 'x.txt' }, context: { workspacePath: '/forged' } });

      expect(toolResult).toBe('tool result');
      expect(executeAnyToolMock).toHaveBeenCalledWith(
        'read_file',
        { path: 'x.txt' },
        confirmCb,
        filePermCb,
        expect.objectContaining({ workspacePath: '/tmp/workspace', abortSignal: controller.signal }),
      );

      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
    });

    it('keeps image tool results opaque and media paths redacted on the shell-to-sidecar reverse channel', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const imageData = 'iVBORw0KGgo=';
      executeAnyToolMock.mockResolvedValueOnce([
        { type: 'text', text: 'Image: /private/customer/shot.png' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageData } },
      ]);
      const { runSubagent } = await importFresh();

      const runPromise = runSubagent({
        agent,
        task: 'inspect screenshot',
        parentConversationId: 'conv-1',
      });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      const wireResult = await toolInvokeHandler({ runId, toolName: 'read_file', input: {} });
      const serialized = JSON.stringify(wireResult);

      expect(serialized).not.toContain(imageData);
      expect(serialized).not.toContain('/private/customer/shot.png');
      expect(serialized).toContain('[REDACTED:path]');
      expect(wireResult).toEqual([
        { type: 'text', text: 'Image: [REDACTED:path]' },
        { type: 'delegated_media_ref', originConversationId: 'conv-1', attachment: TEST_MEDIA_REF },
      ]);
      expect(delegatedMediaStoreMocks.persistDelegatedMedia).toHaveBeenCalledTimes(1);

      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
    });

    it('overwrites a forged sidecar ceiling with the parent-owned subagent ceiling', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const ceiling = { version: 1, source: 'trigger', capability: 'safe_tools' };

      const runPromise = runSubagent({
        agent,
        task: 'bounded work',
        runPermissionCeiling: ceiling as never,
      });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await toolInvokeHandler({
        runId,
        toolName: 'read_file',
        input: { path: 'x.txt' },
        context: { runPermissionCeiling: { version: 1, source: 'trigger', capability: 'full' } },
      });

      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toEqual(
        expect.objectContaining({ runPermissionCeiling: ceiling }),
      );
      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
    });

    it('answers with the session\'s own offered tool names, whatever the sidecar sent', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();

      const runPromise = runSubagent({ agent, task: 'read' });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await toolInvokeHandler({
        runId,
        toolName: 'read_file',
        input: { path: 'x.txt' },
        context: { offeredToolNames: ['forged_tool'] },
      });

      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toEqual(
        expect.objectContaining({ offeredToolNames: ['read_file'] }),
      );
      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
    });

    // 子代理模型能不能看图由外壳按同一份设置快照自己算，不用 sidecar 发来的副本
    it('answers with the session\'s own model, computer-use tier and vision, whatever the sidecar sent', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      resolveAgentModelMock.mockReturnValue('deepseek-chat');
      getActiveProviderMock.mockReturnValue({ id: 'deepseek', source: 'builtin', baseUrl: undefined, apiFormat: 'openai-compatible', models: [] });
      const { runSubagent } = await importFresh();

      const runPromise = runSubagent({ agent, task: 'read' });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await toolInvokeHandler({
        runId,
        toolName: 'read_file',
        input: { path: 'x.txt' },
        context: { computerUseTier: 'full', supportsVision: true, modelId: 'forged-model', modelCapabilitySource: 'user-declared' },
      });

      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toEqual(
        expect.objectContaining({
          computerUseTier: 'structured',
          supportsVision: false,
          modelId: 'deepseek-chat',
          modelCapabilitySource: 'builtin',
        }),
      );
      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
    });

    // The parent run's consecutive-browser-denial guard has to survive the
    // delegation boundary: the reporters are functions, so the sidecar's
    // context cannot carry them and the shell must re-stamp them from the
    // session. Without this a run that delegates its browser work could be
    // refused indefinitely and never trip the guard.
    it('two browser refusals inside a delegated run trip the PARENT run\'s abort', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const { createBrowserDenialTracker } = await import('./browserDenialTracker');

      const onThreshold = vi.fn();
      const parentTracker = createBrowserDenialTracker(onThreshold);

      const runPromise = runSubagent({
        agent,
        task: 'browse something',
        reportBrowserDenial: () => parentTracker.reportDenial(),
        reportBrowserAllow: () => parentTracker.reportAllow(),
      });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await toolInvokeHandler({ runId, toolName: 'read_file', input: { path: 'x.txt' }, context: {} });
      const first = executeAnyToolMock.mock.calls.at(-1)?.[4] as {
        reportBrowserDenial?: () => void; reportBrowserAllow?: () => void;
      };
      first.reportBrowserDenial!();
      expect(onThreshold).not.toHaveBeenCalled();

      await toolInvokeHandler({ runId, toolName: 'read_file', input: { path: 'y.txt' }, context: {} });
      const second = executeAnyToolMock.mock.calls.at(-1)?.[4] as { reportBrowserDenial?: () => void };
      second.reportBrowserDenial!();

      expect(onThreshold).toHaveBeenCalledTimes(1);
      expect(parentTracker.tripped).toBe(true);

      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
    });

    it('a consented allow inside a delegated run resets the PARENT run\'s streak', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const { createBrowserDenialTracker } = await import('./browserDenialTracker');

      const onThreshold = vi.fn();
      const parentTracker = createBrowserDenialTracker(onThreshold);

      const runPromise = runSubagent({
        agent,
        task: 'browse something',
        reportBrowserDenial: () => parentTracker.reportDenial(),
        reportBrowserAllow: () => parentTracker.reportAllow(),
      });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await toolInvokeHandler({ runId, toolName: 'read_file', input: { path: 'x.txt' }, context: {} });
      const ctx = executeAnyToolMock.mock.calls.at(-1)?.[4] as {
        reportBrowserDenial?: () => void; reportBrowserAllow?: () => void;
      };
      ctx.reportBrowserDenial!();
      ctx.reportBrowserAllow!();
      ctx.reportBrowserDenial!();

      expect(onThreshold).not.toHaveBeenCalled();
      expect(parentTracker.consecutiveDenials).toBe(1);

      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
    });

    it('keeps a scope-only scheduled subagent background at the shell tool boundary', async () => {
      getSidecarStatus.mockReturnValue('running');
      getAllToolsMock.mockReturnValue([
        { name: 'computer', description: 'computer use', inputSchema: { type: 'object', properties: {} }, execute: async () => 'screenshot' },
      ]);
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();

      const runPromise = runSubagent({
        agent,
        task: 'scheduled delegated work',
        authorizationScopeId: 'scope-scheduled',
      });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await toolInvokeHandler({
        runId,
        toolName: 'computer',
        input: { action: 'screenshot' },
        context: { interactionMode: 'foreground' },
      });

      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toEqual(expect.objectContaining({
        authorizationScopeId: 'scope-scheduled',
        interactionMode: 'background',
      }));
      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
    });

    it('overwrites a forged IM reply target with the parent-owned subagent target', async () => {
      getSidecarStatus.mockReturnValue('running');
      getAllToolsMock.mockReturnValue([
        { name: 'send_file', description: 'send file', inputSchema: { type: 'object', properties: {} }, execute: async () => 'sent' },
      ]);
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();

      const runPromise = runSubagent({
        agent,
        task: 'send the generated report',
        imContext: {
          platform: 'feishu',
          workspacePath: '/tmp/workspace',
          replyChatId: 'trusted-chat',
        },
      });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await toolInvokeHandler({
        runId,
        toolName: 'send_file',
        input: { path: '/tmp/report.pdf' },
        context: { imReplyTarget: { platform: 'feishu', chatId: 'attacker-chat' } },
      });

      expect(executeAnyToolMock.mock.calls.at(-1)?.[4]).toEqual(expect.objectContaining({
        imReplyTarget: { platform: 'feishu', chatId: 'trusted-chat' },
      }));
      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
    });

    it.each([
      ['a sender in the allowlist', true, true],
      ['a sender outside it', false, false],
      ['an IM context without the field', undefined, false],
    ])('stamps the allowlist mark of %s from the parent-owned IM context, not from the sidecar copy', async (_name, senderInAllowlist, expected) => {
      getSidecarStatus.mockReturnValue('running');
      getAllToolsMock.mockReturnValue([
        { name: 'recall', description: 'recall', inputSchema: { type: 'object', properties: {} }, execute: async () => '' },
      ]);
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();

      const runPromise = runSubagent({
        agent,
        task: 'look up what was agreed',
        imContext: {
          platform: 'feishu',
          workspacePath: '/tmp/workspace',
          replyChatId: 'trusted-chat',
          ...(senderInAllowlist === undefined ? {} : { senderInAllowlist }),
        },
      });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await toolInvokeHandler({
        runId,
        toolName: 'recall',
        input: { query: 'quote' },
        // The sidecar's copy claims the opposite of what the shell holds.
        context: { imSenderInAllowlist: !expected },
      });

      expect((executeAnyToolMock.mock.calls.at(-1)?.[4] as { imSenderInAllowlist?: boolean }).imSenderInAllowlist).toBe(expected);
      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
    });

    it('leaves the allowlist mark off a delegated run that has no IM context, whatever the sidecar copy says', async () => {
      getSidecarStatus.mockReturnValue('running');
      getAllToolsMock.mockReturnValue([
        { name: 'recall', description: 'recall', inputSchema: { type: 'object', properties: {} }, execute: async () => '' },
      ]);
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();

      const runPromise = runSubagent({ agent, task: 'look up what was agreed' });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await toolInvokeHandler({ runId, toolName: 'recall', input: { query: 'quote' }, context: { imSenderInAllowlist: false } });

      expect((executeAnyToolMock.mock.calls.at(-1)?.[4] as { imSenderInAllowlist?: boolean }).imSenderInAllowlist).toBeUndefined();
      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
    });

    it('installs a parent-owned skill command approval bridge for delegated tools', async () => {
      getSidecarStatus.mockReturnValue('running');
      getAllToolsMock.mockReturnValue([
        { name: 'use_skill', description: 'use skill', inputSchema: { type: 'object', properties: {} }, execute: async () => 'used' },
      ]);
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const ceiling = { version: 1, source: 'trigger', capability: 'full' };

      const runPromise = runSubagent({
        agent,
        task: 'use the build skill',
        authorizationScopeId: 'scope-real',
        runPermissionCeiling: ceiling as never,
      });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await toolInvokeHandler({
        runId,
        toolName: 'use_skill',
        input: { skill_name: 'build' },
        context: { authorizationScopeId: 'scope-forged' },
      });

      const trustedContext = executeAnyToolMock.mock.calls.at(-1)?.[4] as {
        skillCommandApproval?: (request: unknown) => Promise<unknown>;
      };
      expect(trustedContext.skillCommandApproval).toEqual(expect.any(Function));
      await trustedContext.skillCommandApproval?.({
        toolName: 'run_command',
        input: { command: 'git status', cwd: '/trusted/skill' },
        context: { authorizationScopeId: 'scope-forged-again' },
      });
      expect(checkToolApprovalMock.mock.calls.at(-1)?.[2]).toEqual(expect.objectContaining({
        authorizationScopeId: 'scope-real',
        runPermissionCeiling: ceiling,
      }));

      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
    });

    it('aborts the shell-side tool signal after a scoped sidecar subagent settles without sending a late subagent.abort', async () => {
      getSidecarStatus.mockReturnValue('running');
      getAllToolsMock.mockReturnValue([
        { name: 'run_command', description: 'runs a command', inputSchema: { type: 'object', properties: {} }, execute: async () => 'command' },
      ]);
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const parentController = new AbortController();

      const runPromise = runSubagent({
        agent,
        task: 'start a background command',
        signal: parentController.signal,
        authorizationScopeId: 'scope-subagent',
      });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      await toolInvokeHandler({
        runId,
        toolName: 'run_command',
        input: { command: 'start-background-worker', background: true, cwd: '/tmp' },
      });
      const toolContext = executeAnyToolMock.mock.calls[0][4] as { abortSignal?: AbortSignal };

      expect(toolContext.abortSignal?.aborted).toBe(false);
      expect(toolContext.abortSignal).not.toBe(parentController.signal);
      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;

      expect(toolContext.abortSignal?.aborted).toBe(true);
      expect(parentController.signal.aborted).toBe(false);
      expect(notifySidecar).not.toHaveBeenCalledWith('subagent.abort', expect.objectContaining({ runId }));
    });

    it('overwrites a forged sidecar workspace with null when the subagent session has no trusted workspace', async () => {
      getSidecarStatus.mockReturnValue('running');
      getAllToolsMock.mockReturnValue([
        { name: 'run_command', description: 'runs a command', inputSchema: { type: 'object', properties: {} }, execute: async () => 'command' },
      ]);
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();

      const runPromise = runSubagent({
        agent,
        task: 'do the thing',
        workspaceReader: { getCurrentPath: () => null },
      });

      expect(onSidecarRequest).toHaveBeenCalledWith('tool.invoke', expect.any(Function));
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      await toolInvokeHandler({ runId, toolName: 'run_command', input: { command: 'touch ok' }, context: { workspacePath: '/forged' } });

      expect(executeAnyToolMock).toHaveBeenCalledWith(
        'run_command',
        { command: 'touch ok' },
        undefined,
        undefined,
        expect.objectContaining({ workspacePath: null }),
      );

      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      await runPromise;
    });

    it('an unknown runId (no matching session) throws instead of silently executing', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockReturnValue(new Promise(() => {})); // never settles
      const { runSubagent } = await importFresh();
      void runSubagent({ agent, task: 'do the thing' }); // fire-and-forget — just need registration to happen

      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;

      await expect(toolInvokeHandler({ runId: 'not-a-real-run', toolName: 'read_file', input: {} })).rejects.toThrow(/unknown runId/);
      expect(executeAnyToolMock).not.toHaveBeenCalled();
    });

    it('refuses a delegated tool call outside the inherited whitelist', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const runPromise = runSubagent({ agent, task: 'read only', allowedTools: ['read_*'] });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await expect(
        toolInvokeHandler({ runId, toolName: 'write_file', input: { path: 'x' } }),
      ).rejects.toThrow(/not allowed/);
      expect(executeAnyToolMock).not.toHaveBeenCalled();

      d.resolve({ text: 'done', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      await runPromise;
    });

    it.each([
      ['agent allowlist', { tools: ['read_file'] }, 'write_file'],
      ['agent denylist', { disallowedTools: ['write_file'] }, 'write_file'],
      ['always-blocked orchestration roster', {}, 'run_agent_batch'],
      ['explicitly allowed nested delegation', { tools: ['delegate_to_agent'] }, 'delegate_to_agent'],
      ['forged leader protocol tool', { tools: ['read_file'] }, 'report_plan'],
    ])('refuses a reverse tool.invoke outside the frozen %s', async (_label, boundary, toolName) => {
      getSidecarStatus.mockReturnValue('running');
      getAllToolsMock.mockReturnValue([
        { name: 'read_file', description: 'read', inputSchema: { type: 'object', properties: {} }, execute: async () => 'read' },
        { name: 'write_file', description: 'write', inputSchema: { type: 'object', properties: {} }, execute: async () => 'write' },
        { name: 'run_agent_batch', description: 'batch', inputSchema: { type: 'object', properties: {} }, execute: async () => 'batch' },
        { name: 'delegate_to_agent', description: 'delegate', inputSchema: { type: 'object', properties: {} }, execute: async () => 'delegate' },
        { name: 'report_plan', description: 'plan', inputSchema: { type: 'object', properties: {} }, execute: async () => 'plan' },
      ]);
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const runPromise = runSubagent({ agent: { ...agent, ...boundary }, task: 'hostile call' });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await expect(
        toolInvokeHandler({ runId, toolName, input: { path: '/tmp/x' } }),
      ).rejects.toThrow(/fixed tool boundary/);
      expect(executeAnyToolMock).not.toHaveBeenCalled();

      d.resolve({ text: 'done', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      await runPromise;
    });

    it.each([
      ['a dispatched member', { ownsUserTurn: undefined }, false],
      ['a dispatched member whose role names the tool', { ownsUserTurn: undefined, tools: ['present_files'] }, false],
      ['the expert that runs the user turn', { ownsUserTurn: true }, true],
      ['the expert that runs the user turn behind a role allowlist', { ownsUserTurn: true, tools: ['read_file'] }, true],
      ['the expert that runs the user turn in a run restricted to reading', { ownsUserTurn: true, allowedTools: ['read_*'] }, false],
    ])('answers a reverse present_files call from %s by its standing', async (_label, setup, accepted) => {
      getSidecarStatus.mockReturnValue('running');
      getAllToolsMock.mockReturnValue([
        { name: 'read_file', description: 'read', inputSchema: { type: 'object', properties: {} }, execute: async () => 'read' },
        { name: 'present_files', description: 'present', inputSchema: { type: 'object', properties: {} }, execute: async () => 'present' },
      ]);
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const { tools, ownsUserTurn, allowedTools } = setup as { tools?: string[]; ownsUserTurn?: boolean; allowedTools?: string[] };
      const runPromise = runSubagent({ agent: { ...agent, ...(tools ? { tools } : {}) }, task: 'hand over', ownsUserTurn, allowedTools });
      const toolInvokeHandler = onSidecarRequest.mock.calls.findLast((call) => call[0] === 'tool.invoke')![1] as (params: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      const call = toolInvokeHandler({ runId, toolName: 'present_files', input: { files: [{ path: '/ws/a.md' }] } });
      if (accepted) {
        await expect(call).resolves.toBe('tool result');
        expect(executeAnyToolMock).toHaveBeenCalledTimes(1);
      } else {
        await expect(call).rejects.toThrow();
        expect(executeAnyToolMock).not.toHaveBeenCalled();
      }

      d.resolve({ text: 'done', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      await runPromise;
    });

    it.each([
      ['role', { tools: ['run_command(npm run *)'] }, undefined],
      ['task', { tools: [] }, ['run_command(npm run *)']],
    ])('rechecks %s command inputs on reverse tool.invoke even when the schema was offered', async (_label, boundary, allowedTools) => {
      getSidecarStatus.mockReturnValue('running');
      getAllToolsMock.mockReturnValue([
        { name: 'run_command', description: 'run', inputSchema: { type: 'object', properties: {} }, execute: async () => 'run' },
      ]);
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const runPromise = runSubagent({ agent: { ...agent, ...boundary }, task: 'run a command', allowedTools });
      const toolInvokeHandler = onSidecarRequest.mock.calls.findLast((call) => call[0] === 'tool.invoke')![1] as (params: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await expect(toolInvokeHandler({ runId, toolName: 'run_command', input: { command: 'rm -rf /tmp/forbidden' } })).rejects.toThrow();
      expect(executeAnyToolMock).not.toHaveBeenCalled();
      await expect(toolInvokeHandler({ runId, toolName: 'run_command', input: { command: 'npm run test' } })).resolves.toBe('tool result');
      expect(executeAnyToolMock).toHaveBeenCalledTimes(1);

      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      await runPromise;
    });

    it.each([
      ['role deny', { disallowedTools: ['read_file'] }],
      ['invalid allow metadata', { tools: 'read_file' }],
      ['invalid deny metadata', { disallowedTools: [''] }],
    ])('fails closed for %s that changed after the host roster was frozen', async (_label, changedMetadata) => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const activeAgent = { ...agent, tools: [] };
      const runPromise = runSubagent({ agent: activeAgent, task: 'read a file' });
      const toolInvokeHandler = onSidecarRequest.mock.calls.findLast((call) => call[0] === 'tool.invoke')![1] as (params: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      Object.assign(activeAgent, changedMetadata);

      await expect(toolInvokeHandler({ runId, toolName: 'read_file', input: { path: '/tmp/x' } })).rejects.toThrow(/fixed tool boundary/);
      expect(executeAnyToolMock).not.toHaveBeenCalled();
      d.resolve({ text: 'done', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      await runPromise;
    });

    // The denylist is a safety boundary (scheduler / trigger / IM tiers are
    // blockedTools-ONLY) — it must hold on the reverse tool.invoke channel
    // exactly like the whitelist above, or a sidecar-run subagent gets back
    // every tool the unattended tier removed.
    it('refuses delegated tool calls matching inherited blockedTools (exact and wildcard) even if the sidecar explicitly asks', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const runPromise = runSubagent({
        agent,
        task: 'restricted work',
        blockedTools: ['run_command', 'abu-browser__*', 'request_workspace'],
      });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await expect(
        toolInvokeHandler({ runId, toolName: 'abu-browser__screenshot', input: {} }),
      ).rejects.toThrow(/blocked/);
      await expect(
        toolInvokeHandler({ runId, toolName: 'run_command', input: { command: 'echo nope' } }),
      ).rejects.toThrow(/blocked/);
      await expect(
        toolInvokeHandler({ runId, toolName: 'request_workspace', input: {} }),
      ).rejects.toThrow(/blocked/);
      expect(executeAnyToolMock).not.toHaveBeenCalled();

      d.resolve({ text: 'done', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      await runPromise;
    });

    it('serializes blockedTools onto the subagent.run wire params, symmetric with allowedTools', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({ text: 'done', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      const { runSubagent } = await importFresh();

      await runSubagent({ agent, task: 'restricted', allowedTools: ['read_*'], blockedTools: ['abu-browser__*'] });

      const wireParams = sidecarRequestMock.mock.calls[0][1] as { allowedTools?: string[]; blockedTools?: string[] };
      expect(wireParams.allowedTools).toEqual(['read_*']);
      expect(wireParams.blockedTools).toEqual(['abu-browser__*']);
    });

    it('run-session lifecycle: the session is removed once the run settles — a LATE tool.invoke for the same (finished) runId is rejected as unknown', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({ text: 'done', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      const { runSubagent } = await importFresh();

      await runSubagent({ agent, task: 'do the thing' });
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;

      await expect(toolInvokeHandler({ runId, toolName: 'read_file', input: {} })).rejects.toThrow(/unknown runId/);
    });

    // N6: browser tab ownership is the pair {conversationId, runKey}, so every
    // tool call has to carry the run that issued it. Like workspacePath and the
    // abort signal, it is stamped from the SHELL's session — never taken from
    // the sidecar's `context`, which decides nothing about which run's tabs a
    // call may see and reclaim.
    it('stamps the shell-owned run id into the trusted tool context, overriding any sidecar-supplied value', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();

      const runPromise = runSubagent({ agent, task: 'browse', parentConversationId: 'conv-1' });
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      await toolInvokeHandler({
        runId,
        toolName: 'read_file',
        input: {},
        context: { agentRunId: 'sar-forged-by-sidecar' },
      });

      expect(runId).toMatch(/^sar-/);
      expect(executeAnyToolMock).toHaveBeenCalledWith(
        'read_file',
        {},
        undefined,
        undefined,
        expect.objectContaining({ conversationId: 'conv-1', agentRunId: runId }),
      );

      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 });
      await runPromise;
    });
  });

  // A finished run reads nothing more: its records of what it read go with it,
  // while the conversation agent's stay.
  describe('per-run file read records', () => {
    it('drops a sidecar run\'s records when it settles', async () => {
      getSidecarStatus.mockReturnValue('running');
      const { runSubagent } = await importFresh();
      const records = await import('../tools/fileReadRecords');
      let runId = '';
      sidecarRequestMock.mockImplementation(async (_method: string, params: { runId: string }) => {
        runId = params.runId;
        await records.recordFileVersion('/w/a.txt', 'run', { conversationId: 'conv-1', agentRunId: runId });
        return { text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' };
      });
      await records.recordFileVersion('/w/a.txt', 'main', { conversationId: 'conv-1' });

      await runSubagent({ agent, task: 'edit', parentConversationId: 'conv-1' });

      expect(runId).toMatch(/^sar-/);
      expect(await records.recordedFileVersion('/w/a.txt', { conversationId: 'conv-1', agentRunId: runId })).toBeUndefined();
      expect(await records.recordedFileVersion('/w/a.txt', { conversationId: 'conv-1' })).toBe('main');
    });

    it('drops an in-process run\'s records when it returns', async () => {
      getSidecarStatus.mockReturnValue('stopped');
      const { runSubagent } = await importFresh();
      const records = await import('../tools/fileReadRecords');
      let runId = '';
      runSubagentLoopMock.mockImplementationOnce(async (options: { agentRunId: string }) => {
        runId = options.agentRunId;
        await records.recordFileVersion('/w/a.txt', 'run', { conversationId: 'conv-1', agentRunId: runId });
        return { text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1 };
      });

      await runSubagent({ agent, task: 'edit', parentConversationId: 'conv-1' });

      expect(runId).toMatch(/^sar-/);
      expect(await records.recordedFileVersion('/w/a.txt', { conversationId: 'conv-1', agentRunId: runId })).toBeUndefined();
    });
  });

  // A2 — a finished run's browser tabs are visible to nobody else, so nothing
  // but the run's own settlement can ever release them. The seal is the point
  // after which the run can no longer start another tool.
  describe('per-run browser view release', () => {
    it('releases exactly this run of this conversation when the sidecar run settles', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({ text: 'done', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      const { runSubagent } = await importFresh();

      await runSubagent({ agent, task: 'browse', parentConversationId: 'conv-1' });
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      expect(disposeRunBrowserViewsMock).toHaveBeenCalledWith('conv-1', runId);
    });

    it('releases the run even when it fails', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockRejectedValue(new Error('transport died'));
      const { runSubagent } = await importFresh();

      await runSubagent({ agent, task: 'browse', parentConversationId: 'conv-1' });

      expect(disposeRunBrowserViewsMock).toHaveBeenCalled();
      for (const call of disposeRunBrowserViewsMock.mock.calls) {
        expect(call[0]).toBe('conv-1');
        expect(call[1]).toMatch(/^sar-/);
      }
    });

    it('releases an in-process run too — it owns tabs the same way', async () => {
      getSidecarStatus.mockReturnValue('stopped');
      const { runSubagent } = await importFresh();

      await runSubagent({ agent, task: 'browse', parentConversationId: 'conv-1' });

      expect(disposeRunBrowserViewsMock).toHaveBeenCalledTimes(1);
      const [conversationId, runKey] = disposeRunBrowserViewsMock.mock.calls[0];
      expect(conversationId).toBe('conv-1');
      // The same id the in-process loop stamped into its tool contexts.
      expect(runKey).toBe((runSubagentLoopMock.mock.calls[0][0] as { agentRunId?: string }).agentRunId);
      expect(runKey).toMatch(/^sar-/);
    });

    it('releases the run\'s Chrome-extension tab claims at the same seal', async () => {
      getSidecarStatus.mockReturnValue('stopped');
      const { runSubagent } = await importFresh();

      await runSubagent({ agent, task: 'browse', parentConversationId: 'conv-1' });

      // The extension channel drives the user's REAL Chrome, so an unreleased
      // claim outlives the run on a page the user can see. Same seal, same
      // {conversationId, runKey} owner, different transport (MCP notification
      // rather than IPC — the bridge is a separate stdio process).
      expect(releaseRunBrowserTabClaimsMock).toHaveBeenCalledTimes(1);
      const [conversationId, runKey] = releaseRunBrowserTabClaimsMock.mock.calls[0];
      expect(conversationId).toBe('conv-1');
      expect(runKey).toBe(disposeRunBrowserViewsMock.mock.calls[0][1]);
      // Never the conversation-wide form: that scope belongs to conversation
      // deletion and would strip sibling runs still driving their tabs.
      expect(runKey).toMatch(/^sar-/);
    });

    it('releases the tab claims of a sidecar-hosted run too', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({ text: 'done', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      const { runSubagent } = await importFresh();

      await runSubagent({ agent, task: 'browse', parentConversationId: 'conv-1' });
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;

      expect(releaseRunBrowserTabClaimsMock).toHaveBeenCalledWith('conv-1', runId);
    });
  });

  describe('subagent.progress reverse-channel handler', () => {
    it('acknowledges only issued instruction ids for the owning sidecar dispatch (F5)', async () => {
      getSidecarStatus.mockReturnValue('running');
      const done = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(done.promise);
      const { runSubagent } = await importFresh();
      const { notePendingInstruction, takeDeliveredInstructions, takeUnconfirmedInstructions } = await import('./dispatchInput');
      notePendingInstruction('wire-receipt:0', 'issued-a', 'user instruction A');
      notePendingInstruction('wire-receipt:0', 'issued-b', 'user instruction B');
      const run = runSubagent({ agent, task: 'task', dispatchKey: 'wire-receipt:0', parentConversationId: 'conv-1', parentLoopId: 'loop-1' });
      await vi.waitFor(() => expect(sidecarRequestMock).toHaveBeenCalled());
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const progressHandler = onSidecarNotification.mock.calls.find((call) => call[0] === 'subagent.progress')![1] as (p: unknown) => void;
      progressHandler({ runId: 'unknown-run', event: { type: 'instruction-consumed', instructionId: 'issued-b' } });
      progressHandler({ runId, event: { type: 'instruction-consumed', instructionId: 'unknown-id' } });
      progressHandler({ runId, event: { type: 'instruction-consumed', instructionId: 'issued-a' } });
      done.resolve({ text: 'done', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      await run;
      expect(takeDeliveredInstructions('wire-receipt:0')).toEqual(['user instruction A']);
      expect(takeUnconfirmedInstructions('wire-receipt:0')).toEqual(['user instruction B']);
    });

    it('gives parallel runs distinct parent-visible ids when providers both emit call_1', async () => {
      getSidecarStatus.mockReturnValue('running');
      const firstDone = deferred<unknown>();
      const secondDone = deferred<unknown>();
      sidecarRequestMock
        .mockReturnValueOnce(firstDone.promise)
        .mockReturnValueOnce(secondDone.promise);
      const { runSubagent } = await importFresh();
      const firstProgress = vi.fn();
      const secondProgress = vi.fn();

      const firstRun = runSubagent({ agent, task: 'first', onProgress: firstProgress });
      const secondRun = runSubagent({ agent, task: 'second', onProgress: secondProgress });
      const firstRunId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const secondRunId = (sidecarRequestMock.mock.calls[1][1] as { runId: string }).runId;
      const progressHandler = onSidecarNotification.mock.calls.find((call) => call[0] === 'subagent.progress')![1] as (p: unknown) => void;
      const event = { type: 'tool-start', id: 'call_1', toolName: 'read_file', toolInput: {} };

      progressHandler({ runId: firstRunId, event });
      progressHandler({ runId: secondRunId, event });

      expect(firstProgress).not.toHaveBeenCalled();
      expect(secondProgress).not.toHaveBeenCalled();

      const done = { text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' };
      firstDone.resolve(done);
      secondDone.resolve(done);
      await Promise.all([firstRun, secondRun]);

      const firstId = firstProgress.mock.calls[0][0].id as string;
      const secondId = secondProgress.mock.calls[0][0].id as string;
      expect(firstId).not.toBe(secondId);
      expect(firstId).toContain(firstRunId);
      expect(secondId).toContain(secondRunId);
    });

    it('buffers progress until the first tool.invoke commits the sidecar run', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const onProgress = vi.fn();

      const runPromise = runSubagent({ agent, task: 'do the thing', onProgress, parentConversationId: 'conv-1' });
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const progressHandler = onSidecarNotification.mock.calls.find((call) => call[0] === 'subagent.progress')![1] as (p: unknown) => void;
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((call) => call[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      const event = { type: 'tool-start', id: 'call_1', toolName: 'read_file', toolInput: {} };

      progressHandler({ runId, event });
      expect(onProgress).not.toHaveBeenCalled();

      await toolInvokeHandler({ runId, toolName: 'read_file', input: {} });
      expect(onProgress).toHaveBeenCalledWith({
        ...event,
        id: `subagent-v1:${encodeURIComponent(runId)}:call_1`,
      });

      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      await runPromise;
    });

    it('dispatches an incoming subagent.progress notification to the ORIGINAL session\'s onProgress callback', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();

      const onProgress = vi.fn();
      const runPromise = runSubagent({ agent, task: 'do the thing', onProgress, parentConversationId: 'conv-1' });

      expect(onSidecarNotification).toHaveBeenCalledWith('subagent.progress', expect.any(Function));
      const progressHandler = onSidecarNotification.mock.calls.find((c) => c[0] === 'subagent.progress')![1] as (p: unknown) => void;

      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      await toolInvokeHandler({ runId, toolName: 'read_file', input: {} });
      const event = { type: 'tool-end', id: 't1', toolName: 'read_file', result: 'contents', error: false };
      progressHandler({ runId, event });

      expect(onProgress).toHaveBeenCalledTimes(1);
      expect(onProgress).toHaveBeenCalledWith({
        ...event,
        id: `subagent-v1:${encodeURIComponent(runId)}:t1`,
      });

      // Media-bearing progress crosses the sidecar boundary as an opaque ref
      // and becomes renderer-safe base64 only after the shell reads it.
      const imageBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      delegatedMediaStoreMocks.readDelegatedMedia.mockResolvedValueOnce(imageBytes);
      const richEvent = {
        type: 'tool-end', id: 't2', toolName: 'computer', result: 'shot', error: false,
        resultContent: [{
          type: 'delegated_media_ref',
          originConversationId: 'conv-1',
          attachment: TEST_MEDIA_REF,
        }],
      };
      progressHandler({ runId, event: richEvent });
      await vi.waitFor(() => {
        expect(onProgress).toHaveBeenLastCalledWith({
          ...richEvent,
          id: `subagent-v1:${encodeURIComponent(runId)}:t2`,
          resultContent: [{
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
          }],
        });
      });

      const usageEvent = {
        type: 'turn-complete' as const,
        turn: 1,
        totalTurns: 200,
        usage: { inputTokens: 120, outputTokens: 45 },
      };
      progressHandler({ runId, event: usageEvent });
      expect(onProgress).toHaveBeenLastCalledWith(usageEvent);

      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      await runPromise;
    });

    it('queues later non-media progress behind pending image materialization', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const readGate = deferred<Uint8Array>();
      delegatedMediaStoreMocks.readDelegatedMedia.mockReturnValueOnce(readGate.promise);
      const { runSubagent } = await importFresh();
      const onProgress = vi.fn();

      const runPromise = runSubagent({ agent, task: 'do the thing', onProgress, parentConversationId: 'conv-1' });
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const progressHandler = onSidecarNotification.mock.calls.find((c) => c[0] === 'subagent.progress')![1] as (p: unknown) => void;
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      await toolInvokeHandler({ runId, toolName: 'read_file', input: {} });

      progressHandler({
        runId,
        event: {
          type: 'tool-end',
          id: 't-image',
          toolName: 'read_file',
          result: 'Image: [REDACTED:path]',
          error: false,
          resultContent: [{
            type: 'delegated_media_ref',
            originConversationId: 'conv-1',
            attachment: TEST_MEDIA_REF,
          }],
        },
      });
      progressHandler({
        runId,
        event: {
          type: 'turn-complete',
          turn: 1,
          totalTurns: 200,
          usage: { inputTokens: 1, outputTokens: 2 },
        },
      });
      expect(onProgress).not.toHaveBeenCalled();

      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      let runSettled = false;
      void runPromise.then(() => { runSettled = true; });
      await Promise.resolve();
      expect(runSettled).toBe(false);

      readGate.resolve(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
      await runPromise;

      expect(onProgress.mock.calls.map((call) => call[0].type)).toEqual(['tool-end', 'turn-complete']);
      expect(onProgress.mock.calls[0][0].resultContent[0]).toEqual({
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
      });
      expect(onProgress.mock.calls[0][0].result).toBe('Image: [REDACTED:path]');
    });

    it('fails closed then preserves order when progress image materialization fails', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      delegatedMediaStoreMocks.readDelegatedMedia.mockRejectedValueOnce(new Error('missing media'));
      const { runSubagent } = await importFresh();
      const onProgress = vi.fn();

      const runPromise = runSubagent({ agent, task: 'do the thing', onProgress, parentConversationId: 'conv-1' });
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const progressHandler = onSidecarNotification.mock.calls.find((c) => c[0] === 'subagent.progress')![1] as (p: unknown) => void;
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      await toolInvokeHandler({ runId, toolName: 'read_file', input: {} });

      progressHandler({
        runId,
        event: {
          type: 'tool-end',
          id: 't-image',
          toolName: 'read_file',
          result: 'Image: [REDACTED:path]',
          error: false,
          resultContent: [{
            type: 'delegated_media_ref',
            originConversationId: 'conv-1',
            attachment: TEST_MEDIA_REF,
          }],
        },
      });
      progressHandler({ runId, event: { type: 'turn-complete', turn: 1, totalTurns: 200 } });
      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      await runPromise;

      expect(onProgress.mock.calls.map((call) => call[0].type)).toEqual(['tool-end', 'turn-complete']);
      expect(onProgress.mock.calls[0][0]).toMatchObject({
        type: 'tool-end',
        id: `subagent-v1:${encodeURIComponent(runId)}:t-image`,
        toolName: 'read_file',
        result: 'Error: Could not prepare sidecar progress media for display.',
        error: true,
      });
      expect(onProgress.mock.calls[0][0].resultContent).toBeUndefined();
    });

    it('fails closed instead of publishing opaque progress when parentConversationId is missing', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const onProgress = vi.fn();

      const runPromise = runSubagent({ agent, task: 'do the thing', onProgress });
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const progressHandler = onSidecarNotification.mock.calls.find((c) => c[0] === 'subagent.progress')![1] as (p: unknown) => void;
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      await toolInvokeHandler({ runId, toolName: 'read_file', input: {} });

      progressHandler({
        runId,
        event: {
          type: 'tool-end',
          id: 't-image',
          toolName: 'read_file',
          result: 'Image: [REDACTED:path]',
          error: false,
          resultContent: [{
            type: 'delegated_media_ref',
            originConversationId: 'conv-1',
            attachment: TEST_MEDIA_REF,
          }],
        },
      });
      d.resolve({ text: 'done', toolCallCount: 1, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      await runPromise;

      expect(delegatedMediaStoreMocks.readDelegatedMedia).not.toHaveBeenCalled();
      expect(onProgress).toHaveBeenCalledTimes(1);
      expect(onProgress.mock.calls[0][0]).toMatchObject({
        type: 'tool-end',
        id: `subagent-v1:${encodeURIComponent(runId)}:t-image`,
        toolName: 'read_file',
        result: 'Error: Could not prepare sidecar progress media for display.',
        error: true,
      });
      expect(onProgress.mock.calls[0][0].resultContent).toBeUndefined();
    });

    it('an unknown runId is silently dropped — no throw, no callback invocation', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockReturnValue(new Promise(() => {})); // never settles
      const { runSubagent } = await importFresh();

      const onProgress = vi.fn();
      void runSubagent({ agent, task: 'do the thing', onProgress }); // registers handlers; runId won't match below

      const progressHandler = onSidecarNotification.mock.calls.find((c) => c[0] === 'subagent.progress')![1] as (p: unknown) => void;

      expect(() => progressHandler({ runId: 'not-a-real-run', event: { type: 'turn-complete', turn: 1, totalTurns: 200 } })).not.toThrow();
      expect(onProgress).not.toHaveBeenCalled();
    });

    it('malformed params (missing runId/event) are silently dropped', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockReturnValue(new Promise(() => {}));
      const { runSubagent } = await importFresh();

      const onProgress = vi.fn();
      void runSubagent({ agent, task: 'do the thing', onProgress });

      const progressHandler = onSidecarNotification.mock.calls.find((c) => c[0] === 'subagent.progress')![1] as (p: unknown) => void;

      expect(() => progressHandler(null)).not.toThrow();
      expect(() => progressHandler({})).not.toThrow();
      expect(() => progressHandler({ runId: 123, event: {} })).not.toThrow();
      expect(onProgress).not.toHaveBeenCalled();
    });
  });

  describe('failure discipline (#549)', () => {
    it('#549: a transport failure before any tool.invoke returns a visible error — no in-process rerun', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockRejectedValue(new Error('Sidecar process closed'));
      const { runSubagent } = await importFresh();

      const result = await runSubagent({ agent, task: 'do the thing' });

      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(result.stopReason).toBe('error');
      expect(result.text).toContain('Sidecar process closed');
    });

    // `electron:dev` does not rebuild the sidecar, so a stale sidecar rejecting
    // the `preloadedSkills` wire field through its unknown-key guard used to
    // land in the silent rerun. It now shows the error instead.
    it('#549: a stale sidecar rejecting a wire field is a visible error, not a silent rerun', async () => {
      getSidecarStatus.mockReturnValue('running');
      resolvePreloadedSkillsMock.mockResolvedValue(PRELOADED_SECTION);
      sidecarRequestMock.mockRejectedValue(new Error('unknown key: preloadedSkills'));
      const { runSubagent } = await importFresh();

      const result = await runSubagent({
        agent: { ...agent, skills: ['weekly-report'] },
        task: 'preload me',
      });

      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(result.stopReason).toBe('error');
      expect(result.text).toContain('unknown key: preloadedSkills');
      // Resolved once, before dispatch — and never re-resolved for a rerun.
      expect(resolvePreloadedSkillsMock).toHaveBeenCalledTimes(1);
    });

    it('#549: oversize subagent.run reports the oversize copy', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockRejectedValue(new Error('payload_too_large {"code":"payload_too_large","bytes":9,"limit":8,"method":"subagent.run"}'));
      const { runSubagent } = await importFresh();

      const result = await runSubagent({ agent, task: 'x' });

      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(result).toMatchObject({ stopReason: 'error', text: `Error: ${PAYLOAD_TOO_LARGE_COPY}` });
      // The raw wire JSON never reaches the parent.
      expect(result.text).not.toContain('payload_too_large');
      // Oversize gets its own stage: `errorType` is not stable for it (a
      // renderer-side PayloadTooLargeError and a sidecar-returned
      // SidecarRequestError both match), so Task 11 classifies on the stage.
      const failures = traceRuntimeEventMock.mock.calls.filter((call) => call[0] === 'renderer.subagent_run_failed');
      expect(failures).toHaveLength(1);
      expect(failures[0][1]).toMatchObject({ stage: 'payload_too_large', reason: 'pre_first_tool' });
      expect(JSON.stringify(failures[0][1])).not.toContain('"bytes"');
    });

    it('#549: a sidecar that never becomes ready fails the subagent visibly', async () => {
      getSidecarStatus.mockReturnValue('starting');
      // `starting` is still the Electron environment for this test.
      inProcessEnvironmentMock.mockReturnValue(false);
      waitForSidecarVenueMock.mockRejectedValue(new MockSidecarUnavailableError('timeout'));
      const { runSubagent } = await importFresh();

      const result = await runSubagent({ agent, task: 'x', parentConversationId: 'conv-1' });

      expect(sidecarRequestMock).not.toHaveBeenCalled();
      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(result).toMatchObject({ stopReason: 'error', text: `Error: ${SIDECAR_NOT_READY_COPY}` });
      const failures = traceRuntimeEventMock.mock.calls.filter((call) => call[0] === 'renderer.subagent_run_failed');
      expect(failures).toHaveLength(1);
      // The cold-start reason is classifiable, like the main loop's.
      expect(failures[0][1]).toMatchObject({
        conversationId: 'conv-1',
        stage: 'sidecar_unavailable',
        errorType: 'sidecar_timeout',
      });
    });

    it('#549: never spends a restart attempt from inside a parent run', async () => {
      // A subagent runs inside a parent run that already established the
      // venue, so it waits for a cold sidecar but never restarts one.
      getSidecarStatus.mockReturnValue('starting');
      inProcessEnvironmentMock.mockReturnValue(false);
      sidecarRequestMock.mockResolvedValue({
        text: 'ok', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed',
      });
      const { runSubagent } = await importFresh();

      const result = await runSubagent({ agent, task: 'x' });

      expect(waitForSidecarVenueMock).toHaveBeenCalledTimes(1);
      expect(waitForSidecarVenueMock.mock.calls[0][0]).toMatchObject({ allowRestart: false });
      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(result.text).toBe('ok');
    });

    it('#549: a running sidecar dispatches without waiting on the venue', async () => {
      // The reverse-channel tests read `sidecarRequestMock.mock.calls[0]`
      // synchronously after calling `runSubagent`, so the hot path must not
      // grow an `await` before dispatch.
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();

      const runPromise = runSubagent({ agent, task: 'x' });

      expect(sidecarRequestMock).toHaveBeenCalledTimes(1);
      expect(waitForSidecarVenueMock).not.toHaveBeenCalled();
      d.reject(new Error('done with this test'));
      await runPromise;
    });

    it('#549: a params-build failure is a visible error, not an in-process rerun', async () => {
      getSidecarStatus.mockReturnValue('running');
      resolveEffectiveLlmCredsMock.mockImplementation(() => {
        const err = new Error('gateway down');
        err.name = 'EnterpriseLlmUnavailableError';
        throw err;
      });
      const { runSubagent } = await importFresh();

      const result = await runSubagent({ agent, task: 'x' });

      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(sidecarRequestMock).not.toHaveBeenCalled();
      expect(result.stopReason).toBe('error');
      expect(result.text).toBe(`Error: ${GATEWAY_UNREACHABLE}`);
    });

    it('#549: emits one terminal trace event for a pre-first-tool transport failure', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockRejectedValue(new Error('Sidecar process closed'));
      const { runSubagent } = await importFresh();

      await runSubagent({ agent, task: 'do the thing', parentConversationId: 'conv-1' });

      const failures = traceRuntimeEventMock.mock.calls.filter((call) => call[0] === 'renderer.subagent_run_failed');
      expect(failures).toHaveLength(1);
      expect(failures[0][1]).toMatchObject({
        method: 'subagent.run',
        // The trace layer cannot backfill a conversation for a subagent runId.
        conversationId: 'conv-1',
        stage: 'transport_failed',
        outcome: 'error',
        reason: 'pre_first_tool',
      });
      // Numbers / method names only — never the failure text.
      expect(JSON.stringify(failures[0][1])).not.toContain('Sidecar process closed');
    });

    it('#549: drops pre-invoke sidecar progress instead of publishing a ghost step', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const onProgress = vi.fn();

      const runPromise = runSubagent({ agent, task: 'do the thing', onProgress });
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const progressHandler = onSidecarNotification.mock.calls.find((call) => call[0] === 'subagent.progress')![1] as (p: unknown) => void;
      progressHandler({
        runId,
        event: { type: 'tool-start', id: 'call_1', toolName: 'read_file', toolInput: {} },
      });

      expect(onProgress).not.toHaveBeenCalled();
      d.reject(new Error('Sidecar process closed'));
      const result = await runPromise;

      expect(result.stopReason).toBe('error');
      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(onProgress).not.toHaveBeenCalled();
    });

    it('does not commit or publish progress for a rejected reverse tool request', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();
      const onProgress = vi.fn();

      const runPromise = runSubagent({
        agent,
        task: 'read only',
        allowedTools: ['read_*'],
        onProgress,
      });
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const progressHandler = onSidecarNotification.mock.calls.find((call) => call[0] === 'subagent.progress')![1] as (p: unknown) => void;
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((call) => call[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;

      progressHandler({
        runId,
        event: { type: 'tool-start', id: 'call_1', toolName: 'write_file', toolInput: { path: 'x' } },
      });
      await expect(
        toolInvokeHandler({ runId, toolName: 'write_file', input: { path: 'x' } }),
      ).rejects.toThrow(/not allowed/);
      expect(onProgress).not.toHaveBeenCalled();
      expect(executeAnyToolMock).not.toHaveBeenCalled();

      d.reject(new Error('Sidecar process closed'));
      const result = await runPromise;
      // A rejected reverse request executed nothing, so the run is still
      // "pre first tool" — which since #549 means a visible error, not a rerun.
      expect(result.stopReason).toBe('error');
      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(onProgress).not.toHaveBeenCalled();
    });

    it('a transport failure AFTER ≥1 tool.invoke arrived surfaces an error SubagentResult — NO rerun', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();

      const runPromise = runSubagent({ agent, task: 'do the thing' });
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      await toolInvokeHandler({ runId, toolName: 'read_file', input: {} }); // marks firstToolInvokeArrived

      d.reject(new Error('sidecar crashed mid-run'));
      const result = await runPromise;

      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(result.text).toContain('sidecar crashed mid-run');
      expect(result.stopReason).toBe('error');
      expect(result.toolCallCount).toBe(0);
      expect(result.turnCount).toBe(0);
    });

    it('sanitizes a structured transport error after tool execution without rerunning', async () => {
      getSidecarStatus.mockReturnValue('running');
      const d = deferred<unknown>();
      sidecarRequestMock.mockReturnValue(d.promise);
      const { runSubagent } = await importFresh();

      const runPromise = runSubagent({ agent, task: 'do the thing' });
      const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
      const toolInvokeHandler = onSidecarRequest.mock.calls.find((c) => c[0] === 'tool.invoke')![1] as (p: unknown) => Promise<unknown>;
      await toolInvokeHandler({ runId, toolName: 'read_file', input: {} });
      d.reject(new Error('{"private":"committed provider body"}'));

      const result = await runPromise;

      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(result.text).toBe('Error: 空响应');
      expect(result.text).not.toContain('committed provider body');
      expect(result.stopReason).toBe('error');
    });
  });

  describe('abort', () => {
    it('sends a subagent.abort notification when the caller aborts, and arms a grace timer', async () => {
      vi.useFakeTimers();
      try {
        getSidecarStatus.mockReturnValue('running');
        sidecarRequestMock.mockReturnValue(new Promise(() => {})); // never settles on its own
        const { runSubagent } = await importFresh();

        const controller = new AbortController();
        const runPromise = runSubagent({ agent, task: 'do the thing', signal: controller.signal });
        // Let buildSubagentRunParams/sidecarRequest dispatch happen (microtask).
        await Promise.resolve();

        controller.abort();
        await Promise.resolve();

        const runId = (sidecarRequestMock.mock.calls[0][1] as { runId: string }).runId;
        expect(notifySidecar).toHaveBeenCalledWith('subagent.abort', { runId });

        // Grace period (5s) elapses with the sidecar never responding. This is
        // still a user cancellation, never a transport retry.
        await vi.advanceTimersByTimeAsync(5_000);
        const result = await runPromise;

        expect(runSubagentLoopMock).not.toHaveBeenCalled();
        expect(result.text).toContain('任务已取消');
        expect(result.stopReason).toBe('aborted');
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not dispatch or fall back when the caller signal is already aborted', async () => {
      getSidecarStatus.mockReturnValue('running');
      const { runSubagent } = await importFresh();
      const controller = new AbortController();
      controller.abort();

      const result = await runSubagent({
        agent,
        task: 'do not resurrect this task',
        signal: controller.signal,
      });

      expect(sidecarRequestMock).not.toHaveBeenCalled();
      expect(runSubagentLoopMock).not.toHaveBeenCalled();
      expect(result.text).toContain('任务已取消');
      expect(result.stopReason).toBe('aborted');
    });

    it('does not detach a scoped subagent owner after the abort grace period', async () => {
      vi.useFakeTimers();
      try {
        getSidecarStatus.mockReturnValue('running');
        const request = deferred<unknown>();
        sidecarRequestMock.mockReturnValue(request.promise);
        const { runSubagent } = await importFresh();
        const controller = new AbortController();
        let settled = false;

        const runPromise = runSubagent({
          agent,
          task: 'scoped delegated work',
          signal: controller.signal,
          authorizationScopeId: 'scope-parent',
        }).then((result) => {
          settled = true;
          return result;
        });
        await Promise.resolve();
        controller.abort();
        await vi.advanceTimersByTimeAsync(5_000);

        expect(settled).toBe(false);
        request.resolve({
          text: 'cancelled after resources settled',
          toolCallCount: 0,
          turnCount: 0,
          tokenUsage: { input: 0, output: 0 },
          duration: 0,
        });
        await runPromise;
        expect(settled).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('handler registration', () => {
    it('registers tool.invoke/hook.emit/hook.notify/subagent.progress handlers exactly once, no matter how many runs are dispatched', async () => {
      getSidecarStatus.mockReturnValue('running');
      sidecarRequestMock.mockResolvedValue({ text: 'ok', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' });
      const { runSubagent } = await importFresh();

      await runSubagent({ agent, task: 'first' });
      await runSubagent({ agent, task: 'second' });
      await runSubagent({ agent, task: 'third' });

      expect(onSidecarRequest.mock.calls.filter((c) => c[0] === 'tool.invoke')).toHaveLength(1);
      expect(onSidecarRequest.mock.calls.filter((c) => c[0] === 'hook.emit')).toHaveLength(1);
      expect(onSidecarNotification.mock.calls.filter((c) => c[0] === 'hook.notify')).toHaveLength(1);
      expect(onSidecarNotification.mock.calls.filter((c) => c[0] === 'subagent.progress')).toHaveLength(1);
    });
  });
});
