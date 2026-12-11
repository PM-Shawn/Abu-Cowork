import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as agentLoop from '@/core/agent/agentLoop';
import * as adapters from '@/core/llm/selectChatAdapter';
import type { LLMAdapter } from '@/core/llm/adapter';
import { useSettingsStore } from '@/stores/settingsStore';
import { buildAgentRunPayloadDigest, __resetAgentRunRegistryForTests } from './agentLoopHost';
import { __resetSettingsMirror } from './settingsMirror';
import { makeResult } from './protocol';

// Use the same run-scoped ports as the built sidecar.
vi.mock('@/core/agent/ports/abortRegistry', () => import('./shims/abortRegistryRun'));
vi.mock('@/core/agent/ports/chatDelta', () => import('./shims/chatDeltaRun'));
vi.mock('@/core/agent/ports/conversationReader', () => import('./shims/conversationReaderRun'));
vi.mock('@/core/agent/ports/executionPort', () => import('./shims/executionPortRun'));
vi.mock('@/core/agent/ports/capsPort', () => import('./shims/capsPortRun'));
vi.mock('@/core/agent/ports/scratchpadPort', () => import('./shims/scratchpadPortRun'));
vi.mock('@/core/agent/ports/settingsReader', () => import('./shims/settingsReaderRun'));
vi.mock('@/core/agent/ports/toolInvoker', () => import('./shims/toolInvokerRun'));
vi.mock('@/core/agent/ports/workspaceReader', () => import('./shims/workspaceReaderRun'));

const stopMethod = 'agent.stopAtStepBoundary';
const cancelMethod = 'agent.cancelStopAtStepBoundary';
const runId = 'handoff-run';
const conversationId = 'handoff-conversation';
const clientMessageId = 'handoff-message';
const toolName = 'test_step';
const toolCallId = 'step-1';
const toolResult = 'Current step finished';

interface WireMessage {
  id?: string | number | null;
  method?: string;
  result?: unknown;
  error?: unknown;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}

