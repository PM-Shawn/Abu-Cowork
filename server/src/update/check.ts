import { execFile } from 'node:child_process';
import { createHash, randomUUID, verify, type KeyObject } from 'node:crypto';
import { chmod, chown, copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import gt from 'semver/functions/gt.js';
import { methods } from '@abu/protocol';
import type { EventLog } from '../link/events';
import { requireDesktop } from '../link/requireDesktop';
import type { MethodRouter } from '../link/session';
import type { LinkServices } from '../link/services';
import { SCHEMA_VERSION, type Store } from '../store/store';
import { getSetting, setSetting } from '../store/settings';
import { spawnWorker } from '../daemon/workerProcess';
import { environmentLimits } from '../env/driver';
import { selectProbeDriver } from '../env/select';
import { syncFile, waitingForTasks } from './install';

const run = promisify(execFile);

const releaseId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/u);
const fileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u);
const image = z.string().regex(/^[a-z0-9][a-z0-9.:-]*(?:\/[a-z0-9][a-z0-9._-]*)+@sha256:[0-9a-f]{64}$/u);
const images = z.strictObject({ server: image, task: image, connector: image });
export type ContainerImages = z.infer<typeof images>;
export const release = z.object({
  version: releaseId, imageVersion: releaseId,
  // When the publisher signed this manifest; a server refuses one older than the newest it accepted.
  issuedAt: z.iso.datetime(),
  // The abu-envctl protocol (server/envctl/protocol.json) the release needs.
  envctlProtocol: z.int().positive(),
  containers: z.strictObject({ x64: images.optional(), arm64: images.optional() }).optional(),
  files: z.record(z.string().min(1), z.strictObject({ version: releaseId, size: z.int().nonnegative(), sha256: z.string().regex(/^[0-9a-f]{64}$/u) })),
});
export type Release = z.infer<typeof release>;
export type Download = (url: URL) => Promise<Response>;

type Status = z.output<typeof methods['update.status']['result']>;
export type UpdateErrorCode = NonNullable<Status['error']>;

