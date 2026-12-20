import { randomInt, timingSafeEqual } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { decodeLine, encodeLine, methods, RpcErrorCode, type PairFrame } from '@abu/protocol';
import { native } from './native';
import { getDevice, registerDevice, removeDevices } from '../store/devices';
import { enqueueGateOperation, flushGateKey } from './gateOperations';
import { activeChannels, activePairingCode, createPairingCode, currentPairingCode, expirePairingCodes, finishPairingCode, type ActiveCode } from '../store/pairingCodes';
import type { Store } from '../store/store';
import { FrameSocket } from './frameSocket';
import type { GateClient } from './gate';
import type { ServerIdentity } from '../store/identity';

export const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CHANNEL_LENGTH = 4;
const PASSWORD_LENGTH = 8;
const FRAME_TIMEOUT_MS = 60_000;
/** Connections the TCP pairing entry accepts from one source address per minute (tech plan §6). */
export const PAIR_ENTRY_LIMIT_PER_MINUTE = 5;
/** Source addresses the pairing entry remembers at once; a new one beyond them waits for one to expire. */
export const PAIR_ENTRY_SOURCE_LIMIT = 65_536;
const PAIR_ENTRY_WINDOW_MS = 60_000;

/**
 * The connections each source made to the pairing entry within the last minute, timed by a
 * monotonic clock, so setting the system clock back or forth leaves the order of the table intact.
 */
export class EntryLimits {
  // Ordered by each source's latest connection, oldest first.
  private readonly sources = new Map<string, number[]>();
  private readonly capacity: number;
  private readonly now: () => number;

  constructor(capacity = PAIR_ENTRY_SOURCE_LIMIT, now: () => number = () => performance.now()) {
    this.capacity = capacity;
    this.now = now;
  }

  get size(): number { return this.sources.size; }

  /** Records a connection; false when the source made too many this minute or the table is full. */
  admit(source: string): boolean {
    const at = this.now();
    for (const [key, times] of this.sources) {
      if (at - times.at(-1)! < PAIR_ENTRY_WINDOW_MS) break;
      this.sources.delete(key);
    }
    if (!this.sources.has(source) && this.sources.size >= this.capacity) return false;
    // Refused connections count as well; one more than the limit is all a refusal needs to see.
    const recent = (this.sources.get(source) ?? []).filter((time) => at - time < PAIR_ENTRY_WINDOW_MS).slice(-PAIR_ENTRY_LIMIT_PER_MINUTE);
    recent.push(at);
    this.sources.delete(source);
    this.sources.set(source, recent);
    return recent.length <= PAIR_ENTRY_LIMIT_PER_MINUTE;
  }
}

function randomCrockford(length: number): string {
  let text = '';
  for (let i = 0; i < length; i++) text += CROCKFORD[randomInt(CROCKFORD.length)];
  return text;
}

/** Shows the twelve characters in three groups, for example `K7M2-9QXA-P4TB`. */
export function formatPairingCode(channel: string, password: string): string {
  const text = channel + password;
  return `${text.slice(0, 4)}-${text.slice(4, 8)}-${text.slice(8, 12)}`;
}

function pairIdentities(channel: string): { idA: Uint8Array; idB: Uint8Array } {
  const encoder = new TextEncoder();
  return {
    idA: encoder.encode(`abu-pair/1 client ${channel}`),
    idB: encoder.encode(`abu-pair/1 server ${channel}`),
  };
}

export interface PairingVersions {
  serverVersion: string;
  protocolVersion: number;
  minClientProtocol: number;
}

export interface PairingDeps {
  store: Store;
  identity: ServerIdentity;
  versions: PairingVersions;
  /** The configured connection service, or undefined when the server generates channels itself. */
  gate: () => GateClient | undefined;
  primaryRelay: () => string | undefined;
  trialReady?: Promise<void>;
}

export type HandshakeOutcome = 'paired' | 'wrongPassword' | 'abandoned';

function expectFrame<T extends PairFrame['t']>(frame: PairFrame | null, type: T): Extract<PairFrame, { t: T }> {
  if (!frame || frame.t !== type) throw new Error(`Expected a ${type} pairing frame`);
  return frame as Extract<PairFrame, { t: T }>;
}

/**
 * The server side of one pairing attempt on a channel whose `join` was already answered.
 * Every attempt that reaches SPAKE2 uses the code up; a code is only paired when the
 * desktop proved it knows the password.
 */
