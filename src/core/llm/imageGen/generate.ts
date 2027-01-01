import type { ImageGenBackend, ImageGenVendor } from '@/types/provider';
import { isRemoteReference } from '@/core/tools/referenceImages';
import { uint8ArrayToBase64 } from '@/utils/base64';
import { normalizeImageGenerationsUrl } from '../urlUtils';
import {
  buildImageRequest, classifyVolcengineError, isVolcengineChatEndpoint, parseImageResponse, resolveImageVendor,
  volcengineMaxReferenceImages, type VolcengineErrorKind,
} from './index';

// Seedream allows 30 MB per reference image, but a local file goes out as
// base64, which inflates it by a third, so cap the file well below that to keep
// the request body reasonable. The count limit depends on the model
// (volcengineMaxReferenceImages).
const MAX_REFERENCE_IMAGE_BYTES = 20 * 1024 * 1024;

/** What a refused request says about the setting or the account to fix. */
export type ImageServiceHint = VolcengineErrorKind | 'chatEndpoint' | 'checkBackend';

/** Why no picture was made. `describeImageFailure` words it for the reader. */
export type ImageGenFailure =
  | { kind: 'noBackend' }
  | { kind: 'referencesUnsupported'; vendor: ImageGenVendor }
  | { kind: 'tooManyReferences'; max: number; count: number }
  | { kind: 'referenceUnreadable'; path: string; error: string }
  | { kind: 'referenceTooLarge'; path: string; sizeMb: string; maxMb: number }
  | { kind: 'referenceType'; path: string }
  | { kind: 'refused'; status: number; text: string; model: string; hint?: ImageServiceHint }
  | { kind: 'download'; status: number }
  | { kind: 'noImageData' };

export type ImageGenOutcome =
  | { bytes: Uint8Array; revisedPrompt?: string; references: number }
  | { failure: ImageGenFailure };

export interface ImageGenJob {
  backend: ImageGenBackend | null;
  prompt: string;
  size?: string;
  style: string;
  watermark: boolean;
  /** Paths, http(s) URLs or data URIs, in the order the prompt refers to them. */
  references: readonly string[];
}

export interface ImageGenHost {
  readFile(path: string): Promise<Uint8Array>;
  fetch(url: string, init?: { method: 'POST'; headers: Record<string, string>; body: string }):
    Promise<Pick<Response, 'ok' | 'status' | 'text' | 'json' | 'arrayBuffer'>>;
  /** Runs one read or request within the lifetime of the tool call. */
  stage<T>(operation: () => Promise<T>): Promise<T>;
}

/** A file's extension says what it was named, not what it is: only its bytes decide. */
export function sniffImageMime(bytes: Uint8Array): string | null {
  const at = (offset: number, ...expected: number[]) => expected.every((byte, i) => bytes[offset + i] === byte);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif'; // "GIF8"
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp'; // "RIFF"....."WEBP"
  // "BM", then the file size, then four reserved zero bytes: two letters alone would also match a text file.
  if (at(0, 0x42, 0x4d) && at(6, 0, 0, 0, 0)) return 'image/bmp';
  if (at(0, 0x49, 0x49, 0x2a, 0x00) || at(0, 0x4d, 0x4d, 0x00, 0x2a)) return 'image/tiff';
  // ISO base media: "ftyp" at byte 4, the brand right after it.
  if (at(4, 0x66, 0x74, 0x79, 0x70)) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (brand === 'heic' || brand === 'heix') return 'image/heic';
    if (brand === 'mif1' || brand === 'heif') return 'image/heif';
  }
  return null;
}

/**
 * Turn the model's reference entries into what the backend accepts: URLs and
 * data URIs pass through, files are read and inlined as data URIs.
 */
async function encodeReferenceImages(entries: readonly string[], host: ImageGenHost): Promise<{ images: string[] } | { failure: ImageGenFailure }> {
  const images: string[] = [];
  for (const entry of entries) {
    if (isRemoteReference(entry)) {
      images.push(entry);
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = await host.stage(() => host.readFile(entry));
    } catch (err) {
      return { failure: { kind: 'referenceUnreadable', path: entry, error: err instanceof Error ? err.message : String(err) } };
    }
    if (bytes.byteLength > MAX_REFERENCE_IMAGE_BYTES) {
      return { failure: {
        kind: 'referenceTooLarge', path: entry,
        sizeMb: (bytes.byteLength / 1024 / 1024).toFixed(1), maxMb: MAX_REFERENCE_IMAGE_BYTES / 1024 / 1024,
      } };
    }
    const mime = sniffImageMime(bytes);
    if (!mime) return { failure: { kind: 'referenceType', path: entry } };
    images.push(`data:${mime};base64,${uint8ArrayToBase64(bytes)}`);
  }
  return { images };
}

