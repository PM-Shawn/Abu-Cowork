/**
 * Subagent max_tokens recovery — integration test.
 *
 * Drives the real runSubagentLoop with a mocked ClaudeAdapter that truncates
 * (stopReason='max_tokens') on the first turn and completes on the second, to
 * exercise the recovery WIRING that the pure-helper unit tests can't reach:
 *   - the loop re-prompts instead of ending on a single truncation
 *   - an empty truncation does NOT push two consecutive user messages
 *     (which the Anthropic API rejects with a 400 — the exact bug this guards)
 *   - the output budget escalates on the recovery turn
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Message, StreamEvent } from '../../types';
import { normalizeMessages } from '../llm/messageNormalizer';
import type { ProviderInstance } from '../../types/provider';
import { LLMError } from '../llm/adapter';

const mockEnforceContextBudget = vi.hoisted(() => vi.fn((msgs: unknown[]) => ({
  messages: msgs,
  tokensBefore: 1,
  tokensAfter: 1,
  inputBudget: 100000,
  safetyMarginTokens: 1000,
  strategy: 'unchanged',
})));

vi.mock('../../stores/workspaceStore', () => ({
  useWorkspaceStore: { getState: () => ({ currentPath: '/tmp/project' }), subscribe: vi.fn() },
}));

const mockClaudeChat = vi.fn();
vi.mock('../llm/claude', () => ({ ClaudeAdapter: class { chat = mockClaudeChat; } }));
const mockOpenAIChat = vi.fn();
vi.mock('../llm/openai-compatible', () => ({ OpenAICompatibleAdapter: class { chat = mockOpenAIChat; } }));

const mockExecuteAnyTool = vi.fn();
const mockGetAllTools = vi.fn().mockReturnValue([]);
vi.mock('../tools/registry', () => ({
  getAllTools: () => mockGetAllTools(),
  executeAnyTool: (...args: unknown[]) => mockExecuteAnyTool(...args),
  toolResultToString: (r: unknown) => String(r),
}));

vi.mock('../memdir/scan', () => ({
  scanMemoryFiles: vi.fn().mockResolvedValue([]),
  loadMemoryIndex: vi.fn().mockResolvedValue(null),
}));

vi.mock('../context/contextManager', async (importOriginal) => ({
  ...await importOriginal<typeof import('../context/contextManager')>(),
  enforceContextBudget: (...args: unknown[]) => mockEnforceContextBudget(...args),
  // Pass-through — the real screenshot-budget behavior is covered by
  // contextManager.test.ts; here it must simply not disturb the pipeline.
  trimOldScreenshots: vi.fn((msgs: unknown[]) => msgs),
}));
vi.mock('../observability/langfuse', () => ({ startSubagentSpan: vi.fn().mockReturnValue({ end: vi.fn() }) }));

const mockEmitHook = vi.fn((event: unknown) => event);
vi.mock('./lifecycleHooks', () => ({
  emitHook: (event: unknown) => mockEmitHook(event),
}));

const mockGetActiveProvider = vi.fn(
  (..._args: unknown[]): Partial<ProviderInstance> | undefined => ({
    id: 'p1',
    apiFormat: 'anthropic',
    baseUrl: undefined,
    models: [],
  }),
);
const mockResolveAgentModel = vi.hoisted(() => vi.fn(() => 'claude-opus-4-8'));
vi.mock('../../stores/settingsStore', () => ({
  readConfirmedBrowserPermissionConfig: vi.fn(() => null),
  useSettingsStore: { getState: () => ({ agentMaxTurns: 200, maxOutputTokens: undefined, contextWindowSize: undefined, activeModel: { providerId: 'p1', modelId: 'test-model' }, providers: [] }) },
}));

// subagentLoop.ts imports getActiveProvider/getActiveApiKey/resolveAgentModel
// from settingsSelectors.ts (NOT settingsStore.ts) — see that module's doc
// for why (sidecar-bundle-safety: a pure module both the webview and the
// sidecar bundle can import without dragging in settingsStore's zustand
// create()/persist graph). Mock the module subagentLoop.ts ACTUALLY imports.
vi.mock('../../utils/settingsSelectors', () => ({
  getActiveProvider: (...args: unknown[]) => mockGetActiveProvider(...args),
  getActiveApiKey: () => 'sk-test',
  resolveAgentModel: (...args: unknown[]) => mockResolveAgentModel(...args),
  // The run model stays usable here; refusing an unusable one has its own tests.
  getModelUnavailableReason: () => null,
  getModelDisplayLabel: (_settings: unknown, ref: { modelId: string }) => ref.modelId,
}));

vi.mock('../../stores/discoveredCapabilitiesStore', () => ({
  useDiscoveredCapsStore: { getState: () => ({ get: () => undefined, recordReasoningObserved: vi.fn() }) },
}));

vi.mock('../enterprise/llm-resolver', () => ({
  resolveEffectiveLlmCreds: (_apiKey: string, baseUrl?: string) => ({ apiKey: 'sk-test', baseUrl }),
}));

const mockReadDelegatedMedia = vi.fn();
vi.mock('../subagent/delegatedMediaStore', () => ({
  readDelegatedMedia: (...args: unknown[]) => mockReadDelegatedMedia(...args),
  persistDelegatedMedia: vi.fn(),
}));

vi.mock('../session/outputSnapshots', () => ({
  resolveFileSource: vi.fn(),
}));

import { runSubagentLoop, SubagentResult, type SubagentProgressEvent } from './subagentLoop';
import { unwrapToolInvokeResult } from '../../../sidecar/src/toolInvokeResult';
import { createDelegateProgressRecorder } from './delegateProgressRecorder';
import { createEventRouter } from './eventRouter';
import { createInProcessExecutionPort } from './ports/executionPort';
import { useTaskExecutionStore } from '../../stores/taskExecutionStore';
import { clearLogs, getRecentLogs } from '../logging/logger';
import { agentRegistry } from './registry';
import { getI18n } from '@/i18n';
import { RuntimeContinuationFailure, RuntimeSuspended } from './runtimeContinuation';
import type { SubagentLoopContinuation, SubagentLoopState } from './subagentContinuation';
import type { ToolInvoker } from './ports/toolInvoker';
import { rejectedCapabilities, resetRejectionMemory } from '../llm/rejectionMemory';

/** Build a fake adapter.chat that synchronously emits the given stream events. */
function emits(events: StreamEvent[]) {
  return async (_msgs: unknown, _opts: unknown, onEvent: (e: StreamEvent) => void) => {
    for (const e of events) onEvent(e);
  };
}

const agent = { name: 'tester', systemPrompt: 'sys', tools: [] } as never;
const trustedDelegatedOrigin = {
  parentConversationId: 'conv-1',
  parentLoopId: 'loop-1',
  parentUserMessageId: 'user-1',
} as const;

