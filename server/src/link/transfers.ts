import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync, rmSync, statfsSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { bulkHeaderSchema, MAX_LIBRARY_FILE_BYTES, RpcErrorCode, type BulkHeader } from '@abu/protocol';
import type { LinkConnection, LinkStream } from '@abu/link-native';
import type { Clock } from '../store/store';
import { LineReader } from './lines';
import { RpcFailure } from './rpcFailure';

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
type ServeFrames = (write: (bytes: Uint8Array) => Promise<void>, signal: AbortSignal) => Promise<void>;
interface LiveFrames extends DownloadOffer { serve: ServeFrames; active: boolean; controller: AbortController }

interface UploadFile {
  path: string;
  sha256: string;
  size: number;
}

interface Upload {
  requestId?: string;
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
  private readonly screencasts = new Map<string, LiveFrames>();
  private readonly uploads = new Map<string, Upload>();
  private readonly now: Clock;

  private readonly available: (directory: string) => number;

  constructor(now: Clock, available = (directory: string) => {
    const stats = statfsSync(directory);
    return stats.bavail * stats.bsize;
  }) {
    this.now = now;
    this.available = available;
  }

  offerDownload(deviceId: string, kind: BulkHeader['kind'], read: () => Promise<Uint8Array>): string {
    this.sweep();
    const transferId = randomUUID();
    this.downloads.set(transferId, { deviceId, kind, read, expiresAt: this.now() + TRANSFER_TTL_MS });
    return transferId;
  }

  has(transferId: string): boolean {
    this.sweep();
    return this.downloads.has(transferId) || this.screencasts.has(transferId);
  }

  offerScreencast(deviceId: string, serve: ServeFrames): string {
    this.sweep();
    const id = randomUUID();
    this.screencasts.set(id, { deviceId, serve, kind: 'screencast', active: false,
      expiresAt: this.now() + TRANSFER_TTL_MS, controller: new AbortController() });
    return id;
  }

  /** Withdraws a screencast offered to `deviceId`. An offer that already ended needs nothing. */
  cancelScreencast(deviceId: string, id: string) {
    const cast = this.screencasts.get(id);
    if (!cast) return;
    if (cast.deviceId !== deviceId) throw new RpcFailure(RpcErrorCode.invalidRequest, 'The screencast was offered to another device');
    this.closeScreencast(id);
  }

  closeScreencast(id: string) {
    this.screencasts.get(id)?.controller.abort();
    this.screencasts.delete(id);
  }

  /** Withdraws every transfer of a removed device, its staged files included. */
  revoke(deviceId: string): void {
    for (const [id, cast] of this.screencasts) if (cast.deviceId === deviceId) this.closeScreencast(id);
    for (const [id, download] of this.downloads) {
      if (download.deviceId !== deviceId) continue;
      if ('stagedPath' in download) rmSync(download.stagedPath, { force: true });
      this.downloads.delete(id);
    }
    for (const [id, upload] of this.uploads) if (upload.deviceId === deviceId) this.cancelUpload(deviceId, id);
  }

  offerFileDownload(deviceId: string, stagedPath: string): string {
    this.sweep();
    const transferId = randomUUID();
    this.downloads.set(transferId, { deviceId, kind: 'download', stagedPath, readers: 0, expiresAt: this.now() + TRANSFER_TTL_MS });
    return transferId;
  }

  cancelFileDownload(deviceId: string, transferId: string): void {
    const download = this.downloads.get(transferId);
    if (!download || download.deviceId !== deviceId || !('stagedPath' in download) || download.readers) {
      throw new Error('Download cannot be cancelled');
    }
    rmSync(download.stagedPath, { force: true });
    this.downloads.delete(transferId);
  }

  offerUpload(deviceId: string, directory: string, file: UploadFile, requestId?: string): string {
    this.sweep();
    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_LIBRARY_FILE_BYTES) {
      throw new Error('Library file exceeds the size limit');
    }
    if (requestId) {
      for (const [id, upload] of this.uploads) {
        if (upload.deviceId !== deviceId) continue;
        if (upload.requestId !== requestId) {
          if (!upload.confirmed && upload.file.path === file.path
            && (upload.file.sha256 !== file.sha256.toLowerCase() || upload.file.size !== file.size)) {
            this.cancelUpload(deviceId, id);
          }
          continue;
        }
        if (upload.file.path !== file.path || upload.file.sha256 !== file.sha256.toLowerCase() || upload.file.size !== file.size) {
          throw new Error('Upload request content changed');
        }
        return id;
      }
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.requireSpace(directory, file.size);
    const transferId = randomUUID();
    this.uploads.set(transferId, {
      deviceId, requestId, file: { ...file, sha256: file.sha256.toLowerCase() },
      stagedPath: join(directory, transferId), received: 0, confirmed: false, active: false,
      expiresAt: this.now() + TRANSFER_TTL_MS,
    });
    return transferId;
  }

