import Anthropic from '@anthropic-ai/sdk';
import type { LLMAdapter, ChatOptions, ToolChoice } from './adapter';
import { LLMError, classifyError, buildToolParseError } from './adapter';
import { resolveModelProfile } from './modelProfile';
import { imageAcceptanceLimits } from './imagePolicy';
import { rejectedCapabilities } from './rejectionMemory';
import { ANTHROPIC_THINKING_BUDGET } from './model-data/thinkingControl';
import type { Message, StreamEvent, TokenUsage, ToolDefinition } from '../../types';
import { getTauriFetch } from './tauriFetch';
import { normalizeMessages } from './messageNormalizer';
import type { PreparedTurn, PreparedToolCall } from './messageNormalizer';
import {
  createHeartbeat,
  anySignal,
  localFirstResponseTimeoutError,
  DEFAULT_STREAM_HANG_TIMEOUT_MS as STREAM_HANG_TIMEOUT_MS,
  LOCAL_FIRST_RESPONSE_TIMEOUT_MS,
} from './heartbeat';
import { createLogger } from '../logging/logger';
import { createDefaultUsageRecorder } from './usageRecorder';

const logger = createLogger('claude');

function convertTools(tools: ToolDefinition[]): Anthropic.Tool[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
  }));
}

// Convert tool choice to Anthropic format
function convertToolChoice(choice: ToolChoice | undefined): Anthropic.MessageCreateParams['tool_choice'] {
  if (!choice) return undefined;
  switch (choice.type) {
    case 'auto':
      return { type: 'auto' };
    case 'any':
      return { type: 'any' };
    case 'tool':
      return { type: 'tool', name: choice.name };
  }
}

/**
 * Serialize a PreparedToolCall into an Anthropic tool_result content block.
 * Images are inlined as image content blocks (Anthropic supports images in tool_result).
 */
function serializeToolResult(tc: PreparedToolCall): Anthropic.ToolResultBlockParam {
  if (tc.resultImages.length > 0) {
    const contentBlocks: (Anthropic.TextBlockParam | Anthropic.ImageBlockParam)[] = [
      { type: 'text', text: tc.result },
      ...tc.resultImages.map((img) => ({
        type: 'image' as const,
        source: {
          type: 'base64' as const,
          media_type: img.mediaType,
          data: img.data,
        },
      })),
    ];
    return {
      type: 'tool_result',
      tool_use_id: tc.id,
      content: contentBlocks,
      ...(tc.isError ? { is_error: true } : {}),
    };
  }
  return {
    type: 'tool_result',
    tool_use_id: tc.id,
    content: tc.result,
    ...(tc.isError ? { is_error: true } : {}),
  };
}

/**
 * Serialize PreparedTurn[] into Anthropic MessageParam[].
 *
 * Thin serializer — all logic (orphan fix, ID gen, image extraction) is in normalizeMessages.
 */
