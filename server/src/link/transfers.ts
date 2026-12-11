import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync, rmSync, statfsSync } from 'node:fs';
import { open, stat, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  BULK_CLOSE_CHANGED, bulkHeaderSchema, MAX_LIBRARY_FILE_BYTES, MAX_SPEED_TEST_BYTES, RpcErrorCode, type BulkHeader, type BulkUploadAck,
} from '@abu/protocol';
import type { LinkConnection, LinkStream } from '@abu/link-native';
import type { Clock } from '../store/store';
import { LineReader } from './lines';
import { RpcFailure } from './rpcFailure';

/** A transfer can be started, and resumed from an offset, for 10 minutes after it was offered. */
export const TRANSFER_TTL_MS = 10 * 60 * 1000;
/** A speed test sends for 2 seconds; one still sending after this long is cut off. */
export const SPEED_TEST_DEADLINE_MS = 60 * 1000;
const HEADER_LIMIT = 4 * 1024;
const CHUNK = 256 * 1024;

interface DownloadOffer {
  deviceId: string;
  kind: BulkHeader['kind'];
  expiresAt: number;
}
/**
 * What a download serves: bytes it reads when asked, a staged copy it removes when it ends, or
 * a file opened read-only when it was offered (`handle`), whose `size` bytes are served from
 * that handle as long as they still hold `sha256`, and which is closed when the offer ends.
 */
type Download = DownloadOffer & ({ read: () => Promise<Uint8Array> } | { stagedPath: string; readers: number }
  | { preparing: true }
  | { handle: FileHandle; size: number; sha256: string; readers: number });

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
  /** Takes the staged file once its digest matched, before the sender is told; what it throws is the sender's answer (`handOver`). */
  onConfirmed?: (stagedPath: string) => void;
}

/** Why an upload stream was not taken: a reason of the stream itself, or the owner's refusal as a JSON-RPC error. */
type Refusal = Exclude<Extract<BulkUploadAck, { ok: false }>['reason'], 'refused'> | { code: number; message: string };

function ackFor(refusal: Refusal | undefined): BulkUploadAck {
  if (refusal === undefined) return { ok: true };
  if (typeof refusal === 'string') return { ok: false, reason: refusal };
  return { ok: false, reason: 'refused', error: refusal };
}

/**
 * Gives a staged upload to its owner (`onConfirmed`). What the owner refuses becomes the
 * sender's answer: an `RpcFailure` with its own code, anything else as an internal error whose
 * cause goes to the server's log only.
 */
function handOver(upload: Upload): { code: number; message: string } | undefined {
  try {
    upload.onConfirmed?.(upload.stagedPath);
    return undefined;
  } catch (error) {
    if (error instanceof RpcFailure) return { code: error.code, message: error.message };
    console.error(`[transfers] the owner of upload ${upload.file.path} failed to take it:`, error);
    return { code: RpcErrorCode.internalError, message: 'The server could not keep the uploaded file' };
  }
}

/**
 * Downloads offered over `abu/1` and served on `abu-bulk/1`: the client opens a stream, sends
 * the header line `{transferId, kind, offset}` and reads the bytes until the stream ends.
 */
