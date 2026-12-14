import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { createReadStream, lstatSync } from 'node:fs';
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { build } from 'esbuild';
import { buildWorker } from './build-worker.mjs';

const root = resolve(import.meta.dirname, '..');
const server = join(root, 'server');
const nodeVersion = '24.14.0';
const runscVersion = '20261207.1';
const envctlProtocolFile = join(server, 'envctl/protocol.json');
const envctlProtocol = JSON.parse(await readFile(envctlProtocolFile, 'utf8')).version;
if (!Number.isSafeInteger(envctlProtocol) || envctlProtocol < 3) throw new Error('Environment inspection, recreation and isolated accounts require envctl protocol 3');
const main = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const opts = parseArgs({ args: main ? process.argv.slice(2) : [], options: {
  arch: { type: 'string' },
  envctl: { type: 'string' },
  'link-native': { type: 'string' },
  assets: { type: 'string' },
} }).values;

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} before generating a release`);
  return value;
}

function releaseBase(value) {
  const url = new URL(value.trim());
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) ||
      url.username || url.password || url.search || url.hash || /['"\x60]/.test(url.href)) {
    throw new Error('Download bases must be HTTPS URLs or local HTTP URLs without credentials, queries or fragments');
  }
  return url.href.replace(/\/+$/, '');
}
const arch = opts.arch ?? process.arch;
if (arch !== 'x64' && arch !== 'arm64') throw new Error('--arch must be x64 or arm64');
const nativeHost = process.platform === 'linux' && process.arch === arch;
const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
const locked = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8')).packages;
const sharpVersion = locked['node_modules/sharp'].version;
if (!/^[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$/.test(version)) throw new Error('Invalid server version');
// The environment drivers use the same identifier for the rootfs directory and Docker tag.
const imageVersion = `v${version.replaceAll('-', '-h').replaceAll('.', '-d')}`;
if (imageVersion.length > 128) throw new Error('Environment image identifier exceeds 128 characters');

function run(command, args, cwd = root) {
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

async function digest(file, algorithm) {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function verifiedDownload(base, file, checksum, algorithm, directory) {
  const path = join(directory, file);
  const checksums = join(directory, checksum);
  run('curl', ['-fsSL', '--proto', '=https', '--proto-redir', '=https', '-o', checksums, `${base}/${checksum}`]);
  const entry = (await readFile(checksums, 'utf8')).split('\n').find(line => line.trim().split(/\s+/)[1] === file);
  if (!entry) throw new Error(`Missing official checksum for ${file}`);
  run('curl', ['-fsSL', '--proto', '=https', '--proto-redir', '=https', '-o', path, `${base}/${file}`]);
  if (await digest(path, algorithm) !== entry.trim().split(/\s+/)[0]) throw new Error(`Checksum mismatch for ${file}`);
  return path;
}

async function publishHostTools(directory, output, architectures) {
  const winsw = 'https://github.com/winsw/winsw/releases/download/v2.14.2';
  const tools = [
    [winsw, 'WinSW-x64.exe', 'WinSW-x64.exe', '77bc980a0ad882ada588d7682ad4281fcdf4a540e6dd599e35d3a28d1f622448'],
    [winsw, 'WinSW-arm64.exe', 'WinSW-arm64.exe', '064557d9dc462d74b4e95cda12e0ceceb4be88a8d964723137b703433302a903'],
  ];
  for (const [base, name, artifact, checksum] of tools) {
    if (!architectures.some(cpu => name === `WinSW-${cpu}.exe`)) continue;
    const destination = join(output, artifact);
    const path = join(directory, name);
    run('curl', ['-fsSL', '--proto', '=https', '--proto-redir', '=https', '-o', path, `${base}/${name}`]);
    if (await digest(path, 'sha256') !== checksum) throw new Error(`Checksum mismatch for ${name}`);
    await rename(path, destination);
  }
  const token = JSON.parse(execFileSync('curl', ['-fsSL', '--proto', '=https', '--proto-redir', '=https',
    'https://ghcr.io/token?service=ghcr.io&scope=repository:homebrew/core/lima:pull'], { encoding: 'utf8' })).token;
  for (const [cpu, checksum] of Object.entries({
    x64: '2f04d37e54c94d413434f5e0ac74f52d7c2714df72f12198e86545b7aa71310d',
    arm64: '69ef12a79d1a2057073cdb7e659d6f903fc02cb816f49c856e032df853b549fa',
  })) {
    const bottle = join(directory, `ventura-${cpu}.tar.gz`);
    run('curl', ['-fsSL', '--proto', '=https', '--proto-redir', '=https', '-H', `Authorization: Bearer ${token}`,
      '-o', bottle, `https://ghcr.io/v2/homebrew/core/lima/blobs/sha256:${checksum}`]);
    if (await digest(bottle, 'sha256') !== checksum) throw new Error(`Invalid Ventura Lima 1.0.7 bottle for ${cpu}`);
    const tree = join(directory, cpu);
    await mkdir(tree);
    run('tar', ['-xzf', bottle, '-C', tree, 'lima/1.0.7/bin', 'lima/1.0.7/share']);
    const prefix = join(tree, 'lima/1.0.7');
    validateLima(join(prefix, 'bin/limactl'), cpu);
    if (architectures.includes(cpu)) run('tar', ['-czf', join(output, `lima-darwin-${cpu}.tar.gz`), '-C', prefix, '.']);
  }
}

