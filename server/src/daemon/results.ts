import { createHash } from 'node:crypto';
import { constants, createReadStream, lstatSync, readlinkSync } from 'node:fs';
import { lstat, open, readdir, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isPortableName, MAX_EXCLUDED_NAME_BYTES, methods, portablePathKey, RpcErrorCode } from '@abu/protocol';
import type { z } from 'zod';
import type { MethodRouter } from '../link/session';
import { RpcFailure } from '../link/rpcFailure';
import type { TransferRegistry } from '../link/transfers';
import type { Store } from '../store/store';
import { inFolder } from './heldFolder';
import { nameKey, namesInside, resolveInside, workspaceDirectory } from './workspaces';

type ChangesResult = z.input<(typeof methods)['results.changes']['result']>;
type Change = ChangesResult['changes'][number];
export type ExcludedResult = ChangesResult['excluded'][number];
/** A path the folder holds back, with why; it may be a name no computer can write. */
export interface HeldBack { path: string; reason: ExcludedResult['reason'] }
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

export interface FolderListing {
  /** Regular files and the links that stay inside, by their path in NFC. */
  entries: Map<string, FolderEntry>;
  /** Paths the folder holds that are not listed, with why; nothing at or below them counts as deleted. */
  excluded: HeldBack[];
}

/** How a held-back path is shown: whole, or cut to `MAX_EXCLUDED_NAME_BYTES` with 「…」 at its end. */
export function shownName(path: string): string {
  if (Buffer.byteLength(path) <= MAX_EXCLUDED_NAME_BYTES) return path;
  let shown = '';
  for (const character of path) {
    if (Buffer.byteLength(shown + character + '…') > MAX_EXCLUDED_NAME_BYTES) break;
    shown += character;
  }
  return `${shown}…`;
}

const byPath = (left: { path: string }, right: { path: string }) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0);

/**
 * What a task's folder holds, by path in NFC. A link out of the folder, a file with another
 * hard link and anything else (a socket, a device) stay on the server, and so do names a
 * computer may hold as one file (`portablePathKey`) and names not every computer can hold
 * (`isPortableName`), with what is below them; each is listed as excluded.
 */
export async function listFolder(root: string): Promise<FolderListing> {
  const entries = new Map<string, FolderEntry>();
  const excluded: HeldBack[] = [];
  async function walk(directory: string, prefix: string): Promise<void> {
    const spellings = new Map<string, string[]>();
    for (const name of await readdir(directory)) {
      const key = portablePathKey(name);
      spellings.set(key, [...(spellings.get(key) ?? []), name]);
    }
    for (const names of [...spellings.keys()].sort().map((key) => spellings.get(key)!)) {
      const at = (name: string) => (prefix ? `${prefix}/${nameKey(name)}` : nameKey(name));
      if (names.length > 1) {
        for (const path of new Set(names.map(at))) excluded.push({ path, reason: 'nameConflict' });
        continue;
      }
      const path = at(names[0]);
      if (!isPortableName(nameKey(names[0]))) {
        excluded.push({ path, reason: 'unportableName' });
        continue;
      }
      const absolute = join(directory, names[0]);
      const stat = await lstat(absolute);
      if (stat.isDirectory()) await walk(absolute, path);
      else if (stat.isSymbolicLink()) {
        const target = await readlink(absolute);
        if (!linkStaysInFolder(path, target)) excluded.push({ path, reason: 'linkOutside' });
        else {
          entries.set(path, { kind: 'symlink', size: Buffer.byteLength(target), sha256: createHash('sha256').update(target).digest('hex'),
            executable: false, linkTarget: target });
        }
      } else if (stat.isFile() && stat.nlink > 1) {
        excluded.push({ path, reason: 'hardLink' });
      } else if (stat.isFile()) {
        entries.set(path, { kind: 'file', size: stat.size, sha256: await digestFile(absolute), executable: (stat.mode & 0o100) !== 0 });
      } else {
        excluded.push({ path, reason: 'special' });
      }
    }
  }
  await walk(root, '');
  return { entries, excluded: excluded.sort(byPath) };
}

/** The file downloads one computer may have offered and not yet finished at a time. */
export const MAX_PENDING_DOWNLOADS = 64;

/**
 * Offers a file of a task's folder for download, served from a handle opened read-only now:
 * the computer gets the file as it was when it asked, and nothing is copied on the server.
 */
export async function offerFolderFile(transfers: TransferRegistry, deviceId: string, root: string, path: string) {
  const folders = namesInside(root, path);
  const name = folders.pop()!;
  const absolute = join(root, ...folders, name);
  const stat = lstatSync(absolute, { throwIfNoEntry: false });
  if (!stat) throw new RpcFailure(RpcErrorCode.notFound, 'File not found');
  // A file with another hard link may share its content with a file outside the folder (§11.1).
  if (!stat.isFile() || stat.nlink > 1) throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not a file`);
  if (transfers.pendingFileDownloads(deviceId) >= MAX_PENDING_DOWNLOADS) {
    throw new RpcFailure(RpcErrorCode.invalidParams, 'Too many downloads are waiting');
  }
  // No link is followed and a pipe put in its place does not hold the open.
  const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const opened = await handle.stat({ bigint: true });
  // The open followed the path as it was then: the file opened is the one now at that place
  // in the folder, so no folder on the way was a link out of it.
  const here = inFolder(root, folders, () => lstatSync(name, { bigint: true, throwIfNoEntry: false }));
  if (!opened.isFile() || opened.nlink > 1n || !here || here.ino !== opened.ino || here.dev !== opened.dev) {
    await handle.close();
    throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not a file`);
  }
  return { transferId: transfers.offerHandleDownload(deviceId, handle, Number(opened.size)), kind: 'download' as const, offset: 0 };
}

