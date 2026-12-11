import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createEventLog } from '../link/events';
import { MethodRouter, type MethodContext } from '../link/session';
import { testStore } from '../testing/fixtures';
import { UpdateManager } from './manager';

it.each(['mobile', 'web'] as const)('refuses the update methods of the daemon from a paired %s device', async type => {
  const { store, dispose } = testStore();
  try {
    const manager = new UpdateManager({ store, events: () => createEventLog(store), version: '1.0.0', setUpdatePause: vi.fn() });
    const router = new MethodRouter();
    manager.register(router);
    const context = { device: { deviceId: 'phone', type }, afterReply: () => {} } as unknown as MethodContext;
    for (const [method, params] of [['update.status', {}], ['update.start', { mode: 'now' }], ['update.cancel', {}]] as const) {
      await expect(async () => router.get(method)!({ ...params, clientRequestId: 'ee76320d-5171-4820-9ca5-8943cc048349' } as never, context))
        .rejects.toMatchObject({ code: -32600, message: 'Server management requires a paired desktop' });
    }
  } finally { dispose(); }
});

it('pauses at the requested boundary and verifies all artifacts before snapshot and activation', async () => {
  const { store, clock, dispose } = testStore();
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const target = '1.1.0';
    const data = Buffer.from('signed content');
    const files = Object.fromEntries(['server', 'task', 'connector'].map(kind => [
      `abu-${kind}-${target}-linux-x64${kind === 'server' ? '' : '-rootfs'}.tar.zst`,
      { version: target, size: data.length, sha256: createHash('sha256').update(data).digest('hex') },
    ]));
    // The key pair of the first Ed25519 test vector from RFC 8032.
    const jwk = { kty: 'OKP', crv: 'Ed25519', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo', d: 'nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A' };
    const publicKey = createPublicKey({ format: 'jwk', key: jwk });
    const raw = Buffer.from(JSON.stringify({ version: target, imageVersion: 'v1', issuedAt: new Date(clock()).toISOString(), files }));
    const signature = sign(null, raw, createPrivateKey({ format: 'jwk', key: jwk }));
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
    expect(manager.status()).toEqual({ state: 'available', fromVersion: '1.0.0', toVersion: target, error: 'artifactMismatch' });
    expect(logged).toHaveBeenLastCalledWith('Update failed', expect.objectContaining({ message: 'Artifact size or SHA-256 mismatch' }));
    expect(activate).not.toHaveBeenCalled();
    expect(existsSync(join(store.dataDir, 'update/pending'))).toBe(false);
    corrupt = false;
    manager.start('now');
    await manager.poll();
    expect(manager.status().error).toBe('installFailed');
    expect(logged).toHaveBeenLastCalledWith('Update failed', expect.objectContaining({ message: 'Could not freeze writers' }));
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
  } finally { logged.mockRestore(); dispose(); }
});
