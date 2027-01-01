import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { native } from '../link/native';
import { RpcFailure } from '../link/rpcFailure';
import { z } from 'zod';

const MAX_REQUEST_BYTES = 64 * 1024;

export const adminRequest = z.strictObject({
  id: z.int().nonnegative(),
  method: z.enum(['status', 'pair.new', 'pair.current', 'devices.list', 'devices.remove', 'config.setRelay',
    'storage.usage', 'update.status', 'update.start', 'update.cancel', 'backup.create', 'backup.list', 'backup.restore', 'backup.undoRestore']),
  params: z.record(z.string(), z.unknown()).default({}),
});
export type AdminRequest = z.infer<typeof adminRequest>;
export type AdminMethod = AdminRequest['method'];
export type AdminHandler = (method: AdminMethod, params: Record<string, unknown>, afterReply: (work: () => void) => void) => Promise<unknown>;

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

export function mayAdminister(peer: PeerIdentity, gid: number): boolean {
  return peer.uid === 0 || peer.gid === gid || peer.groups.includes(gid);
}

function socketFd(socket: Socket): number {
  const handle = (socket as unknown as { _handle?: { fd?: number } })._handle;
  if (typeof handle?.fd !== 'number' || handle.fd < 0) throw new Error('Admin connection has no file descriptor');
  return handle.fd;
}

export interface AdminSocket {
  close(): Promise<void>;
}

/** NDJSON request and reply per line on `/run/abu-admin/admin.sock`. */
export function prepareAdminDirectory(path: string, group = 'abu'): number {
  if (!/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(group)) throw new Error('Invalid admin group name');
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o750 });
  if (!lstatSync(directory).isDirectory()) throw new Error('Invalid admin socket directory');
  execFileSync('/usr/bin/chgrp', [group, directory]);
  chmodSync(directory, 0o750);
  const info = lstatSync(directory);
  if ((info.mode & 0o7777) !== 0o750) throw new Error('Invalid admin socket directory permissions');
  return info.gid;
}

export async function startAdminSocket(path: string, handler: AdminHandler, gid: number): Promise<AdminSocket> {
  if (existsSync(path)) rmSync(path);

  const server: Server = createServer((socket) => {
    const peer = native.peerCredentials(socketFd(socket));
    if (!mayAdminister(peer, gid)) {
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

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  let ready = false;
  try {
    chownSync(path, -1, gid);
    chmodSync(path, 0o660);
    const socket = lstatSync(path);
    if (!socket.isSocket() || socket.gid !== gid || (socket.mode & 0o7777) !== 0o660) throw new Error('Invalid admin socket permissions');
    ready = true;
  } finally {
    if (!ready) server.close();
  }
  return { close: () => new Promise((done) => server.close(() => done())) };
}

async function answer(socket: Socket, line: string, handler: AdminHandler): Promise<void> {
  const request = adminRequest.parse(JSON.parse(line));
  const deferred: Array<() => void> = [];
  let reply: Record<string, unknown>;
  try {
    reply = { id: request.id, result: await handler(request.method, request.params, work => deferred.push(work)) };
  } catch (error) {
    const expected = error instanceof AdminError || error instanceof RpcFailure;
    if (!expected) console.error(`[admin] ${request.method} failed:`, error);
    reply = { id: request.id, error: { message: expected ? error.message : `${request.method} failed; see the server log` } };
  }
  const finished = () => { for (const work of deferred) work(); };
  if (socket.destroyed) finished();
  else socket.write(`${JSON.stringify(reply)}\n`, finished);
}
