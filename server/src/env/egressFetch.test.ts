import { createServer } from 'node:http';
import { duplexPair } from 'node:stream';
import { TLSSocket } from 'node:tls';
import { expect, it, vi } from 'vitest';
import { EgressProxy, takeEgressDomains } from './egressProxy';

const input = { toolUseId: 'fetch-1', method: 'GET', headers: {} };

it('keeps the limits of a worker request unless the server names others', async () => {
  const mib = 1024 * 1024;
  const received: number[] = [];
  const origin = createServer(async (req, res) => {
    let size = 0;
    for await (const chunk of req) size += chunk.length;
    received.push(size);
    res.end(Buffer.alloc(11 * mib));
  });
  const proxy = new EgressProxy('limits', { subnets: [], resolve: async () => ['1.1.1.1'], connect: async () => {
    const [client, server] = duplexPair();
    origin.emit('connection', server);
    return client;
  } });
  const large = { ...input, method: 'POST', url: `http://public.example/${'a'.repeat(3000)}`, body: Buffer.alloc(11 * mib).toString('base64') };
  const limits = { timeoutMs: 60_000, requestBytes: 12 * mib, responseBytes: 12 * mib, urlLength: 4000 };
  await expect(proxy.fetch(large)).rejects.toMatchObject({ code: -32044 });
  await expect(proxy.fetch(large, { ...limits, urlLength: 2000 })).rejects.toMatchObject({ code: -32044 });
  await expect(proxy.fetch(large, { ...limits, requestBytes: 10 * mib })).rejects.toMatchObject({ code: -32044 });
  expect(received).toEqual([]);
  const reply = await proxy.fetch(large, limits);
  expect(reply).toMatchObject({ status: 200, truncated: false });
  expect(Buffer.from(reply.body, 'base64')).toHaveLength(11 * mib);
  expect(received).toEqual([11 * mib]);
});

it.each(['http://127.0.0.1/', 'http://denied.example/'])('denies non-public destinations before connecting to %s', async url => {
  const connect = vi.fn();
  const proxy = new EgressProxy('local', { subnets: [], resolve: async () => ['10.0.0.1'], connect });
  await expect(proxy.fetch({ ...input, url })).rejects.toMatchObject({ code: -32044 });
  expect(connect).not.toHaveBeenCalled();
});

it('checks every redirect and audits only connected domain names', async () => {
  const origin = createServer((req, res) => {
    if (req.url === '/redirect') res.writeHead(302, { Location: 'http://127.0.0.1/next' }).end();
    else res.end('page');
  });
  const connect = vi.fn(async () => {
    const [client, server] = duplexPair();
    origin.emit('connection', server);
    return client;
  });
  const proxy = new EgressProxy('fetch-run', { subnets: [], resolve: async () => ['1.1.1.1'], connect });
  const url = 'http://public.example/';
  await expect(proxy.fetch({ ...input, url })).resolves.toMatchObject({ status: 200, body: 'cGFnZQ==', finalUrl: url });
  await expect(proxy.fetch({ ...input, url: url + 'redirect' })).rejects.toMatchObject({ code: -32044 });
  expect(connect).toHaveBeenCalledTimes(2);
  expect(takeEgressDomains('fetch-run')).toEqual({ 'public.example': 2 });
});

it('distinguishes an HTTP error status from a disconnected request', async () => {
  const origin = createServer((req, res) => {
    if (req.url === '/disconnect') res.socket!.end();
    else res.writeHead(403).end('denied');
  });
  const proxy = new EgressProxy('fetch-outcome', { subnets: [], resolve: async () => ['1.1.1.1'], connect: async () => {
    const [client, server] = duplexPair();
    origin.emit('connection', server);
    return client;
  } });
  await expect(proxy.fetch({ ...input, url: 'http://public.example/' })).resolves.toMatchObject({ status: 403 });
  await expect(proxy.fetch({ ...input, url: 'http://public.example/disconnect' })).rejects.toMatchObject({ code: -32043 });
});

it.each([[200, -32043], [403, -32044], [502, -32043]])('reports a %i answer that breaks off as %i', async (status, code) => {
  const origin = createServer((_req, res) => {
    res.writeHead(status, { 'content-length': 100 });
    res.write('begin', () => res.socket!.end());
  });
  const proxy = new EgressProxy('fetch-broken', { subnets: [], resolve: async () => ['1.1.1.1'], connect: async () => {
    const [client, server] = duplexPair();
    origin.emit('connection', server);
    return client;
  } });
  await expect(proxy.fetch({ ...input, method: 'POST', url: 'http://public.example/', body: 'YQ==' })).rejects.toMatchObject({ code });
});

it('requires TLS authentication over the socket dialed for the original HTTPS host', async () => {
  const connect = vi.fn(async () => {
    const [client, server] = duplexPair();
    const peer = new TLSSocket(server, { isServer: true });
    peer.on('error', () => server.end());
    return client;
  });
  const proxy = new EgressProxy('fetch-tls', { subnets: [], resolve: async () => ['1.1.1.1'], connect });
  await expect(proxy.fetch({ ...input, url: 'https://public.example/' })).rejects.toMatchObject({ code: -32044 });
  expect(connect).toHaveBeenCalledWith('1.1.1.1', 443);
});

it('drops credentials when redirected to a different origin', async () => {
  const observed: Array<string | undefined> = [];
  const origin = createServer((req, res) => {
    observed.push(req.headers.authorization);
    if (req.url === '/next') res.writeHead(200).end('done');
    else res.writeHead(302, { location: 'http://second.example/next' }).end();
  });
  const proxy = new EgressProxy('fetch-redirect', { subnets: [], resolve: async () => ['1.1.1.1'], connect: async () => {
    const [client, server] = duplexPair();
    origin.emit('connection', server);
    return client;
  } });
  await expect(proxy.fetch({ ...input, url: 'http://first.example/', headers: { Authorization: 'fixture' } }))
    .resolves.toMatchObject({ status: 200, truncated: false });
  expect(observed).toEqual(['fixture', undefined]);
});

it.each([
  { length: 10, declared: false, truncated: false },
  { length: 11, declared: true, truncated: true },
  { length: 11, declared: false, truncated: true },
])('retains the first 10 MiB of a $length MiB response with declared=$declared', async ({ length, declared, truncated }) => {
  const mib = 1024 * 1024;
  const body = Buffer.concat([Buffer.alloc(9 * mib, 'a'), Buffer.alloc((length - 9) * mib, 'b')]);
  const origin = createServer((_req, res) => {
    res.writeHead(201, declared ? { 'content-length': body.length } : {});
    res.write(body.subarray(0, 9 * mib));
    res.end(body.subarray(9 * mib));
  });
  const proxy = new EgressProxy('large', { subnets: [], resolve: async () => ['1.1.1.1'], connect: async () => {
    const [client, server] = duplexPair();
    origin.emit('connection', server);
    return client;
  } });
  const result = await proxy.fetch({ ...input, method: 'POST', url: 'http://public.example/orders', body: 'YQ==' });
  expect(result).toMatchObject({ status: 201, truncated });
  expect(Buffer.from(result.body, 'base64').equals(body.subarray(0, 10 * mib))).toBe(true);
});
