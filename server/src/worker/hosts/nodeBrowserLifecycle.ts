import { AsyncLocalStorage } from 'node:async_hooks';
import { Duplex } from 'node:stream';
import type { ConnectOverCDPTransport } from 'playwright-core';
import split from 'split2';
import type { DaemonChannel } from '../daemonChannel';

// Playwright dispatches asynchronously. Capture the owner at send(), before Node combines
// writes from different operations in a single writev callback.
const owner = new AsyncLocalStorage<AbortSignal>();
interface OwnedWrite { signal: AbortSignal; reject(): void }
const ownedWrites = new WeakMap<Buffer, OwnedWrite>();

export async function withBrowserWrites<T>(send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const lifetime = new AbortController();
  try {
    return await owner.run(signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal, send);
  } finally {
    lifetime.abort();
  }
}

export function cdpTransport(stream: Duplex): ConnectOverCDPTransport & { open(): void } {
  const packets = split('\0', { maxLength: 64 * 1024 * 1024 });
  let opened = false;
  const transport: ConnectOverCDPTransport & { open(): void } = {
    open() {
      if (opened) return;
      opened = true;
      // Each message needs its own task. Playwright also schedules dispatch after a reply,
      // so yield after one object buffer and let split2 propagate backpressure to the pipe.
      let queued = 0;
      packets.on('data', (packet: string) => {
        if (++queued === packets.readableHighWaterMark) packets.pause();
        setImmediate(() => {
          transport.onmessage?.(JSON.parse(packet) as object);
          if (--queued === 0 && packets.isPaused()) packets.resume();
        });
      });
      stream.once('error', () => packets.destroy(new Error('Browser connection failed')));
      // On normal EOF the splitter can still hold complete messages from the final read.
      stream.once('close', () => { if (!stream.readableEnded) packets.destroy(); });
      packets.once('error', () => stream.destroy());
      packets.once('close', () => setImmediate(() => transport.onclose?.()));
      stream.pipe(packets);
    },
    send(message) {
      transport.open();
      const packet = Buffer.from(JSON.stringify(message) + '\0');
      const signal = owner.getStore();
      if (signal) {
        const { id, sessionId } = message as { id: number; sessionId?: string };
        // Settle Playwright's pending callback for a command that never reached Chromium.
        ownedWrites.set(packet, { signal, reject() {
          setImmediate(() => transport.onmessage?.({ id, sessionId,
            error: { code: -32000, message: 'Browser command cancelled before transmission' } }));
        } });
      }
      stream.write(packet);
    },
    close() { stream.destroy(); packets.destroy(); },
  };
  return transport;
}

export function workerCdpStream(daemon: Pick<DaemonChannel, 'request'>) {
  const connection = new AbortController();
  return new Duplex({
    destroy(error, done) {
      connection.abort();
      done(error);
    },
    read() {
      void daemon.request('env.cdp', { op: 'read' }, connection.signal).then(reply => {
        if (!reply) return;
        if (!('data' in reply)) throw new Error('Browser read has no data');
        if (!this.destroyed) this.push(reply.data === null ? null : Buffer.from(reply.data, 'base64'));
      }).then(undefined, error => this.destroy(error));
    },
    // While one write awaits the daemon, Node queues concurrent commands. Drain that queue in
    // pipe order with one acknowledgement per 64 KiB, preserving every CDP message delimiter.
    writev(chunks, done) {
      const send = async (bytes: Buffer, write?: OwnedWrite) => {
        for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
          if (this.destroyed || connection.signal.aborted) return;
          // Once the first byte enters the pipe the message owns it through its delimiter.
          if (offset === 0 && write?.signal.aborted) return write.reject();
          const signal = offset === 0 && write ? AbortSignal.any([connection.signal, write.signal]) : connection.signal;
          const data = bytes.subarray(offset, offset + 64 * 1024).toString('base64');
          const reply = await daemon.request('env.cdp', { op: 'write', data }, signal);
          if (reply === undefined) {
            if (!this.destroyed && !connection.signal.aborted) write?.reject();
            return;
          }
        }
      };
      const drain = async () => {
        for (let i = 0; i < chunks.length;) {
          const packet: Buffer = chunks[i++].chunk;
          const write = ownedWrites.get(packet);
          if (write) {
            await send(packet, write);
            continue;
          }
          const batch = [packet];
          while (i < chunks.length && !ownedWrites.has(chunks[i].chunk)) batch.push(chunks[i++].chunk);
          await send(batch.length === 1 ? packet : Buffer.concat(batch));
        }
      };
      void drain().then(() => done(), done);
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
  if (!targetInfo.browserContextId) throw new Error('The task browser has no private context');
  function assertActive() {
    signal.throwIfAborted();
    if (!browser.isConnected()) throw new Error('The task browser disconnected');
  }
  return { browser, context, initial: { page, session, targetId: targetInfo.targetId }, browserContextId: targetInfo.browserContextId, assertActive,
    run<T>(operation: () => Promise<T>) { assertActive(); return operation(); },
    async close() {
      signal.removeEventListener('abort', shutdown);
      try { await context.close(); } finally { await browser.close(); }
    } };
}
