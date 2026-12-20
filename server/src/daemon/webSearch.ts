import { z } from 'zod';
import { parse, type ParseError } from 'jsonc-parser';
import { WORKER_ERROR_CODES } from '@abu/protocol/worker';
import { searchConfigured } from '@/core/search/configured';
import { SECRET_KEYS } from '@/utils/secretKeys';
import type { EgressProxy } from '../env/egressProxy';
import type { Store } from '../store/store';
import type { DaemonParams } from '../worker/daemonChannel';
import { createNodeSecretRedactor } from '../worker/hosts/nodeSecretRedactor';
import { readMigratedProviders } from './migration';
import { WorkerRequestFailure } from './workerProcess';

const configuration = z.object({
  provider: z.enum(['bing', 'brave', 'tavily', 'searxng']),
  baseUrl: z.string().optional(),
});

const items = z.array(z.unknown()).transform(entries =>
  entries.filter(item => item !== null && typeof item === 'object' && !Array.isArray(item)));
const searchResponse = z.object({
  webPages: z.object({ value: items.nullish() }).nullish(),
  web: z.object({ results: items.nullish() }).nullish(),
  results: items.nullish(),
});

export async function searchWeb(store: Store, proxy: Pick<EgressProxy, 'fetch'>, input: DaemonParams<'web.search'>) {
  const service = readMigratedProviders(store).find(entry => entry.id === SECRET_KEYS.auxWebSearch);
  const config = service && { ...configuration.parse(service.config), apiKey: service.secrets.apiKey };
  const redactor = createNodeSecretRedactor();
  if (config?.apiKey) redactor.add([config.apiKey, encodeURIComponent(config.apiKey)]);
  const encoded = config?.apiKey && encodeURIComponent(config.apiKey);
  // Only the hex digits of percent escapes are case insensitive.
  const pattern = encoded && encoded.includes('%') ? new RegExp(encoded
    .replace(/[.*()]/gu, char => '\\' + char)
    .replace(/%[0-9A-F]{2}/gu, escape => escape.replace(/[A-F]/gu, char => '[' + char + char.toLowerCase() + ']')), 'gu') : null;
  const cleanText = (text: string) => redactor.text(pattern ? text.replace(pattern, '[REDACTED]') : text);
  const { toolUseId, query, ...options } = input;
  const outcome = await searchConfigured(config, query, options, async (url, { method, headers, body }) => {
    const response = await proxy.fetch({
      toolUseId, url, method, headers: { ...headers, 'Accept-Encoding': 'identity' }, rejectCrossOrigin: true,
      ...(body === undefined ? {} : { body: Buffer.from(body).toString('base64') }),
    });
    const failure = () => new WorkerRequestFailure(WORKER_ERROR_CODES.requestDenied, `Search HTTP ${response.status}`);
    if (response.status < 200 || response.status >= 300 || response.truncated) throw failure();
    const errors: ParseError[] = [];
    const data: unknown = parse(Buffer.from(response.body, 'base64').toString('utf8'), errors, { disallowComments: true });
    if (errors.length) throw failure();
    const parsed = searchResponse.safeParse(data);
    if (!parsed.success) throw failure();
    const clean = redactor.value(parsed.data);
    return {
      status: response.status, ok: true, text: async () => JSON.stringify(clean), json: async () => clean,
    };
  });
  if ('missing' in outcome) return outcome;
  return { results: outcome.results.flatMap(({ title, url, snippet, publishedDate, source }) => {
    if (typeof title !== 'string' || !title.trim() || typeof url !== 'string' || !url.trim()) return [];
    return [{ title: cleanText(title), url: cleanText(url), snippet: typeof snippet === 'string' ? cleanText(snippet) : '',
      ...(typeof publishedDate === 'string' && { publishedDate: cleanText(publishedDate) }),
      ...(typeof source === 'string' && { source: cleanText(source) }) }];
  }) };
}