describe('sidecar step-boundary RPC', () => {
  const stdin = new PassThrough();
  const originalConsole = { log: console.log, info: console.info, debug: console.debug };
  const replies = new Map<number, (message: WireMessage) => void>();
  let nextId: number;
  let output: WireMessage[];
  let toolRequested: ReturnType<typeof deferred<WireMessage>>;
  let chat: ReturnType<typeof vi.fn<LLMAdapter['chat']>>;
  let run: ReturnType<typeof watchRun>;

  function send(message: object) {
    stdin.write(JSON.stringify(message) + '\n');
  }

  function request(method: string, params: unknown) {
    const id = ++nextId;
    const reply = deferred<WireMessage>();
    replies.set(id, reply.resolve);
    send({ jsonrpc: '2.0', id, method, params });
    return reply.promise.then(message => {
      expect(message).not.toHaveProperty('error');
      return message.result;
    });
  }

  function watchRun() {
    return {
      loop: vi.spyOn(agentLoop, 'runAgentLoop'),
      stop: vi.spyOn(agentLoop, 'requestStopAtStepBoundary'),
      cancel: vi.spyOn(agentLoop, 'cancelStopAtStepBoundary'),
    };
  }

  function handoffRequested() {
    return run.loop.mock.calls[0]?.[2]?.handoffRequested?.();
  }

  async function startRun() {
    const settings = useSettingsStore.getState();
    const model = { id: 'test-model', label: 'Test model', maxInputTokens: 100_000 };
    const provider = {
      ...settings.providers.find(p => p.id === 'anthropic')!,
      enabled: true, apiKey: 'test-key', models: [model],
    };
    const userMessage = 'Run one tool and report its result';
    const params = {
      runId, conversationId, clientMessageId, userMessage,
      options: { prePersistedUserMessageId: clientMessageId, allowedTools: [toolName] },
      orchestration: { route: { type: 'general', name: 'abu', cleanInput: userMessage }, systemPromptSections: [] },
      conversationSnapshot: {
        id: conversationId, title: 'Step boundary', createdAt: 0, updatedAt: 0, status: 'idle',
        messages: [{ id: clientMessageId, role: 'user', content: userMessage, timestamp: 0 }],
      },
      activeSkillInfoSnapshot: [],
      settingsSnapshot: { ...settings, providers: [provider], activeModel: { providerId: provider.id, modelId: model.id } },
      resolvedCreds: { apiKey: 'test-key', forceOpenAiCompatible: false },
      toolList: [{ name: toolName, description: 'Perform the current step', inputSchema: { type: 'object', properties: {} } }],
      locale: 'en-US',
    };
    const body = { ...params, payloadDigest: buildAgentRunPayloadDigest(params) };
    await expect(request('agent.start', body)).resolves.toMatchObject({ runId });
    return { settled: request('agent.run', body) };
  }

  async function waitForTool(settled: Promise<unknown>) {
    const message = await Promise.race([toolRequested.promise, settled]);
    expect(message).toMatchObject({ id: expect.any(String), method: 'tool.invoke', params: { runId, toolName } });
    return message as WireMessage & { id: string };
  }

  beforeAll(async () => {
    const stdinRegistration = vi.spyOn(process.stdin, 'on').mockImplementation((event, listener) => {
      stdin.on(event, listener);
      return process.stdin;
    });
    try {
      await import('./main');
    } finally {
      stdinRegistration.mockRestore();
      Object.assign(console, originalConsole);
    }
  });

  afterAll(() => {
    stdin.destroy();
  });

  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    __resetAgentRunRegistryForTests();
    __resetSettingsMirror();
    nextId = 0;
    output = [];
    toolRequested = deferred<WireMessage>();
    chat = vi.fn<LLMAdapter['chat']>(async () => { throw new Error('Unexpected model request'); })
      .mockImplementationOnce(async (_messages, _options, emit) => {
        emit({ type: 'tool_use', id: toolCallId, name: toolName, input: {} });
        emit({ type: 'done', stopReason: 'tool_use' });
      })
      .mockImplementationOnce(async (_messages, _options, emit) => {
        emit({ type: 'text', text: 'Done' });
        emit({ type: 'done', stopReason: 'end_turn' });
      });
    vi.spyOn(adapters, 'selectChatAdapter').mockReturnValue({ chat });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('Unexpected network request'); });
    run = watchRun();
    vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      const message: WireMessage = JSON.parse(String(chunk));
      output.push(message);
      if (typeof message.id === 'number') {
        replies.get(message.id)?.(message);
        replies.delete(message.id);
      }
      if (message.method === 'tool.invoke') toolRequested.resolve(message);
      return true;
    });
  });

  afterEach(() => {
    replies.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([stopMethod, cancelMethod])('rejects %s for unknown and finished runs', async method => {
    await expect(request(method, { runId: 'unknown' })).resolves.toEqual({ accepted: false });
    const { settled } = await startRun();
    const tool = await waitForTool(settled);
    send(makeResult(tool.id, toolResult));
    await expect(settled).resolves.toMatchObject({ reason: 'completed' });
    await expect(request(method, { runId })).resolves.toEqual({ accepted: false });
    expect(run.stop).not.toHaveBeenCalled();
    expect(run.cancel).not.toHaveBeenCalled();
  });

  it.each([false, true])('finishes the current step after stop, with cancellation=%s', async cancel => {
    const { settled } = await startRun();
    const tool = await waitForTool(settled);
    const params = { runId };
    try {
      expect(handoffRequested()).toBe(false);
      send({ jsonrpc: '2.0', method: stopMethod, params });
      await expect(request('run.getState', params)).resolves.toMatchObject({ state: 'running' });
      expect(handoffRequested()).toBe(false);
      expect(run.stop).not.toHaveBeenCalled();

      await expect(request(stopMethod, params)).resolves.toEqual({ accepted: true });
      expect(run.stop).toHaveBeenCalledExactlyOnceWith(conversationId);
      expect(handoffRequested()).toBe(true);

      send({ jsonrpc: '2.0', method: cancelMethod, params });
      await expect(request('run.getState', params)).resolves.toMatchObject({ state: 'running' });
      expect(handoffRequested()).toBe(true);
      expect(run.cancel).not.toHaveBeenCalled();
      expect(output.every(message => message.method !== undefined || typeof message.id === 'number')).toBe(true);

      if (cancel) {
        await expect(request(cancelMethod, params)).resolves.toEqual({ accepted: true });
        expect(run.cancel).toHaveBeenCalledExactlyOnceWith(conversationId);
        expect(handoffRequested()).toBe(false);
      }
      expect(chat).toHaveBeenCalledTimes(1);
    } finally {
      send(makeResult(tool.id, toolResult));
      await settled;
    }

    await expect(settled).resolves.toMatchObject({ reason: cancel ? 'completed' : 'stoppedForHandoff' });
    expect(run.loop).toHaveBeenCalledTimes(1);
    expect(chat).toHaveBeenCalledTimes(cancel ? 2 : 1);
    const terminalIndex = output.findIndex(message => message.method === 'agent.terminal');
    expect(output[terminalIndex]).toMatchObject({ params: { runId, result: { reason: cancel ? 'completed' : 'stoppedForHandoff' } } });
    expect(output.slice(0, terminalIndex)).toContainEqual(expect.objectContaining({
      method: 'agent.delta',
      params: expect.objectContaining({
        runId,
        frames: expect.arrayContaining([expect.objectContaining({
          m: 'updateToolCall',
          a: expect.arrayContaining([conversationId, toolCallId, toolResult]),
        })]),
      }),
    }));
  });
});
