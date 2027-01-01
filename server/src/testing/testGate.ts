import { createPublicKey, verify } from 'node:crypto';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer, type Server } from 'node:net';
import { base64urlnopad } from '@scure/base';
import { FrameSocket } from '../link/frameSocket';
import type { GateConfig } from '../link/gate';
import { zbase32Decode } from '../link/keys';

/**
 * Loopback stand-in for abu-gate (W4) with its wire format: signed management requests and
 * the pairing channel entry. Unit tests may replace only this external service.
 */
export interface TestGate {
  config: GateConfig;
  /** Accepted management actions in arrival order. */
  actions: Array<Record<string, unknown>>;
  allowedDevices: Set<string>;
  pairPort: number;
  close(): Promise<void>;
}

function verifySigned(body: { message: string; signature: string }, zone: string): Record<string, unknown> {
  const message = JSON.parse(body.message) as { zone: string; publicKey: string; action: Record<string, unknown> };
  if (message.zone !== zone) throw new Error('wrong zone');
  const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: base64urlnopad.encode(zbase32Decode(message.publicKey)) }, format: 'jwk' });
  const signed = Buffer.from(`abu-gate/1\n${body.message}`);
  if (!verify(null, signed, publicKey, Buffer.from(base64urlnopad.decode(body.signature)))) throw new Error('bad signature');
  return { ...message.action, signer: message.publicKey };
}

export async function startTestGate(zone = 'link.test'): Promise<TestGate> {
  const actions: Array<Record<string, unknown>> = [];
  const allowedDevices = new Set<string>();
  const waiting = new Map<string, FrameSocket>();
  let nextChannel = 0;

  const http: HttpServer = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const action = verifySigned(JSON.parse(Buffer.concat(chunks).toString('utf8')), zone);
      actions.push(action);
      if (action.type === 'addDevice') allowedDevices.add(action.endpointId as string);
      if (action.type === 'removeDevice') allowedDevices.delete(action.endpointId as string);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(action.type === 'registerDomain' ? JSON.stringify({ gateEndpointId: 'gate-endpoint' }) : '{}');
    });
  });

  const pair: Server = createServer((socket) => {
    const frames = new FrameSocket(socket);
    void (async () => {
      const opening = await frames.readJson() as { t: string; channel?: string; request?: { message: string; signature: string } };
      if (opening.t === 'register') {
        verifySigned(opening.request!, zone);
        const channel = `G${String(nextChannel++).padStart(3, '0')}`;
        waiting.set(channel, frames);
        await frames.writeJson({ t: 'registered', channel });
        return;
      }
      if (opening.t === 'revoke') {
        const action = verifySigned(opening.request!, zone);
        waiting.get(action.channel as string)?.destroy();
        waiting.delete(action.channel as string);
        actions.push(action);
        await frames.writeJson({ t: 'revoked' });
        frames.end();
        return;
      }
      const server = waiting.get(opening.channel!);
      waiting.delete(opening.channel!);
      if (!server) {
        await frames.writePair({ t: 'status', state: 'unavailable' });
        frames.end();
        return;
      }
      await frames.writePair({ t: 'status', state: 'waiting' });
      socket.pipe(server.socket);
      server.socket.pipe(socket);
    })().catch(() => socket.destroy());
  });

  const listen = (server: HttpServer | Server) => new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
  const httpPort = await listen(http);
  const pairPort = await listen(pair);

  return {
    config: {
      zone,
      relayUrl: `https://relay.${zone}/`,
      managementUrl: `http://127.0.0.1:${httpPort}`,
      pairHost: '127.0.0.1',
      pairPort,
      pairTls: false,
    },
    actions,
    allowedDevices,
    pairPort,
    close: async () => {
      for (const frames of waiting.values()) frames.destroy();
      await Promise.all([
        new Promise<void>((resolve) => http.close(() => resolve())),
        new Promise<void>((resolve) => pair.close(() => resolve())),
      ]);
    },
  };
}
