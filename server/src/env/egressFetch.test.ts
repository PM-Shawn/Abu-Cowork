import { createServer } from 'node:http';
import { duplexPair } from 'node:stream';
import { TLSSocket } from 'node:tls';
import { expect, it, vi } from 'vitest';
import { EgressProxy, takeEgressDomains } from './egressProxy';

const input = { toolUseId: 'fetch-1', method: 'GET', headers: {} };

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

it('drops credentials when redirected to a different origin and bounds response bytes', async () => {
  const observed: Array<string | undefined> = [];
  const origin = createServer((req, res) => {
    observed.push(req.headers.authorization);
    if (req.url === '/next') res.writeHead(200, { 'content-length': 11 * 1024 * 1024 }).end();
    else res.writeHead(302, { location: 'http://second.example/next' }).end();
  });
  const proxy = new EgressProxy('fetch-redirect', { subnets: [], resolve: async () => ['1.1.1.1'], connect: async () => {
    const [client, server] = duplexPair();
    origin.emit('connection', server);
    return client;
  } });
  await expect(proxy.fetch({ ...input, url: 'http://first.example/', headers: { Authorization: 'fixture' } }))
    .rejects.toMatchObject({ code: -32044 });
  expect(observed).toEqual(['fixture', undefined]);
});
