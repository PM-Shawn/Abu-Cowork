import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, rename, rm, stat, symlink, unlink, utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { methods, portablePathKey, RpcErrorCode, UPLOAD_CHUNK_BYTES, uploadChunkSizes, uploadSpaceNeeded } from '@abu/protocol';
import type { z } from 'zod';
import type { MethodRouter } from '../link/session';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import type { TransferRegistry } from '../link/transfers';
import type { Store } from '../store/store';
import { digestFile } from './results';
import { workspaceDirectory } from './workspaces';

/** Files are sent in chunks of 4 MiB, each named by its sha256 (tech plan §11.1). */
export const CHUNK_BYTES = UPLOAD_CHUNK_BYTES;
/** Space the system keeps for itself; a folder must fit in what is left. */
export const RESERVED_BYTES = 5 * 1024 ** 3;
/**
 * Uploads one computer may keep unfinished: open, being committed, or committed and not yet
 * taken by a task. One more is refused until one of them is finished or removed.
 */
export const MAX_UNFINISHED_UPLOADS = 10;
/** An unfinished upload no one has touched for this long is removed, with what it kept. */
export const UPLOAD_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
/** How often idle uploads are looked for while no computer asks anything. */
export const IDLE_SWEEP_MS = 60 * 60 * 1000;
const MAX_NAME_BYTES = 255;
const MAX_PATH_BYTES = 4096;

export type ManifestFile = z.output<(typeof methods)['uploads.begin']['params']>['files'][number];
type EstimateParams = z.output<(typeof methods)['uploads.estimate']['params']>;
type EstimateResult = z.input<(typeof methods)['uploads.estimate']['result']>;
type BeginParams = z.output<(typeof methods)['uploads.begin']['params']>;
type BeginResult = z.input<(typeof methods)['uploads.begin']['result']>;
type PutParams = z.output<(typeof methods)['uploads.put']['params']>;
type Transfer = z.input<(typeof methods)['uploads.put']['result']>;

interface UploadRow {
  id: string;
  device_id: string;
  /**
   * `committing` from the start of a commit until its folder is recorded: the folder is
   * assembled and moved into place meanwhile, and a daemon that stops in between finishes the
   * commit or opens the upload again when it starts (`settleCommit`).
   */
  state: 'open' | 'committing' | 'committed' | 'aborted';
  total_bytes: number;
}

export type AvailableBytes = (directory: string) => number;

export function statfsAvailable(directory: string): number {
  const stats = statfsSync(directory);
  return stats.bavail * stats.bsize;
}

export function invalid(message: string): never {
  throw new RpcFailure(RpcErrorCode.invalidParams, message);
}

function retryable(message: string): never {
  throw new RetryableRpcFailure(RpcErrorCode.invalidParams, message);
}

/**
 * NFC names, no two entries and no two spellings of a folder that a computer holds as one name
 * (`portablePathKey`, as the results compare them), nothing below a file or a link, and one size
 * per chunk.
 */
function normalizeManifest(files: ManifestFile[]): ManifestFile[] {
  const normalized = files.map((file) => ({
    ...file,
    path: file.path.normalize('NFC'),
    sha256: file.sha256.toLowerCase(),
    chunks: file.chunks.map((chunk) => chunk.toLowerCase()),
    ...(file.kind === 'symlink' ? { linkTarget: file.linkTarget.normalize('NFC') } : {}),
  })) as ManifestFile[];
  const names = new Map<string, string>();
  for (const file of normalized) {
    const key = portablePathKey(file.path);
    const named = names.get(key);
    if (named !== undefined) invalid(`${named} and ${file.path} are one name on some computers`);
    names.set(key, file.path);
    if (Buffer.byteLength(file.path) > MAX_PATH_BYTES || file.path.split('/').some((part) => Buffer.byteLength(part) > MAX_NAME_BYTES)) {
      invalid(`The name ${file.path} is too long`);
    }
  }
  const folders = new Map<string, string>();
  for (const file of normalized) {
    const parts = file.path.split('/');
    for (let depth = 1; depth < parts.length; depth++) {
      const folder = parts.slice(0, depth).join('/');
      const key = portablePathKey(folder);
      if (names.has(key)) invalid(`${file.path} is inside another file or link`);
      const spelled = folders.get(key) ?? folder;
      if (spelled !== folder) invalid(`${spelled} and ${folder} are one name on some computers`);
      folders.set(key, folder);
    }
  }
  const sizes = new Map<string, number>();
  for (const file of normalized) {
    file.chunks.forEach((digest, index) => {
      const size = Math.min(CHUNK_BYTES, file.size - index * CHUNK_BYTES);
      if ((sizes.get(digest) ?? size) !== size) invalid(`The chunk ${digest} is named with two sizes`);
      sizes.set(digest, size);
    });
  }
  return normalized;
}

