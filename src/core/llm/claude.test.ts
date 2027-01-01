import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock Tauri fetch before importing
vi.mock('./tauriFetch', () => ({
  getTauriFetch: vi.fn().mockResolvedValue(globalThis.fetch),
}));

// Mock Anthropic SDK — we control the stream behavior
const mockCreate = vi.fn();
const mockClientOptions = vi.fn();
vi.mock('@anthropic-ai/sdk', () => {
  class MockAPIError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  }
  return {
    default: class MockAnthropic {
      static APIError = MockAPIError;
      constructor(options: unknown) { mockClientOptions(options); }
      messages = { create: mockCreate };
    },
    APIError: MockAPIError,
  };
});

import { APIError } from '@anthropic-ai/sdk';
import { ClaudeAdapter } from './claude';
import { LLMError } from './adapter';
import { getTauriFetch } from './tauriFetch';

// Filler timestamp (TESTING.md §3) — not asserted on below.
const FIXED_TIMESTAMP = 1_700_000_000_000;

function abortError(): Error {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  return e;
}

describe('ClaudeAdapter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('stream idle timeout', () => {
    it('aborts and throws a retryable error after the idle window with no data', async () => {
      // Stream hangs after creation until the request signal aborts, then rejects
      // (mirrors real SDK behavior — aborting the request cancels the iterator).
      // The heartbeat must abort the request so chat() can actually reject rather
      // than stay pending forever (emitting events alone would leave it hung).
      mockCreate.mockImplementation((_params: unknown, options?: { signal?: AbortSignal }) => {
        const signal = options?.signal;
        const stream = {
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise((_resolve, reject) => {
              if (signal?.aborted) return reject(abortError());
              signal?.addEventListener('abort', () => reject(abortError()), { once: true });
              // otherwise hang forever (no data)
            }),
          }),
        };
        return Promise.resolve(stream);
      });

      const events: Array<{ type: string; error?: string; stopReason?: string }> = [];
      const adapter = new ClaudeAdapter();

      const chatPromise = adapter.chat(
        [{ role: 'user', content: 'hello', id: '1', timestamp: FIXED_TIMESTAMP }],
        { apiKey: 'test-key', model: 'claude-sonnet-4-6', maxTokens: 1024 },
        (event) => events.push(event),
      );
      // Attach a handler so the eventual rejection isn't flagged as unhandled,
      // and track settle state to assert the timeout hasn't fired prematurely.
      let settled = false;
      chatPromise.then(() => { settled = true; }, () => { settled = true; });

      // Enter the for-await loop (create resolves, heartbeat arms)
      await vi.advanceTimersByTimeAsync(0);
      expect(events).toHaveLength(0);

      // 179s — should NOT have timed out yet (idle window is 180s)
      await vi.advanceTimersByTimeAsync(179_000);
      expect(settled).toBe(false);

      // Past 180s — heartbeat aborts the request, chat() rejects with retryable error
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(chatPromise).rejects.toMatchObject({
        code: 'network_error',
        retryable: true,
      });
      // No error/done events emitted — the failure flows through the thrown error
      expect(events.find((e) => e.type === 'done')).toBeUndefined();
      await expect(chatPromise).rejects.toBeInstanceOf(LLMError);
      expect(vi.mocked(getTauriFetch).mock.calls).toEqual([[{ localServer: false }]]);
    });

    it('gives a local Anthropic-format server 10 minutes before its first event, and does not retry that', async () => {
      // 本机的自定义服务商（apiFormat anthropic）：请求建立后一直没有事件，直到被中止
      mockCreate.mockImplementation((_params: unknown, options?: { signal?: AbortSignal }) => {
        const signal = options?.signal;
        return Promise.resolve({
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise((_resolve, reject) => {
              if (signal?.aborted) return reject(abortError());
              signal?.addEventListener('abort', () => reject(abortError()), { once: true });
            }),
          }),
        });
      });

      const adapter = new ClaudeAdapter();
      const chatPromise = adapter.chat(
        [{ role: 'user', content: 'hello', id: '1', timestamp: FIXED_TIMESTAMP }],
        { apiKey: '', baseUrl: 'http://127.0.0.1:8080', model: 'local-model', maxTokens: 1024, localServer: true },
        () => {},
      );
      let settled = false;
      chatPromise.then(() => { settled = true; }, () => { settled = true; });

      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(599_000);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(2_000);
      await expect(chatPromise).rejects.toMatchObject({ code: 'local_server_timeout', retryable: false });
      // 按本地服务发出请求，传输层不会先于这 10 分钟断开
      expect(vi.mocked(getTauriFetch).mock.calls).toEqual([[{ localServer: true }]]);
    });

    it('ends at once when the user stops a local Anthropic-format server during the 10 minute wait', async () => {
      mockCreate.mockImplementation((_params: unknown, options?: { signal?: AbortSignal }) => {
        const signal = options?.signal;
        return Promise.resolve({
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise((_resolve, reject) => {
              if (signal?.aborted) return reject(abortError());
              signal?.addEventListener('abort', () => reject(abortError()), { once: true });
            }),
          }),
        });
      });

      const controller = new AbortController();
      const events: Array<{ type: string; stopReason?: string }> = [];
      const chatPromise = new ClaudeAdapter().chat(
        [{ role: 'user', content: 'hello', id: '1', timestamp: FIXED_TIMESTAMP }],
        { apiKey: '', baseUrl: 'http://127.0.0.1:8080', model: 'local-model', maxTokens: 1024, localServer: true, signal: controller.signal },
        (event) => events.push(event),
      );
      let settled = false;
      chatPromise.then(() => { settled = true; }, () => { settled = true; });

      await vi.advanceTimersByTimeAsync(30_000);
      expect(settled).toBe(false);
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      // 用户主动停止：按现有路径以 cancelled 结束，不算超时
      await chatPromise;
      expect(events.at(-1)).toMatchObject({ type: 'done', stopReason: 'cancelled' });
    });
  });

  describe('API errors', () => {
    it('a 400 rejecting the thinking field is thrown with the thinking class', async () => {
      vi.useRealTimers();
      mockCreate.mockRejectedValue(new APIError(
        400,
        `400 ${JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: '"thinking.type.enabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.' } })}`,
      ));

      const failure = await new ClaudeAdapter().chat(
        [{ role: 'user', content: 'hello', id: '1', timestamp: FIXED_TIMESTAMP }],
        { apiKey: 'k', model: 'claude-opus-5-5', maxTokens: 1024, enableThinking: true, thinkingBudget: 4096 },
        () => {},
      ).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(LLMError);
      const err = failure as LLMError;
      expect(err.code).toBe('invalid_request');
      expect(err.capabilityRejection).toBe('thinking');
    });

    it('erases the request key a provider echoed in its error body', async () => {
      vi.useRealTimers();
      const apiKey = 'abu-test-not-a-secret';
      mockCreate.mockRejectedValue(new APIError(
        401,
        `401 ${JSON.stringify({ error: { message: `the key ${apiKey} was rejected` } })}`,
      ));

      const failure = await new ClaudeAdapter().chat(
        [{ role: 'user', content: 'hello', id: '1', timestamp: FIXED_TIMESTAMP }],
        { apiKey, model: 'claude-sonnet-4-6', maxTokens: 1024 },
        () => {},
      ).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(LLMError);
      const err = failure as LLMError;
      expect(err.code).toBe('authentication');
      expect(err.upstream?.summary).toBe('the key [REDACTED] was rejected');
      expect(JSON.stringify([err.message, err.rawBody, err.upstream])).not.toContain(apiKey);
    });
  });

  describe('tool_use input parsing', () => {
    it('emits input {} (not _parse_error) for a no-argument tool call', async () => {
      // A tool with no parameters streams a tool_use block with no
      // input_json_delta, so the accumulated input string is empty. That must
      // become {} — not a _parse_error from JSON.parse('') that would stop the
      // tool from executing and log a bogus disk error.
      vi.useRealTimers();
      mockCreate.mockResolvedValue({
        async *[Symbol.asyncIterator]() {
          yield { type: 'content_block_start', content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_time' } };
          yield { type: 'content_block_stop' };
          yield { type: 'message_stop' };
        },
      });

      const events: Array<{ type: string; input?: Record<string, unknown> }> = [];
      const adapter = new ClaudeAdapter();
      await adapter.chat(
        [{ role: 'user', content: 'what time is it', id: '1', timestamp: FIXED_TIMESTAMP }],
        { apiKey: 'test-key', model: 'claude-sonnet-4-6', maxTokens: 1024 },
        (event) => events.push(event as { type: string; input?: Record<string, unknown> }),
      );

      const tu = events.find((e) => e.type === 'tool_use');
      expect(tu).toBeDefined();
      expect(tu?.input).toEqual({});
      expect(tu?.input && '_parse_error' in tu.input).toBe(false);
    });
  });

  describe('prompt cache breakpoints', () => {
    type CapturedParams = {
      system?: Array<{ text: string; cache_control?: { type: string } }>;
      tools?: Array<{ cache_control?: { type: string } }>;
      messages: Array<{
        role: string;
        content: string | Array<Record<string, unknown>>;
      }>;
    };

    async function chatAndCapture(
      messages: Array<{ role: 'user' | 'assistant'; content: string; id: string; timestamp: number }>,
      extraOptions: Record<string, unknown> = {},
    ): Promise<CapturedParams> {
      vi.useRealTimers();
      mockCreate.mockResolvedValue({
        async *[Symbol.asyncIterator]() {
          yield { type: 'message_stop' };
        },
      });
      const adapter = new ClaudeAdapter();
      await adapter.chat(
        messages,
        { apiKey: 'test-key', model: 'claude-sonnet-4-6', maxTokens: 1024, ...extraOptions },
        () => {},
      );
      return mockCreate.mock.calls[0][0] as CapturedParams;
    }

    function countBreakpoints(params: CapturedParams): number {
      let n = 0;
      for (const b of params.system ?? []) if (b.cache_control) n++;
      for (const t of params.tools ?? []) if (t.cache_control) n++;
      for (const m of params.messages) {
        if (Array.isArray(m.content)) {
          for (const block of m.content) if (block.cache_control) n++;
        }
      }
      return n;
    }

    it('places the system breakpoint on the last cacheable section and none on volatile sections', async () => {
      const params = await chatAndCapture(
        [{ role: 'user', content: 'hi', id: '1', timestamp: FIXED_TIMESTAMP }],
        {
          systemPromptSections: [
            { name: 'persona', text: 'persona text', cacheable: true },
            { name: 'safety', text: 'safety text', cacheable: true },
            { name: 'current-time', text: 'time text', cacheable: false },
          ],
        },
      );
      expect(params.system).toHaveLength(3);
      expect(params.system![0].cache_control).toBeUndefined();
      expect(params.system![1].cache_control).toEqual({ type: 'ephemeral' });
      expect(params.system![2].cache_control).toBeUndefined();
    });

    it('marks the last block of the last message as an incremental history breakpoint', async () => {
      const params = await chatAndCapture([
        { role: 'user', content: 'first question', id: '1', timestamp: FIXED_TIMESTAMP },
        { role: 'assistant', content: 'first answer', id: '2', timestamp: FIXED_TIMESTAMP },
        { role: 'user', content: 'second question', id: '3', timestamp: FIXED_TIMESTAMP },
      ]);
      const last = params.messages[params.messages.length - 1];
      expect(Array.isArray(last.content)).toBe(true);
      const blocks = last.content as Array<Record<string, unknown>>;
      expect(blocks[blocks.length - 1].cache_control).toEqual({ type: 'ephemeral' });
      // Only the final message carries the history breakpoint
      for (const m of params.messages.slice(0, -1)) {
        if (Array.isArray(m.content)) {
          for (const block of m.content) expect(block.cache_control).toBeUndefined();
        }
      }
    });

    it.each(['plain', 'selected memories', 'extraction'])('keeps SDK retry defaults for %s', async kind => {
      await chatAndCapture([{ role: 'user', content: kind === 'extraction' ? 'note.md: Topic' : 'question',
        id: '1', timestamp: FIXED_TIMESTAMP }], kind === 'selected memories'
        ? { volatileContextTail: 'Memory body', refreshVolatileContextTail: async () => undefined }
        : {});
      expect(mockClientOptions.mock.calls[0][0]).not.toHaveProperty('maxRetries');
      expect(mockCreate.mock.calls[0][1]).not.toHaveProperty('maxRetries');
    });

    it('appends the volatile context tail AFTER the history breakpoint, uncached', async () => {
      const params = await chatAndCapture(
        [
          { role: 'user', content: 'question', id: '1', timestamp: FIXED_TIMESTAMP },
          { role: 'assistant', content: 'answer', id: '2', timestamp: FIXED_TIMESTAMP },
          { role: 'user', content: 'follow-up', id: '3', timestamp: FIXED_TIMESTAMP },
        ],
        { volatileContextTail: '<runtime-context>\ntodos here\n</runtime-context>' },
      );
      const last = params.messages[params.messages.length - 1];
      const lastBlocks = last.content as Array<Record<string, unknown>>;
      // Tail is the final user message and carries NO cache_control — the
      // history breakpoint must sit on the last STORED message so the cached
      // prefix is not keyed to per-turn bytes.
      expect(last.role).toBe('user');
      expect(String(lastBlocks[0].text)).toContain('todos here');
      expect(lastBlocks[0].cache_control).toBeUndefined();
      const stored = params.messages[params.messages.length - 2];
      const storedBlocks = stored.content as Array<Record<string, unknown>>;
      expect(storedBlocks[storedBlocks.length - 1].cache_control).toEqual({ type: 'ephemeral' });
    });

    it('never exceeds the 4-breakpoint API limit (tools + system + history)', async () => {
      const params = await chatAndCapture(
        [
          { role: 'user', content: 'q1', id: '1', timestamp: FIXED_TIMESTAMP },
          { role: 'assistant', content: 'a1', id: '2', timestamp: FIXED_TIMESTAMP },
          { role: 'user', content: 'q2', id: '3', timestamp: FIXED_TIMESTAMP },
        ],
        {
          systemPromptSections: [
            { name: 'persona', text: 'persona', cacheable: true },
            { name: 'time', text: 'time', cacheable: false },
          ],
          tools: [
            { name: 'tool_a', description: 'a', inputSchema: { type: 'object', properties: {} } },
            { name: 'tool_b', description: 'b', inputSchema: { type: 'object', properties: {} } },
          ],
        },
      );
      const count = countBreakpoints(params);
      expect(count).toBeGreaterThanOrEqual(3); // tools + system + history all marked
      expect(count).toBeLessThanOrEqual(4);
    });
  });

  describe('extended thinking signature', () => {
    type Block = Record<string, unknown>;
    type CapturedMessages = Array<{ role: string; content: string | Block[] }>;

    async function captureMessages(messages: Parameters<ClaudeAdapter['chat']>[0]): Promise<CapturedMessages> {
      vi.useRealTimers();
      mockCreate.mockResolvedValue({
        async *[Symbol.asyncIterator]() {
          yield { type: 'message_stop' };
        },
      });
      const adapter = new ClaudeAdapter();
      await adapter.chat(
        messages,
        { apiKey: 'test-key', model: 'claude-sonnet-4-6', maxTokens: 4096, enableThinking: true },
        () => {},
      );
      return (mockCreate.mock.calls[0][0] as { messages: CapturedMessages }).messages;
    }

    it('emits the thinking text, then its signature, then the tool call, in stream order', async () => {
      vi.useRealTimers();
      mockCreate.mockResolvedValue({
        async *[Symbol.asyncIterator]() {
          yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } };
          yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me ' } };
          yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'check.' } };
          yield { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-abc' } };
          yield { type: 'content_block_stop', index: 0 };
          yield { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_time', input: {} } };
          yield { type: 'content_block_stop', index: 1 };
          yield { type: 'message_stop' };
        },
      });

      const events: Array<Record<string, unknown>> = [];
      const adapter = new ClaudeAdapter();
      await adapter.chat(
        [{ role: 'user', content: 'what time is it', id: '1', timestamp: FIXED_TIMESTAMP }],
        { apiKey: 'test-key', model: 'claude-sonnet-4-6', maxTokens: 4096, enableThinking: true },
        (event) => events.push(event as Record<string, unknown>),
      );

      const kinds = events.map((e) => e.type);
      expect(kinds).toEqual(['thinking', 'thinking_signature', 'tool_use', 'done']);
      expect(events[0]).toEqual({ type: 'thinking', thinking: 'Let me check.' });
      expect(events[1]).toEqual({ type: 'thinking_signature', signature: 'sig-abc' });
    });

    it('emits a redacted_thinking event carrying the opaque payload from the block start', async () => {
      vi.useRealTimers();
      mockCreate.mockResolvedValue({
        async *[Symbol.asyncIterator]() {
          yield { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'blob-1' } };
          yield { type: 'content_block_stop', index: 0 };
          yield { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } };
          yield { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ok' } };
          yield { type: 'content_block_stop', index: 1 };
          yield { type: 'message_stop' };
        },
      });

      const events: Array<Record<string, unknown>> = [];
      const adapter = new ClaudeAdapter();
      await adapter.chat(
        [{ role: 'user', content: 'hi', id: '1', timestamp: FIXED_TIMESTAMP }],
        { apiKey: 'test-key', model: 'claude-sonnet-4-6', maxTokens: 4096, enableThinking: true },
        (event) => events.push(event as Record<string, unknown>),
      );

      expect(events.map((e) => e.type)).toEqual(['redacted_thinking', 'text', 'done']);
      expect(events[0]).toEqual({ type: 'redacted_thinking', data: 'blob-1' });
    });

    it('emits the signature alone when the API withheld the thinking text', async () => {
      vi.useRealTimers();
      mockCreate.mockResolvedValue({
        async *[Symbol.asyncIterator]() {
          yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } };
          yield { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-only' } };
          yield { type: 'content_block_stop', index: 0 };
          yield { type: 'message_stop' };
        },
      });

      const events: Array<Record<string, unknown>> = [];
      const adapter = new ClaudeAdapter();
      await adapter.chat(
        [{ role: 'user', content: 'hi', id: '1', timestamp: FIXED_TIMESTAMP }],
        { apiKey: 'test-key', model: 'claude-sonnet-4-6', maxTokens: 4096, enableThinking: true },
        (event) => events.push(event as Record<string, unknown>),
      );

      expect(events.map((e) => e.type)).toEqual(['thinking_signature', 'done']);
    });

    it('replays a signed thinking block ahead of the tool_use block', async () => {
      const messages = await captureMessages([
        { role: 'user', content: 'what time is it', id: '1', timestamp: FIXED_TIMESTAMP },
        {
          role: 'assistant',
          content: '',
          id: '2',
          timestamp: FIXED_TIMESTAMP,
          thinking: 'Let me check.',
          thinkingSignature: 'sig-abc',
          toolCallsForContext: [{ name: 'get_time', input: {}, result: '12:00' }],
        },
      ]);

      const assistant = messages[1];
      expect(assistant.role).toBe('assistant');
      const blocks = assistant.content as Block[];
      expect(blocks[0]).toEqual({ type: 'thinking', thinking: 'Let me check.', signature: 'sig-abc' });
      expect(blocks[1]).toMatchObject({ type: 'tool_use', name: 'get_time' });
    });

    it('replays redacted blocks verbatim, before the signed thinking block', async () => {
      const messages = await captureMessages([
        { role: 'user', content: 'go', id: '1', timestamp: FIXED_TIMESTAMP },
        {
          role: 'assistant',
          content: '',
          id: '2',
          timestamp: FIXED_TIMESTAMP,
          thinking: 'visible part',
          thinkingSignature: 'sig-abc',
          redactedThinking: ['blob-1', 'blob-2'],
          toolCallsForContext: [{ name: 'get_time', input: {}, result: '12:00' }],
        },
      ]);

      const blocks = messages[1].content as Block[];
      expect(blocks.slice(0, 3)).toEqual([
        { type: 'redacted_thinking', data: 'blob-1' },
        { type: 'redacted_thinking', data: 'blob-2' },
        { type: 'thinking', thinking: 'visible part', signature: 'sig-abc' },
      ]);
      expect(blocks[3]).toMatchObject({ type: 'tool_use' });
    });

    it('replays a signature whose text was withheld as a thinking block with empty text', async () => {
      const messages = await captureMessages([
        { role: 'user', content: 'go', id: '1', timestamp: FIXED_TIMESTAMP },
        {
          role: 'assistant',
          content: '',
          id: '2',
          timestamp: FIXED_TIMESTAMP,
          thinkingSignature: 'sig-only',
          toolCallsForContext: [{ name: 'get_time', input: {}, result: '12:00' }],
        },
      ]);

      const blocks = messages[1].content as Block[];
      expect(blocks[0]).toEqual({ type: 'thinking', thinking: '', signature: 'sig-only' });
    });

    it('replays unsigned thinking (another model family, or an older record) as plain text and never as a thinking block', async () => {
      const messages = await captureMessages([
        { role: 'user', content: 'what time is it', id: '1', timestamp: FIXED_TIMESTAMP },
        {
          role: 'assistant',
          content: 'Checking now.',
          id: '2',
          timestamp: FIXED_TIMESTAMP,
          thinking: 'reasoning from a different model',
          toolCallsForContext: [{ name: 'get_time', input: {}, result: '12:00' }],
        },
      ]);

      const blocks = messages[1].content as Block[];
      expect(blocks.map((b) => b.type)).toEqual(['text', 'text', 'tool_use']);
      expect(blocks[0]).toEqual({ type: 'text', text: 'reasoning from a different model' });
      expect(blocks[1]).toEqual({ type: 'text', text: 'Checking now.' });
      expect(JSON.stringify(messages)).not.toContain('"signature"');
    });
  });
});
