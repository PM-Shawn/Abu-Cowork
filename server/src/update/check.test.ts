import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { testDir, testStore } from '../testing/fixtures';
import { createEventLog } from '../link/events';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { LocalEnvDriver } from '../daemon/testing/localEnvDriver';
import { RunscDriver } from '../env/runscDriver';
import { createServerIdentity } from '../store/identity';
import { MethodRouter, type MethodContext } from '../link/session';
import { fetchUpdate, installVerifiedRelease, reportUpdateHealth, stageArtifact, updateFailureCode, UpdateService } from './check';

describe('update startup health', () => {
  let bundle: ReturnType<typeof testDir>;
  let workerPath: string;
  beforeAll(async () => {
    bundle = testDir();
    workerPath = join(bundle.path, 'worker.mjs');
    await buildWorker({ outfile: workerPath });
  }, 30_000);
  afterAll(() => bundle?.remove());

  function fixture() {
    const { store, dispose } = testStore();
    onTestFinished(dispose);
    const { endpointId } = createServerIdentity(store);
    const local = new LocalEnvDriver(join(store.dataDir, 'envs'), { dataDir: store.dataDir });
    const driver = new RunscDriver();
    vi.spyOn(driver, 'create').mockImplementation((id, options) => local.create(id, options));
    const select = vi.fn(async () => driver);
    const send = vi.fn(async () => {
      expect(local.environments.size).toBe(0);
      const [, id] = local.log[0].split(':');
      expect(existsSync(join(local.root, id))).toBe(false);
      expect(existsSync(join(store.dataDir, 'workspaces', id))).toBe(false);
    });
    const input = { store, link: { endpointId }, workerPath, resourceDir: bundle.path, imageVersion: 'task-release' };
    return { input, driver, local, select, send };
  }

  it('reports only after the release worker accepts settings and the task environment has been destroyed', async () => {
    const { input, driver, select, send } = fixture();
    await reportUpdateHealth(input, { select, send });
    expect(driver.create).toHaveBeenCalledWith(expect.stringMatching(/^health-/u), expect.objectContaining({
      imageVersion: 'task-release', workspace: { kind: 'empty', id: expect.stringMatching(/^health-/u) },
    }), expect.any(AbortSignal));
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'abu:healthy' });
  });

  it('requires the migrated database, the bound endpoint, and a worker settings reply before creating an environment', async () => {
    const { input, select, send } = fixture();
    const run = () => reportUpdateHealth(input, { select, send });
    const endpoint = input.link.endpointId;
    input.link.endpointId = 'unbound';
    await expect(run()).rejects.toThrow(/endpoint/i);
    input.link.endpointId = endpoint;
    input.workerPath = join(bundle.path, 'missing.mjs');
    await expect(run()).rejects.toThrow(/worker.settings/);
    input.store.db.exec('PRAGMA user_version = 0');
    await expect(run()).rejects.toThrow(/migration/i);
    expect(select).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('removes the probe directory and withholds the report when environment creation fails', async () => {
    const { input, driver, select, send } = fixture();
    let workspace = '';
    vi.mocked(driver.create).mockImplementation(async id => {
      workspace = join(input.store.dataDir, 'workspaces', id);
      expect(existsSync(workspace)).toBe(true);
      throw new Error('task image unavailable');
    });
    await expect(reportUpdateHealth(input, { select, send })).rejects.toThrow('task image unavailable');
    expect(existsSync(workspace)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('destroys an environment allocated while the health check is timing out', async () => {
    const { input, driver, local, select, send } = fixture();
    const allocating = Promise.withResolvers<string>();
    const finish = Promise.withResolvers<void>();
    vi.mocked(driver.create).mockImplementation(async (id, options) => {
      allocating.resolve(id);
      await finish.promise;
      return local.create(id, options);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const check = reportUpdateHealth(input, { select, send });
      const id = await allocating.promise;
      vi.advanceTimersByTime(90_000);
      finish.resolve();
      await expect(check).rejects.toThrow(/timed out/);
      expect(local.environments.size).toBe(0);
      expect(existsSync(join(local.root, id))).toBe(false);
      expect(existsSync(join(input.store.dataDir, 'workspaces', id))).toBe(false);
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

it('accepts the signed release manifest and stages only a matching package', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const bytes = Buffer.from('signed release');
  const name = 'abu-server-1.2.3-linux-x64.tar.zst';
  const manifest = { version: '1.2.3', imageVersion: '2026-12-01', issuedAt: '2026-12-01T00:00:00.000Z', envctlProtocol: 1, files: {
    [name]: { version: '1.2.3', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
    'wsl/abu-command.ps1': { version: '1.2.3', size: 0, sha256: createHash('sha256').digest('hex') },
  } };
  const raw = Buffer.from(JSON.stringify(manifest));
  const signature = sign(null, raw, privateKey);
  const get = async (url: URL) => new Response(url.pathname.endsWith('.sig') ? signature : raw);
  expect(await fetchUpdate(new URL('https://release.example/'), publicKey, get)).toEqual(manifest);
  const dir = testDir();
  try {
    const staged = await stageArtifact(dir.path, new URL('https://release.example/'), manifest, name, async () => new Response(bytes));
    expect(readFileSync(staged)).toEqual(bytes);
    await expect(stageArtifact(dir.path, new URL('https://release.example/'), manifest, name, async () => new Response(Buffer.alloc(bytes.length)))).rejects.toThrow(/SHA-256/);
    expect(readFileSync(join(dir.path, name))).toEqual(bytes);
  } finally { dir.remove(); }
});

it('rejects tampering before accepting release metadata', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const signature = sign(null, Buffer.from('original'), privateKey);
  await expect(fetchUpdate(new URL('https://release.example/'), publicKey, async url =>
    new Response(url.pathname.endsWith('.sig') ? signature : 'changed'))).rejects.toMatchObject({ code: 'signatureInvalid' });
});

it('names each kind of update failure by code', async () => {
  const { publicKey } = generateKeyPairSync('ed25519');
  const base = new URL('https://release.example/');
  await expect(fetchUpdate(base, publicKey, async () => { throw new TypeError('fetch failed'); })).rejects.toMatchObject({ code: 'downloadFailed' });
  await expect(fetchUpdate(base, publicKey, async () => new Response('', { status: 503 }))).rejects.toMatchObject({ code: 'downloadFailed' });
  const bytes = Buffer.from('signed release');
  const name = 'abu-server-1.2.3-linux-x64.tar.zst';
  const manifest = { version: '1.2.3', imageVersion: 'v1', issuedAt: '2026-12-01T00:00:00.000Z', envctlProtocol: 1, files: {
    [name]: { version: '1.2.3', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
  } };
  const dir = testDir();
  try {
    const stage = (body: ConstructorParameters<typeof Response>[0]) => stageArtifact(dir.path, base, manifest, name, async () => new Response(body));
    await expect(stage(Buffer.alloc(bytes.length))).rejects.toMatchObject({ code: 'artifactMismatch' });
    await expect(stage(Buffer.alloc(bytes.length + 1))).rejects.toMatchObject({ code: 'artifactMismatch' });
    await expect(stage(new ReadableStream({ start(controller) {
      controller.enqueue(bytes.subarray(0, 4));
      controller.error(new Error('Connection reset'));
    } }))).rejects.toMatchObject({ code: 'downloadFailed' });
  } finally { dir.remove(); }
  expect(updateFailureCode(Object.assign(new Error('No space left on device'), { code: 'ENOSPC' }))).toBe('notEnoughSpace');
  expect(updateFailureCode(new Error('Release activation failed'))).toBe('installFailed');
});

it('refuses a signed manifest older than the latest accepted one and reports stale 30 days after the latest was issued', async () => {
  const { store, clock, dispose } = testStore();
  try {
    const service = new UpdateService(store, createEventLog(store), '1.0.0');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    let issuedAt = clock();
    let version = '1.0.0';
    const get = async (url: URL) => {
      const raw = Buffer.from(JSON.stringify({ version, imageVersion: 'v1', issuedAt: new Date(issuedAt).toISOString(), envctlProtocol: 1, files: {} }));
      return new Response(url.pathname.endsWith('.sig') ? sign(null, raw, privateKey) : raw);
    };
    const poll = () => service.poll(new URL('https://release.example/'), publicKey, get);
    expect(await poll()).toEqual({ state: 'idle' });
    clock.advance(30 * 86_400_000);
    expect(service.status()).toEqual({ state: 'idle' });
    clock.advance(1);
    expect(service.status()).toEqual({ state: 'idle', stale: true });
    issuedAt -= 1;
    version = '1.1.0';
    await expect(poll()).rejects.toMatchObject({ code: 'manifestOutdated' });
    expect(service.status()).toEqual({ state: 'idle', stale: true });
    issuedAt = clock();
    expect(await poll()).toEqual({ state: 'available', fromVersion: '1.0.0', toVersion: '1.1.0' });
    clock.advance(30 * 86_400_000 + 1);
    expect(service.status()).toEqual({ state: 'available', fromVersion: '1.0.0', toVersion: '1.1.0', stale: true });
    expect(store.db.prepare("SELECT payload FROM events WHERE type='update.status'").all().map(row => JSON.parse(String(row.payload))))
      .toEqual([{ state: 'available', fromVersion: '1.0.0', toVersion: '1.1.0' }]);
  } finally { dispose(); }
});

it('reports the latest rollback with every later status, so a computer offline through it is still told', () => {
  const { store, clock, dispose } = testStore();
  try {
    const service = new UpdateService(store, createEventLog(store), '1.0.0');
    service.offer('1.1.0');
    expect(service.status()).toEqual({ state: 'available', fromVersion: '1.0.0', toVersion: '1.1.0' });
    clock.advance(60_000);
    const at = clock();
    store.db.prepare("INSERT INTO updates(id,from_version,to_version,state,started_at,finished_at,error) VALUES('rollback','1.0.0','1.1.0','rolledBack',?,?,'healthCheckFailed')")
      .run(at, at);
    const lastRollback = { fromVersion: '1.0.0', toVersion: '1.1.0', at, seq: 1 };
    store.db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('lastRollback',?,?)").run(JSON.stringify(lastRollback), at);
    expect(service.status()).toEqual({ state: 'rolledBack', fromVersion: '1.0.0', toVersion: '1.1.0', error: 'healthCheckFailed', lastRollback });
    // A newer release found after the rollback replaces the state, and the rollback is still reported.
    clock.advance(60_000);
    expect(service.offer('1.2.0')).toEqual({ state: 'available', fromVersion: '1.0.0', toVersion: '1.2.0', lastRollback });
    expect(JSON.parse(String(store.db.prepare("SELECT payload FROM events WHERE type='update.status' ORDER BY seq DESC LIMIT 1").get()?.payload)))
      .toEqual({ state: 'available', fromVersion: '1.0.0', toVersion: '1.2.0', lastRollback });
  } finally { dispose(); }
});

it.each(['mobile', 'web'] as const)('refuses update methods from a paired %s device', async type => {
  const { store, dispose } = testStore();
  try {
    const router = new MethodRouter();
    const service = new UpdateService(store, createEventLog(store), '1.0.0');
    service.offer('1.1.0');
    const start = vi.fn();
    service.register(router, start);
    const context = { device: { deviceId: 'phone', type }, afterReply: () => {} } as unknown as MethodContext;
    for (const [method, params] of [['update.status', {}], ['update.start', { mode: 'now' }], ['update.cancel', {}]] as const) {
      await expect(async () => router.get(method)!({ ...params, clientRequestId: 'ee76320d-5171-4820-9ca5-8943cc048349' } as never, context))
        .rejects.toMatchObject({ code: -32600, message: 'Server management requires a paired desktop' });
    }
    expect(start).not.toHaveBeenCalled();
    expect(service.status().state).toBe('available');
  } finally { dispose(); }
});

/** An installation, and a signed release whose three archives hold the directory `source`. */
function releaseOf(root: string) {
  const install = join(root, 'opt');
  const images = join(root, 'images');
  const source = join(root, 'source');
  for (const path of [join(source, 'usr/local/bin'), images, join(install, 'versions'), join(install, 'bin')]) mkdirSync(path, { recursive: true });
  const installRelease = () => {
    const archive = join(root, 'release.tar.zst');
    execFileSync('/usr/bin/tar', ['--zstd', '-cf', archive, '-C', source, '.']);
    const contents = readFileSync(archive);
    const files = Object.fromEntries(['server', 'task', 'connector'].map(kind => [
      `abu-${kind}-1.3.0-linux-x64${kind === 'server' ? '' : '-rootfs'}.tar.zst`,
      { version: '1.3.0', size: contents.length, sha256: createHash('sha256').update(contents).digest('hex') },
    ]));
    const manifest = Buffer.from(JSON.stringify({ version: '1.3.0', imageVersion: 'v1-d3-d0', issuedAt: '2026-12-01T00:00:00.000Z', envctlProtocol: 3, files }));
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const signature = sign(null, manifest, privateKey);
    return installVerifiedRelease({
      install, images, base: new URL('https://release.example/'), publicKey, version: '1.3.0', architecture: 'x64', installedEnvctlProtocol: 3,
      get: async url => new Response(url.pathname.endsWith('.sig') ? signature : url.pathname.endsWith('.json') ? manifest : contents),
    });
  };
  return { install, images, source, installRelease };
}

it.skipIf(process.platform === 'win32').each([
  ['has no envd program', (envd: string) => { symlinkSync('/etc/hosts', envd); }],
  ['is no Linux program', (envd: string) => { writeFileSync(envd, '#!/bin/sh'); }],
])('installs nothing of a release whose task image %s', async (message, write) => {
  const dir = testDir();
  try {
    const { install, images, source, installRelease } = releaseOf(dir.path);
    write(join(source, 'usr/local/bin/envd'));
    await expect(installRelease()).rejects.toThrow(message);
    expect(readdirSync(images)).toEqual([]);
    expect(readdirSync(join(install, 'versions'))).toEqual([]);
  } finally { dir.remove(); }
});

it.skipIf(process.platform === 'win32')('installs the signed program and both images without changing the installed supervisor or root helpers', async () => {
  const dir = testDir();
  try {
    const { install, images, source, installRelease } = releaseOf(dir.path);
    for (const name of ['abu-supervisor.mjs','abu-envctl','runsc']) writeFileSync(join(install, 'bin', name), 'installed');
    // What a root file system of the published images holds: absolute links and a sticky directory.
    mkdirSync(join(source, 'var'));
    writeFileSync(join(source, 'content'), 'release data');
    writeFileSync(join(source, 'usr/local/bin/envd'), '\x7fELF');
    symlinkSync('/run', join(source, 'var/run'));
    mkdirSync(join(source, 'var/tmp'));
    chmodSync(join(source, 'var/tmp'), 0o1777);
    chmodSync(source, 0o700);
    await installRelease();
    await installRelease();
    for (const directory of [join(install, 'versions/1.3.0'), join(images, 'v1-d3-d0/task-rootfs'), join(images, 'v1-d3-d0/connector-rootfs')]) {
      expect(readFileSync(join(directory, 'content'), 'utf8')).toBe('release data');
      expect(readlinkSync(join(directory, 'var/run'))).toBe('/run');
    }
    // abu-envctl refuses an image without this program, and a root file system others can change.
    const image = join(images, 'v1-d3-d0');
    expect(readdirSync(image).sort()).toEqual(['connector-rootfs', 'envd', 'task-rootfs']);
    expect(readFileSync(join(image, 'envd'), 'utf8')).toBe('\x7fELF');
    expect(statSync(join(image, 'envd')).mode & 0o7777).toBe(0o755);
    expect(statSync(join(image, 'task-rootfs')).mode & 0o7777).toBe(0o755);
    for (const name of ['abu-supervisor.mjs','abu-envctl','runsc']) expect(readFileSync(join(install, 'bin', name), 'utf8')).toBe('installed');
    writeFileSync(join(install, 'versions/1.3.0/content'), 'changed data');
    await expect(installRelease()).rejects.toThrow(/SHA-256/);
  } finally { dir.remove(); }
});

it('keeps the update request over a daemon restart and cancels it before installation', () => {
  const { store, dispose } = testStore();
  try {
    const service = new UpdateService(store, createEventLog(store), '1.0.0');
    service.offer('1.1.0');
    expect(service.status()).toMatchObject({ state: 'available', toVersion: '1.1.0' });
    store.db.exec("INSERT INTO runs(id,conversation_id,source,state) VALUES('r','c','user','running')");
    expect(service.request()).toMatchObject({ state: 'waitingForTasks' });
    const restarted = new UpdateService(store, createEventLog(store), '1.0.0');
    expect(restarted.status()).toEqual(service.status());
    expect(restarted.cancel()).toMatchObject({ state: 'available' });
    store.db.exec("UPDATE runs SET state='waiting', waiting_for='approval'");
    expect(restarted.request()).toMatchObject({ state: 'downloading' });
    expect(createEventLog(store).since(0).map(item => (item.payload as {state: string}).state))
      .toEqual(['available','waitingForTasks','available','downloading']);
  } finally { dispose(); }
});

it('checks the signed manifest every six hours and starts automatic updates only when the server is idle', async () => {
  const { store, clock, dispose } = testStore();
  try {
    const service = new UpdateService(store, createEventLog(store), '1.0.0');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const raw = Buffer.from(JSON.stringify({ version: '1.1.0', imageVersion: 'v1-d1-d0', issuedAt: new Date(clock()).toISOString(), envctlProtocol: 1, files: {} }));
    const signature = sign(null, raw, privateKey);
    let requests = 0;
    const get = async (url: URL) => { requests++; return new Response(url.pathname.endsWith('.sig') ? signature : raw); };
    const poll = () => service.poll(new URL('https://release.example/'), publicKey, get);
    store.db.exec("INSERT INTO settings(key,value,updated_at) VALUES('autoUpdate','true',0)");
    store.db.exec("INSERT INTO runs(id,conversation_id,source,state) VALUES('r','c','user','running')");
    await Promise.all([poll(), poll()]);
    expect(service.status().state).toBe('available');
    expect(requests).toBe(2);
    store.db.exec("UPDATE runs SET state='finished'");
    clock.advance(1000);
    expect((await poll()).state).toBe('downloading');
    expect(requests).toBe(2);
    clock.advance(6 * 3600_000);
    await poll();
    expect(requests).toBe(4);
  } finally { dispose(); }
});