/**
 * Misconfiguration hints: a chat endpoint (or wrong model) yields a bare "404 " with an
 * empty body, which says nothing about the setting to fix. The V41-migrated Volcengine chat
 * endpoint is detected explicitly; Ark names what is wrong in its own error code; other
 * 404/401s get the generic "check baseUrl/model/key" nudge.
 */
function hintFor(backend: ImageGenBackend, status: number, text: string): ImageServiceHint | undefined {
  if (isVolcengineChatEndpoint(backend.baseUrl, backend.vendor)) return 'chatEndpoint';
  const ark = resolveImageVendor(backend.baseUrl, backend.vendor) === 'volcengine' ? classifyVolcengineError(text) : undefined;
  return ark ?? (status === 404 || status === 401 ? 'checkBackend' : undefined);
}

/** A request the image service answered with an error status. */
export function refusedByService(backend: ImageGenBackend, status: number, text: string): ImageGenFailure {
  const hint = hintFor(backend, status, text);
  return { kind: 'refused', status, text, model: backend.model, ...(hint && { hint }) };
}

/**
 * One picture from the image service: checks and encodes the reference images, sends the one
 * paid request and reads the picture out of the answer. Nothing is sent before every check
 * has passed.
 */
export async function generateImage(job: ImageGenJob, host: ImageGenHost): Promise<ImageGenOutcome> {
  const { backend, prompt, size, style, watermark, references } = job;
  if (!backend) return { failure: { kind: 'noBackend' } };

  // Trust the backend's own stored vendor when the user (or a migration
  // that could infer it) has set one; otherwise fall back to baseUrl-host
  // inference. See vendorResolve.ts.
  const vendor = resolveImageVendor(backend.baseUrl, backend.vendor);

  // Only the Volcengine mapper puts reference images on the wire; the other
  // vendors would silently drop them and return an unrelated picture, so
  // refuse before reading any file or calling the API.
  let referenceImages: string[] = [];
  if (references.length > 0) {
    if (vendor !== 'volcengine') return { failure: { kind: 'referencesUnsupported', vendor } };
    const max = volcengineMaxReferenceImages(backend.model);
    if (references.length > max) return { failure: { kind: 'tooManyReferences', max, count: references.length } };
    const encoded = await encodeReferenceImages(references, host);
    if ('failure' in encoded) return encoded;
    referenceImages = encoded.images;
  }

  // Users paste EITHER the bare base (`.../api/v3`) OR the full endpoint
  // (`.../api/v3/images/generations`, exactly as Volcengine's docs present it);
  // normalizeImageGenerationsUrl resolves both to the same address.
  const response = await host.stage(() => host.fetch(normalizeImageGenerationsUrl(backend.baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${backend.apiKey}` },
    body: JSON.stringify(buildImageRequest(vendor, { model: backend.model, prompt, size, style, referenceImages, watermark })),
  }));
  if (!response.ok) {
    return { failure: refusedByService(backend, response.status, await host.stage(() => response.text())) };
  }

  const parsed = parseImageResponse(vendor, await host.stage(() => response.json()));
  const made = { references: referenceImages.length, ...(parsed.revisedPrompt && { revisedPrompt: parsed.revisedPrompt }) };
  // Decode with atob(), never fetch(`data:...`): the app's CSP lists `data:` under
  // img-src/font-src but not connect-src, which governs a fetch() of a data: URL, so the
  // packaged build blocks it.
  if (parsed.b64) {
    const bin = atob(parsed.b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { bytes, ...made };
  }
  if (!parsed.url) return { failure: { kind: 'noImageData' } };
  const { url } = parsed;
  const picture = await host.stage(() => host.fetch(url));
  if (!picture.ok) return { failure: { kind: 'download', status: picture.status } };
  return { bytes: new Uint8Array(await host.stage(() => picture.arrayBuffer())), ...made };
}
