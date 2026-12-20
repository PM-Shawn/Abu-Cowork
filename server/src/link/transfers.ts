import { createHash, randomUUID, type Hash } from 'node:crypto';
import { constants, lstatSync, mkdirSync, rmSync, statfsSync, writeFileSync, type BigIntStats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  BULK_CLOSE_CHANGED, BULK_CLOSE_ENDED, bulkHeaderSchema, MAX_LIBRARY_FILE_BYTES, MAX_SPEED_TEST_BYTES, RpcErrorCode, type BulkHeader, type BulkUploadAck,
} from '@abu/protocol';
import type { LinkConnection, LinkStream } from '@abu/link-native';
import type { Clock } from '../store/store';
import { LineReader } from './lines';
import { RetryableRpcFailure, RpcFailure } from './rpcFailure';

/** Uploads expire after ten minutes without progress or a resume request. */
export const TRANSFER_TTL_MS = 10 * 60 * 1000;
/** A speed test sends for 2 seconds; one still sending after this long is cut off. */
export const SPEED_TEST_DEADLINE_MS = 60 * 1000;
const HEADER_LIMIT = 4 * 1024;
const CHUNK = 256 * 1024;
const REFUSAL_DEADLINE_MS = 5000;

interface DownloadOffer {
  deviceId: string;
  kind: BulkHeader['kind'];
  expiresAt: number;
}
/** A file opened read-only whose first `size` bytes are served as long as they hold `sha256`. */
interface CheckedFile { handle: FileHandle; size: number; sha256: string }
/**
 * What a download serves: bytes it reads when asked, a staged copy it removes when it ends, a
 * file opened read-only when it was offered (`handle`), closed when the offer ends, or a stored
 * file opened each time it is asked for (`open`), which `key` names among the stored files.
 */
type Download = DownloadOffer & ({ read: () => Promise<Uint8Array> } | { stagedPath: string; readers: number }
  | { preparing: true }
  | CheckedFile & { readers: number }
  | { open: () => Promise<CheckedFile>; key: string; serving: number; revoked: boolean });
type ServeFrames = (write: (bytes: Uint8Array) => Promise<void>, signal: AbortSignal) => Promise<void>;
interface LiveFrames extends DownloadOffer { serve: ServeFrames; active: boolean; controller: AbortController }

interface UploadFile {
  path: string;
  sha256: string;
  size: number;
}

interface UploadState {
  requestId?: string;
  deviceId: string;
  stagedPath: string;
  received: number;
  confirmed: boolean;
  active: boolean;
  expiresAt: number;
}

interface FileUpload extends UploadState {
  kind: 'upload';
  file: UploadFile;
  /** Takes the staged file once its digest matched, before the sender is told; what it throws is the sender's answer (`handOver`). */
  onConfirmed?: (stagedPath: string) => void;
}

interface RestoreUpload extends UploadState {
  kind: 'restore';
  requestId: string;
  file: { size: number };
  receivedHash: Hash;
  directory: BigIntStats;
  staged: BigIntStats;
  originalSize?: number;
  committing: boolean;
}

type Upload = FileUpload | RestoreUpload;

function originalDirectory(upload: RestoreUpload): boolean {
  const current = lstatSync(dirname(upload.stagedPath), { bigint: true, throwIfNoEntry: false });
  return !!current && current.isDirectory() && current.dev === upload.directory.dev && current.ino === upload.directory.ino;
}

function matchesArchive(upload: RestoreUpload, current: BigIntStats | undefined): boolean {
  const staged = upload.staged;
  return !!current && current.isFile() && current.nlink === 1n
    && current.dev === staged.dev && current.ino === staged.ino && current.size === BigInt(upload.received)
    && (!upload.confirmed || current.ctimeNs === staged.ctimeNs);
}

function archiveInPlace(upload: RestoreUpload): boolean {
  return originalDirectory(upload) && matchesArchive(upload, lstatSync(upload.stagedPath, { bigint: true, throwIfNoEntry: false }));
}

