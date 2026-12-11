import { fork } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { setSetting } from '../store/settings';
import { registerDevice, removeDevices } from '../store/devices';
import { testStore } from '../testing/fixtures';
import { activateUpdate, markPendingUpdate, pruneOldVersions, updateSnapshot, waitingForTasks } from './install';

it('waits for running tasks and allows tasks waiting for the user to keep waiting', () => {
  const { store, dispose } = testStore();
  try {
    const insert = store.db.prepare('INSERT INTO runs(id,conversation_id,source,state) VALUES(?,?,?,?)');
    insert.run('r1', 'c1', 'user', 'waiting');
    expect(waitingForTasks(store)).toBe(false);
    insert.run('r2', 'c2', 'goal', 'running');
    expect(waitingForTasks(store)).toBe(true);
  } finally { dispose(); }
});

it('keeps current and previous versions when removing older releases seven days after a healthy update', () => {
  const { dir, dispose } = testStore();
  try {
    for (const version of ['1.0.0', '1.1.0', '1.2.0']) mkdirSync(join(dir.path, 'versions', version), { recursive: true });
    symlinkSync('versions/1.2.0', join(dir.path, 'current'));
    symlinkSync('versions/1.1.0', join(dir.path, 'previous'));
    pruneOldVersions(dir.path, 10, 10 + 6 * 86_400_000);
    expect(existsSync(join(dir.path, 'versions/1.0.0'))).toBe(true);
    pruneOldVersions(dir.path, 10, 10 + 7 * 86_400_000);
    expect(existsSync(join(dir.path, 'versions/1.0.0'))).toBe(false);
    expect(existsSync(join(dir.path, 'previous')) && existsSync(join(dir.path, 'current'))).toBe(true);
  } finally { dispose(); }
});

it.each(['early exit', '120 seconds without a health report', 'power loss before version activation',
  'power loss after version activation before pending', 'power loss after the version link was restored'])(
  'recovers a pending update after %s with the same supervisor, the previous database and a new data epoch', async fault => {
  const { dir, store } = testStore();
  const install = join(dir.path, 'opt');
  let closed = false;
  try {
    const supervisor = join(install, 'bin', 'abu-supervisor.mjs');
    await build({ entryPoints: [resolve('server/src/update/supervisor.ts')], outfile: supervisor, bundle: true, format: 'esm', platform: 'node' });
    for (const name of ['abu-envctl','runsc']) writeFileSync(join(install, 'bin', name), name);
    for (const version of ['1.0.0', '1.0.1']) {
      const root = join(install, 'versions', version);
      mkdirSync(join(root, 'bin'), { recursive: true });
      mkdirSync(join(root, 'node/bin'), { recursive: true });
      symlinkSync(process.execPath, join(root, 'node/bin/node'));
      writeFileSync(join(root, 'bin/abu-server.mjs'), version === '1.0.0'
        ? "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.ABU_DATA_DIR + '/parent', String(process.ppid));"
        : fault === '120 seconds without a health report'
          ? "process.on('message', () => {}); process.channel.ref(); console.log('trial-started');"
          : 'process.exitCode = 2;');
    }
    symlinkSync('versions/1.0.0', join(install, 'current'));
    setSetting(store, 'dataEpoch', 'before');
    const secret = store.secrets.put('test', Buffer.from('before'));
    const device = { publicKey: 'old', name: 'PC', type: 'desktop' as const, appVersion: '1', protocolVersion: 1 };
    const old = registerDevice(store, device);
    updateSnapshot(store, '1.0.0', '1.0.1');
    removeDevices(store, [old.deviceId]);
    const added = registerDevice(store, { ...device, publicKey: 'new' });
    const marker = fault === 'power loss before version activation' || fault === 'power loss after version activation before pending' ? 'activating' : 'pending';
    markPendingUpdate(store.dataDir, '1.0.0', '1.0.1', marker);
    expect(existsSync(join(store.dataDir, 'update', marker))).toBe(true);
    if (fault !== 'power loss before version activation') activateUpdate(install, '1.0.0', '1.0.1');
    setSetting(store, 'dataEpoch', 'during');
    setSetting(store, 'concurrency', '999');
    store.close();
    closed = true;
    if (fault === 'power loss after the version link was restored') {
      unlinkSync(join(install, 'current'));
      symlinkSync('versions/1.0.0', join(install, 'current'));
    }
    const clock = join(dir.path, 'clock.mjs');
    writeFileSync(clock, [
      "import { mock } from 'node:test';",
      "mock.timers.enable({apis:['setTimeout']});",
      "process.on('message', message => { if (message === 'advance') mock.timers.tick(120000); });",
      'process.channel?.unref();',
    ].join('\n'));
    let advanced = false;
    const child = fork(supervisor, [], { silent: true, execArgv: fault === '120 seconds without a health report' ? ['--import', clock] : [],
      env: { ...process.env, ABU_DATA_DIR: dir.path, ABU_INSTALL_DIR: install } });
    try {
      createInterface({ input: child.stdout! }).on('line', line => {
        if (line === 'trial-started') { advanced = true; child.send('advance'); }
      });
      expect(await new Promise<number | null>((done, reject) => child.once('error', reject).once('exit', done))).toBe(0);
      expect(advanced).toBe(fault === '120 seconds without a health report');
    } finally { child.kill(); }
    expect(readFileSync(join(dir.path, 'parent'), 'utf8')).toBe(String(child.pid));
    expect(realpathSync(join(install, 'current'))).toBe(realpathSync(join(install, 'versions/1.0.0')));
    expect(existsSync(join(dir.path, 'update/pending'))).toBe(false);
    const db = new DatabaseSync(join(dir.path, 'abu.db'));
    try {
      const epoch = db.prepare("SELECT value FROM settings WHERE key='dataEpoch'").get()?.value;
      expect(epoch).toEqual(expect.any(String));
      expect(['before','during']).not.toContain(epoch);
      expect(db.prepare("SELECT 1 FROM settings WHERE key='concurrency'").get()).toBeUndefined();
      expect(db.prepare('SELECT 1 FROM secrets WHERE id=?').get(secret)).toBeDefined();
      expect(db.prepare('SELECT removed_at FROM devices WHERE id=?').get(old.deviceId)?.removed_at).toBe(store.now());
      expect(db.prepare('SELECT removed_at FROM devices WHERE id=?').get(added.deviceId)?.removed_at).toBeNull();
      expect(JSON.parse(String(db.prepare("SELECT payload FROM events WHERE type='update.status'").get()?.payload)))
        .toMatchObject({ state: 'rolledBack', error: 'healthCheckFailed' });
    } finally { db.close(); }
    for (const name of ['abu-envctl','runsc']) expect(readFileSync(join(install, 'bin', name), 'utf8')).toBe(name);
  } finally {
    if (!closed) store.close();
    dir.remove();
  }
}, 30_000);
