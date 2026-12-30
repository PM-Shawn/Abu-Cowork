import { createHash } from 'node:crypto';
import { constants, createReadStream, lstatSync, readdirSync, readlinkSync, type Stats } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { join } from 'node:path';
import { isPortableName, MAX_EXCLUDED_NAME_BYTES, methods, portablePathKey, RpcErrorCode } from '@abu/protocol';
import type { z } from 'zod';
import type { MethodRouter } from '../link/session';
import { RpcFailure } from '../link/rpcFailure';
import type { TransferRegistry } from '../link/transfers';
import type { Store } from '../store/store';
import { inFolder, requireEntryName } from './heldFolder';
import { createTurnRecords, namesInTask } from './turnRecords';
import { LAST_ENDED_RUN_SQL, nameKey, namesInside, rejectReservedConversationId, resolveInside, workspaceDirectory } from './workspaces';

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

const changeSchema = methods['results.changes'].result.shape.changes.element;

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
  const links = new Set<string>();
  async function walk(folders: string[], prefix: string): Promise<void> {
    const listed = new Map(heldEntries(root, folders).map((entry) => [entry.name, entry]));
    const spellings = new Map<string, string[]>();
    for (const name of listed.keys()) {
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
      const { name, stat, target } = listed.get(names[0])!;
      if (stat.isDirectory()) await walk([...folders, name], path);
      else if (stat.isSymbolicLink() && target !== undefined) {
        links.add(path);
        const size = Buffer.byteLength(target);
        const sha256 = createHash('sha256').update(target).digest('hex');
        const link = { path, kind: 'created', size, newSha256: sha256, executable: false, linkTarget: target };
        if (!changeSchema.safeParse(link).success) excluded.push({ path, reason: 'linkOutside' });
        else entries.set(path, { kind: 'symlink', size, sha256, executable: false, linkTarget: target });
      } else if (stat.isFile() && stat.nlink > 1) {
        excluded.push({ path, reason: 'hardLink' });
      } else if (stat.isFile()) {
        const file = await readInFolder(root, folders, name, path);
        entries.set(path, { kind: 'file', size: file.size, sha256: file.sha256, executable: (file.mode & 0o100) !== 0 });
      } else {
        excluded.push({ path, reason: 'special' });
      }
    }
  }
  await walk([], '');
  const linkKeys = new Set([...links].map(portablePathKey));
  for (const [path, entry] of entries) {
    if (entry.kind === 'symlink' && throughLink(path, entry.linkTarget!, linkKeys)) {
      entries.delete(path);
      excluded.push({ path, reason: 'linkOutside' });
    }
  }
  return { entries, excluded: excluded.sort(byPath) };
}

/**
 * Whether a link's target goes through another link of the folder on its way: there it continues
 * from where that link points, which its own text does not show (`p -> .` and `q -> p/..` reach
 * the folder's parent), so such a link is held back as one out of the folder. Names compare by
 * `portablePathKey`, as a computer whose disk ignores case and Unicode form finds them.
 */
function throughLink(path: string, target: string, links: ReadonlySet<string>): boolean {
  const at = path.split('/').slice(0, -1).map(portablePathKey);
  const parts = target.split('/').filter((part) => part !== '' && part !== '.');
  return parts.slice(0, -1).some((part) => {
    if (part === '..') at.pop();
    else at.push(portablePathKey(part));
    return part !== '..' && links.has(at.join('/'));
  });
}

/** An entry of a folder as it stood when it was listed: its name on disk, what it is and, for a link, its target. */
export interface HeldEntry { name: string; stat: Stats; target?: string }

/**
 * The entries of the folder `folders` names below `root`, read in that folder held
 * (`inFolder`): a folder on the way that a task turned into a link is never followed.
 */
export function heldEntries(root: string, folders: readonly string[]): HeldEntry[] {
  return inFolder(root, folders, () => readdirSync('.').map((name) => {
    const stat = lstatSync(name);
    return { name, stat, ...(stat.isSymbolicLink() ? { target: readlinkSync(name) } : {}) };
  }));
}

/**
 * Opens the regular file `name` of the folder `folders` names below `root` read-only, without
 * following a link at its place, and checks that the file opened is the one now at that place
 * inside `root`, so no folder on the way was a link out of it. A file with another hard link
 * may share its content with a file outside the folder (§11.1) and is refused as well. `path`
 * names the file in the failure.
 */
