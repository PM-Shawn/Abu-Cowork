/**
 * Desktop pairing exchange run by the main process. It validates the frame sequence,
 * confirms the peer's key and reads the authenticated registration.
 */
import {
  channelGroup,
  checkCompatibility,
  decodeLine,
  decodePairFrames,
  encodeLine,
  encodePairFrame,
  methods,
  MIN_SERVER_PROTOCOL,
  PAIR_TCP_PORT,
  PROTOCOL_VERSION,
  type CompatibilityResult,
  type PairFrame,
} from '../../../protocol/src/index.ts';
import type { z } from 'zod';

export type PairRegistration = z.infer<(typeof methods)['pair.register']['result']>;

export interface PairingSocketHost {
  connect(target: { host: string; port: number; secure: boolean }): Promise<number>;
  write(socketId: number, bytes: Uint8Array): Promise<void>;
  read(socketId: number): Promise<Uint8Array | null>;
  close(socketId: number): Promise<void> | void;
  spake2Start(password: string, channel: string): Promise<{ handshakeId: number; message: Uint8Array }> | { handshakeId: number; message: Uint8Array };
  spake2Finish(handshakeId: number, peerMessage: Uint8Array): Promise<{ confirmation: Uint8Array }> | { confirmation: Uint8Array };
  checkConfirmation(handshakeId: number, peerConfirmation: Uint8Array): Promise<boolean> | boolean;
  seal(handshakeId: number, plaintext: Uint8Array): Promise<{ nonce: Uint8Array; ciphertext: Uint8Array }> | { nonce: Uint8Array; ciphertext: Uint8Array };
  unseal(handshakeId: number, nonce: Uint8Array, ciphertext: Uint8Array): Promise<Uint8Array> | Uint8Array;
  dispose(handshakeId: number): Promise<void> | void;
}

/** Codes the main process attaches to a connection that never reached the pairing entry. */
const UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', 'timeout']);

const CROCKFORD_SYMBOLS = /^[0-9A-HJKMNP-TV-Z]{12}$/;

/** Reads a typed pairing code: case, spaces and dashes do not matter; I and L read as 1, O as 0 (Crockford). */
export function parsePairingCode(input: string): { channel: string; password: string } | null {
  const text = input.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  if (!CROCKFORD_SYMBOLS.test(text)) return null;
  return { channel: text.slice(0, 4), password: text.slice(4) };
}

/** Connection domains of Abu's two gate groups; null until the project's domains exist. */
export interface OfficialZones {
  cn: string | null;
  global: string | null;
}

export const OFFICIAL_ZONES: OfficialZones = { cn: null, global: null };

export interface PairTarget {
  host: string;
  port: number;
  secure: boolean;
}

/**
 * Where to join the channel. With an address the user entered, its TCP pairing entry
 * (port 7810 unless the address names one); otherwise the gate group picked by the
 * channel's first character, over TLS on 443.
 */
export function pairTargetFor(channel: string, ownAddress: string | null, zones: OfficialZones): PairTarget {
  if (ownAddress !== null) {
    const address = parseAddress(ownAddress);
    if (!address) throw new Error('Invalid server address');
    return { ...address, secure: false };
  }
  const group = channelGroup(channel);
  const zone = zones[group];
  if (!zone) throw new Error(`Abu's connection service for the ${group} group is not configured in this build`);
  return { host: `pair.${zone}`, port: 443, secure: true };
}

/** `host`, `host:port`, `[v6]` or `[v6]:port`; null for anything else. */
export function parseAddress(input: string): { host: string; port: number } | null {
  const text = input.trim();
  const bracketed = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/.exec(text);
  const plain = /^([^\s:/[\]]+)(?::(\d{1,5}))?$/.exec(text);
  const match = bracketed ?? plain;
  if (!match) return null;
  const port = match[2] === undefined ? PAIR_TCP_PORT : Number(match[2]);
  if (port < 1 || port > 65535) return null;
  return { host: match[1], port };
}

export interface DeviceDescription {
  devicePublicKey: string;
  name: string;
  model?: string;
  appVersion: string;
  clientRequestId: string;
}

export type PairingResult =
  | { kind: 'paired'; registration: PairRegistration; compatibility: CompatibilityResult }
  /** The code does not exist, was used, has expired, or the password was wrong (it is used up either way). */
  | { kind: 'expired' }
  | { kind: 'offline' };

