import { duplexPair, PassThrough } from 'node:stream';
import { createRequire } from 'node:module';
import { native } from './native';
import { pairWithServer, type PairingSocketHost } from '@/core/cloud/pairing';
import { listDevices, registerDevice } from '../store/devices';
import { activePairingCode, createPairingCode, PAIRING_CODE_TTL_MS } from '../store/pairingCodes';
import { expect, it, vi } from 'vitest';
import { EntryLimits, PAIR_ENTRY_LIMIT_PER_MINUTE, PairingService, runServerHandshake } from './pairing';
import { FrameSocket } from './frameSocket';
import { createServerIdentity } from '../store/identity';
import { manualClock, testStore } from '../testing/fixtures';
import { endpointIdOf, generateEd25519 } from './keys';

it('retries a failed channel revocation at the next cleanup', async () => {
  const { store, dispose } = testStore();
  const channels = ['0001', '0002'];
  const gate = {
    registerChannel: async () => ({ channel: channels.shift()!, frames: new FrameSocket(new PassThrough()) }),
    revokeChannel: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined),
  };
  const pairing = new PairingService({
    store, identity: createServerIdentity(store), gate: () => gate as never, primaryRelay: () => undefined,
    versions: { serverVersion: '1', protocolVersion: 1, minClientProtocol: 1 },
  });
  try {
    await pairing.newCode();
    await expect(pairing.newCode()).rejects.toThrow('offline');
    await pairing.sweep();
    expect(gate.revokeChannel.mock.calls).toEqual([['0001'], ['0001']]);
  } finally { await pairing.close(); dispose(); }
});

it.each([true, false])('replaces a code left from before a restart only when a connection service holds the channels (%s)', async withGate => {
  const { store, dispose } = testStore();
  createPairingCode(store, '0001', '12345678');
  const gate = {
    registerChannel: async () => ({ channel: '0002', frames: new FrameSocket(new PassThrough()) }),
    revokeChannel: vi.fn().mockResolvedValue(undefined),
  };
  const pairing = new PairingService({
    store, identity: createServerIdentity(store), gate: () => (withGate ? gate : undefined) as never, primaryRelay: () => undefined,
    versions: { serverVersion: '1', protocolVersion: 1, minClientProtocol: 1 },
  });
  try {
    await pairing.replaceUnservedCode();
    expect(activePairingCode(store, '0001') === undefined).toBe(withGate);
    expect(activePairingCode(store, '0002') !== undefined).toBe(withGate);
    await pairing.replaceUnservedCode();
    expect(activePairingCode(store, '0002') !== undefined).toBe(withGate);
  } finally { await pairing.close(); dispose(); }
});

it.each(['replacement', 'expiry', 'existing device', 'gate failure'] as const)('checks %s inside an ongoing verified handshake', async change => {
  const { store, clock, dispose } = testStore();
  const [client, server] = duplexPair();
  server.on('close', () => client.destroy());
  const input = client.iterator();
  const { code } = createPairingCode(store, '0001', '12345678');
  const crypto = createRequire(import.meta.url)('../../../electron/cloud/pairing.cjs').createPairingHost(native) as PairingSocketHost;
  const frames = new FrameSocket(server);
  const publicKey = endpointIdOf(generateEd25519().publicKey);
  const existing = change === 'existing device' ? registerDevice(store, {
    publicKey, name: 'Office', type: 'desktop', appVersion: '1', protocolVersion: 1,
  }) : undefined;
  const gate = { config: { relayUrl: 'https://relay.link.test/' }, addDevice: vi.fn() };
  if (change === 'gate failure') gate.addDevice.mockRejectedValue(new Error('offline'));
  const host: PairingSocketHost = {
    ...crypto, connect: async () => 1,
    write: async (_id, data) => { client.write(data); },
    read: async () => {
      const next = await input.next();
      return next.done ? null : next.value;
    },
    close: () => { client.destroy(); },
    seal: (...args) => {
      if (change === 'expiry') clock.advance(PAIRING_CODE_TTL_MS);
      if (change === 'replacement') createPairingCode(store, '0002', '87654321');
      return crypto.seal(...args);
    },
  };
  try {
    const serving = async () => {
      await frames.readPair();
      await frames.writePair({ t: 'status', state: 'waiting' });
      return runServerHandshake({
        store, identity: createServerIdentity(store), gate: () => gate as never, primaryRelay: () => undefined,
        versions: { serverVersion: '1', protocolVersion: 1, minClientProtocol: 1 },
      }, code, frames);
    };
    const [served, paired] = await Promise.allSettled([serving(), pairWithServer(host, {
      code, target: { host: 'office', port: 7810, secure: false }, device: {
        devicePublicKey: publicKey, name: 'Office', appVersion: '1',
        clientRequestId: '7d1f0a2e-3c4b-4d5e-8f60-718293a4b5c6',
      },
    })]);
    if (existing) {
      expect(paired).toMatchObject({ status: 'fulfilled', value: { kind: 'paired', registration: { deviceId: existing.deviceId } } });
      expect(listDevices(store)).toHaveLength(1);
      return;
    }
    if (change === 'gate failure') {
      expect(served).toMatchObject({ status: 'fulfilled', value: 'abandoned' });
      expect(paired).toMatchObject({ status: 'rejected', reason: new Error('The connection service could not register this device') });
      expect(listDevices(store)).toEqual([]);
      return;
    }
    expect(served.status).toBe('rejected');
    expect(listDevices(store)).toEqual([]);
    expect(gate.addDevice).not.toHaveBeenCalled();
    expect(store.db.prepare('SELECT outcome FROM pairing_codes WHERE id=?').get(code.id)?.outcome)
      .toBe(change === 'expiry' ? 'expired' : 'replaced');
  } finally { server.destroy(); client.destroy(); dispose(); }
});

