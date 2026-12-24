import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { parse, type ParseError } from 'jsonc-parser';
import { taskPreferences } from '@abu/protocol';
import { WORKER_ERROR_CODES } from '@abu/protocol/worker';
import { borrowedImageBackend, defaultImageBackend } from '@/core/llm/imageGen/backendChoice';
import { generateImage, type ImageGenFailure, type ImageGenHost } from '@/core/llm/imageGen/generate';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import type { ImageGenBackend } from '@/types/provider';
import type { EnvHandle, EnvPath } from '../env/driver';
import type { EnvFetchLimits } from '../env/egressFetch';
import type { EgressProxy } from '../env/egressProxy';
import type { Store } from '../store/store';
import type { DaemonParams, DaemonResult } from '../worker/daemonChannel';
import { createNodeSecretRedactor } from '../worker/hosts/nodeSecretRedactor';
import { readMigratedPreferences, readMigratedProviders } from './migration';
import { conversationDirectory } from './runState';
import { operationState } from './waits';
import { WorkerRequestFailure } from './workerProcess';

/**
 * An image service answers in minutes, with pictures as base64 (the limits the desktop's image
 * editing has) or with signed addresses, which are longer than those of web pages.
 */
export const IMAGE_LIMITS: EnvFetchLimits = {
  timeoutMs: 10 * 60_000, requestBytes: 70 * 1024 * 1024, responseBytes: 70 * 1024 * 1024, urlLength: 8192,
};
const BACKEND_PREFIX = 'imagegen:';
/** How much of a refusal of the image service the model gets to read. */
const REFUSAL_CHARS = 4000;

const backendConfig = z.object({
  name: z.string(), vendor: z.enum(['openai', 'volcengine', 'siliconflow', 'zhipu', 'custom']), baseUrl: z.string(), model: z.string(),
});
const modelProviderConfig = z.object({ apiFormat: z.enum(['anthropic', 'openai-compatible']) });
// The pattern reads each character once: an answer can be 70 MiB long and holds up the daemon while it is checked.
const picture = z.object({
  b64_json: z.string().regex(/^[A-Za-z0-9+/\s]*(?:={1,2}\s*)?$/u).nullish(), url: z.string().nullish(), revised_prompt: z.string().nullish(),
});
const imageAnswer = z.object({ data: z.array(picture).nullish(), images: z.array(picture).nullish() });
const receivedImage = z.object({ references: z.int(), revisedPrompt: z.string().optional() });

function refused(message: string): WorkerRequestFailure {
  return new WorkerRequestFailure(WORKER_ERROR_CODES.requestDenied, message);
}

/** Takes the key of an image service out of a text. */
export function keyRemover(backend: ImageGenBackend | null): (text: string) => string {
  const redactor = createNodeSecretRedactor();
  if (backend) redactor.add([backend.apiKey, encodeURIComponent(backend.apiKey)]);
  return redactor.text;
}

export function shortFailure(failure: ImageGenFailure): ImageGenFailure {
  return failure.kind === 'refused' ? { ...failure, text: failure.text.slice(0, REFUSAL_CHARS) } : failure;
}

/** The image services the desktops synced, with their keys. */
export function readImageBackends(store: Store): ImageGenBackend[] {
  return readMigratedProviders(store).filter(({ id }) => id.startsWith(BACKEND_PREFIX)).map(({ id, config, secrets }) => ({
    ...backendConfig.parse(config), id: id.slice(BACKEND_PREFIX.length), apiKey: secrets.apiKey ?? '',
  }));
}

/** The default image service and the watermark switch, as the desktops synced them. */
function readImagePreferences(store: Store) {
  return taskPreferences.shape.imageService.parse(readMigratedPreferences(store)?.imageService);
}

/** The image service of the desktop that changed its settings last, else DALL-E 3 with the key of the run's own model service. */
function chooseBackend(store: Store, modelProviderId: string): ImageGenBackend | null {
  const chosen = defaultImageBackend(readImageBackends(store), readImagePreferences(store)?.defaultId);
  if (chosen) return chosen;
  const active = readMigratedProviders(store).find(({ id }) => id === modelProviderId);
  return borrowedImageBackend(active && { ...modelProviderConfig.parse(active.config), apiKey: active.secrets.apiKey ?? '' });
}

function receivedFiles(store: Store, conversationId: string, requestKey: string) {
  const folder = join(conversationDirectory(store.dataDir, conversationId), 'images');
  const name = createHash('sha256').update(requestKey).digest('hex');
  return { folder, bytes: join(folder, name), details: join(folder, `${name}.json`) };
}

/**
 * Keeps a picture that was paid for until it is in the task folder. `requestKey` names the
 * request: a tool use, or an edit the person submitted. The details are written after the
 * picture, so a picture with details is a whole one.
 */
