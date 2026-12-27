/**
 * What the person sees before a folder goes to the cloud (tech plan §11.1, S3), and what every
 * step of a cloud task works with. `createTask.ts` sends the files.
 */
import { uploadSpaceNeeded, type BulkUploadAck } from '@abu/protocol';
import { CloudRpcError, type CloudClient } from './client';
import type { CloudAction } from './bridge';
import type { FolderScan } from './uploadRecords';

/** What a cloud task needs from the connection and from the main process. */
export interface CloudTaskDeps {
  dataEpoch?: string;
  call: CloudClient['call'];
  host: <T>(action: CloudAction, request: Record<string, unknown>) => Promise<T>;
  serverId: string;
  deviceId: string;
  newRequestId: () => string;
}

/** A chunk the server would not take: the folder changed, or the bytes arrived damaged. */
export class UploadChunkError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`The server did not accept a chunk: ${reason}`);
    this.name = 'UploadChunkError';
    this.reason = reason;
  }
}

/**
 * Throws what an upload stream's answer that is not `ok` means: a refusal of the server
 * (`refused`) is the RPC error it carries, handled as that error answering a request; any other
 * reason is an `UploadChunkError`.
 */
export function requireUploaded(ack: BulkUploadAck): void {
  if (ack.ok) return;
  if (ack.reason === 'refused') throw new CloudRpcError(ack.error.code, ack.error.message);
  throw new UploadChunkError(ack.reason);
}

/**
 * Whether a folder fits in what the server has left, `received` being the chunks the server
 * already holds (none before sending). The server checks the same before it puts the folder
 * together (`uploadSpaceNeeded`).
 */
export function checkSpace(files: FolderScan['files'], received: ReadonlySet<string>, freeBytes: number):
  { fits: true } | { fits: false; neededBytes: number; freeBytes: number } {
  const neededBytes = uploadSpaceNeeded(files, received);
  return neededBytes <= freeBytes ? { fits: true } : { fits: false, neededBytes, freeBytes };
}

/** Seconds to send `totalBytes` at the last measured speed to this server. */
export function estimateUploadSeconds(totalBytes: number, bytesPerSecond: number): number {
  if (!(bytesPerSecond > 0)) throw new Error('An upload speed must be positive');
  return Math.ceil(totalBytes / bytesPerSecond);
}

/** The file count, size and left-out files the person sees before sending. */
export function describeScan(scan: FolderScan) {
  return {
    fileCount: scan.files.filter((file) => file.kind === 'file').length,
    totalBytes: scan.totalBytes,
    excluded: scan.excluded,
  };
}

/** Scans the folder for the preview before sending; nothing is kept and nothing is sent. */
export function scanFolder(deps: CloudTaskDeps, root: string): Promise<FolderScan> {
  return deps.host<FolderScan>('upload.scan', { serverId: deps.serverId, root });
}

/** What the person sees before sending: the server's free space and the upload speed to it. */
export interface UploadEstimate {
  freeBytes: number;
  capacityKind: 'disk' | 'plan';
  /** The last speed measured to this server; the first time, the speed of a 2 second test. */
  bytesPerSecond: number;
}

/**
 * The free space and speed for `checkSpace` and `estimateUploadSeconds` (tech plan §11.1).
 * Nothing is recorded on the server; the test data of a speed test is thrown away there.
 */
export async function estimateUpload(deps: CloudTaskDeps): Promise<UploadEstimate> {
  const known = await deps.host<number | null>('upload.speed', { serverId: deps.serverId });
  const answer = await deps.call('uploads.estimate', { speedTest: known === null });
  if (known !== null) return { freeBytes: answer.freeBytes, capacityKind: answer.capacityKind, bytesPerSecond: known };
  if (!answer.speedTest) throw new Error('The server offered no speed test');
  const measured = await deps.host<{ bytesPerSecond: number }>('upload.speedTest', { serverId: deps.serverId, header: answer.speedTest });
  return { freeBytes: answer.freeBytes, capacityKind: answer.capacityKind, bytesPerSecond: measured.bytesPerSecond };
}