export async function openInFolder(root: string, folders: readonly string[], name: string, path: string)
  : Promise<{ handle: FileHandle; size: number; mode: number }> {
  requireEntryName(name);
  // A pipe put in its place does not hold the open.
  const handle = await open(join(root, ...folders, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let checked = false;
  try {
    const opened = await handle.stat({ bigint: true });
    const here = inFolder(root, folders, () => lstatSync(name, { bigint: true, throwIfNoEntry: false }));
    if (!opened.isFile() || opened.nlink > 1n || !here || here.ino !== opened.ino || here.dev !== opened.dev) {
      throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not a file`);
    }
    checked = true;
    return { handle, size: Number(opened.size), mode: Number(opened.mode) };
  } finally {
    if (!checked) await handle.close();
  }
}

/** The SHA-256 of `size` bytes read from `handle` at its start; null when it holds fewer. */
export async function digestHandle(handle: FileHandle, size: number): Promise<string | null> {
  const hash = createHash('sha256');
  const bytes = Buffer.alloc(1024 * 1024);
  for (let position = 0; position < size;) {
    const { bytesRead } = await handle.read(bytes, 0, Math.min(bytes.length, size - position), position);
    if (bytesRead === 0) return null;
    hash.update(bytes.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest('hex');
}

/** Reads a file of the folder through `openInFolder`: its size, mode and digest. */
export async function readInFolder(root: string, folders: readonly string[], name: string, path: string) {
  const file = await openInFolder(root, folders, name, path);
  try {
    const sha256 = await digestHandle(file.handle, file.size);
    if (sha256 === null) throw new RpcFailure(RpcErrorCode.invalidParams, `${path} changed while it was read`);
    return { size: file.size, mode: file.mode, sha256 };
  } finally {
    await file.handle.close();
  }
}

/** The file downloads one computer may have offered and not yet finished at a time. */
export const MAX_PENDING_DOWNLOADS = 64;

/**
 * Offers a file of a task's folder for download, served from a handle opened read-only now:
 * the computer gets the file as it was when it asked, and nothing is copied on the server. A
 * file written over in place afterwards is not sent: its download stops as `changed`.
 */
export async function offerFolderFile(transfers: TransferRegistry, deviceId: string, root: string, path: string) {
  const folders = namesInside(root, path);
  const name = folders.pop()!;
  const stat = inFolder(root, folders, () => lstatSync(name, { throwIfNoEntry: false }));
  if (!stat) throw new RpcFailure(RpcErrorCode.notFound, 'File not found');
  if (!stat.isFile() || stat.nlink > 1) throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not a file`);
  return transfers.offerHandleDownload(deviceId, MAX_PENDING_DOWNLOADS, async () => {
    const { handle, size } = await openInFolder(root, folders, name, path);
    let sha256: string | null = null;
    try {
      sha256 = await digestHandle(handle, size);
      if (sha256 === null) throw new RpcFailure(RpcErrorCode.invalidParams, `${path} changed while it was read`);
      return { handle, size, sha256 };
    } finally {
      if (sha256 === null) await handle.close();
    }
  });
}

interface ManifestRow { path: string; kind: 'file' | 'symlink'; size: number; sha256: string; executable: number; link_target: string | null }

export function createResults(store: Store, transfers: TransferRegistry) {
  const turnRecords = createTurnRecords(store);
  function conversation(conversationId: string) {
    rejectReservedConversationId(conversationId);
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
      const runId = store.db.prepare(`SELECT ${LAST_ENDED_RUN_SQL} AS id FROM conversations WHERE id = ?`).get(conversationId)!.id as string | null;
      const runIds = store.db.prepare(`SELECT id FROM runs WHERE conversation_id = ? AND ended_at IS NOT NULL AND compaction IS NULL
        AND rowid > COALESCE((SELECT a.rowid FROM runs a JOIN conversations c ON c.applied_run_id = a.id WHERE c.id = ?), 0) ORDER BY rowid`)
        .all(conversationId, conversationId).map(({ id }) => String(id));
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
      const valid = changes.filter((change) => {
        if (changeSchema.safeParse(change).success) return true;
        excluded.push({ path: change.path, reason: 'linkTarget' in change ? 'linkOutside' : 'unportableName' });
        return false;
      });
      return { revision: workspace.revision, ...(runId !== null && { runId }), runIds, changes: valid.sort(byPath),
        excluded: excluded.sort(byPath).map((entry) => ({ name: shownName(entry.path), reason: entry.reason })) };
    },

    /** What the runs of the task changed or made, as the folder holds it now (`results.files`). */
    async files(conversationId: string): Promise<z.input<(typeof methods)['results.files']['result']>> {
      const workspace = conversation(conversationId);
      if (workspace.kind === 'cloudFolder') throw new RpcFailure(RpcErrorCode.invalidParams, 'A cloud folder stays on the server');
      const changed = new Set(turnRecords.changedPaths(conversationId).flatMap((path) => namesInTask(path)?.map(nameKey).join('/') ?? []));
      if (changed.size === 0) return { files: [] };
      const { entries } = await listFolder(workspace.root);
      return { files: [...entries].filter(([path, entry]) => entry.kind === 'file' && changed.has(path))
        .map(([path, { size, sha256, executable }]) => ({ path, size, sha256, executable })).sort(byPath) };
    },

    async get(deviceId: string, conversationId: string, path: string) {
      const workspace = conversation(conversationId);
      // The list holds such a name back: no computer writes it, under the same rule.
      if (!path.split('/').every(isPortableName)) {
        throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not a name every computer can hold`);
      }
      const { header, sha256, size } = await offerFolderFile(transfers, deviceId, workspace.root, path);
      return { ...header, sha256, size, revision: workspace.revision };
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
      store.db.prepare(`UPDATE conversations SET write_back_pending = 0, applied_run_id = ${LAST_ENDED_RUN_SQL} WHERE id = ?`).run(params.conversationId);
      return { ok: true as const };
    },
  };
}

export type Results = ReturnType<typeof createResults>;

export function registerResultMethods(router: MethodRouter, results: Results): void {
  router.register('results.changes', (params) => results.changes(params.conversationId));
  router.register('results.files', (params) => results.files(params.conversationId));
  router.register('results.get', (params, context) => results.get(context.device.deviceId, params.conversationId, params.path));
  router.registerCommand('results.applied', ({ conversationId }) => ({ conversationId, kind: 'results.applied' }), (params, context) => results.applied(context.device.deviceId, params));
}
