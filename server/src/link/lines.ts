import type { LinkStream } from '@abu/link-native';

const READ_CHUNK = 64 * 1024;

/** NDJSON lines from a QUIC stream (tech plan §8.1). */
export class LineReader {
  private readonly stream: LinkStream;
  private readonly maxLineBytes: number;
  private buffer = Buffer.alloc(0);
  private done = false;

  constructor(stream: LinkStream, maxLineBytes: number) {
    this.stream = stream;
    this.maxLineBytes = maxLineBytes;
  }

  /** Next line without its newline, or null when the peer finished the stream. */
  async next(): Promise<string | null> {
    for (;;) {
      const newline = this.buffer.indexOf(0x0a);
      if (newline >= 0) {
        const line = this.buffer.subarray(0, newline).toString('utf8');
        this.buffer = this.buffer.subarray(newline + 1);
        return line;
      }
      if (this.buffer.length > this.maxLineBytes) throw new Error('Line exceeds the size limit');
      if (this.done) {
        if (this.buffer.length > 0) throw new Error('Stream ended inside a line');
        return null;
      }
      const chunk = await this.stream.read(READ_CHUNK);
      if (chunk === null) this.done = true;
      else this.buffer = Buffer.concat([this.buffer, chunk]);
    }
  }

  /** Bytes received after the last line read. */
  takeRest(): Buffer {
    const rest = this.buffer;
    this.buffer = Buffer.alloc(0);
    return rest;
  }
}

/** Serializes writes so lines from concurrent handlers never interleave. */
export class LineWriter {
  private readonly stream: LinkStream;
  private queue: Promise<void> = Promise.resolve();

  constructor(stream: LinkStream) {
    this.stream = stream;
  }

  write(line: string | (() => string | undefined)): Promise<void> {
    const next = this.queue.then(() => {
      const current = typeof line === 'string' ? line : line();
      if (current === undefined) return;
      return this.stream.write(new TextEncoder().encode(current.endsWith('\n') ? current : `${current}\n`));
    });
    this.queue = next;
    return next;
  }

  /** Ends the stream after every queued line was written. */
  finish(): Promise<void> {
    const next = this.queue.then(() => this.stream.finish());
    this.queue = next;
    return next;
  }
}
