import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { duplexPair } from 'node:stream';
import { connect, createSecureContext } from 'node:tls';
import { generate } from 'selfsigned';
import { beforeAll, expect, it } from 'vitest';
import { createWebhookHandler, createWebhookServer, hashWebhookToken, MAX_CALLS_PER_MINUTE } from './webhooks';
import type { BrowserConnectionHandler } from '../link/https';

const host = 'scheduler.example.test';
const token = 'S'.repeat(43);
const remoteAddr = '192.0.2.1:8080';
const start = 1_800_000_000_000;
let pem: Awaited<ReturnType<typeof generate>>;

beforeAll(async () => {
  pem = await generate([{ name: 'commonName', value: host }], {
    extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: host }] }],
  });
});

async function request(handler: BrowserConnectionHandler, rawRequest: string): Promise<string> {
  const [browser, relay] = duplexPair();
  const peer = connect({ socket: browser, servername: host, ca: pem.cert }, () => peer.write(rawRequest));
  const read = relay[Symbol.asyncIterator]();
  const first = await read.next();
  const stream = {
    async read() {
      const next = await read.next();
      return next.done ? null : next.value as Buffer;
    },
    async write(chunk: Uint8Array) {
      await new Promise<void>((resolve, reject) => relay.write(chunk, err => err ? reject(err) : resolve()));
    },
    async finish() { relay.end(); },
  } as Parameters<BrowserConnectionHandler>[0]['stream'];
  const response = (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of peer) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  })();
  const [result] = await Promise.all([response, handler({ stream, remoteAddr, rest: first.value as Buffer })]);
  return result;
}

function setup() {
  const received: unknown[] = [];
  const handler = createWebhookHandler({
    context: () => createSecureContext({ key: pem.private, cert: pem.cert }),
    tokenHash: (id) => id === 'trigger' ? hashWebhookToken(token) : undefined,
    dispatch: async (...event) => { received.push(event); },
    now: () => start,
  });
  return { handler, received };
}

function post(path: string, json: string): string {
  return `POST ${path} HTTP/1.1\r\nHost: ${host}\r\nContent-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`;
}

it('decrypts a forwarded request and delivers an authenticated JSON event', async () => {
  const { handler, received } = setup();
  const json = '{"message":"ready"}';
  expect(await request(handler, post(`/hooks/trigger/${token}`, json))).toContain('HTTP/1.1 202');
  expect(received).toEqual([['trigger', { message: 'ready' }, createHash('sha256').update(json).digest('hex'), remoteAddr]]);
});

it('returns identical statuses for unknown triggers and invalid tokens', async () => {
  const { handler, received } = setup();
  expect(await request(handler, post(`/hooks/unknown/${token}`, '{}'))).toContain('HTTP/1.1 404');
  expect(await request(handler, post(`/hooks/trigger/${'X'.repeat(43)}`, '{}'))).toContain('HTTP/1.1 404');
  expect(received).toEqual([]);
});

it('enforces the byte limit for both content length and chunked data', async () => {
  const { handler, received } = setup();
  const path = `/hooks/trigger/${token}`;
  const json = JSON.stringify({ message: 'a'.repeat(1024 * 1024) });
  const chunked = `POST ${path} HTTP/1.1\r\nHost: ${host}\r\nTransfer-Encoding: chunked\r\n\r\n${Buffer.byteLength(json).toString(16)}\r\n${json}\r\n0\r\n\r\n`;
  expect(await request(handler, post(path, json))).toContain('HTTP/1.1 413');
  expect(await request(handler, chunked)).toContain('HTTP/1.1 413');
  expect(received).toEqual([]);
});

it('returns 400 for malformed JSON before dispatch', async () => {
  const { handler, received } = setup();
  expect(await request(handler, post(`/hooks/trigger/${token}`, '{'))).toContain('HTTP/1.1 400');
  expect(received).toEqual([]);
});

it('accepts callbacks on the loopback HTTP listener for a reverse proxy and closes it', async () => {
  const received: unknown[] = [];
  const server = createWebhookServer({
    tokenHash: (id) => id === 'trigger/café' ? hashWebhookToken(token) : undefined,
    dispatch: async (...event) => { received.push(event); },
    now: () => start,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const body = '{"proxy":true}';
  try {
    const result = await fetch(`${origin}/hooks/trigger%2Fcaf%C3%A9/${token}`, { method: 'POST', body });
    expect(result.status).toBe(202);
    expect(received).toEqual([['trigger/café', { proxy: true }, createHash('sha256').update(body).digest('hex'), '127.0.0.1']]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  expect(server.listening).toBe(false);
});

it('rejects a callback if its token changes during upload', async () => {
  const received: unknown[] = [];
  let hash = hashWebhookToken(token);
  const opened = Promise.withResolvers<void>();
  const server = createWebhookServer({
    tokenHash() { opened.resolve(); return hash; },
    dispatch: async (...event) => { received.push(event); },
    now: () => start,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = Promise.withResolvers<number | undefined>();
    const upload = httpRequest({
      host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST',
      path: `/hooks/trigger/${token}`, headers: { 'transfer-encoding': 'chunked' },
    }, incoming => { incoming.resume(); response.resolve(incoming.statusCode); });
    upload.on('error', response.reject);
    upload.write('{"upload":');
    await opened.promise;
    hash = hashWebhookToken('U'.repeat(43));
    upload.end('true}');
    expect(await response.promise).toBe(404);
    expect(received).toEqual([]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

it('answers 429 once a trigger used its calls of the minute, and only to a caller that holds its token', async () => {
  let now = start;
  const received: unknown[] = [];
  const server = createWebhookServer({
    tokenHash: (id) => id === 'trigger' || id === 'other' ? hashWebhookToken(token) : undefined,
    dispatch: async (...event) => { received.push(event); },
    now: () => now,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string) => (await fetch(origin + path, { method: 'POST', body: '{}' })).status;
  try {
    for (let index = 0; index < MAX_CALLS_PER_MINUTE; index += 1) expect(await call(`/hooks/trigger/${token}`)).toBe(202);
    expect(await call(`/hooks/trigger/${token}`)).toBe(429);
    expect(await call(`/hooks/trigger/${'X'.repeat(43)}`)).toBe(404);
    expect(await call(`/hooks/unknown/${token}`)).toBe(404);
    expect(await call(`/hooks/other/${token}`)).toBe(202);
    now += 59_999;
    expect(await call(`/hooks/trigger/${token}`)).toBe(429);
    now += 1;
    expect(await call(`/hooks/trigger/${token}`)).toBe(202);
    expect(received).toHaveLength(MAX_CALLS_PER_MINUTE + 2);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
