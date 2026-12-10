import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync, readlinkSync } from 'node:fs';
import { copyFile, lstat, readdir, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { methods, RpcErrorCode } from '@abu/protocol';
import type { z } from 'zod';
import type { MethodRouter } from '../link/session';
import { RpcFailure } from '../link/rpcFailure';
import type { TransferRegistry } from '../link/transfers';
import type { Store } from '../store/store';
import { pathInside, workspaceDirectory } from './workspaces';

type Change = z.input<(typeof methods)['results.changes']['result']>['changes'][number];
type AppliedParams = z.output<(typeof methods)['results.applied']['params']>;

/** What a folder holds at a path, as the upload manifest records it. */
export interface FolderEntry {
  kind: 'file' | 'symlink';
  size: number;
  sha256: string;
  executable: boolean;
  linkTarget?: string;
}

/** A link target stays in the folder when following it from `path` never climbs above the root. */
export function linkStaysInFolder(path: string, target: string): boolean {
  if (target.startsWith('/') || target.includes('\\') || target.includes('\u0000')) return false;
  let depth = path.split('/').length - 1;
  for (const part of target.split('/')) {
    if (part === '..') depth -= 1;
    else if (part !== '' && part !== '.') depth += 1;
    if (depth < 0) return false;
  }
  return true;
}

export async function digestFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * Regular files and the links that stay inside, by relative path. A link out of the folder and
 * anything else (a socket, a device) stays on the server.
 */
export async function listFolder(root: string): Promise<Map<string, FolderEntry>> {
  const entries = new Map<string, FolderEntry>();
  async function walk(directory: string, prefix: string): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
      const absolute = join(directory, name);
      const path = prefix ? `${prefix}/${name}` : name;
      const stat = await lstat(absolute);
      if (stat.isDirectory()) await walk(absolute, path);
      else if (stat.isSymbolicLink()) {
        const target = await readlink(absolute);
        if (!linkStaysInFolder(path, target)) continue;
        entries.set(path, { kind: 'symlink', size: Buffer.byteLength(target), sha256: createHash('sha256').update(target).digest('hex'),
          executable: false, linkTarget: target });
      } else if (stat.isFile()) {
        entries.set(path, { kind: 'file', size: stat.size, sha256: await digestFile(absolute), executable: (stat.mode & 0o100) !== 0 });
      }
    }
  }
  await walk(root, '');
  return entries;
}

/** Copies a file of a task's folder to staging and offers it for download. */
export async function offerFolderFile(store: Store, transfers: TransferRegistry, deviceId: string, root: string, path: string) {
  const absolute = pathInside(root, path);
  const stat = lstatSync(absolute, { throwIfNoEntry: false });
  if (!stat) throw new RpcFailure(RpcErrorCode.notFound, 'File not found');
  if (!stat.isFile()) throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not a file`);
  const staging = join(store.dataDir, 'staging', 'downloads');
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  const staged = join(staging, randomUUID());
  await copyFile(absolute, staged);
  return { transferId: transfers.offerFileDownload(deviceId, staged), kind: 'download' as const, offset: 0 };
}

interface ManifestRow { path: string; kind: 'file' | 'symlink'; size: number; sha256: string; executable: number; link_target: string | null }

export function createResults(store: Store, transfers: TransferRegistry) {
  function conversation(conversationId: string) {
    const row = store.db.prepare('SELECT workspace_kind, workspace_id FROM conversations WHERE id = ? AND deleted_at IS NULL')
      .get(conversationId) as { workspace_kind: 'upload' | 'cloudFolder' | 'empty' | null; workspace_id: string | null } | undefined;
    if (!row) throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
    const kind = row.workspace_kind ?? 'empty';
    const id = row.workspace_id ?? conversationId;
    return { kind, id, root: workspaceDirectory(store.dataDir, kind, id) };
  }

  return {
    /** The task folder compared with its base: what the computer that sent it last has (§11.2). */
    async changes(conversationId: string): Promise<Change[]> {
      const workspace = conversation(conversationId);
      if (workspace.kind === 'cloudFolder') throw new RpcFailure(RpcErrorCode.invalidParams, 'A cloud folder stays on the server');
      const current = await listFolder(workspace.root);
      const base = new Map((store.db.prepare('SELECT path, kind, size, sha256, executable, link_target FROM file_manifests WHERE workspace_id = ?')
        .all(workspace.id) as unknown as ManifestRow[]).map((row) => [row.path, row]));
      const changes: Change[] = [];
      for (const [path, entry] of current) {
        const written = { path, size: entry.size, executable: entry.executable, newSha256: entry.sha256,
          ...(entry.linkTarget !== undefined ? { linkTarget: entry.linkTarget } : {}) };
        const previous = base.get(path);
        if (!previous) changes.push({ ...written, kind: 'created' });
        else if (previous.sha256 !== entry.sha256 || previous.kind !== entry.kind || (previous.executable === 1) !== entry.executable) {
          changes.push({ ...written, kind: 'modified', baseSha256: previous.sha256 });
        }
      }
      for (const [path, previous] of base) {
        if (!current.has(path)) changes.push({ path, kind: 'deleted', baseSha256: previous.sha256, size: previous.size, executable: previous.executable === 1 });
      }
      return changes.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    },

    get(deviceId: string, conversationId: string, path: string) {
      return offerFolderFile(store, transfers, deviceId, conversation(conversationId).root, path);
    },

    /** The computer wrote the results back: its copy is the base for the next comparison. */
    applied(params: AppliedParams) {
      const workspace = conversation(params.conversationId);
      if (workspace.kind === 'cloudFolder') throw new RpcFailure(RpcErrorCode.invalidParams, 'A cloud folder stays on the server');
      const upsert = store.db.prepare(`INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable, link_target)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, path) DO UPDATE SET kind = excluded.kind, size = excluded.size,
        sha256 = excluded.sha256, mtime = excluded.mtime, executable = excluded.executable, link_target = excluded.link_target`);
      const remove = store.db.prepare('DELETE FROM file_manifests WHERE workspace_id = ? AND path = ?');
      for (const file of params.applied) {
        if (file.outcome === 'written') {
          const absolute = pathInside(workspace.root, file.path);
          const stat = lstatSync(absolute, { throwIfNoEntry: false });
          if (!stat || !(stat.isFile() || stat.isSymbolicLink())) throw new RpcFailure(RpcErrorCode.invalidParams, `${file.path} is not in the task folder`);
          const linkTarget = stat.isSymbolicLink() ? readlinkSync(absolute) : null;
          upsert.run(workspace.id, file.path, linkTarget === null ? 'file' : 'symlink', stat.size, file.newSha256.toLowerCase(),
            Math.floor(stat.mtimeMs), linkTarget === null && (stat.mode & 0o100) !== 0 ? 1 : 0, linkTarget);
        } else if (file.outcome === 'deleted') {
          remove.run(workspace.id, file.path);
        }
      }
      store.db.prepare('UPDATE conversations SET write_back_pending = 0 WHERE id = ?').run(params.conversationId);
      return { ok: true as const };
    },
  };
}

export type Results = ReturnType<typeof createResults>;

export function registerResultMethods(router: MethodRouter, results: Results): void {
  router.register('results.changes', async (params) => ({ changes: await results.changes(params.conversationId) }));
  router.register('results.get', (params, context) => results.get(context.device.deviceId, params.conversationId, params.path));
  router.register('results.applied', (params) => results.applied(params));
}