function serializeForAnthropic(turns: PreparedTurn[]): Anthropic.MessageParam[] {
  const result: Anthropic.MessageParam[] = [];

  for (const turn of turns) {
    if (turn.kind === 'user') {
      const content: Anthropic.ContentBlockParam[] = turn.content.map((b) => {
        if (b.type === 'image') {
          return {
            type: 'image' as const,
            source: { type: 'base64' as const, media_type: b.mediaType, data: b.data },
          } as Anthropic.ContentBlockParam;
        }
        if (b.type === 'document') {
          return {
            type: 'document' as const,
            source: { type: 'base64' as const, media_type: b.mediaType, data: b.data },
          } as Anthropic.ContentBlockParam;
        }
        return { type: 'text' as const, text: b.text };
      });
      result.push({ role: 'user', content });
    } else {
      // Assistant turn
      const content: Anthropic.ContentBlockParam[] = [];

      // Thinking-type blocks lead the assistant content. A redacted block is
      // opaque and goes back verbatim; a readable block is only accepted
      // together with the signature the API issued for it. Thinking text that
      // carries no signature came from another model family or from a record
      // written before signatures were kept — it is replayed as plain text so
      // the model still sees that reasoning, and the API never sees an
      // unsigned thinking block.
      for (const data of turn.redactedThinking ?? []) {
        content.push({ type: 'redacted_thinking', data } as Anthropic.ContentBlockParam);
      }
      if (turn.thinkingSignature) {
        content.push({
          type: 'thinking',
          thinking: turn.thinking ?? '',
          signature: turn.thinkingSignature,
        } as Anthropic.ContentBlockParam);
      } else if (turn.thinking) {
        content.push({ type: 'text', text: turn.thinking });
      }
      if (turn.text) {
        content.push({ type: 'text', text: turn.text });
      }

      if (turn.toolCalls.length > 0) {
        // tool_use blocks go into the assistant message
        for (const tc of turn.toolCalls) {
          content.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.input,
          });
        }
        result.push({ role: 'assistant', content });

        // tool_result blocks go into the next user message
        // normalizeMessages guarantees every tool_use has a result
        const toolResultBlocks = turn.toolCalls.map(serializeToolResult);
        result.push({ role: 'user', content: toolResultBlocks });
      } else {
        result.push({ role: 'assistant', content: turn.text || '' });
      }
    }
  }

  return result;
}

/** Convert messages through normalize → serialize pipeline */
function convertMessages(
  messages: Message[],
  supportsVision: boolean,
  limits: { maxImageDimension: number; maxImageBytes: number },
): Anthropic.MessageParam[] {
  const turns = normalizeMessages(messages, { supportsVision, ...limits });
  return serializeForAnthropic(turns);
}

/** Block types that accept cache_control (thinking blocks do not). */
const CACHEABLE_BLOCK_TYPES = new Set(['text', 'tool_use', 'tool_result', 'image', 'document']);

/**
 * Mark the end of the conversation history as an incremental cache breakpoint.
 *
 * Anthropic caches the exact prefix up to each cache_control marker. The system
 * prompt and tools already carry markers, but without one on the messages the
 * whole history is re-billed at full input price every request. Placing a
 * marker on the last content block of the last message makes each request read
 * the previous request's history from cache and only pay full price for the
 * newly appended tail (Anthropic's documented multi-turn caching pattern).
 *
 * Budget: tools(1) + system(1) + this(1) = 3 of the 4 allowed breakpoints.
 * Consecutive agent-loop requests append only 2-4 blocks, well inside the
 * 20-block lookback window the API uses to find the previous cache entry.
 *
 * Mutates `messages` in place. Skips blocks that cannot carry cache_control
 * (thinking) and empty string contents (an empty text block would be rejected),
 * walking backward until an attachable block is found.
 */
function addIncrementalCacheBreakpoint(messages: Anthropic.MessageParam[]): void {
  for (let m = messages.length - 1; m >= 0; m--) {
    const msg = messages[m];
    // Normalize string content to block form first so a single walk handles
    // both shapes (empty strings stay as-is — an empty text block would be
    // rejected by the API, and there is nothing to attach to anyway).
    if (typeof msg.content === 'string') {
      if (msg.content.length === 0) continue;
      msg.content = [{ type: 'text', text: msg.content }];
    }
    for (let b = msg.content.length - 1; b >= 0; b--) {
      const block = msg.content[b] as unknown as Record<string, unknown>;
      if (!CACHEABLE_BLOCK_TYPES.has(block.type as string)) continue;
      if (block.type === 'text' && !(block.text as string)) continue;
      block.cache_control = { type: 'ephemeral' };
      return;
    }
  }
}

