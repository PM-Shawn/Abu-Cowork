import { z } from 'zod';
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

export async function searchWeb(store: Store, proxy: Pick<EgressProxy, 'fetch'>, input: DaemonParams<'web.search'>) {
  const service = readMigratedProviders(store).find(entry => entry.id === SECRET_KEYS.auxWebSearch);
  const config = service && { ...configuration.parse(service.config), apiKey: service.secrets.apiKey };
  const redactor = createNodeSecretRedactor();
  if (config?.apiKey) redactor.add([config.apiKey, encodeURIComponent(config.apiKey)]);
  const { toolUseId, query, ...options } = input;
  return searchConfigured(config, query, options, async (url, { method, headers, body }) => {
    const response = await proxy.fetch({
      toolUseId, url, method, headers: { ...headers, 'Accept-Encoding': 'identity' }, rejectCrossOrigin: true,
      ...(body === undefined ? {} : { body: Buffer.from(body).toString('base64') }),
    });
    if (response.truncated) throw new Error('Search response exceeds 10 MiB');
    const text = redactor.text(Buffer.from(response.body, 'base64').toString('utf8'));
    if (response.status < 200 || response.status >= 300) {
      throw new WorkerRequestFailure(WORKER_ERROR_CODES.requestDenied, `Search HTTP ${response.status}: ${text.slice(0, 512)}`);
    }
    return {
      status: response.status, ok: true, text: async () => text,
      json: async () => redactor.value(JSON.parse(text)),
    };
  });
}
