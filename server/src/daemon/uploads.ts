import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, rename, rm, stat, symlink, unlink, utimes } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { manifestDigestSource, methods, portablePathKey, RpcErrorCode, UPLOAD_CHUNK_BYTES, uploadChunkSizes, uploadSpaceNeeded } from '@abu/protocol';
import type { z } from 'zod';
import { CLOUD_ATTACHMENT_DIR } from '@/core/cloud/attachments';
import { isReservedEnvironmentId, type Workspace } from '../env/driver';
import type { MethodRouter } from '../link/session';
import { backupBusy } from '../backup/operation';
import { IDEMPOTENCY_TTL_MS } from '../link/idempotency';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import type { TransferRegistry } from '../link/transfers';
import type { Store } from '../store/store';
import { inFolder } from './heldFolder';
import { requireNotRevoked } from './inputs';
import { leavingMessageFiles, recordMessageFiles, releaseMessageFiles, removeMessageFiles } from './messageFiles';
import { digestFile } from './results';
import { attachmentGroup, cloudConversationWorkspace, GIVEN_UP_UPLOAD, spelledAsIs, workspaceDirectory, type ConversationWorkspace } from './workspaces';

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
  target_id: string | null;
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

/** The one message folder every file of an upload into a conversation goes to (`.abu-attachments/<group>/<name>`). */
function attachmentGroupOf(files: ManifestFile[]): string {
  if (files.length === 0) invalid('An upload into a conversation holds at least one file');
  const groups = new Set(files.map((file) => {
    if (file.kind !== 'file') invalid('Only regular files can be attached');
    return attachmentGroup(file.path);
  }));
  if (groups.size !== 1) invalid('Attachments in one upload must share one message folder');
  return [...groups][0];
}