class FrameReader {
  private buffer = new Uint8Array(0);
  private readonly frames: PairFrame[] = [];
  private readonly host: PairingSocketHost;
  private readonly socketId: number;

  constructor(host: PairingSocketHost, socketId: number) {
    this.host = host;
    this.socketId = socketId;
  }

  async next(): Promise<PairFrame | null> {
    while (this.frames.length === 0) {
      const chunk = await this.host.read(this.socketId);
      if (chunk === null) {
        if (this.buffer.length > 0) throw new Error('Pairing entry closed inside a frame');
        return null;
      }
      const joined = new Uint8Array(this.buffer.length + chunk.length);
      joined.set(this.buffer);
      joined.set(chunk, this.buffer.length);
      const { frames, rest } = decodePairFrames(joined);
      this.frames.push(...frames);
      this.buffer = rest.slice();
    }
    return this.frames.shift()!;
  }
}

function base64(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

function bytes(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

function isUnreachable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && UNREACHABLE_CODES.has(code);
}

export async function pairWithServer(host: PairingSocketHost, input: {
  code: { channel: string; password: string };
  target: PairTarget;
  device: DeviceDescription;
}): Promise<PairingResult> {
  let socketId: number;
  try {
    socketId = await host.connect(input.target);
  } catch (error) {
    if (isUnreachable(error)) return { kind: 'offline' };
    throw error;
  }
  let handshakeId: number | undefined;
  try {
    const reader = new FrameReader(host, socketId);
    const send = (frame: PairFrame) => host.write(socketId, encodePairFrame(frame));

    await send({ t: 'join', channel: input.code.channel });
    const status = await reader.next();
    if (status === null) return { kind: 'offline' };
    if (status.t !== 'status') throw new Error('Expected a status frame');
    if (status.state === 'unavailable') return { kind: 'expired' };
    if (status.state === 'offline') return { kind: 'offline' };

    const started = await host.spake2Start(input.code.password, input.code.channel);
    handshakeId = started.handshakeId;
    await send({ t: 'spake2', message: base64(started.message) });
    const serverMessage = await reader.next();
    if (serverMessage === null) return { kind: 'expired' };
    if (serverMessage.t !== 'spake2') throw new Error('Expected a spake2 frame');
    const { confirmation } = await host.spake2Finish(handshakeId, bytes(serverMessage.message));

    const params = methods['pair.register'].params.parse({
      devicePublicKey: input.device.devicePublicKey,
      name: input.device.name,
      type: 'desktop',
      ...(input.device.model === undefined ? {} : { model: input.device.model }),
      appVersion: input.device.appVersion,
      protocolVersion: PROTOCOL_VERSION,
      clientRequestId: input.device.clientRequestId,
    });
    const request = new TextEncoder().encode(encodeLine({ jsonrpc: '2.0', id: 1, method: 'pair.register', params }));
    const sealed = await host.seal(handshakeId, request);
    await send({ t: 'confirm', confirmation: base64(confirmation) });
    await send({ t: 'sealed', nonce: base64(sealed.nonce), ciphertext: base64(sealed.ciphertext) });

    // A wrong password makes the server close without confirming; the code is used up.
    const serverConfirm = await reader.next();
    if (serverConfirm === null) return { kind: 'expired' };
    if (serverConfirm.t !== 'confirm') throw new Error('Expected a confirm frame');
    if (!(await host.checkConfirmation(handshakeId, bytes(serverConfirm.confirmation)))) {
      throw new Error('The server could not prove it knows the pairing code');
    }
    const reply = await reader.next();
    if (reply === null || reply.t !== 'sealed') throw new Error('Expected the sealed registration result');
    const plaintext = await host.unseal(handshakeId, bytes(reply.nonce), bytes(reply.ciphertext));
    const message = decodeLine(new TextDecoder().decode(plaintext));
    if ('error' in message && message.id === 1) throw new Error(message.error.message);
    if (!('result' in message) || message.id !== 1) throw new Error('Expected the pair.register result');
    const registration = methods['pair.register'].result.parse(message.result);
    const compatibility = checkCompatibility(
      { protocolVersion: PROTOCOL_VERSION, minServerProtocol: MIN_SERVER_PROTOCOL },
      { protocolVersion: registration.protocolVersion, minClientProtocol: registration.minClientProtocol },
    );
    return { kind: 'paired', registration, compatibility };
  } finally {
    if (handshakeId !== undefined) await host.dispose(handshakeId);
    await host.close(socketId);
  }
}
