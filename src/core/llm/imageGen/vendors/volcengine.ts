import type { ImageGenRequestBody, ImageGenRequestParams } from '../types';
import { isSeedream5ProOrFlash, normalizeSeedreamSize } from '../sizePolicy';
import { parseOpenAIResponse as parseVolcengineResponse } from './openai';

export { parseVolcengineResponse };

/** Reference images one request may carry: 10 for Seedream 5.0 pro/flash, 14
 *  for 5.0 lite / 4.5 / 4.0 (Ark image-generation API doc, 2026-10-14). */
export function volcengineMaxReferenceImages(model: string | undefined): number {
  return isSeedream5ProOrFlash(model) ? 10 : 14;
}

/**
 * Ark error codes `generate_image` explains to the user (Ark error-code doc).
 * `SetLimitExceeded` is one code for two caps, told apart only by its message: the usage cap of a
 * model (or 安心体验 mode) and the usage cap of one inference endpoint. `limit` is the code with
 * no message to tell which.
 */
export type VolcengineErrorKind =
  | 'limit'
  | 'limitModel'
  | 'limitEndpoint'
  | 'notOpen'
  | 'overdue'
  | 'sensitive'
  | 'badKey';

/**
 * Classify an Ark error body (`{"error":{"code":"SetLimitExceeded",…}}`) into the
 * cases a person can fix in the Ark console: a usage cap (of the model or of one
 * endpoint) or 安心体验 mode (SetLimitExceeded), a model that was never activated
 * (ModelNotOpen), an overdue account, content moderation of the input text or
 * image, and a missing or wrong API key. Anything else returns undefined and the
 * raw error stands on its own.
 */
export function classifyVolcengineError(body: string): VolcengineErrorKind | undefined {
  let code = '';
  let message = '';
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown; message?: unknown } };
    if (typeof parsed?.error?.code === 'string') code = parsed.error.code;
    if (typeof parsed?.error?.message === 'string') message = parsed.error.message;
  } catch (err) {
    // JSON.parse throws SyntaxError for a body that is not JSON: scan the text instead.
    if (!(err instanceof SyntaxError)) throw err;
  }
  const text = code || body;
  if (/SetLimitExceeded/.test(text)) {
    // "...reached the set usage limit for the [<id>] model|endpoint, and the ... service has been paused."
    const scope = /usage limit for the (?:\[[^\]]*\]\s*)?(endpoint|model)\b/i.exec(message || body)?.[1];
    if (scope === undefined) return 'limit';
    return scope.toLowerCase() === 'endpoint' ? 'limitEndpoint' : 'limitModel';
  }
  if (/ModelNotOpen/.test(text)) return 'notOpen';
  if (/AccountOverdue/.test(text)) return 'overdue';
  if (/SensitiveContent|InputTextRiskDetection/.test(text)) return 'sensitive';
  if (/AuthenticationError|InvalidApiKey|InvalidAPIKey/i.test(text)) return 'badKey';
  return undefined;
}

/**
 * Volcengine Ark (Seedream) — request shape is highly compatible with
 * OpenAI's (design doc §5), so this only differs from the default path in
 * the size contract (`normalizeSeedreamSize`, which depends on the model).
 * `watermark` is a vendor extra (design doc §5): the API stamps an "AI
 * generated" mark into the picture unless it is sent as false. It is always
 * sent, from Settings → Image Generation (on by default, the API's own
 * default). `generate_image`'s inputSchema has no surface for it, so the model
 * cannot change it per call.
 */
export function buildVolcengineRequest(params: ImageGenRequestParams): ImageGenRequestBody {
  const { model, prompt, size, referenceImages, watermark = true } = params;
  const body: ImageGenRequestBody = { model, prompt, n: 1, response_format: 'b64_json', watermark };

  if (size) {
    body.size = normalizeSeedreamSize(size, model);
  }

  // `image` takes one string or an array (up to 10 or 14 entries, see
  // `volcengineMaxReferenceImages`), referred to as 图1/图2… in array order. A
  // lone image is sent as a plain string to match the docs' single-image
  // example. `sequential_image_generation` is deliberately never sent:
  // Seedream 5.0 Flash/Pro reject the field even when set to "disabled".
  if (referenceImages?.length) {
    body.image = referenceImages.length === 1 ? referenceImages[0] : referenceImages;
  }

  return body;
}
