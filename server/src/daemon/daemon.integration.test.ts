import { readFileSync, statSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CloudClient } from '@/core/cloud/client';
import { adminCall } from '../cli/adminClient';
import { native } from '../link/native';
import { defaultVersions } from '../link/services';
import { testDir, type TestDir } from '../testing/fixtures';
import { memoryCursor, pairTestDevice } from '../testing/linkFixture';
import { mayAdminister, prepareAdminDirectory, startAdminSocket } from './adminSocket';
import { startDaemon, type Daemon } from './main';

describe('admin socket', () => {
  const servers: Server[] = [];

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
      await promisify(execFile)(process.execPath, ['scripts/build-server.mjs']);
      // npm links `bin` only when its target exists at install time, and a fresh install has no
      // build yet, so the test runs the file the package declares.
      const command = join('server', JSON.parse(readFileSync('server/package.json', 'utf8')).bin.abu);
      const { stdout } = await promisify(execFile)(process.execPath, [command, 'devices', 'list', '--admin-socket', path]);
      expect(stdout.trim()).toBe('还没有配对的设备。');
    } finally { await socket.close(); dir.remove(); }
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
