import { randomUUID } from 'node:crypto';
import { bulkHeaderSchema, type BulkHeader } from '@abu/protocol';
import type { LinkConnection } from '@abu/link-native';
import type { Clock } from '../store/store';
import { LineReader } from './lines';

/** A transfer can be started, and resumed from an offset, for 10 minutes after it was offered. */
export const TRANSFER_TTL_MS = 10 * 60 * 1000;
const HEADER_LIMIT = 4 * 1024;
const CHUNK = 256 * 1024;

interface Download {
  deviceId: string;
  kind: BulkHeader['kind'];
  read: () => Promise<Uint8Array>;
  expiresAt: number;
}

/**
 * Downloads offered over `abu/1` and served on `abu-bulk/1`: the client opens a stream, sends
 * the header line `{transferId, kind, offset}` and reads the bytes until the stream ends.
 */
export class TransferRegistry {
  private readonly downloads = new Map<string, Download>();
  private readonly now: Clock;

  constructor(now: Clock) {
    this.now = now;
  }

  offerDownload(deviceId: string, kind: BulkHeader['kind'], read: () => Promise<Uint8Array>): string {
    this.sweep();
    const transferId = randomUUID();
    this.downloads.set(transferId, { deviceId, kind, read, expiresAt: this.now() + TRANSFER_TTL_MS });
    return transferId;
  }

  has(transferId: string): boolean {
    this.sweep();
    return this.downloads.has(transferId);
  }

  revoke(deviceId: string): void {
    for (const [id, download] of this.downloads) if (download.deviceId === deviceId) this.downloads.delete(id);
  }

  /** Serves the transfers a device asks for on one bulk connection, a stream each. */
  async serve(connection: LinkConnection, deviceId: string, onRequest: () => void): Promise<void> {
    for (;;) {
      const stream = await connection.acceptBi();
      const reader = new LineReader(stream, HEADER_LIMIT);
      const line = await reader.next();
      if (line === null) throw new Error('Bulk stream ended before its header');
      const header = bulkHeaderSchema.parse(JSON.parse(line));
      onRequest();
      this.sweep();
      const download = this.downloads.get(header.transferId);
      if (!download || download.deviceId !== deviceId || download.kind !== header.kind) {
        connection.close(1, 'unknown transfer');
        return;
      }
      const bytes = await download.read();
      if (!this.has(header.transferId)) return;
      if (header.offset > bytes.length) throw new Error('Bulk offset is past the end of the transfer');
      for (let offset = header.offset; offset < bytes.length; offset += CHUNK) {
        await stream.write(bytes.subarray(offset, Math.min(offset + CHUNK, bytes.length)));
      }
      await stream.finish();
    }
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, download] of this.downloads) if (download.expiresAt <= now) this.downloads.delete(id);
  }
}
