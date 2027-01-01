import { expect, it, vi } from 'vitest';
import { testStore, testDir, manualClock } from '../testing/fixtures';
import { join } from 'node:path';
import { openStore } from '../store/store';
import { enqueueGateOperation, flushGateOperations } from './gateOperations';
import { registerDevice } from '../store/devices';
import { SessionRegistry } from './session';
import { removePairedDevices } from './coreMethods';
import { TransferRegistry } from './transfers';
import { IdempotencyCache, IDEMPOTENCY_TTL_MS } from './idempotency';
import { RpcFailure } from './rpcFailure';
import { RpcErrorCode } from '@abu/protocol';

it('sends one browser input when the same request is retried before Chromium acknowledges it', async () => {
  const fixture = testStore();
  try {
    const cache = new IdempotencyCache(fixture.store);
    const ack = Promise.withResolvers<void>();
    const forward = vi.fn(() => ack.promise);
    const params = { clientRequestId: 'entry', input: { kind: 'text', text: '项目记录' } };
    const send = (args: typeof params) => cache.runPrepared('desktop', 'browser.takeover.input', args, forward, () => ({ ok: true }));
    const first = send(params);
    const retry = send(params);
    expect(forward).toHaveBeenCalledTimes(1);
    await expect(send({ ...params, input: { kind: 'text', text: '其他' } })).rejects.toThrow('different request');
    ack.resolve();
    expect(await Promise.all([first, retry])).toEqual([{ ok: true }, { ok: true }]);
  } finally { fixture.dispose(); }
});

it('uses a server-specific digest for private browser input in the replay cache', () => {
  const servers = [testStore(), testStore()];
  try {
    const digests = servers.map(({ store }) => {
      const cache = new IdempotencyCache(store);
      const params = { clientRequestId: 'one', transferId: 'display', input: { kind: 'text', text: '123456' } };
      cache.run('owner', 'browser.takeover.input', params, () => ({ ok: true }));
      expect(new IdempotencyCache(store).run('owner', 'browser.takeover.input', params, () => false)).toEqual({ ok: true });
      return store.db.prepare('SELECT digest FROM request_results').get()?.digest;
    });
    expect(digests[0]).not.toEqual(digests[1]);
  } finally { for (const server of servers) server.dispose(); }
});

it('replays an expected refusal without committing a partial mutation', () => {
  const { store, dispose } = testStore();
  try {
    const cache = new IdempotencyCache(store);
    const params = { clientRequestId: 'refused' };
    const refuse = () => {
      registerDevice(store, { publicKey: 'key', type: 'desktop', name: 'Office', appVersion: '1', protocolVersion: 1 });
      throw new RpcFailure(RpcErrorCode.notFound, 'Unavailable');
    };
    expect(() => cache.run('sender', 'method', params, refuse)).toThrow('Unavailable');
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM devices').get()?.n).toBe(0);
    expect(() => cache.run('sender', 'method', params, () => 'available')).toThrow('Unavailable');
    expect(() => cache.run('sender', 'method', { ...params, other: true }, refuse)).toThrow(/different request/);
  } finally { dispose(); }
});

it('commits a removal and its replay while gate is offline and closes bulk immediately', async () => {
  const { store, clock, dispose } = testStore();
  try {
    const device = registerDevice(store, { publicKey: 'key', type: 'desktop', name: 'Computer', appVersion: '1', protocolVersion: 1 });
    const registry = new SessionRegistry();
    const transfers = new TransferRegistry(clock);
    const close = vi.fn();
    registry.addConnection(device.deviceId, { close } as never);
    const transfer = transfers.offerDownload(device.deviceId, 'toolResult', async () => new Uint8Array());
    const gate = { config: { relayUrl: 'https://relay.link.test/' }, removeDevice: vi.fn(async () => { throw new Error('offline'); }) };
    const deps = { store, registry, transfers, gate: () => gate as never };
    const params = { clientRequestId: 'request', deviceId: device.deviceId };
    const work = () => ({ count: removePairedDevices(deps, [device.deviceId]).length });
    expect(new IdempotencyCache(store).run('sender', 'devices.remove', params, work)).toEqual({ count: 1 });
    expect(close).toHaveBeenCalledWith(4002, 'device removed');
    expect(transfers.has(transfer)).toBe(false);
    const reloaded = new IdempotencyCache(store);
    expect(reloaded.run('sender', 'devices.remove', params, work)).toEqual({ count: 1 });
    expect(() => reloaded.run('sender', 'devices.remove', { ...params, deviceId: 'another' }, work)).toThrow(/different request/);
    expect(store.db.prepare('SELECT action FROM gate_operations').all()).toEqual([{ action: 'remove' }]);
    await expect(flushGateOperations(store, gate as never)).rejects.toThrow('offline');
    expect(store.db.prepare('SELECT attempts FROM gate_operations').get()?.attempts).toBe(1);
    gate.removeDevice.mockResolvedValueOnce(undefined as never);
    await flushGateOperations(store, gate as never);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM gate_operations').get()?.count).toBe(0);
  } finally { dispose(); }
});