/** An update failure the computer shows by its code; the message is for the server log. */
export class UpdateFailure extends Error {
  readonly code: UpdateErrorCode;
  constructor(code: UpdateErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

/**
 * The update helper refused an incompatible release before it changed any installed file.
 */
export class ActivationRefused extends UpdateFailure {
  constructor() {
    super('installCommandRequired', 'The installed abu-envctl cannot serve this release');
    this.name = 'ActivationRefused';
  }
}

export function updateFailureCode(error: unknown): UpdateErrorCode {
  if (error instanceof UpdateFailure) return error.code;
  if (error instanceof Error && 'code' in error && (error.code === 'ENOSPC' || error.code === 'EDQUOT')) return 'notEnoughSpace';
  return 'installFailed';
}

async function download(url: URL, get: Download): Promise<ReadableStream<Uint8Array>> {
  const response = await get(url).catch((error: unknown) => {
    throw new UpdateFailure('downloadFailed', 'Could not download ' + url.pathname, { cause: error });
  });
  if (!response.ok || !response.body) throw new UpdateFailure('downloadFailed', `Could not download ${url.pathname}: HTTP ${response.status}`);
  return response.body;
}

// Errors of the connection while a body is read; the caller's own checks inside the loop pass through.
async function* received(body: ReadableStream<Uint8Array>, name: string): AsyncGenerator<Uint8Array> {
  const reader = body[Symbol.asyncIterator]();
  for (;;) {
    let next: IteratorResult<Uint8Array>;
    try { next = await reader.next(); }
    catch (error) { throw new UpdateFailure('downloadFailed', 'Download of ' + name + ' was interrupted', { cause: error }); }
    if (next.done) return;
    yield next.value;
  }
}

async function readReleaseFile(base: URL, name: string, get: Download, limit: number) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of received(await download(new URL(name, base), get), name)) {
    size += chunk.length;
    if (size > limit) throw new UpdateFailure('signatureInvalid', name + ' exceeds the release metadata limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function signedUpdate(base: URL, publicKey: KeyObject, get: Download = fetch) {
  if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') throw new Error('Expected the pinned Ed25519 release public key');
  const [bytes, signature] = await Promise.all([
    readReleaseFile(base, 'latest.json', get, 2 ** 20), readReleaseFile(base, 'latest.json.sig', get, 64),
  ]);
  if (!verify(null, bytes, publicKey, signature)) throw new UpdateFailure('signatureInvalid', 'Invalid release manifest signature');
  return { manifest: release.parse(JSON.parse(bytes.toString('utf8'))), bytes, signature };
}

const staleAfterMs = 30 * 86_400_000;

/** Records the manifest's issue time, refusing a manifest older than the newest one accepted. */
export function acceptManifest(store: Store, manifest: Release): void {
  const issuedAt = Date.parse(manifest.issuedAt);
  const newest = Number(getSetting(store, 'updateIssuedAt') ?? -Infinity);
  if (issuedAt < newest) {
    throw new UpdateFailure('manifestOutdated', `Release manifest issued at ${manifest.issuedAt} is older than one already accepted`);
  }
  if (issuedAt > newest) setSetting(store, 'updateIssuedAt', String(issuedAt));
}

export async function fetchUpdate(base: URL, publicKey: KeyObject, get: Download = fetch): Promise<Release> {
  return (await signedUpdate(base, publicKey, get)).manifest;
}

export function releaseArtifacts(version: string, architecture: string) {
  if (architecture !== 'x64' && architecture !== 'arm64') throw new Error('Unsupported release architecture');
  return (['server', 'task', 'connector'] as const).map(kind => ({
    kind, name: `abu-${kind}-${version}-linux-${architecture}${kind === 'server' ? '' : '-rootfs'}.tar.zst`,
  }));
}

export async function stageArtifact(directory: string, base: URL, manifest: Release, name: string, get: Download = fetch) {
  fileName.parse(name);
  if (!Object.hasOwn(manifest.files, name)) throw new UpdateFailure('artifactMismatch', 'Artifact is absent from the signed manifest');
  const expected = manifest.files[name];
  if (expected.version !== manifest.version) throw new UpdateFailure('artifactMismatch', 'Unexpected artifact version');
  const body = await download(new URL(name, base), get);
  const stage = await mkdtemp(join(directory, '.download-'));
  const path = join(stage, name);
  try {
    const handle = await open(path, 'wx', 0o600);
    let size = 0;
    const hash = createHash('sha256');
    try {
      for await (const chunk of received(body, name)) {
        size += chunk.length;
        if (size > expected.size) throw new UpdateFailure('artifactMismatch', 'Artifact exceeds its signed size');
        hash.update(chunk);
        await handle.writeFile(chunk);
      }
      if (size !== expected.size || hash.digest('hex') !== expected.sha256) throw new UpdateFailure('artifactMismatch', 'Artifact size or SHA-256 mismatch');
      await handle.sync();
    } finally { await handle.close(); }
    const destination = join(directory, name);
    await rename(path, destination);
    return destination;
  } finally { await rm(stage, { recursive: true, force: true }); }
}

type HealthMessage = { type: 'abu:healthy' };

function sendHealth(message: HealthMessage, dataDir: string): Promise<void> {
  if (process.env.ABU_DOCKER_TRIAL && !process.send) {
    const trial = z.uuid().parse(process.env.ABU_DOCKER_TRIAL);
    return writeFile(join(dataDir, 'update', 'healthy-' + trial), '', { flush: true });
  }
  return new Promise((resolve, reject) => {
    if (!process.send) throw new Error('Missing supervisor IPC channel');
    process.send(message, error => error ? reject(error) : resolve());
  });
}

export async function reportUpdateHealth(input: {
  store: Store; link: Pick<LinkServices, 'endpointId'>; workerPath: string; resourceDir: string; imageVersion: string;
}, { select = selectProbeDriver, send = (message: HealthMessage) => sendHealth(message, input.store.dataDir) } = {}) {
  const { store, link, workerPath, resourceDir, imageVersion } = input;
  if (store.db.prepare('PRAGMA user_version').get()?.user_version !== SCHEMA_VERSION) {
    throw new Error('Database migration is incomplete');
  }
  const identity = store.db.prepare('SELECT endpoint_id FROM server_identity WHERE id = 1').get();
  if (!identity || identity.endpoint_id !== link.endpointId) throw new Error('Bound iroh endpoint does not match the database');

  // supervisor 等待 120 秒，保留时间清理 worker 和环境。
  const budget = 90_000;
  const deadline = store.now() + budget;
  const remaining = () => Math.max(0, deadline - store.now());
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(new Error('Update health check timed out')), budget);
  try {
    const worker = spawnWorker({ workerPath, dataDir: store.dataDir, resourceDir, handler: {
      async request(method) {
        const error = new Error('Unexpected health worker request: ' + method);
        controller.abort(error);
        throw error;
      },
      notify(method) { controller.abort(new Error('Unexpected health worker notification: ' + method)); },
    } });
    const stopWorker = () => { void worker.kill(); };
    signal.addEventListener('abort', stopWorker, { once: true });
    try {
      await worker.request('worker.settings', { revision: 1, settings: { providers: [], language: 'en-US' } });
    } finally {
      signal.removeEventListener('abort', stopWorker);
      await worker.kill();
    }
    signal.throwIfAborted();
    const driver = await select(signal, remaining, store.dataDir);
    if (!driver || !remaining()) throw new Error('Task environment driver selection timed out');
    const id = 'health-' + randomUUID();
    await driver.withProbeDirectories(store.dataDir, id, async () => {
      signal.throwIfAborted();
      const env = await driver.create(id, {
        workspace: { kind: 'empty', id }, imageVersion, imageKind: 'task', limits: environmentLimits(totalmem()),
      }, signal);
      await env.destroy();
    });
    signal.throwIfAborted();
    await send({ type: 'abu:healthy' });
  } finally {
    clearTimeout(timer);
  }
}

async function releaseDigest(directory: string): Promise<string> {
  const hash = createHash('sha256');
  async function visit(relative: string): Promise<void> {
    const path = join(directory, relative);
    const stat = await lstat(path);
    hash.update(JSON.stringify([relative, stat.mode, stat.uid, stat.gid]) + '\n');
    if (stat.isDirectory()) {
      for (const name of (await readdir(path)).sort()) await visit(join(relative, name));
    } else if (stat.isSymbolicLink()) hash.update(JSON.stringify(await readlink(path)) + '\n');
    else if (stat.isFile()) {
      const contents = createHash('sha256');
      for await (const chunk of createReadStream(path)) contents.update(chunk);
      hash.update(contents.digest());
    } else throw new Error('Unexpected release file type: ' + relative);
  }
  await visit('');
  return hash.digest('hex');
}

/** The root helper supplies the trusted directories and pinned public key. */
export async function installVerifiedRelease(input: {
  install: string; images: string; base: URL; publicKey: KeyObject; version: string;
  architecture: 'x64' | 'arm64'; get?: Download; installedEnvctlProtocol: number;
}): Promise<'installed' | 'installCommandRequired'> {
  const manifest = await fetchUpdate(input.base, input.publicKey, input.get);
  if (manifest.version !== input.version) throw new Error('The signed update has changed');
  // Protocol 3 is the first whose requests every abu-envctl of that number reads the same way:
  // it requires status and recreation over the original layer, and isolatedAccounts on exec.
  if (manifest.envctlProtocol < 3 || manifest.envctlProtocol > input.installedEnvctlProtocol) return 'installCommandRequired';
  const versions = join(input.install, 'versions');
  const stage = await mkdtemp(join(versions, '.release-'));
  try {
    const imageStage = await mkdtemp(join(input.images, '.release-'));
    try {
      for (const { kind, name } of releaseArtifacts(manifest.version, input.architecture)) {
        const program = kind === 'server';
        const archive = await stageArtifact(stage, input.base, manifest, name, input.get);
        const cwd = program ? join(stage, 'program') : join(imageStage, kind + '-rootfs');
        await mkdir(cwd, { mode: 0o755 });
        // A root file system has absolute links, owners and special mode bits. The system's tar keeps
        // them all, so an update installs the same files as the install command.
        await run('/usr/bin/tar', ['--zstd', '-xf', archive, program ? '--no-same-owner' : '--numeric-owner', '-C', cwd]);
        if (!program) {
          // The entries belong to the task user, and the directories that hold them to root.
          if (process.getuid?.() === 0) await chown(cwd, 0, 0);
          await chmod(cwd, 0o755);
        }
        await rm(archive);
      }
      // abu-envctl starts the environments of an image with this copy, which only root can change.
      const source = join(imageStage, 'task-rootfs/usr/local/bin/envd');
      if (!(await lstat(source)).isFile()) throw new Error('The task image has no envd program');
      const envd = join(imageStage, 'envd');
      await copyFile(source, envd);
      if ((await readFile(envd)).toString('latin1', 0, 4) !== '\x7fELF') throw new Error('The envd of the task image is no Linux program');
      await chmod(envd, 0o755);
      const program = join(stage, 'program');
      await writeFile(join(program, 'image.env'), 'ABU_ENV_IMAGE_VERSION=' + manifest.imageVersion + '\n', { mode: 0o644, flush: true });
      await chmod(imageStage, 0o755);
      const missing: [string, string][] = [];
      for (const [src, dest] of [[imageStage, join(input.images, manifest.imageVersion)], [program, join(versions, manifest.version)]]) {
        if (existsSync(dest)) {
          if (!(await lstat(dest)).isDirectory()) throw new Error('Invalid installed release directory');
          if (await releaseDigest(dest) !== await releaseDigest(src)) throw new Error('Installed release SHA-256 mismatch: ' + dest);
        } else missing.push([src, dest]);
      }
      for (const [src, dest] of missing) {
        syncFile(src);
        await rename(src, dest);
        syncFile(dirname(dest));
      }
    } finally { await rm(imageStage, { recursive: true, force: true }); }
  } finally { await rm(stage, { recursive: true, force: true }); }
  return 'installed';
}

export class UpdateService {
  private readonly store: Store;
  private readonly events: () => EventLog;
  private readonly version: string;
  private nextCheck = 0;
  private checking?: Promise<void>;

