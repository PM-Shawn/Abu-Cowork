import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudClient, type CloudEvent } from '@/core/cloud/client';
import { readTaskPreferences } from '@/core/cloud/migrationManifest';
import { useSettingsStore } from '@/stores/settingsStore';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { adminCall } from '../cli/adminClient';
import { environmentLimits } from '../env/driver';
import { native } from '../link/native';
import { defaultVersions } from '../link/services';
import { testDir, type TestDir } from '../testing/fixtures';
import { memoryCursor, pairTestDevice } from '../testing/linkFixture';
import { startFakeModel } from '../worker/testing/fakeModelServer';
import { mayAdminister, prepareAdminDirectory, startAdminSocket } from './adminSocket';
import { daemonOptionsFrom, startDaemon, type Daemon } from './main';
import { LocalEnvDriver } from './testing/localEnvDriver';
import { heldAnswer, script } from './testing/runFixture';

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
    const env = new LocalEnvDriver(join(dir.path, 'env'));
    env.totalMemoryBytes = 3 * 2 ** 30 + 12_345;
    const daemon = await startDaemon({
      dataDir: join(dir.path, 'data'), adminSocket: socket, adminGroup: execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim(),
      port, versions: defaultVersions('0.63.0'),
      runs: { envDriver: () => env, imageVersion: 'test-image', workerPath, resourceDir },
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
      // A cloud conversation and its first run, as the task methods will create them.
      const task = (conversationId: string, message: string) => {
        store.db.prepare(`INSERT INTO conversations (id, title, location, workspace_kind, permission_mode, model, status, created_at, updated_at)
          VALUES (?, 'Report', 'cloud', 'empty', 'standard', ?, 'idle', ?, ?)`)
          .run(conversationId, JSON.stringify({ providerId: 'test-provider', modelId: 'test-model' }), store.now(), store.now());
        const runId = daemon.services().runs!.enqueue({ conversationId, source: 'user', message, hidden: false, createdByDeviceId: deviceId });
        return { conversationId, runId };
      };
      const lastState = (conversationId: string) => events.filter((event) => event.type === 'run.state' && event.conversationId === conversationId).at(-1)?.payload;

      const early = task('early', 'TASK_A');
      await vi.waitFor(() => expect(lastState(early.conversationId)).toEqual({ conversationId: early.conversationId, runId: early.runId, state: 'failed', reason: 'settingsNotSynced' }), { timeout: 30_000 });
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
    const env = new LocalEnvDriver(join(dir.path, 'env'));
    const start = () => startDaemon({
      dataDir: join(dir.path, 'data'), adminSocket: socket, adminGroup: execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim(),
      port, versions: defaultVersions('0.63.0'),
      runs: { envDriver: () => env, imageVersion: 'test-image', workerPath, resourceDir },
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
      const daemon = await start();
      running = daemon;
      const restarted = daemon.services();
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
      dir.remove();
    }
  }, 180_000);
});
