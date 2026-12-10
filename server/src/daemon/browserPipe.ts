import { Duplex, type Readable, type Writable } from 'node:stream';

/** Owns the task environment's Chromium pipe for one worker attempt. */
export class BrowserPipe {
  private readonly source: Readable;
  private readonly sink: Writable;
  private readonly packets: AsyncIterator<Buffer>;
  private interrupt?: () => void;

  constructor(pipe: Duplex | { source: Readable; sink: Writable }) {
    this.source = pipe instanceof Duplex ? pipe : pipe.source;
    this.sink = pipe instanceof Duplex ? pipe : pipe.sink;
    this.packets = this.source.iterator({ destroyOnReturn: false });
    if (!(pipe instanceof Duplex)) pipe.sink.on('error', error => pipe.source.destroy(error));
  }

  async read() {
    if (this.interrupt) throw new Error('Another browser read is pending');
    if (this.source.destroyed) return { data: null };
    const stopped = Promise.withResolvers<void>();
    this.interrupt = stopped.resolve;
    try {
      const packet = await Promise.race([this.packets.next(), stopped.promise]);
      return { data: !packet || packet.done ? null : packet.value.toString('base64') };
    } finally {
      this.interrupt = undefined;
    }
  }

  async write(data: string) {
    await new Promise<void>((resolve, reject) => {
      this.sink.write(Buffer.from(data, 'base64'), error => error ? reject(error) : resolve());
    });
    return { ok: true };
  }

  close() {
    this.interrupt?.();
    this.source.destroy();
    this.sink.destroy();
  }
}
