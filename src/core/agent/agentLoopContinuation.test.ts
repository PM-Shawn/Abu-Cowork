import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent, ToolDefinition } from '@/types';
import type { ConfirmationInfo } from '@/core/tools/commandSafety';
import { useChatStore } from '@/stores/chatStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { resetCalibration } from '@/core/context/tokenEstimator';
import * as adapters from '@/core/llm/selectChatAdapter';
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

  function run(loopId: string, store: RuntimeLoopContinuation) {
    return runAgentLoop(conversationId, 'run three tools', {
      loopId,
      orchestration: { route, systemPromptSections: [] },
      commandConfirmCallback: confirm,
      continuation: store,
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
    chat.mockRejectedValueOnce(new RuntimeSuspended('process stopped'));
    const first = await run('loop-model-retry', continuation());
    expect(first).toEqual({ reason: 'suspended' });
    const interrupted = saves.at(-1)!;
    expect(describeSave(interrupted)).toBe('model-request:');

    chat.mockImplementationOnce(threeTools).mockImplementation(finalText);
    const result = await run('loop-model-retry', continuation(interrupted));

    expect(result.reason).toBe('completed');
    expect(chat).toHaveBeenCalledTimes(3);
    expect(executed).toEqual(['one', 'two', 'three']);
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
    chat.mockImplementationOnce(threeTools).mockImplementation(finalText);
    onToolStart = (name) => {
      if (name === 'one') requestStopAtStepBoundary(conversationId);
    };

    const result = await run('loop-handoff', continuation());

    expect(result.reason).toBe('stoppedForHandoff');
    expect(executed).toEqual(['one', 'two', 'three']);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(toolCall('three')).toMatchObject({ result: 'three done for three' });
    expect(saves.at(-1)!.result?.reason).toBe('stoppedForHandoff');
  });

  it('keeps the delegated agent\'s progress while the parent waits and does not restart it on resume', async () => {
    const runSubagent = vi.spyOn(runner, 'runSubagent');
    const expert = { name: 'expert', description: 'specialist', systemPrompt: 'help', tools: ['one'], filePath: '/agents/expert/AGENT.md' };
    const delegateRoute = { type: 'delegate' as const, name: 'expert', cleanInput: 'check the report', delegateAgent: expert };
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