export function validateLima(path, cpu) {
  const info = execFileSync('file', ['-b', path], { encoding: 'utf8' });
  if (!info.startsWith('Mach-O 64-bit') || !info.includes('executable') ||
      !info.includes(cpu === 'arm64' ? 'arm64' : 'x86_64')) throw new Error('Incorrect limactl architecture');
  const loads = process.platform === 'darwin'
    ? execFileSync('otool', ['-l', path], { encoding: 'utf8' })
    : execFileSync('llvm-objdump', ['--macho', '--private-headers', path], { encoding: 'utf8' });
  if (!supportsMacOS135(loads)) {
    throw new Error(`Lima ${cpu} requires an identified macOS deployment target at or below 13.5`);
  }
}

export function supportsMacOS135(loads) {
  const versions = [...loads.matchAll(/^\s*minos (\d+)\.(\d+)(?:\.(\d+))?\s*$/gm)];
  if (versions.length !== 1) return false;
  const [, major, minor, patch = '0'] = versions[0];
  return Number(major) < 13 || (Number(major) === 13 && (Number(minor) < 5 || (Number(minor) === 5 && Number(patch) === 0)));
}

function validateProgram(path, cpu, name) {
  const info = execFileSync('file', ['-b', path], { encoding: 'utf8' });
  if (!info.startsWith('ELF 64-bit') || !info.includes('executable') || !info.includes(cpu === 'x64' ? 'x86-64' : 'ARM aarch64')) {
    throw new Error(`Expected a Linux ${cpu} ELF executable for ${name}`);
  }
}

export function validateEnvctl(path, cpu) {
  validateProgram(path, cpu, 'abu-envctl');
}

