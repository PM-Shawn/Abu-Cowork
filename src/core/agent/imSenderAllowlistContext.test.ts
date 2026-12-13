// The in-process loops stamp the IM sender's allowlist mark on the tool context
// (`recall` opens past conversations on it). The sidecar-hosted paths are pinned
// in agentLoopRunner.test.ts and subagentRunner.test.ts.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolDefinition, ToolExecutionContext } from '../../types';
import { resetCalibration } from '../context/tokenEstimator';
import { useChatStore } from '../../stores/chatStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { runAgentLoop } from './agentLoop';
import { runSubagentLoop } from './subagentLoop';
import type { IMContext } from './orchestrator';
import { getToolInvoker, setToolInvoker, type ToolInvoker } from './ports/toolInvoker';

const { mockProbeContextWindow, mockFetch } = vi.hoisted(() => ({
  mockProbeContextWindow: vi.fn(),
  mockFetch: vi.fn(),
}));
vi.mock('../llm/contextWindowProbe', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../llm/contextWindowProbe')>()),
  probeContextWindow: mockProbeContextWindow,
}));
// The Ollama adapter runs for real; only the network request is replaced.
vi.mock('../llm/tauriFetch', () => ({ getTauriFetch: () => Promise.resolve(mockFetch) }));

function ndjson(content: string): Response {
  const lines = [
    { model: 'llama3.2', message: { role: 'assistant', content } },
    { model: 'llama3.2', done: true, done_reason: 'stop', prompt_eval_count: 10, eval_count: 5 },
  ];
  return new Response(`${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, {
    status: 200,
    headers: { 'Content-Type': 'application/x-ndjson' },
  });
}

/** A request with tools calls the tool once, then ends; any other request (the title) answers text. */
function answerWithToolCall(): void {
  mockFetch.mockImplementation(async (url: string, init: { body: string }) => {
    if (!url.endsWith('/api/chat')) throw new Error(`unexpected request: ${url}`);
    const body = JSON.parse(init.body) as { tools?: unknown[]; messages: Array<{ role: string }> };
    if (!body.tools) return ndjson('title');
    if (body.messages.some((message) => message.role === 'tool')) return ndjson('done');
    return ndjson('<tool_call>{"name": "read_file", "arguments": {"path": "a.txt"}}</tool_call>');
  });
}

// Every tool of a run gets the same context, so the tool that reads it here is
// one both loops send with their first request.
const tool: ToolDefinition = {
  name: 'read_file',
  description: 'read_file',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  execute: async () => 'ok',
};

function imContext(senderInAllowlist: boolean | undefined): IMContext {
  return {
    platform: 'feishu',
    workspacePath: null,
    capability: 'safe_tools',
    replyChatId: 'chat1',
    ...(senderInAllowlist === undefined ? {} : { senderInAllowlist }),
  };
}

const CASES: Array<[string, IMContext | undefined, boolean | undefined]> = [
  ['an IM run of a sender in the allowlist', imContext(true), true],
  ['an IM run of a sender not in it', imContext(false), false],
  ['an IM run whose context has no mark', imContext(undefined), false],
  ['a run with no IM context', undefined, undefined],
];

describe('the IM sender allowlist mark on the tool context of in-process runs', () => {
  const originalInvoker = getToolInvoker();
  let settings: ReturnType<typeof useSettingsStore.getState>;
  let executeAnyToolMock: ReturnType<typeof vi.fn>;
  let invoker: ToolInvoker;

  const toolContext = () =>
    executeAnyToolMock.mock.calls.find((call) => call[0] === 'read_file')?.[4] as ToolExecutionContext | undefined;

  beforeAll(async () => {
    await import('./subagentRunner');
  });

  beforeEach(() => {
    mockProbeContextWindow.mockReset();
    mockProbeContextWindow.mockResolvedValue(undefined);
    mockFetch.mockReset();
    resetCalibration();
    settings = useSettingsStore.getState();
    useSettingsStore.setState({
      activeModel: { providerId: 'ollama', modelId: 'llama3.2' },
      providers: settings.providers.map((p) =>
        p.id === 'ollama'
          ? { ...p, enabled: true, models: [...p.models.filter((m) => m.id !== 'llama3.2'), { id: 'llama3.2', label: 'llama3.2', contextWindow: 65536 }] }
          : p),
    });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 0; });
    executeAnyToolMock = vi.fn(async () => 'ok');
    invoker = {
      getAllTools: () => [tool],
      executeAnyTool: executeAnyToolMock as unknown as ToolInvoker['executeAnyTool'],
      toolResultToString: String,
    };
    setToolInvoker(invoker);
    answerWithToolCall();
  });

  afterEach(() => {
    setToolInvoker(originalInvoker);
    useSettingsStore.setState({ activeModel: settings.activeModel, providers: settings.providers });
    vi.unstubAllGlobals();
  });

  it.each(CASES)('main loop: %s', async (_name, context, expected) => {
    const conversationId = useChatStore.getState().createConversation();

    const result = await runAgentLoop(conversationId, 'what did we agree on', context ? { imContext: context } : undefined);

    expect(result.reason).toBe('completed');
    expect(toolContext()).toBeDefined();
    expect(toolContext()!.imSenderInAllowlist).toBe(expected);
  });

  it.each(CASES)('subagent loop: %s', async (_name, context, expected) => {
    const agent = { name: 'helper', description: 'helps', systemPrompt: 'help', tools: ['read_file'], filePath: '__preset__' };

    const result = await runSubagentLoop({
      agent,
      task: 'what did we agree on',
      toolInvoker: invoker,
      ...(context ? { imContext: context } : {}),
    });

    expect(result.stopReason).toBe('completed');
    expect(toolContext()).toBeDefined();
    expect(toolContext()!.imSenderInAllowlist).toBe(expected);
  });
});