interface ManifestRow { path: string; kind: 'file' | 'symlink'; size: number; sha256: string; executable: number; link_target: string | null }

export function createResults(store: Store, transfers: TransferRegistry) {
  function conversation(conversationId: string) {
    const row = store.db.prepare(`SELECT workspace_kind, workspace_id, origin_device_id, result_revision FROM conversations
      WHERE id = ? AND deleted_at IS NULL`).get(conversationId) as {
        workspace_kind: 'upload' | 'cloudFolder' | 'empty' | null; workspace_id: string | null; origin_device_id: string | null; result_revision: number;
      } | undefined;
    if (!row) throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
    const kind = row.workspace_kind ?? 'empty';
    const id = row.workspace_id ?? conversationId;
    return { kind, id, root: workspaceDirectory(store.dataDir, kind, id), originDeviceId: row.origin_device_id, revision: row.result_revision };
  }

  return {
    /**
     * The task folder compared with its base: what the computer that sent it last has (§11.2).
     * The revision is read first, so a run that ends while the folder is read makes it old.
     */
    async changes(conversationId: string): Promise<ChangesResult> {
      const workspace = conversation(conversationId);
      if (workspace.kind === 'cloudFolder') throw new RpcFailure(RpcErrorCode.invalidParams, 'A cloud folder stays on the server');
      const { entries: current, excluded } = await listFolder(workspace.root);
      const base = new Map((store.db.prepare('SELECT path, kind, size, sha256, executable, link_target FROM file_manifests WHERE workspace_id = ?')
        .all(workspace.id) as unknown as ManifestRow[]).map((row) => [nameKey(row.path), row]));
      // Compared as a computer compares names (`portablePathKey`), as a write-back does.
      const heldKeys = excluded.map((entry) => portablePathKey(entry.path));
      const held = (path: string) => {
        const key = portablePathKey(path);
        return heldKeys.some((heldKey) => key === heldKey || key.startsWith(`${heldKey}/`));
      };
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
        if (!current.has(path) && !held(path)) {
          changes.push({ path, kind: 'deleted', baseSha256: previous.sha256, size: previous.size, executable: previous.executable === 1 });
        }
      }
      return { revision: workspace.revision, changes: changes.sort(byPath),
        excluded: excluded.map((entry) => ({ name: shownName(entry.path), reason: entry.reason })) };
    },

    async get(deviceId: string, conversationId: string, path: string) {
      const workspace = conversation(conversationId);
      // The list holds such a name back: no computer writes it, under the same rule.
      if (!path.split('/').every(isPortableName)) {
        throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not a name every computer can hold`);
      }
      return { ...(await offerFolderFile(transfers, deviceId, workspace.root, path)), revision: workspace.revision };
    },

    /**
     * The computer the task came from wrote the results of `revision` back: its copy is the base
     * for the next comparison. A receipt for an earlier revision changes nothing.
     */
    applied(deviceId: string, params: AppliedParams) {
      const workspace = conversation(params.conversationId);
      if (workspace.kind === 'cloudFolder') throw new RpcFailure(RpcErrorCode.invalidParams, 'A cloud folder stays on the server');
      if (workspace.originDeviceId !== deviceId) {
        throw new RpcFailure(RpcErrorCode.invalidParams, 'Only the computer the task came from writes its results back');
      }
      if (params.revision !== workspace.revision) return { ok: true as const };
      const upsert = store.db.prepare(`INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable, link_target)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, path) DO UPDATE SET kind = excluded.kind, size = excluded.size,
        sha256 = excluded.sha256, mtime = excluded.mtime, executable = excluded.executable, link_target = excluded.link_target`);
      const remove = store.db.prepare('DELETE FROM file_manifests WHERE workspace_id = ? AND path = ?');
      for (const file of params.applied) {
        if (file.outcome === 'written') {
          const absolute = resolveInside(workspace.root, file.path);
          const stat = lstatSync(absolute, { throwIfNoEntry: false });
          if (!stat || !(stat.isFile() || stat.isSymbolicLink())) throw new RpcFailure(RpcErrorCode.invalidParams, `${file.path} is not in the task folder`);
          const linkTarget = stat.isSymbolicLink() ? readlinkSync(absolute) : null;
          upsert.run(workspace.id, nameKey(file.path), linkTarget === null ? 'file' : 'symlink', stat.size, file.newSha256.toLowerCase(),
            Math.floor(stat.mtimeMs), linkTarget === null && (stat.mode & 0o100) !== 0 ? 1 : 0, linkTarget);
        } else if (file.outcome === 'deleted') {
          remove.run(workspace.id, nameKey(file.path));
        }
      }
      store.db.prepare('UPDATE conversations SET write_back_pending = 0 WHERE id = ?').run(params.conversationId);
      return { ok: true as const };
    },
  };
}

export type Results = ReturnType<typeof createResults>;

export function registerResultMethods(router: MethodRouter, results: Results): void {
  router.register('results.changes', (params) => results.changes(params.conversationId));
  router.register('results.get', (params, context) => results.get(context.device.deviceId, params.conversationId, params.path));
  router.register('results.applied', (params, context) => results.applied(context.device.deviceId, params));
}
