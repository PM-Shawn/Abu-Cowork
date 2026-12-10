import type { Duplex } from 'node:stream';
import { decodePairFrames, encodePairFrame, type PairFrame } from '@abu/protocol';

const PREFIX = 4;
const MAX_FRAME = 16 * 1024;

/**
 * Length-prefixed JSON frames over a TCP or TLS socket: the pairing entry, the gate's
 * pairing channel and its registration frames all use them (task brief §6.2).
 */
export class FrameSocket {
  readonly socket: Duplex;
  private buffer = Buffer.alloc(0);
  private ended = false;
  private failure: Error | undefined;
  private waiter: (() => void) | undefined;

  constructor(socket: Duplex) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.wake();
    });
    socket.on('end', () => { this.ended = true; this.wake(); });
    socket.on('close', () => { this.ended = true; this.wake(); });
    socket.on('error', (error: Error) => { this.failure = error; this.wake(); });
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.();
  }

  /** Next frame with its length prefix, or null when the peer closed between frames. */
  private async nextRaw(timeoutMs: number): Promise<Buffer | null> {
    const deadline = setTimeout(() => {
      this.failure ??= new Error('Timed out waiting for a pairing frame');
      this.wake();
    }, timeoutMs);
    try {
      for (;;) {
        if (this.buffer.length >= PREFIX) {
          const length = this.buffer.readUInt32BE(0);
          if (length === 0 || length > MAX_FRAME) throw new Error(`Invalid pairing frame length ${length}`);
          if (this.buffer.length >= PREFIX + length) {
            const frame = this.buffer.subarray(0, PREFIX + length);
            this.buffer = this.buffer.subarray(PREFIX + length);
            return frame;
          }
        }
        if (this.failure) throw this.failure;
        if (this.ended) {
          if (this.buffer.length > 0) throw new Error('Pairing connection closed inside a frame');
          return null;
        }
        await new Promise<void>((resolve) => { this.waiter = resolve; });
      }
    } finally {
      clearTimeout(deadline);
    }
  }

  async readPair(timeoutMs = 60_000): Promise<PairFrame | null> {
    const raw = await this.nextRaw(timeoutMs);
    if (raw === null) return null;
    const { frames } = decodePairFrames(raw);
    return frames[0];
  }

  /** Reads a frame of the gate's own registration exchange. */
  async readJson(timeoutMs = 60_000): Promise<unknown> {
    const raw = await this.nextRaw(timeoutMs);
    if (raw === null) return null;
    return JSON.parse(raw.subarray(PREFIX).toString('utf8'));
  }

  writePair(frame: PairFrame): Promise<void> {
    return this.writeBytes(encodePairFrame(frame));
  }

  writeJson(value: unknown): Promise<void> {
    const payload = Buffer.from(JSON.stringify(value));
    if (payload.length === 0 || payload.length > MAX_FRAME) throw new Error('Pairing frame too large');
    const prefix = Buffer.alloc(PREFIX);
    prefix.writeUInt32BE(payload.length);
    return this.writeBytes(Buffer.concat([prefix, payload]));
  }

  private writeBytes(bytes: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.write(bytes, (error) => (error ? reject(error) : resolve()));
    });
  }

  end(): void {
    this.socket.end();
  }

  destroy(): void {
    this.socket.destroy();
  }
}