export async function runServerHandshake(deps: PairingDeps, code: ActiveCode, frames: FrameSocket, firstTimeout = FRAME_TIMEOUT_MS): Promise<HandshakeOutcome> {
  const first = await frames.readPair(firstTimeout);
  if (first === null) return 'abandoned';
  if (deps.trialReady) await deps.trialReady;
  let outcome: HandshakeOutcome = 'wrongPassword';
  try {
    const clientMessage = Buffer.from(expectFrame(first, 'spake2').message, 'base64');
    const { idA, idB } = pairIdentities(code.channel);
    const { state, message } = native.spake2Start('B', new TextEncoder().encode(code.password), idA, idB);
    const keys = native.spake2Finish(state, clientMessage);
    await frames.writePair({ t: 'spake2', message: Buffer.from(message).toString('base64') });

    const confirm = expectFrame(await frames.readPair(FRAME_TIMEOUT_MS), 'confirm');
    const sealed = expectFrame(await frames.readPair(FRAME_TIMEOUT_MS), 'sealed');
    const peerConfirmation = Buffer.from(confirm.confirmation, 'base64');
    const expected = Buffer.from(keys.expectedPeerConfirmation);
    if (peerConfirmation.length !== expected.length || !timingSafeEqual(peerConfirmation, expected)) {
      frames.end();
      return outcome;
    }

    const plaintext = native.openPairMessage(keys.sealKey, 'toServer', Buffer.from(sealed.nonce, 'base64'), Buffer.from(sealed.ciphertext, 'base64'));
    const request = decodeLine(new TextDecoder().decode(plaintext));
    if (!('method' in request) || request.method !== 'pair.register' || !('id' in request)) {
      throw new Error('Expected a pair.register request');
    }
    const params = methods['pair.register'].params.parse(request.params);
    const gate = deps.gate();
    const device = deps.store.transaction(() => {
      finishPairingCode(deps.store, code.id, 'paired');
      const registered = registerDevice(deps.store, {
        publicKey: params.devicePublicKey, name: params.name, type: params.type, model: params.model,
        appVersion: params.appVersion, protocolVersion: params.protocolVersion,
      });
      if (gate) enqueueGateOperation(deps.store, registered, 'add', gate);
      return registered;
    });
    outcome = 'paired';
    if (gate) {
      const [update] = await Promise.allSettled([flushGateKey(deps.store, device.publicKey, gate)]);
      if (update.status === 'rejected' && getDevice(deps.store, device.deviceId)) {
        deps.store.transaction(() => {
          removeDevices(deps.store, [device.deviceId]);
          deps.store.db.prepare("DELETE FROM gate_operations WHERE device_id=? AND action='add'").run(device.deviceId);
          enqueueGateOperation(deps.store, device, 'remove', gate);
        });
      }
    }

    const relay = deps.primaryRelay();
    const result = methods['pair.register'].result.parse({
      deviceId: device.deviceId,
      serverEndpointId: deps.identity.endpointId,
      ...(relay === undefined ? {} : { primaryRelay: relay }),
      serverId: deps.identity.serverId,
      serverName: deps.identity.name,
      serverVersion: deps.versions.serverVersion,
      protocolVersion: deps.versions.protocolVersion,
      minClientProtocol: deps.versions.minClientProtocol,
    });
    const registered = getDevice(deps.store, device.deviceId) !== undefined;
    const response = registered ? { result } : { error: { code: RpcErrorCode.internalError, message: 'The connection service could not register this device' } };
    const reply = native.sealPairMessage(keys.sealKey, 'toClient', new TextEncoder().encode(encodeLine({ jsonrpc: '2.0', id: request.id, ...response })));
    await frames.writePair({ t: 'confirm', confirmation: Buffer.from(keys.confirmation).toString('base64') });
    await frames.writePair({ t: 'sealed', nonce: Buffer.from(reply.nonce).toString('base64'), ciphertext: Buffer.from(reply.ciphertext).toString('base64') });
    frames.end();
    return registered ? outcome : 'abandoned';
  } finally {
    if (outcome !== 'paired') {
      frames.destroy();
      if (activePairingCode(deps.store, code.channel)?.id === code.id) finishPairingCode(deps.store, code.id, 'wrongPassword');
    }
  }
}

export interface PairEntry {
  readonly port: number;
  close(): Promise<void>;
}

/**
 * Pairing codes and channels. A server with a connection service registers its channels there;
 * otherwise it generates them locally and desktops pair through its own TCP entry.
 */
export class PairingService {
  private readonly deps: PairingDeps;
  /** Channels whose `join` was answered with `waiting`; a second joiner gets `unavailable`. */
  private readonly joined = new Set<string>();
  private readonly gateChannels = new Map<string, FrameSocket>();
  private readonly revocations = new Map<string, GateClient>();
  private readonly handshakes = new Set<Promise<unknown>>();

  constructor(deps: PairingDeps) {
    this.deps = deps;
  }