/** The folder of the cloud conversation an upload goes into; a cloud folder takes files by `cloudFolders.files.put`. */
function targetWorkspace(store: Store, conversationId: string): ConversationWorkspace {
  const workspace = cloudConversationWorkspace(store, conversationId);
  if (!workspace) throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
  if (workspace.kind === 'cloudFolder') invalid('Use cloudFolders.files.put for a cloud folder conversation');
  return workspace;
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
    if (named !== undefined) throw new RpcFailure(RpcErrorCode.nameTakenBySpelling, `${named} and ${file.path} are one name on some computers`);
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
      if (spelled !== folder) throw new RpcFailure(RpcErrorCode.nameTakenBySpelling, `${spelled} and ${folder} are one name on some computers`);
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

/**
 * Whether the commit of the attachment upload `uploadId` moved its message folder `group` into the
 * conversation folder `root`. The message folder leaves `assembled` for the workspace in one
 * rename, and `.abu-attachments` stays behind it; a message folder of another upload found in the
 * workspace is no sign of this one.
 */
function attachmentsMoved(dataDir: string, uploadId: string, root: string, group: string): boolean {
  const assembled = join(dataDir, 'uploads', uploadId, 'assembled');
  return existsSync(join(assembled, CLOUD_ATTACHMENT_DIR)) && !existsSync(join(assembled, CLOUD_ATTACHMENT_DIR, group))
    && inFolder(root, [CLOUD_ATTACHMENT_DIR], () => lstatSync(group, { throwIfNoEntry: false })?.isDirectory() === true,
      { unavailable: () => false });
}

/**
 * Takes the unfinished uploads out of a backup's copy `copy` of the database, taken a moment ago
 * from `store`. Their manifests and chunks are kept in `uploads/`, which no backup holds, so a
 * restored server would find their records without their files; the computer begins them again.
 * A commit under way may move its folder into place after the copy, before the backup reads the
 * task folders: the paths of those folders, relative to the data directory, are returned for the
 * backup to leave out. A message folder already in the conversation that the commit did not move
 * there belongs to another upload, and the commit cannot move its own onto it: it stays.
 */
export function leaveOutUnfinishedUploads(store: Store, copy: DatabaseSync): string[] {
  const unfinished = copy.prepare("SELECT id, target_id, state FROM uploads WHERE state IN ('open', 'committing')").all() as
    Array<{ id: string; target_id: string | null; state: 'open' | 'committing' }>;
  const moving: string[] = [];
  const memberPath = (path: string) => relative(store.dataDir, path).split(sep).join('/');
  for (const { id, target_id: conversationId } of unfinished.filter((row) => row.state === 'committing')) {
    if (conversationId === null) {
      moving.push(memberPath(workspaceDirectory(store.dataDir, 'upload', id)));
      continue;
    }
    const conversation = copy.prepare('SELECT workspace_kind, workspace_id FROM conversations WHERE id = ?').get(conversationId) as
      { workspace_kind: Workspace['kind'] | null; workspace_id: string | null } | undefined;
    // The commit of an upload into a conversation that is gone moves nothing.
    if (!conversation) continue;
    const files = JSON.parse(readFileSync(join(store.dataDir, 'uploads', id, 'manifest.json'), 'utf8')) as ManifestFile[];
    const root = workspaceDirectory(store.dataDir, conversation.workspace_kind ?? 'empty', conversation.workspace_id ?? conversationId);
    const group = attachmentGroupOf(files);
    const inPlace = inFolder(root, [CLOUD_ATTACHMENT_DIR], () => lstatSync(group, { throwIfNoEntry: false }) !== undefined,
      { unavailable: () => false });
    if (!inPlace || attachmentsMoved(store.dataDir, id, root, group)) moving.push(memberPath(join(root, CLOUD_ATTACHMENT_DIR, group)));
  }
  const remove = copy.prepare('DELETE FROM uploads WHERE id = ?');
  const chunks = copy.prepare('DELETE FROM upload_chunks WHERE upload_id = ?');
  for (const { id } of unfinished) {
    chunks.run(id);
    remove.run(id);
  }
  return moving;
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

  /** The computer's upload; one it gave up is gone for it, also while a backup keeps its files. */
  function upload(deviceId: string, uploadId: string): UploadRow {
    const row = store.db.prepare(`SELECT id, device_id, target_id, state, total_bytes FROM uploads WHERE id = ? AND NOT ${GIVEN_UP_UPLOAD}`)
      .get(uploadId) as UploadRow | undefined;
    if (!row || row.device_id !== deviceId) throw new RpcFailure(RpcErrorCode.notFound, 'Upload not found');
    return row;
  }

  /**
   * The conversation an upload goes into, named when it began (`uploads.begin` with
   * `conversationId`); `null` for the folder of a new task. Read only while the upload is not yet
   * committed: `tasks.create` and a handoff name the task of a committed upload in the same column.
   */
  function targetConversation(uploadId: string): string | null {
    return (store.db.prepare('SELECT target_id FROM uploads WHERE id = ?').get(uploadId) as { target_id: string | null }).target_id;
  }

  /**
   * Records the folder moved into place as the upload's workspace; runs inside a transaction.
   * Attachments of a conversation are added to its workspace's manifest: their message folder was
   * not in the workspace when they were moved there (`assemble`), so a row they replace names a
   * file that is no longer on disk.
   */
  function recordCommit(uploadId: string): void {
    const conversationId = targetConversation(uploadId);
    const workspaceId = conversationId === null ? uploadId : targetWorkspace(store, conversationId).id;
    const insert = store.db.prepare(`INSERT OR REPLACE INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable, link_target)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    if (conversationId === null) store.db.prepare('DELETE FROM file_manifests WHERE workspace_id = ?').run(uploadId);
    // The message folder waits for the `tasks.send` that names it (`removeUnsentMessages`).
    else recordMessageFiles(store, conversationId, attachmentGroupOf(manifest(uploadId)), uploadId);
    for (const file of manifest(uploadId)) {
      insert.run(workspaceId, file.path, file.kind, file.size, file.sha256, file.mtime, file.executable ? 1 : 0,
        file.kind === 'symlink' ? file.linkTarget : null);
    }
    store.db.prepare("UPDATE uploads SET state = 'committed', committed_at = ? WHERE id = ? AND state = 'committing'").run(store.now(), uploadId);
    store.db.prepare('DELETE FROM upload_chunks WHERE upload_id = ?').run(uploadId);
  }

  /**
   * Moves the assembled message folder of an upload into `.abu-attachments/` of its conversation's
   * workspace, held against links (`inFolder`). The conversation is read again after the folder
   * was assembled, in the same synchronous step as the move, so a conversation deleted meanwhile
   * is answered `notFound` and gets no file. A message folder that is already there, in any
   * spelling, is kept. The files count in the conversation's storage from here on: `storageUsage`
   * measures its whole workspace.
   */
  function moveAttachments(uploadId: string, conversationId: string): void {
    const group = attachmentGroupOf(manifest(uploadId));
    const path = `${CLOUD_ATTACHMENT_DIR}/${group}`;
    const workspace = targetWorkspace(store, conversationId);
    const assembled = join(directory(uploadId), 'assembled', CLOUD_ATTACHMENT_DIR, group);
    inFolder(workspace.root, [CLOUD_ATTACHMENT_DIR], () => {
      spelledAsIs(readdirSync('.'), group, path);
      if (lstatSync(group, { throwIfNoEntry: false })) invalid(`${path} already exists`);
      renameSync(assembled, group);
    }, { create: true, entering: (name) => spelledAsIs(readdirSync('.'), name, path) });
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
    const conversationId = targetConversation(uploadId);
    const assembled = join(directory(uploadId), 'assembled');
    if (conversationId === null) {
      const target = workspaceDirectory(store.dataDir, 'upload', uploadId);
      if (existsSync(target) && !existsSync(assembled)) {
        store.transaction(() => recordCommit(uploadId));
        removeUploadDirectory(uploadId);
        return;
      }
      rmSync(assembled, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    } else {
      const workspace = cloudConversationWorkspace(store, conversationId);
      if (workspace !== undefined && attachmentsMoved(store.dataDir, uploadId, workspace.root, attachmentGroupOf(manifest(uploadId)))) {
        store.transaction(() => recordCommit(uploadId));
        removeUploadDirectory(uploadId);
        return;
      }
      rmSync(assembled, { recursive: true, force: true });
    }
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

  function recordAbortedBegin(deviceId: string, beginRequestId: string): void {
    store.db.prepare('INSERT OR IGNORE INTO aborted_uploads (device_id, request_id, aborted_at) VALUES (?, ?, ?)')
      .run(deviceId, beginRequestId, store.now());
  }

  function isAbortedBegin(deviceId: string, beginRequestId: string): boolean {
    return store.db.prepare(`SELECT 1 FROM aborted_uploads WHERE device_id = ? AND request_id = ? AND aborted_at > ?
      UNION ALL SELECT 1 FROM released_uploads WHERE device_id = ? AND begin_request_id = ?`)
      .get(deviceId, beginRequestId, store.now() - IDEMPOTENCY_TTL_MS, deviceId, beginRequestId) !== undefined;
  }

  /**
   * Removes an unfinished upload: the upload folder, a folder committed for no task and its
   * manifest, the records and what is kept in memory. Its place among the computer's unfinished
   * uploads is free again. The answers its requests got go with it: a `uploads.begin`, `put` or
   * `commit` sent again finds the upload gone. The answer of `uploads.abort` stays.
   */
  function discardUpload(uploadId: string, targetId: string | null): void {
    transfers.cancelUploadsIn(join(directory(uploadId), 'staging'));
    removeUploadDirectory(uploadId);
    if (targetId === null) rmSync(workspaceDirectory(store.dataDir, 'upload', uploadId), { recursive: true, force: true });
    store.transaction(() => {
      store.db.prepare('DELETE FROM upload_chunks WHERE upload_id = ?').run(uploadId);
      if (targetId === null) store.db.prepare('DELETE FROM file_manifests WHERE workspace_id = ?').run(uploadId);
      store.db.prepare('DELETE FROM uploads WHERE id = ?').run(uploadId);
      forgetAnswers(uploadId);
    });
  }

  function forgetAnswers(uploadId: string): void {
    store.db.prepare(`DELETE FROM request_results WHERE upload_id = ? AND method IN ('uploads.begin', 'uploads.put', 'uploads.commit')
      AND json_type(result, '$.result') IS NOT NULL`).run(uploadId);
  }

  /**
   * Removes the unfinished uploads no one has touched for `UPLOAD_IDLE_MS`, those the computer
   * gave up while a backup ran, and the unfinished uploads into a conversation that is deleted or
   * no longer in the cloud: their files have nowhere to go.
   */
  function removeIdleUploads(): void {
    const idle = store.db.prepare(`SELECT id, target_id FROM uploads WHERE ${UNFINISHED} AND (last_active_at <= ? OR ${GIVEN_UP_UPLOAD} OR (target_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = target_id AND c.location = 'cloud' AND c.deleted_at IS NULL)))`)
      .all(store.now() - UPLOAD_IDLE_MS) as Array<{ id: string; target_id: string | null }>;
    for (const { id, target_id } of idle) {
      if (!committing.has(id)) discardUpload(id, target_id);
    }
  }

  /**
   * Removes the message folders that no message named for `UPLOAD_IDLE_MS` (the person never sent
   * it), and those given up while a backup ran (`releaseMessageFiles`).
   */
  function removeUnsentMessages(): void {
    const unsent = store.db.prepare('SELECT conversation_id, message_id FROM attachment_messages WHERE sent_at IS NULL AND committed_at <= ?')
      .all(store.now() - UPLOAD_IDLE_MS) as Array<{ conversation_id: string; message_id: string }>;
    for (const { conversation_id, message_id } of unsent) removeMessageFiles(store, conversation_id, message_id);
  }

  // Both remove files a backup in progress may still read after its copy of the database named
  // them, so they wait for the next sweep after it.
  function sweep(): void {
    if (backupBusy(store)) return;
    removeIdleUploads();
    removeUnsentMessages();
  }
  sweep();
  const idleSweep = setInterval(sweep, IDLE_SWEEP_MS);
  idleSweep.unref();

  /** Moves a confirmed chunk out of staging and records it; refused once its upload is no longer open. */
  function keepChunk(uploadId: string, digest: string, size: number, stagedPath: string): void {
    const row = store.db.prepare(`SELECT state FROM uploads WHERE id = ? AND NOT ${GIVEN_UP_UPLOAD}`).get(uploadId) as Pick<UploadRow, 'state'> | undefined;
    if (row?.state !== 'open') throw new RpcFailure(RpcErrorCode.notFound, 'Upload not found');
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

    /** What new files may take of the disk. */
    freeBytes,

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
      sweep();
      if (isAbortedBegin(deviceId, params.clientRequestId)) {
        throw new RpcFailure(RpcErrorCode.alreadyHandled, 'This upload was already aborted');
      }
      const existing = store.db.prepare('SELECT id, device_id, target_id, state, total_bytes FROM uploads WHERE client_request_id = ?')
        .get(params.clientRequestId) as UploadRow | undefined;
      if (existing) {
        // A new task's upload gets its task in `target_id` once `tasks.create` takes it, and is still begun without one.
        if (existing.device_id !== deviceId || (params.conversationId !== undefined && existing.target_id !== params.conversationId)) {
          throw new RpcFailure(RpcErrorCode.requestConflict, 'This clientRequestId belongs to another upload');
        }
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
      if (params.conversationId !== undefined) {
        targetWorkspace(store, params.conversationId);
        attachmentGroupOf(files);
      }
      const free = freeBytes();
      const neededBytes = uploadSpaceNeeded(files, new Set());
      if (neededBytes > free) return { noSpace: true, neededBytes, freeBytes: free, capacityKind: 'disk' };
      // An upload given up while a backup runs keeps its files until the sweep after it, and no place.
      const { count } = store.db.prepare(`SELECT COUNT(*) AS count FROM uploads WHERE device_id = ? AND ${UNFINISHED} AND NOT ${GIVEN_UP_UPLOAD}`)
        .get(deviceId) as { count: number };
      if (count >= MAX_UNFINISHED_UPLOADS) {
        throw new RetryableRpcFailure(RpcErrorCode.tooManyUploads, `A computer keeps at most ${MAX_UNFINISHED_UPLOADS} unfinished uploads`);
      }
      const uploadId = randomUUID();
      mkdirSync(directory(uploadId), { recursive: true, mode: 0o700 });
      writeFileSync(join(directory(uploadId), 'manifest.json'), JSON.stringify(files), { mode: 0o600 });
      manifests.set(uploadId, files);
      const total = files.reduce((sum, file) => sum + (file.kind === 'file' ? file.size : 0), 0);
      const digest = createHash('sha256').update(manifestDigestSource(files)).digest('hex');
      store.db.prepare(`INSERT INTO uploads (id, client_request_id, device_id, purpose, target_id, state, total_bytes, created_at, last_active_at, manifest_digest)
        VALUES (?, ?, ?, 'task', ?, 'open', ?, ?, ?, ?)`)
        .run(uploadId, params.clientRequestId, deviceId, params.conversationId ?? null, total, store.now(), store.now(), digest);
      return { uploadId, missing: missing(uploadId), freeBytes: free, capacityKind: 'disk' };
    },

    /**
     * The computer gives up an upload it began (`uploads.abort`): an upload not committed yet, or
     * a folder committed for no task, is given up for good (`abandoned_uploads`) and removed
     * (`discardUpload`). Attachments committed into a conversation and a folder a task took stay
     * and stay usable. An upload that is not here is given up as well, so the data a restore or
     * an undo puts in place does not bring it back; one a commit of this process is assembling is
     * answered after it. While a backup or a restore runs, the upload is given up at once and its
     * files go with the sweep after it.
     */
    abort(deviceId: string, uploadId: string): { ok: true } {
      let row = store.db.prepare('SELECT id, client_request_id, device_id, target_id, state, total_bytes FROM uploads WHERE id = ?')
        .get(uploadId) as (UploadRow & { client_request_id: string }) | undefined;
      if (row?.state === 'committing' && row.device_id === deviceId) {
        if (committing.has(uploadId)) retryable('The upload is being committed');
        settleCommit(uploadId);
        row = store.db.prepare('SELECT id, client_request_id, device_id, target_id, state, total_bytes FROM uploads WHERE id = ?')
          .get(uploadId) as (UploadRow & { client_request_id: string }) | undefined;
      }
      if (row?.device_id === deviceId && row.state === 'committed' && row.target_id !== null) return { ok: true };
      store.db.prepare('INSERT OR IGNORE INTO abandoned_uploads (device_id, upload_id, abandoned_at) VALUES (?, ?, ?)')
        .run(deviceId, uploadId, store.now());
      if (!row || row.device_id !== deviceId) return { ok: true };
      if (row.state === 'open' || (row.state === 'committed' && row.target_id === null)) {
        recordAbortedBegin(deviceId, row.client_request_id);
        transfers.cancelUploadsIn(join(directory(uploadId), 'staging'));
        // A backup's copy of the database may already name the folder: the sweep after the backup removes it.
        if (!backupBusy(store)) discardUpload(uploadId, row.target_id);
      }
      return { ok: true };
    },

    /**
     * `abort` for an upload the computer knows by the `clientRequestId` of its `uploads.begin`
     * alone, whose answer never arrived: the upload that request began, when it is here, is given
     * up as `abort` gives it up. The aborted `beginRequestId` is kept for a day for this device so
     * out-of-order or replayed `uploads.begin` calls create no upload.
     */
    abortBegun(deviceId: string, beginRequestId: string): { ok: true } {
      const row = store.db.prepare('SELECT id, device_id FROM uploads WHERE client_request_id = ?')
        .get(beginRequestId) as { id: string; device_id: string } | undefined;
      if (row && row.device_id === deviceId) this.abort(deviceId, row.id);
      recordAbortedBegin(deviceId, beginRequestId);
      return { ok: true };
    },

    /**
     * `uploads.release`: the computer uses nothing of the upload it began with `beginRequestId`, for
     * good, whether or not that request arrived. A folder a task took, and the files of a message
     * that was sent, stay (`taken`); during a commit nothing changes (`busy`).
     */
    release(deviceId: string, beginRequestId: string): { state: 'released' | 'taken' | 'busy' } {
      const begun = () => store.db.prepare('SELECT id, target_id, state FROM uploads WHERE client_request_id = ? AND device_id = ?')
        .get(beginRequestId, deviceId) as Pick<UploadRow, 'id' | 'target_id' | 'state'> | undefined;
      let row = begun();
      if (row?.state === 'committing') {
        if (committing.has(row.id)) return { state: 'busy' };
        settleCommit(row.id);
        row = begun();
      }
      const unsent = row?.state === 'committed' && row.target_id !== null
        ? store.db.prepare('SELECT message_id FROM attachment_messages WHERE upload_id = ? AND sent_at IS NULL').get(row.id) : undefined;
      if (row?.state === 'committed' && row.target_id !== null && !unsent) return { state: 'taken' };
      store.transaction(() => {
        store.db.prepare('INSERT OR IGNORE INTO released_uploads (device_id, begin_request_id, released_at) VALUES (?, ?, ?)')
          .run(deviceId, beginRequestId, store.now());
        if (!row) return;
        if (unsent) releaseMessageFiles(store, row.target_id!, String(unsent.message_id));
        forgetAnswers(row.id);
        transfers.cancelUploadsIn(join(directory(row.id), 'staging'));
        // A backup's copy of the database may already name the folder: the sweep after the backup removes it.
        if (!backupBusy(store)) discardUpload(row.id, row.target_id);
      });
      return { state: 'released' };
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
    async assemble(deviceId: string, uploadId: string, afterTransaction?: (work: () => void) => void): Promise<{ moved: boolean; managed: boolean }> {
      let row = upload(deviceId, uploadId);
      if (row.state === 'committing') {
        if (committing.has(uploadId)) retryable('The upload is being committed');
        settleCommit(uploadId);
        row = upload(deviceId, uploadId);
      }
      if (row.state === 'committed') return { moved: false, managed: false };
      if (row.state !== 'open') invalid('The upload is no longer open');
      const absent = missing(uploadId);
      if (absent.length > 0) retryable(`${absent.length} chunks have not arrived`);
      const conversationId = targetConversation(uploadId);
      if (conversationId !== null) {
        targetWorkspace(store, conversationId);
        const messageId = attachmentGroupOf(manifest(uploadId));
        requireNotRevoked(store, deviceId, conversationId, messageId);
        if (leavingMessageFiles(store, conversationId, messageId)) retryable('The files the message had before are being removed');
      }
      const neededBytes = uploadSpaceNeeded(manifest(uploadId), received(uploadId));
      if (neededBytes > freeBytes()) retryable('Not enough space on the server');
      committing.add(uploadId);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        committing.delete(uploadId);
      };
      const managed = afterTransaction !== undefined;
      if (managed) afterTransaction(release);
      reservedBytes += neededBytes;
      try {
        touch(uploadId);
        store.db.prepare("UPDATE uploads SET state = 'committing' WHERE id = ? AND state = 'open'").run(uploadId);
        await assembleFolder(uploadId);
        if (conversationId !== null) {
          moveAttachments(uploadId, conversationId);
          return { moved: true, managed };
        }
        const target = workspaceDirectory(store.dataDir, 'upload', uploadId);
        rmSync(target, { recursive: true, force: true });
        mkdirSync(dirname(target), { recursive: true, mode: 0o750 });
        renameSync(join(directory(uploadId), 'assembled'), target);
      } catch (error) {
        release();
        throw error;
      } finally {
        reservedBytes -= neededBytes;
      }
      return { moved: true, managed };
    },

    /**
     * Records the folder `assemble` moved into place, inside the request transaction. The upload
     * folder goes once the reply is written, after the record is saved.
     */
    commit(uploadId: string, assembled: { moved: boolean; managed?: boolean }, afterReply: (work: () => void) => void) {
      try {
        if (assembled.moved) {
          recordCommit(uploadId);
          afterReply(() => removeUploadDirectory(uploadId));
        }
        return { workspaceId: uploadId };
      } finally {
        if (assembled.moved && !assembled.managed) committing.delete(uploadId);
      }
    },
  };
}

export type Uploads = ReturnType<typeof createUploads>;

export function registerUploadMethods(router: MethodRouter, uploads: Uploads): void {
  // No upload has an id in a namespace of environments that belong to no conversation.
  const named = (params: { uploadId: string } | { beginRequestId: string }) => {
    if ('uploadId' in params && isReservedEnvironmentId(params.uploadId)) invalid('Invalid upload id');
  };
  router.guard('uploads.put', named);
  router.guard('uploads.commit', named);
  router.guard('uploads.abort', named);
  router.register('uploads.estimate', (params, context) => uploads.estimate(context.device.deviceId, params));
  router.registerPrepared('uploads.begin', (params, context) => uploads.prepareBegin(context.device.deviceId, params),
    (params, context) => uploads.begin(context.device.deviceId, params));
  router.registerPrepared('uploads.put', (params, context) => uploads.preparePut(context.device.deviceId, params),
    (params, context) => uploads.put(context.device.deviceId, params));
  router.register('uploads.abort', (params, context) => ('uploadId' in params
    ? uploads.abort(context.device.deviceId, params.uploadId)
    : uploads.abortBegun(context.device.deviceId, params.beginRequestId)));
  router.register('uploads.release', ({ beginRequestId }, context) => uploads.release(context.device.deviceId, beginRequestId));
  router.registerPrepared('uploads.commit',
    (params, context) => uploads.assemble(context.device.deviceId, params.uploadId, context.afterTransaction),
    (params, context, assembled) => uploads.commit(params.uploadId, assembled, context.afterReply));
}
