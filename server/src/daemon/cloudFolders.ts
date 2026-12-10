import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync, unlinkSync, utimesSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { methods, RpcErrorCode } from '@abu/protocol';
import type { z } from 'zod';
import type { MethodRouter } from '../link/session';
import { RpcFailure } from '../link/rpcFailure';
import type { TransferRegistry } from '../link/transfers';
import type { Store } from '../store/store';
import { inFolder } from './heldFolder';
import { digestFile, offerFolderFile } from './results';
import { nameKey, namesInside, resolveInside, workspaceDirectory } from './workspaces';

type PutParams = z.output<(typeof methods)['cloudFolders.files.put']['params']>;
type FolderFile = z.input<(typeof methods)['cloudFolders.files.list']['result']>['items'][number];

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
      const start = path ? resolveInside(root, path) : root;
      const stat = await lstat(start).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') throw new RpcFailure(RpcErrorCode.notFound, 'Folder not found');
        throw error;
      });
      if (!stat.isDirectory()) throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not a folder`);
      const items: FolderFile[] = [];
      async function walk(directory: string, prefix: string): Promise<void> {
        for (const name of (await readdir(directory)).sort()) {
          const absolute = join(directory, name);
          const relative = prefix ? `${prefix}/${nameKey(name)}` : nameKey(name);
          const entry = await lstat(absolute);
          if (entry.isDirectory()) await walk(absolute, relative);
          else if (entry.isFile() && entry.nlink === 1) {
            items.push({ path: relative, size: entry.size, sha256: await digestFile(absolute), mtime: Math.floor(entry.mtimeMs),
              executable: (entry.mode & 0o100) !== 0 });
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
        WHERE device_id = ? AND request_id = ?`).get(deviceId, params.clientRequestId) as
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
        chmodSync(stagedPath, params.executable ? 0o770 : 0o660);
        utimesSync(stagedPath, params.mtime / 1000, params.mtime / 1000);
        const folders = params.path.split('/');
        const name = folders.pop()!;
        // Checked again in the folder held: a task may have changed it while the bytes arrived.
        inFolder(folderRoot(params.folderId), folders, () => {
          const existing = lstatSync(name, { throwIfNoEntry: false });
          if (existing && !existing.isFile()) throw new RpcFailure(RpcErrorCode.invalidParams, `${params.path} is not a file`);
          renameSync(stagedPath, name);
        }, { create: true });
        store.db.prepare(`INSERT INTO cloud_folder_puts (device_id, request_id, folder_id, path, sha256, size, transfer_id)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(deviceId, params.clientRequestId, params.folderId, params.path, file.sha256, file.size, transferId);
      });
      return { transferId, kind: 'upload' as const, offset: transfers.uploadOffset(transferId) };
    },

    get(deviceId: string, folderId: string, path: string) {
      return offerFolderFile(transfers, deviceId, folderRoot(folderId), path);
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
  router.register('cloudFolders.files.put', (params, context) => folders.put(context.device.deviceId, params));
  router.register('cloudFolders.files.get', (params, context) => folders.get(context.device.deviceId, params.folderId, params.path));
  router.register('cloudFolders.files.delete', (params) => folders.removeFile(params.folderId, params.path));
}
