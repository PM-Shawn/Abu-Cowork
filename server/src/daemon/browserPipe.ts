import { Duplex, type Readable, type Writable } from 'node:stream';

/**
 * The most bytes one read returns. A read takes everything the pipe holds up to this, so the worker's single
 * outstanding read keeps up with a page that sends many small events.
 */
export const BROWSER_READ_BYTES = 1024 * 1024;

/** Owns the task environment's Chromium pipe for one worker attempt. */
export class BrowserPipe {
  private readonly source: Readable;
  private readonly sink: Writable;
  private interrupt?: () => void;

  constructor(pipe: Duplex | { source: Readable; sink: Writable }) {
    this.source = pipe instanceof Duplex ? pipe : pipe.source;
    this.sink = pipe instanceof Duplex ? pipe : pipe.sink;
    // The browser fails also while the worker neither reads nor writes. A failed write ends the source
    // with it, and the next read reports the failure of the source.
    this.source.on('error', () => {});
    this.sink.on('error', error => this.source.destroy(error));
  }

  async read() {
    if (this.interrupt) throw new Error('Another browser read is pending');
    const stopped = Promise.withResolvers<'stopped'>();
    this.interrupt = () => stopped.resolve('stopped');
    try {
      for (;;) {
        if (this.source.errored) throw this.source.errored;
        if (this.source.readableLength > 0) {
          const bytes = this.source.read(Math.min(this.source.readableLength, BROWSER_READ_BYTES)) as Buffer;
          return { data: bytes.toString('base64') };
        }
        if (this.source.destroyed || this.source.readableEnded) return { data: null };
        // Asks the stream for more bytes; an ended stream reports its end instead.
        this.source.read(0);
        if (await this.changed(stopped.promise) === 'stopped') return { data: null };
      }
    } finally {
      this.interrupt = undefined;
    }
  }

  /** Waits until the source has bytes, ends, closes or fails, or the pipe is closed. */
  private async changed(stopped: Promise<'stopped'>): Promise<'changed' | 'stopped'> {
    const source = this.source;
    const changed = Promise.withResolvers<'changed'>();
    const wake = () => changed.resolve('changed');
    const fail = (error: Error) => changed.reject(error);
    source.on('readable', wake).on('end', wake).on('close', wake).on('error', fail);
    try {
      return await Promise.race([changed.promise, stopped]);
    } finally {
      source.off('readable', wake).off('end', wake).off('close', wake).off('error', fail);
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
