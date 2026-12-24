import { randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, fchmodSync, fstatSync, futimesSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, unlinkSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { methods, RpcErrorCode } from '@abu/protocol';
import type { z } from 'zod';
import { backupBusy } from '../backup/operation';
import { environmentId } from '../env/driver';
import { grantTaskFolder } from '../env/taskFolders';
import type { MethodRouter } from '../link/session';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import type { TransferRegistry } from '../link/transfers';
import type { Store } from '../store/store';
import { inFolder } from './heldFolder';
import { isDeleted } from './conversationNow';
import { requireNotRevoked } from './inputs';
import { leavingMessageFiles, recordMessageFiles } from './messageFiles';
import { heldEntries, offerFolderFile, readInFolder } from './results';
import { cleanupWithRetry } from './storage';
import { attachmentGroup, cloudConversationWorkspace, nameKey, namesInside, spelledAsIs, workspaceDirectory } from './workspaces';

type PutParams = z.output<(typeof methods)['cloudFolders.files.put']['params']>;
type FolderFile = z.input<(typeof methods)['cloudFolders.files.list']['result']>['items'][number];

type PublishingPut = {
  device_id: string;
  request_id: string;
  folder_id: string;
  path: string;
  temp_name: string;
};

/** The conversation statuses of a task that is queued or running. */
const ACTIVE_STATUSES = new Set(['queued', 'running', 'waiting', 'retrying']);

/**
 * Folders kept on the server for tasks to use again and again (S11). `liveAttempt` tells whether
 * a worker of a conversation has not exited yet.
 */
export function createCloudFolders(store: Store, transfers: TransferRegistry, liveAttempt: (conversationId: string) => boolean) {
  function folderRoot(folderId: string): string {
    const row = store.db.prepare('SELECT id FROM cloud_folders WHERE id = ? AND deleted_at IS NULL').get(folderId);
    if (!row) throw new RpcFailure(RpcErrorCode.notFound, 'Cloud folder not found');
    return workspaceDirectory(store.dataDir, 'cloudFolder', folderId);
  }

  /** Refuses a put onto `existing` unless it is a file; a folder there has an answer of its own. */
  function replaceableFile(existing: Stats | undefined, path: string): void {
    if (existing?.isDirectory()) throw new RpcFailure(RpcErrorCode.nameTakenByFolder, `${path} is a folder`);
    if (existing && !existing.isFile()) throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not a file`);
  }

  /** Refuses a folder on the way of a put that is not a folder; a file there has an answer of its own. */
  function enterableFolder(existing: Stats | undefined, path: string): void {
    if (existing?.isFile()) throw new RpcFailure(RpcErrorCode.nameTakenByFile, `${path} is not inside a folder`);
    if (existing && !existing.isDirectory()) throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not inside a folder`);
  }

  /** A path whose folders on the way are real folders or not there yet, each name spelled as the folder holds it. */
  function writablePath(root: string, path: string): string {
    const parts = path.split('/');
    let current = root;
    for (const part of parts.slice(0, -1)) {
      spelledAsIs(readdirSync(current), part, path);
      current = join(current, part);
      const stat = lstatSync(current, { throwIfNoEntry: false });
      enterableFolder(stat, path);
      if (!stat) return join(root, path);
    }
    spelledAsIs(readdirSync(current), parts.at(-1)!, path);
    const target = join(root, path);
    replaceableFile(lstatSync(target, { throwIfNoEntry: false }), path);
    return target;
  }

  /**
   * Where a put keeps its file until it is published: beside the cloud folders, on the same file
   * system, so publishing is one rename and the person's folder never holds a half-written file.
   */
  const stagingRoot = join(store.dataDir, 'cloud-folder-staging');
  const stagingFolder = (folderId: string) => join(stagingRoot, environmentId(folderId));

  function markPublished(deviceId: string, requestId: string): void {
    store.transaction(() => {
      const put = store.db.prepare(`UPDATE cloud_folder_puts SET state = 'published', temp_name = NULL WHERE device_id = ? AND request_id = ?
        RETURNING conversation_id, message_id`).get(deviceId, requestId);
      // The message folder waits for the message that names it, as an uploaded one does.
      if (put?.message_id) recordMessageFiles(store, String(put.conversation_id), String(put.message_id), null);
    });
  }

  /** Refuses a file for a message that can no longer have it: `path` is in the message's folder, in the folder its conversation works in. */
  function requireMessageFile(deviceId: string, { folderId, path, conversationId, messageId }: PutParams): void {
    if (conversationId === undefined || messageId === undefined) return;
    if (attachmentGroup(path) !== messageId) throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not an attachment of this message`);
    requireNotRevoked(store, deviceId, conversationId, messageId);
    if (isDeleted(store, conversationId)) throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
    // The conversation of a task that is still to be created is not here yet.
    if (store.db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(conversationId)) {
      const workspace = cloudConversationWorkspace(store, conversationId);
      if (!workspace) throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
      if (workspace.kind !== 'cloudFolder' || workspace.id !== folderId) {
        throw new RpcFailure(RpcErrorCode.invalidParams, 'The conversation works in another folder');
      }
    }
    if (leavingMessageFiles(store, conversationId, messageId)) {
      throw new RetryableRpcFailure(RpcErrorCode.invalidParams, 'The files the message had before are being removed');
    }
  }

  /** Settle a publication by its staged file alone: still there means the rename never happened. */
  function recoverPut(put: PublishingPut): void {
    const temp = join(stagingFolder(put.folder_id), put.temp_name);
    if (lstatSync(temp, { throwIfNoEntry: false })) {
      // Forget the unfinished request first so another interruption still leaves it eligible for upload.
      store.db.prepare('DELETE FROM cloud_folder_puts WHERE device_id = ? AND request_id = ?').run(put.device_id, put.request_id);
      unlinkSync(temp);
    } else {
      markPublished(put.device_id, put.request_id);
    }
  }

  /** Whether a task of a conversation that is not deleted is queued or running in the folder, or a worker of one still has it. */
  function inUse(folderId: string): boolean {
    const conversations = store.db.prepare(`SELECT id, deleted_at, status FROM conversations WHERE workspace_kind = 'cloudFolder' AND workspace_id = ?`)
      .all(folderId) as Array<{ id: string; deleted_at: number | null; status: string }>;
    return conversations.some(row => (row.deleted_at === null && ACTIVE_STATUSES.has(row.status)) || liveAttempt(row.id));
  }

  const cleanup = cleanupWithRetry(store, 'Removing deleted cloud folder failed');
  async function removeFolder(folderId: string): Promise<void> {
    await grantTaskFolder(store.dataDir, 'cloud-folders', folderId);
    // A backup that started meanwhile may still list the files: the next sweep after it removes them.
    if (backupBusy(store)) return;
    rmSync(workspaceDirectory(store.dataDir, 'cloudFolder', folderId), { recursive: true, force: true });
  }

  /**
   * Removes the files of deleted folders: once the delete is recorded, and in each maintenance
   * sweep for those a backup in progress or a task still using them kept in place. Each folder
   * is removed on its own; one that fails is logged and tried again by a later sweep.
   */
  async function removeDeleted(): Promise<void> {
    if (backupBusy(store)) return;
    for (const { id } of store.db.prepare('SELECT id FROM cloud_folders WHERE deleted_at IS NOT NULL').all() as Array<{ id: string }>) {
      if (!lstatSync(workspaceDirectory(store.dataDir, 'cloudFolder', id), { throwIfNoEntry: false }) || inUse(id)) continue;
      await cleanup.run(id, removeFolder);
    }
  }

  const pendingPuts = `SELECT device_id, request_id, folder_id, path, temp_name FROM cloud_folder_puts WHERE state = 'publishing'`;
  for (const put of store.db.prepare(pendingPuts).all() as PublishingPut[]) recoverPut(put);
  // What a put left in staging without a record (the daemon stopped between the copy and the
  // record), and the staging folder of a folder that no longer exists.
  mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
  const recorded = new Set((store.db.prepare(pendingPuts).all() as PublishingPut[]).map((put) => join(stagingFolder(put.folder_id), put.temp_name)));
  const existing = new Set((store.db.prepare('SELECT id FROM cloud_folders WHERE deleted_at IS NULL').all() as Array<{ id: string }>)
    .map((row) => environmentId(row.id)));
  for (const folder of readdirSync(stagingRoot)) {
    if (!existing.has(folder)) {
      rmSync(join(stagingRoot, folder), { recursive: true, force: true });
      continue;
    }
    for (const name of readdirSync(join(stagingRoot, folder))) {
      if (!recorded.has(join(stagingRoot, folder, name))) rmSync(join(stagingRoot, folder, name), { recursive: true, force: true });
    }
  }

  return {
    list() {
      const rows = store.db.prepare('SELECT id, name, created_at FROM cloud_folders WHERE deleted_at IS NULL ORDER BY created_at, id').all() as
        Array<{ id: string; name: string; created_at: number }>;
      return rows.map((row) => ({ id: row.id, name: row.name, createdAt: row.created_at }));
    },

    create(name: string) {
      const folderId = randomUUID();
      mkdirSync(workspaceDirectory(store.dataDir, 'cloudFolder', folderId), { recursive: true, mode: 0o770 });
      store.db.prepare('INSERT INTO cloud_folders (id, name, created_at) VALUES (?, ?, ?)').run(folderId, name.trim(), store.now());
      return { folderId };
    },

    /** Records the folder deleted; `removeDeleted` takes its files once the delete is committed. */
    remove(folderId: string) {
      folderRoot(folderId);
      if (inUse(folderId)) throw new RpcFailure(RpcErrorCode.invalidParams, 'A task is still using the folder');
      store.db.prepare('UPDATE cloud_folders SET deleted_at = ? WHERE id = ?').run(store.now(), folderId);
      store.db.prepare('DELETE FROM cloud_folder_puts WHERE folder_id = ?').run(folderId);
      rmSync(stagingFolder(folderId), { recursive: true, force: true });
      return { ok: true as const };
    },

    removeDeleted,

    async files(folderId: string, path?: string): Promise<FolderFile[]> {
      const root = folderRoot(folderId);
      if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new RpcFailure(RpcErrorCode.notFound, 'Folder not found');
      const start = path ? namesInside(root, path) : [];
      if (path && !inFolder(root, start.slice(0, -1), () => lstatSync(start.at(-1)!)).isDirectory()) {
        throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not a folder`);
      }
      const items: FolderFile[] = [];
      // Each folder is read held and each file opened where it was listed (`heldEntries`,
      // `readInFolder`): a folder a task turned into a link meanwhile is never followed.
      async function walk(folders: string[], prefix: string): Promise<void> {
        for (const { name, stat } of heldEntries(root, folders).sort((left, right) => (left.name < right.name ? -1 : 1))) {
          const relative = prefix ? `${prefix}/${nameKey(name)}` : nameKey(name);
          if (stat.isDirectory()) await walk([...folders, name], relative);
          else if (stat.isFile() && stat.nlink === 1) {
            const file = await readInFolder(root, folders, name, relative);
            items.push({ path: relative, size: file.size, sha256: file.sha256, mtime: Math.floor(stat.mtimeMs),
              executable: (file.mode & 0o100) !== 0 });
          }
        }
      }
      await walk(start, path ?? '');
      return items;
    },

    put(deviceId: string, params: PutParams) {
      const root = folderRoot(params.folderId);
      const staging = join(store.dataDir, 'staging', 'cloud-folders');
      const file = { path: `${params.folderId}/${params.path}`, sha256: params.sha256.toLowerCase(), size: params.size };
      const finished = store.db.prepare(`SELECT folder_id, path, sha256, size, transfer_id FROM cloud_folder_puts
        WHERE device_id = ? AND request_id = ? AND state = 'published'`).get(deviceId, params.clientRequestId) as
        { folder_id: string; path: string; sha256: string; size: number; transfer_id: string } | undefined;
      if (finished) {
        // A repeat of a put that finished: answered as it was, and the folder is left as it is now.
        if (finished.folder_id !== params.folderId || finished.path !== params.path || finished.sha256 !== file.sha256
          || finished.size !== file.size) {
          throw new RpcFailure(RpcErrorCode.requestConflict, 'This clientRequestId was already used for a different request');
        }
        transfers.offerFinishedUpload(deviceId, finished.transfer_id, staging, file);
        return { transferId: finished.transfer_id, kind: 'upload' as const, offset: finished.size };
      }
      requireMessageFile(deviceId, params);
      writablePath(root, params.path);
      const transferId: string = transfers.offerUpload(deviceId, staging, file, params.clientRequestId, (stagedPath) => {
        const folders = params.path.split('/');
        const name = folders.pop()!;
        const tempName = `upload-${randomUUID()}`;
        const temp = join(stagingFolder(params.folderId), tempName);
        // A folder deleted while the bytes arrived gets no staging folder, and a message taken back meanwhile no file.
        const folder = folderRoot(params.folderId);
        requireMessageFile(deviceId, params);
        mkdirSync(stagingFolder(params.folderId), { recursive: true, mode: 0o700 });
        copyFileSync(stagedPath, temp, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        let recorded = false;
        try {
          const fd = openSync(temp, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.nlink !== 1) throw new RpcFailure(RpcErrorCode.invalidParams, `${params.path} is not a file`);
            fchmodSync(fd, params.executable ? 0o770 : 0o660);
            futimesSync(fd, params.mtime / 1000, params.mtime / 1000);
          } finally {
            closeSync(fd);
          }
          // Checked again in the folder held, each name on the way as well: a task or another put
          // may have changed it while the bytes arrived.
          inFolder(folder, folders, () => {
            spelledAsIs(readdirSync('.'), name, params.path);
            replaceableFile(lstatSync(name, { throwIfNoEntry: false }), params.path);
            store.db.prepare(`INSERT INTO cloud_folder_puts (device_id, request_id, folder_id, path, sha256, size, transfer_id, state, temp_name,
              conversation_id, message_id) VALUES (?, ?, ?, ?, ?, ?, ?, 'publishing', ?, ?, ?)`)
              .run(deviceId, params.clientRequestId, params.folderId, params.path, file.sha256, file.size, transferId, tempName,
                params.conversationId ?? null, params.messageId ?? null);
            recorded = true;
            renameSync(temp, name);
          }, { create: true, entering: (part) => {
            spelledAsIs(readdirSync('.'), part, params.path);
            enterableFolder(lstatSync(part, { throwIfNoEntry: false }), params.path);
          } });
        } finally {
          if (!recorded) rmSync(temp, { force: true });
        }
        markPublished(deviceId, params.clientRequestId);
        unlinkSync(stagedPath);
      });
      return { transferId, kind: 'upload' as const, offset: transfers.uploadOffset(transferId) };
    },

    /** Settle the previous attempt before the transaction that offers a transfer again. */
    recoverPendingPut(deviceId: string, params: PutParams): void {
      const pending = store.db.prepare(`${pendingPuts} AND device_id = ? AND request_id = ?`)
        .get(deviceId, params.clientRequestId) as PublishingPut | undefined;
      if (pending) recoverPut(pending);
    },

    async get(deviceId: string, folderId: string, path: string) {
      return (await offerFolderFile(transfers, deviceId, folderRoot(folderId), path)).header;
    },

    removeFile(folderId: string, path: string) {
      const root = folderRoot(folderId);
      const folders = namesInside(root, path);
      const name = folders.pop()!;
      inFolder(root, folders, () => {
        const stat = lstatSync(name, { throwIfNoEntry: false });
        if (!stat) throw new RpcFailure(RpcErrorCode.notFound, 'File not found');
        if (!stat.isFile()) throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not a file`);
        unlinkSync(name);
      });
      return { ok: true as const };
    },
  };
}

export type CloudFolders = ReturnType<typeof createCloudFolders>;

export function registerCloudFolderMethods(router: MethodRouter, folders: CloudFolders): void {
  router.register('cloudFolders.list', () => ({ items: folders.list() }));
  router.register('cloudFolders.create', (params) => folders.create(params.name));
  router.register('cloudFolders.delete', (params) => folders.remove(params.folderId));
  router.onCommitted('cloudFolders.delete', () => folders.removeDeleted());
  router.register('cloudFolders.files.list', async (params) => ({ items: await folders.files(params.folderId, params.path) }));
  router.registerPrepared('cloudFolders.files.put', async (params, context) => folders.recoverPendingPut(context.device.deviceId, params),
    (params, context) => folders.put(context.device.deviceId, params));
  router.register('cloudFolders.files.get', (params, context) => folders.get(context.device.deviceId, params.folderId, params.path));
  router.register('cloudFolders.files.delete', (params) => folders.removeFile(params.folderId, params.path));
}
