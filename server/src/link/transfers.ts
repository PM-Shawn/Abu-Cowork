import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync, rmSync } from 'node:fs';
import { open, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { bulkHeaderSchema, type BulkHeader } from '@abu/protocol';
import type { LinkConnection, LinkStream } from '@abu/link-native';
import type { Clock } from '../store/store';
import { LineReader } from './lines';

/** A transfer can be started, and resumed from an offset, for 10 minutes after it was offered. */
export const TRANSFER_TTL_MS = 10 * 60 * 1000;
const HEADER_LIMIT = 4 * 1024;
const CHUNK = 256 * 1024;

interface DownloadOffer {
  deviceId: string;
  kind: BulkHeader['kind'];
  expiresAt: number;
}
type Download = DownloadOffer & ({ read: () => Promise<Uint8Array> } | { stagedPath: string; readers: number });

interface UploadFile {
  path: string;
  sha256: string;
  size: number;
}

interface Upload {
  deviceId: string;
  file: UploadFile;
  stagedPath: string;
  received: number;
  confirmed: boolean;
  active: boolean;
  expiresAt: number;
}

/**
 * Downloads offered over `abu/1` and served on `abu-bulk/1`: the client opens a stream, sends
 * the header line `{transferId, kind, offset}` and reads the bytes until the stream ends.
 */
export class TransferRegistry {
  private readonly downloads = new Map<string, Download>();
  private readonly uploads = new Map<string, Upload>();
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

  offerFileDownload(deviceId: string, stagedPath: string): string {
    this.sweep();
    const transferId = randomUUID();
    this.downloads.set(transferId, { deviceId, kind: 'download', stagedPath, readers: 0, expiresAt: this.now() + TRANSFER_TTL_MS });
    return transferId;
  }

  offerUpload(deviceId: string, directory: string, file: UploadFile): string {
    this.sweep();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const transferId = randomUUID();
    this.uploads.set(transferId, {
      deviceId, file: { ...file, sha256: file.sha256.toLowerCase() },
      stagedPath: join(directory, transferId), received: 0, confirmed: false, active: false,
      expiresAt: this.now() + TRANSFER_TTL_MS,
    });
    return transferId;
  }

  confirmedUpload(deviceId: string, transferId: string, file: UploadFile): string | undefined {
    this.sweep();
    const upload = this.uploads.get(transferId);
    if (upload?.confirmed && upload.deviceId === deviceId && upload.file.path === file.path
      && upload.file.size === file.size && upload.file.sha256 === file.sha256.toLowerCase()) {
      return upload.stagedPath;
    }
  }

  /** Serves the transfers a device asks for on one bulk connection, a stream each. */
  async serve(connection: Pick<LinkConnection, 'acceptBi' | 'close'>, deviceId: string): Promise<void> {
    for (;;) {
      const stream = await connection.acceptBi();
      const reader = new LineReader(stream, HEADER_LIMIT);
      const line = await reader.next();
      if (line === null) throw new Error('Bulk stream ended before its header');
      if (Buffer.byteLength(line) > HEADER_LIMIT) throw new Error('Bulk header exceeds the size limit');
      const header = bulkHeaderSchema.parse(JSON.parse(line));
      this.sweep();
      if (header.kind === 'upload') {
        await this.receiveUpload(stream, reader.takeRest(), deviceId, header);
        continue;
      }
      const download = this.downloads.get(header.transferId);
      if (!download || download.deviceId !== deviceId || download.kind !== header.kind) {
        connection.close(1, 'unknown transfer');
        return;
      }
      if ('stagedPath' in download) {
        download.readers++;
        try {
          const file = await open(download.stagedPath, 'r');
          try {
            if (header.offset > (await file.stat()).size) throw new Error('Bulk offset is past the end of the transfer');
            const bytes = Buffer.alloc(CHUNK);
            let offset = header.offset;
            for (;;) {
              const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
              if (bytesRead === 0) break;
              await stream.write(bytes.subarray(0, bytesRead));
              offset += bytesRead;
            }
          } finally {
            await file.close();
          }
        } finally {
          download.readers--;
        }
        await stream.finish();
        continue;
      }
      const bytes = await download.read();
      if (header.offset > bytes.length) throw new Error('Bulk offset is past the end of the transfer');
      for (let offset = header.offset; offset < bytes.length; offset += CHUNK) {
        await stream.write(bytes.subarray(offset, Math.min(offset + CHUNK, bytes.length)));
      }
      await stream.finish();
    }
  }

  private async receiveUpload(stream: LinkStream, rest: Uint8Array, deviceId: string, header: BulkHeader): Promise<void> {
    const upload = this.uploads.get(header.transferId);
    let reason: string | undefined;
    if (!upload || upload.deviceId !== deviceId) reason = 'unknownTransfer';
    else if (upload.active) reason = 'transferInProgress';
    else if (header.offset !== upload.received) reason = 'offsetMismatch';

    if (reason || !upload) {
      while (await stream.read(CHUNK) !== null) {
        // Drain the sending half so an upload can receive the rejection after finishing its write.
      }
    } else if (upload.confirmed) {
      let extra = rest.length > 0;
      for (let chunk = await stream.read(CHUNK); chunk !== null; chunk = await stream.read(CHUNK)) {
        extra ||= chunk.length > 0;
      }
      if (extra) reason = 'sizeMismatch';
    } else {
      upload.active = true;
      try {
        reason = await this.stageUpload(stream, rest, upload);
      } finally {
        upload.active = false;
      }
    }
    await stream.write(Buffer.from(JSON.stringify(reason ? { ok: false, reason } : { ok: true }) + '\n'));
    await stream.finish();
  }

  private async stageUpload(stream: LinkStream, rest: Uint8Array, upload: Upload): Promise<string | undefined> {
    const initialOffset = upload.received;
    const handle = await open(upload.stagedPath, initialOffset === 0 ? 'w' : 'a', 0o600);
    let oversized = false;
    try {
      for (let chunk: Uint8Array | null = rest; chunk !== null; chunk = await stream.read(CHUNK)) {
        oversized ||= chunk.length > upload.file.size - upload.received;
        if (!oversized && chunk.length > 0) {
          await handle.writeFile(chunk);
          upload.received += chunk.length;
        }
      }
    } finally {
      await handle.close();
    }
    if ((await stat(upload.stagedPath)).size !== upload.received) throw new Error('Upload staging length changed');
    if (oversized) {
      await truncate(upload.stagedPath, initialOffset);
      upload.received = initialOffset;
    }
    if (oversized || upload.received !== upload.file.size) return 'sizeMismatch';
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(upload.stagedPath)) hash.update(chunk);
    if (hash.digest('hex') !== upload.file.sha256) {
      await truncate(upload.stagedPath, 0);
      upload.received = 0;
      return 'digestMismatch';
    }
    upload.confirmed = true;
  }

  sweep(): void {
    const now = this.now();
    for (const [id, download] of this.downloads) {
      if (download.expiresAt > now || ('readers' in download && download.readers > 0)) continue;
      if ('stagedPath' in download) rmSync(download.stagedPath, { force: true });
      this.downloads.delete(id);
    }
    for (const [id, upload] of this.uploads) {
      if (upload.expiresAt > now || upload.active) continue;
      rmSync(upload.stagedPath, { force: true });
      this.uploads.delete(id);
    }
  }
}