export function keepReceivedImage(store: Store, conversationId: string, requestKey: string, bytes: Uint8Array, details: z.infer<typeof receivedImage>): void {
  const files = receivedFiles(store, conversationId, requestKey);
  mkdirSync(files.folder, { recursive: true, mode: 0o700 });
  writeFileSync(files.bytes, bytes, { mode: 0o600, flush: true });
  writeFileSync(files.details, JSON.stringify(details), { mode: 0o600, flush: true });
}

export function readReceivedImage(store: Store, conversationId: string, requestKey: string) {
  const files = receivedFiles(store, conversationId, requestKey);
  if (!existsSync(files.details)) return undefined;
  return { bytes: readFileSync(files.bytes), details: receivedImage.parse(JSON.parse(readFileSync(files.details, 'utf8'))) };
}

export function discardReceivedImage(store: Store, conversationId: string, requestKey: string): void {
  const { bytes, details } = receivedFiles(store, conversationId, requestKey);
  rmSync(details, { force: true });
  rmSync(bytes, { force: true });
}

/** The pictures the ended run `runId` received and no call put into the task folder. */
export function discardReceivedImages(store: Store, conversationId: string, runId: string): void {
  const keys = store.db.prepare(`SELECT tool_use_id AS key FROM external_ops WHERE run_id = ? AND tool_name = ?
    UNION ALL SELECT 'edit:' || request_id FROM image_edits WHERE conversation_id = ?
      AND tool_use_id IN (SELECT tool_use_id FROM external_ops WHERE run_id = ?)`)
    .all(runId, TOOL_NAMES.GENERATE_IMAGE, conversationId, runId) as Array<{ key: string }>;
  for (const { key } of keys) discardReceivedImage(store, conversationId, key);
}

/** The image service seen from the shared code: requests leave through the environment's egress, and no text it answers holds the key. */
export function serviceFetch(proxy: Pick<EgressProxy, 'fetch'>, toolUseId: string, clean: (text: string) => string): ImageGenHost['fetch'] {
  return async (url, init) => {
    const response = await proxy.fetch({
      toolUseId, url, method: init?.method ?? 'GET', headers: { ...init?.headers, 'Accept-Encoding': 'identity' },
      ...(init && { body: Buffer.from(init.body).toString('base64'), rejectCrossOrigin: true }),
    }, IMAGE_LIMITS);
    const body = () => {
      if (response.truncated) throw refused('The answer of the image service exceeds the supported size');
      return Buffer.from(response.body, 'base64');
    };
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      text: async () => clean(body().toString('utf8')),
      async json() {
        const errors: ParseError[] = [];
        const answer = imageAnswer.safeParse(parse(body().toString('utf8'), errors, { disallowComments: true }));
        if (errors.length || !answer.success) throw refused('The image service returned no valid image');
        return answer.data;
      },
      arrayBuffer: async () => new Uint8Array(body()).buffer,
    };
  };
}

/**
 * `image.generate`: reads the reference images from the task environment, sends the one paid
 * request with the person's key and writes the picture into the environment. The key and the
 * picture stay out of the worker. A picture received for the same call before is written again
 * without another request.
 */
export async function generateTaskImage({ store, proxy, handle, runId, conversationId, modelProviderId }: {
  store: Store; proxy: Pick<EgressProxy, 'fetch'>; handle: EnvHandle; runId: string; conversationId: string; modelProviderId: string;
}, params: DaemonParams<'image.generate'>): Promise<DaemonResult<'image.generate'>> {
  const { toolUseId, prompt, size, style, references, output } = params;
  if (operationState(store, runId, toolUseId) !== 'started') throw refused('The image request is not recorded as an operation');
  const received = readReceivedImage(store, conversationId, toolUseId);
  if (received) {
    await handle.file.write(output, received.bytes);
    return received.details;
  }

  const backend = chooseBackend(store, modelProviderId);
  const clean = keyRemover(backend);
  const files = new Map<string, EnvPath>(references.flatMap(entry => 'path' in entry ? [[entry.shown, entry.path] as const] : []));
  const outcome = await generateImage({
    backend, prompt, size, style,
    watermark: readImagePreferences(store)?.watermark !== false,
    references: references.map(entry => 'path' in entry ? entry.shown : entry.url),
  }, {
    fetch: serviceFetch(proxy, toolUseId, clean),
    stage: operation => operation(),
    readFile: shown => handle.file.read(files.get(shown)!),
  });
  if ('failure' in outcome) return { failure: shortFailure(outcome.failure) };

  const details = { references: outcome.references, ...(outcome.revisedPrompt && { revisedPrompt: clean(outcome.revisedPrompt) }) };
  keepReceivedImage(store, conversationId, toolUseId, outcome.bytes, details);
  await handle.file.write(output, outcome.bytes);
  return details;
}