  requireSpace(directory: string, bytes: number) {
    let remaining = this.available(directory);
    for (const upload of this.uploads.values()) remaining -= upload.file.size - upload.received;
    if (bytes > remaining) throw new Error('Insufficient space for the library file');
  }

  uploadOffset(transferId: string): number {
    const upload = this.uploads.get(transferId);
    if (!upload) throw new Error('Unknown upload');
    return upload.received;
  }

  cancelUpload(deviceId: string, transferId: string): void {
    const upload = this.uploads.get(transferId);
    if (!upload || upload.deviceId !== deviceId) throw new Error('Upload cannot be cancelled');
    this.uploads.delete(transferId);
    rmSync(upload.stagedPath, { force: true });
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
  async serve(connection: Pick<LinkConnection, 'acceptBi' | 'close'> & Partial<Pick<LinkConnection, 'closed'>>, deviceId: string, onRequest: () => void): Promise<void> {
    let activeCast: string | undefined;
    void connection.closed?.().then(() => { if (activeCast) this.closeScreencast(activeCast); });
    for (;;) {
      const stream = await connection.acceptBi();
      const reader = new LineReader(stream, HEADER_LIMIT);
      const line = await reader.next();
      if (line === null) throw new Error('Bulk stream ended before its header');
      if (Buffer.byteLength(line) > HEADER_LIMIT) throw new Error('Bulk header exceeds the size limit');
      const header = bulkHeaderSchema.parse(JSON.parse(line));
      onRequest();
      this.sweep();
      if (header.kind === 'screencast') {
        const cast = this.screencasts.get(header.transferId);
        if (!cast || cast.deviceId !== deviceId || cast.active || header.offset !== 0) {
          connection.close(1, 'unknown screencast');
          return;
        }
        cast.active = true;
        activeCast = header.transferId;
        try {
          await cast.serve(bytes => stream.write(bytes), cast.controller.signal);
          await stream.finish();
        } finally {
          this.closeScreencast(header.transferId);
          activeCast = undefined;
        }
        continue;
      }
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
              if (this.downloads.get(header.transferId) !== download) return;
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
      if (!this.has(header.transferId)) return;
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
        reason = await this.stageUpload(stream, rest, upload, header.transferId);
      } finally {
        upload.active = false;
      }
    }
    await stream.write(Buffer.from(JSON.stringify(reason ? { ok: false, reason } : { ok: true }) + '\n'));
    await stream.finish();
  }

  private async stageUpload(stream: LinkStream, rest: Uint8Array, upload: Upload, id: string): Promise<string | undefined> {
    let retain = false;
    try {
      const handle = await open(upload.stagedPath, upload.received === 0 ? 'w' : 'a', 0o600);
      try {
        let chunk: Uint8Array | null = rest;
        while (chunk !== null) {
          if (!this.uploads.has(id)) return 'cancelled';
          if (chunk.length > upload.file.size - upload.received || upload.received + chunk.length > MAX_LIBRARY_FILE_BYTES) {
            this.cancelUpload(upload.deviceId, id);
            while (await stream.read(CHUNK) !== null) { /* Drain the sender before replying. */ }
            return 'sizeMismatch';
          }
          this.requireSpace(dirname(upload.stagedPath), 0);
          await handle.writeFile(chunk);
          upload.received += chunk.length;
          // A broken stream preserves its acknowledged prefix for the next connection.
          retain = true;
          chunk = await stream.read(CHUNK);
          retain = false;
        }
      } finally {
        await handle.close();
      }
      if ((await stat(upload.stagedPath)).size !== upload.received) throw new Error('Upload staging length changed');
      if (upload.received < upload.file.size) {
        retain = true;
        return 'sizeMismatch';
      }
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(upload.stagedPath)) hash.update(chunk);
      if (hash.digest('hex') !== upload.file.sha256) return 'digestMismatch';
      upload.confirmed = true;
      retain = true;
    } finally {
      if (!retain) {
        rmSync(upload.stagedPath, { force: true });
        this.uploads.delete(id);
      }
    }
  }

  sweep(): void {
    const now = this.now();
    for (const [id, cast] of this.screencasts) if (!cast.active && cast.expiresAt <= now) this.closeScreencast(id);
    for (const [id, download] of this.downloads) {
      if (download.expiresAt > now || ('readers' in download && download.readers > 0)) continue;
      if ('stagedPath' in download) rmSync(download.stagedPath, { force: true });
      this.downloads.delete(id);
    }
    for (const [id, upload] of this.uploads) {
      if (upload.expiresAt <= now) this.cancelUpload(upload.deviceId, id);
    }
  }
}