// The installer copies the agent of the task image to a root-owned file that every environment starts.
export async function validateTaskAgent(archive, cpu, stage) {
  const listing = execFileSync('tar', ['-tf', archive], { encoding: 'utf8', maxBuffer: 64 * 1024 ** 2 });
  const entry = listing.split('\n').find(name => name.replace(/^\.\//, '') === 'usr/local/bin/envd');
  if (!entry) throw new Error(`Missing usr/local/bin/envd in ${basename(archive)}`);
  const path = join(stage, `envd-${cpu}`);
  await writeFile(path, execFileSync('tar', ['-xOf', archive, entry], { maxBuffer: 128 * 1024 ** 2 }));
  validateProgram(path, cpu, `envd of ${basename(archive)}`);
}

// runsc starts its sentry and helper programs from gvisor-bin/ beside its own file.
export async function checkGvisor(directory) {
  const entries = await readdir(join(directory, 'gvisor-bin'), { withFileTypes: true });
  if (!entries.some(entry => entry.name === 'gvisor_sentry')) throw new Error('Missing gvisor-bin/gvisor_sentry');
  for (const name of ['runsc', ...entries.map(entry => `gvisor-bin/${entry.name}`)]) {
    const info = await lstat(join(directory, name));
    if (!info.isFile() || (info.mode & 0o133) !== 0o111) throw new Error(`Expected an executable file for ${name}`);
  }
}

const sharpNatives = cpu => [`@img/sharp-linux-${cpu}`, `@img/sharp-libvips-linux-${cpu}`];

/** Resolves a dependency of `parentKey` in `packages` using npm's nearest-ancestor node_modules lookup. */
function resolveLockedDependency(packages, parentKey, depName) {
  let cursor = parentKey;
  for (;;) {
    const candidate = cursor ? `${cursor}/node_modules/${depName}` : `node_modules/${depName}`;
    if (packages[candidate]) return candidate;
    if (!cursor) throw new Error(`package-lock.json has no entry for ${depName} required by ${parentKey}`);
    const marker = cursor.lastIndexOf('/node_modules/');
    cursor = marker >= 0 ? cursor.slice(0, marker) : '';
  }
}

/**
 * Resolves `sharp` and all of its non-optional runtime dependencies from `package-lock.json` in
 * breadth-first order (parent packages before nested packages).
 */
export function sharpLockedPackages(packages = locked) {
  if (!packages['node_modules/sharp']) throw new Error('package-lock.json has no entry for node_modules/sharp');
  const ordered = [];
  const seen = new Set();
  const queue = ['node_modules/sharp'];
  while (queue.length > 0) {
    const key = queue.shift();
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(key);
    const deps = Object.keys(packages[key]?.dependencies ?? {});
    for (const depName of deps) queue.push(resolveLockedDependency(packages, key, depName));
  }
  return ordered;
}

function downloadHttps(url, destination) {
  run('curl', ['-fsSL', '--proto', '=https', '--proto-redir', '=https', '-o', destination, url]);
}

/** Downloads the tarball package-lock.json pins for `lockKey`, checks its sha512 integrity and unpacks it into `destination`. */
async function fetchLocked(lockKey, directory, destination, { packages = locked, download = downloadHttps } = {}) {
  const key = lockKey.startsWith('node_modules/') ? lockKey : `node_modules/${lockKey}`;
  const entry = packages[key];
  const [algorithm, expected] = entry?.integrity?.split('-') ?? [];
  if (!entry?.resolved || algorithm !== 'sha512' || !expected) throw new Error(`package-lock.json pins no sha512 tarball for ${key}`);
  const archive = join(directory, `${key.replaceAll('/', '-')}-${entry.version}.tgz`);
  download(entry.resolved, archive);
  if (Buffer.from(await digest(archive, 'sha512'), 'hex').toString('base64') !== expected) throw new Error(`Integrity mismatch for ${key}`);
  await mkdir(destination, { recursive: true });
  run('tar', ['-xzf', archive, '-C', destination, '--strip-components=1']);
}

/**
 * Puts sharp beside the worker, which scales images with it (`read_file`): sharp, its JS
 * dependencies resolved from package-lock.json, and the Linux `cpu` build of its addon and
 * libvips, all fetched with sha512 verification.
 */
export async function bundleSharp(program, cpu, directory, options = {}) {
  const packages = options.packages ?? locked;
  for (const lockKey of sharpLockedPackages(packages)) {
    await fetchLocked(lockKey, directory, join(program, lockKey), options);
  }
  await rm(join(program, 'node_modules/sharp/src/build/Release'), { recursive: true, force: true });
  for (const name of sharpNatives(cpu)) {
    await fetchLocked(`node_modules/${name}`, directory, join(program, 'node_modules', name), options);
  }
  await checkSharp(program, cpu);
}

function validateLibrary(path, cpu, name) {
  const info = execFileSync('file', ['-b', path], { encoding: 'utf8' });
  if (!info.startsWith('ELF 64-bit') || !info.includes('shared object') || !info.includes(cpu === 'x64' ? 'x86-64' : 'ARM aarch64')) {
    throw new Error(`Expected a Linux ${cpu} shared library for ${name}`);
  }
}

/** Ensures `relativePath` resolves inside `rootDir` with no symbolic link on any component from `rootDir` to the file. */
export function assertConfinedFile(rootDir, relativePath, label) {
  if (typeof relativePath !== 'string' || relativePath.includes('\\') || relativePath.includes('\u0000')) {
    throw new Error(`Invalid relative path for ${label}`);
  }
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(resolvedRoot, relativePath);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (rel === '' || rel.startsWith('..') || rel.startsWith('/') || rel.includes('\\') || /^[A-Za-z]:/u.test(rel)) {
    throw new Error(`${label} escapes the release directory`);
  }
  let cursor = resolvedRoot;
  const parts = rel.split('/').filter(Boolean);
  for (let index = 0; index < parts.length; index++) {
    cursor = join(cursor, parts[index]);
    const info = lstatSync(cursor, { throwIfNoEntry: false });
    if (!info) throw new Error(`Missing ${label}`);
    if (info.isSymbolicLink()) throw new Error(`Symbolic link in path for ${label}`);
    const isLast = index === parts.length - 1;
    if (!isLast && !info.isDirectory()) throw new Error(`Expected a directory in path for ${label}`);
    if (isLast && !info.isFile()) throw new Error(`Missing ${label}`);
  }
  return resolvedTarget;
}

/** Requires the sharp addon and libvips of the Linux `cpu` build in `program`. */
export async function checkSharp(program, cpu) {
  assertConfinedFile(program, 'node_modules/sharp/package.json', 'node_modules/sharp/package.json');
  if (lstatSync(join(program, 'node_modules/sharp/src/build/Release'), { throwIfNoEntry: false })) {
    throw new Error('Unexpected node_modules/sharp/src/build/Release in release');
  }
  const addon = `node_modules/@img/sharp-linux-${cpu}/lib/sharp-linux-${cpu}-${sharpVersion}.node`;
  validateLibrary(assertConfinedFile(program, addon, addon), cpu, addon);
  const libvips = `node_modules/@img/sharp-libvips-linux-${cpu}`;
  const libvipsPkg = assertConfinedFile(program, `${libvips}/package.json`, `${libvips}/package.json`);
  const binary = JSON.parse(await readFile(libvipsPkg, 'utf8')).exports?.['./binary'];
  if (typeof binary !== 'string' || binary.length === 0) throw new Error(`Missing exports['./binary'] in ${libvips}/package.json`);
  // Node reads an export target as a URL (percent escapes, `#`, `?`), so each segment is a plain file name.
  if (!binary.startsWith('./') || isAbsolute(binary)
    || binary.slice(2).split('/').some((part) => !/^[A-Za-z0-9_+-][A-Za-z0-9._+-]*$/.test(part))) {
    throw new Error(`Invalid exports['./binary'] path in ${libvips}/package.json: ${binary}`);
  }
  const resolvedProgram = resolve(program);
  const resolvedLibrary = resolve(resolvedProgram, libvips, binary);
  const relFromProgram = relative(resolvedProgram, resolvedLibrary);
  const relFromLibvips = relative(resolve(resolvedProgram, libvips), resolvedLibrary);
  if (relFromProgram === '' || relFromProgram.startsWith('..') || relFromLibvips === '' || relFromLibvips.startsWith('..')) {
    throw new Error(`Invalid exports['./binary'] path in ${libvips}/package.json: ${binary}`);
  }
  validateLibrary(assertConfinedFile(program, relFromProgram, relFromProgram), cpu, relFromProgram);
}

async function prepareNative(program, stage) {
  const crate = join(server, 'envctl');
  let envctl = opts.envctl;
  if (!envctl) {
    run('cargo', ['build', '--locked', '--release'], crate);
    const info = JSON.parse(execFileSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], { cwd: crate, encoding: 'utf8' }));
    envctl = join(info.target_directory, 'release', 'abu-envctl');
  }
  const addon = `abu-link-native.linux-${arch}-gnu.node`;
  const helper = join(program, 'supervisor/abu-envctl');
  await copyFile(envctl, helper);
  validateEnvctl(helper, arch);
  const addonDir = join(root, 'link-native');
  if (!opts['link-native'] && nativeHost) run(process.execPath, [join(addonDir, 'build.mjs')]);
  const source = opts['link-native'] ?? join(addonDir, addon);
  const platform = execFileSync('file', ['-b', source], { encoding: 'utf8' });
  if (!platform.startsWith('ELF 64-bit') || !platform.includes(arch === 'x64' ? 'x86-64' : 'ARM aarch64')) {
    throw new Error(`Pass --link-native with the Linux ${arch} binary built from link-native`);
  }
  const destination = join(program, 'node_modules/@abu/link-native');
  await mkdir(destination, { recursive: true });
  await copyFile(join(addonDir, 'index.cjs'), join(destination, 'index.cjs'));
  await copyFile(join(addonDir, 'package.json'), join(destination, 'package.json'));
  await copyFile(source, join(destination, addon));
  await bundleSharp(program, arch, stage);
}

