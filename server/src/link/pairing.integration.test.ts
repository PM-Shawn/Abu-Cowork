import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as native from '@abu/link-native';
import { encodePairFrame } from '@abu/protocol';
import { pairTargetFor, pairWithServer, parsePairingCode, type PairingSocketHost } from '@/core/cloud/pairing';
import { createServerIdentity } from '../store/identity';
import { listDevices } from '../store/devices';
import type { Store } from '../store/store';
import { testStore, type ManualClock } from '../testing/fixtures';
import { startTestGate, type TestGate } from '../testing/testGate';
import { endpointIdOf, generateEd25519 } from './keys';
import { GateClient } from './gate';
import { EntryLimits, PairingService, type PairEntry } from './pairing';
import { FrameSocket } from './frameSocket';

const require = createRequire(import.meta.url);
const { createPairingHost } = require('../../../electron/cloud/pairing.cjs') as {
  createPairingHost(nativeModule: typeof native): PairingSocketHost & { disposeAll(): void };
};

const VERSIONS = { serverVersion: '0.63.0', protocolVersion: 1, minClientProtocol: 1 };

function device(): { devicePublicKey: string; name: string; appVersion: string; clientRequestId: string } {
  return { devicePublicKey: endpointIdOf(generateEd25519().publicKey), name: 'Office computer', appVersion: '0.63.0', clientRequestId: randomUUID() };
}

function codeRow(store: Store, channel: string) {
  return store.db.prepare('SELECT outcome, used_at, password_ref FROM pairing_codes WHERE channel = ?').get(channel) as
    { outcome: string | null; used_at: number | null; password_ref: string | null };
}

