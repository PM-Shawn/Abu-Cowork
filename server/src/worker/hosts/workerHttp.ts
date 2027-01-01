/**
 * Takes the place of `@tauri-apps/plugin-http` in the worker, for the skill
 * installers. A download goes out through the daemon, under the rules of
 * `http_fetch`: private addresses are refused.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { FETCH_BODY_BYTES } from '@abu/protocol/worker';
import type { DaemonChannel } from '../daemonChannel';

interface Downloads {
  daemon: Pick<DaemonChannel, 'request'>;
  toolUseId: string;
  /** What this call has downloaded: a tool that runs again uses the same files. */
  received: Map<string, { status: number; headers: Record<string, string>; body: Uint8Array<ArrayBuffer> }>;
}

const current = new AsyncLocalStorage<Downloads>();

export function runWithDownloads<T>(daemon: Downloads['daemon'], toolUseId: string, work: () => Promise<T>): Promise<T> {
  return current.run({ daemon, toolUseId, received: new Map() }, work);
}

export async function fetch(url: string, init: { method?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  const downloads = current.getStore();
  if (!downloads) throw new Error('Downloads require a tool that installs');
  if (init.method !== undefined && init.method !== 'GET') throw new Error(`Unsupported download method: ${init.method}`);
  let received = downloads.received.get(url);
  if (!received) {
    const answer = await downloads.daemon.request('env.fetch', {
      toolUseId: downloads.toolUseId, method: 'GET', url: new URL(url).href, headers: init.headers ?? {},
    });
    if (answer.truncated) throw new Error(`The download is larger than ${FETCH_BODY_BYTES / 1024 / 1024} MB`);
    received = { status: answer.status, headers: answer.headers, body: new Uint8Array(Buffer.from(answer.body, 'base64')) };
    downloads.received.set(url, received);
  }
  const { status, headers, body } = received;
  return new Response([204, 205, 304].includes(status) ? null : body, { status, headers });
}