export async function bundlePrograms(program, release) {
  await mkdir(join(program, 'bin'), { recursive: true });
  await mkdir(join(program, 'supervisor'), { recursive: true });
  run(process.execPath, [join(root, 'scripts/build-server.mjs')]);
  const define = release ? {
    __ABU_RELEASE_PUBLIC_KEY__: JSON.stringify(release.key),
    __ABU_RELEASE_CN__: JSON.stringify(release.cn),
    __ABU_RELEASE_GLOBAL__: JSON.stringify(release.global),
  } : {};
  await build({
    entryPoints: [join(server, 'dist/abu.mjs')],
    outfile: join(program, 'bin/abu-server.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    external: ['@abu/link-native'],
    define,
    // The package's `main` is a UMD build whose `require` calls the bundler cannot follow.
    alias: { 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' },
    banner: { js: "import { createRequire as __releaseRequire } from 'node:module';\nconst require = __releaseRequire(import.meta.url);" },
  });
  await buildWorker({ outfile: join(program, 'bin/abu-worker.mjs') });
  await cp(join(root, 'node_modules/playwright-core'), join(program, 'node_modules/playwright-core'), { recursive: true });
  await build({
    entryPoints: [join(server, 'src/update/dockerMain.ts')], outfile: join(program, 'bin/abu-docker-update.mjs'),
    format: 'esm', platform: 'node', target: 'node24', bundle: true,
  });
  await build({
    entryPoints: [join(server, 'src/update/host.ts')],
    outfile: join(program, 'supervisor/abu-update.mjs'),
    format: 'esm', platform: 'node', target: 'node24', bundle: true, define,
    loader: { '.sql': 'text' },
    // The release check reaches the link session, which parses JSONC: the same ESM build as the server's.
    alias: { 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' },
    banner: { js: "import { createRequire as __hostRequire } from 'node:module'; const require = __hostRequire(import.meta.url);" },
  });
  await build({
    entryPoints: [join(server, 'src/update/supervisor.ts')],
    outfile: join(program, 'supervisor/abu-supervisor.mjs'),
    format: 'esm',
    platform: 'node',
    target: 'node24',
    bundle: true,
  });
  await cp(join(server, 'migrations'), join(program, 'migrations'), { recursive: true });
  await cp(join(root, 'builtin-skills'), join(program, 'resources/builtin-skills'), { recursive: true });
  await copyFile(join(server, 'envctl/abu-envctl.service'), join(program, 'supervisor/abu-envctl.service'));
  // The install command copies supervisor/ to installed-tools; the update helper reads the protocol there.
  await writeFile(join(program, 'supervisor/envctl-protocol.json'), JSON.stringify({ version: envctlProtocol }) + '\n');
  await writeFile(join(program, 'bin/abu'), [
    '#!/bin/sh',
    'set -eu',
    'export ABU_ADMIN_SOCKET="${ABU_ADMIN_SOCKET:-/run/abu-admin/admin.sock}"',
    'program=$(dirname "$(readlink -f "$0")")',
    'export ABU_RESOURCE_DIR="${ABU_RESOURCE_DIR:-$(dirname "$program")/resources}"',
    'exec "$program/../node/bin/node" "$program/abu-server.mjs" "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
}

// SSHSIG lets Windows OpenSSH verify the same Ed25519 key and manifest bytes.
function wireString(value) {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function sshPublicBlob(publicKey) {
  return Buffer.concat([wireString('ssh-ed25519'), wireString(Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url'))]);
}

function sshManifest(manifest, key, publicKey) {
  const type = 'ssh-ed25519';
  const keyBlob = sshPublicBlob(publicKey);
  const magic = Buffer.from('SSHSIG');
  const common = [wireString('abu-release'), wireString(''), wireString('sha512')];
  const input = Buffer.concat([magic, ...common, wireString(createHash('sha512').update(manifest).digest())]);
  const signature = Buffer.concat([wireString(type), wireString(sign(null, input, key))]);
  const signed = Buffer.concat([magic, Buffer.from([0, 0, 0, 1]), wireString(keyBlob), ...common, wireString(signature)]);
  return `-----BEGIN SSH SIGNATURE-----\n${signed.toString('base64').match(/.{1,70}/g).join('\n')}\n-----END SSH SIGNATURE-----\n`;
}

async function release() {
  const bases = required('ABU_DOWNLOAD_BASES').split(',');
  if (bases.length !== 2) throw new Error('ABU_DOWNLOAD_BASES requires two URLs');
  const [cn, global] = bases.map(releaseBase);
  const key = createPrivateKey(await readFile(required('ABU_RELEASE_SIGNING_KEY')));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 release signing key');
  if (!opts.assets) throw new Error('Pass --assets with the target root filesystems and pinned Debian guest images');
  if (!opts.envctl && !nativeHost) throw new Error('Pass --envctl with the compiled Linux abu-envctl for this architecture');
  await mkdir(join(root, '.agent'), { recursive: true });
  const stage = await mkdtemp(join(root, '.agent/server-release-'));
  try {
    await buildRelease(stage, cn, global, key);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function buildRelease(stage, cn, global, key) {
  const target = join(root, '.agent/release');
  const publicKey = createPublicKey(key);
  const output = join(stage, 'release');
  await mkdir(output);
  const rootFiles = cpu => [
    `abu-task-${version}-linux-${cpu}-rootfs.tar.zst`,
    `abu-connector-${version}-linux-${cpu}-rootfs.tar.zst`,
    `abu-wsl-debian12-${cpu}.tar.gz`,
  ];
  const other = arch === 'x64' ? 'arm64' : 'x64';
  const companion = `abu-server-${version}-linux-${other}.tar.zst`;
  const inputs = new Set(await readdir(opts.assets));
  const both = [companion, ...rootFiles(other)].some(name => inputs.has(name));
  const architectures = both ? [arch, other] : [arch];
  const fileSystems = architectures.flatMap(rootFiles);
  for (const name of fileSystems) {
    const source = join(opts.assets, name);
    await copyFile(source, join(output, name));
    const requiredEntry = name.startsWith('abu-wsl') ? 'etc/debian_version' : 'usr/local/bin/envd';
    checkArchive(join(output, name), [requiredEntry]);
    if (name.startsWith('abu-task-')) {
      await validateTaskAgent(join(output, name), architectures.find(cpu => name.includes(`-linux-${cpu}-rootfs`)), stage);
    }
  }
  if (both) {
    const archive = join(output, companion);
    await copyFile(join(opts.assets, companion), archive);
    checkArchive(archive, programEntries(other));
    const helper = join(stage, 'companion-abu-envctl');
    await writeFile(helper, execFileSync('tar', ['-xOf', archive, './supervisor/abu-envctl'], { maxBuffer: 128 * 1024 ** 2 }));
    validateEnvctl(helper, other);
    const companionProgram = join(stage, 'companion-program');
    await mkdir(companionProgram);
    run('tar', ['-xf', archive, '-C', companionProgram, './node_modules/sharp', './node_modules/@img']);
    await checkSharp(companionProgram, other);
  }
  const template = parse(await readFile(join(server, 'install/lima-abu.yaml'), 'utf8'));
  const guestFiles = await prepareGuestImages(template, opts.assets, output, global);
  const sizes = await Promise.all(guestFiles.map(async name => `# ${name}: ${(await stat(join(output, name))).size} bytes`));
  await writeFile(join(output, 'lima-abu.yaml'), `${sizes.join('\n')}\n${stringify(template)}`);
  const program = join(stage, 'program');
  await mkdir(join(program, 'bin'), { recursive: true });
  await mkdir(join(program, 'supervisor'), { recursive: true });
  await mkdir(join(program, 'node/bin'), { recursive: true });
  await prepareNative(program, stage);
  await bundlePrograms(program, { cn, global, key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') });

  const nodeName = `node-v${nodeVersion}-linux-${arch}`;
  const node = await verifiedDownload(`https://nodejs.org/dist/v${nodeVersion}`, `${nodeName}.tar.xz`, 'SHASUMS256.txt', 'sha256', stage);
  run('tar', ['-xJf', node, '-C', stage, `${nodeName}/bin/node`, `${nodeName}/LICENSE`]);
  await copyFile(join(stage, nodeName, 'bin/node'), join(program, 'node/bin/node'));
  await copyFile(join(stage, nodeName, 'LICENSE'), join(program, 'node/LICENSE'));

  const gvisor = await verifiedDownload(
    `https://storage.googleapis.com/gvisor/releases/release/${runscVersion}/${arch === 'x64' ? 'x86_64' : 'aarch64'}`,
    'gvisor.tar.zstd', 'gvisor.tar.zstd.sha512', 'sha512', stage,
  );
  const runscTar = join(stage, 'gvisor.tar');
  run('zstd', ['-dq', gvisor, '-o', runscTar]);
  run('tar', ['-xf', runscTar, '-C', join(program, 'supervisor')]);
  await checkGvisor(join(program, 'supervisor'));
  for (const name of ['bin/abu', 'node/bin/node', 'supervisor/runsc', 'supervisor/abu-envctl']) {
    await chmod(join(program, name), 0o755);
  }
  const artifact = `abu-server-${version}-linux-${arch}.tar.zst`;
  const tar = join(stage, 'program.tar');
  run('tar', ['-cf', tar, '-C', program, '.']);
  run('zstd', ['-q', tar, '-o', join(stage, artifact)]);
  await rename(join(stage, artifact), join(output, artifact));
  checkArchive(join(output, artifact), programEntries(arch));

  const assetNames = [
    artifact, ...(both ? [companion] : []), ...fileSystems, ...guestFiles, 'lima-abu.yaml',
    ...architectures.flatMap(cpu => [`lima-darwin-${cpu}.tar.gz`, `WinSW-${cpu}.exe`]),
  ];
  await publishHostTools(stage, output, architectures);
  const substitutions = new Map([
    ['@ABU_DOWNLOAD_CN@', cn], ['@ABU_DOWNLOAD_GLOBAL@', global],
    ['@ABU_RELEASE_PUBLIC_KEY@', publicKey.export({ type: 'spki', format: 'der' }).toString('base64')],
    ['@ABU_RELEASE_SSH_SIGNER@', `abu-release ssh-ed25519 ${sshPublicBlob(publicKey).toString('base64')}`],
  ]);
  const installerAssets = ['install.sh', 'install.ps1', 'wsl/abu-command.ps1', 'wsl/abu-task.ps1'];
  await mkdir(join(output, 'wsl'), { recursive: true });
  for (const name of installerAssets) {
    let source = await readFile(join(server, 'install', name), 'utf8');
    for (const [token, value] of substitutions) source = source.replaceAll(token, () => value);
    checkReleaseText(source, name);
    await writeFile(join(output, name), name.endsWith('.ps1') ? `\uFEFF${source}` : source);
  }

  const files = {};
  for (const name of [...assetNames, ...installerAssets]) {
    const path = join(output, name);
    files[name] = { sha256: await digest(path, 'sha256'), size: (await stat(path)).size, version };
  }
  let containers;
  if (inputs.has('containers.json')) {
    containers = JSON.parse(await readFile(join(opts.assets, 'containers.json'), 'utf8'));
    for (const cpu of architectures) {
      for (const kind of ['server', 'task', 'connector']) {
        if (!/^[a-z0-9][a-z0-9.:-]*(?:\/[a-z0-9][a-z0-9._-]*)+@sha256:[0-9a-f]{64}$/.test(containers[cpu]?.[kind])) {
          throw new Error(`Expected the published OCI digest for ${cpu}/${kind}`);
        }
      }
    }
    if (Object.keys(containers).some(cpu => !architectures.includes(cpu))) throw new Error('Unexpected OCI architecture');
  }
  const manifest = releaseManifest({ version, imageVersion, files, containers }, new Date());
  await writeFile(join(output, 'latest.json'), manifest);
  await writeFile(join(output, 'latest.json.sig'), sign(null, manifest, key));
  await writeFile(join(output, 'latest.json.sshsig'), sshManifest(manifest, key, publicKey));
  publishDirectory(output, target);
  console.log(`Release: ${relative(root, target)}/${artifact}`);
}

/**
 * The signed manifest; `issuedAt` lets a server refuse a manifest older than one it accepted, and
 * `envctlProtocol` lets its update helper refuse a release the installed abu-envctl cannot serve.
 */
export function releaseManifest({ version, imageVersion, files, containers }, issuedAt) {
  return Buffer.from(`${JSON.stringify({ version, imageVersion, issuedAt: issuedAt.toISOString(), envctlProtocol, files, containers }, null, 2)}\n`);
}

export function programEntries(cpu) {
  return [
    'bin/abu', 'bin/abu-server.mjs', 'bin/abu-worker.mjs', 'bin/abu-docker-update.mjs', 'node/bin/node', 'migrations/0001_init.sql', 'migrations/0002_automations.sql',
    'migrations/0003_external_ops_reminded_at.sql', 'migrations/0004_cloud_transfers.sql', 'migrations/0005_handoff_storage.sql',
    'migrations/0006_location_epoch.sql', 'migrations/0007_conversation_files_deleted.sql', 'migrations/0008_attachment_messages.sql',
    'migrations/0009_goal_arming.sql', 'migrations/0010_docker_ownership.sql',
    'resources/builtin-skills/init/SKILL.md',
    'supervisor/abu-envctl', 'supervisor/abu-envctl.service', 'supervisor/envctl-protocol.json', 'supervisor/runsc', 'supervisor/abu-supervisor.mjs', 'supervisor/abu-update.mjs',
    'supervisor/gvisor-bin/gvisor_sentry',
    'node_modules/@abu/link-native/index.cjs', 'node_modules/@abu/link-native/package.json',
    `node_modules/@abu/link-native/abu-link-native.linux-${cpu}-gnu.node`,
    ...sharpLockedPackages().map(lockKey => `${lockKey}/package.json`),
    'node_modules/sharp/dist/index.mjs',
    `node_modules/@img/sharp-linux-${cpu}/package.json`, `node_modules/@img/sharp-linux-${cpu}/lib/sharp-linux-${cpu}-${sharpVersion}.node`,
    `node_modules/@img/sharp-libvips-linux-${cpu}/package.json`,
  ];
}

function checkArchive(path, requiredEntries) {
  const listing = execFileSync('tar', ['-tf', path], { encoding: 'utf8', maxBuffer: 64 * 1024 ** 2 });
  const entries = new Set(listing.split('\n').map(name => name.replace(/^\.\//, '')));
  for (const entry of requiredEntries) {
    if (!entries.has(entry)) throw new Error(`Missing ${entry} in ${basename(path)}`);
  }
}

export function checkReleaseText(text, name) {
  if (/@[A-Z][A-Z0-9_]*@/.test(text)) throw new Error(`Unresolved placeholder in ${name}`);
}

export async function prepareGuestImages(template, assets, output, base) {
  if (template.images.length !== 2 || new Set(template.images.map(image => image.arch)).size !== 2) {
    throw new Error('Expected both Debian guest architectures');
  }
  const names = [];
  for (const image of template.images) {
    const cpu = { x86_64: 'amd64', aarch64: 'arm64' }[image.arch];
    const name = basename(new URL(image.location).pathname);
    if (!cpu || !new RegExp(`^debian-12-genericcloud-${cpu}-[0-9]{8}-[0-9]+\\.qcow2$`).test(name) ||
        !/^sha512:[a-f0-9]{128}$/.test(image.digest)) throw new Error('Expected a versioned Debian guest image and SHA-512 digest');
    const path = join(output, name);
    await copyFile(join(assets, name), path);
    if (`sha512:${await digest(path, 'sha512')}` !== image.digest) throw new Error(`Invalid Debian image: ${name}`);
    image.location = `${base}/${name}`;
    names.push(name);
  }
  checkReleaseText(stringify(template), 'lima-abu.yaml');
  return names;
}

function publishDirectory(source, target) {
  // Exchange the two directories on one filesystem, including on the first upgrade from a legacy release.
  run('python3', ['-c', `
import ctypes
import os
import sys
source, target = map(os.fsencode, sys.argv[1:])
if not os.path.lexists(target):
    os.rename(source, target)
else:
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "darwin":
        result = libc.renamex_np(source, target, 2)
    else:
        result = libc.renameat2(-100, source, -100, target, 2)
    if result:
        raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))
`, source, target]);
}

if (main) await release();
