import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import { RpcErrorCode } from '@abu/protocol';
import { uploadUnlockedBackup } from '@/core/cloud/backupCopy';
import { CloudClient } from '@/core/cloud/client';
import { readTaskPreferences } from '@/core/cloud/migrationManifest';
import { createBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import { useSettingsStore } from '@/stores/settingsStore';
import { Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import { setBackupKey } from '../backup/create';
import { adminCall } from '../cli/adminClient';
import * as gate from '../link/gate';
import { defaultVersions } from '../link/services';
import { testDir, type TestDir } from '../testing/fixtures';
import { memoryCursor, pairTestDevice, type TestDevice } from '../testing/linkFixture';
import { startTestGate, type TestGate } from '../testing/testGate';
import { BrowserLogins } from './browserLogins';
import { BrowserRelogin } from './browserRelogin';
import { startDaemon, type Daemon } from './main';
import { LocalConnectorDriver, LocalEnvDriver } from './testing/localEnvDriver';
import * as workerProcess from './workerProcess';

const serverVersion = '0.63.0';
const nextVersion = '0.64.0';

/**
 * What stands outside the daemon during an update: the release server (`get`), and the supervisor that switches the
 * release (`activate`) and starts the server again (`restart`). The daemon's own update manager does the rest.
 */
const release = vi.hoisted(() => ({
  managers: [] as Array<{ poll(): Promise<void> }>,
  outside: {} as Record<string, unknown>,
}));
vi.mock('../update/manager', async original => {
  const actual = await original<typeof import('../update/manager')>();
  return { ...actual, UpdateManager: class extends actual.UpdateManager {
    constructor(options: ConstructorParameters<typeof actual.UpdateManager>[0]) {
      super({ ...options, ...release.outside });
      release.managers.push(this);
    }
  } };
});

// How the daemon holds a 「重新登录」 browser: each test starts the daemon the way the server does, with a local
// environment driver, and a worker process that answers and waits in place of the real one.

const port = 27961;
const site = 'example.co.uk';
const other = 'shop.example';
const state = { cookies: [], origins: [] };

let dir: TestDir;
let socket: string;
let connectorEnv: LocalConnectorDriver;
let daemon: Daemon;
let desktop: TestDevice;
let session: CloudClient;
let workers: { alive: boolean }[];
let stopped: boolean;
let restart: ReturnType<typeof vi.fn<() => void>>;
let activate: ReturnType<typeof vi.fn<(from: string, to: string) => Promise<void>>>;
let relaunch: ReturnType<typeof vi.fn<() => Promise<void>>>;
/** The requests for a sign-in browser the daemon took up, as its own `admit` served them. */
let admissions: MockInstance<BrowserRelogin['admit']>;
let testGate: TestGate | undefined;
let requestIds: number;

const requestId = () => `00000000-0000-4000-8000-${String(++requestIds).padStart(12, '0')}`;
const signInBrowsers = () => [...connectorEnv.environments.keys()].filter(id => id.startsWith('browser-login-'));
const admitted = () => daemon.services().runs!['extraEnvironments'];
const gone = async () => {
  await vi.waitFor(() => expect(signInBrowsers()).toEqual([]), { timeout: 10_000, interval: 20 });
  await vi.waitFor(() => expect(admitted()).toBe(0), { timeout: 10_000, interval: 20 });
  expect(workers.every(worker => !worker.alive)).toBe(true);
};

/** Opens a sign-in browser on `target` and waits until its worker and environment are there. */
async function openBrowser(target = site) {
  const header = await session.call('browserLogins.relogin.open', { site: target, clientRequestId: requestId() });
  await vi.waitFor(() => expect(workers.filter(worker => worker.alive)).toHaveLength(1), { timeout: 10_000, interval: 20 });
  expect(signInBrowsers()).toHaveLength(1);
  return header;
}

/** From here on a sign-in environment is not removed until the returned function is called. */
function holdRemoval() {
  const held = Promise.withResolvers<void>();
  const destroy = connectorEnv.destroy.bind(connectorEnv);
  vi.spyOn(connectorEnv, 'destroy').mockImplementation(async id => {
    await held.promise;
    return destroy(id);
  });
  return () => held.resolve();
}

/**
 * A browser the person closed whose environment is still being removed, and a second request that waits for its
 * place. `answer` is how the server answered that request: `opened`, or the code of its refusal; `served` settles
 * when the server is done with the request, whether or not the computer is there to hear the answer.
 */
async function waitingRequest() {
  const release = holdRemoval();
  const header = await openBrowser();
  await session.call('browser.takeover.cancel', { transferId: header.transferId, clientRequestId: requestId() });
  await vi.waitFor(() => expect(workers.every(worker => !worker.alive)).toBe(true), { timeout: 10_000, interval: 20 });
  const before = admissions.mock.results.length;
  const answer = session.call('browserLogins.relogin.open', { site, clientRequestId: requestId() })
    .then(() => 'opened' as const, (error: { code?: number }) => error.code ?? String(error));
  await vi.waitFor(() => expect(admissions.mock.results).toHaveLength(before + 1), { timeout: 10_000, interval: 20 });
  const served = (admissions.mock.results[before].value as Promise<unknown>)
    .then(() => 'admitted' as const, (error: { code?: number }) => error.code);
  return { release, answer, served };
}

beforeEach(async () => {
  dir = testDir();
  socket = join(dir.path, 'admin.sock');
  requestIds = 0;
  workers = [];
  stopped = false;
  restart = vi.fn();
  const dataDir = join(dir.path, 'data');
  const resourceDir = join(dir.path, 'resources');
  mkdirSync(join(resourceDir, 'builtin-skills'), { recursive: true });
  connectorEnv = new LocalConnectorDriver(join(dir.path, 'connector-env'));
  // What a daemon that was killed during a sign-in leaves: the browser's environment and its directory.
  await connectorEnv.create('browser-login-left');
  mkdirSync(join(dataDir, 'workspaces', 'browser-login-left'), { recursive: true });

  vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(() => {
    const exited = Promise.withResolvers<number>();
    const pending = new Set<(error: Error) => void>();
    const worker = { alive: true };
    workers.push(worker);
    return {
      exited: exited.promise, running: () => worker.alive, stderr: () => '', notify: () => {},
      async kill() {
        worker.alive = false;
        for (const reject of pending) reject(new Error('The worker exited'));
        pending.clear();
        exited.resolve(137);
        return 137;
      },
      async request(method) {
        if (!worker.alive) throw new Error(`The worker exited before ${method}`);
        // The sign-in stays open until the daemon ends it.
        if (method === 'worker.browser.signIn') return new Promise((_resolve, reject) => { pending.add(reject); });
        return { ok: true };
      },
    };
  });
  admissions = vi.spyOn(BrowserRelogin.prototype, 'admit');

  // A release newer than the server's, signed with the key pair of the first Ed25519 test vector from RFC 8032.
  const jwk = { kty: 'OKP', crv: 'Ed25519', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo', d: 'nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A' };
  const artifact = Buffer.from('signed content');
  const files = Object.fromEntries(['server', 'task', 'connector'].map(kind => [
    `abu-${kind}-${nextVersion}-linux-x64${kind === 'server' ? '' : '-rootfs'}.tar.zst`,
    { version: nextVersion, size: artifact.length, sha256: createHash('sha256').update(artifact).digest('hex') },
  ]));
  const manifest = Buffer.from(JSON.stringify({
    version: nextVersion, imageVersion: 'test-image', issuedAt: new Date(1_796_803_200_000).toISOString(), envctlProtocol: 3, files,
  }));
  const signature = sign(null, manifest, createPrivateKey({ format: 'jwk', key: jwk }));
  activate = vi.fn(async () => {});
  relaunch = vi.fn(async () => {});
  release.managers.length = 0;
  release.outside = {
    release: { base: new URL('https://release.example/'), publicKey: createPublicKey({ format: 'jwk', key: jwk }) },
    get: async (url: URL) => new Response(url.pathname.endsWith('.sig') ? signature : url.pathname.endsWith('.json') ? manifest : artifact),
    architecture: 'x64', activate, restart: relaunch,
  };

  daemon = await startDaemon({
    dataDir, adminSocket: socket, adminGroup: execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim(),
    port, versions: defaultVersions(serverVersion), restart,
    runs: {
      envDriver: () => new LocalEnvDriver(join(dir.path, 'env'), { dataDir }), connectorDriver: async () => connectorEnv,
      imageVersion: 'test-image', workerPath: join(dir.path, 'worker.mjs'), resourceDir,
    },
  });
  const { store, identity } = daemon.services();
  desktop = pairTestDevice(store, identity, port);
  session = new CloudClient({
    transport: desktop.transport, server: desktop.server, appVersion: serverVersion, platform: 'darwin', cursor: memoryCursor(), onReset: () => {},
  });
  expect(await session.connect()).toBe('connected');
  const { deviceId } = desktop.device;
  await session.call('migration.apply', {
    clientRequestId: requestId(),
    preferences: { hlc: { time: 1_796_803_200_000, counter: 0, deviceId }, values: readTaskPreferences({
      ...useSettingsStore.getState(), language: 'en-US', browserPermissionConfigV2: createBrowserPermissionConfig(),
    }) },
  });
  const logins = new BrowserLogins(store);
  for (const entry of [site, other]) logins.invalidate(entry, logins.beginTakeover(entry)(state, ['https://' + entry])!.ref);
});

afterEach(async () => {
  session.close();
  await desktop.host.closeAll();
  if (!stopped) await daemon.stop();
  await testGate?.close();
  testGate = undefined;
  vi.restoreAllMocks();
  dir.remove();
});

/** A backup of the server as it is now, and the identity that opens it. */
async function backup() {
  const { store } = daemon.services();
  const identity = await generateX25519Identity();
  const encrypter = new Encrypter();
  encrypter.setPassphrase('backup passphrase');
  encrypter.setScryptWorkFactor(10);
  setBackupKey(store, await identityToRecipient(identity), Buffer.from(await encrypter.encrypt(identity)).toString('base64'));
  const archive = await adminCall(socket, 'backup.create') as { path: string };
  return { archive, identity };
}

it('removes at its start the sign-in browsers an earlier daemon left', () => {
  expect(connectorEnv.environments.has('browser-login-left')).toBe(false);
  expect(existsSync(join(daemon.services().store.dataDir, 'workspaces', 'browser-login-left'))).toBe(false);
});

it('holds a place among the running tasks for the browser, and closes it when its site is cleared', async () => {
  expect(admitted()).toBe(0);
  await openBrowser();
  expect(admitted()).toBe(1);
  // Clearing another site leaves the browser open.
  await session.call('browserLogins.delete', { site: other, clientRequestId: requestId() });
  expect(signInBrowsers()).toHaveLength(1);
  expect(admitted()).toBe(1);
  await session.call('browserLogins.delete', { site, clientRequestId: requestId() });
  await gone();
  expect((await session.call('browserLogins.list', {})).items).toEqual([]);
});

it('opens one browser for a request the computer sends twice', async () => {
  const request = { site, clientRequestId: requestId() };
  const first = await session.call('browserLogins.relogin.open', request);
  await vi.waitFor(() => expect(workers.filter(worker => worker.alive)).toHaveLength(1), { timeout: 10_000, interval: 20 });
  // The answer was lost on the way and the computer asks again: it gets the same screen, and no second browser starts.
  expect(await session.call('browserLogins.relogin.open', request)).toEqual(first);
  expect(signInBrowsers()).toHaveLength(1);
  expect(workers).toHaveLength(1);
  expect(admitted()).toBe(1);
});

it('closes the browser when the computer that opened it is removed', async () => {
  await openBrowser();
  await adminCall(socket, 'devices.remove', { deviceId: desktop.device.deviceId });
  await gone();
});

it('closes the browser when the computer loses its connection before it connected the screen', async () => {
  await openBrowser();
  session.close();
  await gone();
});

it('opens no browser for a request whose computer lost its connection while the request waited for a place', async () => {
  const waiting = await waitingRequest();
  session.close();
  // The server is done with the request while the place it waited for is still taken.
  expect(await waiting.served).toBe(RpcErrorCode.requestConflict);
  waiting.release();
  await gone();
  expect(connectorEnv.created.filter(id => id.startsWith('browser-login-') && id !== 'browser-login-left')).toHaveLength(1);
});

it('closes the browser when the daemon stops', async () => {
  await openBrowser();
  session.close();
  await daemon.stop();
  stopped = true;
  expect(signInBrowsers()).toEqual([]);
  expect(workers.every(worker => !worker.alive)).toBe(true);
});

it('answers a request that waits for a place at once when the daemon stops', async () => {
  const waiting = await waitingRequest();
  const stopping = daemon.stop();
  stopped = true;
  // The stop does not wait for the place the request was waiting for.
  expect(await waiting.served).toBe(RpcErrorCode.requestConflict);
  waiting.release();
  await stopping;
  expect(signInBrowsers()).toEqual([]);
  expect(workers).toHaveLength(1);
});

it('keeps the browser open when a clearing that was answered before arrives again', async () => {
  const { store } = daemon.services();
  const clearing = { site, clientRequestId: requestId() };
  await session.call('browserLogins.delete', clearing);
  // A task saved the site again, its sign-in stopped working and the person signs in again.
  const logins = new BrowserLogins(store);
  logins.invalidate(site, logins.beginTakeover(site)(state, ['https://' + site])!.ref);
  await openBrowser();
  // The computer sends the answered request once more: nothing is cleared this time.
  expect(await session.call('browserLogins.delete', clearing)).toEqual({ ok: true });
  expect((await session.call('browserLogins.list', {})).items.map(item => item.site)).toEqual([site, other]);
  expect(signInBrowsers()).toHaveLength(1);
  expect(admitted()).toBe(1);
  expect(workers.filter(worker => worker.alive)).toHaveLength(1);
});

it('closes the browser before a backup is restored', async () => {
  const { archive, identity } = await backup();
  await openBrowser();
  // The whole restore, as `abu backup restore` asks for it: it stops the server's work before it replaces the data.
  await adminCall(socket, 'backup.restore', { file: archive.path, identity });
  expect(signInBrowsers()).toEqual([]);
  expect(workers.every(worker => !worker.alive)).toBe(true);
  expect(restart).toHaveBeenCalledTimes(1);
});

it('closes the browser when a computer restores a backup over its session', async () => {
  const { archive, identity } = await backup();
  const bytes = readFileSync(archive.path);
  await openBrowser();
  // The whole restore, as the settings page asks for it: the archive goes up over the bulk connection, then the
  // server stops its work and replaces the data.
  const restored = await uploadUnlockedBackup(session, {
    clientRequestId: requestId(), commitRequestId: requestId(), size: bytes.length, originalSize: 0,
    async upload(header) {
      const file = await open(archive.path);
      try {
        const sent = await desktop.host.upload(desktop.server, header, async () => file, createHash('sha256').update(bytes).digest('hex'));
        if (!sent.ok) throw new Error(sent.reason);
      } finally {
        await file.close();
      }
    },
  }, identity);
  expect(restored).toMatchObject({ restored: true });
  expect(signInBrowsers()).toEqual([]);
  expect(workers.every(worker => !worker.alive)).toBe(true);
  await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1), { timeout: 10_000, interval: 20 });
});

it('closes the browser and answers the waiting request when an update freezes the server before its snapshot', async () => {
  // The daemon's own check for a release, which its timer starts every 30 seconds.
  await release.managers.at(-1)!.poll();
  const waiting = await waitingRequest();
  expect(await session.call('update.start', { mode: 'now', clientRequestId: requestId() }))
    .toMatchObject({ state: 'downloading', toVersion: nextVersion });
  // The update does not wait for the place the request was waiting for.
  expect(await waiting.answer).toBe(RpcErrorCode.requestConflict);
  expect(activate).not.toHaveBeenCalled();
  waiting.release();
  await vi.waitFor(() => expect(relaunch).toHaveBeenCalledTimes(1), { timeout: 20_000, interval: 20 });
  expect(activate).toHaveBeenCalledExactlyOnceWith(serverVersion, nextVersion);
  expect(signInBrowsers()).toEqual([]);
  expect(workers).toHaveLength(1);
  expect(workers[0].alive).toBe(false);
});

it('closes the browser when the connection service address changes, and goes on serving', async () => {
  testGate = await startTestGate();
  vi.spyOn(gate, 'selfDeployedGate').mockReturnValue(testGate.config);
  await openBrowser();
  expect(await adminCall(socket, 'config.setRelay', { url: testGate.config.relayUrl })).toEqual({ relay: testGate.config.relayUrl });
  await gone();
  expect(await adminCall(socket, 'status')).toMatchObject({ relay: testGate.config.relayUrl });
});

it('opens no browser for the old connection while the connection service address changes', async () => {
  testGate = await startTestGate();
  vi.spyOn(gate, 'selfDeployedGate').mockReturnValue(testGate.config);
  const releaseRemoval = holdRemoval();
  await openBrowser();
  const changing = adminCall(socket, 'config.setRelay', { url: testGate.config.relayUrl });
  // The change has closed the browser and waits for its environment to go.
  await vi.waitFor(() => expect(workers.every(worker => !worker.alive)).toBe(true), { timeout: 10_000, interval: 20 });
  // A request on the connection that is about to be replaced is answered at once, and opens nothing.
  await expect(session.call('browserLogins.relogin.open', { site, clientRequestId: requestId() }))
    .rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
  releaseRemoval();
  expect(await changing).toEqual({ relay: testGate.config.relayUrl });
  await gone();
  expect(workers).toHaveLength(1);
});

it('refuses an upload id in the namespace of the sign-in browsers', async () => {
  const uploadId = 'browser-login-11111111-1111-4111-8111-111111111111';
  const refused = { code: RpcErrorCode.invalidParams };
  await expect(session.call('uploads.put', { uploadId, chunkSha256: 'a'.repeat(64), clientRequestId: requestId() })).rejects.toMatchObject(refused);
  await expect(session.call('uploads.commit', { uploadId, clientRequestId: requestId() })).rejects.toMatchObject(refused);
  await expect(session.call('uploads.abort', { uploadId, clientRequestId: requestId() })).rejects.toMatchObject(refused);
  await expect(session.call('uploads.abort', { uploadId: 'Browser-Login-x', clientRequestId: requestId() })).rejects.toMatchObject(refused);
});
