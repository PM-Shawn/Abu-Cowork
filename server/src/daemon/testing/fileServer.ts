import { PassThrough } from 'node:stream';
import type { LinkConnection } from '@abu/link-native';
import { CloudClient, type CloudTransport } from '@/core/cloud/client';
import type { EventLog } from '../../link/events';
import { createEventLog } from '../../link/events';
import { IdempotencyCache } from '../../link/idempotency';
import { MethodRouter, Session, SessionRegistry, type SessionDeps } from '../../link/session';
import type { TransferRegistry } from '../../link/transfers';
import { registerDevice, type Device } from '../../store/devices';
import { createServerIdentity, type ServerIdentity } from '../../store/identity';
import type { Store } from '../../store/store';

// A desktop's session with a server in one process: the renderer's CloudClient speaks to a real
// `Session` (request checks, preparations, the idempotency cache) over in-memory streams, and
// bulk transfers reach the real `TransferRegistry.serve` the same way. Only the iroh connection
// is replaced.

const CLOSED = new Error('In-memory bulk connection closed');

class Pipe {
  private chunks: Buffer[] = [];
  private ended = false;
  private broken = false;
  private waiter: (() => void) | null = null;

  push(bytes: Uint8Array): void {
    if (this.broken) throw CLOSED;
    if (this.ended) throw new Error('Write after the stream finished');
    this.chunks.push(Buffer.from(bytes));
    this.wake();
  }

  end(): void {
    this.ended = true;
    this.wake();
  }

  /** The connection closed: what was not read is lost, and every read and write fails. */
  break(): void {
    this.broken = true;
    this.chunks = [];
    this.wake();
  }

  async read(max: number): Promise<Uint8Array | null> {
    while (this.chunks.length === 0) {
      if (this.broken) throw CLOSED;
      if (this.ended) return null;
      await new Promise<void>((resolve) => { this.waiter = resolve; });
    }
    const first = this.chunks[0];
    if (first.length <= max) return this.chunks.shift()!;
    this.chunks[0] = first.subarray(max);
    return first.subarray(0, max);
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }
}

export interface MemoryStream {
  read(max: number): Promise<Uint8Array | null>;
  write(bytes: Uint8Array): Promise<void>;
  finish(): Promise<void>;
}

function streamPair(): { client: MemoryStream; server: MemoryStream; pipes: Pipe[] } {
  const toServer = new Pipe();
  const toClient = new Pipe();
  const side = (incoming: Pipe, outgoing: Pipe): MemoryStream => ({
    read: (max) => incoming.read(max),
    write: async (bytes) => { outgoing.push(bytes); },
    finish: async () => { outgoing.end(); },
  });
  return { client: side(toClient, toServer), server: side(toServer, toClient), pipes: [toServer, toClient] };
}

/** An `abu-bulk/1` connection whose streams the server's transfer registry serves. */
export interface MemoryBulk {
  openStream(): Promise<MemoryStream>;
  /** Resolves when the connection ends: the server's code and reason if the server closed it, else null. */
  closed(): Promise<{ code: number; reason: string } | null>;
  close(): Promise<void>;
}

export function memoryBulk(transfers: TransferRegistry, deviceId: string): MemoryBulk {
  const accepted: MemoryStream[] = [];
  const pipes: Pipe[] = [];
  let waiting: { resolve: (stream: MemoryStream) => void; reject: (error: Error) => void } | null = null;
  let closed = false;
  let ended!: (peer: { code: number; reason: string } | null) => void;
  const end = new Promise<{ code: number; reason: string } | null>((resolve) => { ended = resolve; });
  // As a real connection: closing it from either side breaks every stream on it.
  const shut = (peer: { code: number; reason: string } | null) => {
    if (closed) return;
    closed = true;
    for (const pipe of pipes) pipe.break();
    const taker = waiting;
    waiting = null;
    taker?.reject(CLOSED);
    ended(peer);
  };
  const connection = {
    acceptBi: () => new Promise<MemoryStream>((resolve, reject) => {
      if (closed) return reject(CLOSED);
      const next = accepted.shift();
      if (next) return resolve(next);
      waiting = { resolve, reject };
    }),
    close: (code: number, reason: string) => shut({ code, reason }),
  };
  const serving = transfers.serve(connection as unknown as Pick<LinkConnection, 'acceptBi' | 'close'>, deviceId, () => {})
    .then(() => undefined, (error: unknown) => { if (error !== CLOSED) throw error; });
  return {
    async openStream() {
      if (closed) throw CLOSED;
      const pair = streamPair();
      pipes.push(...pair.pipes);
      const taker = waiting;
      waiting = null;
      if (taker) taker.resolve(pair.server);
      else accepted.push(pair.server);
      return pair.client;
    },
    closed: () => end,
    async close() {
      shut(null);
      await serving;
    },
  };
}

