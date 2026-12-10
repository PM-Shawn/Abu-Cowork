import { createHash, createPublicKey } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createEventLog } from '../link/events';
import { testStore } from '../testing/fixtures';
import { UpdateManager } from './manager';

it('pauses at the requested boundary and verifies all artifacts before snapshot and activation', async () => {
  const { store, dispose } = testStore();
  try {
    const target = '1.1.0';
    const data = Buffer.from('signed content');
    const files = Object.fromEntries(['server', 'task', 'connector'].map(kind => [
      `abu-${kind}-${target}-linux-x64${kind === 'server' ? '' : '-rootfs'}.tar.zst`,
      { version: target, size: data.length, sha256: createHash('sha256').update(data).digest('hex') },
    ]));
    const publicKey = createPublicKey({ format: 'der', type: 'spki',
      key: Buffer.from('MCowBQYDK2VwAyEA11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=', 'base64') });
    const raw = Buffer.from(JSON.stringify({ version: target, imageVersion: 'v1', files }));
    // Fixture signed with the first Ed25519 test vector from RFC 8032.
    const signature = Buffer.from('mkOhQiDpzGuVoyO+bfk0p2V4tgiuxzV1ajwR7yjGBva6GkE6+2woOeASnE88+I743FKoJDYYF5/yWVDA1j2PCA==', 'base64');
    let corrupt = true;
    const get = async (url: URL) => new Response(url.pathname.endsWith('.sig') ? signature
      : url.pathname.endsWith('.json') ? raw : corrupt ? Buffer.from('wrong') : data);
    const pause = vi.fn();
    let freezeFailed = true;
    const beforeSnapshot = vi.fn(async () => {
      expect(existsSync(join(store.dataDir, 'update/release-' + target, 'latest.json'))).toBe(true);
      expect(existsSync(join(store.dataDir, 'update/snapshot-1.0.0/abu.db'))).toBe(false);
      if (freezeFailed) throw new Error('Could not freeze writers');
    });
    const activate = vi.fn(async () => {
      for (const name of Object.keys(files)) {
        expect(readFileSync(join(store.dataDir, 'update', 'release-' + target, name))).toEqual(data);
      }
      expect(existsSync(join(store.dataDir, 'update/snapshot-1.0.0/abu.db'))).toBe(true);
      expect(existsSync(join(store.dataDir, 'update/activating'))).toBe(true);
      expect(existsSync(join(store.dataDir, 'update/pending'))).toBe(false);
    });
    const restart = vi.fn(async () => {});
    const options = { store, events: () => createEventLog(store), version: '1.0.0', setUpdatePause: pause,
      release: { base: new URL('https://release.example/'), publicKey }, get, architecture: 'x64', activate, restart, beforeSnapshot };
    let manager = new UpdateManager(options);
    await manager.poll();
    store.db.exec("INSERT INTO runs(id,conversation_id,source,state) VALUES('r','c','user','running')");
    expect(manager.start('now').state).toBe('waitingForTasks');
    expect(pause).toHaveBeenLastCalledWith(true, true);
    expect(manager.cancel().state).toBe('available');
    expect(pause).toHaveBeenLastCalledWith(false);
    manager.start('whenIdle');
    expect(pause).toHaveBeenLastCalledWith(true, false);
    store.db.exec("UPDATE runs SET state='waiting', waiting_for='approval'");
    await manager.poll();
    expect(manager.status()).toMatchObject({ state: 'available', error: expect.any(String) });
    expect(activate).not.toHaveBeenCalled();
    expect(existsSync(join(store.dataDir, 'update/pending'))).toBe(false);
    corrupt = false;
    manager.start('now');
    await manager.poll();
    expect(manager.status().error).toBe('Could not freeze writers');
    expect(existsSync(join(store.dataDir, 'update/pending'))).toBe(false);
    expect(restart).toHaveBeenCalledTimes(1);
    await manager.stop();
    freezeFailed = false;
    manager = new UpdateManager(options);
    manager.start('now');
    await manager.poll();
    expect(activate).toHaveBeenCalledExactlyOnceWith('1.0.0', target);
    expect(existsSync(join(store.dataDir, 'update/pending'))).toBe(true);
    expect(restart).toHaveBeenCalledTimes(2);
    await manager.stop();
  } finally { dispose(); }
});
