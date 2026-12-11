import { createServer } from 'node:http';
import { Duplex, duplexPair } from 'node:stream';
import { text } from 'node:stream/consumers';
import { networkInterfaces } from 'node:os';
import { expect, it, vi } from 'vitest';
import { EgressProxy, takeEgressDomains } from './egressProxy';

vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), networkInterfaces: vi.fn() }));
vi.mock('node:net', async original => ({
  ...await original<typeof import('node:net')>(), connect: () => { throw new Error('Unexpected external connection'); },
}));

it('checks newly attached interface subnets on the next connection', async () => {
  vi.mocked(networkInterfaces).mockReturnValue({});
  const proxy = new EgressProxy('interfaces');
  for (const address of ['11.22.33.4', '12.33.44.5']) {
    vi.mocked(networkInterfaces).mockReturnValue({ lan: [{ address, cidr: address + '/24', family: 'IPv4',
      netmask: '255.255.255.0', internal: false, mac: '00:00:00:00:00:00' }] });
    const [input, socket] = duplexPair();
    proxy.accept(socket);
    input.write('CONNECT ' + address + ':443 HTTP/1.1\r\nHost: ' + address + '\r\n\r\n');
    expect(await text(input)).toMatch(/^HTTP\/1\.1 403 /u);
  }
});

it.each(['CONNECT example.org:443', 'GET http://example.org/private'])('returns 403 for denied answers to %s', async line => {
  const [input, server] = duplexPair();
  const response = text(input);
  const proxy = new EgressProxy('task', { subnets: [], resolve: async () => ['127.0.0.1'], connect: vi.fn() });
  proxy.accept(server);
  input.write(line + ' HTTP/1.1\r\nHost: example.org\r\nConnection: close\r\n\r\n');
  expect(await response).toMatch(/^HTTP\/1\.1 403 /);
  expect(proxy.domains()).toEqual({});
});

it.each([
  'CONNECT 10.0.0.1:80 HTTP/1.1\r\nHost: 10.0.0.1:80',
  'GET / HTTP/1.1\r\nHost: example.org\r\nConnection: Upgrade\r\nUpgrade: websocket',
])('closes only the connection whose client was reset before the refusal of %s', async head => {
  const proxy = new EgressProxy('reset', { subnets: [], resolve: async () => [], connect: vi.fn() });
  const reset = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(new Error('read ECONNRESET')); } });
  const closed = new Promise(resolve => reset.once('close', resolve));
  proxy.accept(reset);
  reset.push(head + '\r\n\r\n');
  await closed;
  expect(reset.destroyed).toBe(true);
  const [input, socket] = duplexPair();
  proxy.accept(socket);
  input.write('CONNECT 10.0.0.1:80 HTTP/1.1\r\nHost: 10.0.0.1:80\r\n\r\n');
  expect(await text(input)).toMatch(/^HTTP\/1\.1 403 /u);
});

it('connects to the filtered numeric address and counts successful requests by domain', async () => {
  const origin = createServer((req, res) => {
    expect(req.url).toBe('/private?q=1');
    expect(req.headers.host).toBe('w6.test');
    expect(req.headers['proxy-authorization']).toBeUndefined();
    res.end('fixture');
  });
  const connect = vi.fn(async () => {
    const [client, server] = duplexPair();
    origin.emit('connection', server);
    return client;
  });
  const proxy = new EgressProxy('audit', { resolve: async () => ['10.0.0.1', '1.1.1.1'], subnets: [], connect });
  const [client, server] = duplexPair();
  proxy.accept(server);
  client.write('GET http://w6.test/private?q=1 HTTP/1.1\r\nHost: w6.test\r\nProxy-Authorization: private\r\nConnection: close\r\n\r\n');
  expect(await text(client)).toContain('fixture');
  expect(connect).toHaveBeenCalledWith('1.1.1.1', 80);
  expect(takeEgressDomains('audit')).toEqual({ 'w6.test': 1 });
  expect(takeEgressDomains('audit')).toEqual({});
});

it('relays CONNECT bytes already received with the headers and forwards upstream EOF', async () => {
  const [upstream, origin] = duplexPair();
  origin.once('data', bytes => origin.end(bytes));
  const proxy = new EgressProxy('tls', { resolve: async () => ['1.1.1.1'], subnets: [], connect: async () => upstream });
  const [client, server] = duplexPair();
  proxy.accept(server);
  client.write('CONNECT w6.test:443 HTTP/1.1\r\nHost: w6.test:443\r\n\r\nhello');
  expect(await text(client)).toBe('HTTP/1.1 200 Connection Established\r\n\r\nhello');
});

it('leaves numeric destinations out of the domain counts', async () => {
  const [upstream, origin] = duplexPair();
  origin.once('data', () => origin.end('ok'));
  const proxy = new EgressProxy('numeric', { resolve: vi.fn(), subnets: [], connect: async () => upstream });
  const [client, server] = duplexPair();
  proxy.accept(server);
  client.write('CONNECT 1.1.1.1:443 HTTP/1.1\r\nHost: 1.1.1.1\r\n\r\nx');
  expect(await text(client)).toContain('200 Connection Established');
  expect(takeEgressDomains('numeric')).toEqual({});
});

it.each([
  'CONNECT user@w6.test:443', 'CONNECT w6.test:99999', 'GET /relative',
  'GET https://w6.test/', 'GET http://user:password@w6.test/', 'GET http://w6.test/path#fragment',
])('rejects an invalid proxy target without dialing: %s', async line => {
  const connect = vi.fn(), resolve = vi.fn();
  const [client, server] = duplexPair();
  new EgressProxy('invalid', { subnets: [], resolve, connect }).accept(server);
  client.write(line + ' HTTP/1.1\r\nHost: w6.test\r\nConnection: close\r\n\r\n');
  expect(await text(client)).toMatch(/^HTTP\/1\.1 400 /);
  expect(resolve).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});
