import type { SearchResult } from '@/types';
import { createSearchProvider, type WebSearchProviderType, type SearchOptions, type SearchFetch } from './providers';

export type SearchOutcome = { missing: 'url' | 'key' } | { results: SearchResult[] };

export async function searchConfigured(
  config: { provider?: WebSearchProviderType; apiKey?: string; baseUrl?: string } | undefined,
  query: string, options: SearchOptions, request?: SearchFetch,
): Promise<SearchOutcome> {
  const { provider = 'brave', apiKey = '', baseUrl } = config ?? {};
  if (provider === 'searxng' && !baseUrl) return { missing: 'url' };
  if (provider !== 'searxng' && !apiKey) return { missing: 'key' };
  const { results } = await createSearchProvider(provider, apiKey, baseUrl, request).search(query, options);
  return { results: results.slice(0, options.count) };
}
