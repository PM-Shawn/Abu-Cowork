import { connect } from 'node:net';
import type { AdminMethod } from '../daemon/adminSocket';

export class AdminUnavailableError extends Error {
  constructor(path: string, cause: Error) {
    super(`The Abu server is not answering on ${path}`, { cause });
    this.name = 'AdminUnavailableError';
  }
}

/** One request to the daemon's admin socket. */
export function adminCall(path: string, method: AdminMethod, params: Record<string, unknown> = {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let buffer = '';
    let settled = false;
    const finish = (work: () => void) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      work();
    };
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify({ id: 1, method, params })}\n`));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const reply = JSON.parse(buffer.slice(0, newline)) as { result?: unknown; error?: { message: string } };
      finish(() => (reply.error ? reject(new Error(reply.error.message)) : resolve(reply.result)));
    });
    socket.on('error', (error) => finish(() => reject(new AdminUnavailableError(path, error))));
    socket.on('close', () => finish(() => reject(new Error('The Abu server closed the admin connection without answering'))));
  });
}