it('keeps a gate channel open through the displayed pairing deadline', async () => {
  vi.useFakeTimers();
  const { store, clock, dispose } = testStore();
  const socket = new PassThrough();
  const frames = new FrameSocket(socket);
  const pairing = new PairingService({
    store, identity: createServerIdentity(store),
    gate: () => ({ registerChannel: async () => ({ channel: '0001', frames }) }) as never,
    versions: { serverVersion: '1', protocolVersion: 1, minClientProtocol: 1 }, primaryRelay: () => undefined,
  });
  try {
    const issued = await pairing.newCode();
    clock.advance(61_000);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(issued.expiresAt - clock()).toBe(539_000);
    expect(socket.destroyed).toBe(false);
    clock.advance(539_000);
    await vi.advanceTimersByTimeAsync(539_000);
    expect(socket.destroyed).toBe(true);
  } finally {
    await pairing.close();
    dispose();
    vi.useRealTimers();
  }
});

it('forgets each source of the pairing entry a minute after its last connection', () => {
  const clock = manualClock(0);
  const limits = new EntryLimits(undefined, clock);
  for (let i = 0; i < 1000; i++) {
    expect(limits.admit('2001:db8::' + i.toString(16))).toBe(true);
    clock.advance(1);
  }
  expect(limits.size).toBe(1000);
  clock.advance(59_500);
  expect(limits.admit('2001:db8::ffff')).toBe(true);
  // Sources whose last connection is a minute old are gone; the newer ones stay.
  expect(limits.size).toBe(500);
  clock.advance(139_500);
  expect(limits.admit('2001:db8::ffff')).toBe(true);
  expect(limits.size).toBe(1);
});

it('refuses a sixth connection of one source within a minute, counting refused ones, and admits it once they are a minute old', () => {
  const clock = manualClock(0);
  const limits = new EntryLimits(undefined, clock);
  for (let i = 0; i < PAIR_ENTRY_LIMIT_PER_MINUTE; i++) {
    expect(limits.admit('198.51.100.7')).toBe(true);
    clock.advance(1);
  }
  clock.advance(5);
  expect(limits.admit('198.51.100.7')).toBe(false);
  expect(limits.admit('198.51.100.8')).toBe(true);
  clock.advance(59_990);
  expect(limits.admit('198.51.100.7')).toBe(false);
  clock.advance(11);
  expect(limits.admit('198.51.100.7')).toBe(true);
});

it('refuses a new source while the table is full and admits it once a source expired', () => {
  const clock = manualClock(1_796_860_800_000);
  const limits = new EntryLimits(2, clock);
  expect(limits.admit('a')).toBe(true);
  clock.advance(1);
  expect(limits.admit('b')).toBe(true);
  clock.advance(1);
  expect(limits.admit('c')).toBe(false);
  clock.advance(1);
  expect(limits.admit('a')).toBe(true);
  expect(limits.size).toBe(2);
  clock.advance(59_998);
  expect(limits.admit('c')).toBe(true);
  expect(limits.admit('a')).toBe(true);
});

it('measures the minute of the pairing entry with a clock that turning the system clock back does not move', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance'], now: 1_796_860_920_000 });
  try {
    const limits = new EntryLimits(2);
    expect(limits.admit('a')).toBe(true);
    vi.setSystemTime(1_796_860_810_000);
    expect(limits.admit('b')).toBe(true);
    await vi.advanceTimersByTimeAsync(60_001);
    // Both sources are a minute old by the monotonic clock, whatever the system clock reads.
    expect(limits.admit('c')).toBe(true);
    expect(limits.size).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});