function removeStaged(upload: Upload): void {
  if (upload.kind === 'restore' && !originalDirectory(upload)) return;
  rmSync(upload.stagedPath, { force: true });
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
function handOver(upload: FileUpload): { code: number; message: string } | undefined {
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
  /** The requests reading each stored file (`offerStoredDownload`), by its key. */
  private readonly storedReads = new Map<string, number>();
  private readonly screencasts = new Map<string, LiveFrames>();
  private readonly uploads = new Map<string, Upload>();
  private restoresStopped = false;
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

  /**
   * Offers a file kept on disk, opened by `open` each time the device asks for it and streamed
   * in chunks, as often as it asks until the offer expires. `key` names the file: its owner asks
   * `storedInUse` and `readingStored` before it removes the file.
   */
  offerStoredDownload(deviceId: string, kind: BulkHeader['kind'], key: string, open: () => Promise<CheckedFile>): string {
    this.sweep();
    const transferId = randomUUID();
    this.downloads.set(transferId, { deviceId, kind, open, key, serving: 0, revoked: false, expiresAt: this.now() + TRANSFER_TTL_MS });
    return transferId;
  }

  /** Whether a request is reading the stored file `key`, under an offer that ended or not. */
  readingStored(key: string): boolean {
    return (this.storedReads.get(key) ?? 0) > 0;
  }

  /** Whether the stored file `key` is offered and the offer has not expired, or is being read. */
  storedInUse(key: string): boolean {
    this.sweep();
    if (this.readingStored(key)) return true;
    for (const download of this.downloads.values()) if ('key' in download && download.key === key) return true;
    return false;
  }

  /** Ends the offers of the stored file `key`; a request reading it reads on to its end. */
  withdrawStored(key: string): void {
    for (const [id, download] of this.downloads) if ('key' in download && download.key === key) this.downloads.delete(id);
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

  /** Aborts when the screencast ends, whichever way: served to its end, withdrawn, revoked or expired. */
  screencastEnded(id: string): AbortSignal {
    const cast = this.screencasts.get(id);
    if (!cast) throw new Error('Unknown screencast');
    return cast.controller.signal;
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

  /** Withdraws every transfer of a removed device, its staged files and open files included. */
  revoke(deviceId: string): void {
    for (const [id, cast] of this.screencasts) if (cast.deviceId === deviceId) this.closeScreencast(id);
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
        if (upload.kind !== 'upload' || upload.deviceId !== deviceId) continue;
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
        upload.expiresAt = this.now() + TRANSFER_TTL_MS;
        return id;
      }
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.requireSpace(directory, file.size);
    const transferId = randomUUID();
    this.uploads.set(transferId, {
      kind: 'upload', deviceId, requestId, file: { ...file, sha256: file.sha256.toLowerCase() },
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
      kind: 'upload', deviceId, file: { ...file, sha256: file.sha256.toLowerCase() }, stagedPath: join(directory, transferId),
      received: file.size, confirmed: true, active: false, expiresAt: this.now() + TRANSFER_TTL_MS,
    });
  }

  offerRestoreUpload(deviceId: string, directory: string, size: number, requestId: string,
    space?: { originalSize: number; check(credit: number): void }) {
    if (this.restoresStopped) throw new RetryableRpcFailure(RpcErrorCode.maintenance, 'Link is stopping');
    this.sweep();
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Invalid restore size');
    for (const [transferId, upload] of this.uploads) {
      if (upload.kind !== 'restore' || upload.deviceId !== deviceId) continue;
      if (upload.committing) throw new RetryableRpcFailure(RpcErrorCode.maintenance, '备份或恢复正在进行');
      if (upload.requestId !== requestId) {
        this.cancelUpload(deviceId, transferId);
        continue;
      }
      if (upload.file.size !== size || upload.originalSize !== space?.originalSize || dirname(upload.stagedPath) !== directory) {
        throw new RpcFailure(RpcErrorCode.requestConflict, 'Restore upload request content changed');
      }
      if (!upload.active && !archiveInPlace(upload)) {
        this.cancelUpload(deviceId, transferId);
        continue;
      }
      // The prefix is already on disk and the rest is already reserved.
      space?.check(size);
      upload.expiresAt = this.now() + TRANSFER_TTL_MS;
      return { transferId, offset: upload.received };
    }
    space?.check(0);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const root = lstatSync(directory, { bigint: true });
    if (!root.isDirectory()) throw new Error('Invalid restore upload directory');
    this.requireSpace(directory, size);
    const transferId = randomUUID();
    const stagedPath = join(directory, transferId);
    writeFileSync(stagedPath, '', { flag: 'wx', mode: 0o600 });
    this.uploads.set(transferId, {
      kind: 'restore', deviceId, requestId, file: { size }, receivedHash: createHash('sha256'),
      directory: root, stagedPath, staged: lstatSync(stagedPath, { bigint: true }), originalSize: space?.originalSize, committing: false,
      received: 0, confirmed: false, active: false,
      expiresAt: this.now() + TRANSFER_TTL_MS,
    });
    return { transferId, offset: 0 };
  }

  confirmedRestoreUpload(deviceId: string, transferId: string): string | undefined {
    this.sweep();
    const upload = this.uploads.get(transferId);
    if (upload?.kind !== 'restore' || upload.deviceId !== deviceId || !upload.confirmed) return;
    if (archiveInPlace(upload)) return upload.stagedPath;
    this.cancelUpload(deviceId, transferId);
  }

  stopRestoreUploads(): void {
    this.restoresStopped = true;
    for (const [id, upload] of this.uploads) {
      if (upload.kind === 'restore' && !upload.committing) this.cancelUpload(upload.deviceId, id);
    }
  }

  /** Hold the verified file open across asynchronous permission grants and extraction. */
  async withRestoreUpload(deviceId: string, transferId: string,
    restore: (path: string, handle: FileHandle, request: { clientRequestId: string; size: number; originalSize?: number }) => Promise<void>): Promise<void> {
    const path = this.confirmedRestoreUpload(deviceId, transferId);
    const upload = this.uploads.get(transferId);
    if (!path || upload?.kind !== 'restore') throw new RpcFailure(RpcErrorCode.invalidParams, 'Restore upload is incomplete or unknown');
    if (upload.committing) throw new RetryableRpcFailure(RpcErrorCode.maintenance, '备份或恢复正在进行');
    upload.committing = true;
    let restored = false;
    try {
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat({ bigint: true });
        if (!this.uploads.has(transferId) || !originalDirectory(upload) || !matchesArchive(upload, stat)) {
          throw new RpcFailure(RpcErrorCode.invalidParams, 'Restore upload changed');
        }
        await restore(path, handle, { clientRequestId: upload.requestId, size: upload.file.size, originalSize: upload.originalSize });
        restored = true;
      } finally { await handle.close(); }
    } finally {
      upload.committing = false;
      upload.expiresAt = this.now() + TRANSFER_TTL_MS;
      if ((restored || this.restoresStopped) && this.uploads.has(transferId)) this.cancelUpload(deviceId, transferId);
    }
  }

  unreservedBytes(directory: string): number {
    let remaining = this.available(directory);
    for (const upload of this.uploads.values()) remaining -= upload.file.size - upload.received;
    return remaining;
  }

  requireSpace(directory: string, bytes: number) {
    if (bytes > this.unreservedBytes(directory)) throw new Error('Insufficient space for the library file');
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
    removeStaged(upload);
  }

  confirmedUpload(deviceId: string, transferId: string, file: UploadFile): string | undefined {
    this.sweep();
    const upload = this.uploads.get(transferId);
    if (upload?.kind === 'upload' && upload.confirmed && upload.deviceId === deviceId && upload.file.path === file.path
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
      if (header.kind === 'upload' || header.kind === 'restore') {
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
          if (sent === 'ended') {
            connection.close(BULK_CLOSE_ENDED.code, BULK_CLOSE_ENDED.reason);
            return;
          }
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
      if ('open' in download) {
        let result: 'sent' | 'changed' | 'ended';
        download.serving++;
        this.storedReads.set(download.key, (this.storedReads.get(download.key) ?? 0) + 1);
        try {
          const file = await download.open();
          try {
            if (header.offset > file.size) throw new Error('Bulk offset is past the end of the transfer');
            // A withdrawn offer is read on to its end; one of a removed device ends here.
            result = await this.sendChecked(file, header.offset, stream, () => !download.revoked);
            if (result === 'sent') await stream.finish();
          } finally {
            await file.handle.close();
          }
        } finally {
          download.serving--;
          const reads = this.storedReads.get(download.key)! - 1;
          if (reads) this.storedReads.set(download.key, reads);
          else this.storedReads.delete(download.key);
        }
        if (result === 'ended') {
          connection.close(BULK_CLOSE_ENDED.code, BULK_CLOSE_ENDED.reason);
          return;
        }
        if (result === 'changed') {
          connection.close(BULK_CLOSE_CHANGED.code, BULK_CLOSE_CHANGED.reason);
          return;
        }
        continue;
      }
      if ('stagedPath' in download) {
        download.readers++;
        try {
          const file = await open(download.stagedPath, 'r');
          try {
            if (header.offset > (await file.stat()).size) throw new Error('Bulk offset is past the end of the transfer');
            if (!await this.sendFrom(file, header.offset, stream, () => this.downloads.get(header.transferId) === download)) {
              connection.close(BULK_CLOSE_ENDED.code, BULK_CLOSE_ENDED.reason);
              return;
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
      if (!this.has(header.transferId)) {
        connection.close(BULK_CLOSE_ENDED.code, BULK_CLOSE_ENDED.reason);
        return;
      }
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
    if (header.kind === 'upload' && test?.deviceId === deviceId) return this.receiveSpeedTest(stream, rest, header, connection);
    const upload = this.uploads.get(header.transferId);
    let reason: Refusal | undefined;
    if (!upload || upload.deviceId !== deviceId || header.kind !== upload.kind) reason = 'unknownTransfer';
    else if (upload.active) reason = 'transferInProgress';
    else if (header.offset !== upload.received) reason = 'offsetMismatch';
    else if (upload.kind === 'restore' && !archiveInPlace(upload)) {
      this.cancelUpload(deviceId, header.transferId);
      reason = 'digestMismatch';
    }

    let close = false;
    if (reason || !upload || upload.confirmed) {
      if (!reason && upload) upload.expiresAt = this.now() + TRANSFER_TTL_MS;
      const drained = await this.drainUpload(stream, rest.length);
      if (!reason && drained !== 'empty') reason = 'sizeMismatch';
      close = drained === 'limit';
    } else {
      upload.expiresAt = this.now() + TRANSFER_TTL_MS;
      upload.active = true;
      try {
        reason = await this.stageUpload(stream, rest, upload, header.transferId);
      } finally {
        upload.active = false;
      }
      if ((reason === 'sizeMismatch' && !this.uploads.has(header.transferId)) || reason === 'cancelled') {
        close = await this.drainUpload(stream, 0) === 'limit';
      }
    }
    await stream.write(Buffer.from(JSON.stringify(ackFor(reason)) + '\n'));
    await stream.finish();
    // Deliver the refusal before draining bytes already in flight. Closing the connection discards unread replies.
    if (upload?.kind === 'restore' && typeof reason === 'object' && reason.code === RpcErrorCode.diskFull) {
      close = await this.drainUpload(stream, 0, upload.file.size - upload.received) === 'limit';
    }
    if (close) connection.close(1, 'upload refused');
    return !close;
  }

  /** Let a sender finish its write, with bounds on both bytes and time. */
  private async drainUpload(stream: LinkStream, received: number, limit = CHUNK): Promise<'empty' | 'extra' | 'limit'> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), REFUSAL_DEADLINE_MS); });
    try {
      while (received <= limit) {
        const chunk = await Promise.race([stream.read(CHUNK), deadline]);
        if (chunk === 'timeout') return 'limit';
        if (chunk === null) return received ? 'extra' : 'empty';
        received += chunk.length;
      }
      return 'limit';
    } finally { clearTimeout(timer); }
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
  private async sendChecked(download: CheckedFile, offset: number, stream: LinkStream,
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

  /** Ends a download offer: a staged copy is removed, an open file closed, a stored file's reads stopped. */
  private endDownload(transferId: string, download: Download): void {
    this.downloads.delete(transferId);
    if ('key' in download) download.revoked = true;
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
      const flags = upload.kind === 'restore'
        ? constants.O_RDWR | constants.O_NOFOLLOW | constants.O_APPEND
        : upload.received === 0 ? 'w+' : 'a+';
      const handle = await open(upload.stagedPath, flags, 0o600);
      try {
        if (upload.kind === 'restore' && !matchesArchive(upload, await handle.stat({ bigint: true }))) return 'digestMismatch';
        let chunk: Uint8Array | null = rest;
        while (chunk !== null) {
          if (!this.uploads.has(id)) return 'cancelled';
          if (chunk.length > upload.file.size - upload.received) {
            this.cancelUpload(upload.deviceId, id);
            return 'sizeMismatch';
          }
          if (chunk.length) upload.expiresAt = this.now() + TRANSFER_TTL_MS;
          if (upload.kind === 'restore') {
            if (this.unreservedBytes(dirname(upload.stagedPath)) < 0) {
              retain = true;
              return { code: RpcErrorCode.diskFull, message: '服务器剩余空间不足' };
            }
          } else this.requireSpace(dirname(upload.stagedPath), 0);
          await handle.writeFile(chunk);
          if (upload.kind === 'restore') upload.receivedHash.update(chunk);
          upload.received += chunk.length;
          // A broken stream preserves its acknowledged prefix for the next connection.
          retain = true;
          chunk = await stream.read(CHUNK);
          retain = false;
        }
        if (!this.uploads.has(id)) return 'cancelled';
        const staged = await handle.stat({ bigint: true });
        if (staged.size !== BigInt(upload.received)) throw new Error('Upload staging length changed');
        if (upload.received < upload.file.size) {
          retain = true;
          return 'sizeMismatch';
        }
        // Restore headers carry no digest. Compare the staged bytes with all bytes received,
        // including earlier streams. The backup verifier authenticates the archive at commit.
        const expected = upload.kind === 'restore' ? upload.receivedHash.digest('hex') : upload.file.sha256;
        const hash = createHash('sha256');
        for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) {
          if (!this.uploads.has(id)) return 'cancelled';
          upload.expiresAt = this.now() + TRANSFER_TTL_MS;
          hash.update(chunk);
        }
        if (hash.digest('hex') !== expected) return 'digestMismatch';
        if (upload.kind === 'restore') upload.staged = staged;
      } finally {
        await handle.close();
      }
      if (!this.uploads.has(id)) return 'cancelled';
      if (upload.kind === 'restore') {
        upload.confirmed = true;
        if (!archiveInPlace(upload)) return 'digestMismatch';
      } else {
        const refused = handOver(upload);
        if (refused) return refused;
        upload.confirmed = true;
      }
      retain = true;
    } finally {
      if (!retain) {
        removeStaged(upload);
        this.uploads.delete(id);
      }
    }
  }

  sweep(): void {
    const now = this.now();
    for (const [id, cast] of this.screencasts) if (!cast.active && cast.expiresAt <= now) this.closeScreencast(id);
    for (const [id, download] of this.downloads) {
      if (download.expiresAt > now || ('readers' in download && download.readers > 0) || ('serving' in download && download.serving > 0)) continue;
      this.endDownload(id, download);
    }
    for (const [id, upload] of this.uploads) {
      if (upload.expiresAt <= now && !(upload.kind === 'restore' && upload.committing)) this.cancelUpload(upload.deviceId, id);
    }
    for (const [id, test] of this.speedTests) if (test.expiresAt <= now) this.speedTests.delete(id);
  }
}