export class ClaudeAdapter implements LLMAdapter {
  async chat(
    messages: Message[],
    options: ChatOptions,
    onEvent: (event: StreamEvent) => void
  ): Promise<void> {
    const fetchFn = await getTauriFetch({ localServer: options.localServer === true });
    // 用量采集在 provider 边界，尝试身份在 fetch 层铸造：SDK 自己的重试会再走一次
    // fetch，它在账本里单独占一条尝试（任务书 U02）。
    const recorder = createDefaultUsageRecorder({
      protocol: 'anthropic',
      requestedModel: options.model,
      accounting: options.accounting,
    });
    const countingFetch: typeof fetchFn = (...args) => {
      recorder.beginAttempt();
      return fetchFn(...args);
    };
    const clientOptions: Record<string, unknown> = {
      apiKey: options.apiKey,
      dangerouslyAllowBrowser: true,
      fetch: countingFetch,
    };
    if (options.baseUrl) {
      clientOptions.baseURL = options.baseUrl;
    }
    const client = new Anthropic(clientOptions as ConstructorParameters<typeof Anthropic>[0]);

    // Capabilities this model rejected in the session (this process's memory
    // plus the caller's copy) switch their fields off in the profile.
    const overrides = new Set([
      ...rejectedCapabilities(options.accounting?.providerInstanceId, options.model),
      ...(options.capabilityOverrides ?? []),
    ]);
    const profile = resolveModelProfile({
      modelId: options.model,
      declared: options.declaredCapabilities,
      baseUrl: options.baseUrl,
      overrides,
    });

    const convertedMessages = convertMessages(
      messages, !overrides.has('image_block'), imageAcceptanceLimits(options.model),
    );
    addIncrementalCacheBreakpoint(convertedMessages);
    // The volatile context tail goes AFTER the breakpoint: the cached prefix
    // ends at the last stored message, and this per-turn block is the only
    // uncached remainder. (Consecutive user messages are valid — the API
    // combines them into one turn.)
    if (options.volatileContextTail) {
      convertedMessages.push({
        role: 'user',
        content: [{ type: 'text', text: options.volatileContextTail }],
      });
    }
    const params: Anthropic.MessageCreateParams = {
      model: options.model,
      max_tokens: options.maxTokens ?? 4096,
      messages: convertedMessages,
      stream: true,
    };

    // System prompt with per-section cache control
    if (options.systemPromptSections && options.systemPromptSections.length > 0) {
      // Use structured sections: cacheable sections get cache_control for prompt caching
      const systemBlocks: Anthropic.TextBlockParam[] = [];
      // Find the last cacheable section to place cache_control on it
      // (Anthropic caches everything up to the last cache_control marker)
      let lastCacheableIdx = -1;
      for (let i = options.systemPromptSections.length - 1; i >= 0; i--) {
        if (options.systemPromptSections[i].cacheable) {
          lastCacheableIdx = i;
          break;
        }
      }

      for (let i = 0; i < options.systemPromptSections.length; i++) {
        const section = options.systemPromptSections[i];
        const block: Anthropic.TextBlockParam = { type: 'text', text: section.text };
        // Place cache_control on the last cacheable section — Anthropic caches
        // the prefix up to this point, so all prior cacheable sections are cached too
        if (i === lastCacheableIdx) {
          (block as unknown as Record<string, unknown>).cache_control = { type: 'ephemeral' };
        }
        systemBlocks.push(block);
      }
      params.system = systemBlocks;
    } else if (options.systemPrompt) {
      // Fallback: single block with cache control (backward compatible)
      params.system = [
        {
          type: 'text',
          text: options.systemPrompt,
          cache_control: { type: 'ephemeral' },
        } as Anthropic.TextBlockParam,
      ];
    }

    // Tools configuration
    if (options.tools && options.tools.length > 0) {
      params.tools = convertTools(options.tools);
      // Tool choice
      const toolChoice = convertToolChoice(options.toolChoice);
      if (toolChoice) {
        params.tool_choice = toolChoice;
      }
    }

    // Inject built-in web search if configured (Anthropic format)
    // Note: Anthropic built-in tools (e.g. web_search_20250305) have a different shape than
    // user-defined Anthropic.Tool — they lack input_schema. The double cast is intentional.
    if (options.builtinWebSearch) {
      const method = options.builtinWebSearch;
      if (method.type === 'tool') {
        const existingTools = params.tools ?? [];
        params.tools = [...existingTools, method.toolSpec as unknown as Anthropic.Tool];
      }
    }

    // Cache breakpoint on the LAST tool — placed after the web-search
    // injection above so the marker actually sits on the final entry of the
    // tools array (tools render first in the cached prefix).
    if (params.tools && params.tools.length > 0) {
      (params.tools[params.tools.length - 1] as unknown as Record<string, unknown>).cache_control = { type: 'ephemeral' };
    }

    // Thinking. The model profile says how this model is steered (`thinkingControl`): the older
    // Claude models take `enabled` + `budget_tokens`, the newer ones `adaptive` with the depth in
    // `output_config.effort` (they answer a budget with a 400). Off is the field the model accepts
    // for it: `disabled`, `between_tools`, or no field where it does not think unasked, and none at
    // all on a model that cannot be turned off. Everything is withheld once the endpoint rejected
    // the thinking field (profile.wire.stripReasoningParams through the rejection memory).
    const { thinkingControl: control } = profile.wire;
    const adaptive = control.kind === 'anthropic-adaptive';
    // The user's pick applies to the Anthropic controls only; another control's pick is another wire's.
    const effort = control.kind === 'anthropic-budget' || adaptive ? profile.wire.thinkingEffort : null;
    const thinkingOn = options.enableThinking === true && effort !== 'off';
    const thinkingOff = options.enableThinking === false || effort === 'off';
    const mutable = params as unknown as Record<string, unknown>;
    if (profile.wire.stripReasoningParams) {
      if (options.temperature !== undefined) params.temperature = options.temperature;
    } else if (thinkingOn) {
      // Anthropic API requires temperature=1 when extended thinking is enabled
      params.temperature = 1;
      if (adaptive) {
        mutable.thinking = { type: 'adaptive' };
        if (effort) mutable.output_config = { effort };
      } else {
        // A caller that left the budget out gets the one the user's effort names, else 10k.
        mutable.thinking = {
          type: 'enabled',
          budget_tokens: options.thinkingBudget
            ?? (effort ? ANTHROPIC_THINKING_BUDGET[effort] : undefined)
            ?? 10000,
        };
      }
    } else {
      if (thinkingOff && adaptive && (control.off === 'disabled' || control.off === 'between_tools')) {
        mutable.thinking = { type: control.off };
      }
      if (options.temperature !== undefined) params.temperature = options.temperature;
    }

    if (options.topP !== undefined) {
      params.top_p = options.topP;
    }

    if (options.stopSequences && options.stopSequences.length > 0) {
      params.stop_sequences = options.stopSequences;
    }

    if (options.metadata?.userId) {
      params.metadata = { user_id: options.metadata.userId };
    }

    // Stream-level abort controller. The idle heartbeat emits events but cannot
    // make the SDK's `for await` (or the initial create()) return — chat() would
    // stay pending and the awaiting agent/subagent loop would hang forever.
    // Aborting this controller cancels the SDK request so the await unwinds.
    // Merge the caller's signal via AbortSignal.any so user cancels still apply.
    const streamAbort = new AbortController();
    const effectiveSignal = options.signal
      ? anySignal([options.signal, streamAbort.signal])
      : streamAbort.signal;
    const streamOptions = { signal: effectiveSignal };
    let hangTimedOut = false;

    let currentToolId = '';
    let currentToolName = '';
    let currentToolInput = '';
    let currentThinking = '';
    let currentThinkingSignature = '';
    let isInThinkingBlock = false;

    /**
     * 本次流里已经见过的用量，按 Anthropic 的累计快照语义维护。
     *
     * `message_start` 带输入与缓存读写，`message_delta` 只带输出总数。结束事件
     * 必须把两者合起来交出去：只交 `message_delta` 那一份，缓存读写就会归零，
     * 而 `input_tokens` 缺失又会被补成 0——用户看到的缓存命中率因此恒为零。
     */
    let streamUsage: TokenUsage | undefined;

    // Idle timeout: if no data received within the window, treat as network hang
    // and abort so the pending stream rejects (emitting events alone left it hung).
    const heartbeat = createHeartbeat(STREAM_HANG_TIMEOUT_MS, () => {
      hangTimedOut = true;
      streamAbort.abort();
    });

    // Connect/header-phase timeout: the heartbeat is only reset once create()
    // resolves, so a server that never returns headers would hang create()
    // unbounded. Abort once the ceiling is hit.
    // 本地服务（地址在本机、按 Anthropic 格式的自定义服务商）：从发出请求到第一个事件
    // 算一个整体，最多等 10 分钟，超时不重试；云端保持 create() 返回前 180 秒。
    const localServer = options.localServer === true;
    let firstResponseTimedOut = false;
    const connectTimer = setTimeout(() => {
      if (localServer) firstResponseTimedOut = true;
      else hangTimedOut = true;
      streamAbort.abort();
    }, localServer ? LOCAL_FIRST_RESPONSE_TIMEOUT_MS : STREAM_HANG_TIMEOUT_MS);

    try {
      const stream = await client.messages.create(params, streamOptions);
      if (!localServer) {
        clearTimeout(connectTimer);
        heartbeat.reset();
      }

      let eventSeen = false;
      for await (const event of stream as AsyncIterable<Anthropic.MessageStreamEvent>) {
        if (!eventSeen) {
          eventSeen = true;
          clearTimeout(connectTimer);
        }
        heartbeat.reset();

        // Check for cancellation
        if (options.signal?.aborted) {
          heartbeat.clear();
          recorder.settle('cancelled');
          onEvent({ type: 'done', stopReason: 'cancelled' });
          return;
        }

        switch (event.type) {
          case 'message_start':
            if (event.message.model) recorder.noteServedModel(event.message.model);
            // Emit initial usage if available (including cache info)
            if (event.message.usage) {
              const usage = event.message.usage as unknown as Record<string, number>;
              // 流内累计快照：输入与缓存三项在这里，输出还只是个起始值。
              recorder.observeUsage(usage, 'partial');
              streamUsage = {
                inputTokens: usage.input_tokens ?? 0,
                outputTokens: usage.output_tokens ?? 0,
                cacheCreationInputTokens: usage.cache_creation_input_tokens,
                cacheReadInputTokens: usage.cache_read_input_tokens,
              };
              onEvent({ type: 'usage', usage: streamUsage });
            }
            break;

          case 'content_block_start':
            if (event.content_block.type === 'tool_use') {
              currentToolId = event.content_block.id;
              currentToolName = event.content_block.name;
              currentToolInput = '';
            } else if (event.content_block.type === 'thinking') {
              isInThinkingBlock = true;
              currentThinking = '';
              currentThinkingSignature = '';
            } else if (event.content_block.type === 'redacted_thinking') {
              // The whole payload arrives on the start event; no deltas follow.
              onEvent({ type: 'redacted_thinking', data: event.content_block.data });
            }
            break;

          case 'content_block_delta':
            if (event.delta.type === 'text_delta') {
              onEvent({ type: 'text', text: event.delta.text });
            } else if (event.delta.type === 'input_json_delta') {
              currentToolInput += event.delta.partial_json;
            } else if (event.delta.type === 'thinking_delta') {
              currentThinking += (event.delta as { thinking: string }).thinking;
            } else if (event.delta.type === 'signature_delta') {
              currentThinkingSignature += (event.delta as { signature: string }).signature;
            }
            break;

          case 'content_block_stop':
            if (currentToolName) {
              let input: Record<string, unknown> = {};
              try {
                // A no-argument tool call streams no input_json_delta, leaving
                // currentToolInput empty — treat as {} (mirrors the OpenAI path's
                // safeParseToolArgs), don't let JSON.parse('') throw into a
                // spurious _parse_error + disk log.
                input = currentToolInput.trim() ? JSON.parse(currentToolInput) : {};
              } catch {
                input = buildToolParseError(
                  currentToolInput,
                  { source: 'claude/content_block_stop', tool: currentToolName },
                  logger,
                );
              }
              onEvent({
                type: 'tool_use',
                id: currentToolId,
                name: currentToolName,
                input,
              });
              currentToolName = '';
              currentToolId = '';
              currentToolInput = '';
            }
            if (isInThinkingBlock) {
              if (currentThinking) {
                onEvent({ type: 'thinking', thinking: currentThinking });
              }
              // The signature stands on its own: a block whose text the API
              // withheld still has to be replayed with it in a tool loop.
              if (currentThinkingSignature) {
                onEvent({ type: 'thinking_signature', signature: currentThinkingSignature });
              }
              isInThinkingBlock = false;
              currentThinking = '';
              currentThinkingSignature = '';
            }
            break;

          case 'message_stop':
            break;

          case 'message_delta':
            if ('stop_reason' in event.delta) {
              heartbeat.clear();
              if (event.usage) {
                const wire = event.usage as unknown as Record<string, number>;
                recorder.observeUsage(wire, 'final');
                // 结束事件只报它自己带的那几项，其余沿用流内已经拿到的值。
                streamUsage = {
                  inputTokens: wire.input_tokens ?? streamUsage?.inputTokens ?? 0,
                  outputTokens: wire.output_tokens ?? streamUsage?.outputTokens ?? 0,
                  cacheCreationInputTokens:
                    wire.cache_creation_input_tokens ?? streamUsage?.cacheCreationInputTokens,
                  cacheReadInputTokens:
                    wire.cache_read_input_tokens ?? streamUsage?.cacheReadInputTokens,
                };
              }
              recorder.settle('succeeded');
              onEvent({
                type: 'done',
                stopReason: event.delta.stop_reason ?? 'end_turn',
                usage: streamUsage,
              });
              return;
            }
            break;
        }
      }

      // Fallback: stream ended without message_delta stop_reason (e.g. connection dropped)
      heartbeat.clear();
      // 连接中途断了：流内累计值已经拿到一部分，但没有最终结算证据。
      recorder.settle('interrupted');
      onEvent({ type: 'done', stopReason: 'end_turn', usage: streamUsage });
    } catch (err) {
      heartbeat.clear();
      clearTimeout(connectTimer);
      if (firstResponseTimedOut) {
        recorder.settle('interrupted');
        throw localFirstResponseTimeoutError();
      }
      // Hang-timeout abort surfaces as an AbortError too, but must be retryable —
      // distinguish it from a genuine user cancel (which leaves options.signal aborted).
      if (hangTimedOut) {
        recorder.settle('interrupted');
        throw new LLMError(`连接空闲超时：${STREAM_HANG_TIMEOUT_MS / 1000} 秒未收到任何数据`, 'network_error', { retryable: true });
      }
      // Handle abort errors gracefully
      if (err instanceof Error && err.name === 'AbortError') {
        recorder.settle('cancelled');
        onEvent({ type: 'done', stopReason: 'cancelled' });
        return;
      }
      recorder.settle('failed');
      // Already classified
      if (err instanceof LLMError) throw err;
      // Classify Anthropic SDK errors
      if (err instanceof Anthropic.APIError) {
        throw classifyError(err.status, err.message, [options.apiKey]);
      }
      // Network errors
      if (err instanceof TypeError && err.message.includes('fetch')) {
        throw new LLMError(err.message, 'network_error', { retryable: true, retryAfterMs: 2000 });
      }
      throw err;
    } finally {
      // 本地服务的首次回答计时持续到第一个事件；流没有事件就结束时在这里收掉
      clearTimeout(connectTimer);
      // 兜底：走到这里还没结清，说明是上面几支没覆盖到的退出路径。
      // 结清是幂等的，已经有结果的尝试不会被改写。
      recorder.settle('interrupted');
    }
  }
}
