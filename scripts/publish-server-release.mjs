import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import gt from 'semver/functions/gt.js';

const MANIFEST = 'latest.json';
// Clients read the manifest and then its signatures, so the manifest is written last.
const POINTERS = ['latest.json.sig', 'latest.json.sshsig', MANIFEST];

/**
 * The files of a release by how they are stored: `versioned` names never change their bytes,
 * and `current` names are replaced by every release.
 */
export function filesOf(manifest) {
  const names = Object.keys(manifest.files);
  const versioned = names.filter(name => name.includes(`-${manifest.version}-`) || name.startsWith('debian-12-genericcloud-'));
  return { versioned, current: names.filter(name => !versioned.includes(name)) };
}

async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * Publishes the release in `directory` through `storage`:
 * - `read(name, destination)` downloads a file as a user does and answers false when there is none;
 * - `write(name, source, { immutable })` uploads one, and refuses to replace an immutable one;
 * - `remove(name)` deletes one;
 * - `readableByPages(name)` tells whether a page of another origin may read it.
 * Versioned files go first. When a later step fails, the files the release replaced are put back.
 */
export async function publishServerRelease(directory, storage, scratch) {
  const manifest = JSON.parse(await readFile(join(directory, MANIFEST), 'utf8'));
  const { versioned, current } = filesOf(manifest);
  for (const name of [...versioned, ...current]) {
    if (await digest(join(directory, name)) !== manifest.files[name].sha256) throw new Error(`${name} differs from the signed manifest`);
  }
  let count = 0;
  const copy = () => join(scratch, String(count++));

  const published = copy();
  if (await storage.read(MANIFEST, published)) {
    const { version } = JSON.parse(await readFile(published, 'utf8'));
    if (gt(version, manifest.version)) throw new Error(`Server release ${version} is newer than ${manifest.version}`);
  }

  for (const name of versioned) {
    const stored = copy();
    if (!await storage.read(name, stored)) {
      await storage.write(name, join(directory, name), { immutable: true });
      if (!await storage.read(name, stored)) throw new Error(`${name} is missing after its upload`);
    }
    if (await digest(stored) !== manifest.files[name].sha256) throw new Error(`The stored ${name} has other contents`);
    await rm(stored);
  }

  const replaced = [];
  for (const name of [...current, ...POINTERS]) {
    const backup = copy();
    replaced.push({ name, backup: await storage.read(name, backup) ? backup : null });
  }
  const written = [];
  try {
    for (const entry of replaced) {
      written.unshift(entry);
      await storage.write(entry.name, join(directory, entry.name), { immutable: false });
      const stored = copy();
      if (!await storage.read(entry.name, stored) || await digest(stored) !== await digest(join(directory, entry.name))) {
        throw new Error(`The stored ${entry.name} differs from the release`);
      }
    }
    if (!await storage.readableByPages(MANIFEST)) {
      throw new Error(`${MANIFEST} has no Access-Control-Allow-Origin header: add a CORS rule for GET to the storage`);
    }
  } catch (error) {
    // The manifest was written last, so it goes back first.
    const restored = await Promise.allSettled(written.map(({ name, backup }) =>
      backup === null ? storage.remove(name) : storage.write(name, backup, { immutable: false })));
    const failed = restored.filter(result => result.status === 'rejected').map(result => result.reason);
    throw failed.length === 0 ? error : new AggregateError([error, ...failed], 'The server release failed and the previous one could not be put back');
  }
}

/** The OSS bucket folder `target`, which users read at `base`. */
function ossStorage(target, base) {
  const run = (command, args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  const address = name => `${base}/${name}?release=${process.env.GITHUB_RUN_ID ?? process.pid}-${performance.now()}`;
  return {
    async read(name, destination) {
      const status = run('curl', ['-sS', '--retry', '5', '--retry-all-errors', '-o', destination, '-w', '%{http_code}', address(name)]);
      if (status === '200') return true;
      await rm(destination, { force: true });
      if (status === '404') return false;
      throw new Error(`Could not read ${name}: HTTP ${status}`);
    },
    async write(name, source, { immutable }) {
      run('ossutil', ['cp', source, `${target}/${name}`, '-f', '--meta', immutable ? 'X-Oss-Forbid-Overwrite:true' : 'Cache-Control:no-cache']);
    },
    async remove(name) {
      run('ossutil', ['rm', `${target}/${name}`, '-f']);
    },
    async readableByPages(name) {
      const headers = run('curl', ['-fsS', '--retry', '5', '-o', '/dev/null', '-D', '-', '-H', 'Origin: https://localhost', address(name)]);
      return /^access-control-allow-origin:/im.test(headers);
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { release: { type: 'string' }, target: { type: 'string' }, base: { type: 'string' } } });
  if (!values.release || !values.target || !values.base) throw new Error('Pass --release, --target and --base');
  const scratch = await mkdtemp(join(resolve(values.release), '..', 'server-publish-'));
  await publishServerRelease(resolve(values.release), ossStorage(values.target, values.base), scratch);
  await rm(scratch, { recursive: true });
}
