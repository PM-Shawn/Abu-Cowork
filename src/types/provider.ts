// ============================================================
// ABU — Provider & Model Type Definitions (V2)
// ============================================================

import type { ApiFormat, ProviderCapabilities } from './index';
import type { WebSearchProviderType } from '../core/search/providers';

/**
 * Provider source.
 *
 * `managed` marks a provider whose endpoint, credential and model list are
 * supplied at runtime by an external system rather than by the user. The host
 * does not know which system that is; it only knows the entry is read-only and
 * must never reach the persistence layer.
 */
export type ProviderSource = 'builtin' | 'custom' | 'managed';

/** Provider connection status */
export type ProviderStatus = 'unchecked' | 'checking' | 'verified' | 'failed';

/** Model capability tags */
export type ModelCapability = 'vision' | 'tool_use' | 'web_search' | 'image_gen' | 'thinking' | 'long_context';

/**
 * How hard a model should think, chosen per model by the user (设置 → 思考强度).
 * Unset keeps Abu's built-in behaviour for the model. `off` switches thinking off
 * where the endpoint allows it, `max` is the deepest level the endpoint offers.
 */
export type ThinkingEffort = 'off' | 'low' | 'high' | 'max';

/**
 * Per-model subset of DeclaredCapabilities — the fields that genuinely vary per model
 * on the same endpoint. Endpoint/protocol-level fields (useRawUrl / thinkingFormat /
 * maxTokensField / requiresToolResultName) stay on ProviderInstance.declaredCapabilities.
 */
export interface ModelDeclaredCapabilities {
  supportsTools?: boolean;
  supportsImages?: boolean;
  supportsReasoning?: boolean;
  supportedEfforts?: Array<'low' | 'medium' | 'high'>;
  /** The user's thinking-effort pick for this model; unset = Abu's default. */
  thinkingEffort?: ThinkingEffort;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  parallelToolCalls?: boolean;
}

/** Unified model definition */
export interface ModelInfo {
  id: string;
  label: string;
  capabilities?: ModelCapability[];
  contextWindow?: number;
  isCustom?: boolean;
  declaredCapabilities?: ModelDeclaredCapabilities;
}

/**
 * 用户对自定义/本地端点显式声明的能力。仅 source==='custom' 或本地(ollama/lmstudio)
 * provider 上出现；builtin 为 undefined → 回退 modelCapabilities.ts 自动探测(非破坏)。
 */
export interface DeclaredCapabilities {
  supportsTools?: boolean;
  supportsImages?: boolean;
  supportsReasoning?: boolean;
  supportedEfforts?: Array<'low' | 'medium' | 'high'>;
  /** The user's thinking-effort pick; unset = Abu's default. */
  thinkingEffort?: ThinkingEffort;
  /** 自定义协议：接口地址原样使用，跳过 /chat/completions 归一化 */
  useRawUrl?: boolean;
  /** Max input/context tokens for this endpoint; blank → provider default. */
  maxInputTokens?: number;
  /** Max output tokens (request max_tokens); blank → provider default. */
  maxOutputTokens?: number;
  /** How this provider expects the "reasoning/thinking" toggle to be shaped in the request body.
   *  Auto-derived from host when omitted; set explicitly to override
   *  (e.g. self-hosted qwen via vLLM needs 'qwen-chat-template'). */
  thinkingFormat?: 'openai' | 'deepseek' | 'qwen' | 'qwen-chat-template' | 'zai' | 'together' | 'openrouter' | 'kimi';
  /** Which field name this provider uses for the output-token cap. Auto-derived when omitted. */
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  /** When true, tool-result (role:tool) messages must carry a `name` field mirroring the tool_call function name. */
  requiresToolResultName?: boolean;
  /** Whether earlier assistant turns carry `reasoning_content` on replay. Family default when omitted. */
  reasoningReplay?: 'none' | 'reasoning_content' | 'reasoning_content-or-empty';
  /** Tool-schema cleanup the endpoint needs. Family default when omitted. */
  toolSchemaDialect?: 'standard' | 'gemini' | 'deepseek';
  /** Whether `temperature` is forwarded. Family default when omitted. */
  sendTemperature?: boolean;
  /** Whether `prompt_cache_key` is sent. Derived from the host when omitted. */
  promptCacheKey?: boolean;
  /** Whether the model may receive several tool calls in one turn. Family default when omitted. */
  parallelToolCalls?: boolean;
}

/** Unified Provider instance (builtin and custom share the same structure) */
export interface ProviderInstance {
  id: string;
  source: ProviderSource;
  name: string;
  enabled: boolean;
  apiFormat: ApiFormat;
  baseUrl: string;
  apiKey: string;
  models: ModelInfo[];
  defaultModelId?: string;
  capabilities?: ProviderCapabilities;
  status: ProviderStatus;
  statusMessage?: string;
  statusLatency?: number;
  lastChecked?: number;
  sortOrder: number;
  /**
   * True once the user has explicitly added/configured this provider via
   * AddProviderModal. Decouples "should appear in the list" from
   * `enabled`/`apiKey` — so toggling off a provider (or clearing its key
   * via the danger zone) does not make it vanish from the UI, which users
   * read as accidental deletion. Only flipped back to false when the user
   * explicitly clicks the trash-can delete action.
   */
  userAdded?: boolean;
  declaredCapabilities?: DeclaredCapabilities;
}

/**
 * What an external system supplies when it registers a managed provider.
 * Everything else on `ProviderInstance` is derived by the store.
 */
export interface ManagedProviderInput {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  models: ModelInfo[];
}

/** Currently active model selection */
export interface ActiveModel {
  providerId: string;
  modelId: string;
}

/** Auxiliary capability service configuration */
export interface AuxiliaryServices {
  webSearch?: {
    provider: WebSearchProviderType;
    apiKey: string;
    baseUrl: string;
  };
  imageGen?: {
    baseUrl: string;
    apiKey: string;
    model: string;
  };
}

/**
 * Image-generation backend vendor — explicit selection (not baseUrl-host
 * heuristics) drives per-vendor request/response mapper choice in P3.
 */
export type ImageGenVendor = 'openai' | 'volcengine' | 'siliconflow' | 'zhipu' | 'custom';

/**
 * A single configured image-generation backend: its own URL/key/model,
 * fully decoupled from chat providers (design doc §3.1, "C-a"). A backend's
 * endpoint may live on a different base path than any chat provider (e.g.
 * Volcengine Agent Plan's `/api/plan/v3/images/generations` vs the chat
 * endpoint `/api/coding/v3`), so it cannot be derived from provider config.
 */
export interface ImageGenBackend {
  id: string;
  name: string;
  vendor: ImageGenVendor;
  baseUrl: string;
  apiKey: string;
  model: string;
}

/** Independent image-generation configuration — replaces the single-form
 *  `AuxiliaryServices.imageGen` with a list of user-managed backends. */
export interface ImageGenerationSettings {
  backends: ImageGenBackend[];
  /** Which backend `generate_image` uses by default. Falls back to
   *  `backends[0]` when unset or when it points at a removed backend. */
  defaultId?: string;
  /** Stamp the vendor's "AI generated" mark into pictures (Volcengine Seedream).
   *  On unless explicitly false; see the labelling rules for AI-generated content. */
  watermark?: boolean;
}

/** Provider usage guide */
export interface ProviderGuide {
  steps: string[];
  url: string;
  urlLabel: string;
}