  constructor(store: Store, events: EventLog | (() => EventLog), version: string) {
    this.store = store;
    this.events = typeof events === 'function' ? events : () => events;
    this.version = version;
  }

  status(): Status {
    const last = this.store.db.prepare(
      'SELECT state,from_version AS fromVersion,to_version AS toVersion,error FROM updates ORDER BY rowid DESC LIMIT 1',
    ).get();
    const rollback = getSetting(this.store, 'lastRollback');
    const issuedAt = getSetting(this.store, 'updateIssuedAt');
    const stale = issuedAt !== undefined && this.store.now() - Number(issuedAt) > staleAfterMs ? { stale: true as const } : {};
    const lastRollback = rollback === undefined ? {} : { lastRollback: JSON.parse(rollback) };
    if (!last || last.fromVersion !== this.version || last.toVersion === this.version) {
      return methods['update.status'].result.parse({ state: 'idle', ...stale, ...lastRollback });
    }
    return methods['update.status'].result.parse({ ...last, error: last.error ?? undefined, ...stale, ...lastRollback });
  }

  record(state: Status['state'], target: string, error?: UpdateErrorCode) {
    return this.store.transaction(() => {
      this.store.db.prepare('INSERT INTO updates(id,from_version,to_version,state,started_at,error) VALUES(?,?,?,?,?,?)')
        .run(randomUUID(), this.version, target, state, this.store.now(), error ?? null);
      const status = this.status();
      this.events().publishEvent('update.status', null, status);
      return status;
    });
  }

