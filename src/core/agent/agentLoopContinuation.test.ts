import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent, ToolDefinition } from '@/types';
import type { ConfirmationInfo } from '@/core/tools/commandSafety';
import { useChatStore } from '@/stores/chatStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { resetCalibration } from '@/core/context/tokenEstimator';
import { RETAINED_TAIL_RATIO } from '@/core/context/compaction';
import * as adapters from '@/core/llm/selectChatAdapter';
import * as notifications from '@/utils/notifications';
import * as entry from './entryOrchestration';
import { getPlanMode } from './planMode';
import { getAbortRegistry } from './ports/abortRegistry';
import { resetSessionPromotions } from '@/core/tools/toolSearch';
import { toolSearchTool } from '@/core/tools/definitions/toolSearchTool';
import { desktopOrchestrationResources } from './desktopOrchestrationResources';
import { registerHook, type AgentEndEvent } from './lifecycleHooks';
import { cancelStopAtStepBoundary, requestStopAtStepBoundary, runAgentLoop } from './agentLoop';
import { getToolInvoker, setToolInvoker, type ToolInvoker } from './ports/toolInvoker';
import { applyExecutionWithId, getExecutionPort, setExecutionPort } from './ports/executionPort';
import * as runner from './subagentRunner';
import type { RuntimeDelegatePort, RuntimeDelegateReceipt } from './runtimeDelegation';
import {
  RuntimeContinuationFailure,
  RuntimeSuspended,
  type RuntimeLoopContinuation,
  type RuntimeLoopState,
} from './runtimeContinuation';

// A local provider is asked for its context window at run start; no real request in tests.
const { mockProbeContextWindow } = vi.hoisted(() => ({ mockProbeContextWindow: vi.fn() }));
vi.mock('../llm/contextWindowProbe', () => ({ probeContextWindow: mockProbeContextWindow }));

type Chat = (messages: unknown, options: unknown, onEvent: (event: StreamEvent) => void) => Promise<void>;

const TOOL_NAMES = ['one', 'two', 'three'] as const;
const route = { type: 'general' as const, name: 'abu', cleanInput: 'run three tools' };
const expert = { name: 'expert', description: 'specialist', systemPrompt: 'help', tools: ['one'], filePath: '/agents/expert/AGENT.md' };
const delegateRoute = { type: 'delegate' as const, name: 'expert', cleanInput: 'check the report', delegateAgent: expert };

const emit = (events: StreamEvent[]): Chat => async (_messages, _options, onEvent) => {
  events.forEach(onEvent);
};
const threeTools = emit([
  ...TOOL_NAMES.map((name): StreamEvent => ({ type: 'tool_use', id: name, name, input: { target: name } })),
  { type: 'done', stopReason: 'tool_use' },
]);
const finalText = emit([{ type: 'text', text: 'done' }, { type: 'done', stopReason: 'end_turn' }]);

function describeSave(state: RuntimeLoopState): string {
  if (state.result) return `result:${state.result.reason}`;
  if (!state.turn) return 'between-steps';
  const records = Object.entries(state.turn.records)
    .map(([id, record]) => `${id}=${record.result ? 'result' : 'input'}`)
    .join(',');
  return `${state.turn.modelCompleted ? 'model-done' : 'model-request'}:${records}`;
}

