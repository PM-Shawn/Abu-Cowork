import type { KeyObject } from 'node:crypto';
import { constants, existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { z } from 'zod';
import gt from 'semver/functions/gt.js';
import { fetchUpdate, installVerifiedRelease, releaseArtifacts, type Download } from './check';
import { activateUpdate, pruneOldVersions, syncFile } from './install';
import { releaseConfiguration } from './releaseConfig';

const version = z.string().regex(/^\d+\.\d+\.\d+(?:[.-][a-zA-Z0-9.-]+)?$/u).max(128);
const request = z.strictObject({ from: version, to: version });
const install = '/opt/abu';
const data = '/var/lib/abu';
const readDirectory = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

const envctlProtocol = z.strictObject({ version: z.int().positive() });

/**
 * The protocol of the abu-envctl the install command put in place, from the file it installed
 * beside it; an abu-envctl installed before protocol numbers has no file and counts as 0.
 */
export function installedEnvctlProtocol(tools: string): number {
  const file = join(tools, 'envctl-protocol.json');
  if (!existsSync(file)) return 0;
  return envctlProtocol.parse(JSON.parse(readFileSync(file, 'utf8'))).version;
}

/** `installCommandRequired`: the helper refused the release before it changed any installed file. */
export type Activation = 'activated' | 'installCommandRequired';

/**
 * abu-envctl, the supervisor and runsc change only through the install command, so a release
 * that needs a newer abu-envctl protocol is refused before anything is installed or switched.
 */
export async function installAndActivate(input: {
  from: string; to: string; install: string; images: string; tools: string; architecture: 'x64' | 'arm64';
  base: URL; publicKey: KeyObject; get: Download; confirmPending: () => Promise<void>;
}): Promise<Activation> {
  const manifest = await fetchUpdate(input.base, input.publicKey, input.get);
  const installed = installedEnvctlProtocol(input.tools);
  if (manifest.envctlProtocol > installed || (installed >= 2 && manifest.envctlProtocol < 2)) return 'installCommandRequired';
  await installVerifiedRelease({ install: input.install, images: input.images, base: input.base, publicKey: input.publicKey,
    version: input.to, architecture: input.architecture, get: input.get });
  await input.confirmPending();
  activateUpdate(input.install, input.from, input.to);
  return 'activated';
}

async function apply(input: unknown): Promise<Activation> {
  const { from, to } = request.parse(input);
  const release = releaseConfiguration();
  if (!release) throw new Error('Missing pinned release public key');
  if (!gt(to, from) || realpathSync(join(install, 'current')) !== join(install, 'versions', from)) {
    throw new Error('Unexpected current release');
  }
  const architecture = process.arch;
  if (architecture !== 'x64' && architecture !== 'arm64') throw new Error('Unsupported architecture');
  const allowed = new Set(['latest.json', 'latest.json.sig', ...releaseArtifacts(to, architecture).map(item => item.name)]);
  // Anchor each service-owned component to its open directory for the entire copy.
  const update = await open(join(data, 'update'), readDirectory);
  try {
    const directory = await open(`/proc/self/fd/${update.fd}/release-${to}`, readDirectory);
    try {
      return await installAndActivate({ from, to, install, images: join(data, 'images'), tools: join(install, 'installed-tools'),
        architecture, ...release, get: async url => {
          const name = basename(url.pathname);
          if (!allowed.has(name)) throw new Error('Unexpected artifact name');
          const file = await open(`/proc/self/fd/${directory.fd}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          const info = await file.stat();
          if (!info.isFile() || info.nlink !== 1 || info.uid === 0) {
            await file.close();
            throw new Error('Invalid staged artifact');
          }
          return new Response(Readable.toWeb(file.createReadStream()) as ReadableStream<Uint8Array<ArrayBuffer>>);
        }, confirmPending: async () => {
          const pending = await open(`/proc/self/fd/${update.fd}/activating`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const info = await pending.stat();
            const bytes = Buffer.alloc(1025);
            if (!info.isFile() || info.uid === 0 || info.size > 1024 ||
                (await pending.read(bytes)).bytesRead !== info.size) throw new Error('Invalid update marker');
            const marker = request.parse(JSON.parse(bytes.toString('utf8', 0, info.size)));
            if (marker.from !== from || marker.to !== to) throw new Error('Update request is no longer pending');
          } finally { await pending.close(); }
        } });
    } finally { await directory.close(); }
  } finally { await update.close(); }
}

function prune() {
  if (!existsSync(join(install, 'previous')) || existsSync(join(data, 'update/pending')) || existsSync(join(data, 'update/activating'))) return;
  const name = basename(realpathSync(join(install, 'current')));
  const record = join(install, 'healthy-version.json');
  const healthy = existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')) : undefined;
  const now = Date.now();
  if (healthy?.version === name) pruneOldVersions(install, healthy.at, now);
  else {
    writeFileSync(record + '.next', JSON.stringify({ version: name, at: now }), { mode: 0o600, flush: true });
    renameSync(record + '.next', record);
    syncFile(install);
  }
}

if (import.meta.main) {
  if (process.argv[2] === '--prune') prune();
  else {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 1024) throw new Error('Update request exceeds 1024 bytes');
      chunks.push(chunk);
    }
    process.stdout.write(await apply(JSON.parse(Buffer.concat(chunks).toString('utf8'))) + '\n');
  }
}
