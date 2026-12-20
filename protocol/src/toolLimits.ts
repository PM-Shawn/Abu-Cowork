export const searchLimits = { query: 2048, market: 64, freshness: 32, maxResults: 20, defaultResults: 8 };
export const recallLimits = { tokens: 256, tokenLength: 2048, maxResults: 100, defaultResults: 10 };

export function resultCount(value: unknown, limits: { maxResults: number; defaultResults: number }): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(1, Math.min(limits.maxResults, Math.trunc(value)))
    : limits.defaultResults;
}