it('replays committed results across database reopen until the 24-hour deadline', () => {
  const dir = testDir();
  const path = join(dir.path, 'abu.db');
  const clock = manualClock();
  let store = openStore(path, clock);
  try {
    const params = { clientRequestId: 'same' };
    const work = vi.fn().mockReturnValueOnce('first').mockReturnValueOnce('next');
    expect(new IdempotencyCache(store).run('sender', 'method', params, work)).toBe('first');
    store.close();
    store = openStore(path, clock);
    const cache = new IdempotencyCache(store);
    clock.advance(IDEMPOTENCY_TTL_MS - 1);
    expect(cache.run('sender', 'method', params, work)).toBe('first');
    clock.advance(1);
    expect(cache.run('sender', 'method', params, work)).toBe('next');
  } finally { store.close(); dir.remove(); }
});

it('asks the transfer registry again for a repeated library upload offer and replays other methods', () => {
  const { store, dispose } = testStore();
  try {
    const cache = new IdempotencyCache(store);
    const params = { clientRequestId: 'upload', path: 'memory/note.md', sha256: 'a'.repeat(64), size: 10 };
    const offer = vi.fn().mockReturnValueOnce({ offset: 0 }).mockReturnValueOnce({ offset: 6 });
    expect(cache.run('sender', 'library.files.put', params, offer)).toEqual({ offset: 0 });
    expect(cache.run('sender', 'library.files.put', params, offer)).toEqual({ offset: 6 });
    expect(() => cache.run('sender', 'library.files.put', { ...params, size: 11 }, offer)).toThrow(/different request/);
    expect(offer).toHaveBeenCalledTimes(2);
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM request_results').get()?.n).toBe(1);
    const push = vi.fn().mockReturnValueOnce('first').mockReturnValueOnce('next');
    const pushed = { clientRequestId: 'push' };
    expect(cache.run('sender', 'library.push', pushed, push)).toBe('first');
    expect(cache.run('sender', 'library.push', pushed, push)).toBe('first');
    expect(push).toHaveBeenCalledTimes(1);
  } finally { dispose(); }
});

it('revokes registration and records compensation after repeated gate failures', async () => {
  const { store, dispose } = testStore();
  try {
    const device = registerDevice(store, { publicKey: 'key', type: 'desktop', name: 'Office', appVersion: '1', protocolVersion: 1 });
    // A conversation a restored backup shows on the computer.
    store.db.prepare(`INSERT INTO conversations(id,title,location,location_epoch,device_id,status,created_at,updated_at)
      VALUES('notes','Notes','device','epoch-of-the-backup',?,'running',1,2)`).run(device.deviceId);
    const gate = { config: { relayUrl: 'https://relay.link.test/' }, addDevice: vi.fn().mockRejectedValue(new Error('offline')) };
    enqueueGateOperation(store, device, 'add', gate as never);
    await expect(flushGateOperations(store, gate as never)).rejects.toThrow('offline');
    expect(gate.addDevice).toHaveBeenCalledTimes(3);
    expect(store.db.prepare('SELECT removed_at FROM devices').get()?.removed_at).toBe(store.now());
    expect(store.db.prepare('SELECT action FROM gate_operations').get()?.action).toBe('remove');
    // The conversation goes to the cloud, as unpairing the computer does.
    expect(store.db.prepare("SELECT location,device_id,location_epoch,status FROM conversations WHERE id='notes'").get())
      .toEqual({ location: 'cloud', device_id: null, location_epoch: 'epoch-of-the-backup', status: 'finished' });
  } finally { dispose(); }
});
