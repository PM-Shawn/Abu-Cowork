import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { storageOperation } from '../store/store';

// What a command printed, kept per tool use on the daemon's disk so a restart can show
// it (tech plan §13). As `EnvBackgroundJobs` keeps a background command's output, the log
// holds only the last `maxOutputBytes` of it and reaches the disk at most once a second
// while the command prints, and at once when it ends.

const FLUSH_DELAY_MS = 1_000;
/** The most of a log the restart decision reads back: the `run_command` output limit. */
export const RECOVERED_OUTPUT_BYTES = 1024 * 1024;

/** The bytes from the first character that starts within `bytes`. */
function fromCharacterStart(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) ++start;
  return bytes.subarray(start);
}

export class CommandLog {
  private readonly path: string;
  private readonly limit: number;
  /** Checked synchronously with each write while this attempt owns the output directory. */
  private readonly writable: () => boolean;
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(path: string, limit: number, writable: () => boolean) {
    this.path = path;
    this.limit = limit;
    this.writable = writable;
    storageOperation('Create command directory', () => mkdirSync(dirname(path), { recursive: true }));
    storageOperation('Create command log', () => writeFileSync(path, '', { mode: 0o600 }));
  }

  append(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    while (this.bytes - this.chunks[0].length >= this.limit) this.bytes -= this.chunks.shift()!.length;
    if (this.bytes > this.limit) {
      this.chunks[0] = this.chunks[0].subarray(this.bytes - this.limit);
      this.bytes = this.limit;
    }
    this.timer ??= setTimeout(() => this.flush(), FLUSH_DELAY_MS);
  }

  /** Replaces the log with the output kept so far. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.writable()) return;
    const next = `${this.path}.next`;
    const output = fromCharacterStart(Buffer.concat(this.chunks));
    storageOperation('Write command log', () => writeFileSync(next, output, { mode: 0o600 }));
    storageOperation('Replace command log', () => renameSync(next, this.path));
  }
}

/** The end of a command's log, at most `RECOVERED_OUTPUT_BYTES`; undefined when there is none. */
export function readCommandLog(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const fd = storageOperation('Open command log', () => openSync(path, 'r'));
  try {
    const size = storageOperation('Inspect command log', () => fstatSync(fd)).size;
    const length = Math.min(size, RECOVERED_OUTPUT_BYTES);
    const bytes = Buffer.alloc(length);
    storageOperation('Read command log', () => readSync(fd, bytes, 0, length, size - length));
    return fromCharacterStart(bytes).toString('utf8');
  } finally {
    storageOperation('Close command log', () => closeSync(fd));
  }
}