  offer(target: string): Status {
    const current = this.status();
    if (!gt(target, this.version) || current.toVersion === target) return current;
    if (current.state === 'waitingForTasks' || current.state === 'downloading' || current.state === 'installing') return current;
    return this.record('available', target);
  }

  async poll(base: URL, publicKey: KeyObject, get: Download = fetch): Promise<Status> {
    if (this.store.now() >= this.nextCheck) {
      this.checking ??= fetchUpdate(base, publicKey, get).then(manifest => {
        acceptManifest(this.store, manifest);
        this.offer(manifest.version);
        this.nextCheck = this.store.now() + 6 * 3_600_000;
      }).finally(() => { this.checking = undefined; });
      await this.checking;
    }
    const status = this.status();
    const automatic = status.state === 'available' && !status.error && getSetting(this.store, 'autoUpdate') === 'true';
    if ((automatic || status.state === 'waitingForTasks') && !waitingForTasks(this.store)) return this.request();
    return status;
  }

  request(): Status {
    const current = this.status();
    if (current.state === 'downloading' || current.state === 'installing') return current;
    if (!current.toVersion || current.state === 'idle') throw new Error('No update is available');
    const busy = waitingForTasks(this.store);
    if (current.state === 'waitingForTasks' && busy) return current;
    if (busy) return this.record('waitingForTasks', current.toVersion);
    return this.record('downloading', current.toVersion);
  }

  cancel(): Status {
    const current = this.status();
    if (current.state === 'waitingForTasks' && current.toVersion) return this.record('available', current.toVersion);
    if (current.state === 'installing' || current.state === 'downloading') throw new Error('The update has already started');
    return current;
  }

  installing(): Status {
    const current = this.status();
    if (current.state !== 'downloading' || !current.toVersion) throw new Error('Update was not requested');
    return this.record('installing', current.toVersion);
  }

  register(router: MethodRouter, start: (mode: 'now' | 'whenIdle', status: Status) => void) {
    router.register('update.status', (_params, context) => {
      requireDesktop(context);
      return this.status();
    });
    router.register('update.start', ({ mode }, context) => {
      requireDesktop(context);
      const status = this.request();
      context.afterReply(() => start(mode, status));
      return status;
    });
    router.register('update.cancel', (_params, context) => {
      requireDesktop(context);
      return this.cancel();
    });
  }
}
