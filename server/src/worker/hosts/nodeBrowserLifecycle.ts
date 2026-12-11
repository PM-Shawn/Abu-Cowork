import { Duplex } from 'node:stream';
import type { ConnectOverCDPTransport } from 'playwright-core';
import split from 'split2';
import type { DaemonChannel } from '../daemonChannel';

export function cdpTransport(stream: Duplex): ConnectOverCDPTransport & { open(): void } {
  const packets = split('\0', { maxLength: 64 * 1024 * 1024 });
  let opened = false;
  const transport: ConnectOverCDPTransport & { open(): void } = {
    open() {
      if (opened) return;
      opened = true;
      // Each message gets a task of its own, as in Playwright's own transports: Playwright attaches the
      // listeners for a page's events in the continuation of a reply that can share a read with those events.
      packets.on('data', (packet: string) => setImmediate(() => transport.onmessage?.(JSON.parse(packet) as object)));
      stream.once('error', () => packets.destroy(new Error('Browser connection failed')));
      stream.once('close', () => packets.destroy());
      packets.once('error', () => stream.destroy());
      packets.once('close', () => setImmediate(() => transport.onclose?.()));
      stream.pipe(packets);
    },
    send(message) {
      transport.open();
      stream.write(JSON.stringify(message) + '\0');
    },
    close() { stream.destroy(); packets.destroy(); },
  };
  return transport;
}

export function workerCdpStream(daemon: Pick<DaemonChannel, 'request'>) {
  return new Duplex({
    read() {
      void daemon.request('env.cdp', { op: 'read' }).then(reply => {
        if (!('data' in reply)) throw new Error('Browser read has no data');
        if (!this.destroyed) this.push(reply.data === null ? null : Buffer.from(reply.data, 'base64'));
      }).then(undefined, error => this.destroy(error));
    },
    write(bytes: Buffer, _encoding, done) {
      const send = async () => {
        for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
          await daemon.request('env.cdp', { op: 'write', data: bytes.subarray(offset, offset + 64 * 1024).toString('base64') });
        }
      };
      void send().then(() => done(), done);
    },
  });
}

export async function createNodeBrowserLifecycle(options: {
  daemon: Pick<DaemonChannel, 'request'>; signal: AbortSignal; artifactsDir: string;
}) {
  const { signal } = options;
  signal.throwIfAborted();
  const { chromium } = await import('playwright-core');
  signal.throwIfAborted();
  const stream = workerCdpStream(options.daemon);
  const shutdown = () => stream.destroy();
  signal.addEventListener('abort', shutdown, { once: true });
  const browser = await chromium.connectOverCDP(cdpTransport(stream), { noDefaults: true, artifactsDir: options.artifactsDir });
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  const { targetInfo } = await session.send('Target.getTargetInfo');
  await session.detach();
  if (!targetInfo.browserContextId) throw new Error('The task browser has no private context');
  function assertActive() {
    signal.throwIfAborted();
    if (!browser.isConnected()) throw new Error('The task browser disconnected');
  }
  return { browser, context, browserContextId: targetInfo.browserContextId, assertActive,
    run<T>(operation: () => Promise<T>) { assertActive(); return operation(); },
    async close() {
      signal.removeEventListener('abort', shutdown);
      try { await context.close(); } finally { await browser.close(); }
    } };
}