export function createUploads(store: Store, transfers: TransferRegistry, available: AvailableBytes = statfsAvailable) {
  const root = join(store.dataDir, 'uploads');
  const directory = (uploadId: string) => join(root, uploadId);
  const manifests = new Map<string, ManifestFile[]>();
  /** Uploads a commit request of this process is assembling and moving into place. */
  const committing = new Set<string>();
  let reservedBytes = 0;

  function freeBytes(): number {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return Math.max(0, available(root) - RESERVED_BYTES - reservedBytes);
  }

  function manifest(uploadId: string): ManifestFile[] {
    let files = manifests.get(uploadId);
    if (!files) {
      files = JSON.parse(readFileSync(join(directory(uploadId), 'manifest.json'), 'utf8')) as ManifestFile[];
      manifests.set(uploadId, files);
    }
    return files;
  }

  function received(uploadId: string): Set<string> {
    const rows = store.db.prepare('SELECT sha256 FROM upload_chunks WHERE upload_id = ?').all(uploadId) as Array<{ sha256: string }>;
    return new Set(rows.map((row) => row.sha256));
  }

  function missing(uploadId: string): string[] {
    const saved = received(uploadId);
    return [...uploadChunkSizes(manifest(uploadId)).keys()].filter((digest) => !saved.has(digest));
  }

  const chunkPath = (uploadId: string, digest: string) => join(directory(uploadId), 'chunks', digest);
  const savedChunks = (uploadId: string) => store.db.prepare('SELECT sha256, size FROM upload_chunks WHERE upload_id = ?').all(uploadId) as
    Array<{ sha256: string; size: number }>;

  /** Saved chunks whose content was read and matched in this run of the daemon: digests by upload. */
  const readChunks = new Map<string, Set<string>>();
  const chunkRead = (uploadId: string, digest: string) => readChunks.get(uploadId)?.has(digest) === true;
  function markChunkRead(uploadId: string, digest: string): void {
    const digests = readChunks.get(uploadId) ?? new Set<string>();
    digests.add(digest);
    readChunks.set(uploadId, digests);
  }
  /** The reading of an upload's saved chunks in progress; every request of the upload waits for the same one. */
  const readings = new Map<string, Promise<void>>();

  /** A saved chunk is taken again: its file and its record go. */
  function forgetChunk(uploadId: string, digest: string): void {
    rmSync(chunkPath(uploadId, digest), { recursive: true, force: true });
    store.db.prepare('DELETE FROM upload_chunks WHERE upload_id = ? AND sha256 = ?').run(uploadId, digest);
    readChunks.get(uploadId)?.delete(digest);
  }

  /** Whether a saved chunk still has its file at its size; one that lost it is taken again. */
  function chunkIntact(uploadId: string, digest: string, size: number): boolean {
    const stat = lstatSync(chunkPath(uploadId, digest), { throwIfNoEntry: false });
    if (stat?.isFile() && stat.size === size) return true;
    forgetChunk(uploadId, digest);
    return false;
  }

  /**
   * Reads the saved chunks of an upload not yet read in this run, streaming and outside any
   * transaction, so the daemon answers other requests meanwhile; a chunk whose content no longer
   * matches its digest is taken again. A request that arrives during the reading waits for it.
   */
  function readSavedChunks(uploadId: string): Promise<void> {
    let reading = readings.get(uploadId);
    if (reading === undefined) {
      reading = (async () => {
        for (const { sha256, size } of savedChunks(uploadId)) {
          // A commit moves the chunks into the folder it assembles; it checks each file itself.
          if (committing.has(uploadId)) return;
          if (chunkRead(uploadId, sha256)) continue;
          const path = chunkPath(uploadId, sha256);
          const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return null;
            throw error;
          });
          const matches = info?.isFile() === true && info.size === size && (await digestFile(path)) === sha256;
          if (committing.has(uploadId)) return;
          if (matches) markChunkRead(uploadId, sha256);
          else forgetChunk(uploadId, sha256);
        }
      })().finally(() => readings.delete(uploadId));
      readings.set(uploadId, reading);
    }
    return reading;
  }

  /** Waits for the reading of the saved chunks of an open upload of the device, before its request transaction. */
  async function prepareSavedChunks(deviceId: string, uploadId: string | undefined): Promise<void> {
    if (uploadId === undefined) return;
    const row = store.db.prepare('SELECT device_id, state FROM uploads WHERE id = ?').get(uploadId) as Pick<UploadRow, 'device_id' | 'state'> | undefined;
    if (row?.device_id === deviceId && row.state === 'open') await readSavedChunks(uploadId);
  }

  /** Inside the request transaction: each saved chunk still has its file at its size. */
  function checkSavedChunks(uploadId: string): void {
    for (const { sha256, size } of savedChunks(uploadId)) chunkIntact(uploadId, sha256, size);
  }

  function upload(deviceId: string, uploadId: string): UploadRow {
    const row = store.db.prepare('SELECT id, device_id, state, total_bytes FROM uploads WHERE id = ?').get(uploadId) as UploadRow | undefined;
    if (!row || row.device_id !== deviceId) throw new RpcFailure(RpcErrorCode.notFound, 'Upload not found');
    return row;
  }

  /** Records the folder moved into place as the upload's workspace; runs inside a transaction. */
  function recordCommit(uploadId: string): void {
    const insert = store.db.prepare(`INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable, link_target)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    store.db.prepare('DELETE FROM file_manifests WHERE workspace_id = ?').run(uploadId);
    for (const file of manifest(uploadId)) {
      insert.run(uploadId, file.path, file.kind, file.size, file.sha256, file.mtime, file.executable ? 1 : 0,
        file.kind === 'symlink' ? file.linkTarget : null);
    }
    store.db.prepare("UPDATE uploads SET state = 'committed', committed_at = ? WHERE id = ? AND state = 'committing'").run(store.now(), uploadId);
    store.db.prepare('DELETE FROM upload_chunks WHERE upload_id = ?').run(uploadId);
  }

  /** Removes what a recorded upload kept while it was sent. */
  function removeUploadDirectory(uploadId: string): void {
    rmSync(directory(uploadId), { recursive: true, force: true });
    manifests.delete(uploadId);
    readChunks.delete(uploadId);
  }

  /**
   * Puts in order an upload a commit left `committing` when the daemon stopped or the commit
   * failed: a folder already moved into place is recorded; otherwise the upload is open again,
   * without the half-assembled folder, and asks again for every chunk that is no longer on disk.
   */
  function settleCommit(uploadId: string): void {
    const target = workspaceDirectory(store.dataDir, 'upload', uploadId);
    const assembled = join(directory(uploadId), 'assembled');
    if (existsSync(target) && !existsSync(assembled)) {
      store.transaction(() => recordCommit(uploadId));
      removeUploadDirectory(uploadId);
      return;
    }
    rmSync(assembled, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
    // The commit may have failed on a chunk that changed on disk: every chunk is read again.
    readChunks.delete(uploadId);
    const chunks = join(directory(uploadId), 'chunks');
    store.transaction(() => {
      const rows = store.db.prepare('SELECT sha256 FROM upload_chunks WHERE upload_id = ?').all(uploadId) as Array<{ sha256: string }>;
      for (const { sha256 } of rows) {
        if (!existsSync(join(chunks, sha256))) store.db.prepare('DELETE FROM upload_chunks WHERE upload_id = ? AND sha256 = ?').run(uploadId, sha256);
      }
      store.db.prepare("UPDATE uploads SET state = 'open' WHERE id = ? AND state = 'committing'").run(uploadId);
    });
  }

  /**
   * Puts the folder of an upload together in `assembled` by moving its chunks into the files
   * (within one file system): a file of one chunk used once is the chunk renamed, other files
   * take the bytes of their chunks, and a chunk goes once its last use has taken it. Each file is
   * checked against its digest and the length it was declared with. A chunk moved into a folder
   * that is then given up is no longer on disk: `settleCommit` asks the computer for it again.
   */
  async function assembleFolder(uploadId: string): Promise<void> {
    const assembled = join(directory(uploadId), 'assembled');
    const chunks = join(directory(uploadId), 'chunks');
    const files = manifest(uploadId);
    const uses = new Map<string, number>();
    for (const file of files) for (const digest of file.chunks) uses.set(digest, (uses.get(digest) ?? 0) + 1);
    await rm(assembled, { recursive: true, force: true });
    await mkdir(assembled, { mode: 0o770 });
    for (const file of files) {
      const target = join(assembled, file.path);
      await mkdir(dirname(target), { recursive: true, mode: 0o770 });
      if (file.kind === 'symlink') {
        await symlink(file.linkTarget, target);
        continue;
      }
      const [only] = file.chunks;
      if (file.chunks.length === 1 && uses.get(only) === 1) {
        // The chunk file is read again: it may have changed on disk since its digest was checked.
        if (only !== file.sha256) invalid(`The content of ${file.path} does not match its digest`);
        if ((await stat(join(chunks, only))).size !== file.size) retryable(`The content of ${file.path} does not have its length`);
        if ((await digestFile(join(chunks, only))) !== file.sha256) retryable(`The content of ${file.path} does not match its digest`);
        await rename(join(chunks, only), target);
      } else {
        const hash = createHash('sha256');
        let written = 0;
        const handle = await open(target, 'wx', 0o600);
        try {
          for (const digest of file.chunks) {
            const bytes = await readFile(join(chunks, digest));
            hash.update(bytes);
            await handle.writeFile(bytes);
            written += bytes.length;
            const left = uses.get(digest)! - 1;
            uses.set(digest, left);
            if (left === 0) await unlink(join(chunks, digest));
          }
          await handle.sync();
        } finally {
          await handle.close();
        }
        if (written !== file.size) retryable(`The content of ${file.path} does not have its length`);
        if (hash.digest('hex') !== file.sha256) retryable(`The content of ${file.path} does not match its digest`);
      }
      await chmod(target, file.executable ? 0o770 : 0o660);
      await utimes(target, file.mtime / 1000, file.mtime / 1000);
    }
  }

  // At the start: commits a stopped daemon left halfway, and upload folders kept past their record.
  for (const { id } of store.db.prepare("SELECT id FROM uploads WHERE state = 'committing'").all() as Array<{ id: string }>) settleCommit(id);
  if (existsSync(root)) {
    for (const name of readdirSync(root)) {
      const row = store.db.prepare('SELECT state FROM uploads WHERE id = ?').get(name) as { state: UploadRow['state'] } | undefined;
      if (!row || row.state === 'committed') removeUploadDirectory(name);
    }
  }

  const UNFINISHED = "(state IN ('open', 'committing') OR (state = 'committed' AND target_id IS NULL))";

  function touch(uploadId: string): void {
    store.db.prepare('UPDATE uploads SET last_active_at = ? WHERE id = ?').run(store.now(), uploadId);
  }

  /**
   * Removes the unfinished uploads no one has touched for `UPLOAD_IDLE_MS`: the upload folder,
   * a folder committed for no task and its manifest, the records and what is kept in memory.
   */
  function removeIdleUploads(): void {
    const idle = store.db.prepare(`SELECT id FROM uploads WHERE ${UNFINISHED} AND last_active_at <= ?`)
      .all(store.now() - UPLOAD_IDLE_MS) as Array<{ id: string }>;
    for (const { id } of idle) {
      if (committing.has(id)) continue;
      removeUploadDirectory(id);
      rmSync(workspaceDirectory(store.dataDir, 'upload', id), { recursive: true, force: true });
      store.transaction(() => {
        store.db.prepare('DELETE FROM upload_chunks WHERE upload_id = ?').run(id);
        store.db.prepare('DELETE FROM file_manifests WHERE workspace_id = ?').run(id);
        store.db.prepare('DELETE FROM uploads WHERE id = ?').run(id);
      });
    }
  }
  removeIdleUploads();
  const idleSweep = setInterval(removeIdleUploads, IDLE_SWEEP_MS);
  idleSweep.unref();

  /** Moves a confirmed chunk out of staging and records it. */
  function keepChunk(uploadId: string, digest: string, size: number, stagedPath: string): void {
    const chunks = join(directory(uploadId), 'chunks');
    mkdirSync(chunks, { recursive: true, mode: 0o700 });
    renameSync(stagedPath, join(chunks, digest));
    store.db.prepare('INSERT OR IGNORE INTO upload_chunks (upload_id, sha256, size, received_at) VALUES (?, ?, ?, ?)')
      .run(uploadId, digest, size, store.now());
    // The transfer checked its digest as it arrived.
    markChunkRead(uploadId, digest);
    touch(uploadId);
  }

  return {
    /** Ends the hourly look for idle uploads; the link services that served them have stopped. */
    stop(): void {
      clearInterval(idleSweep);
    },

    /**
     * Before the transaction of a begin or a put: the saved chunks of the open upload it names are
     * read (`readSavedChunks`), so the transaction only checks their sizes.
     */
    prepareBegin(deviceId: string, params: BeginParams): Promise<void> {
      const existing = store.db.prepare('SELECT id, device_id, state FROM uploads WHERE client_request_id = ?')
        .get(params.clientRequestId) as UploadRow | undefined;
      if (existing === undefined || existing.device_id !== deviceId) return Promise.resolve();
      // A commit that failed opens the upload again first, so its chunks are read before the transaction.
      if (existing.state === 'committing' && !committing.has(existing.id)) settleCommit(existing.id);
      return prepareSavedChunks(deviceId, existing.id);
    },

    preparePut(deviceId: string, params: PutParams): Promise<void> {
      return prepareSavedChunks(deviceId, params.uploadId);
    },

    /** What the computer shows before sending; nothing is recorded (tech plan §11.1). */
    estimate(deviceId: string, params: EstimateParams): EstimateResult {
      return {
        freeBytes: freeBytes(), capacityKind: 'disk',
        ...(params.speedTest ? { speedTest: { transferId: transfers.offerSpeedTest(deviceId), kind: 'upload' as const, offset: 0 } } : {}),
      };
    },

    /**
     * Starts an upload, or tells what an upload begun with the same request still needs. A
     * folder that does not fit in the free space is answered with `noSpace`, and nothing of a
     * new one is kept (`uploadSpaceNeeded`).
     */
    begin(deviceId: string, params: BeginParams): BeginResult {
      removeIdleUploads();
      const existing = store.db.prepare('SELECT id, device_id, state, total_bytes FROM uploads WHERE client_request_id = ?')
        .get(params.clientRequestId) as UploadRow | undefined;
      if (existing) {
        if (existing.device_id !== deviceId) throw new RpcFailure(RpcErrorCode.requestConflict, 'This clientRequestId belongs to another upload');
        // A commit that failed: the upload opens again and asks for what it lost.
        if (existing.state === 'committing' && !committing.has(existing.id)) settleCommit(existing.id);
        const { state } = upload(deviceId, existing.id);
        touch(existing.id);
        if (state === 'open') checkSavedChunks(existing.id);
        const free = freeBytes();
        if (state !== 'open') return { uploadId: existing.id, missing: [], freeBytes: free, capacityKind: 'disk' };
        const neededBytes = uploadSpaceNeeded(manifest(existing.id), received(existing.id));
        if (neededBytes > free) return { noSpace: true, neededBytes, freeBytes: free, capacityKind: 'disk' };
        return { uploadId: existing.id, missing: missing(existing.id), freeBytes: free, capacityKind: 'disk' };
      }
      const files = normalizeManifest(params.files);
      const free = freeBytes();
      const neededBytes = uploadSpaceNeeded(files, new Set());
      if (neededBytes > free) return { noSpace: true, neededBytes, freeBytes: free, capacityKind: 'disk' };
      const { count } = store.db.prepare(`SELECT COUNT(*) AS count FROM uploads WHERE device_id = ? AND ${UNFINISHED}`).get(deviceId) as { count: number };
      if (count >= MAX_UNFINISHED_UPLOADS) retryable(`A computer keeps at most ${MAX_UNFINISHED_UPLOADS} unfinished uploads`);
      const uploadId = randomUUID();
      mkdirSync(directory(uploadId), { recursive: true, mode: 0o700 });
      writeFileSync(join(directory(uploadId), 'manifest.json'), JSON.stringify(files), { mode: 0o600 });
      manifests.set(uploadId, files);
      const total = files.reduce((sum, file) => sum + (file.kind === 'file' ? file.size : 0), 0);
      store.db.prepare(`INSERT INTO uploads (id, client_request_id, device_id, purpose, target_id, state, total_bytes, created_at, last_active_at)
        VALUES (?, ?, ?, 'task', NULL, 'open', ?, ?, ?)`).run(uploadId, params.clientRequestId, deviceId, total, store.now(), store.now());
      return { uploadId, missing: missing(uploadId), freeBytes: free, capacityKind: 'disk' };
    },

    put(deviceId: string, params: PutParams): Transfer {
      const row = upload(deviceId, params.uploadId);
      if (row.state === 'committing') retryable('The upload is no longer open');
      if (row.state !== 'open') invalid('The upload is no longer open');
      const digest = params.chunkSha256.toLowerCase();
      const size = uploadChunkSizes(manifest(row.id)).get(digest);
      if (size === undefined) invalid('The chunk is not part of the upload');
      if (received(row.id).has(digest) && chunkIntact(row.id, digest, size)) throw new RetryableRpcFailure(RpcErrorCode.alreadyHandled, 'The chunk is already saved');
      if (size > freeBytes()) retryable('Not enough space on the server');
      touch(row.id);
      const transferId = transfers.offerUpload(deviceId, join(directory(row.id), 'staging'), { path: digest, sha256: digest, size },
        params.clientRequestId, (stagedPath) => keepChunk(row.id, digest, size, stagedPath));
      return { transferId, kind: 'upload', offset: transfers.uploadOffset(transferId) };
    },

    /**
     * The first half of a commit, before the request transaction: the upload becomes
     * `committing`, its folder is assembled from the chunks (each whole file checked) and moved
     * into place. `commit` records it. An upload a failed or stopped commit left `committing` is
     * put in order first (`settleCommit`).
     */
    async assemble(deviceId: string, uploadId: string): Promise<{ moved: boolean }> {
      let row = upload(deviceId, uploadId);
      if (row.state === 'committing') {
        if (committing.has(uploadId)) retryable('The upload is being committed');
        settleCommit(uploadId);
        row = upload(deviceId, uploadId);
      }
      if (row.state === 'committed') return { moved: false };
      if (row.state !== 'open') invalid('The upload is no longer open');
      const absent = missing(uploadId);
      if (absent.length > 0) retryable(`${absent.length} chunks have not arrived`);
      const neededBytes = uploadSpaceNeeded(manifest(uploadId), received(uploadId));
      if (neededBytes > freeBytes()) retryable('Not enough space on the server');
      committing.add(uploadId);
      reservedBytes += neededBytes;
      try {
        touch(uploadId);
        store.db.prepare("UPDATE uploads SET state = 'committing' WHERE id = ? AND state = 'open'").run(uploadId);
        await assembleFolder(uploadId);
        const target = workspaceDirectory(store.dataDir, 'upload', uploadId);
        rmSync(target, { recursive: true, force: true });
        mkdirSync(dirname(target), { recursive: true, mode: 0o750 });
        renameSync(join(directory(uploadId), 'assembled'), target);
      } finally {
        reservedBytes -= neededBytes;
        committing.delete(uploadId);
      }
      return { moved: true };
    },

    /**
     * Records the folder `assemble` moved into place, inside the request transaction. The upload
     * folder goes once the reply is written, after the record is saved.
     */
    commit(uploadId: string, assembled: { moved: boolean }, afterReply: (work: () => void) => void) {
      if (assembled.moved) {
        recordCommit(uploadId);
        afterReply(() => removeUploadDirectory(uploadId));
      }
      return { workspaceId: uploadId };
    },
  };
}

export type Uploads = ReturnType<typeof createUploads>;

export function registerUploadMethods(router: MethodRouter, uploads: Uploads): void {
  router.register('uploads.estimate', (params, context) => uploads.estimate(context.device.deviceId, params));
  router.registerPrepared('uploads.begin', (params, context) => uploads.prepareBegin(context.device.deviceId, params),
    (params, context) => uploads.begin(context.device.deviceId, params));
  router.registerPrepared('uploads.put', (params, context) => uploads.preparePut(context.device.deviceId, params),
    (params, context) => uploads.put(context.device.deviceId, params));
  router.registerPrepared('uploads.commit',
    (params, context) => uploads.assemble(context.device.deviceId, params.uploadId),
    (params, context, assembled) => uploads.commit(params.uploadId, assembled, context.afterReply));
}
