import { BlockList, isIP } from 'node:net';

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
