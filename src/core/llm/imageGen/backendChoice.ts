import type { ApiFormat } from '@/types';
import type { ImageGenBackend } from '@/types/provider';

/** The backend `defaultId` names, else the first one, else `null`. */
export function defaultImageBackend(backends: readonly ImageGenBackend[], defaultId: string | undefined): ImageGenBackend | null {
  return backends.find(backend => backend.id === defaultId) ?? backends[0] ?? null;
}

/**
 * The backend for a user who set up no image service: DALL-E 3 with the key of the
 * OpenAI-compatible model service in use. The address and the model are OpenAI's own, because
 * a self-hosted gateway may not offer the Images API at all.
 */
export function borrowedImageBackend(active: { apiFormat: ApiFormat; apiKey: string } | undefined): ImageGenBackend | null {
  if (active?.apiFormat !== 'openai-compatible' || !active.apiKey) return null;
  return {
    id: '__zero-config-openai-fallback__',
    name: 'OpenAI (DALL-E 3, auto)',
    vendor: 'openai',
    baseUrl: 'https://api.openai.com',
    apiKey: active.apiKey,
    model: 'dall-e-3',
  };
}