describe('pairing', () => {
  let store: Store;
  let clock: ManualClock;
  let dispose: () => void;
  let host: ReturnType<typeof createPairingHost>;
  let entry: PairEntry | undefined;
  let gate: TestGate | undefined;
  let service: PairingService;
  let gateClient: GateClient | undefined;

  beforeEach(() => {
    ({ store, clock, dispose } = testStore());
    host = createPairingHost(native);
    const identity = createServerIdentity(store, 'Office server');
    service = new PairingService({
      store, identity, versions: VERSIONS,
      gate: () => gateClient,
      primaryRelay: () => gateClient?.config.relayUrl,
    });
  });

  afterEach(async () => {
    host.disposeAll();
    await entry?.close();
    await service.close();
    await gate?.close();
    entry = undefined;
    gate = undefined;
    gateClient = undefined;
    dispose();
  });

  async function startEntry(): Promise<string> {
    entry = await service.startEntry(0, '127.0.0.1', new EntryLimits(undefined, clock));
    return `127.0.0.1:${entry.port}`;
  }

  describe('through the address the user entered', () => {
    it('registers the device for a correct code, deletes the password and uses the code up', async () => {
      const address = await startEntry();
      const { code } = await service.newCode();
      const parsed = parsePairingCode(code)!;
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
      const desktop = device();

      const result = await pairWithServer(host, { code: parsed, target: pairTargetFor(parsed.channel, address, { cn: null, global: null }), device: desktop });

      expect(result.kind).toBe('paired');
      if (result.kind !== 'paired') return;
      expect(result.compatibility).toBe('ok');
      expect(result.registration).toMatchObject({ serverName: 'Office server', serverVersion: '0.63.0', protocolVersion: 1 });
      expect(result.registration.primaryRelay).toBeUndefined();
      expect(listDevices(store).map((d) => d.publicKey)).toEqual([desktop.devicePublicKey]);
      await service.settled();
      expect(codeRow(store, parsed.channel)).toMatchObject({ outcome: 'paired', password_ref: null });
      expect(store.db.prepare("SELECT COUNT(*) AS n FROM secrets WHERE kind = 'pairPassword'").get()).toEqual({ n: 0 });

      const again = await pairWithServer(host, { code: parsed, target: pairTargetFor(parsed.channel, address, { cn: null, global: null }), device: device() });
      expect(again).toEqual({ kind: 'expired' });
    });

    it('uses the code up when the password is wrong', async () => {
      const address = await startEntry();
      const { code } = await service.newCode();
      const parsed = parsePairingCode(code)!;
      const wrong = { channel: parsed.channel, password: parsed.password === '00000000' ? '11111111' : '00000000' };

      const result = await pairWithServer(host, { code: wrong, target: pairTargetFor(parsed.channel, address, { cn: null, global: null }), device: device() });

      expect(result).toEqual({ kind: 'expired' });
      await service.settled();
      expect(codeRow(store, parsed.channel).outcome).toBe('wrongPassword');
      expect(listDevices(store)).toEqual([]);
      const retry = await pairWithServer(host, { code: parsed, target: pairTargetFor(parsed.channel, address, { cn: null, global: null }), device: device() });
      expect(retry).toEqual({ kind: 'expired' });
    });

    it('refuses a code after its ten minutes', async () => {
      const address = await startEntry();
      const { code } = await service.newCode();
      const parsed = parsePairingCode(code)!;
      clock.advance(10 * 60 * 1000);

      const result = await pairWithServer(host, { code: parsed, target: pairTargetFor(parsed.channel, address, { cn: null, global: null }), device: device() });

      expect(result).toEqual({ kind: 'expired' });
      expect(codeRow(store, parsed.channel)).toMatchObject({ outcome: 'expired', password_ref: null });
    });

    it('replaces the outstanding code when a new one is generated', async () => {
      const address = await startEntry();
      const first = parsePairingCode((await service.newCode()).code)!;
      const second = parsePairingCode((await service.newCode()).code)!;

      expect(codeRow(store, first.channel).outcome).toBe('replaced');
      expect(await pairWithServer(host, { code: first, target: pairTargetFor(first.channel, address, { cn: null, global: null }), device: device() }))
        .toEqual({ kind: 'expired' });
      expect((await pairWithServer(host, { code: second, target: pairTargetFor(second.channel, address, { cn: null, global: null }), device: device() })).kind)
        .toBe('paired');
    });

    it('generates the channel on the server when no connection service is configured', async () => {
      const { code } = await service.newCode();
      const channel = parsePairingCode(code)!.channel;
      expect(channel).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}$/);
      expect(service.currentCode()?.code).toBe(code);
    });

    it('rejects the sixth connection from one source within a minute', async () => {
      await startEntry();
      const statuses: string[] = [];
      for (let attempt = 0; attempt < 6; attempt++) {
        const frames = new FrameSocket(connect({ host: '127.0.0.1', port: entry!.port }));
        await frames.writePair({ t: 'join', channel: 'ZZZZ' });
        const status = await frames.readPair();
        statuses.push(status?.t === 'status' ? status.state : 'none');
        frames.destroy();
      }
      expect(statuses).toEqual(['unavailable', 'unavailable', 'unavailable', 'unavailable', 'unavailable', 'unavailable']);
      const { code } = await service.newCode();
      const parsed = parsePairingCode(code)!;
      const limited = await pairWithServer(host, { code: parsed, target: { host: '127.0.0.1', port: entry!.port, secure: false }, device: device() });
      expect(limited).toEqual({ kind: 'expired' });
      expect(codeRow(store, parsed.channel).outcome).toBeNull();
      clock.advance(60_000);
      expect((await pairWithServer(host, { code: parsed, target: { host: '127.0.0.1', port: entry!.port, secure: false }, device: device() })).kind).toBe('paired');
    });

    it('reports an address with nothing listening as offline', async () => {
      const address = await startEntry();
      await entry!.close();
      entry = undefined;
      const parsed = parsePairingCode('K7M2-9QXA-P4TB')!;
      expect(await pairWithServer(host, { code: parsed, target: pairTargetFor(parsed.channel, address, { cn: null, global: null }), device: device() }))
        .toEqual({ kind: 'offline' });
    });

    it('rejects malformed frames without registering anything', async () => {
      await startEntry();
      const { code } = await service.newCode();
      const parsed = parsePairingCode(code)!;
      const frames = new FrameSocket(connect({ host: '127.0.0.1', port: entry!.port }));
      await frames.writePair({ t: 'join', channel: parsed.channel });
      expect(await frames.readPair()).toEqual({ t: 'status', state: 'waiting' });
      frames.socket.write(encodePairFrame({ t: 'spake2', message: 'AAAA' }));
      expect(await frames.readPair()).toBeNull();
      await service.settled();
      expect(codeRow(store, parsed.channel).outcome).toBe('wrongPassword');
      expect(listDevices(store)).toEqual([]);
    });
  });

  describe('through a connection service', () => {
    it('registers the channel with the gate and asks it to allow the paired device', async () => {
      gate = await startTestGate();
      gateClient = new GateClient(gate.config, createServerIdentity(store).endpointKey, clock);
      const { code } = await service.newCode();
      const parsed = parsePairingCode(code)!;
      expect(parsed.channel).toBe('G000');
      const desktop = device();

      const result = await pairWithServer(host, { code: parsed, target: { host: '127.0.0.1', port: gate.pairPort, secure: false }, device: desktop });

      expect(result.kind).toBe('paired');
      if (result.kind === 'paired') expect(result.registration.primaryRelay).toBe('https://relay.link.test/');
      expect([...gate.allowedDevices]).toEqual([desktop.devicePublicKey]);
      expect(gate.actions[0]).toMatchObject({ type: 'addDevice', signer: createServerIdentity(store).endpointId });
    });

    it('revokes the replaced channel at the gate', async () => {
      gate = await startTestGate();
      gateClient = new GateClient(gate.config, createServerIdentity(store).endpointKey, clock);
      const first = parsePairingCode((await service.newCode()).code)!;
      await service.newCode();
      expect(gate.actions).toContainEqual(expect.objectContaining({ type: 'revokeChannel', channel: first.channel }));
      expect(await pairWithServer(host, { code: first, target: { host: '127.0.0.1', port: gate.pairPort, secure: false }, device: device() }))
        .toEqual({ kind: 'expired' });
    });
  });

  describe('choosing the gate group', () => {
    const zones = { cn: 'cn.link.test', global: 'global.link.test' };
    it('joins the domestic group for channels starting 0-F and the overseas group for G-Z', () => {
      expect(pairTargetFor('0ABC', null, zones)).toEqual({ host: 'pair.cn.link.test', port: 443, secure: true });
      expect(pairTargetFor('FZZZ', null, zones)).toEqual({ host: 'pair.cn.link.test', port: 443, secure: true });
      expect(pairTargetFor('G000', null, zones)).toEqual({ host: 'pair.global.link.test', port: 443, secure: true });
      expect(pairTargetFor('Z123', null, zones)).toEqual({ host: 'pair.global.link.test', port: 443, secure: true });
    });
    it('uses the TCP pairing entry of the address the user entered', () => {
      expect(pairTargetFor('0ABC', '100.64.0.7', zones)).toEqual({ host: '100.64.0.7', port: 7810, secure: false });
      expect(pairTargetFor('0ABC', 'abu.example.com:17810', zones)).toEqual({ host: 'abu.example.com', port: 17810, secure: false });
      expect(pairTargetFor('0ABC', '[fd7a::1]', zones)).toEqual({ host: 'fd7a::1', port: 7810, secure: false });
    });
    it('fails plainly when this build has no gate domains', () => {
      expect(() => pairTargetFor('0ABC', null, { cn: null, global: null })).toThrow(/not configured/);
    });
  });

  it('matches the EndpointId iroh derives from the same key', async () => {
    const key = generateEd25519();
    const endpoint = await native.LinkEndpoint.bind({ secretKey: key.seed, relayUrls: [], alpns: [], disableRelay: true });
    expect(endpoint.endpointId).toBe(endpointIdOf(key.publicKey));
    await endpoint.close();
  });
});