export class TransferRegistry {
  private readonly downloads = new Map<string, Download>();
  private readonly uploads = new Map<string, Upload>();
  /** Speed tests offered and not yet used: their bytes are read and thrown away. */
  private readonly speedTests = new Map<string, { deviceId: string; expiresAt: number }>();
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
    return this.downloads.has(transferId);
  }

  /** Withdraws every transfer of a removed device, its staged files and open files included. */
  revoke(deviceId: string): void {
    for (const [id, download] of this.downloads) if (download.deviceId === deviceId) this.endDownload(id, download);
    for (const [id, upload] of this.uploads) if (upload.deviceId === deviceId) this.cancelUpload(deviceId, id);
    for (const [id, test] of this.speedTests) if (test.deviceId === deviceId) this.speedTests.delete(id);
  }

  /**
   * An upload of test data for one speed test (tech plan §11.1); nothing of it is kept. A
   * computer has one unused offer: a new one replaces it.
   */
  offerSpeedTest(deviceId: string): string {
    this.sweep();
    for (const [id, test] of this.speedTests) if (test.deviceId === deviceId) this.speedTests.delete(id);
    const transferId = randomUUID();
    this.speedTests.set(transferId, { deviceId, expiresAt: this.now() + TRANSFER_TTL_MS });
    return transferId;
  }

  offerFileDownload(deviceId: string, stagedPath: string): string {
    this.sweep();
    const transferId = randomUUID();
    this.downloads.set(transferId, { deviceId, kind: 'download', stagedPath, readers: 0, expiresAt: this.now() + TRANSFER_TTL_MS });
    return transferId;
  }

  /**
   * Offers the first `size` bytes of a file opened read-only, which held `sha256` when it was
   * offered; the registry closes the handle when the offer ends.
   */
  async offerHandleDownload(deviceId: string, limit: number, prepare: () => Promise<{ handle: FileHandle; size: number; sha256: string }>) {
    if (this.pendingFileDownloads(deviceId) >= limit) throw new RpcFailure(RpcErrorCode.invalidParams, 'Too many downloads are waiting');
    const transferId = randomUUID();
    const reservation = { deviceId, kind: 'download' as const, preparing: true as const, expiresAt: this.now() + TRANSFER_TTL_MS };
    this.downloads.set(transferId, reservation);
    try {
      const file = await prepare();
      if (!this.downloads.has(transferId)) {
        await file.handle.close();
        throw new RpcFailure(RpcErrorCode.notFound, 'The download is no longer available');
      }
      this.downloads.set(transferId, { deviceId, kind: 'download', ...file, readers: 0, expiresAt: this.now() + TRANSFER_TTL_MS });
      return { header: { transferId, kind: 'download' as const, offset: 0 }, size: file.size, sha256: file.sha256 };
    } finally {
      if (this.downloads.get(transferId) === reservation) this.downloads.delete(transferId);
    }
  }

  /** The file downloads a device has been offered and not yet seen end. */
  pendingFileDownloads(deviceId: string): number {
    this.sweep();
    let count = 0;
    for (const download of this.downloads.values()) if (download.deviceId === deviceId && ('readers' in download || 'preparing' in download)) count++;
    return count;
  }

  cancelFileDownload(deviceId: string, transferId: string): void {
    const download = this.downloads.get(transferId);
    if (!download || download.deviceId !== deviceId || !('stagedPath' in download) || download.readers) {
      throw new Error('Download cannot be cancelled');
    }
    rmSync(download.stagedPath, { force: true });
    this.downloads.delete(transferId);
  }

  offerUpload(deviceId: string, directory: string, file: UploadFile, requestId?: string,
    onConfirmed?: (stagedPath: string) => void): string {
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
        // Its bytes went to the owner (`onConfirmed`), which offers it again only when it no
        // longer holds them: the file is sent again from its start.
        if (upload.confirmed && upload.onConfirmed) {
          this.uploads.delete(id);
          continue;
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
      expiresAt: this.now() + TRANSFER_TTL_MS, onConfirmed,
    });
    return transferId;
  }

  /**
   * Offers again an upload that finished before, under its first `transferId`: the sender is
   * told it is complete, and bytes sent to it are refused (`sizeMismatch`). Nothing is staged.
   */
  offerFinishedUpload(deviceId: string, transferId: string, directory: string, file: UploadFile): void {
    this.sweep();
    if (this.uploads.has(transferId)) return;
    this.uploads.set(transferId, {
      deviceId, file: { ...file, sha256: file.sha256.toLowerCase() }, stagedPath: join(directory, transferId),
      received: file.size, confirmed: true, active: false, expiresAt: this.now() + TRANSFER_TTL_MS,
    });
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

  /** Withdraws the uploads staged in `directory`, whose owner gives them up, with their staged bytes. */
  cancelUploadsIn(directory: string): void {
    for (const [id, upload] of this.uploads) if (dirname(upload.stagedPath) === directory) this.cancelUpload(upload.deviceId, id);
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
  async serve(connection: Pick<LinkConnection, 'acceptBi' | 'close'>, deviceId: string, onRequest: () => void): Promise<void> {
    for (;;) {
      const stream = await connection.acceptBi();
      const reader = new LineReader(stream, HEADER_LIMIT);
      const line = await reader.next();
      if (line === null) throw new Error('Bulk stream ended before its header');
      if (Buffer.byteLength(line) > HEADER_LIMIT) throw new Error('Bulk header exceeds the size limit');
      const header = bulkHeaderSchema.parse(JSON.parse(line));
      onRequest();
      this.sweep();
      if (header.kind === 'upload') {
        if (!await this.receiveUpload(stream, reader.takeRest(), deviceId, header, connection)) return;
        continue;
      }
      const download = this.downloads.get(header.transferId);
      if (!download || download.deviceId !== deviceId || download.kind !== header.kind || 'preparing' in download
        || ('handle' in download && download.readers > 0)) {
        connection.close(1, 'unknown transfer');
        return;
      }
      if ('handle' in download) {
        download.readers++;
        try {
          if (header.offset > download.size) throw new Error('Bulk offset is past the end of the transfer');
          const sent = await this.sendChecked(download, header.offset, stream, () => this.downloads.get(header.transferId) === download);
          if (sent === 'ended') return;
          if (sent === 'changed') {
            // The file was written over after it was offered: what was sent is not the file
            // listed, and the stream is never finished, so the computer keeps none of it.
            connection.close(BULK_CLOSE_CHANGED.code, BULK_CLOSE_CHANGED.reason);
            return;
          }
          await stream.finish();
        } finally {
          download.readers--;
          // An open file is read once: read to its end or not, its offer ends here and frees its
          // place among the computer's downloads (`pendingFileDownloads`); a computer that
          // resumes asks for the file again.
          if (this.downloads.get(header.transferId) === download) this.endDownload(header.transferId, download);
          else if (download.readers === 0) void download.handle.close();
        }
        continue;
      }
      if ('stagedPath' in download) {
        download.readers++;
        try {
          const file = await open(download.stagedPath, 'r');
          try {
            if (header.offset > (await file.stat()).size) throw new Error('Bulk offset is past the end of the transfer');
            if (!await this.sendFrom(file, header.offset, stream, () => this.downloads.get(header.transferId) === download)) return;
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

  /** False when the connection was closed. */
  private async receiveUpload(stream: LinkStream, rest: Uint8Array, deviceId: string, header: BulkHeader,
    connection: Pick<LinkConnection, 'close'>): Promise<boolean> {
    const test = this.speedTests.get(header.transferId);
    if (test?.deviceId === deviceId) return this.receiveSpeedTest(stream, rest, header, connection);
    const upload = this.uploads.get(header.transferId);
    let reason: Refusal | undefined;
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
    await stream.write(Buffer.from(JSON.stringify(ackFor(reason)) + '\n'));
    await stream.finish();
    return true;
  }

  /** Writes a file from `offset` to its end; false when the offer ended on the way. */
  private async sendFrom(file: FileHandle, offset: number, stream: LinkStream, offered: () => boolean): Promise<boolean> {
    const bytes = Buffer.alloc(CHUNK);
    for (let position = offset; ;) {
      if (!offered()) return false;
      const { bytesRead } = await file.read(bytes, 0, bytes.length, position);
      if (bytesRead === 0) return true;
      await stream.write(bytes.subarray(0, bytesRead));
      position += bytesRead;
    }
  }

  /**
   * Writes an offered file from `offset` up to the size it had when it was offered, hashing it
   * from its start as it goes: the bytes before `offset` are read for the hash only. 'changed'
   * when the file holds fewer bytes or another digest than it was offered with, 'ended' when the
   * offer ended on the way.
   */
  private async sendChecked(download: { handle: FileHandle; size: number; sha256: string }, offset: number, stream: LinkStream,
    offered: () => boolean): Promise<'sent' | 'changed' | 'ended'> {
    const hash = createHash('sha256');
    const bytes = Buffer.alloc(CHUNK);
    for (let position = 0; position < download.size;) {
      if (!offered()) return 'ended';
      const { bytesRead } = await download.handle.read(bytes, 0, Math.min(CHUNK, download.size - position), position);
      if (bytesRead === 0) return 'changed';
      const read = bytes.subarray(0, bytesRead);
      hash.update(read);
      if (position + bytesRead > offset) await stream.write(read.subarray(Math.max(0, offset - position)));
      position += bytesRead;
    }
    return hash.digest('hex') === download.sha256 ? 'sent' : 'changed';
  }

  /** Ends a download offer: a staged copy is removed, an open file closed. */
  private endDownload(transferId: string, download: Download): void {
    this.downloads.delete(transferId);
    if ('stagedPath' in download) rmSync(download.stagedPath, { force: true });
    // A handle being read is closed by its last reader (`serve`).
    if ('handle' in download && download.readers === 0) void download.handle.close();
  }

  /**
   * Reads the test data to its end and answers; the computer times the whole exchange. Data past
   * `MAX_SPEED_TEST_BYTES` or a test still sending after `SPEED_TEST_DEADLINE_MS` is not read
   * on: the answer is a refusal and the connection is closed, which ends a read still waiting.
   * The time is checked after every read, the end of the data included. False when it was closed.
   */
  private async receiveSpeedTest(stream: LinkStream, rest: Uint8Array, header: BulkHeader,
    connection: Pick<LinkConnection, 'close'>): Promise<boolean> {
    this.speedTests.delete(header.transferId);
    const started = this.now();
    let received = rest.length;
    let reason: string | undefined = header.offset !== 0 ? 'offsetMismatch' : received > MAX_SPEED_TEST_BYTES ? 'sizeMismatch' : undefined;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'expired'>((resolve) => { timer = setTimeout(() => resolve('expired'), SPEED_TEST_DEADLINE_MS); });
    try {
      while (!reason) {
        const chunk = await Promise.race([stream.read(CHUNK), deadline]);
        if (chunk === 'expired' || this.now() - started > SPEED_TEST_DEADLINE_MS) {
          reason = 'expired';
          break;
        }
        if (chunk === null) break;
        received += chunk.length;
        if (received > MAX_SPEED_TEST_BYTES) reason = 'sizeMismatch';
      }
    } finally {
      clearTimeout(timer);
    }
    await stream.write(Buffer.from(JSON.stringify(reason ? { ok: false, reason } : { ok: true }) + '\n'));
    await stream.finish();
    if (!reason) return true;
    connection.close(1, 'speed test refused');
    return false;
  }

  private async stageUpload(stream: LinkStream, rest: Uint8Array, upload: Upload, id: string): Promise<Refusal | undefined> {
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
      // Withdrawn while the last read waited (`cancelUploadsIn`): its staged file is gone.
      if (!this.uploads.has(id)) return 'cancelled';
      if ((await stat(upload.stagedPath)).size !== upload.received) throw new Error('Upload staging length changed');
      if (upload.received < upload.file.size) {
        retain = true;
        return 'sizeMismatch';
      }
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(upload.stagedPath)) hash.update(chunk);
      if (hash.digest('hex') !== upload.file.sha256) return 'digestMismatch';
      // Refused, the upload ends here: the staged bytes and their space go in `finally`.
      const refused = handOver(upload);
      if (refused) return refused;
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
    for (const [id, download] of this.downloads) {
      if (download.expiresAt > now || ('readers' in download && download.readers > 0)) continue;
      this.endDownload(id, download);
    }
    for (const [id, upload] of this.uploads) {
      if (upload.expiresAt <= now) this.cancelUpload(upload.deviceId, id);
    }
    for (const [id, test] of this.speedTests) if (test.expiresAt <= now) this.speedTests.delete(id);
  }
}