describe('agent loop continuation', () => {
  const originalInvoker = getToolInvoker();
  const originalExecutionPort = getExecutionPort();
  let settings: ReturnType<typeof useSettingsStore.getState>;
  let conversationId: string;
  let executed: string[];
  let confirm: ReturnType<typeof vi.fn<(info: ConfirmationInfo) => Promise<boolean>>>;
  let onToolStart: (name: string) => void;
  let chat: ReturnType<typeof vi.fn<Chat>>;
  let saves: RuntimeLoopState[];

  const tools: ToolDefinition[] = TOOL_NAMES.map(name => ({
    name, description: name, inputSchema: { type: 'object', properties: { target: { type: 'string' } } }, execute: async () => name,
  }));

  function continuation(restored?: RuntimeLoopState, save?: (state: RuntimeLoopState) => Promise<void>): RuntimeLoopContinuation {
    return {
      restored,
      save: async (state) => {
        saves.push(state);
        await save?.(state);
      },
    };
  }

  function run(loopId: string, store: RuntimeLoopContinuation, delegation?: RuntimeDelegatePort) {
    return runAgentLoop(conversationId, 'run three tools', {
      loopId,
      orchestration: { route, systemPromptSections: [] },
      commandConfirmCallback: confirm,
      continuation: store,
      delegation,
    });
  }

  function userMessages() {
    return useChatStore.getState().conversations[conversationId].messages.filter(message => message.role === 'user');
  }

  function toolCall(id: string) {
    return useChatStore.getState().conversations[conversationId].messages
      .flatMap(message => message.toolCalls ?? [])
      .find(call => call.id === id);
  }

  beforeEach(() => {
    mockProbeContextWindow.mockReset();
    mockProbeContextWindow.mockResolvedValue(undefined);
    // Token calibration is module state that an earlier case would leave behind.
    resetCalibration();
    // A persistent host keeps a mutable execution mirror whose id is the loop id,
    // so a resumed run finds the same execution and restores it in place.
    setExecutionPort({ ...originalExecutionPort, createExecution: (id, loopId) => ({ ...applyExecutionWithId(id, loopId, loopId) }) });
    settings = useSettingsStore.getState();
    useSettingsStore.setState({
      activeModel: { providerId: 'ollama', modelId: 'llama3.2' },
      providers: settings.providers.map((p) =>
        p.id === 'ollama'
          ? { ...p, enabled: true, models: p.models.some((m) => m.id === 'llama3.2') ? p.models : [...p.models, { id: 'llama3.2', label: 'llama3.2' }] }
          : p),
    });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 0; });
    conversationId = useChatStore.getState().createConversation();
    executed = [];
    saves = [];
    onToolStart = () => undefined;
    confirm = vi.fn<(info: ConfirmationInfo) => Promise<boolean>>().mockResolvedValue(true);
    chat = vi.fn<Chat>();
    vi.spyOn(adapters, 'selectChatAdapter').mockReturnValue({ chat } as never);
    const invoker: ToolInvoker = {
      getAllTools: () => tools,
      toolResultToString: String,
      executeAnyTool: async (name, input, onRequireConfirmation) => {
        onToolStart(name);
        if (name === 'two') {
          const allowed = await onRequireConfirmation!({ command: 'two', level: 'warn', reason: 'needs approval' });
          if (!allowed) return 'denied';
        }
        executed.push(name);
        return `${name} done for ${String(input.target)}`;
      },
    };
    setToolInvoker(invoker);
  });

  afterEach(() => {
    cancelStopAtStepBoundary(conversationId);
    setToolInvoker(originalInvoker);
    setExecutionPort(originalExecutionPort);
    useSettingsStore.setState({ activeModel: settings.activeModel, providers: settings.providers });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('saves after the model reply, before each tool starts and after each tool result', async () => {
    chat.mockImplementationOnce(threeTools).mockImplementation(finalText);

    const result = await run('loop-saves', continuation());

    expect(result.reason).toBe('completed');
    expect(saves.map(describeSave)).toEqual([
      'model-request:',
      'model-done:',
      'model-done:one=input',
      'model-done:one=result',
      'model-done:one=result,two=input',
      'model-done:one=result,two=result',
      'model-done:one=result,two=result,three=input',
      'model-done:one=result,two=result,three=result',
      'between-steps',
      'model-request:',
      'result:completed',
    ]);
    const records = saves[7].turn!.records;
    expect(records.one).toMatchObject({ input: { target: 'one' }, result: { id: 'one', result: 'one done for one', error: false } });
    expect(records.three).toMatchObject({ input: { target: 'three' }, result: { id: 'three', result: 'three done for three' } });
  });

  it('ends as suspended when the second tool waits for approval, keeping the first result', async () => {
    chat.mockImplementationOnce(threeTools);
    confirm.mockRejectedValueOnce(new RuntimeSuspended('approval'));

    const result = await run('loop-suspend', continuation());

    expect(result).toEqual({ reason: 'suspended' });
    expect(useChatStore.getState().conversations[conversationId].status).toBe('idle');
    expect(executed).toEqual(['one']);
    const saved = saves.at(-1)!;
    expect(saved.result).toBeUndefined();
    expect(saved.turn!.records.one.result).toMatchObject({ result: 'one done for one', error: false });
    expect(saved.turn!.records.two).toEqual({ input: { target: 'two' } });
    expect(saved.turn!.records.three).toBeUndefined();
    // The suspension never becomes the tool's error result.
    expect(toolCall('two')?.isError).not.toBe(true);
    expect(toolCall('two')?.result).toBeUndefined();
  });

  it('resumes from the saved state without repeating the user message, the model request or the first tool', async () => {
    chat.mockImplementationOnce(threeTools);
    confirm.mockRejectedValueOnce(new RuntimeSuspended('approval'));
    await run('loop-resume', continuation());
    const suspended = saves.at(-1)!;
    expect(chat).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);

    chat.mockImplementation(finalText);
    const result = await run('loop-resume', continuation(suspended));

    expect(result.reason).toBe('completed');
    expect(userMessages()).toHaveLength(1);
    expect(executed).toEqual(['one', 'two', 'three']);
    // The second tool asks for approval again; only the next model request is sent.
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(chat).toHaveBeenCalledTimes(2);
    expect(toolCall('one')).toMatchObject({ result: 'one done for one' });
    expect(toolCall('two')).toMatchObject({ result: 'two done for two' });
    expect(toolCall('three')).toMatchObject({ result: 'three done for three' });
  });

  it('sends the interrupted model request again on resume', async () => {
    chat.mockImplementationOnce(async (_messages, _options, send) => {
      send({ type: 'text', text: 'unfinished response' });
      send({ type: 'tool_use', id: 'discarded', name: 'one', input: { target: 'one' } });
      throw new RuntimeSuspended('process stopped');
    });
    const first = await run('loop-model-retry', continuation());
    expect(first).toEqual({ reason: 'suspended' });
    const interrupted = saves.at(-1)!;
    expect(describeSave(interrupted)).toBe('model-request:');

    chat.mockImplementationOnce(threeTools).mockImplementation(finalText);
    const result = await run('loop-model-retry', continuation(interrupted));

    expect(result.reason).toBe('completed');
    expect(chat).toHaveBeenCalledTimes(3);
    expect(executed).toEqual(['one', 'two', 'three']);
    expect(JSON.stringify(interrupted)).not.toContain('discarded');
    expect(JSON.stringify(interrupted)).not.toContain('unfinished response');
    expect(JSON.stringify(saves.at(-1))).not.toContain('discarded');
    expect(JSON.stringify(saves.at(-1))).not.toContain('unfinished response');
    expect(userMessages()).toHaveLength(1);
    const assistantIds = useChatStore.getState().conversations[conversationId].messages
      .filter(message => message.role === 'assistant').map(message => message.id);
    expect(assistantIds[0]).toBe(interrupted.turn!.assistantMessageId);
    expect(new Set(assistantIds).size).toBe(assistantIds.length);
  });

  it('ends with RuntimeContinuationFailure when saving fails and runs no later tool', async () => {
    chat.mockImplementationOnce(threeTools).mockImplementation(finalText);
    const failure = new Error('disk full');

    await expect(run('loop-save-failure', continuation(undefined, async (state) => {
      if (state.turn?.records.one?.result) throw failure;
    }))).rejects.toBeInstanceOf(RuntimeContinuationFailure);

    expect(executed).toEqual(['one']);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('returns the saved final result before starting another run', async () => {
    const notify = vi.spyOn(notifications, 'notifyTaskCompleted').mockResolvedValue(undefined);
    const delegation = { read: vi.fn(), wait: vi.fn() };
    chat.mockImplementationOnce(threeTools).mockImplementation(finalText);
    const result = await run('final', continuation(), delegation);
    const final = saves.at(-1)!;
    const counts = [chat.mock.calls.length, executed.length, notify.mock.calls.length, saves.length];
    await expect(run('final', continuation(final), delegation)).resolves.toEqual(result);
    expect(delegation.read).not.toHaveBeenCalled();
    expect([chat.mock.calls.length, executed.length, notify.mock.calls.length, saves.length]).toEqual(counts);
    await expect(run('final', continuation({ ...final, execution: { ...final.execution, loopId: 'different-run' } })))
      .rejects.toThrow(RuntimeContinuationFailure);
  });

  it('resumes an earlier unfinished checkpoint containing a partial tool call', async () => {
    chat.mockRejectedValueOnce(new RuntimeSuspended('restart')).mockImplementationOnce(threeTools).mockImplementation(finalText);
    await run('partial', continuation());
    const saved = structuredClone(saves.at(-1)!);
    saved.turn!.calls.push({ id: 'legacy-partial', name: 'one', input: { target: 'one' } });
    saved.turn!.stepIds.push(['legacy-partial', 'partial-step']);
    saved.execution.steps.push({ id: 'partial-step', type: 'tool', toolName: 'one', status: 'running', startTime: 1,
      executionId: saved.execution.id, toolInput: { target: 'one' }, source: 'agent', label: 'one', detailBlocks: [] });
    await run('partial', continuation(saved));
    expect(executed).toEqual(['one', 'two', 'three']);
    expect(JSON.stringify(saves.at(-1))).not.toContain('partial-step');
  });

  it('calls execution control on its owning host before tools', async () => {
    class Host implements RuntimeLoopContinuation {
      restored = undefined;
      #checks = 0;
      get checks() { return this.#checks; }
      async assertActive() { this.#checks++; }
      async save(state: RuntimeLoopState) { saves.push(state); }
    }
    const host = new Host();
    chat.mockImplementationOnce(threeTools).mockImplementation(finalText);
    await expect(run('host', host)).resolves.toMatchObject({ reason: 'completed' });
    expect(host.checks).toBeGreaterThanOrEqual(5);
    expect(executed).toEqual(['one', 'two', 'three']);
  });

  it('releases the conversation when cancelled during prompt preparation', async () => {
    vi.spyOn(desktopOrchestrationResources, 'loadSoul').mockImplementationOnce(async () => {
      getAbortRegistry().getAbortController(conversationId).abort();
      return '';
    });
    await expect(runAgentLoop(conversationId, 'first')).resolves.toEqual({ reason: 'aborted' });
    expect(getAbortRegistry().hasAbortController(conversationId)).toBe(false);
    expect(useChatStore.getState().conversations[conversationId].status).toBe('idle');
    expect(JSON.stringify(useChatStore.getState().conversations[conversationId].messages)).not.toContain('**Error:**');
    chat.mockImplementation(finalText);
    await expect(run('next', continuation())).resolves.toMatchObject({ reason: 'completed' });
  });

  it.each(['provider', 'route'])('keeps one user message after a resumed %s failure', async failure => {
    chat.mockRejectedValueOnce(new RuntimeSuspended('waiting'));
    await run('startup', continuation());
    if (failure === 'provider') useSettingsStore.setState({ providers: [] });
    else vi.spyOn(entry, 'precomputeOrchestration').mockRejectedValueOnce(new Error('route failed'));
    const result = await runAgentLoop(conversationId, 'run three tools', {
      loopId: 'startup', continuation: continuation(saves.at(-1)),
    });
    expect(result).toMatchObject({ reason: 'error', error: failure === 'provider' ? 'Model unavailable' : 'route failed' });
    expect(userMessages()).toHaveLength(1);
  });

  it('preserves approved team planning on resume', async () => {
    chat.mockRejectedValueOnce(new RuntimeSuspended('waiting')).mockImplementation(finalText);
    await run('team', continuation());
    const saved = saves.at(-1)!;
    const team = { teamId: 'team', teamName: 'team', leader: expert, members: [], requirePlanApproval: true };
    await runAgentLoop(conversationId, 'run three tools', {
      loopId: 'team', continuation: continuation({ ...saved, planMode: 'approved' }),
      orchestration: { route: { ...route, team }, systemPromptSections: [] },
    });
    expect(getPlanMode(conversationId)).toBe('approved');
  });

  it('has nothing to hand off once its reply is complete, and lets the next run complete', async () => {
    chat.mockImplementationOnce(async (...args) => {
      requestStopAtStepBoundary(conversationId);
      await finalText(...args);
    }).mockImplementationOnce(threeTools).mockImplementation(finalText);
    const first = await run('first', continuation());
    const second = await run('second', continuation());
    expect([first.reason, second.reason]).toEqual(['completed', 'completed']);
  });

  it.each([
    ['completed', 'completed'], ['max_turns', 'stoppedForHandoff'],
  ] as const)('after a direct delegate that ended with %s, a handoff asked for meanwhile ends the run with %s', async (stopReason, reason) => {
    const notify = vi.spyOn(notifications, 'notifyTaskCompleted');
    const notified = notify.mock.calls.length;
    const delegation: RuntimeDelegatePort = {
      read: async state => {
        requestStopAtStepBoundary(conversationId);
        return { runId: state.runId, callId: state.input.callId, maxTurns: null, presentation: [],
          result: { text: 'ready', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason } };
      },
      wait: vi.fn(),
    };
    const result = await runAgentLoop(conversationId, '@expert check', {
      orchestration: { route: delegateRoute, systemPromptSections: [] }, delegation, continuation: continuation(),
    });
    expect(result.reason).toBe(reason);
    expect(saves.at(-1)?.result?.reason).toBe(reason);
    if (reason === 'stoppedForHandoff') expect(saves.at(-1)?.execution.status).toBe(reason);
    expect(notify.mock.calls.length - notified).toBe(reason === 'completed' ? 1 : 0);
  });

  it.each([false, true])('offers the tools found by the original search on the next model request (resume=%s)', async resume => {
    const rare = Array.from({ length: 6 }, (_, i) => ({ ...tools[0], name: 'rare_' + i, description: 'rare catalog' }));
    const invoke = vi.fn<ToolInvoker['executeAnyTool']>().mockResolvedValue('found');
    setToolInvoker({ getAllTools: () => [toolSearchTool, ...rare], toolResultToString: String, executeAnyTool: invoke });
    chat.mockImplementationOnce(emit([
      { type: 'tool_use', id: 'search', name: 'tool_search', input: { query: 'rare', max_results: '1' } },
      { type: 'done', stopReason: 'tool_use' },
    ]));
    const modelTools = () => (chat.mock.calls.at(-1)![1] as { tools: ToolDefinition[] }).tools.map(t => t.name);
    if (resume) {
      chat.mockRejectedValueOnce(new RuntimeSuspended('restart'));
      await expect(run('search', continuation())).resolves.toEqual({ reason: 'suspended' });
      const afterSearch = saves.find(state => state.turn?.records.search?.result);
      expect(afterSearch?.turn?.calls[0].input.max_results).toBe('1');
      expect(afterSearch?.turn?.records.search.input?.max_results).toBe(1);
      const modelReply = saves.find(state => state.turn?.modelCompleted);
      expect(modelReply?.turn?.dispatchCalls?.[0].input.max_results).toBe(1);
      resetSessionPromotions(conversationId);
      chat.mockImplementation(finalText);
      await run('search', continuation(saves.at(-1)));
    } else {
      chat.mockImplementation(finalText);
      await runAgentLoop(conversationId, 'find', { orchestration: { route, systemPromptSections: [] } });
    }
    expect(invoke.mock.calls[0][1]).toMatchObject({ max_results: 1 });
    expect(modelTools().filter(name => name.startsWith('rare_')).sort()).toEqual(rare.slice(0, 5).map(t => t.name));
    resetSessionPromotions(conversationId);
  });

  it('resumes compaction at the second file read', async () => {
    const { contextWindowSize, maxOutputTokens } = settings;
    const fileReads: unknown[] = [];
    try {
      useSettingsStore.setState({ contextWindowSize: 40000, maxOutputTokens: 2048 });
      for (const [index, name] of ['a', 'b', 'tail'].entries()) {
        useChatStore.getState().addMessage(conversationId, {
          id: 'history-' + name, role: 'assistant', content: 'Historical information. '.repeat(4000), timestamp: index,
          ...(name === 'tail' ? {} : { toolCalls: [{ id: 'read-' + name, name: 'read_file', input: { path: '/work/' + name }, result: 'previous text' }] }),
        });
      }
      setToolInvoker({ ...getToolInvoker(), executeAnyTool: async (_name, input, _confirm, _permission, context) => {
        fileReads.push(input.path);
        if (fileReads.length === 2) throw new RuntimeSuspended('approval');
        context?.reportMetadata?.({ fileReadOutcome: { kind: 'text', startLine: 1, lineCount: 1, totalLines: 1, bodyStart: 0 } });
        return 'restored file';
      } });
      chat.mockImplementation(finalText);
      expect(await run('compact', continuation())).toEqual({ reason: 'suspended' });
      const waiting = saves.at(-1)!;
      expect(waiting.conversation.messages.some(m => m.compactBoundary)).toBe(false);
      await expect(run('compact', continuation(waiting))).resolves.toMatchObject({ reason: 'completed' });
      expect(fileReads).toEqual(['/work/b', '/work/a', '/work/a']);
      expect(chat).toHaveBeenCalledTimes(2);
    } finally {
      useSettingsStore.setState({ contextWindowSize, maxOutputTokens });
    }
  });

  it('resumes a compaction saved under a token count with the newest steps that count keeps', async () => {
    const { contextWindowSize, maxOutputTokens } = settings;
    let reads = 0;
    try {
      useSettingsStore.setState({ contextWindowSize: 40000, maxOutputTokens: 2048 });
      for (const [index, name] of ['a', 'b', 'tail'].entries()) {
        useChatStore.getState().addMessage(conversationId, {
          id: 'history-' + name, role: 'assistant', content: 'Historical information. '.repeat(4000), timestamp: index,
          ...(name === 'tail' ? {} : { toolCalls: [{ id: 'read-' + name, name: 'read_file', input: { path: '/work/' + name }, result: 'previous text' }] }),
        });
      }
      setToolInvoker({ ...getToolInvoker(), executeAnyTool: async (_name, _input, _confirm, _permission, context) => {
        reads += 1;
        if (reads === 1) throw new RuntimeSuspended('approval');
        context?.reportMetadata?.({ fileReadOutcome: { kind: 'text', startLine: 1, lineCount: 1, totalLines: 1, bodyStart: 0 } });
        return 'restored file';
      } });
      chat.mockImplementation(finalText);
      expect(await run('compact-tokens', continuation())).toEqual({ reason: 'suspended' });
      const waiting = saves.at(-1)!;
      const saved = waiting.turn!.compaction!;
      expect(saved).toMatchObject({ retainShare: RETAINED_TAIL_RATIO, summary: expect.any(String) });
      const { retainShare: _share, ...rest } = saved as typeof saved & { retainShare: number };
      const older = { ...waiting, turn: { ...waiting.turn!, compaction: { ...rest, retainTokens: 30_000 } } };
      await expect(run('compact-tokens', continuation(older))).resolves.toMatchObject({ reason: 'completed' });
      const marker = saves.at(-1)!.conversation.messages.find(message => message.compactBoundary)!;
      expect(marker.compactBoundary!.summarizedToId).toBe('history-a');
      expect(chat).toHaveBeenCalledTimes(2);
    } finally {
      useSettingsStore.setState({ contextWindowSize, maxOutputTokens });
    }
  });

  it('keeps the desktop result shape when browser denial stops the next turn', async () => {
    setToolInvoker({ ...getToolInvoker(), executeAnyTool: async (_name, _input, _confirm, _permission, context) => {
      context?.reportBrowserDenial?.();
      context?.reportBrowserDenial?.();
      return 'denied';
    } });
    chat.mockImplementationOnce(emit([
      { type: 'tool_use', id: 'one', name: 'one', input: {} }, { type: 'done', stopReason: 'tool_use' },
    ]));
    const result = await runAgentLoop(conversationId, 'check', {
      orchestration: { route, systemPromptSections: [] }, authorizationScopeId: 'scope',
    });
    expect(result.reason).toBe('aborted');
    expect(result).not.toHaveProperty('abortCause');
  });

  it('requires durable child storage before delegating', async () => {
    const child = vi.spyOn(runner, 'runSubagent').mockRejectedValue(new RuntimeSuspended('waiting'));
    await expect(runAgentLoop(conversationId, '@expert check', {
      orchestration: { route: delegateRoute, systemPromptSections: [] }, continuation: continuation(),
    })).rejects.toThrow(RuntimeContinuationFailure);
    expect(child).not.toHaveBeenCalled();
  });

  it('reports a synchronous delegate save failure as a continuation failure', async () => {
    const delegation: RuntimeDelegatePort = { read: vi.fn(), wait: vi.fn() };
    await expect(runAgentLoop(conversationId, '@expert check', {
      orchestration: { route: delegateRoute, systemPromptSections: [] }, delegation,
      continuation: { restored: undefined, save() { throw new Error('storage unavailable'); } },
    })).rejects.toThrow(RuntimeContinuationFailure);
    expect(delegation.read).not.toHaveBeenCalled();
  });

  it('rejects saved progress that belongs to another conversation or loop', async () => {
    chat.mockImplementationOnce(threeTools).mockImplementation(finalText);
    await run('loop-owner', continuation());
    const saved = saves[1];
    chat.mockClear();

    await expect(run('loop-other', continuation(saved))).rejects.toThrow(RuntimeContinuationFailure);
    const otherConversation = { ...saved, conversation: { ...saved.conversation, id: 'another-conversation' } };
    await expect(run('loop-owner', continuation(otherConversation))).rejects.toThrow(RuntimeContinuationFailure);
    expect(chat).not.toHaveBeenCalled();
  });

  it('stops for handoff after every tool of the current step is recorded', async () => {
    const ends: string[] = [];
    const unregister = registerHook<AgentEndEvent>('agentEnd', event => { ends.push(event.reason); });
    const complete = vi.spyOn(getExecutionPort(), 'completeExecution');
    chat.mockImplementationOnce(threeTools).mockImplementation(finalText);
    onToolStart = (name) => {
      if (name === 'one') requestStopAtStepBoundary(conversationId);
    };

    const result = await run('loop-handoff', continuation()).finally(unregister);

    expect(result.reason).toBe('stoppedForHandoff');
    expect(ends).toEqual(['stoppedForHandoff']);
    expect(complete).not.toHaveBeenCalled();
    expect(executed).toEqual(['one', 'two', 'three']);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(toolCall('three')).toMatchObject({ result: 'three done for three' });
    expect(saves.at(-1)!.result?.reason).toBe('stoppedForHandoff');
    expect(saves.at(-1)!.execution.status).toBe('stoppedForHandoff');
  });

  it('keeps the delegated agent\'s progress while the parent waits and does not restart it on resume', async () => {
    const runSubagent = vi.spyOn(runner, 'runSubagent');
    const notify = vi.spyOn(notifications, 'notifyTaskCompleted');
    let receipt: RuntimeDelegateReceipt | null = null;
    const delegation: RuntimeDelegatePort = {
      read: vi.fn(async () => receipt),
      wait: vi.fn(async () => { throw new RuntimeSuspended('waiting for the delegated agent'); }),
    };
    const runDelegate = (store: RuntimeLoopContinuation) => runAgentLoop(conversationId, '@expert check the report', {
      loopId: 'loop-delegate',
      orchestration: { route: delegateRoute, systemPromptSections: [] },
      continuation: store,
      delegation,
    });

    const first = await runDelegate(continuation());

    expect(first).toEqual({ reason: 'suspended' });
    const waiting = saves.at(-1)!;
    expect(useChatStore.getState().conversations[conversationId].status).toBe('idle');
    expect(waiting.delegate).toMatchObject({ phase: 'waiting', input: { agent: expert, task: 'check the report' } });
    expect(delegation.wait).toHaveBeenCalledOnce();

    receipt = {
      runId: waiting.delegate!.runId,
      callId: waiting.delegate!.input.callId,
      result: { text: 'expert done', toolCallCount: 0, turnCount: 1, tokenUsage: { input: 0, output: 0 }, duration: 1, stopReason: 'completed' },
      presentation: [],
      maxTurns: null,
    };
    const result = await runDelegate(continuation(waiting));

    expect(result.reason).toBe('completed');
    expect(runSubagent).not.toHaveBeenCalled();
    expect(delegation.wait).toHaveBeenCalledOnce();
    expect(userMessages()).toHaveLength(1);
    const reply = useChatStore.getState().conversations[conversationId].messages.find(message => message.id === waiting.delegate!.replyId);
    expect(reply?.content).toBe('expert done');
    expect(saves.at(-1)!.delegate?.phase).toBe('applied');
    const reads = vi.mocked(delegation.read).mock.calls.length;
    const notificationsBeforeResume = notify.mock.calls.length;
    await expect(runDelegate(continuation(saves.at(-1)))).resolves.toEqual(result);
    expect(delegation.read).toHaveBeenCalledTimes(reads);
    expect(notify).toHaveBeenCalledTimes(notificationsBeforeResume);
    expect(chat).not.toHaveBeenCalled();
    expect(executed).toEqual([]);
  });

  it('continues normally when the handoff request is cancelled', async () => {
    chat.mockImplementationOnce(threeTools).mockImplementation(finalText);
    onToolStart = (name) => {
      if (name === 'one') requestStopAtStepBoundary(conversationId);
      if (name === 'two') cancelStopAtStepBoundary(conversationId);
    };

    const result = await run('loop-handoff-cancel', continuation());

    expect(result.reason).toBe('completed');
    expect(chat).toHaveBeenCalledTimes(2);
  });
});