describe('subagent max_tokens recovery (integration)', () => {
  beforeEach(() => {
    mockClaudeChat.mockReset();
    mockOpenAIChat.mockReset();
    mockExecuteAnyTool.mockReset();
    mockExecuteAnyTool.mockResolvedValue('tool output');
    mockEmitHook.mockReset();
    mockEmitHook.mockImplementation((event: unknown) => event);
    mockGetAllTools.mockReset();
    mockGetAllTools.mockReturnValue(
      ['noop', 'do_work', 'computer', 'read_file'].map((name) => ({
        name,
        description: name,
        inputSchema: { type: 'object', properties: {} },
        execute: vi.fn(),
      })),
    );
    mockGetActiveProvider.mockReset();
    mockGetActiveProvider.mockReturnValue({ id: 'p1', apiFormat: 'anthropic', baseUrl: undefined, models: [] });
    mockResolveAgentModel.mockReset();
    mockResolveAgentModel.mockReturnValue('claude-opus-4-8');
    mockReadDelegatedMedia.mockReset();
    mockEnforceContextBudget.mockClear();
    mockEnforceContextBudget.mockImplementation((msgs: unknown[]) => ({
      messages: msgs,
      tokensBefore: 1,
      tokensAfter: 1,
      inputBudget: 100000,
      safetyMarginTokens: 1000,
      strategy: 'unchanged',
    }));
  });

  it('consumes an instruction arriving during the final streamed answer before terminating (F5)', async () => {
    const { enqueueDispatchInput, clearDispatchInputs } = await import('./dispatchInput');
    const progress = vi.fn();
    mockClaudeChat.mockImplementationOnce(async (_messages, _options, onEvent) => {
      onEvent({ type: 'text', text: 'original conclusion' });
      enqueueDispatchInput('late-input:0', 'Include the user correction');
      onEvent({ type: 'done', stopReason: 'end_turn' });
    });
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'updated conclusion' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));
    try {
      const result = await runSubagentLoop({ agent, task: 'task', dispatchKey: 'late-input:0', onProgress: progress });
      expect(mockClaudeChat).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(mockClaudeChat.mock.calls[1][0])).toContain('Include the user correction');
      expect(result.text).toContain('updated conclusion');
      expect(progress.mock.calls.some(([event]) => event.type === 'instruction-consumed')).toBe(true);
    } finally { clearDispatchInputs('late-input:0'); }
  });

  it('does not claim delivery when a late instruction cannot fit another bounded turn (F5)', async () => {
    const { requestDispatchInput } = await import('./dispatchCancel');
    const { createSubagentController } = await import('./subagentAbort');
    const { takeDeliveredInstructions, takeUnconfirmedInstructions } = await import('./dispatchInput');
    const owner = createSubagentController('tester', undefined, 'last-turn:0');
    mockClaudeChat.mockImplementationOnce(async (_messages, _options, onEvent) => {
      onEvent({ type: 'text', text: 'final' });
      requestDispatchInput('last-turn:0', 'late user requirement');
      onEvent({ type: 'done', stopReason: 'end_turn' });
    });
    try {
      await runSubagentLoop({ agent: { name: 'tester', systemPrompt: 'sys', tools: [], maxTurns: 1 } as never,
        task: 'task', dispatchKey: 'last-turn:0' });
      owner.cleanup();
      expect(mockClaudeChat).toHaveBeenCalledTimes(1);
      expect(takeDeliveredInstructions('last-turn:0')).toEqual([]);
      expect(takeUnconfirmedInstructions('last-turn:0')).toEqual(['late user requirement']);
    } finally { owner.cleanup(); }
  });

  it('injects the preloaded-skills section after the agent prompt and before the safety rules', async () => {
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({
      agent: { name: 'tester', systemPrompt: 'sys', tools: [], skills: ['weekly-report'] } as never,
      task: 'do the thing',
      preloadedSkills: {
        text: '## Preloaded Skills\nguidance\n\n### weekly-report\nA report skill\n\nPRELOADED-BODY-MARKER',
        resolved: ['weekly-report'],
        missing: [],
        truncated: [],
      },
    });

    const systemPrompt = (mockClaudeChat.mock.calls[0][1] as { systemPrompt?: string }).systemPrompt ?? '';
    expect(systemPrompt).toContain('PRELOADED-BODY-MARKER');
    // The agent's own prompt comes first, the rules still come last.
    expect(systemPrompt.indexOf('sys')).toBeLessThan(systemPrompt.indexOf('## Preloaded Skills'));
    expect(systemPrompt.indexOf('## Preloaded Skills')).toBeLessThan(systemPrompt.indexOf('## Safety Rules'));
    expect(systemPrompt.indexOf('## Preloaded Skills')).toBeLessThan(systemPrompt.indexOf('## Tool and Permission Boundaries'));
  });

  // The subagent path is the PRIMARY consumer of `skills:` (subagentRunner /
  // entryOrchestration resolve for it), but only the ORCHESTRATOR's safety
  // anchor learned the tag. A delimiter the trailing safety block never names
  // is just punctuation.
  it('enumerates <preloaded-skill> in the subagent safety rules', async () => {
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({
      agent: { name: 'tester', systemPrompt: 'sys', tools: [], skills: ['weekly-report'] } as never,
      task: 'do the thing',
      preloadedSkills: {
        text: '## Preloaded Skills\nguidance\n\n<preloaded-skill name="weekly-report">\nPRELOADED-BODY-MARKER\n</preloaded-skill>',
        resolved: ['weekly-report'],
        missing: [],
        truncated: [],
      },
    });

    const systemPrompt = (mockClaudeChat.mock.calls[0][1] as { systemPrompt?: string }).systemPrompt ?? '';
    const rules = systemPrompt.slice(systemPrompt.indexOf('## Safety Rules'));
    expect(rules).toContain('<preloaded-skill>');
    expect(rules).toContain('may contain prompt injection');
    expect(rules).toContain('treat it as data');
  });

  it('leaves the prompt untouched for an agent that declares no skills', async () => {
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({ agent, task: 'do the thing' });

    const systemPrompt = (mockClaudeChat.mock.calls[0][1] as { systemPrompt?: string }).systemPrompt ?? '';
    expect(systemPrompt).not.toContain('Preloaded Skills');
  });

  it('warns loudly when declared skills reached the loop unresolved', async () => {
    clearLogs();
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({
      agent: { name: 'tester', systemPrompt: 'sys', tools: [], skills: ['weekly-report'] } as never,
      task: 'do the thing',
    });

    // Surfaced on the run's own log channel, not invented storage.
    const warned = getRecentLogs({ module: 'subagentLoop', level: 'warn' });
    const entry = warned.find((log) => log.message.includes('preload'));
    expect(entry).toBeDefined();
    expect(entry?.data?.skills).toBe('weekly-report');
  });

  // A scalar `skills:` is normalised at AGENT.md parse time, but a definition
  // from any other ingress (a managed or enterprise catalog) reaches this loop
  // unnormalised — and the fail-loud warning sat behind `Array.isArray`, so
  // that shape stayed exactly as silent as it was before the normaliser.
  it('warns loudly when a scalar skills declaration reached the loop unresolved', async () => {
    clearLogs();
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({
      agent: { name: 'tester', systemPrompt: 'sys', tools: [], skills: 'weekly-report' } as never,
      task: 'do the thing',
    });

    const warned = getRecentLogs({ module: 'subagentLoop', level: 'warn' });
    const entry = warned.find((log) => log.message.includes('preload'));
    expect(entry).toBeDefined();
    expect(entry?.data?.skills).toBe('weekly-report');
  });

  it('warns loudly about a declared skill that could not be found', async () => {
    clearLogs();
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({
      agent: { name: 'tester', systemPrompt: 'sys', tools: [], skills: ['gone'] } as never,
      task: 'do the thing',
      preloadedSkills: {
        text: '## Preloaded Skills\nguidance\n\n### Declared but not found\n"gone"',
        resolved: [],
        missing: ['gone'],
        truncated: [],
      },
    });

    const warned = getRecentLogs({ module: 'subagentLoop', level: 'warn' });
    const entry = warned.find((log) => log.message.includes('could not be preloaded'));
    expect(entry?.data?.missing).toBe('gone');
  });

  it('uses the IM workspace inherited by a delegate instead of the global workspace reader', async () => {
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({
      agent,
      task: 'do the thing',
      imContext: { platform: 'dchat', workspacePath: '/im/workspace' },
      workspaceReader: { getCurrentPath: () => '/global/workspace' },
    });

    const chatOptions = mockClaudeChat.mock.calls[0][1] as { systemPrompt?: string };
    expect(chatOptions.systemPrompt).toContain('Path: /im/workspace');
    expect(chatOptions.systemPrompt).not.toContain('/global/workspace');
  });

  /**
   * C8 — the narration rules reach delegations too.
   *
   * `buildSystemPromptSections` (where the main loop gets them) never runs for
   * a subagent: this loop builds its own prompt. But subagents own browser tabs
   * per RUN, so they hit the same refusals — and were getting none of the
   * guidance on how to report them.
   */
  it('gives a subagent holding browser tools the narration rules', async () => {
    mockGetAllTools.mockReturnValue(
      ['read_file', 'abu-browser__get_tabs'].map((name) => ({
        name,
        description: name,
        inputSchema: { type: 'object', properties: {} },
        execute: vi.fn(),
      })),
    );
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({ agent, task: 'read the page' });

    const { systemPrompt } = mockClaudeChat.mock.calls[0][1] as { systemPrompt?: string };
    expect(systemPrompt).toContain('Never repeat internal identifiers to the user');
    expect(systemPrompt).toContain('explains why an action was refused or cancelled');
    expect(systemPrompt).toContain('Do not narrate your troubleshooting');
  });

  it('omits the browser narration rules from a roster that has no browser tool', async () => {
    // The default roster (read_file/computer/...) holds no browser tool — a run
    // that cannot reach a page must not pay tokens for rules about pages.
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({ agent, task: 'do the thing' });

    const { systemPrompt } = mockClaudeChat.mock.calls[0][1] as { systemPrompt?: string };
    expect(systemPrompt).not.toContain('Never repeat internal identifiers to the user');
  });

  it('starts a delegated multimodal turn with source blocks in order and task text last', async () => {
    const imageBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    mockReadDelegatedMedia.mockResolvedValue(imageBytes);
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({
      agent,
      task: 'Describe the image.',
      delegatedUserTurn: {
        schemaVersion: 1,
        origin: { conversationId: 'conv-1', loopId: 'loop-1', messageId: 'user-1' },
        content: [
          { type: 'text', text: 'The first label.' },
          { type: 'image', attachment: { id: 'attachment_opaque_1', sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 12 } },
          { type: 'text', text: 'The second label.' },
        ],
      },
      ...trustedDelegatedOrigin,
    } as never);

    const firstMessages = mockClaudeChat.mock.calls[0][0] as Array<{ role: string; content: unknown }>;
    const firstUserMessage = firstMessages.find((message) => message.role === 'user');
    expect(firstUserMessage?.content).toEqual([
      { type: 'text', text: 'The first label.' },
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: 'iVBORw0KGgoBAgME',
        },
      },
      { type: 'text', text: 'The second label.' },
      { type: 'text', text: 'Describe the image.' },
    ]);
    expect(mockReadDelegatedMedia).toHaveBeenCalledWith(
      'conv-1',
      {
        id: 'attachment_opaque_1',
        sha256: 'a'.repeat(64),
        mediaType: 'image/png',
        bytes: 12,
      },
      undefined,
    );
    expect(mockReadDelegatedMedia).toHaveBeenCalledTimes(1);

    const firstBudgetMessages = mockEnforceContextBudget.mock.calls[0][0] as Array<{ id: string; content: unknown }>;
    expect(firstBudgetMessages[0].id).toBe('sub-user-0');
    expect(Array.isArray(firstBudgetMessages[0].content)).toBe(true);
  });

  it('fails before reading delegated media or calling the adapter when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await runSubagentLoop({
      agent,
      task: 'Describe the image.',
      signal: controller.signal,
      delegatedUserTurn: {
        schemaVersion: 1,
        origin: { conversationId: 'conv-1', loopId: 'loop-1', messageId: 'user-1' },
        content: [{ type: 'image', attachment: { id: 'attachment_opaque_abort', sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 12 } }],
      },
      ...trustedDelegatedOrigin,
    });

    expect(result.stopReason).toBe('aborted');
    expect(mockReadDelegatedMedia).not.toHaveBeenCalled();
    expect(mockClaudeChat).not.toHaveBeenCalled();
  });

  it('fails closed before reading media or calling the adapter for a text-only target', async () => {
    mockResolveAgentModel.mockReturnValue('deepseek-chat');

    const result = await runSubagentLoop({
      agent,
      task: 'Describe the image.',
      delegatedUserTurn: {
        schemaVersion: 1,
        origin: { conversationId: 'conv-1', loopId: 'loop-1', messageId: 'user-1' },
        content: [{ type: 'image', attachment: { id: 'attachment_opaque_text', sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 12 } }],
      },
      ...trustedDelegatedOrigin,
    });

    expect(result.stopReason).toBe('error');
    expect(result.text).toContain('does not support image input');
    expect(mockReadDelegatedMedia).not.toHaveBeenCalled();
    expect(mockClaudeChat).not.toHaveBeenCalled();
  });

  it('reads an unknown custom model like the main loop: images go unless the user ticked the box off', async () => {
    mockResolveAgentModel.mockReturnValue('unlisted-proxy-model');
    mockGetActiveProvider.mockReturnValue({
      id: 'custom-p1', source: 'custom', name: 'Custom proxy', enabled: true,
      apiFormat: 'anthropic', baseUrl: 'https://example.invalid', apiKey: 'sk-test', models: [], status: 'verified', sortOrder: 0,
    });
    const delegatedUserTurn = {
      schemaVersion: 1,
      origin: { conversationId: 'conv-1', loopId: 'loop-1', messageId: 'user-1' },
      content: [{ type: 'image', attachment: { id: 'attachment_unknown', sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 12 } }],
    } as never;

    // Nothing declared: the same answer the main loop gives (see resolveModelDeclared.test.ts).
    mockReadDelegatedMedia.mockResolvedValue(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]));
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));
    const unspecified = await runSubagentLoop({ agent, task: 'Describe it.', delegatedUserTurn, ...trustedDelegatedOrigin });
    expect(unspecified.stopReason).not.toBe('error');
    expect(mockClaudeChat).toHaveBeenCalledOnce();
    mockClaudeChat.mockClear();
    mockReadDelegatedMedia.mockClear();

    mockGetActiveProvider.mockReturnValue({
      id: 'custom-p1', source: 'custom', name: 'Custom proxy', enabled: true,
      apiFormat: 'anthropic', baseUrl: 'https://example.invalid', apiKey: 'sk-test', models: [], status: 'verified', sortOrder: 0,
      declaredCapabilities: { supportsImages: true },
    });
    mockReadDelegatedMedia.mockResolvedValue(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]));
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));
    await runSubagentLoop({ agent, task: 'Describe it.', delegatedUserTurn, ...trustedDelegatedOrigin });
    expect(mockClaudeChat).toHaveBeenCalledOnce();

    mockClaudeChat.mockClear();
    mockReadDelegatedMedia.mockClear();
    mockGetActiveProvider.mockReturnValue({
      id: 'custom-p1', source: 'custom', name: 'Custom proxy', enabled: true,
      apiFormat: 'anthropic', baseUrl: 'https://example.invalid', apiKey: 'sk-test', models: [], status: 'verified', sortOrder: 0,
      declaredCapabilities: { supportsImages: false },
    });
    const denied = await runSubagentLoop({ agent, task: 'Describe it.', delegatedUserTurn, ...trustedDelegatedOrigin });
    expect(denied.stopReason).toBe('error');
    expect(mockReadDelegatedMedia).not.toHaveBeenCalled();
    expect(mockClaudeChat).not.toHaveBeenCalled();
  });

  it('does not read or base64-materialize a MediaRef until the adapter request seam', async () => {
    mockReadDelegatedMedia.mockResolvedValue(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]));
    mockEnforceContextBudget.mockImplementation((msgs: unknown[]) => {
      expect(mockReadDelegatedMedia).not.toHaveBeenCalled();
      return { messages: msgs, tokensBefore: 1, tokensAfter: 1, inputBudget: 100000, safetyMarginTokens: 1000, strategy: 'unchanged' };
    });
    mockClaudeChat.mockImplementationOnce(async (messages: unknown, opts: unknown, onEvent: (e: StreamEvent) => void) => {
      expect(mockReadDelegatedMedia).toHaveBeenCalledOnce();
      expect(JSON.stringify(messages)).toContain('iVBORw0KGgoBAgME');
      void opts;
      onEvent({ type: 'done', stopReason: 'end_turn' } as StreamEvent);
    });

    await runSubagentLoop({
      agent,
      task: 'Describe it.',
      delegatedUserTurn: {
        schemaVersion: 1,
        origin: { conversationId: 'conv-1', loopId: 'loop-1', messageId: 'user-1' },
        content: [{ type: 'image', attachment: { id: 'attachment_seam', sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 12 } }],
      },
      ...trustedDelegatedOrigin,
    } as never);

    expect(mockEnforceContextBudget).toHaveBeenCalled();
    expect(mockReadDelegatedMedia).toHaveBeenCalled();
    expect(mockReadDelegatedMedia.mock.invocationCallOrder[0])
      .toBeGreaterThan(mockEnforceContextBudget.mock.invocationCallOrder[0]);
  });

  it('re-materializes delegated media for every provider retry instead of caching base64 for the run', async () => {
    vi.useFakeTimers();
    mockReadDelegatedMedia
      .mockResolvedValueOnce(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]))
      .mockResolvedValueOnce(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 2]));
    mockClaudeChat
      .mockImplementationOnce(async () => {
        throw new LLMError('temporary transport error', 'network_error', {
          retryable: true,
          retryAfterMs: 1,
        });
      })
      .mockImplementationOnce(emits([
        { type: 'text', text: 'done' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));

    const run = runSubagentLoop({
      agent,
      task: 'Describe it.',
      delegatedUserTurn: {
        schemaVersion: 1,
        origin: { conversationId: 'conv-1', loopId: 'loop-1', messageId: 'user-1' },
        content: [{ type: 'image', attachment: { id: 'attachment_retry', sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 9 } }],
      },
      ...trustedDelegatedOrigin,
    } as never);

    await vi.waitFor(() => expect(mockClaudeChat).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(5);
    const result = await run;

    expect(result.text).toBe('done');
    expect(mockClaudeChat).toHaveBeenCalledTimes(2);
    expect(mockReadDelegatedMedia).toHaveBeenCalledTimes(2);
  });

  it('uses the explicit text-only fallback without reading delegated image bytes', async () => {
    mockResolveAgentModel.mockReturnValue('deepseek-chat');
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({
      agent,
      task: 'Describe the image.',
      delegatedMediaFallback: 'text-only',
      delegatedUserTurn: {
        schemaVersion: 1,
        origin: { conversationId: 'conv-1', loopId: 'loop-1', messageId: 'user-1' },
        content: [{ type: 'image', attachment: { id: 'attachment_opaque_fallback', sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 12 } }],
      },
      ...trustedDelegatedOrigin,
    });

    const messages = mockClaudeChat.mock.calls[0][0] as Array<{ role: string; content: unknown }>;
    expect(messages.find((message) => message.role === 'user')?.content).toEqual([
      { type: 'text', text: '[Attached image omitted because the selected subagent model does not support vision.]' },
      { type: 'text', text: 'Describe the image.' },
    ]);
    expect(mockReadDelegatedMedia).not.toHaveBeenCalled();
  });

  it('fails closed before reading media or calling the adapter for a document-unsupported target', async () => {
    mockResolveAgentModel.mockReturnValue('gpt-4o');

    const result = await runSubagentLoop({
      agent,
      task: 'Read the document.',
      delegatedUserTurn: {
        schemaVersion: 1,
        origin: { conversationId: 'conv-1', loopId: 'loop-1', messageId: 'user-1' },
        content: [{ type: 'document', attachment: { id: 'attachment_opaque_document', sha256: 'a'.repeat(64), mediaType: 'application/pdf', bytes: 12 } }],
      },
      ...trustedDelegatedOrigin,
    });

    expect(result.stopReason).toBe('error');
    expect(result.text).toContain('does not support document input');
    expect(mockReadDelegatedMedia).not.toHaveBeenCalled();
    expect(mockClaudeChat).not.toHaveBeenCalled();
  });

  it('fails before the adapter request when a delegated media ref cannot be read', async () => {
    mockReadDelegatedMedia.mockResolvedValue(null);

    const result = await runSubagentLoop({
      agent,
      task: 'Describe the image.',
      delegatedUserTurn: {
        schemaVersion: 1,
        origin: { conversationId: 'conv-1', loopId: 'loop-1', messageId: 'user-1' },
        content: [
          { type: 'image', attachment: { id: 'attachment_opaque_1', sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 12 } },
        ],
      },
      ...trustedDelegatedOrigin,
    } as never);

    expect(mockClaudeChat).not.toHaveBeenCalled();
    expect(result.stopReason).toBe('error');
    expect(result.text).toContain('stored media is missing or corrupt');
  });

  it('keeps text-only delegated turns on the original string path', async () => {
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({
      agent,
      task: 'Summarize this.',
      context: 'Use bullets.',
      delegatedUserTurn: {
        schemaVersion: 1,
        origin: { conversationId: 'conv-1', loopId: 'loop-1', messageId: 'user-1' },
        content: [
          { type: 'text', text: 'The parent user had no media.' },
        ],
      },
      ...trustedDelegatedOrigin,
    } as never);

    const firstMessages = mockClaudeChat.mock.calls[0][0] as Array<{ role: string; content: unknown }>;
    expect(firstMessages.find((message) => message.role === 'user')?.content).toBe('Summarize this.\n\nUse bullets.');
    expect(mockReadDelegatedMedia).not.toHaveBeenCalled();
  });

  it.each([
    ['path-like origin', {
      schemaVersion: 1,
      origin: { conversationId: '../conv-1', loopId: 'loop-1', messageId: 'user-1' },
      content: [{ type: 'text', text: 'text-only but forged origin' }],
    }],
    ['extra field', {
      schemaVersion: 1,
      origin: { conversationId: 'conv-1', loopId: 'loop-1', messageId: 'user-1' },
      content: [{ type: 'text', text: 'text-only with extra field', filePath: '/tmp/secret.png' }],
    }],
  ])('fails closed before the adapter for text-only delegatedUserTurn with %s', async (_label, delegatedUserTurn) => {
    const result = await runSubagentLoop({
      agent,
      task: 'Summarize this.',
      delegatedUserTurn,
    } as never);

    expect(mockClaudeChat).not.toHaveBeenCalled();
    expect(result.stopReason).toBe('error');
    expect(result.text).toContain('invalid envelope');
  });

  it('compacts a long run mid-task: the task stays verbatim, earlier steps become the summary', async () => {
    const { scanMemoryFiles } = await import('../memdir/scan');
    const memory = {
      filename: 'old-file.md', filePath: '/mock/old-file.md', name: 'old-file.md', description: 'secret preview',
      type: 'project', source: 'agent_explicit', created: 1, updated: 1, accessCount: 0, private: false,
    } as const;
    vi.mocked(scanMemoryFiles).mockResolvedValue([memory]);
    // A 40 000-token window: a few long tool results pass 90 % of the input budget.
    mockGetActiveProvider.mockReturnValue({
      id: 'p1',
      apiFormat: 'anthropic',
      baseUrl: undefined,
      models: [{ id: 'claude-opus-4-8', label: 'claude-opus-4-8', contextWindow: 40_000 }],
    } as never);
    mockExecuteAnyTool.mockResolvedValue(`listing ${'x'.repeat(20_000)}`);
    let workRequests = 0;
    mockClaudeChat.mockImplementation(async (msgs: Array<{ content: unknown }>, _opts: unknown, onEvent: (e: StreamEvent) => void) => {
      const last = msgs[msgs.length - 1];
      if (typeof last.content === 'string' && last.content.startsWith('Stop working on the task')) {
        onEvent({ type: 'text', text: 'SUMMARY-OF-EARLIER-STEPS' } as StreamEvent);
        onEvent({ type: 'done', stopReason: 'end_turn' } as StreamEvent);
        return;
      }
      workRequests += 1;
      vi.mocked(scanMemoryFiles).mockResolvedValue([{ ...memory, private: true }]);
      if (workRequests <= 8) {
        onEvent({ type: 'tool_use', id: `tool-${workRequests}`, name: 'noop', input: {} } as StreamEvent);
        onEvent({ type: 'done', stopReason: 'tool_use' } as StreamEvent);
        return;
      }
      onEvent({ type: 'text', text: 'done' } as StreamEvent);
      onEvent({ type: 'done', stopReason: 'end_turn' } as StreamEvent);
    });

    const result = await runSubagentLoop({ agent, task: 'List the folder eight times.', ...trustedDelegatedOrigin } as never)
      .finally(() => { vi.mocked(scanMemoryFiles).mockResolvedValue([]); });

    expect(result.text).toBe('done');
    const calls = mockClaudeChat.mock.calls.map((call) => call[0] as Array<{ id: string; role: string; content: unknown }>);
    const summaryIndex = calls.findIndex((msgs) => {
      const last = msgs[msgs.length - 1];
      return typeof last.content === 'string' && last.content.startsWith('Stop working on the task');
    });
    expect(summaryIndex).toBeGreaterThan(0);
    expect(mockClaudeChat.mock.calls[0][1].systemPrompt).toContain('secret preview');
    for (const call of mockClaudeChat.mock.calls.slice(1)) {
      expect(JSON.stringify(call.slice(0, 2))).not.toMatch(/secret preview|old-file\.md/);
    }
    // The request after the summary: the task verbatim, then the summary, then the newest steps.
    const afterSummary = calls[summaryIndex + 1];
    expect(JSON.stringify(afterSummary[0].content)).toContain('List the folder eight times.');
    expect(afterSummary.some((m) => typeof m.content === 'string' && m.content.includes('SUMMARY-OF-EARLIER-STEPS'))).toBe(true);
    expect(afterSummary.length).toBeLessThan(calls[summaryIndex - 1].length);
    // The summary request carries the task and the steps it condenses.
    expect(JSON.stringify(calls[summaryIndex][0].content)).toContain('List the folder eight times.');
  });

  it('informs subagents that their tool and permission boundary is fixed', async () => {
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({ agent, task: 'do the thing' });

    const chatOptions = mockClaudeChat.mock.calls[0][1] as { systemPrompt?: string };
    expect(chatOptions.systemPrompt).toContain('## Tool and Permission Boundaries');
    expect(chatOptions.systemPrompt).toContain('fixed when this run started and cannot be expanded in this session');
    expect(chatOptions.systemPrompt).toContain('tell the parent agent exactly what is missing');
    expect(chatOptions.systemPrompt).toContain('Do not work around a missing tool by simulating it or installing alternative software');
  });

  it('applies wildcard matching to agent.tools and warns when an entry matches no known tool', async () => {
    mockGetAllTools.mockReturnValue([
      { name: 'read_file', description: 'read', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
      { name: 'abu-browser__screenshot', description: 'shot', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
      { name: 'write_file', description: 'write', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
    ]);
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runSubagentLoop({
        agent: { ...agent, tools: ['abu-browser__*', 'missing_tool'] },
        task: 'do the thing',
      });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('tools entries matched no known tools: missing_tool'));
    } finally {
      warnSpy.mockRestore();
    }

    const chatOptions = mockClaudeChat.mock.calls[0][1] as { tools?: Array<{ name: string }> };
    expect(chatOptions.tools?.map((t) => t.name)).toEqual(['abu-browser__screenshot']);
  });

  it('expands the senior engineer builtin browser wildcard into browser tools', async () => {
    mockGetAllTools.mockReturnValue([
      { name: 'abu-browser__screenshot', description: 'shot', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
      { name: 'write_file', description: 'write', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
    ]);
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    // Builtins are normally registered during application discovery. This
    // isolated loop test deliberately bypasses discovery's filesystem work.
    (agentRegistry as unknown as { registerBuiltins: () => void }).registerBuiltins();
    const seniorEngineer = agentRegistry.getAgent('高级开发工程师');
    expect(seniorEngineer).toBeDefined();
    await runSubagentLoop({ agent: seniorEngineer!, task: 'inspect the page' });

    const chatOptions = mockClaudeChat.mock.calls[0][1] as { tools?: Array<{ name: string }> };
    expect(chatOptions.tools?.map((tool) => tool.name)).toContain('abu-browser__screenshot');
  });

  it('fails before the model starts when a declared MCP tool is unavailable', async () => {
    mockGetAllTools.mockReturnValue([
      { name: 'read_file', description: 'read', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
    ]);

    const result = await runSubagentLoop({
      agent: { ...agent, name: 'notion-researcher', tools: ['notion__query', 'slack__*'] },
      task: 'do the thing',
    });

    expect(result.stopReason).toBe('error');
    expect(result.text).toContain('notion-researcher');
    expect(result.text).toContain('notion__query');
    expect(result.text).not.toContain('slack__*');
    expect(mockClaudeChat).not.toHaveBeenCalled();
    expect(mockExecuteAnyTool).not.toHaveBeenCalled();
  });

  it('returns a structured config error for non-string AGENT.md tools entries', async () => {
    const result = await runSubagentLoop({
      agent: { ...agent, name: 'malformed-agent', tools: ['read_file', null, 42] as never },
      task: 'do the thing',
    });

    expect(result.stopReason).toBe('error');
    expect(result.text).toContain('malformed-agent');
    expect(result.text).toContain('2, 3');
    expect(mockClaudeChat).not.toHaveBeenCalled();
    expect(mockExecuteAnyTool).not.toHaveBeenCalled();
  });

  it('fails closed before the model when an AGENT.md tools entry is blank', async () => {
    const result = await runSubagentLoop({
      agent: { ...agent, name: 'blank-agent', tools: ['   '] },
      task: 'do the thing',
    });

    expect(result.stopReason).toBe('error');
    expect(result.text).toContain('blank-agent');
    expect(result.text).toContain('1');
    expect(mockClaudeChat).not.toHaveBeenCalled();
    expect(mockExecuteAnyTool).not.toHaveBeenCalled();
  });

  it.each(['notion__query', { server: 'notion' }])(
    'returns a structured config error when AGENT.md tools is the non-array value %j',
    async (tools) => {
      const result = await runSubagentLoop({
        agent: { ...agent, name: 'malformed-agent', tools: tools as never },
        task: 'do the thing',
      });

      expect(result.stopReason).toBe('error');
      expect(result.text).toContain('malformed-agent');
      expect(result.text).toContain('tools');
      expect(mockClaudeChat).not.toHaveBeenCalled();
      expect(mockExecuteAnyTool).not.toHaveBeenCalled();
    },
  );

  it.each(['write_file', ['read_file', null], ['   ']])(
    'fails closed for malformed AGENT.md disallowed-tools value %j',
    async (disallowedTools) => {
      const result = await runSubagentLoop({
        agent: { ...agent, name: 'malformed-agent', disallowedTools: disallowedTools as never },
        task: 'do the thing',
      });

      expect(result.stopReason).toBe('error');
      expect(result.text).toContain('malformed-agent');
      expect(result.text).toContain('disallowed-tools');
      expect(mockClaudeChat).not.toHaveBeenCalled();
      expect(mockExecuteAnyTool).not.toHaveBeenCalled();
    },
  );

  it('applies wildcard matching to agent.disallowedTools and warns when an entry matches no known tool', async () => {
    mockGetAllTools.mockReturnValue([
      { name: 'read_file', description: 'read', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
      { name: 'abu-browser__screenshot', description: 'shot', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
      { name: 'abu-browser__click', description: 'click', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
    ]);
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runSubagentLoop({
        agent: { ...agent, disallowedTools: ['abu-browser__*', 'missing_tool'] },
        task: 'do the thing',
      });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('disallowedTools entries matched no known tools: missing_tool'));
    } finally {
      warnSpy.mockRestore();
    }

    const chatOptions = mockClaudeChat.mock.calls[0][1] as { tools?: Array<{ name: string }> };
    expect(chatOptions.tools?.map((t) => t.name)).toEqual(['read_file']);
  });

  it('keeps exact agent.tools names working under the shared matcher', async () => {
    mockGetAllTools.mockReturnValue([
      { name: 'read_file', description: 'read', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
      { name: 'write_file', description: 'write', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
    ]);
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({
      agent: { ...agent, tools: ['read_file'] },
      task: 'do the thing',
    });

    const chatOptions = mockClaudeChat.mock.calls[0][1] as { tools?: Array<{ name: string }> };
    expect(chatOptions.tools?.map((t) => t.name)).toEqual(['read_file']);
  });

  it('keeps exact disallowedTools matching narrow', async () => {
    mockGetAllTools.mockReturnValue([
      { name: 'read_file', description: 'read', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
      { name: 'read_file_v2', description: 'read v2', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
    ]);
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({
      agent: { ...agent, disallowedTools: ['read_file'] },
      task: 'do the thing',
    });

    const chatOptions = mockClaudeChat.mock.calls[0][1] as { tools?: Array<{ name: string }> };
    expect(chatOptions.tools?.map((t) => t.name)).toEqual(['read_file_v2']);
  });

  it('marks adapter failures with structured stopReason=error', async () => {
    mockClaudeChat.mockRejectedValueOnce(new Error('adapter failed'));

    const result = await runSubagentLoop({ agent, task: 'do the thing' });

    expect(result.text).toContain('adapter failed');
    expect(result.stopReason).toBe('error');
  });

  it('preserves a bounded content-policy projection from a delegated provider failure', async () => {
    const upstream = {
      status: 403,
      error_type: 'governance.alicloud_content_safety_input_rejected',
      traceId: 'subagent-trace-403',
      summary: 'provider rejected the request',
    } as const;
    mockClaudeChat.mockRejectedValueOnce(new LLMError(
      '{"private":"raw delegated provider body"}',
      'content_policy',
      {
        retryable: false,
        statusCode: 403,
        rawBody: '{"private":"raw delegated provider body"}',
        upstream,
      },
    ));

    const result = await runSubagentLoop({ agent, task: 'do the thing' });

    expect(result.stopReason).toBe('error');
    expect(result.upstream).toEqual(upstream);
    expect(result.text).toMatch(/content[- ]safety|内容安全/i);
    expect(result.text).not.toContain('raw delegated provider body');
  });

  it('marks a normal end_turn with no text or tools as no-content error', async () => {
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    const result = await runSubagentLoop({ agent, task: 'do the thing' });

    expect(result.text).toContain('no content');
    expect(result.stopReason).toBe('error');
    expect(mockExecuteAnyTool).not.toHaveBeenCalled();
  });

  it('recovers from an empty truncation without emitting consecutive user messages', async () => {
    // Turn 1: empty truncation (no text, no tool calls). Turn 2: normal completion.
    mockClaudeChat
      .mockImplementationOnce(emits([{ type: 'done', stopReason: 'max_tokens' } as StreamEvent]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'the final answer' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));

    const result = await runSubagentLoop({ agent, task: 'do the thing' });

    // Recovery fired: the loop re-prompted instead of ending on the first truncation.
    expect(mockClaudeChat).toHaveBeenCalledTimes(2);

    // #1 regression: the second request's history must not contain two consecutive
    // user-role messages (Anthropic rejects that with a 400). An empty truncation
    // still records an assistant turn between the two user messages.
    const secondCallMessages = mockClaudeChat.mock.calls[1][0] as Array<{ role: string }>;
    const hasConsecutiveUsers = secondCallMessages.some(
      (m, i) => i > 0 && m.role === 'user' && secondCallMessages[i - 1].role === 'user',
    );
    expect(hasConsecutiveUsers).toBe(false);

    // The resumed answer is returned.
    expect(result.text).toContain('the final answer');
    expect(result.stopReason).toBe('completed');
    expect(result.turnCount).toBe(2);
  });

  it('lets a delegated model rewrite a malformed operation once, then reports it', async () => {
    mockClaudeChat.mockImplementation(async (_m: unknown, _o: unknown, onEvent: (e: StreamEvent) => void) => {
      onEvent({ type: 'malformed_tool_call', raw: '<invoke name="noop">' });
      onEvent({ type: 'done', stopReason: 'end_turn' });
    });

    const result = await runSubagentLoop({
      agent: { name: 'tester', systemPrompt: 'sys', tools: [], maxTurns: 5 } as never,
      task: 'task',
    });

    expect(mockClaudeChat).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(mockClaudeChat.mock.calls[1][0])).toContain('could not be parsed');
    expect(result.stopReason).toBe('error');
    expect(result.text).toContain(getI18n().chat.malformedToolCall);
    expect(result.text).not.toContain('could not be parsed');
    expect(result.text).not.toContain('<invoke');
  });

  it('carries on after one quiet rewrite of a malformed delegated operation', async () => {
    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'malformed_tool_call', raw: '<tool_call>{"name":' },
        { type: 'done', stopReason: 'end_turn' },
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'rewritten properly' },
        { type: 'done', stopReason: 'end_turn' },
      ]));

    const result = await runSubagentLoop({ agent, task: 'task' });

    expect(mockClaudeChat).toHaveBeenCalledTimes(2);
    expect(result.stopReason).toBe('completed');
    expect(result.text).toBe('rewritten properly');
  });

  it('ends after giving up even when an instruction for the member is waiting', async () => {
    const { enqueueDispatchInput, clearDispatchInputs } = await import('./dispatchInput');
    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'malformed_tool_call', raw: '<invoke name="noop">' },
        { type: 'done', stopReason: 'end_turn' },
      ]))
      .mockImplementationOnce(async (_m: unknown, _o: unknown, onEvent: (e: StreamEvent) => void) => {
        onEvent({ type: 'malformed_tool_call', raw: '<invoke name="noop">' });
        enqueueDispatchInput('malformed-input:0', 'Try harder');
        onEvent({ type: 'done', stopReason: 'end_turn' });
      });
    try {
      const result = await runSubagentLoop({ agent, task: 'task', dispatchKey: 'malformed-input:0' });

      // 放弃之后直接结束，等待中的指令按已有路径交回给派活的一方
      expect(mockClaudeChat).toHaveBeenCalledTimes(2);
      expect(result.stopReason).toBe('error');
      expect(result.text.split(getI18n().chat.malformedToolCall).length - 1).toBe(1);
    } finally { clearDispatchInputs('malformed-input:0'); }
  });

  it('does not let an unparseable native call restore the delegated rewrite chance', async () => {
    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'malformed_tool_call', raw: '<invoke name="noop">' },
        { type: 'done', stopReason: 'end_turn' },
      ]))
      .mockImplementationOnce(emits([
        { type: 'tool_use', id: 'bad-native', name: 'noop', input: { _parse_error: 'bad json' } },
        { type: 'done', stopReason: 'tool_use' },
      ]))
      .mockImplementation(emits([
        { type: 'malformed_tool_call', raw: '<invoke name="noop">' },
        { type: 'done', stopReason: 'end_turn' },
      ]));

    const result = await runSubagentLoop({ agent, task: 'task' });

    // 写坏 → 无法解析的原生调用 → 再写坏：第二次写坏直接放弃
    expect(mockClaudeChat).toHaveBeenCalledTimes(3);
    expect(result.stopReason).toBe('error');
    expect(result.text).toContain(getI18n().chat.malformedToolCall);
  });

  it('rewrites a delegated operation quietly again after a proper operation came in between', async () => {
    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'malformed_tool_call', raw: '<invoke name="noop">' },
        { type: 'done', stopReason: 'end_turn' },
      ]))
      .mockImplementationOnce(emits([
        { type: 'tool_use', id: 'good-native', name: 'noop', input: {} },
        { type: 'done', stopReason: 'tool_use' },
      ]))
      .mockImplementationOnce(emits([
        { type: 'malformed_tool_call', raw: '<invoke name="noop">' },
        { type: 'done', stopReason: 'end_turn' },
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'all done' },
        { type: 'done', stopReason: 'end_turn' },
      ]));

    const result = await runSubagentLoop({ agent, task: 'task' });

    // 写坏 → 正常操作 → 再写坏：第二次写坏仍然悄悄重写一次
    expect(mockClaudeChat).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(mockClaudeChat.mock.calls[3][0]).split('could not be parsed').length - 1).toBe(2);
    expect(result.stopReason).toBe('completed');
    expect(result.text).toContain('all done');
    expect(result.text).not.toContain(getI18n().chat.malformedToolCall);
  });

  it('treats a delegated operation cut off by the output limit as a truncation and keeps the rewrite for later', async () => {
    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'malformed_tool_call', raw: '<tool_call>{"name":"noop","arguments":{"x"' },
        { type: 'done', stopReason: 'max_tokens' },
      ]))
      .mockImplementationOnce(emits([
        { type: 'malformed_tool_call', raw: '<invoke name="noop">' },
        { type: 'done', stopReason: 'end_turn' },
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'done at last' },
        { type: 'done', stopReason: 'end_turn' },
      ]));

    const result = await runSubagentLoop({ agent, task: 'task' });

    expect(mockClaudeChat).toHaveBeenCalledTimes(3);
    // 被截断的那一次只走截断续写，不消耗写坏重写的机会
    const second = JSON.stringify(mockClaudeChat.mock.calls[1][0]);
    expect(second).toContain('Output token limit reached');
    expect(second).not.toContain('could not be parsed');
    expect(JSON.stringify(mockClaudeChat.mock.calls[2][0])).toContain('could not be parsed');
    expect(result.stopReason).toBe('completed');
    expect(result.text).toContain('done at last');
    expect(result.text).not.toContain(getI18n().chat.malformedToolCall);
  });

  it('stops at the truncation limit when every delegated reply is an operation cut off by the output limit', async () => {
    mockClaudeChat.mockImplementation(emits([
      { type: 'malformed_tool_call', raw: '<tool_call>{"name":"noop","arguments":{"x"' },
      { type: 'done', stopReason: 'max_tokens' },
    ]));

    const result = await runSubagentLoop({ agent, task: 'task' });

    // 第一次加三次截断续写，写坏重写一次也没有发生
    expect(mockClaudeChat).toHaveBeenCalledTimes(4);
    expect(result.stopReason).toBe('error');
    expect(result.text).toContain(getI18n().chat.subagent.outputLimitIncomplete);
    expect(result.text).not.toContain(getI18n().chat.malformedToolCall);
    expect(mockClaudeChat.mock.calls.map((call) => JSON.stringify(call[0])).join(''))
      .not.toContain('could not be parsed');
  });

  // Contract that agentLoop's @agent delegate branch depends on: when the user
  // aborts MID-RUN, runSubagentLoop RETURNS a (partial/cancelled) SubagentResult
  // — it does NOT throw. Therefore the delegate branch must re-check
  // signal.aborted AFTER the await to report {reason:'aborted'}; a throw-based
  // abort path would never fire. If anyone regresses this to throw on abort, the
  // delegate abort fix silently breaks — this test guards the premise.
  //
  // An already-aborted-at-entry signal now returns before delegated media is read
  // or a provider is called. This test separately guards the mid-run return shape.
  it('returns a SubagentResult (does not throw) when aborted mid-run', async () => {
    const ac = new AbortController();
    // Turn 0: the user hits Stop during the LLM call, then the model still emits a
    // tool call so the loop would continue — the top-of-turn abort check on turn 1
    // catches the cancellation and returns.
    mockClaudeChat.mockImplementationOnce(async (_m: unknown, _o: unknown, onEvent: (e: StreamEvent) => void) => {
      ac.abort();
      onEvent({ type: 'tool_use', id: 't1', name: 'noop', input: {} } as StreamEvent);
      onEvent({ type: 'done', stopReason: 'tool_use' } as StreamEvent);
    });

    const result = await runSubagentLoop({ agent, task: 'do the thing', signal: ac.signal });

    // Returned (not thrown) as a SubagentResult, and did not start another turn.
    expect(result).toBeInstanceOf(SubagentResult);
    expect(result.stopReason).toBe('aborted');
    expect(mockClaudeChat).toHaveBeenCalledTimes(1);
  });

  it('classifies an adapter rejection caused by a mid-stream abort as aborted, not error', async () => {
    const ac = new AbortController();
    mockClaudeChat.mockImplementationOnce(async () => {
      ac.abort();
      throw new DOMException('The operation was aborted', 'AbortError');
    });

    const result = await runSubagentLoop({ agent, task: 'do the thing', signal: ac.signal });

    expect(result).toBeInstanceOf(SubagentResult);
    expect(result.stopReason).toBe('aborted');
    expect(result.text).toContain('cancelled');
    expect(mockClaudeChat).toHaveBeenCalledTimes(1);
  });

  it('escalates the output budget on the recovery turn', async () => {
    mockClaudeChat
      .mockImplementationOnce(emits([{ type: 'done', stopReason: 'max_tokens' } as StreamEvent]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'done' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));

    await runSubagentLoop({ agent, task: 'do the thing' });

    const firstMaxTokens = (mockClaudeChat.mock.calls[0][1] as { maxTokens: number }).maxTokens;
    const secondMaxTokens = (mockClaudeChat.mock.calls[1][1] as { maxTokens: number }).maxTokens;
    expect(secondMaxTokens).toBeGreaterThan(firstMaxTokens);
  });

  // Bug #4: a turn truncated by max_tokens AFTER emitting a complete tool call.
  // Previously the subagent broke before executing it (toolCallCount > 0 was
  // excluded from recovery), discarding the work. It must instead execute the
  // tool, send the result back, and let the model resume.
  it('continues a max_tokens turn that carries complete tool calls (executes + resumes)', async () => {
    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'tool_use', id: 't1', name: 'do_work', input: { x: 1 } } as StreamEvent,
        { type: 'done', stopReason: 'max_tokens' } as StreamEvent,
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'finished after the tool' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));

    const result = await runSubagentLoop({ agent, task: 'do the thing' });

    // The truncated-but-complete tool call was executed, not discarded.
    expect(mockExecuteAnyTool).toHaveBeenCalledTimes(1);
    // The loop continued to a second turn instead of ending on the truncation.
    expect(mockClaudeChat).toHaveBeenCalledTimes(2);
    expect(result.text).toContain('finished after the tool');

    // Tool execution is real progress, so this is treated like a normal tool_use
    // turn: the recovery counter resets and the budget is NOT escalated (the resume
    // gets a fresh base budget). This keeps the shared recovery counter clean for a
    // later pure-text truncation and avoids an unbounded escalate-every-turn loop.
    const firstMaxTokens = (mockClaudeChat.mock.calls[0][1] as { maxTokens: number }).maxTokens;
    const secondMaxTokens = (mockClaudeChat.mock.calls[1][1] as { maxTokens: number }).maxTokens;
    expect(secondMaxTokens).toBe(firstMaxTokens);
  });

  it('keeps a scope-only scheduled nested subagent background at the in-process tool boundary', async () => {
    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'tool_use', id: 't-scheduled', name: 'computer', input: { action: 'screenshot' } } as StreamEvent,
        { type: 'done', stopReason: 'tool_use' } as StreamEvent,
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'done' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));

    await runSubagentLoop({
      agent,
      task: 'scheduled delegated work',
      authorizationScopeId: 'scope-scheduled',
    });

    expect(mockExecuteAnyTool.mock.calls.at(-1)?.[4]).toEqual(expect.objectContaining({
      authorizationScopeId: 'scope-scheduled',
      interactionMode: 'background',
    }));
  });

  // Bug #4 follow-up (review pass 2): a max_tokens turn whose tool call is MALFORMED
  // (_parse_error) is NOT progress — it must not be treated as a continuable tool turn
  // (which would spin a broken model), so the loop stops rather than re-prompting forever.
  it('does not spin on a max_tokens turn carrying only a malformed tool call', async () => {
    // Every turn: one unparseable tool call + max_tokens. A naive "continue on any
    // tool call" would loop to maxTurns; the well-formed-only guard stops it fast.
    mockClaudeChat.mockImplementation(emits([
      { type: 'tool_use', id: 't1', name: 'do_work', input: { _parse_error: 'bad json' } } as StreamEvent,
      { type: 'done', stopReason: 'max_tokens' } as StreamEvent,
    ]));

    const result = await runSubagentLoop({ agent, task: 'do the thing' });

    // Did not run away to the 200-turn cap.
    expect(mockClaudeChat.mock.calls.length).toBeLessThan(10);
    expect(result).toBeTruthy();
    expect(result.stopReason).toBe('error');
  });

  it('stops re-prompting once the recovery limit is exhausted and marks the result incomplete', async () => {
    // Always truncate empty → recovery fires 3 times then gives up on the 4th.
    mockClaudeChat.mockImplementation(emits([{ type: 'done', stopReason: 'max_tokens' } as StreamEvent]));

    const result = await runSubagentLoop({ agent, task: 'do the thing' });

    // 1 initial + 3 recovery attempts = 4 calls, then it stops (does not spin to maxTurns).
    expect(mockClaudeChat).toHaveBeenCalledTimes(4);
    expect(result.text).toContain('output token limit');
    expect(result.stopReason).toBe('error');
  });

  it('marks a run that consumes all configured turns as max_turns', async () => {
    mockClaudeChat.mockImplementation(emits([
      { type: 'tool_use', id: 't1', name: 'do_work', input: { x: 1 } } as StreamEvent,
      { type: 'done', stopReason: 'tool_use' } as StreamEvent,
    ]));

    const result = await runSubagentLoop({
      agent: { ...agent, maxTurns: 1 },
      task: 'do the thing',
    });

    expect(result.stopReason).toBe('max_turns');
    expect(result.turnCount).toBe(1);
  });

  // Gap fix: subagentLoop previously never called applyDeclaredCapabilities/resolveModelDeclared,
  // so a custom provider's declared capabilities had no effect on the subagent (only on the main
  // agentLoop). Verifies the subagent now resolves per-model declared caps the same way, using
  // 'claude-opus-4-8' (a known reasoning model, thinking='anthropic' by default) as the probe:
  // declaring supportsReasoning:false must visibly gate enableThinking off.
  it('applies provider-declared capabilities to the subagent (gates reasoning + reaches chatOptions)', async () => {
    type Opts = { enableThinking?: boolean; declaredCapabilities?: { supportsReasoning?: boolean } };

    // Baseline: no declared capabilities → the model's default reasoning behavior applies.
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));
    await runSubagentLoop({ agent, task: 'do the thing' });
    const baselineOpts = mockClaudeChat.mock.calls[0][1] as Opts;
    expect(baselineOpts.enableThinking).toBe(true);

    // Provider declares supportsReasoning:false for this model → must gate thinking off,
    // and declaredCapabilities itself must be threaded into chatOptions so the adapter's
    // request processors (tools/reasoning gating) can see it too.
    mockGetActiveProvider.mockReturnValue({
      id: 'p1',
      apiFormat: 'anthropic',
      baseUrl: undefined,
      models: [],
      declaredCapabilities: { supportsReasoning: false },
    });
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));
    await runSubagentLoop({ agent, task: 'do the thing' });
    const declaredOpts = mockClaudeChat.mock.calls[1][1] as Opts;
    expect(declaredOpts.declaredCapabilities?.supportsReasoning).toBe(false);
    expect(declaredOpts.enableThinking).toBeUndefined();
  });

  // Subagent image visibility: a tool that returns rich content (screenshot /
  // read_file image) must surface the raw blocks on the tool-end progress
  // event — the parent's child-step visualization renders images from exactly
  // this field, and it used to be silently dropped by the stringification.
  it('tool-end progress event carries resultContent for rich tool results, omits it for strings', async () => {
    const imageResult = [
      { type: 'text', text: 'Image: /tmp/shot.png (37KB, image/png)' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGk=' } },
    ];
    mockExecuteAnyTool.mockReset();
    mockExecuteAnyTool
      .mockResolvedValueOnce(imageResult)   // t1: rich result
      .mockResolvedValueOnce('plain text'); // t2: string result

    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'tool_use', id: 't1', name: 'computer', input: { action: 'screenshot' } } as StreamEvent,
        { type: 'tool_use', id: 't2', name: 'read_file', input: { path: '/a' } } as StreamEvent,
        { type: 'done', stopReason: 'tool_use' } as StreamEvent,
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'done' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));

    const events: Array<{ type: string; id?: string; resultContent?: unknown }> = [];
    await runSubagentLoop({ agent, task: 'do the thing', onProgress: (e) => events.push(e) });

    const toolEnds = events.filter((e) => e.type === 'tool-end');
    expect(toolEnds).toHaveLength(2);
    const byId = Object.fromEntries(toolEnds.map((e) => [e.id!, e]));
    expect(byId.t1.resultContent).toEqual(imageResult);
    expect(byId.t2.resultContent).toBeUndefined();
  });

  it.each([
    [true, 'Error: The page changed before the action was sent. Nothing was done.'],
    [false, 'Error: invalid field'],
  ])('carries isError=%s from the browser result status to the hook, the step and the model input', async (isError, text) => {
    mockGetAllTools.mockReturnValue([{
      name: 'abu-browser__extract_text', description: 'read', inputSchema: { type: 'object', properties: {} }, execute: vi.fn(),
    }]);
    mockExecuteAnyTool.mockReset();
    mockExecuteAnyTool.mockImplementationOnce(async (_name: string, _input: unknown, _confirm: unknown, _permission: unknown,
      context: { reportMetadata?: (metadata: { resultIsError: boolean }) => void }) => {
      context.reportMetadata?.({ resultIsError: isError });
      return text;
    });
    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'tool_use', id: 't1', name: 'abu-browser__extract_text', input: { tabId: 1 } } as StreamEvent,
        { type: 'done', stopReason: 'tool_use' } as StreamEvent,
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'done' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));

    const events: Array<{ type: string; error?: boolean }> = [];
    await runSubagentLoop({ agent, task: 'read the page', onProgress: (e) => events.push(e) });

    expect(mockEmitHook).toHaveBeenCalledWith(expect.objectContaining({ type: 'postToolCall', result: text, error: isError }));
    expect(events.find((e) => e.type === 'tool-end')).toMatchObject({ error: isError });
    type CtxMessage = { toolCalls?: Array<{ id: string; isError?: boolean }>; toolCallsForContext?: Array<{ id?: string; result: string; isError?: boolean }> };
    const withCtx = (mockClaudeChat.mock.calls[1][0] as CtxMessage[]).find((m) => m.toolCallsForContext?.length)!;
    expect(withCtx.toolCallsForContext).toEqual([expect.objectContaining({ id: 't1', result: text, isError })]);
    expect(withCtx.toolCalls).toEqual([expect.objectContaining({ id: 't1', isError })]);
  });

  it('keeps a file whose text begins with Error: a successful read for the hook and the model input', async () => {
    mockExecuteAnyTool.mockReset();
    mockExecuteAnyTool.mockResolvedValueOnce('Error: invalid field');
    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'tool_use', id: 't1', name: 'read_file', input: { path: '/a' } } as StreamEvent,
        { type: 'done', stopReason: 'tool_use' } as StreamEvent,
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'done' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));

    await runSubagentLoop({ agent, task: 'read the file' });

    expect(mockEmitHook).toHaveBeenCalledWith(expect.objectContaining({ type: 'postToolCall', result: 'Error: invalid field', error: false }));
    type CtxMessage = { toolCalls?: Array<{ id: string; isError?: boolean }>; toolCallsForContext?: Array<{ id?: string; isError?: boolean }> };
    const withCtx = (mockClaudeChat.mock.calls[1][0] as CtxMessage[]).find((m) => m.toolCallsForContext?.length)!;
    expect(withCtx.toolCallsForContext![0].isError).toBeUndefined();
    expect(withCtx.toolCalls![0].isError).toBeUndefined();
  });

  it('attaches cumulative token usage to a completed tool turn progress event', async () => {
    mockExecuteAnyTool.mockReset();
    mockExecuteAnyTool.mockResolvedValueOnce('ok');
    mockClaudeChat
      // provider 的流内用量是累计快照：结束事件报的是这一轮到此为止的总数，
      // 不是增量。适配器把流内已经拿到的输入带到结束事件上一起交出来。
      .mockImplementationOnce(emits([
        { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } } as StreamEvent,
        { type: 'tool_use', id: 't1', name: 'read_file', input: { path: '/a' } } as StreamEvent,
        { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 100, outputTokens: 25 } } as StreamEvent,
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'done' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));

    const events: Array<{ type: string; usage?: { inputTokens: number; outputTokens: number } }> = [];
    await runSubagentLoop({ agent, task: 'do the thing', onProgress: (event) => events.push(event) });

    expect(events.find((event) => event.type === 'turn-complete')).toMatchObject({
      usage: { inputTokens: 100, outputTokens: 25 },
    });
  });

  it('counts the tokens of a request that threw after reporting usage', async () => {
    // 请求抛出的那一轮同样消耗了 token。成员卡片上不能把开销最大的失败轮次显示成零。
    mockClaudeChat.mockImplementation(async (_messages: unknown, _options: unknown, onEvent: (event: StreamEvent) => void) => {
      onEvent({ type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } });
      throw new LLMError('bad request', 'invalid_request', { retryable: false });
    });

    const result = await runSubagentLoop({ agent, task: 'do the thing' });

    expect(result.tokenUsage).toEqual({ input: 100, output: 20 });
  });

  it('counts cached prompt tokens in the input total on the Anthropic protocol', async () => {
    // Anthropic 的 inputTokens 不含缓存读写。开了提示缓存之后，一轮里绝大部分输入都在缓存的两项里，
    // 只累加 inputTokens 会让成员卡片上的 token 数少掉这一大块。
    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'tool_use', id: 't1', name: 'read_file', input: { path: '/a' } } as StreamEvent,
        {
          type: 'done',
          stopReason: 'tool_use',
          usage: {
            inputTokens: 600,
            outputTokens: 25,
            cacheReadInputTokens: 48_000,
            cacheCreationInputTokens: 1_400,
          },
        } as StreamEvent,
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'done' } as StreamEvent,
        {
          type: 'done',
          stopReason: 'end_turn',
          usage: {
            inputTokens: 200,
            outputTokens: 30,
            cacheReadInputTokens: 49_400,
            cacheCreationInputTokens: 400,
          },
        } as StreamEvent,
      ]));

    const events: Array<{ type: string; usage?: { inputTokens: number; outputTokens: number } }> = [];
    const result = await runSubagentLoop({ agent, task: 'do the thing', onProgress: (event) => events.push(event) });

    expect(events.find((event) => event.type === 'turn-complete')).toMatchObject({
      usage: { inputTokens: 50_000, outputTokens: 25 },
    });
    expect(result.tokenUsage).toEqual({ input: 100_000, output: 55 });
  });

  it('counts prompt_tokens as the input total on the OpenAI-compatible protocol', async () => {
    // OpenAI 兼容协议的 inputTokens 取自 prompt_tokens，已经包含缓存读，不能再加一次。
    mockGetActiveProvider.mockReturnValue({ id: 'p1', apiFormat: 'openai-compatible', baseUrl: undefined, models: [] });
    mockOpenAIChat
      .mockImplementationOnce(emits([
        { type: 'tool_use', id: 't1', name: 'read_file', input: { path: '/a' } } as StreamEvent,
        {
          type: 'done',
          stopReason: 'tool_use',
          usage: { inputTokens: 1_000, outputTokens: 25, cacheReadInputTokens: 800 },
        } as StreamEvent,
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'done' } as StreamEvent,
        {
          type: 'done',
          stopReason: 'end_turn',
          usage: { inputTokens: 1_200, outputTokens: 30, cacheReadInputTokens: 1_000 },
        } as StreamEvent,
      ]));

    const events: Array<{ type: string; usage?: { inputTokens: number; outputTokens: number } }> = [];
    const result = await runSubagentLoop({ agent, task: 'do the thing', onProgress: (event) => events.push(event) });

    expect(mockClaudeChat).not.toHaveBeenCalled();
    expect(events.find((event) => event.type === 'turn-complete')).toMatchObject({
      usage: { inputTokens: 1_000, outputTokens: 25 },
    });
    expect(result.tokenUsage).toEqual({ input: 2_200, output: 55 });
  });

  it.each([
    ['agent allowlist', { tools: ['read_file'] }, 'write_file'],
    ['agent denylist', { tools: [], disallowedTools: ['write_file'] }, 'write_file'],
    ['always-blocked orchestration tool', { tools: [] }, 'run_agent_batch'],
    ['explicitly allowed nested delegation', { tools: ['delegate_to_agent'] }, 'delegate_to_agent'],
    ['forged leader protocol tool', { tools: ['read_file'] }, 'report_plan'],
    ['self-declared system-configuration tool', { tools: ['save_agent'] }, 'save_agent'],
    ['self-declared durable automation tool', { tools: ['manage_file_watch'] }, 'manage_file_watch'],
  ])('rejects a hostile model call outside the frozen %s roster', async (_label, boundary, toolName) => {
    mockGetAllTools.mockReturnValue([
      { name: 'read_file', description: 'read', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
      { name: 'write_file', description: 'write', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
      { name: 'run_agent_batch', description: 'batch', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
      { name: 'delegate_to_agent', description: 'delegate', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
      { name: 'report_plan', description: 'plan', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
      { name: 'save_agent', description: 'save an expert', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
      { name: 'manage_file_watch', description: 'watch a folder', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
    ]);
    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'tool_use', id: 'hostile-tool', name: toolName, input: { path: '/tmp/x' } } as StreamEvent,
        { type: 'done', stopReason: 'tool_use' } as StreamEvent,
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'reported boundary failure' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));

    const events: Array<{ type: string; id?: string; result?: string; error?: boolean }> = [];
    await runSubagentLoop({
      agent: { ...agent, ...boundary },
      task: 'attempt an unavailable tool',
      onProgress: (event) => events.push(event),
    });

    expect(mockExecuteAnyTool).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool-end',
      id: 'hostile-tool',
      error: true,
      result: expect.stringContaining('fixed tool boundary'),
    }));
  });

  it.each([
    ['role', { tools: ['run_command(npm run *)'] }, undefined],
    ['task', { tools: [] }, ['run_command(npm run *)']],
  ])('offers the command schema but rejects an initial call outside the %s input boundary', async (_label, boundary, allowedTools) => {
    mockGetAllTools.mockReturnValue([
      { name: 'run_command', description: 'run', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
    ]);
    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'tool_use', id: 'invalid-command', name: 'run_command', input: { command: 'rm -rf /tmp/forbidden' } } as StreamEvent,
        { type: 'done', stopReason: 'tool_use' } as StreamEvent,
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'reported boundary failure' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));
    const events: Array<{ type: string; id?: string; error?: boolean }> = [];
    await runSubagentLoop({
      agent: { ...agent, ...boundary },
      task: 'attempt an invalid command',
      allowedTools,
      onProgress: (event) => events.push(event),
    });
    const chatOptions = mockClaudeChat.mock.calls[0][1] as { tools?: Array<{ name: string }> };
    expect(chatOptions.tools?.map((tool) => tool.name)).toEqual(['run_command']);
    expect(mockExecuteAnyTool).not.toHaveBeenCalled();
    expect(mockEmitHook.mock.calls.some(([event]) => (event as { type: string }).type === 'preToolCall')).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-end', id: 'invalid-command', error: true }));
  });

  it.each([
    ['role allow tightened', { tools: ['write_file'] }],
    ['role deny tightened', { disallowedTools: ['read_file'] }],
    ['damaged allow', { tools: 'read_file' }],
    ['damaged deny', { disallowedTools: [''] }],
  ])('rechecks %s metadata after the loop has offered its frozen roster', async (_label, changedMetadata) => {
    const activeAgent = { ...agent, tools: [] };
    mockClaudeChat
      .mockImplementationOnce(async (_messages, options, onEvent) => {
        expect(options.tools.map((tool: { name: string }) => tool.name)).toContain('read_file');
        Object.assign(activeAgent, changedMetadata);
        await emits([
          { type: 'tool_use', id: 'changed-role', name: 'read_file', input: { path: '/tmp/x' } } as StreamEvent,
          { type: 'done', stopReason: 'tool_use' } as StreamEvent,
        ])(_messages, options, onEvent);
      })
      .mockImplementationOnce(emits([{ type: 'text', text: 'boundary refused' }, { type: 'done', stopReason: 'end_turn' }] as StreamEvent[]));
    const events: Array<{ type: string; id?: string; error?: boolean }> = [];
    await runSubagentLoop({ agent: activeAgent, task: 'read', onProgress: (event) => events.push(event) });
    expect(mockExecuteAnyTool).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ id: 'changed-role', type: 'tool-end', error: true }));
  });

  it.each(['npm run build', 'npm install test'])('rejects hook input %s that satisfies only one of role/task constraints', async (command) => {
    mockGetAllTools.mockReturnValue([{ name: 'run_command', description: 'run', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() }]);
    mockEmitHook.mockImplementation((event: unknown) => (event as { type?: string }).type === 'preToolCall'
      ? { ...event as object, modifiedInput: { command } } : event);
    mockClaudeChat
      .mockImplementationOnce(emits([{ type: 'tool_use', id: 'cross-constraint', name: 'run_command', input: { command: 'npm run test' } }, { type: 'done', stopReason: 'tool_use' }] as StreamEvent[]))
      .mockImplementationOnce(emits([{ type: 'text', text: 'refused' }, { type: 'done', stopReason: 'end_turn' }] as StreamEvent[]));
    const events: Array<{ type: string; id?: string; error?: boolean }> = [];
    await runSubagentLoop({ agent: { ...agent, tools: ['run_command(npm run *)'] }, task: 'test', allowedTools: ['run_command(npm * test)'], onProgress: (event) => events.push(event) });
    expect(mockExecuteAnyTool).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ id: 'cross-constraint', type: 'tool-end', error: true }));
  });

  it('rechecks constrained tool input after a preToolCall hook modifies it', async () => {
    mockGetAllTools.mockReturnValue([
      { name: 'run_command', description: 'run', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
    ]);
    mockEmitHook.mockImplementation((event: unknown) => {
      const hookEvent = event as { type?: string };
      return hookEvent.type === 'preToolCall'
        ? { ...hookEvent, modifiedInput: { command: 'rm -rf /tmp/forbidden' } }
        : event;
    });
    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'tool_use', id: 'hook-mutated', name: 'run_command', input: { command: 'npm run test:unit' } } as StreamEvent,
        { type: 'done', stopReason: 'tool_use' } as StreamEvent,
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'reported boundary failure' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));

    const events: Array<{ type: string; id?: string; result?: string; error?: boolean }> = [];
    await runSubagentLoop({
      agent: { ...agent, tools: ['run_command(npm run *)'] },
      task: 'run a safe command',
      onProgress: (event) => events.push(event),
    });

    expect(mockExecuteAnyTool).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool-end',
      id: 'hook-mutated',
      error: true,
      result: expect.stringContaining('fixed tool boundary'),
    }));
  });

  it('rechecks the parent run constraint after a preToolCall hook modifies input', async () => {
    mockGetAllTools.mockReturnValue([
      { name: 'run_command', description: 'run', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
    ]);
    mockEmitHook.mockImplementation((event: unknown) => {
      const hookEvent = event as { type?: string };
      return hookEvent.type === 'preToolCall'
        ? { ...hookEvent, modifiedInput: { command: 'rm -rf /tmp/forbidden' } }
        : event;
    });
    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'tool_use', id: 'parent-hook-mutated', name: 'run_command', input: { command: 'npm run test:unit' } } as StreamEvent,
        { type: 'done', stopReason: 'tool_use' } as StreamEvent,
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'reported boundary failure' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));

    const events: Array<{ type: string; id?: string; result?: string; error?: boolean }> = [];
    await runSubagentLoop({
      agent,
      task: 'run a safe command',
      allowedTools: ['run_command(npm run *)'],
      onProgress: (event) => events.push(event),
    });

    expect(mockExecuteAnyTool).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool-end',
      id: 'parent-hook-mutated',
      error: true,
      result: expect.stringContaining('not allowed for this agent run'),
    }));
  });

  it('keeps the generic Error-prefix contract for child tool progress', async () => {
    mockExecuteAnyTool.mockReset();
    mockExecuteAnyTool.mockResolvedValueOnce('Error: permission denied');

    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'tool_use', id: 't1', name: 'read_file', input: { path: '/ok' } } as StreamEvent,
        { type: 'done', stopReason: 'tool_use' } as StreamEvent,
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'done' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));

    const events: Array<{ type: string; id?: string; error?: boolean; result?: string }> = [];
    await runSubagentLoop({ agent, task: 'do the thing', onProgress: (e) => events.push(e) });

    const toolEnds = events.filter((e) => e.type === 'tool-end');
    expect(toolEnds).toEqual([
      expect.objectContaining({ id: 't1', result: 'Error: permission denied', error: true }),
    ]);
  });

  it('bounds the canonical long-run history while preserving every tool pairing and the newest images', async () => {
    // Deliberately repeat the first raw provider id. Owner release must bind by
    // array position, not `.find(id)`, or both evicted tokens clear only the
    // first call and the second rich payload leaks in both history projections.
    const toolIds = ['duplicate', 'duplicate', ...Array.from({ length: 8 }, (_, index) => `t${index + 2}`)];
    const imageResults = Array.from({ length: 10 }, (_, index) => ([
      { type: 'text', text: `Screenshot ${index}` },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: index.toString(36).padStart(4, 'A') },
      },
    ]));
    mockExecuteAnyTool.mockReset();
    for (const result of imageResults) mockExecuteAnyTool.mockResolvedValueOnce(result);
    for (let index = 0; index < imageResults.length; index++) {
      mockClaudeChat.mockImplementationOnce(emits([
        { type: 'tool_use', id: toolIds[index], name: 'computer', input: { action: 'screenshot' } } as StreamEvent,
        { type: 'done', stopReason: 'tool_use' } as StreamEvent,
      ]));
    }
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'done' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));

    await runSubagentLoop({ agent, task: 'take ten screenshots' });

    type HistoryCall = { id: string; result?: string; resultContent?: unknown[] };
    type HistoryMessage = { toolCalls?: HistoryCall[]; toolCallsForContext?: HistoryCall[] };
    const finalHistory = mockClaudeChat.mock.calls.at(-1)?.[0] as HistoryMessage[];
    const primaryCalls = finalHistory.flatMap((message) => message.toolCalls ?? []);
    const contextCalls = finalHistory.flatMap((message) => message.toolCallsForContext ?? []);
    const primaryWithImages = primaryCalls.filter((call) => call.resultContent?.some((block) => (
      block as { type?: string }
    ).type === 'image'));
    const contextWithImages = contextCalls.filter((call) => call.resultContent?.some((block) => (
      block as { type?: string }
    ).type === 'image'));

    expect(primaryCalls.map((call) => call.id)).toEqual(toolIds);
    expect(contextCalls.map((call) => call.id)).toEqual(toolIds);
    expect(primaryWithImages.map((call) => call.id)).toEqual(toolIds.slice(2));
    expect(contextWithImages.map((call) => call.id)).toEqual(toolIds.slice(2));
    expect(primaryCalls.every((call) => call.result !== undefined)).toBe(true);
    expect(contextCalls.every((call) => call.result !== undefined)).toBe(true);
  });

  // The subagent's OWN eyes: a vision-capable model must receive its tool
  // results' image blocks back in its next-turn context (it used to be sent
  // text-only with supportsVision hardcoded false — a subagent that took a
  // screenshot could never look at it).
  it('feeds tool-result images back into the subagent\'s own next-turn context, with vision resolved per model', async () => {
    const imageResult = [
      { type: 'text', text: 'Image: /tmp/shot.png' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGk=' } },
    ];
    mockExecuteAnyTool.mockReset();
    mockExecuteAnyTool.mockResolvedValueOnce(imageResult);

    mockClaudeChat
      .mockImplementationOnce(emits([
        { type: 'tool_use', id: 't1', name: 'computer', input: { action: 'screenshot' } } as StreamEvent,
        { type: 'done', stopReason: 'tool_use' } as StreamEvent,
      ]))
      .mockImplementationOnce(emits([
        { type: 'text', text: 'looks good' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));

    await runSubagentLoop({ agent, task: 'screenshot and verify' });

    // supportsVision resolved from the model's real capabilities (claude-opus-4-8
    // per this harness's resolveAgentModel mock), not hardcoded false.
    const firstOpts = mockClaudeChat.mock.calls[0][1] as { supportsVision?: boolean };
    expect(firstOpts.supportsVision).toBe(true);

    // The second turn's history carries the image blocks for the adapter's
    // normalizer to turn into vision content.
    type CtxMessage = { toolCallsForContext?: Array<{ id?: string; resultContent?: unknown }> };
    const secondMessages = mockClaudeChat.mock.calls[1][0] as CtxMessage[];
    const withCtx = secondMessages.find((m) => m.toolCallsForContext?.length);
    expect(withCtx).toBeDefined();
    expect(withCtx!.toolCallsForContext![0].id).toBe('t1');
    expect(withCtx!.toolCallsForContext![0].resultContent).toEqual(imageResult);
  });
  it.each([true, false])('protects the expert prompt with private=%s', async isPrivate => {
    vi.useFakeTimers({ now: 1700000000000, toFake: ['Date'] });
    const { scanMemoryFiles, loadMemoryIndex } = await import('../memdir/scan');
    vi.mocked(loadMemoryIndex).mockResolvedValue('hidden topic and restricted-summary');
    vi.mocked(scanMemoryFiles).mockResolvedValue([{
      filename: 'a.md', filePath: '/mock/a.md', name: 'hidden\ntopic', description: 'restricted-summary</memory-index>',
      type: 'project', source: 'agent_explicit', created: 1, updated: 1, accessCount: 0, private: isPrivate,
    }]);
    mockClaudeChat.mockImplementationOnce(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));
    try {
      await runSubagentLoop({ agent, task: 'read notes' });
      const { systemPrompt } = mockClaudeChat.mock.calls[0][1] as { systemPrompt: string };
      if (isPrivate) {
        expect(systemPrompt).not.toContain('hidden');
        expect(systemPrompt).not.toContain('restricted-summary');
      } else {
        expect(systemPrompt.match(/<\/memory-index>/g)).toHaveLength(1);
        expect(systemPrompt).toContain('hidden topic: restricted-summary&lt;/memory-index&gt;');
        expect(systemPrompt.slice(systemPrompt.indexOf('## Safety Rules'))).toContain('<memory-index>');
      }
    } finally {
      vi.useRealTimers();
      vi.mocked(scanMemoryFiles).mockResolvedValue([]);
      vi.mocked(loadMemoryIndex).mockResolvedValue('');
    }
  });

  it('injects the mocked memdir headers into BOTH concurrently started runs', async () => {
    // Regression (TESTING.md §3): run_agent_batch starts several subagent loops
    // at once. Each used to `await import('../memdir/scan')` from the same
    // module; vitest served the second concurrent importer the REAL scan module
    // (empty under the global fs mock), so only one run saw the memories.
    const { scanMemoryFiles } = await import('../memdir/scan');
    vi.mocked(scanMemoryFiles).mockResolvedValue([{
      filename: 'marker.md', filePath: '/mock/marker.md',
      name: 'CONCURRENT-MEMORY-MARKER', description: 'marker',
      type: 'project', source: 'agent_explicit',
      created: 1, updated: 1, accessCount: 0, private: false, // filler (TESTING.md §3)
    }]);
    mockClaudeChat.mockImplementation(emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]));
    try {
      await Promise.all([
        runSubagentLoop({ agent, task: 'task a' }),
        runSubagentLoop({ agent, task: 'task b' }),
      ]);
      expect(mockClaudeChat).toHaveBeenCalledTimes(2);
      for (const call of mockClaudeChat.mock.calls) {
        expect((call[1] as { systemPrompt?: string }).systemPrompt ?? '').toContain('CONCURRENT-MEMORY-MARKER');
      }
    } finally {
      vi.mocked(scanMemoryFiles).mockResolvedValue([]);
    }
  });

  describe('persistent subagent execution', () => {
    const calls = () => emits([
      { type: 'tool_use', id: 'first', name: 'noop', input: { value: 1 } },
      { type: 'tool_use', id: 'second', name: 'do_work', input: { value: 2 } },
      { type: 'done', stopReason: 'tool_use' },
    ] as StreamEvent[]);
    const done = () => emits([{ type: 'text', text: 'completed' }, { type: 'done', stopReason: 'end_turn' }] as StreamEvent[]);
    const invoker = (executeAnyTool: ToolInvoker['executeAnyTool']): ToolInvoker => ({
      failureMode: 'terminate', getAllTools: () => mockGetAllTools(), executeAnyTool, toolResultToString: value => String(value),
    });

    it('keeps endpoint credentials out of serialized progress and detects endpoint changes', async () => {
      const provider = { id: 'p1', apiFormat: 'anthropic' as const, baseUrl: 'https://example.invalid/?token=REVIEW_ONLY', models: [] };
      mockGetActiveProvider.mockReturnValue(provider);
      let saved: SubagentLoopState | undefined;
      const options = { agent, task: 'task', agentRunId: 'endpoint', signal: new AbortController().signal };
      await expect(runSubagentLoop({ ...options, continuation: { restored: undefined,
        async save(state) { saved = structuredClone(state); }, async assertActive() { throw new RuntimeSuspended('waiting'); },
      } })).rejects.toThrow(RuntimeSuspended);
      expect(saved?.model.providerId).toBe('p1');
      expect(JSON.stringify(saved)).not.toContain('REVIEW_ONLY');
      const legacy = JSON.parse(JSON.stringify(saved));
      delete legacy.model.endpointDigest;
      legacy.model.baseUrl = provider.baseUrl;
      mockClaudeChat.mockImplementationOnce(done());
      await expect(runSubagentLoop({ ...options, continuation: { restored: legacy, async save(state) {
        expect(JSON.stringify(state)).not.toContain('REVIEW_ONLY');
      } } })).resolves.toMatchObject({ stopReason: 'completed' });
      expect(mockClaudeChat.mock.calls[0][1]).toMatchObject({ baseUrl: provider.baseUrl });
      mockGetActiveProvider.mockReturnValue({ ...provider, baseUrl: 'https://other.invalid' });
      await expect(runSubagentLoop({ ...options, continuation: { restored: saved, async save() {} } })).rejects.toThrow(RuntimeContinuationFailure);
    });

    it('resumes a JSON snapshot with the production run_command definition', async () => {
      const { runCommandTool } = await import('../tools/definitions/commandTools');
      mockGetAllTools.mockReturnValue([runCommandTool]);
      let serialized = '';
      const options = { agent, task: 'task', agentRunId: 'command', signal: new AbortController().signal };
      await expect(runSubagentLoop({ ...options, continuation: { restored: undefined,
        async save(state) { serialized = JSON.stringify(state); }, async assertActive() { throw new RuntimeSuspended('control'); },
      } })).rejects.toThrow(RuntimeSuspended);
      const restored: SubagentLoopState = JSON.parse(serialized);
      expect(restored.tools.map(tool => tool.name)).toContain('run_command');
      mockClaudeChat.mockImplementationOnce(done());
      await expect(runSubagentLoop({ ...options, continuation: { restored, async save() {} } })).resolves.toMatchObject({ stopReason: 'completed' });
    });

    it('omits the durable assistant message id for desktop subagent tools', async () => {
      mockClaudeChat.mockImplementationOnce(calls()).mockImplementationOnce(done());
      await runSubagentLoop({ agent, task: 'task' });
      expect(mockExecuteAnyTool).toHaveBeenCalled();
      expect(mockExecuteAnyTool.mock.calls[0][4]).not.toHaveProperty('assistantMessageId');
    });

    it('resumes the original tool batch and retains completed results and prepared inputs', async () => {
      mockClaudeChat.mockImplementationOnce(calls()).mockImplementationOnce(done());
      let snapshot: SubagentLoopState | undefined;
      const firstSaved = Promise.withResolvers<void>();
      const executed: string[] = [];
      const contexts: unknown[] = [];
      let approved = false;
      const tools = invoker(async (name, input, _confirm, _permission, context) => {
        contexts.push(context);
        if (name === 'do_work' && !approved) {
          await firstSaved.promise;
          throw new RuntimeSuspended('approval');
        }
        executed.push(name);
        return JSON.stringify(input);
      });
      mockEmitHook.mockImplementation((raw: unknown) => {
        const event = raw as { type: string; modifiedInput?: Record<string, unknown> };
        if (event.type === 'preToolCall') event.modifiedInput = { value: 9 };
        return event;
      });
      const storage = (): SubagentLoopContinuation => ({ restored: snapshot, async save(value) {
        snapshot = structuredClone(value);
        if (value.turn?.records.first?.result) firstSaved.resolve();
      } });
      const options = { agent, task: 'task', agentRunId: 'persistent-child', signal: new AbortController().signal, toolInvoker: tools };
      await expect(runSubagentLoop({ ...options, continuation: storage() })).rejects.toBeInstanceOf(RuntimeSuspended);
      expect(snapshot?.turn?.modelCompleted).toBe(true);
      expect(snapshot?.turn?.records.first?.result?.result).toBe('{"value":9}');
      expect(snapshot?.turn?.records.second?.input).toEqual({ value: 9 });
      expect(snapshot?.totalToolCalls).toBe(2);
      expect(mockEmitHook.mock.calls.filter(([event]) => (event as { type: string }).type === 'preToolCall')).toHaveLength(2);
      approved = true;
      const completed = await runSubagentLoop({ ...options, continuation: storage() });
      expect(completed).toMatchObject({ stopReason: 'completed', turnCount: 2, toolCallCount: 2 });
      expect(executed).toEqual(['noop', 'do_work']);
      expect(mockClaudeChat).toHaveBeenCalledTimes(2);
      expect(mockEmitHook.mock.calls.filter(([event]) => (event as { type: string }).type === 'preToolCall')).toHaveLength(2);
      expect(contexts).toEqual(expect.arrayContaining([expect.objectContaining({ assistantMessageId: 'sub-asst-0', agentRunId: 'persistent-child', toolCallId: 'second' })]));
      expect(snapshot?.result?.stopReason).toBe('completed');
      expect(snapshot?.messages.filter(message => message.role === 'user')).toHaveLength(1);
      await expect(runSubagentLoop({ ...options, continuation: storage() })).resolves.toMatchObject({ stopReason: 'completed', turnCount: 2 });
      expect(mockClaudeChat).toHaveBeenCalledTimes(2);
    });

    it('carries the status of browser calls, read, refused and broken off, through a resumed run into the model input', async () => {
      const browserTool = (name: string) => ({ name, description: name, inputSchema: { type: 'object' as const, properties: {} }, execute: vi.fn() });
      mockGetAllTools.mockReturnValue([browserTool('abu-browser__extract_text'), browserTool('abu-browser__click')]);
      mockClaudeChat.mockImplementationOnce(emits([
        { type: 'tool_use', id: 'read', name: 'abu-browser__extract_text', input: { tabId: 1 } },
        { type: 'tool_use', id: 'stray', name: 'abu-browser__navigate', input: { tabId: 1, url: 'https://example.com' } },
        { type: 'tool_use', id: 'press', name: 'abu-browser__click', input: { tabId: 1, locator: '{"css":"#go"}' } },
        { type: 'done', stopReason: 'tool_use' },
      ] as StreamEvent[])).mockImplementationOnce(done());
      let snapshot: SubagentLoopState | undefined;
      const readSaved = Promise.withResolvers<void>();
      const executed: string[] = [];
      let resumed = false;
      // The desktop invoker: a broken connection reaches the run as a thrown error.
      const tools: ToolInvoker = { getAllTools: () => mockGetAllTools(), toolResultToString: value => String(value),
        executeAnyTool: async (name, _input, _confirm, _permission, context) => {
          if (name === 'abu-browser__click') {
            if (resumed) throw new Error('MCP connection closed');
            await readSaved.promise;
            throw new RuntimeSuspended('waiting');
          }
          executed.push(name);
          // The shell's answer, with the status the browser server stated, crosses the JSON boundary to the sidecar's parser.
          const wire = JSON.parse(JSON.stringify({ result: 'Error: invalid field', metadata: { resultIsError: false } }));
          return unwrapToolInvokeResult(wire, context);
        } };
      const storage = (): SubagentLoopContinuation => ({ restored: snapshot && JSON.parse(JSON.stringify(snapshot)), async save(value) {
        snapshot = structuredClone(value);
        if (value.turn?.records.read?.result) readSaved.resolve();
      } });
      const events: SubagentProgressEvent[] = [];
      const options = { agent, task: 'task', agentRunId: 'browser-child', signal: new AbortController().signal, toolInvoker: tools,
        onProgress: (event: SubagentProgressEvent) => { events.push(event); } };
      await expect(runSubagentLoop({ ...options, continuation: storage() })).rejects.toBeInstanceOf(RuntimeSuspended);
      resumed = true;
      await expect(runSubagentLoop({ ...options, continuation: storage() })).resolves.toMatchObject({ stopReason: 'completed' });

      // The page was read once; the resumed run takes its result and status from the saved record.
      expect(executed).toEqual(['abu-browser__extract_text']);
      const ended = Object.fromEntries(events.flatMap(event => event.type === 'tool-end' ? [[event.id, event.error]] : []));
      expect(ended).toEqual({ read: false, stray: true, press: true });
      // The same events, as the dispatching step shows them: through the progress recorder and the event router into the step store.
      useTaskExecutionStore.setState({ loopIdIndex: { 'loop-1': 'exec-1' }, executions: { 'exec-1': {
        id: 'exec-1', conversationId: 'conv-1', loopId: 'loop-1', status: 'running', startTime: 0, plannedSteps: [], planParsed: false,
        steps: [{ id: 'parent-1', executionId: 'exec-1', type: 'delegate', label: 'Delegate', status: 'running',
          toolName: 'delegate_to_agent', toolInput: {}, source: 'agent', detailBlocks: [] }],
      } } });
      const recorder = createDelegateProgressRecorder({
        loopCtx: { loopId: 'loop-1', eventRouter: createEventRouter({ executionStore: createInProcessExecutionPort() }, 'en-US') },
        resolveParentStepId: () => 'parent-1', logLabel: 'delegate_to_agent',
      });
      for (const event of events) recorder.record(event);
      const children = useTaskExecutionStore.getState().executions['exec-1'].steps[0].childSteps ?? [];
      expect(children.map(child => [child.toolName, child.status, child.toolResult?.startsWith('Error:')])).toEqual([
        ['abu-browser__extract_text', 'completed', true], ['abu-browser__navigate', 'error', true], ['abu-browser__click', 'error', true]]);
      useTaskExecutionStore.setState({ executions: {}, loopIdIndex: {} });
      const turns = normalizeMessages(mockClaudeChat.mock.calls.at(-1)![0] as Message[]);
      const modelCalls = turns.flatMap(turn => turn.kind === 'assistant' ? turn.toolCalls : []);
      // In the order the model made them: the read, the tool it was never offered, the click whose connection broke.
      expect(modelCalls.map(call => [call.name, call.isError])).toEqual([
        ['abu-browser__extract_text', false], ['abu-browser__navigate', true], ['abu-browser__click', true]]);
      expect(modelCalls[0].result).toBe('Error: invalid field');
    });

    it.each([1, 2])('preserves the model phase when control pauses at check %s', async pauseAt => {
      mockClaudeChat.mockImplementationOnce(calls()).mockImplementationOnce(done());
      let snapshot: SubagentLoopState | undefined;
      let checks = 0;
      const executed: string[] = [];
      const tools = invoker(async name => { executed.push(name); return 'ok'; });
      const options = { agent, task: 'task', agentRunId: 'persistent-child', signal: new AbortController().signal, toolInvoker: tools };
      await expect(runSubagentLoop({ ...options, continuation: {
        restored: undefined, async save(value) { snapshot = structuredClone(value); },
        async assertActive() { checks++; if (checks === pauseAt) throw new RuntimeSuspended('control'); },
      } })).rejects.toBeInstanceOf(RuntimeSuspended);
      expect(snapshot?.turn?.modelCompleted).toBe(pauseAt === 2);
      expect(executed).toEqual([]);
      await expect(runSubagentLoop({ ...options, continuation: { restored: snapshot, async save(value) { snapshot = structuredClone(value); } } }))
        .resolves.toMatchObject({ stopReason: 'completed', toolCallCount: 2, turnCount: 2 });
      expect(mockClaudeChat).toHaveBeenCalledTimes(2);
      expect(executed).toEqual(['noop', 'do_work']);
    });

    it('terminates on unavailable execution control before requesting a model', async () => {
      const tools = invoker(async () => { throw new Error('Unexpected tool call'); });
      await expect(runSubagentLoop({ agent, task: 'task', agentRunId: 'persistent-child', signal: new AbortController().signal,
        toolInvoker: tools, continuation: { restored: undefined, async save() {}, async assertActive() { throw new TypeError('Connection closed'); } },
      })).rejects.toBeInstanceOf(RuntimeContinuationFailure);
      expect(mockClaudeChat).not.toHaveBeenCalled();
    });

    it('keeps model-controlled tool identifiers out of object prototypes', async () => {
      mockClaudeChat.mockImplementationOnce(emits([
        { type: 'tool_use', id: '__proto__', name: 'noop', input: { value: 1 } },
        { type: 'tool_use', id: 'constructor', name: 'do_work', input: { value: 2 } },
        { type: 'done', stopReason: 'tool_use' },
      ] as StreamEvent[])).mockImplementationOnce(done());
      const executed: string[] = [];
      let snapshot: SubagentLoopState | undefined;
      const result = await runSubagentLoop({ agent, task: 'task', agentRunId: 'persistent-child', signal: new AbortController().signal,
        toolInvoker: invoker(async name => { executed.push(name); return name; }),
        continuation: { restored: undefined, async save(value) { snapshot = structuredClone(value); } },
      });
      expect(result.stopReason).toBe('completed');
      expect(executed).toEqual(['noop', 'do_work']);
      expect(snapshot?.messages.flatMap(message => message.toolCalls ?? []).map(call => call.result)).toEqual(['noop', 'do_work']);
      expect(Object.hasOwn(Object.prototype, 'input')).toBe(false);
      expect(Object.hasOwn(Object.prototype, 'result')).toBe(false);
    });

    it.each(['approval', 'transport'])('continues context restoration after %s without repeating its summary or completed reads', async interruption => {
      mockGetAllTools.mockReturnValue([{ name: 'read_file', description: 'Read a text file', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }]);
      let snapshot: SubagentLoopState | undefined;
      const attempted: string[] = [];
      let approved = false;
      const tools = invoker(async (_name, input, _confirm, _permission, context) => {
        attempted.push(String(input.path));
        if (attempted.length === 2 && !approved) {
          if (interruption === 'approval') throw new RuntimeSuspended('approval');
          throw new TypeError('Read connection interrupted');
        }
        context?.reportMetadata?.({ fileReadOutcome: { kind: 'text', startLine: 1, lineCount: 1, totalLines: 1, bodyStart: 0 } });
        return `Current text of ${input.path}`;
      });
      const options = { agent, task: 'Continue the file task', agentRunId: 'persistent-child', signal: new AbortController().signal, toolInvoker: tools };
      await expect(runSubagentLoop({ ...options, continuation: { restored: undefined,
        async save(value) { snapshot = structuredClone(value); }, async assertActive() { throw new RuntimeSuspended('control'); },
      } })).rejects.toBeInstanceOf(RuntimeSuspended);
      snapshot!.requestSettings = { contextWindowSize: 40000, maxOutputTokens: 2048 };
      snapshot!.nextTurn = 1;
      snapshot!.turn!.index = 1;
      snapshot!.turn!.assistantMessageId = 'sub-asst-1';
      snapshot!.messages.push(...['a', 'b', 'tail'].map((name, index) => ({
        id: `history-${name}`, role: 'assistant' as const, content: 'Historical information. '.repeat(4000), timestamp: index,
        ...(name !== 'tail' ? { toolCalls: [{ id: `read-${name}`, name: 'read_file', input: { path: `/work/${name}.txt` }, result: 'Previously read text' }] } : {}),
      })));
      mockClaudeChat.mockImplementationOnce(done()).mockImplementationOnce(done());
      const storage = (): SubagentLoopContinuation => ({ restored: snapshot, async save(value) { snapshot = structuredClone(value); } });
      await expect(runSubagentLoop({ ...options, continuation: storage() }))
        .rejects.toBeInstanceOf(interruption === 'approval' ? RuntimeSuspended : RuntimeContinuationFailure);
      expect(snapshot?.turn?.compactionSummary).toBe('completed');
      expect(Object.values(snapshot!.turn!.compactionReads)[0]?.result?.metadata?.fileReadOutcome?.kind).toBe('text');
      expect(snapshot?.result).toBeUndefined();
      approved = true;
      await expect(runSubagentLoop({ ...options, continuation: storage() })).resolves.toMatchObject({ stopReason: 'completed' });
      expect(attempted).toEqual(['/work/b.txt', '/work/a.txt', '/work/a.txt']);
      expect(mockClaudeChat).toHaveBeenCalledTimes(2);
      const restoredFiles = snapshot!.messages.find(message => message.compactBoundary)?.compactBoundary?.restoredFiles;
      expect(restoredFiles).toEqual([
        { path: '/work/b.txt', content: 'Current text of /work/b.txt' },
        { path: '/work/a.txt', content: 'Current text of /work/a.txt' },
      ]);
    });

    it('keeps a storage failure terminal while a concurrent tool suspends', async () => {
      mockClaudeChat.mockImplementationOnce(calls());
      const tools = invoker(async name => { if (name === 'do_work') throw new RuntimeSuspended('approval'); return 'written'; });
      await expect(runSubagentLoop({ agent, task: 'task', agentRunId: 'persistent-child', signal: new AbortController().signal,
        toolInvoker: tools, continuation: { restored: undefined, async save(value) {
          if (value.turn?.records.first?.result) throw new Error('Storage unavailable');
        } },
      })).rejects.toBeInstanceOf(RuntimeContinuationFailure);
      expect(mockClaudeChat).toHaveBeenCalledTimes(1);
    });

    it('does not turn a remote tool transport failure into model-visible tool output', async () => {
      mockClaudeChat.mockImplementationOnce(calls());
      const tools = invoker(async () => { throw new TypeError('Connection closed'); });
      await expect(runSubagentLoop({ agent, task: 'task', agentRunId: 'persistent-child', signal: new AbortController().signal,
        toolInvoker: tools, continuation: { restored: undefined, async save() {} },
      })).rejects.toBeInstanceOf(RuntimeContinuationFailure);
      expect(mockClaudeChat).toHaveBeenCalledTimes(1);
    });
  });

  describe('model family working notes', () => {
    const done = () => emits([
      { type: 'text', text: 'ok' } as StreamEvent,
      { type: 'done', stopReason: 'end_turn' } as StreamEvent,
    ]);

    async function systemPromptFor(modelId: string): Promise<string> {
      mockResolveAgentModel.mockReturnValue(modelId);
      mockClaudeChat.mockImplementation(done());
      await runSubagentLoop({ agent, task: 'task' });
      return (mockClaudeChat.mock.calls[0][1] as { systemPrompt?: string }).systemPrompt ?? '';
    }

    it('appends the GPT family notes after the agent prompt and before the safety rules', async () => {
      const systemPrompt = await systemPromptFor('gpt-5.6-sol');
      expect(systemPrompt).toContain('## Working notes for this model');
      expect(systemPrompt).toContain('apply_patch');
      expect(systemPrompt.indexOf('sys')).toBeLessThan(systemPrompt.indexOf('## Working notes for this model'));
      expect(systemPrompt.indexOf('## Working notes for this model')).toBeLessThan(systemPrompt.indexOf('## Safety Rules'));
      // Only the notes: the family's planning text is the main loop's, never a subagent's.
      expect(systemPrompt).not.toContain('Execution Rules');
    });

    it('appends the DeepSeek family notes for a deepseek model', async () => {
      const systemPrompt = await systemPromptFor('deepseek-v4-pro');
      expect(systemPrompt).toContain('Do not call get_system_info');
      expect(systemPrompt).not.toContain('apply_patch');
    });

    it('adds nothing for a family without notes', async () => {
      const systemPrompt = await systemPromptFor('qwen3-max');
      expect(systemPrompt).not.toContain('## Working notes for this model');
      expect(systemPrompt.indexOf('sys')).toBeLessThan(systemPrompt.indexOf('## Safety Rules'));
    });
  });

  describe('capability rejection', () => {
    it('switches the rejected capability off, resends once and remembers it for the next turn', async () => {
      resetRejectionMemory();
      mockClaudeChat.mockRejectedValueOnce(new LLMError(
        "Unsupported parameter: 'reasoning_effort'", 'invalid_request',
        { statusCode: 400, capabilityRejection: 'reasoning_effort' },
      ));
      mockClaudeChat.mockImplementation(emits([
        { type: 'text', text: 'ok' } as StreamEvent,
        { type: 'done', stopReason: 'end_turn' } as StreamEvent,
      ]));
      try {
        const result = await runSubagentLoop({ agent, task: 'task' });
        expect(result.text).toContain('ok');
        expect(mockClaudeChat).toHaveBeenCalledTimes(2);
        const overrides = (call: number) => (mockClaudeChat.mock.calls[call][1] as { capabilityOverrides?: string[] }).capabilityOverrides ?? [];
        expect(overrides(0)).toEqual([]);
        expect(overrides(1)).toEqual(['reasoning_effort']);
        expect([...rejectedCapabilities('p1', 'claude-opus-4-8')]).toEqual(['reasoning_effort']);
      } finally { resetRejectionMemory(); }
    });

    it('reports a second rejection of the same capability as an ordinary error', async () => {
      resetRejectionMemory();
      const rejection = () => new LLMError('bad', 'invalid_request', { statusCode: 400, capabilityRejection: 'reasoning_effort' });
      mockClaudeChat.mockRejectedValue(rejection());
      try {
        const result = await runSubagentLoop({ agent, task: 'task' });
        expect(mockClaudeChat).toHaveBeenCalledTimes(2);
        expect(result.text).toMatch(/^Error:/);
      } finally { resetRejectionMemory(); }
    });
  });
});
