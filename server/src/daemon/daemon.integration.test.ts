import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudClient, type CloudEvent } from '@/core/cloud/client';
import { readTaskPreferences } from '@/core/cloud/migrationManifest';
import { useSettingsStore } from '@/stores/settingsStore';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { adminCall } from '../cli/adminClient';
import { environmentLimits } from '../env/driver';
import { createEventLog } from '../link/events';
import { native } from '../link/native';
import { defaultVersions } from '../link/services';
import { manualClock, T0, testDir, testStore, type TestDir } from '../testing/fixtures';
import { memoryCursor, pairTestDevice } from '../testing/linkFixture';
import { startFakeModel } from '../worker/testing/fakeModelServer';
import { mayAdminister, prepareAdminDirectory, startAdminSocket } from './adminSocket';
import { daemonOptionsFrom, startDaemon, type Daemon } from './main';
import { fileBytes } from './storage';
import { supervise } from '../update/supervisor';
import { RunService } from './runs';
import { LocalConnectorDriver, LocalEnvDriver } from './testing/localEnvDriver';
import { heldAnswer, script, waitForEnvironmentCleanup } from './testing/runFixture';
import { RunscDriver } from '../env/runscDriver';
import { openStore, SCHEMA_VERSION } from '../store/store';

describe('admin socket', () => {
  const servers: Server[] = [];

  it('resolves daemon paths relative to the launch directory before changing it', () => {
    const env = { ABU_ENV_IMAGE_VERSION: 'test-image', ABU_RESOURCE_DIR: 'resources' };
    const options = daemonOptionsFrom(env, { dataDir: 'data', adminSocket: 'run/admin.sock' }, '0.63.0', 'bin/worker.mjs');

    expect(options).toMatchObject({
      dataDir: resolve('data'),
      adminSocket: resolve('run/admin.sock'),
      runs: { workerPath: resolve('bin/worker.mjs'), resourceDir: resolve('resources') },
    });
  });

  it('reads the admin group from the option, else from ABU_ADMIN_GROUP, which the supervisor passes on', () => {
    const env = { ABU_ENV_IMAGE_VERSION: 'test-image', ABU_RESOURCE_DIR: 'resources' };
    const args = { dataDir: 'data', adminSocket: 'run/admin.sock' };
    expect(daemonOptionsFrom(env, args, '0.63.0', 'bin/worker.mjs').adminGroup).toBeUndefined();
    expect(daemonOptionsFrom({ ...env, ABU_ADMIN_GROUP: 'staff' }, args, '0.63.0', 'bin/worker.mjs').adminGroup).toBe('staff');
    expect(daemonOptionsFrom({ ...env, ABU_ADMIN_GROUP: 'staff' }, { ...args, adminGroup: 'wheel' }, '0.63.0', 'bin/worker.mjs').adminGroup).toBe('wheel');
  });

  it('reports health only for the release the supervisor is trying after an update', () => {
    const env = { ABU_ENV_IMAGE_VERSION: 'test-image', ABU_RESOURCE_DIR: 'resources' };
    const args = { dataDir: 'data', adminSocket: 'run/admin.sock' };
    expect(daemonOptionsFrom({ ...env, ABU_UPDATE_TRIAL: '1' }, args, '0.63.0', 'bin/worker.mjs').updateTrial).toEqual({});
    expect(daemonOptionsFrom({ ...env, ABU_UPDATE_TRIAL: '0' }, args, '0.63.0', 'bin/worker.mjs').updateTrial).toBeUndefined();
    expect(daemonOptionsFrom(env, args, '0.63.0', 'bin/worker.mjs').updateTrial).toBeUndefined();
  });

  describe('npm abu command', () => {
    beforeAll(async () => {
      await promisify(execFile)(process.execPath, ['scripts/build-server.mjs']);
    });

    it('runs the npm abu management command against a group-owned admin socket', async () => {
      const dir = testDir();
      const path = join(dir.path, 'admin.sock');
      const group = execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim();
      const gid = prepareAdminDirectory(path, group);
      const socket = await startAdminSocket(path, async method => {
        expect(method).toBe('devices.list');
        return [];
      }, gid);
      try {
        expect(statSync(path).gid).toBe(gid);
        expect(statSync(path).mode & 0o7777).toBe(0o660);
        expect(statSync(dir.path).gid).toBe(gid);
        expect(statSync(dir.path).mode & 0o7777).toBe(0o750);
        // npm links `bin` only when its target exists at install time, and a fresh install has no
        // build yet, so the test runs the file the package declares.
        const command = join('server', JSON.parse(readFileSync('server/package.json', 'utf8')).bin.abu);
        const { stdout } = await promisify(execFile)(process.execPath, [command, 'devices', 'list', '--admin-socket', path]);
        expect(stdout.trim()).toBe('还没有配对的设备。');
      } finally { await socket.close(); dir.remove(); }
    });

    it('gives the admin socket folder the group of ABU_ADMIN_GROUP when the supervisor starts the daemon', async () => {
      const dir = testDir();
      try {
        const install = join(dir.path, 'opt');
        const version = join(install, 'versions', '1.0.0');
        for (const folder of ['bin', 'node/bin', 'resources']) mkdirSync(join(version, folder), { recursive: true });
        symlinkSync(process.execPath, join(version, 'node/bin/node'));
        symlinkSync(resolve('server', JSON.parse(readFileSync('server/package.json', 'utf8')).bin.abu), join(version, 'bin/abu-server.mjs'));
        writeFileSync(join(version, 'image.env'), 'ABU_ENV_IMAGE_VERSION=test\n');
        symlinkSync('versions/1.0.0', join(install, 'current'));
        // A group of this user other than the one a new folder here gets by itself.
        const inherited = statSync(dir.path).gid;
        const ids = execFileSync('id', ['-G'], { encoding: 'utf8' }).trim().split(/\s+/).map(Number);
        const names = execFileSync('id', ['-Gn'], { encoding: 'utf8' }).trim().split(/\s+/);
        const index = ids.findIndex(id => id !== inherited);
        expect(index).toBeGreaterThanOrEqual(0);
        const socket = join(dir.path, 'admin', 'admin.sock');
        vi.stubEnv('ABU_ADMIN_SOCKET', socket);
        vi.stubEnv('ABU_ADMIN_GROUP', names[index]);
        // A file holds the place of the data folder, so the daemon stops right after it prepared the admin folder.
        writeFileSync(join(dir.path, 'data'), '');
        await expect(supervise(install, join(dir.path, 'data', 'abu'), false)).resolves.toBe(1);
        expect(statSync(join(dir.path, 'admin')).gid).toBe(ids[index]);
      } finally { vi.unstubAllEnvs(); dir.remove(); }
    });
  });

  it('allows root and the configured administrative group under an ordinary daemon account', () => {
    expect(mayAdminister({ uid: 0, gid: 0, groups: [] }, 990)).toBe(true);
    expect(mayAdminister({ uid: 501, gid: 990, groups: [] }, 990)).toBe(true);
    expect(mayAdminister({ uid: 501, gid: 20, groups: [990] }, 990)).toBe(true);
    expect(mayAdminister({ uid: 501, gid: 20, groups: [20] }, 990)).toBe(false);
  });

  it('reads the connecting process from the kernel', async () => {
    const dir = testDir();
    const path = join(dir.path, 'peer.sock');
    const accepted = new Promise<Socket>((resolve) => {
      const server = createServer(resolve);
      server.listen(path, () => connect(path));
      servers.push(server);
    });
    const peer = native.peerCredentials((await accepted as unknown as { _handle: { fd: number } })._handle.fd);
    expect(peer.uid).toBe(process.getuid!());
    expect(peer.gid).toBe(process.getgid!());
    expect(peer.groups).toContain(process.getgid!());
    expect(() => native.peerCredentials(-1)).toThrow();
    for (const server of servers.splice(0)) server.close();
    dir.remove();
  });

  describe('with a running daemon', () => {
    let dir: TestDir;
    let daemon: Daemon;
    let socket: string;
    const port = 27950;

    beforeEach(async () => {
      dir = testDir();
      socket = join(dir.path, 'admin.sock');
      daemon = await startDaemon({ dataDir: join(dir.path, 'data'), adminSocket: socket, adminGroup: execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim(), port, versions: defaultVersions('0.63.0') });
    });

    afterEach(async () => {
      await daemon?.stop();
      dir.remove();
    });

    it('opens the socket to its owner and group only and shows the first pairing code', async () => {
      expect(statSync(socket).mode & 0o777).toBe(0o660);
      expect(statSync(dir.path).mode & 0o777).toBe(0o750);
      expect(statSync(socket).gid).toBe(process.getgid!());
      const current = await adminCall(socket, 'pair.current') as { code: string };
      expect(current.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
      const replaced = await adminCall(socket, 'pair.new') as { code: string };
      expect(replaced.code).not.toBe(current.code);
      expect((await adminCall(socket, 'pair.current') as { code: string }).code).toBe(replaced.code);
    });

    it('lists devices and removes one, closing its connection', async () => {
      const { store, identity } = daemon.services();
      const desktop = pairTestDevice(store, identity, port);
      const session = new CloudClient({
        transport: desktop.transport, server: desktop.server, appVersion: '0.63.0', platform: 'darwin', cursor: memoryCursor(), onReset: () => {},
      });
      expect(await session.connect()).toBe('connected');
      const closed = new Promise<void>((resolve) => session.onStateChange((state) => state === 'disconnected' && resolve()));

      const listed = await adminCall(socket, 'devices.list') as Array<{ deviceId: string; connected: boolean }>;
      expect(listed).toEqual([expect.objectContaining({ deviceId: desktop.device.deviceId, connected: true })]);
      await adminCall(socket, 'devices.remove', { deviceId: desktop.device.deviceId });
      await closed;
      expect(await adminCall(socket, 'devices.list')).toEqual([]);
      await expect(adminCall(socket, 'devices.remove', { deviceId: desktop.device.deviceId })).rejects.toThrow(/没有编号为/);
      await desktop.host.closeAll();
    });
  });
});

describe('daemon runs', () => {
  it('cancels a pending connector handshake and removes the task environment on low space', async () => {
    const { store, dispose } = testStore();
    const events = createEventLog(store);
    const started = Promise.withResolvers<void>();
    const driver = new LocalConnectorDriver(join(store.dataDir, 'connector-env'), 0, started.resolve);
    let opening: AbortSignal | undefined;
    const service = await RunService.start({
      store, events: () => events, envDriver: new LocalEnvDriver(join(store.dataDir, 'env')),
      imageVersion: 'test', workerPath: join(store.dataDir, 'worker.mjs'), resourceDir: store.dataDir,
      cpus: 2, totalMemoryBytes: 4 * 2 ** 30, deviceTools: () => [],
      settings: () => ({ revision: 1, settings: { language: 'en-US' } }),
      connectors: () => [{ id: 'pending', connector: {
        transport: 'stdio', name: 'Pending', command: process.execPath, args: ['-e', 'process.stdin.resume()'],
      } }],
      connectorDriver: async signal => { opening = signal; return driver; },
      egress: () => { throw new Error('Unexpected HTTP request'); },
    });
    try {
      store.db.exec(`INSERT INTO conversations(id,title,location,permission_mode,model,status,created_at,updated_at)
        VALUES ('notes','Notes','cloud','standard','{"providerId":"test","modelId":"test"}','idle',1,1)`);
      const runId = service.enqueue({ conversationId: 'notes', source: 'user', message: 'Read', hidden: false });
      await started.promise;
      const ended = Promise.withResolvers<void>();
      const read = () => store.db.prepare('SELECT state, error, env_state FROM runs WHERE id=?').get(runId);
      const off = service.onChange(() => { if (read()?.state === 'failed') ended.resolve(); });
      await service.failForDisk(runId, 'lowSpace', true);
      expect(opening?.aborted).toBe(true);
      await ended.promise;
      off();
      await waitForEnvironmentCleanup(service, 'notes');
      expect(read()).toEqual({ state: 'failed', error: 'lowSpace', env_state: 'none' });
      expect(driver.environments.size).toBe(0);
      expect(existsSync(join(store.dataDir, 'workspaces', driver.created[0]))).toBe(false);
    } finally {
      await service.halt();
      dispose();
    }
  });

  it('fails a task sent before the desktop synced its settings, keeps serving, and runs the next task with the synced settings in an environment sized to the runtime', async () => {
    const dir = testDir();
    const port = 27950;
    const workerPath = join(dir.path, 'worker.mjs');
    const resourceDir = join(dir.path, 'resources');
    mkdirSync(join(resourceDir, 'builtin-skills'), { recursive: true });
    await buildWorker({ outfile: workerPath });
    const model = await startFakeModel(script({ TASK_B: ['B done.'] }));
    const socket = join(dir.path, 'admin.sock');
    // A runtime with less memory than the host, as Docker Desktop's virtual machine has.
    const env = new LocalEnvDriver(join(dir.path, 'env'), { dataDir: join(dir.path, 'data') });
    env.totalMemoryBytes = 3 * 2 ** 30 + 12_345;
    const daemon = await startDaemon({
      dataDir: join(dir.path, 'data'), adminSocket: socket, adminGroup: execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim(),
      port, versions: defaultVersions('0.63.0'),
      runs: {
        envDriver: () => env, connectorDriver: async () => new LocalConnectorDriver(join(dir.path, 'connector-env')),
        imageVersion: 'test-image', workerPath, resourceDir,
      },
    });
    const { store, identity } = daemon.services();
    const desktop = pairTestDevice(store, identity, port);
    const session = new CloudClient({
      transport: desktop.transport, server: desktop.server, appVersion: '0.63.0', platform: 'darwin', cursor: memoryCursor(), onReset: () => {},
    });
    try {
      expect(await session.connect()).toBe('connected');
      const events: CloudEvent[] = [];
      await session.subscribe(null, (event) => events.push(event));
      const deviceId = desktop.device.deviceId;
      const hlc = (counter: number) => ({ time: 1_796_803_200_000, counter, deviceId });
      // A cloud conversation with its empty workspace folder and its first run, as the task methods will create them.
      const task = (conversationId: string, message: string) => {
        mkdirSync(join(store.dataDir, 'workspaces', conversationId), { recursive: true });
        store.db.prepare(`INSERT INTO conversations (id, title, location, workspace_kind, permission_mode, model, status, created_at, updated_at)
          VALUES (?, 'Report', 'cloud', 'empty', 'standard', ?, 'idle', ?, ?)`)
          .run(conversationId, JSON.stringify({ providerId: 'test-provider', modelId: 'test-model' }), store.now(), store.now());
        const runId = daemon.services().runs!.enqueue({ conversationId, source: 'user', message, hidden: false, createdByDeviceId: deviceId });
        return { conversationId, runId };
      };
      const lastState = (conversationId: string) => events.filter((event) => event.type === 'run.state' && event.conversationId === conversationId).at(-1)?.payload;

      const early = task('early', 'TASK_A');
      await vi.waitFor(() => expect(lastState(early.conversationId)).toEqual({
        conversationId: early.conversationId, runId: early.runId, inputId: early.runId, state: 'failed', reason: 'settingsNotSynced',
        queuedInputs: [expect.objectContaining({ id: early.runId, text: 'TASK_A', paused: true })],
      }), { timeout: 30_000 });
      expect(await adminCall(socket, 'status')).toMatchObject({ serverId: identity.serverId });

      await session.call('migration.apply', {
        clientRequestId: '00000000-0000-4000-8000-000000000012',
        providers: [{
          id: 'test-provider', hlc: hlc(0), secrets: { apiKey: 'daemon-synced-key' },
          config: {
            id: 'test-provider', source: 'custom', name: 'Test provider', enabled: true, apiFormat: 'openai-compatible',
            baseUrl: model.baseUrl, status: 'verified', sortOrder: 0,
            models: [{ id: 'test-model', name: 'Test model', capabilities: ['tool_use'], contextWindow: 64000 }],
            declaredCapabilities: { supportsTools: true, supportsImages: false },
          },
        }],
        preferences: { hlc: hlc(1), values: { ...readTaskPreferences({ ...useSettingsStore.getState(), language: 'en-US' }), maxOutputTokens: 1024 } },
      });
      const next = task('next', 'TASK_B');
      // The finished run's notice is its last event; the desktop disconnects only after it arrived.
      await vi.waitFor(() => expect(events.some((event) => event.type === 'notification' && event.conversationId === next.conversationId)).toBe(true), { timeout: 60_000 });
      expect(lastState(next.conversationId)).toEqual({ conversationId: next.conversationId, runId: next.runId, state: 'finished' });
      expect(model.authorizations).toEqual(['Bearer daemon-synced-key']);
      expect((model.calls[0] as { max_tokens?: number }).max_tokens).toBe(1024);
      expect(store.db.prepare('SELECT kind FROM notifications ORDER BY rowid').all()).toEqual([{ kind: 'done' }]);
      expect(env.limits.size).toBeGreaterThan(0);
      for (const limits of env.limits.values()) expect(limits).toEqual(environmentLimits(env.totalMemoryBytes));
    } finally {
      session.close();
      await desktop.host.closeAll();
      await daemon.stop();
      await model.close();
      dir.remove();
    }
  }, 120_000);

  it('starts again over a task left running when every desktop was removed, and goes on once a desktop syncs', async () => {
    const dir = testDir();
    const port = 27951;
    const workerPath = join(dir.path, 'worker.mjs');
    const resourceDir = join(dir.path, 'resources');
    mkdirSync(join(resourceDir, 'builtin-skills'), { recursive: true });
    await buildWorker({ outfile: workerPath });
    const cut = heldAnswer();
    const model = await startFakeModel(script({ TASK_A: [() => cut.promise, 'A done.'] }));
    const socket = join(dir.path, 'admin.sock');
    // The task environments outlive the daemon, as the containers of a real server do.
    const env = new LocalEnvDriver(join(dir.path, 'env'), { dataDir: join(dir.path, 'data') });
    const connectorEnv = new LocalConnectorDriver(join(dir.path, 'connector-env'));
    const start = () => startDaemon({
      dataDir: join(dir.path, 'data'), adminSocket: socket, adminGroup: execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim(),
      port, versions: defaultVersions('0.63.0'),
      runs: { envDriver: () => env, connectorDriver: async () => connectorEnv, imageVersion: 'test-image', workerPath, resourceDir },
    });
    /**
     * A paired desktop, connected and subscribed, that syncs its settings with `migration.apply`,
     * stamped at `time` so a later desktop's settings are the newer ones.
     */
    const connectDesktop = async (daemon: Daemon, name: string, time: number) => {
      const { store, identity } = daemon.services();
      const device = pairTestDevice(store, identity, port, name);
      const session = new CloudClient({
        transport: device.transport, server: device.server, appVersion: '0.63.0', platform: 'darwin', cursor: memoryCursor(), onReset: () => {},
      });
      expect(await session.connect()).toBe('connected');
      const events: CloudEvent[] = [];
      await session.subscribe(null, (event) => events.push(event));
      const deviceId = device.device.deviceId;
      const hlc = (counter: number) => ({ time, counter, deviceId });
      const sync = (apiKey: string) => session.call('migration.apply', {
        clientRequestId: crypto.randomUUID(),
        providers: [{
          id: 'test-provider', hlc: hlc(0), secrets: { apiKey },
          config: {
            id: 'test-provider', source: 'custom', name: 'Test provider', enabled: true, apiFormat: 'openai-compatible',
            baseUrl: model.baseUrl, status: 'verified', sortOrder: 0,
            models: [{ id: 'test-model', name: 'Test model', capabilities: ['tool_use'], contextWindow: 64000 }],
            declaredCapabilities: { supportsTools: true, supportsImages: false },
          },
        }],
        preferences: { hlc: hlc(1), values: readTaskPreferences({ ...useSettingsStore.getState(), language: 'en-US' }) },
      });
      const close = async () => {
        session.close();
        await device.host.closeAll();
      };
      return { deviceId, events, sync, close };
    };

    const first = await start();
    let running: Daemon | undefined = first;
    const laptop = await connectDesktop(first, 'laptop', 1_796_803_200_000);
    let office: Awaited<ReturnType<typeof connectDesktop>> | undefined;
    try {
      await laptop.sync('laptop-key');
      const { store } = first.services();
      mkdirSync(join(store.dataDir, 'workspaces', 'a'), { recursive: true });
      store.db.prepare(`INSERT INTO conversations (id, title, location, workspace_kind, permission_mode, model, status, created_at, updated_at)
        VALUES ('a', 'Report', 'cloud', 'empty', 'standard', ?, 'idle', ?, ?)`)
        .run(JSON.stringify({ providerId: 'test-provider', modelId: 'test-model' }), store.now(), store.now());
      first.services().runs!.enqueue({ conversationId: 'a', source: 'user', message: 'TASK_A', hidden: false });
      await vi.waitFor(() => expect(model.calls).toHaveLength(1), { timeout: 30_000 });

      // The laptop is removed while its task runs, then the server restarts.
      await adminCall(socket, 'devices.remove', { deviceId: laptop.deviceId });
      await laptop.close();
      running = undefined;
      await first.stop();
      // A daemon that ended without closing its attempt's connectors left their environment,
      // with a connector still running in it, and its folder; a probe's folder was left alone.
      const leftover = 'connector-' + crypto.randomUUID();
      const leftoverFolder = join(dir.path, 'data', 'workspaces', leftover);
      const probeFolder = join(dir.path, 'data', 'workspaces', 'connector-' + crypto.randomUUID());
      for (const folder of [leftoverFolder, probeFolder]) mkdirSync(folder, { recursive: true });
      const connector = (await connectorEnv.create(leftover)).exec(['sleep', '600'], { cwd: '/workspace', env: {}, stdin: true });
      const warn = vi.spyOn(console, 'warn');
      const daemon = await start();
      running = daemon;
      const restarted = daemon.services();
      // The started daemon has removed them before its first attempt, which waits for a desktop's settings.
      expect(model.calls).toHaveLength(1);
      expect(connectorEnv.environments.has(leftover)).toBe(false);
      expect(existsSync(leftoverFolder) || existsSync(probeFolder)).toBe(false);
      expect(connectorEnv.log).toContain(`remove:${leftover}`);
      expect(warn.mock.calls.flat().filter(line => String(line).includes(leftover)))
        .toEqual([`[connectors] removed connector environment ${leftover}, left by an earlier daemon`]);
      warn.mockRestore();
      expect(await connector.exit).toBe(128);
      expect(await adminCall(socket, 'status')).toMatchObject({ serverId: restarted.identity.serverId });
      const runRow = () => restarted.store.db.prepare("SELECT state FROM runs WHERE conversation_id = 'a'").get() as { state: string };
      // The restart decision is made without synced settings; the run waits in the queue for them.
      await vi.waitFor(() => expect(runRow().state).toBe('queued'), { timeout: 30_000 });
      expect(restarted.store.db.prepare('SELECT count(*) AS count FROM notifications').get()).toEqual({ count: 0 });

      office = await connectDesktop(daemon, 'office', 1_796_803_260_000);
      await office.sync('office-key');
      const events = office.events;
      await vi.waitFor(() => expect(events.some((event) => event.type === 'notification' && event.conversationId === 'a')).toBe(true), { timeout: 60_000 });
      expect(runRow().state).toBe('finished');
      expect(model.authorizations).toEqual(['Bearer laptop-key', 'Bearer office-key']);
      expect(restarted.store.db.prepare('SELECT kind FROM notifications ORDER BY rowid').all()).toEqual([{ kind: 'done' }]);
    } finally {
      cut.release('Cut off.');
      await office?.close();
      await running?.stop();
      await model.close();
      // A daemon that kept the leftover environment leaves its process to the test.
      for (const id of await connectorEnv.listEnvironments('', 'connector-')) await connectorEnv.remove(id);
      dir.remove();
    }
  }, 180_000);
});

describe('update trial health', () => {
  const startedIn = process.cwd();
  let bundle: TestDir;
  let workerPath: string;
  let resourceDir: string;
  beforeAll(async () => {
    bundle = testDir();
    workerPath = join(bundle.path, 'worker.mjs');
    resourceDir = join(bundle.path, 'resources');
    mkdirSync(join(resourceDir, 'builtin-skills'), { recursive: true });
    await buildWorker({ outfile: workerPath });
  }, 30_000);
  afterAll(() => bundle?.remove());
  afterEach(() => process.chdir(startedIn));

  /** The release's task environment check in local folders: this machine has no envctl. */
  function probe(dir: string) {
    const local = new LocalEnvDriver(join(dir, 'probe-env'));
    const driver = new RunscDriver();
    vi.spyOn(driver, 'create').mockImplementation(id => local.create(id));
    return { driver, select: vi.fn(async () => driver) };
  }

  function trialOptions(dir: string, port: number, updateTrial: NonNullable<Parameters<typeof startDaemon>[0]['updateTrial']>) {
    return {
      dataDir: join(dir, 'data'), adminSocket: join(dir, 'admin.sock'), adminGroup: execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim(),
      port, versions: defaultVersions('0.63.0'),
      runs: {
        envDriver: () => new LocalEnvDriver(join(dir, 'env')), connectorDriver: async () => new LocalConnectorDriver(join(dir, 'connector-env')),
        imageVersion: 'test-image', workerPath, resourceDir,
      },
      updateTrial,
    };
  }

  it('reports once the database, the link, the pairing entry, the admin socket and the run queue serve', async () => {
    const dir = testDir();
    const port = 27952;
    // A run the previous release left running, stopped by the person before the update.
    mkdirSync(join(dir.path, 'data', 'conversations', 'a'), { recursive: true });
    const seed = openStore(join(dir.path, 'data', 'abu.db'));
    seed.db.prepare(`INSERT INTO conversations (id, title, location, workspace_kind, permission_mode, model, status, created_at, updated_at)
      VALUES ('a', 'Report', 'cloud', 'empty', 'standard', ?, 'running', ?, ?)`)
      .run(JSON.stringify({ providerId: 'test-provider', modelId: 'test-model' }), seed.now(), seed.now());
    seed.db.prepare("INSERT INTO runs (id, conversation_id, source, state, stop_at_step_boundary, started_at) VALUES ('left', 'a', 'user', 'running', 1, ?)")
      .run(seed.now());
    seed.close();
    const socket = join(dir.path, 'admin.sock');
    const { select } = probe(dir.path);
    let services: ReturnType<Daemon['services']> | undefined;
    const send = vi.fn(async (message: { type: 'abu:healthy' }) => {
      // The supervisor keeps the release from this message on, so everything listens already. Until
      // it commits the trial, the admin socket answers with a refusal and sessions wait.
      expect(message).toEqual({ type: 'abu:healthy' });
      await expect(adminCall(socket, 'status')).rejects.toThrow('服务器正在处理其他管理操作');
      await new Promise<void>((done, fail) => {
        const probeSocket = connect(port, '127.0.0.1');
        probeSocket.once('connect', () => { probeSocket.destroy(); done(); }).once('error', fail);
      });
      const { store } = services!;
      expect(store.db.prepare("SELECT state FROM runs WHERE id = 'left'").get()).toEqual({ state: 'stopped' });
    });
    let daemon: Daemon | undefined;
    try {
      daemon = await startDaemon({ ...trialOptions(dir.path, port, { select, send }), extend: (started) => { services = started; } });
      expect(send).toHaveBeenCalledOnce();
      expect(select).toHaveBeenCalledOnce();
      // No update marker is left, so the trial is committed and everything serves.
      expect(await adminCall(socket, 'status')).toMatchObject({ port, devices: 0 });
      const { store, identity } = services!;
      const desktop = pairTestDevice(store, identity, port);
      const session = new CloudClient({
        transport: desktop.transport, server: desktop.server, appVersion: '0.63.0', platform: 'darwin', cursor: memoryCursor(), onReset: () => {},
      });
      try {
        expect(await session.connect()).toBe('connected');
      } finally {
        session.close();
        await desktop.host.closeAll();
      }
    } finally {
      await daemon?.stop();
      dir.remove();
    }
  }, 60_000);

  it('withholds the report when the database of the release cannot be opened', async () => {
    const dir = testDir();
    mkdirSync(join(dir.path, 'data'));
    const seed = openStore(join(dir.path, 'data', 'abu.db'));
    seed.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    seed.close();
    const { select } = probe(dir.path);
    const send = vi.fn(async () => {});
    try {
      await expect(startDaemon(trialOptions(dir.path, 27953, { select, send }))).rejects.toThrow(/schema version/);
      expect(select).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    } finally {
      dir.remove();
    }
  });

  it('withholds the report and stops serving when the release cannot create a task environment', async () => {
    const dir = testDir();
    const port = 27953;
    const socket = join(dir.path, 'admin.sock');
    const { driver, select } = probe(dir.path);
    vi.mocked(driver.create).mockRejectedValue(new Error('task image unavailable'));
    const send = vi.fn(async () => {});
    try {
      await expect(startDaemon(trialOptions(dir.path, port, { select, send }))).rejects.toThrow('task image unavailable');
      expect(send).not.toHaveBeenCalled();
      // Stopped: the supervisor sees the process end and restores the previous release.
      await expect(adminCall(socket, 'status')).rejects.toThrow(/not answering/);
      expect(process.cwd()).toBe(startedIn);
      const entry = createServer();
      await new Promise<void>((done, fail) => entry.once('error', fail).listen(port, () => done()));
      await new Promise<void>((done) => entry.close(() => done()));
    } finally {
      dir.remove();
    }
  }, 60_000);

  it('keeps the data snapshot of the update until the supervisor committed the trial, then removes it', async () => {
    const dir = testDir();
    const snapshot = join(dir.path, 'data', 'update', 'snapshot-0.62.0');
    const pending = join(dir.path, 'data', 'update', 'pending');
    mkdirSync(snapshot, { recursive: true });
    writeFileSync(join(snapshot, 'abu.db'), 'database before the update');
    writeFileSync(join(snapshot, 'release.json'), JSON.stringify({ from: '0.62.0', to: '0.63.0' }));
    writeFileSync(pending, JSON.stringify({ from: '0.62.0', to: '0.63.0' }));
    const { select } = probe(dir.path);
    const send = vi.fn(async () => {
      // A rollback until the commit restores this snapshot.
      expect(readFileSync(join(snapshot, 'abu.db'), 'utf8')).toBe('database before the update');
      rmSync(pending);
    });
    let daemon: Daemon | undefined;
    try {
      daemon = await startDaemon(trialOptions(dir.path, 27956, { select, send }));
      expect(send).toHaveBeenCalledOnce();
      expect(existsSync(snapshot)).toBe(false);
    } finally {
      await daemon?.stop();
      dir.remove();
    }
  }, 60_000);
});

describe('daemon start after an interrupted step', () => {
  it('removes backup records without archives, archives without records and update snapshots of committed updates, and keeps what the server did not make', async () => {
    const dir = testDir();
    const data = join(dir.path, 'data');
    mkdirSync(join(data, 'backups', 'auto'), { recursive: true });
    mkdirSync(join(data, 'backups', 'staging'), { recursive: true });
    const seed = openStore(join(data, 'abu.db'), manualClock());
    const record = seed.db.prepare(`INSERT INTO backups(id,kind,path,bytes,file_sha256,manifest_sha256,created_at,completed_at,sequence)
      VALUES(?,?,?,?,?,?,?,?,?)`);
    let sequence = 0;
    const add = (id: string, kind: 'auto' | 'manual', file: boolean) => {
      const path = join(data, 'backups', kind === 'auto' ? 'auto' : 'staging', id + '.abubackup');
      if (file) writeFileSync(path, 'archive ' + id);
      record.run(id, kind, path, file ? ('archive ' + id).length : 7, 'a'.repeat(64), 'b'.repeat(64), T0, T0, ++sequence);
      return path;
    };
    const kept = add('00000000-0000-4000-8000-000000000001', 'auto', true);
    add('00000000-0000-4000-8000-000000000002', 'auto', false);
    const manual = add('00000000-0000-4000-8000-000000000004', 'manual', true);
    seed.close();
    // Archives renamed into place before their record was written.
    const unrecordedAuto = join(data, 'backups', 'auto', '00000000-0000-4000-8000-000000000005.abubackup');
    const unrecordedManual = join(data, 'backups', 'staging', '00000000-0000-4000-8000-000000000006.abubackup');
    writeFileSync(unrecordedAuto, 'archive');
    writeFileSync(unrecordedManual, 'archive');
    // An administrator's own files: a copied backup to restore, and a folder with the name of an archive.
    const userFile = join(data, 'backups', 'auto', 'user-file');
    writeFileSync(userFile, 'user');
    const copied = join(data, 'backups', 'staging', 'quarterly.abubackup');
    writeFileSync(copied, 'quarterly');
    const folder = join(data, 'backups', 'staging', '00000000-0000-4000-8000-000000000007.abubackup');
    mkdirSync(folder);
    // The snapshot of an update whose trial the supervisor committed before this start, its
    // staging directory, and an administrator's notes named like a snapshot.
    const snapshot = join(data, 'update', 'snapshot-0.62.0');
    mkdirSync(snapshot, { recursive: true });
    writeFileSync(join(snapshot, 'abu.db'), 'database before the update');
    writeFileSync(join(snapshot, 'release.json'), JSON.stringify({ from: '0.62.0', to: '0.63.0' }));
    const staging = join(data, 'update', '.snapshot-Ab12Cd');
    mkdirSync(staging);
    const notes = join(data, 'update', 'snapshot-notes');
    mkdirSync(notes);
    writeFileSync(join(notes, 'notes.txt'), 'notes');
    const unconfirmed = join(data, 'update', 'snapshot-0.61.0');
    mkdirSync(unconfirmed);
    writeFileSync(join(unconfirmed, 'release.json'), JSON.stringify({ from: '0.60.0', to: '0.61.0' }));
    let services: ReturnType<Daemon['services']> | undefined;
    let daemon: Daemon | undefined;
    try {
      daemon = await startDaemon({
        dataDir: data, adminSocket: join(dir.path, 'admin.sock'), adminGroup: execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim(),
        port: 27956, versions: defaultVersions('0.63.0'), extend: (started) => { services = started; },
      });
      const { store } = services!;
      expect(store.db.prepare('SELECT id FROM backups ORDER BY id').all().map(row => row.id)).toEqual([
        '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000004',
      ]);
      expect(existsSync(kept)).toBe(true);
      expect(existsSync(manual)).toBe(true);
      expect(existsSync(unrecordedAuto)).toBe(false);
      expect(existsSync(unrecordedManual)).toBe(false);
      expect(readFileSync(userFile, 'utf8')).toBe('user');
      expect(readFileSync(copied, 'utf8')).toBe('quarterly');
      expect(existsSync(folder)).toBe(true);
      const usage = (bucket: string) => store.db.prepare("SELECT bytes FROM storage_usage WHERE scope='backup' AND scope_id=?").get(bucket)?.bytes;
      expect(usage('auto')).toBe(fileBytes(join(data, 'backups', 'auto')));
      expect(usage('staging')).toBe(fileBytes(join(data, 'backups', 'staging')));
      expect(existsSync(snapshot)).toBe(false);
      expect(existsSync(staging)).toBe(false);
      expect(readFileSync(join(notes, 'notes.txt'), 'utf8')).toBe('notes');
      expect(existsSync(unconfirmed)).toBe(true);
    } finally {
      await daemon?.stop();
      dir.remove();
    }
  }, 60_000);
});
