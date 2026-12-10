import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { BlockList, connect, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { Duplex } from 'node:stream';
import { fetchThroughEgress, type EnvFetchRequest } from './egressFetch';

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
  if (!answers.length) throw new Error('Empty DNS answer');
  const blocked = new BlockList();
  for (const cidr of [...reserved, ...hostSubnets]) {
    const [address, bits, ...extra] = cidr.split('/');
    const family = isIP(address);
    if (!family || !bits || /\D/u.test(bits) || extra.length) throw new Error('Invalid host subnet');
    blocked.addSubnet(address, Number(bits), family === 4 ? 'ipv4' : 'ipv6');
  }
  for (const address of answers) {
    const family = isIP(address);
    if (!family || address.includes('%') || (family === 6 && !globalIPv6.check(address, 'ipv6')) ||
        blocked.check(address, family === 4 ? 'ipv4' : 'ipv6')) throw new Error('Egress address denied');
  }
  return [...answers];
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

const visits = new Map<string, Map<string, number>>();
export function takeEgressDomains(envId: string): Record<string, number> {
  const counts = visits.get(envId);
  visits.delete(envId);
  return Object.fromEntries(counts ?? []);
}

export class EgressProxy {
  private readonly network: Network;
  private readonly envId: string;

  constructor(envId: string, network = hostNetwork()) {
    this.envId = envId;
    this.network = network;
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

  fetch(input: EnvFetchRequest) {
    return fetchThroughEgress(input, url => this.dial(url));
  }
}
