import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { BlockList, connect, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { Duplex } from 'node:stream';
import { fetchThroughEgress, type EnvFetchLimits, type EnvFetchRequest } from './egressFetch';

const reserved = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
  '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20',
];
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');
globalIPv6.addSubnet('::ffff:0:0', 96, 'ipv6');

// The caller connects to one of these numeric addresses without a second DNS lookup.
export function permittedAddresses(answers: readonly string[], hostSubnets: readonly string[]): string[] {
  const blocked = new BlockList();
  for (const cidr of [...reserved, ...hostSubnets]) {
    const [address, bits, ...extra] = cidr.split('/');
    const family = isIP(address);
    if (!family || !bits || /\D/u.test(bits) || extra.length) throw new Error('Invalid host subnet');
    blocked.addSubnet(address, Number(bits), family === 4 ? 'ipv4' : 'ipv6');
  }
  return answers.filter(address => {
    const family = isIP(address);
    return family !== 0 && !address.includes('%') && (family === 4 || globalIPv6.check(address, 'ipv6')) &&
      !blocked.check(address, family === 4 ? 'ipv4' : 'ipv6');
  });
}

interface Network {
  subnets: readonly string[];
  resolve(host: string): Promise<string[]>;
  connect(address: string, port: number): Promise<Duplex>;
}

function hostNetwork(): Network {
  return {
    get subnets() {
      const interfaces = Object.values(networkInterfaces()).flatMap(entries => (entries ?? []).flatMap(entry => entry.cidr ? [entry.cidr] : []));
      return interfaces.concat(process.env.ABU_HOST_SUBNETS?.split(',') ?? []);
    },
    resolve: async host => (await lookup(host, { all: true })).map(record => record.address),
    connect: async (address, port) => {
      const socket = connect({ host: address, port });
      await once(socket, 'connect');
      return socket;
    },
  };
}

function endResponse(socket: Duplex, status: string) {
  socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

function forwardedHeaders(headers: IncomingHttpHeaders) {
  const filtered = { ...headers };
  for (const key of ['connection', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'keep-alive',
    'transfer-encoding', 'te', 'trailer', 'upgrade', ...(headers.connection ?? '').toLowerCase().split(',')]) {
    delete filtered[key.trim()];
  }
  return filtered;
}

// The daemon consumes the per-environment counts when it records task activity.
const visits = new Map<string, Map<string, number>>();
export function takeEgressDomains(envId: string): Record<string, number> {
  const counts = visits.get(envId);
  visits.delete(envId);
  return Object.fromEntries(counts ?? []);
}

export class EgressProxy {
  private readonly server = createServer();
  private readonly network: Network;
  private readonly envId: string;

  constructor(envId: string, network = hostNetwork()) {
    this.envId = envId;
    this.network = network;
    this.server.on('connect', (req, client, head) => {
      // The HTTP server hands the connection over without listeners. Its failure closes this connection alone.
      client.on('error', () => client.destroy());
      const authority = req.url ?? '';
      if (!/^(?:\[[\da-f:]+\]|[\w.-]+):\d{1,5}$/iu.test(authority) || !URL.canParse('http://' + authority)) {
        endResponse(client, '400 Bad Request');
        return;
      }
      const target = new URL('http://' + authority);
      void this.dial(target).then(upstream => {
        if (!upstream) return endResponse(client, '403 Forbidden');
        if (client.destroyed) { upstream.destroy(); return; }
        client.once('close', () => upstream.destroy());
        upstream.once('error', () => client.destroy());
        client.once('error', () => upstream.destroy());
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        client.pipe(upstream).pipe(client);
      }, () => endResponse(client, '502 Bad Gateway'));
    });
    this.server.on('request', (req, res) => {
      const url = req.url ?? '';
      if (!URL.canParse(url)) { res.writeHead(400).end(); return; }
      const target = new URL(url);
      if (target.protocol !== 'http:' || target.username || target.password || target.hash) {
        res.writeHead(400).end(); return;
      }
      void this.dial(target).then(socket => {
        if (!socket) { res.writeHead(403).end(); return; }
        if (res.destroyed) { socket.destroy(); return; }
        const upstream = request({
          method: req.method, hostname: target.hostname, port: Number(target.port || 80),
          path: target.pathname + target.search, headers: { ...forwardedHeaders(req.headers), host: target.host },
          createConnection: () => socket,
        }, reply => {
          res.writeHead(reply.statusCode!, forwardedHeaders(reply.headers));
          reply.once('error', () => res.destroy());
          reply.pipe(res);
        });
        res.once('close', () => upstream.destroy());
        upstream.once('error', () => {
          if (res.headersSent) res.destroy();
          else res.writeHead(502).end();
        });
        req.pipe(upstream);
      }, () => res.writeHead(502).end());
    });
    this.server.on('upgrade', (_req, socket) => {
      socket.on('error', () => socket.destroy());
      endResponse(socket, '400 Bad Request');
    });
    this.server.on('clientError', (_error, socket) => endResponse(socket, '400 Bad Request'));
  }

  private async dial(url: URL) {
    const host = url.hostname.replace(/^\[|\]$/gu, '');
    const literal = isIP(host) !== 0;
    const answers = literal ? [host] : await this.network.resolve(host);
    const [address] = permittedAddresses(answers, this.network.subnets);
    if (!address) return undefined;
    const socket = await this.network.connect(address, Number(url.port || (url.protocol === 'https:' ? 443 : 80)));
    if (literal) return socket;
    const counts = visits.get(this.envId) ?? new Map<string, number>();
    counts.set(host, (counts.get(host) ?? 0) + 1);
    visits.set(this.envId, counts);
    return socket;
  }

  accept(stream: Duplex) { this.server.emit('connection', stream); }

  /**
   * A TCP connection to a permitted address of `url`'s host, the same dial as the
   * environment's own requests; `undefined` when the host has no permitted address.
   */
  open(url: URL): Promise<Duplex | undefined> { return this.dial(url); }
  domains(): Record<string, number> { return Object.fromEntries(visits.get(this.envId) ?? []); }

  /** One HTTP request through the same numeric-address dial, within the limits of `env.fetch` unless the daemon names others. */
  fetch(input: EnvFetchRequest, limits?: EnvFetchLimits) {
    return fetchThroughEgress(input, url => this.dial(url), limits);
  }
}
