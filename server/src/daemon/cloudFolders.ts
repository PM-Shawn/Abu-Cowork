import { randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, fchmodSync, fstatSync, futimesSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { methods, RpcErrorCode } from '@abu/protocol';
import type { z } from 'zod';
import type { MethodRouter } from '../link/session';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import type { TransferRegistry } from '../link/transfers';
import type { Store } from '../store/store';
import { inFolder } from './heldFolder';
import { heldEntries, offerFolderFile, readInFolder } from './results';
import { nameKey, namesInside, workspaceDirectory } from './workspaces';

type PutParams = z.output<(typeof methods)['cloudFolders.files.put']['params']>;
type FolderFile = z.input<(typeof methods)['cloudFolders.files.list']['result']>['items'][number];

type PublishingPut = {
  device_id: string;
  request_id: string;
  folder_id: string;
  path: string;
  temp_name: string;
};

/** Folders kept on the server for tasks to use again and again (S11). */
export function createCloudFolders(store: Store, transfers: TransferRegistry) {
  function folderRoot(folderId: string): string {
    const row = store.db.prepare('SELECT id FROM cloud_folders WHERE id = ? AND deleted_at IS NULL').get(folderId);
    if (!row) throw new RpcFailure(RpcErrorCode.notFound, 'Cloud folder not found');
    return workspaceDirectory(store.dataDir, 'cloudFolder', folderId);
  }

  /** A path whose folders on the way are real folders or not there yet. */
  function writablePath(root: string, path: string): string {
    const parts = path.split('/');
    let current = root;
    for (const part of parts.slice(0, -1)) {
      current = join(current, part);
      const stat = lstatSync(current, { throwIfNoEntry: false });
      if (!stat) return join(root, path);
      if (!stat.isDirectory()) throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not inside a folder`);
    }
    const target = join(root, path);
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not a file`);
    return target;
  }

  function markPublished(deviceId: string, requestId: string): void {
    store.db.prepare("UPDATE cloud_folder_puts SET state = 'published', temp_name = NULL WHERE device_id = ? AND request_id = ?")
      .run(deviceId, requestId);
  }

  /** Settle a publication in its checked parent folder without looking at the target file. */
  function recoverPut(put: PublishingPut): boolean {
    const root = workspaceDirectory(store.dataDir, 'cloudFolder', put.folder_id);
    return inFolder(root, put.path.split('/').slice(0, -1), () => {
      if (lstatSync(put.temp_name, { throwIfNoEntry: false })) {
        // Forget the unfinished request first so another interruption still leaves it eligible for upload.
        store.db.prepare('DELETE FROM cloud_folder_puts WHERE device_id = ? AND request_id = ?').run(put.device_id, put.request_id);
        unlinkSync(put.temp_name);
      } else {
        markPublished(put.device_id, put.request_id);
      }
      return true;
    }, { unavailable: () => false });
  }

  const pendingPuts = `SELECT device_id, request_id, folder_id, path, temp_name FROM cloud_folder_puts WHERE state = 'publishing'`;
  for (const put of store.db.prepare(pendingPuts).all() as PublishingPut[]) recoverPut(put);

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

    remove(folderId: string) {
      const root = folderRoot(folderId);
      const busy = store.db.prepare(`SELECT 1 FROM conversations WHERE workspace_kind = 'cloudFolder' AND workspace_id = ?
        AND deleted_at IS NULL AND status IN ('queued', 'running', 'waiting', 'retrying')`).get(folderId);
      if (busy) throw new RpcFailure(RpcErrorCode.invalidParams, 'A task is still using the folder');
      store.db.prepare('UPDATE cloud_folders SET deleted_at = ? WHERE id = ?').run(store.now(), folderId);
      store.db.prepare('DELETE FROM cloud_folder_puts WHERE folder_id = ?').run(folderId);
      rmSync(root, { recursive: true, force: true });
      return { ok: true as const };
    },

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
      writablePath(root, params.path);
      const transferId: string = transfers.offerUpload(deviceId, staging, file, params.clientRequestId, (stagedPath) => {
        const folders = params.path.split('/');
        const name = folders.pop()!;
        // Checked again in the folder held: a task may have changed it while the bytes arrived.
        inFolder(folderRoot(params.folderId), folders, () => {
          const existing = lstatSync(name, { throwIfNoEntry: false });
          if (existing && !existing.isFile()) throw new RpcFailure(RpcErrorCode.invalidParams, `${params.path} is not a file`);
          const tempName = `.abu-upload-${randomUUID()}`;
          copyFileSync(stagedPath, tempName, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
          let recorded = false;
          try {
            const fd = openSync(tempName, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            try {
              const stat = fstatSync(fd);
              if (!stat.isFile() || stat.nlink !== 1) throw new RpcFailure(RpcErrorCode.invalidParams, `${params.path} is not a file`);
              fchmodSync(fd, params.executable ? 0o770 : 0o660);
              futimesSync(fd, params.mtime / 1000, params.mtime / 1000);
            } finally {
              closeSync(fd);
            }
            store.db.prepare(`INSERT INTO cloud_folder_puts (device_id, request_id, folder_id, path, sha256, size, transfer_id, state, temp_name)
              VALUES (?, ?, ?, ?, ?, ?, ?, 'publishing', ?)`)
              .run(deviceId, params.clientRequestId, params.folderId, params.path, file.sha256, file.size, transferId, tempName);
            recorded = true;
            renameSync(tempName, name);
          } finally {
            if (!recorded) rmSync(tempName, { force: true });
          }
        }, { create: true });
        markPublished(deviceId, params.clientRequestId);
        unlinkSync(stagedPath);
      });
      return { transferId, kind: 'upload' as const, offset: transfers.uploadOffset(transferId) };
    },

    /** Settle the previous attempt before the transaction that offers a transfer again. */
    recoverPendingPut(deviceId: string, params: PutParams): void {
      const pending = store.db.prepare(`${pendingPuts} AND device_id = ? AND request_id = ?`)
        .get(deviceId, params.clientRequestId) as PublishingPut | undefined;
      if (pending && !recoverPut(pending)) throw new RetryableRpcFailure(RpcErrorCode.invalidParams, 'The file folder is unavailable');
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
  router.register('cloudFolders.files.list', async (params) => ({ items: await folders.files(params.folderId, params.path) }));
  router.registerPrepared('cloudFolders.files.put', async (params, context) => folders.recoverPendingPut(context.device.deviceId, params),
    (params, context) => folders.put(context.device.deviceId, params));
  router.register('cloudFolders.files.get', (params, context) => folders.get(context.device.deviceId, params.folderId, params.path));
  router.register('cloudFolders.files.delete', (params) => folders.removeFile(params.folderId, params.path));
}
