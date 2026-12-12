import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import { TLSSocket, type SecureContext } from 'node:tls';
import type { BrowserConnectionHandler } from '../link/https';
import { StorageFailure } from '../store/store';

const MAX_BODY_BYTES = 1024 * 1024;
const CONNECTION_TIMEOUT_MS = 30_000;
const STREAM_CHUNK_BYTES = 64 * 1024;
/** Calls one trigger accepts per minute; each starts or waits for a run, so a faster sender only fills its history. */
export const MAX_CALLS_PER_MINUTE = 60;
const MINUTE_MS = 60_000;
const webhookPath = /^\/hooks\/([^/?#]+)\/([A-Za-z0-9_-]{43})$/u;
const missingTokenHash = Buffer.alloc(32);
const utf8 = new TextDecoder('utf-8', { fatal: true });

interface WebhookOptions {
  tokenHash(id: string): string | undefined;
  dispatch(id: string, payload: unknown, bodySha256: string, remoteAddr: string): Promise<void>;
  now(): number;
}

/** Counts the calls of each trigger in its current minute; only callers that hold a trigger's token are counted. */
function callCounter(now: () => number) {
  const minutes = new Map<string, { start: number; calls: number }>();
  return (id: string): boolean => {
    const time = now();
    const current = minutes.get(id);
    if (!current || time - current.start >= MINUTE_MS) {
      minutes.set(id, { start: time, calls: 1 });
      return true;
    }
    if (current.calls >= MAX_CALLS_PER_MINUTE) return false;
    current.calls += 1;
    return true;
  };
}

export function hashWebhookToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function matchesToken(stored: string | undefined, received: Buffer): boolean {
  const expected = typeof stored === 'string' ? Buffer.from(stored, 'hex') : missingTokenHash;
  return expected.length === received.length && timingSafeEqual(expected, received) && typeof stored === 'string';
}

function reply(response: ServerResponse, status: number): void {
  response.writeHead(status, { connection: 'close', 'cache-control': 'no-store' });
  response.end();
}

async function serveWebhook(
  request: IncomingMessage, response: ServerResponse, options: WebhookOptions, admit: (id: string) => boolean, remoteAddr: string,
): Promise<void> {
  const match = webhookPath.exec(request.url ?? '');
  if (request.method !== 'POST' || !match) return reply(response, 404);
  let id: string;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    return reply(response, 404);
  }
  const tokenHash = Buffer.from(hashWebhookToken(match[2]), 'hex');
  if (!matchesToken(options.tokenHash(id), tokenHash)) return reply(response, 404);
  // After the token check, so an unknown trigger and a wrong token still answer alike.
  if (!admit(id)) return reply(response, 429);

  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) return reply(response, 413);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return reply(response, 413);
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks, size);
  let payload: unknown;
  try {
    payload = JSON.parse(utf8.decode(body));
  } catch {
    return reply(response, 400);
  }
  if (!matchesToken(options.tokenHash(id), tokenHash)) return reply(response, 404);
  await options.dispatch(id, payload, createHash('sha256').update(body).digest('hex'), remoteAddr);
  reply(response, 202);
}

export function createWebhookServer(options: WebhookOptions) {
  const forwardedAddresses = new WeakMap<Socket, string>();
  const admit = callCounter(options.now);
  const server = createServer({ requestTimeout: CONNECTION_TIMEOUT_MS, headersTimeout: CONNECTION_TIMEOUT_MS }, (request, response) => {
    const remoteAddr = forwardedAddresses.get(request.socket) ?? request.socket.remoteAddress ?? '';
    return serveWebhook(request, response, options, admit, remoteAddr).catch((error: unknown) => {
      if (error instanceof StorageFailure) throw error;
      if (!response.destroyed) reply(response, 500);
    });
  });
  server.setTimeout(CONNECTION_TIMEOUT_MS);
  server.maxRequestsPerSocket = 1;
  return Object.assign(server, {
    forward(socket: TLSSocket, remoteAddr: string): void {
      forwardedAddresses.set(socket, remoteAddr);
      server.emit('connection', socket);
    },
  });
}

export function createWebhookHandler(options: WebhookOptions & { context: () => SecureContext | undefined }): BrowserConnectionHandler {
  const server = createWebhookServer(options);
  return async ({ stream, remoteAddr, rest }) => {
    const secureContext = options.context();
    if (!secureContext) return stream.finish();
    let pending = rest;
    const transport = new Duplex({
      read() {
        if (pending.length > 0) {
          const chunk = pending;
          pending = Buffer.alloc(0);
          this.push(chunk);
          return;
        }
        void stream.read(STREAM_CHUNK_BYTES).then(
          chunk => this.push(chunk === null ? null : Buffer.from(chunk)),
          error => this.destroy(error),
        );
      },
      write(chunk: Buffer, _encoding, callback) {
        void stream.write(chunk).then(() => callback(), callback);
      },
    });
    const socket = new TLSSocket(transport, { isServer: true, secureContext });
    const timeout = setTimeout(() => socket.destroy(), CONNECTION_TIMEOUT_MS).unref();
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.once('close', () => {
        clearTimeout(timeout);
        transport.destroy();
        resolve();
      });
      server.forward(socket, remoteAddr);
    });
    await stream.finish();
  };
}