  /** Generates a new code; every code still outstanding is replaced. */
  async newCode(createdByDeviceId: string | null = null): Promise<{ code: string; expiresAt: number }> {
    const gate = this.deps.gate();
    const password = randomCrockford(PASSWORD_LENGTH);
    let channel: string;
    let frames: FrameSocket | undefined;
    if (gate) {
      ({ channel, frames } = await gate.registerChannel());
    } else {
      const taken = activeChannels(this.deps.store);
      do channel = randomCrockford(CHANNEL_LENGTH); while (taken.has(channel));
    }
    const { code, replacedChannels } = createPairingCode(this.deps.store, channel, password, createdByDeviceId);
    if (frames) this.serveGateChannel(code, frames);
    for (const replaced of replacedChannels) this.releaseGateChannel(replaced, gate);
    await this.retryRevocations();
    return { code: formatPairingCode(channel, password), expiresAt: code.expiresAt };
  }

  /**
   * A code stored before a restart has no channel open at the connection service, which cannot
   * hand an earlier channel back, so a fresh code takes its place.
   */
  async replaceUnservedCode(): Promise<void> {
    const current = currentPairingCode(this.deps.store);
    if (current && this.deps.gate() && !this.gateChannels.has(current.channel)) await this.newCode();
  }

  currentCode(): { code: string; expiresAt: number } | undefined {
    const code = currentPairingCode(this.deps.store);
    return code && { code: formatPairingCode(code.channel, code.password), expiresAt: code.expiresAt };
  }

  /** Closes expired codes and their gate channels. */
  async sweep(): Promise<void> {
    for (const channel of expirePairingCodes(this.deps.store)) this.releaseGateChannel(channel, undefined);
    await this.retryRevocations();
  }

  private releaseGateChannel(channel: string, gate: GateClient | undefined): void {
    const frames = this.gateChannels.get(channel);
    if (!frames) return;
    this.gateChannels.delete(channel);
    frames.destroy();
    if (gate) this.revocations.set(channel, gate);
  }

  private async retryRevocations(): Promise<void> {
    for (const [channel, gate] of this.revocations) {
      await gate.revokeChannel(channel);
      this.revocations.delete(channel);
    }
  }

  /**
   * A pairing connection belongs to whoever reached the port, so its failure ends that
   * connection only: the error is logged and the socket closed, the daemon keeps running.
   */
  private track(work: Promise<unknown>, frames: FrameSocket): void {
    const isolated = work.catch((error: unknown) => {
      console.warn('[pairing] connection ended:', error instanceof Error ? error.message : error);
      frames.destroy();
    });
    this.handshakes.add(isolated);
    void isolated.finally(() => this.handshakes.delete(isolated));
  }

  private serveGateChannel(code: ActiveCode, frames: FrameSocket): void {
    this.gateChannels.set(code.channel, frames);
    this.track(runServerHandshake(this.deps, code, frames, code.expiresAt - this.deps.store.now()).finally(() => this.gateChannels.delete(code.channel)), frames);
  }

  /** Handles one connection to the TCP pairing entry, after the rate limit admitted it. */
  async handleEntryConnection(frames: FrameSocket): Promise<HandshakeOutcome> {
    const join = await frames.readPair(FRAME_TIMEOUT_MS);
    if (!join || join.t !== 'join') {
      frames.destroy();
      return 'abandoned';
    }
    const code = activePairingCode(this.deps.store, join.channel);
    if (!code || this.joined.has(join.channel) || this.gateChannels.has(join.channel)) {
      await frames.writePair({ t: 'status', state: 'unavailable' });
      frames.end();
      return 'abandoned';
    }
    this.joined.add(join.channel);
    try {
      await frames.writePair({ t: 'status', state: 'waiting' });
      return await runServerHandshake(this.deps, code, frames);
    } finally {
      this.joined.delete(join.channel);
    }
  }

  /** Listens for desktops that pair through the address the user entered (tech plan §6). */
  startEntry(port: number, host: string | undefined, limits = new EntryLimits()): Promise<PairEntry> {
    const server: Server = createServer((socket: Socket) => {
      const frames = new FrameSocket(socket);
      if (!limits.admit(socket.remoteAddress ?? 'unknown')) {
        this.track(frames.writePair({ t: 'status', state: 'unavailable' }).then(() => frames.end()), frames);
        return;
      }
      this.track(this.handleEntryConnection(frames), frames);
    });
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ port, host }, () => {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Pairing entry has no TCP address');
        resolve({
          port: address.port,
          close: () => new Promise<void>((done) => server.close(() => done())),
        });
      });
    });
  }

  /** Waits for handshakes in flight. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.handshakes]);
  }

  /** Drops the gate channels this server holds open and waits for running handshakes. */
  async close(): Promise<void> {
    for (const frames of this.gateChannels.values()) frames.destroy();
    this.gateChannels.clear();
    await this.settled();
  }
}