/** Sends `bytes` from the header's offset and reads the server's acknowledgement. */
export async function bulkUpload(bulk: MemoryBulk, header: { transferId: string; offset: number }, bytes: Uint8Array) {
  const stream = await bulk.openStream();
  await stream.write(Buffer.from(JSON.stringify({ transferId: header.transferId, kind: 'upload', offset: header.offset }) + '\n'));
  await stream.write(bytes);
  await stream.finish();
  const reply: Uint8Array[] = [];
  for (let chunk = await stream.read(4096); chunk !== null; chunk = await stream.read(4096)) reply.push(chunk);
  return JSON.parse(Buffer.concat(reply).toString()) as { ok: boolean; reason?: string };
}

/** Reads an offered download from its offset to the end. */
export async function bulkDownload(bulk: MemoryBulk, header: { transferId: string; kind: string; offset: number }): Promise<Uint8Array> {
  const stream = await bulk.openStream();
  await stream.write(Buffer.from(JSON.stringify({ transferId: header.transferId, kind: header.kind, offset: header.offset }) + '\n'));
  const chunks: Uint8Array[] = [];
  for (let chunk = await stream.read(64 * 1024); chunk !== null; chunk = await stream.read(64 * 1024)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function sessionTransport(device: Device, deps: SessionDeps) {
  const serving: Promise<void>[] = [];
  const transport: CloudTransport = { open: async () => {
    const requests = new PassThrough({ objectMode: true });
    const responses = new PassThrough({ objectMode: true });
    const input = requests[Symbol.asyncIterator]();
    const output = responses[Symbol.asyncIterator]();
    const stream = {
      read: async () => (await input.next()).value ?? null,
      write: async (bytes: Uint8Array) => { responses.write(Buffer.from(bytes).toString()); },
      // The server finishes its side once it ends the session (a removed device): the desktop reads the end.
      finish: async () => { responses.end(); },
    };
    // The code the server closed the connection with, which the device reads once its stream has ended.
    let closeCode: number | null = null;
    const connection = {
      acceptBi: async () => stream,
      close: (code: number) => {
        closeCode = code;
        requests.end();
        responses.end();
      },
    };
    const session = new Session(connection as unknown as LinkConnection, device, deps);
    deps.registry.add(session);
    serving.push(session.run().finally(() => { session.dispose(); deps.registry.delete(session); }));
    return {
      send: async (line) => { requests.write(Buffer.from(line)); },
      read: async () => { const next = await output.next(); return next.done ? { closeCode } : [next.value as string]; },
      close: () => { requests.end(); responses.end(); },
    };
  } };
  return { transport, serving };
}

export interface FileSession {
  device: Device;
  identity: ServerIdentity;
  events: EventLog;
  router: MethodRouter;
  client: CloudClient;
  /** Ends the session and opens the next one, as the desktop does after the server's data was replaced. */
  reconnect(): Promise<void>;
  close(): Promise<void>;
}

interface FileSessionOptions {
  router?: MethodRouter;
  registry?: SessionRegistry;
  events?: EventLog;
  name?: string;
  type?: Device['type'];
  platform?: 'darwin' | 'win32' | 'linux';
  /** What the server says it can do. */
  capabilities?: readonly string[];
}

/**
 * Registers `device` (a desktop unless `type` says otherwise) and serves it: each `transport.open` is a new session with
 * `router`, as each connection of a desktop is. `serving` holds every session served.
 */
export function fileTransport(store: Store, options: FileSessionOptions) {
  const identity = createServerIdentity(store, 'Cloud');
  const device = registerDevice(store, { type: options.type ?? 'desktop', publicKey: options.name ?? 'desktop', name: options.name ?? 'Desktop', appVersion: '1', protocolVersion: 2 });
  const events = options.events ?? createEventLog(store);
  const router = options.router ?? new MethodRouter();
  const deps: SessionDeps = {
    store, identity, events, router, registry: options.registry ?? new SessionRegistry(), idempotency: new IdempotencyCache(store),
    versions: { serverVersion: '1', protocolVersion: 2, minClientProtocol: 2, capabilities: options.capabilities ?? ['inputs'] },
  };
  return { identity, device, events, router, ...sessionTransport(device, deps) };
}

/**
 * Registers `device` (a desktop unless `type` says otherwise) and connects its CloudClient to a session with `router`,
 * over the transport `through` makes of the server's.
 */
export async function openFileSession(store: Store, { through = transport => transport, ...options }: FileSessionOptions & {
  through?: (transport: CloudTransport) => CloudTransport;
}): Promise<FileSession> {
  const { identity, device, events, router, transport, serving } = fileTransport(store, options);
  const client = new CloudClient({
    server: { serverId: identity.serverId, serverEndpointId: identity.endpointId, serverName: 'Cloud', deviceId: device.deviceId },
    appVersion: '1', platform: options.platform ?? 'darwin', onReset: () => {}, cursor: { load: () => null, save: () => {} },
    transport: through(transport),
  });
  if (await client.connect() !== 'connected') throw new Error('The test session did not connect');
  return {
    device, identity, events, router, client,
    async reconnect() {
      client.close();
      await Promise.all(serving);
      if (await client.connect() !== 'connected') throw new Error('The test session did not connect again');
    },
    async close() {
      client.close();
      await Promise.all(serving);
    },
  };
}
