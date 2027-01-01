import { randomBytes } from 'node:crypto';
import { connect as netConnect } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';
import { base64urlnopad } from '@scure/base';
import { FrameSocket } from './frameSocket';
import { endpointIdOf, signWith, type Ed25519Key } from './keys';
import type { Clock } from '../store/store';

/** Where one abu-gate deployment answers (tech plan §7, relay/README.md). */
export interface GateConfig {
  zone: string;
  relayUrl: string;
  managementUrl: string;
  pairHost: string;
  pairPort: number;
  pairTls: boolean;
}

/**
 * A self-deployed connection service is configured by its relay address
 * (`abu config set relay https://relay.<zone>/`); its pairing entry is plain TCP on 7810.
 */
export function selfDeployedGate(relayUrl: string): GateConfig {
  const url = new URL(relayUrl);
  if (url.protocol !== 'https:') throw new Error('The relay address must use https');
  const [first, ...rest] = url.hostname.split('.');
  if (first !== 'relay' || rest.length < 2) throw new Error('The relay address must be https://relay.<connection domain>/');
  const zone = rest.join('.').toLowerCase();
  return {
    zone,
    relayUrl: url.href,
    managementUrl: `https://gate.${zone}`,
    pairHost: `pair.${zone}`,
    pairPort: 7810,
    pairTls: false,
  };
}

export type GateAction =
  | { type: 'registerChannel' }
  | { type: 'revokeChannel'; channel: string }
  | { type: 'registerServer' }
  | { type: 'addDevice'; endpointId: string }
  | { type: 'removeDevice'; endpointId: string }
  | { type: 'registerDomain'; host: string; endpointId: string; generation: number }
  | { type: 'acme'; host: string; generation: number; value: string; remove: boolean };

export interface SignedGateRequest {
  message: string;
  signature: string;
}

export function signGateRequest(key: Ed25519Key, zone: string, nowMs: number, action: GateAction): SignedGateRequest {
  const message = JSON.stringify({
    zone,
    publicKey: endpointIdOf(key.publicKey),
    timestamp: Math.floor(nowMs / 1000),
    nonce: base64urlnopad.encode(randomBytes(16)),
    action,
  });
  const signature = signWith(key, new TextEncoder().encode(`abu-gate/1\n${message}`));
  return { message, signature: base64urlnopad.encode(signature) };
}

export class GateRequestError extends Error {
  readonly status: number;
  readonly reason: string;

  constructor(status: number, reason: string) {
    super(`abu-gate refused the request: ${status} ${reason}`);
    this.name = 'GateRequestError';
    this.status = status;
    this.reason = reason;
  }
}

export type PairConnector = (host: string, port: number, tls: boolean) => Promise<Duplex>;

export const connectPairEntry: PairConnector = (host, port, tls) => new Promise((resolve, reject) => {
  const socket = tls
    ? tlsConnect({ host, port, servername: host }, () => resolve(socket))
    : netConnect({ host, port }, () => resolve(socket));
  socket.once('error', reject);
});

export class GateClient {
  readonly config: GateConfig;
  private readonly serverKey: Ed25519Key;
  private readonly now: Clock;
  private readonly fetchImpl: typeof fetch;
  private readonly connectPair: PairConnector;

  constructor(config: GateConfig, serverKey: Ed25519Key, now: Clock, fetchImpl: typeof fetch = fetch, connectPair = connectPairEntry) {
    this.config = config;
    this.serverKey = serverKey;
    this.now = now;
    this.fetchImpl = fetchImpl;
    this.connectPair = connectPair;
  }

  private async post(path: string, key: Ed25519Key, action: GateAction): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(`${this.config.managementUrl}${path}`, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(signGateRequest(key, this.config.zone, this.now(), action)),
    });
    const body = await response.json() as Record<string, unknown>;
    if (!response.ok) throw new GateRequestError(response.status, String(body.error ?? 'unknown'));
    return body;
  }

  registerServer(): Promise<unknown> {
    return this.post('/v1/servers', this.serverKey, { type: 'registerServer' });
  }

  addDevice(endpointId: string): Promise<unknown> {
    return this.post('/v1/devices/add', this.serverKey, { type: 'addDevice', endpointId });
  }

  removeDevice(endpointId: string): Promise<unknown> {
    return this.post('/v1/devices/remove', this.serverKey, { type: 'removeDevice', endpointId });
  }

  /** Points the server's subdomain at its EndpointId; returns the gate identity allowed on `abu-http/1`. */
  async registerDomain(addressKey: Ed25519Key, host: string, endpointId: string, generation: number): Promise<string> {
    const body = await this.post('/v1/domains', addressKey, { type: 'registerDomain', host, endpointId, generation });
    if (typeof body.gateEndpointId !== 'string') throw new Error('abu-gate answered a domain registration without gateEndpointId');
    return body.gateEndpointId;
  }

  async updateAcmeChallenge(addressKey: Ed25519Key, host: string, generation: number, value: string, remove: boolean): Promise<void> {
    await this.post('/v1/acme', addressKey, { type: 'acme', host, generation, value, remove });
  }

  /** Registers a pairing channel; the returned socket carries the desktop's frames once it joins. */
  async registerChannel(): Promise<{ channel: string; frames: FrameSocket }> {
    const frames = new FrameSocket(await this.connectPair(this.config.pairHost, this.config.pairPort, this.config.pairTls));
    await frames.writeJson({ t: 'register', request: signGateRequest(this.serverKey, this.config.zone, this.now(), { type: 'registerChannel' }) });
    const reply = await frames.readJson(15_000) as { t?: string; channel?: string } | null;
    if (!reply || reply.t !== 'registered' || typeof reply.channel !== 'string') {
      frames.destroy();
      throw new Error('abu-gate did not register the pairing channel');
    }
    return { channel: reply.channel, frames };
  }

  async revokeChannel(channel: string): Promise<void> {
    const frames = new FrameSocket(await this.connectPair(this.config.pairHost, this.config.pairPort, this.config.pairTls));
    try {
      await frames.writeJson({ t: 'revoke', request: signGateRequest(this.serverKey, this.config.zone, this.now(), { type: 'revokeChannel', channel }) });
      const reply = await frames.readJson(15_000) as { t?: string } | null;
      if (!reply || reply.t !== 'revoked') throw new Error(`abu-gate did not revoke pairing channel ${channel}`);
    } finally {
      frames.end();
    }
  }
}
