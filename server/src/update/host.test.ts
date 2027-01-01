import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { create } from 'tar';
import { testDir } from '../testing/fixtures';
import { installAndActivate, installedEnvctlProtocol } from './host';

async function signedRelease(root: string, envctlProtocol: number) {
  const source = join(root, 'source');
  mkdirSync(join(source, 'usr/local/bin'), { recursive: true });
  writeFileSync(join(source, 'content'), 'release data');
  writeFileSync(join(source, 'usr/local/bin/envd'), '\x7fELF');
  const archive = join(root, 'release.tar.zst');
  await create({ file: archive, cwd: source, zstd: true }, ['content', 'usr']);
  const contents = readFileSync(archive);
  const files = Object.fromEntries(['server', 'task', 'connector'].map(kind => [
    `abu-${kind}-1.3.0-linux-x64${kind === 'server' ? '' : '-rootfs'}.tar.zst`,
    { version: '1.3.0', size: contents.length, sha256: createHash('sha256').update(contents).digest('hex') },
  ]));
  const manifest = Buffer.from(JSON.stringify({ version: '1.3.0', imageVersion: 'v1-d3-d0', issuedAt: '2026-12-01T00:00:00.000Z', envctlProtocol, files }));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const signature = sign(null, manifest, privateKey);
  return {
    publicKey, base: new URL('https://release.example/'),
    get: async (url: URL) => new Response(url.pathname.endsWith('.sig') ? signature : url.pathname.endsWith('.json') ? manifest : contents),
  };
}

function installation(root: string, protocol: number | undefined) {
  const install = join(root, 'opt');
  const images = join(root, 'images');
  const tools = join(install, 'installed-tools');
  for (const path of [images, tools, join(install, 'versions/1.2.0')]) mkdirSync(path, { recursive: true });
  symlinkSync('versions/1.2.0', join(install, 'current'));
  if (protocol !== undefined) writeFileSync(join(tools, 'envctl-protocol.json'), JSON.stringify({ version: protocol }) + '\n');
  return { install, images, tools };
}

it.each([[undefined, 3], [1, 3], [2, 3], [2, 2], [3, 2], [3, 1], [3, 4]] as const)(
  'leaves the installation untouched when abu-envctl %s cannot serve server protocol %s', async (installed, required) => {
    const dir = testDir();
    try {
      const paths = installation(dir.path, installed);
      const release = await signedRelease(dir.path, required);
      let confirmed = false;
      const outcome = await installAndActivate({ from: '1.2.0', to: '1.3.0', ...paths, architecture: 'x64', ...release,
        confirmPending: async () => { confirmed = true; } });
      expect(outcome).toBe('installCommandRequired');
      expect(confirmed).toBe(false);
      expect(readdirSync(join(paths.install, 'versions'))).toEqual(['1.2.0']);
      expect(readdirSync(paths.images)).toEqual([]);
      expect(readlinkSync(join(paths.install, 'current'))).toBe('versions/1.2.0');
      expect(existsSync(join(paths.install, 'previous'))).toBe(false);
    } finally { dir.remove(); }
  });

it.skipIf(process.platform === 'win32')('installs and switches to a release whose envctl protocol the installed abu-envctl speaks', async () => {
  for (const installed of [3, 4]) {
    const dir = testDir();
    try {
      const paths = installation(dir.path, installed);
      const release = await signedRelease(dir.path, 3);
      let manifests = 0;
      let confirmed = false;
      const outcome = await installAndActivate({ from: '1.2.0', to: '1.3.0', ...paths, architecture: 'x64', ...release,
        get(url) {
          if (url.pathname.endsWith('.json')) manifests++;
          return release.get(url);
        },
        confirmPending: async () => { confirmed = true; } });
      expect(outcome).toBe('activated');
      expect(manifests).toBe(1);
      expect(confirmed).toBe(true);
      expect(readFileSync(join(paths.install, 'current/content'), 'utf8')).toBe('release data');
      expect(readlinkSync(join(paths.install, 'previous'))).toBe('versions/1.2.0');
    } finally { dir.remove(); }
  }
});

it('reads the protocol of the installed abu-envctl and refuses a protocol file it cannot read', () => {
  const dir = testDir();
  try {
    expect(installedEnvctlProtocol(dir.path)).toBe(0);
    const file = join(dir.path, 'envctl-protocol.json');
    writeFileSync(file, '{"version":4}\n');
    expect(installedEnvctlProtocol(dir.path)).toBe(4);
    for (const invalid of ['{"version":0}', '{"version":"4"}', '{}', 'four']) {
      writeFileSync(file, invalid);
      expect(() => installedEnvctlProtocol(dir.path)).toThrow();
    }
  } finally { dir.remove(); }
});
