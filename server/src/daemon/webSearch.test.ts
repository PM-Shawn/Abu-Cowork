import { duplexPair } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { daemonMethods } from '@abu/protocol/worker';
import { registerDevice } from '../store/devices';
import { testStore } from '../testing/fixtures';
import { EgressProxy } from '../env/egressProxy';
import { fetchThroughEgress, type EnvFetchRequest } from '../env/egressFetch';
import { createMigration } from './migration';
import { searchWeb } from './webSearch';

const request = { toolUseId: 'call', query: 'hello', count: 3, market: 'en-US', freshness: 'Day' };
const secret = 'synthetic-secret-test';

it.each(['bing', 'brave', 'tavily', 'searxng'])('returns only safe errors and valid %s results', async provider => {
  const fixture = testStore();
  try {
    const { store } = fixture;
    const { deviceId } = registerDevice(store, {
      type: 'desktop', appVersion: '1', protocolVersion: 1, name: 'desktop', publicKey: 'public',
    });
    const key = 'secret/part';
    await createMigration(store, async () => ({ status: 'ready' }))(deviceId, {
      clientRequestId: '00000000-0000-4000-8000-000000000001',
      providers: [{ id: 'aux:webSearch', hlc: { deviceId, time: fixture.clock(), counter: 1 },
        config: { provider, baseUrl: 'https://search.example' }, secrets: { apiKey: key } }],
    });
    const run = (status: number, body: string) => searchWeb(store, { fetch: async input => ({
      status, headers: {}, finalUrl: input.url, truncated: false, body: Buffer.from(body).toString('base64'),
    }) }, { ...request, count: 5 });
    await expect.soft(run(401, '{"error":"secret\\/part private"}')).rejects.toThrow(/^Search HTTP 401$/);
    await expect.soft(run(200, 'private response body')).rejects.toThrow(/^Search HTTP 200$/);
    await expect.soft(run(200, '{"results":"private","web":{"results":"private"},"webPages":{"value":"private"}}'))
      .rejects.toThrow(/^Search HTTP 200$/);
    const item = { title: 'Result', name: 'Result', url: 'https://example.org' };
    const results = [item, { ...item, title: key, name: key, content: key, description: key, snippet: key,
      publishedDate: null, published_date: null, datePublished: null, page_age: null }, { url: item.url }, { name: 'missing', title: 'missing' }, null];
    const reply = await run(200, JSON.stringify({ results, web: { results }, webPages: { value: results } }).replaceAll('/', '\\/'));
    expect(daemonMethods['web.search'].result.parse(reply)).toEqual({ results: [
      { title: 'Result', url: item.url, source: 'example.org', snippet: '' },
      { title: '[REDACTED]', url: item.url, source: 'example.org', snippet: '[REDACTED]' },
    ] });
  } finally { fixture.dispose(); }
});

it('reads current provider credentials and only returns normalized, redacted results', async () => {
  const fixture = testStore();
  try {
    const { store } = fixture;
    const { deviceId } = registerDevice(store, {
      type: 'desktop', appVersion: '1', protocolVersion: 1, name: 'desktop', publicKey: 'public',
    });
    const migrate = createMigration(store, async () => ({ status: 'ready' }));
    let counter = 0;
    const set = (provider: string, apiKey: string) => migrate(deviceId, {
      clientRequestId: '00000000-0000-4000-8000-000000000001',
      providers: [{ id: 'aux:webSearch', hlc: { deviceId, time: fixture.clock(), counter: ++counter },
        config: { provider, baseUrl: 'https://search.example' }, secrets: { apiKey } }],
    });
    let status = 200;
    const item = { name: 'match', title: 'match', url: 'https://example.org', content: secret, snippet: secret, description: secret };
    const fetch = vi.fn(async (input: EnvFetchRequest) => ({
      status, headers: {}, finalUrl: input.url, truncated: false,
      body: Buffer.from(status === 200 ? JSON.stringify({
        results: [item], webPages: { value: [item] }, web: { results: [item] },
      }) : secret.repeat(200)).toString('base64'),
    }));
    const run = () => searchWeb(store, { fetch }, request);
    expect(await run()).toEqual({ missing: 'key' });
    await set('searxng', 'secret/part');
    item.url = 'https://example.org/?key=secret%2fpart&other=%2f%2F';
    expect(await run()).toMatchObject({ results: [{ url: 'https://example.org/?key=[REDACTED]&other=%2f%2F' }] });
    await set('searxng', 'secret/part+more');
    item.url = 'https://example.org/?a=secret%2fpart%2Bmore&b=secret%2Fpart%2bmore&c=Secret%2fpart%2bmore';
    expect(await run()).toMatchObject({ results: [{ url: 'https://example.org/?a=[REDACTED]&b=[REDACTED]&c=Secret%2fpart%2bmore' }] });
    item.url = 'https://example.org';
    for (const provider of ['bing', 'brave', 'tavily', 'searxng']) {
      await set(provider, secret);
      const result = await run();
      expect(result).toMatchObject({ results: [{ title: 'match', source: 'example.org' }] });
      expect(JSON.stringify(result)).not.toContain(secret);
      const [input] = fetch.mock.calls.at(-1)!;
      expect(input.rejectCrossOrigin).toBe(true);
      const url = new URL(input.url);
      if (provider === 'tavily') {
        expect(input.method).toBe('POST');
        expect(JSON.parse(Buffer.from(input.body!, 'base64').toString())).toMatchObject({ api_key: secret, max_results: 3, query: 'hello' });
      } else {
        expect(url.searchParams.get('q')).toBe('hello');
        if (provider === 'bing') expect(input.headers['Ocp-Apim-Subscription-Key']).toBe(secret);
        if (provider === 'brave') expect(input.headers['X-Subscription-Token']).toBe(secret);
        if (provider === 'searxng') expect(url.origin).toBe('https://search.example');
      }
    }
    status = 401;
    await set('brave', secret);
    await expect(run()).rejects.toThrow(/^.{1,600}$/);
    await expect(run()).rejects.not.toThrow(secret);
    await set('brave', 'rotated');
    await expect(run()).rejects.toThrow();
    expect(fetch.mock.calls.at(-1)![0].headers['X-Subscription-Token']).toBe('rotated');
    await set('brave', '');
    expect(await run()).toEqual({ missing: 'key' });
  } finally { fixture.dispose(); }
});

it('denies private destinations and refuses to replay a POST across origins', async () => {
  const input = { method: 'POST', url: 'http://search.example', headers: {}, body: Buffer.from(secret).toString('base64'),
    toolUseId: 'call', rejectCrossOrigin: true };
  const proxy = new EgressProxy('test', { subnets: [], resolve: async () => ['127.0.0.1'], connect: vi.fn() });
  await expect(proxy.fetch(input)).rejects.toThrow();
  const dial = vi.fn(async () => {
    const [client, peer] = duplexPair();
    peer.once('data', () => peer.end('HTTP/1.1 307 Redirect\r\nLocation: http://other.example\r\nContent-Length: 0\r\n\r\n'));
    return client;
  });
  await expect(fetchThroughEgress(input, dial)).rejects.toThrow('Cross-origin search redirect denied');
  expect(dial).toHaveBeenCalledTimes(1);
});
