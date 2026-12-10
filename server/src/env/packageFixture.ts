import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { promisify } from 'node:util';
import { EgressProxy } from './egressProxy';

const exec = promisify(execFile);
export const wheelName = 'w6probe-1.0-py3-none-any.whl';

// These package origins run on in-memory streams. All client traffic still
// crosses envd, the daemon's HTTP parser and its DNS/address policy.
export async function packageFixture(dir: string) {
  const content = new Map<string, Buffer>([['/ok', Buffer.from('w6-ok')]]);
  const run = (program: string, args: string[]) => exec(program, args, { cwd: dir });
  const wheelInfo = 'w6probe-1.0.dist-info';
  await mkdir(join(dir, wheelInfo));
  await writeFile(join(dir, 'w6probe.py'), 'value = 42\n');
  await writeFile(join(dir, wheelInfo, 'METADATA'), 'Metadata-Version: 2.1\nName: w6probe\nVersion: 1.0\n');
  await writeFile(join(dir, wheelInfo, 'WHEEL'), 'Wheel-Version: 1.0\nGenerator: W6\nRoot-Is-Purelib: true\nTag: py3-none-any\n');
  await writeFile(join(dir, wheelInfo, 'RECORD'), ['w6probe.py', ...['METADATA', 'WHEEL', 'RECORD'].map(f => wheelInfo + '/' + f)].map(f => f + ',,\n').join(''));
  await run('python3', ['-m', 'zipfile', '-c', wheelName, 'w6probe.py', wheelInfo]);
  content.set('/' + wheelName, await readFile(join(dir, wheelName)));

  await mkdir(join(dir, 'package'));
  await writeFile(join(dir, 'package/package.json'), JSON.stringify({ name: 'w6probe', version: '1.0.0' }));
  await run('tar', ['czf', 'npm.tgz', 'package']);
  content.set('/npm.tgz', await readFile(join(dir, 'npm.tgz')));

  await mkdir(join(dir, 'deb/DEBIAN'), { recursive: true });
  const fields = 'Package: w6probe\nVersion: 1.0\nArchitecture: all\nMaintainer: W6 <test@example.invalid>\nDescription: W6 test package\n';
  await writeFile(join(dir, 'deb/DEBIAN/control'), fields);
  await run('dpkg-deb', ['--root-owner-group', '--build', 'deb', 'w6probe.deb']);
  const deb = await readFile(join(dir, 'w6probe.deb'));
  content.set('/apt/w6probe.deb', deb);
  content.set('/apt/Packages', Buffer.from(fields + 'Filename: ./w6probe.deb\nSize: ' + deb.length +
    '\nSHA256: ' + createHash('sha256').update(deb).digest('hex') + '\n\n'));

  await run('git', ['init', '--bare', '--initial-branch=main', 'repo.git']);
  await run('git', ['-C', 'repo.git', 'update-server-info']);
  for (const file of ['HEAD', 'info/refs', 'objects/info/packs']) content.set('/repo.git/' + file, await readFile(join(dir, 'repo.git', file)));
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=w6.test',
    '-addext', 'subjectAltName=DNS:w6.test', '-keyout', 'key.pem', '-out', 'cert.pem']);
  const cert = await readFile(join(dir, 'cert.pem'));
  const serve: RequestListener = (req, res) => {
    const path = new URL(req.url!, 'http://w6.test').pathname;
    const data = content.get(path);
    res.writeHead(data ? 200 : 404, { 'content-length': data?.length ?? 0, connection: 'close' });
    res.end(data);
  };
  const http = createServer(serve);
  const tls = createHttpsServer({ key: await readFile(join(dir, 'key.pem')), cert }, serve);
  const proxy = (id: string) => new EgressProxy(id, {
    subnets: ['11.22.33.0/24'],
    resolve: async host => host === 'w6.test' ? ['10.2.3.4', '8.8.8.8'] : [],
    connect: async (address, port) => {
      if (address !== '8.8.8.8' || ![80, 443].includes(port)) throw new Error('Unexpected test destination');
      const [client, origin] = duplexPair();
      (port === 443 ? tls : http).emit('connection', origin);
      return client;
    },
  });
  return { cert, proxy };
}
