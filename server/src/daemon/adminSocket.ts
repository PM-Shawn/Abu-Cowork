import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { native } from '../link/native';
import { z } from 'zod';

const MAX_REQUEST_BYTES = 64 * 1024;

export const adminRequest = z.strictObject({
  id: z.int().nonnegative(),
  method: z.enum(['status', 'pair.new', 'pair.current', 'devices.list', 'devices.remove', 'config.setRelay']),
  params: z.record(z.string(), z.unknown()).default({}),
});
export type AdminRequest = z.infer<typeof adminRequest>;
export type AdminMethod = AdminRequest['method'];
export type AdminHandler = (method: AdminMethod, params: Record<string, unknown>) => Promise<unknown>;

/** Expected refusals (unknown device, bad address) reach the command as their message. */
export class AdminError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdminError';
  }
}

export interface PeerIdentity {
  uid: number;
  gid: number;
  groups: number[];
}

/**
 * Root, the account the daemon runs as (`abu`), and members of the daemon's primary group
 * (`abu`) may use the admin socket (tech plan §3.5). The socket file is also 0660 so others
 * cannot connect at all; this check holds even if the file mode is changed.
 */
export function mayAdminister(peer: PeerIdentity, daemon: { uid: number; gid: number }): boolean {
  return peer.uid === 0 || peer.uid === daemon.uid || peer.gid === daemon.gid || peer.groups.includes(daemon.gid);
}

function socketFd(socket: Socket): number {
  const handle = (socket as unknown as { _handle?: { fd?: number } })._handle;
  if (typeof handle?.fd !== 'number' || handle.fd < 0) throw new Error('Admin connection has no file descriptor');
  return handle.fd;
}

export interface AdminSocket {
  close(): Promise<void>;
}

/** NDJSON request and reply per line on `/run/abu/admin.sock`. */
export function startAdminSocket(path: string, handler: AdminHandler): Promise<AdminSocket> {
  const daemon = { uid: process.getuid!(), gid: process.getgid!() };
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) rmSync(path);

  const server: Server = createServer((socket) => {
    const peer = native.peerCredentials(socketFd(socket));
    if (!mayAdminister(peer, daemon)) {
      socket.end(`${JSON.stringify({ id: null, error: { message: 'Only root and the abu group may manage the server' } })}\n`);
      return;
    }
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_REQUEST_BYTES) {
        socket.destroy();
        return;
      }
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        // A malformed request ends that admin connection; the daemon keeps running.
        void answer(socket, line, handler).catch((error: unknown) => {
          console.warn('[admin] rejected request:', error instanceof Error ? error.message : error);
          socket.destroy();
        });
      }
    });
    socket.on('error', () => socket.destroy());
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      chmodSync(path, 0o660);
      resolve({ close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

async function answer(socket: Socket, line: string, handler: AdminHandler): Promise<void> {
  const request = adminRequest.parse(JSON.parse(line));
  let reply: Record<string, unknown>;
  try {
    reply = { id: request.id, result: await handler(request.method, request.params) };
  } catch (error) {
    if (!(error instanceof AdminError)) console.error(`[admin] ${request.method} failed:`, error);
    reply = { id: request.id, error: { message: error instanceof AdminError ? error.message : `${request.method} failed; see the server log` } };
  }
  if (!socket.destroyed) socket.write(`${JSON.stringify(reply)}\n`);
}
