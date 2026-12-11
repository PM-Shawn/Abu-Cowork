import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { dirname, join } from 'node:path';
import { duplexPair } from 'node:stream';
import { promisify } from 'node:util';
import { EgressProxy } from './egressProxy';

const exec = promisify(execFile);
export const wheelName = 'w6probe-1.0-py3-none-any.whl';
// The test package installs into directories of several Debian packages and through the /lib link of merged /usr.
export const debPaths = ['usr/share/w6probe/payload', 'usr/games/w6probe', 'usr/local/share/w6probe/payload',
  'lib/w6probe/payload', 'opt/w6probe/payload', 'var/lib/w6probe/payload', 'etc/w6probe/payload'];

// These package origins run on in-memory streams. All client traffic still
// crosses envd, the daemon's HTTP parser and its DNS/address policy.
export async function packageFixture(dir: string) {
  const content = new Map<string, Buffer>();
  for (const path of ['curl-http', 'curl-https', 'node']) content.set('/' + path, Buffer.from(path));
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
  await writeFile(join(dir, 'package/index.js'), 'module.exports = "w6-npm";\n');
  await run('tar', ['czf', 'npm.tgz', 'package']);
  content.set('/npm.tgz', await readFile(join(dir, 'npm.tgz')));

  await mkdir(join(dir, 'deb/DEBIAN'), { recursive: true });
  const fields = 'Package: w6probe\nVersion: 1.0\nArchitecture: all\nMaintainer: W6 <test@example.invalid>\nDescription: W6 test package\n';
  await writeFile(join(dir, 'deb/DEBIAN/control'), fields);
  for (const path of debPaths) {
    await mkdir(dirname(join(dir, 'deb', path)), { recursive: true });
    await writeFile(join(dir, 'deb', path), 'w6-debian\n');
  }
  await run('dpkg-deb', ['--root-owner-group', '--build', 'deb', 'w6probe.deb']);
  const deb = await readFile(join(dir, 'w6probe.deb'));
  content.set('/apt/w6probe.deb', deb);
  content.set('/apt/Packages', Buffer.from(fields + 'Filename: ./w6probe.deb\nSize: ' + deb.length +
    '\nSHA256: ' + createHash('sha256').update(deb).digest('hex') + '\n\n'));

  await run('git', ['init', '--template=', '--object-format=sha1', '--initial-branch=main', 'origin']);
  await writeFile(join(dir, 'origin/payload'), 'w6-git\n');
  await run('git', ['-C', 'origin', 'add', 'payload']);
  await exec('git', ['-C', 'origin', '-c', 'user.name=W6', '-c', 'user.email=w6@example.invalid',
    '-c', 'core.hooksPath=/dev/null', 'commit', '--no-gpg-sign', '-m', 'fixture'], {
    cwd: dir, env: { ...process.env, GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z' },
  });
  const commit = (await run('git', ['-C', 'origin', 'rev-parse', 'HEAD'])).stdout.trim();
  await run('git', ['-C', 'origin', 'update-server-info']);
  const objects = (await run('git', ['-C', 'origin', 'rev-list', '--objects', '--no-object-names', 'HEAD'])).stdout.trim().split('\n');
  for (const file of ['HEAD', 'info/refs', 'objects/info/packs', ...objects.map(id => 'objects/' + id.slice(0, 2) + '/' + id.slice(2))]) {
    content.set('/repo.git/' + file, await readFile(join(dir, 'origin/.git', file)));
  }
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=w6.test',
    '-addext', 'subjectAltName=DNS:w6.test', '-keyout', 'key.pem', '-out', 'cert.pem']);
  const cert = await readFile(join(dir, 'cert.pem'));
  const requests = new Map<string, string[]>();
  const serve = (id: string, scheme: string): RequestListener => (req, res) => {
    const path = new URL(req.url!, 'http://w6.test').pathname;
    const data = content.get(path);
    if (data) {
      const log = requests.get(id) ?? [];
      log.push(scheme + ' ' + path);
      requests.set(id, log);
    }
    res.writeHead(data ? 200 : 404, { 'content-length': data?.length ?? 0, connection: 'close' });
    res.end(data);
  };
  const key = await readFile(join(dir, 'key.pem'));
  const proxy = (id: string) => {
    const http = createServer(serve(id, 'http'));
    const tls = createHttpsServer({ key, cert }, serve(id, 'https'));
    return new EgressProxy(id, {
      subnets: ['11.22.33.0/24'],
      resolve: async host => host === 'w6.test' ? ['10.2.3.4', '8.8.8.8'] : [],
      connect: async (address, port) => {
        if (address !== '8.8.8.8' || ![80, 443].includes(port)) throw new Error('Unexpected test destination');
        const [client, origin] = duplexPair();
        (port === 443 ? tls : http).emit('connection', origin);
        return client;
      },
    });
  };
  function takeRequests(id: string) {
    const log = requests.get(id) ?? [];
    requests.delete(id);
    return log;
  }
  return { cert, proxy, commit, takeRequests };
}
