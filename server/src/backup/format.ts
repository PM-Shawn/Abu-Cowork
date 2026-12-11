import { createHash } from 'node:crypto';
import { createReadStream, realpathSync, statfsSync, type Stats } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import { Header, ReadEntry, WriteEntryTar } from 'tar';
import { RpcErrorCode } from '@abu/protocol';
import { z } from 'zod';
import { RpcFailure } from '../link/rpcFailure';
import { fileBytes, isUnreadableEntry } from '../daemon/storage';
import { taskFolderConflict } from '../env/taskFolders';
import type { Store } from '../store/store';

export const payloadRoots = ['abu.db', 'secrets/master.key', 'home/.abu', 'conversations', 'workspaces', 'cloud-folders', 'shares'] as const;
export const outerMembers = ['format.json', 'identity.age', 'payload.age'] as const;
export const stagingMarker = '.abu-backup-staging-v1';
const uint = z.number().int().nonnegative();
export const entryOverhead = 4096;
export const backupFormat = z.strictObject({
  version: z.literal(2), backupId: z.uuid(), createdAt: uint, serverId: z.string().min(1),
  originalSize: uint, entryCount: z.int().positive(),
}).refine(format => format.entryCount <= Math.floor(format.originalSize / entryOverhead), 'Invalid backup entry count');
export const memberSchema = z.strictObject({
  path: z.string().min(1), type: z.enum(['File', 'Directory', 'SymbolicLink']), size: uint,
  sha256: z.string().regex(/^[a-f0-9]{64}$/), link: z.string().optional(),
});
// FIFOs, sockets and devices inside task folders are listed, never opened or saved.
export const skippedSchema = z.strictObject({
  path: z.string().min(1), type: z.enum(['FIFO', 'Socket', 'CharacterDevice', 'BlockDevice']),
});
export const backupManifest = z.strictObject({
  backupId: z.uuid().optional(), productVersion: z.string().min(1), schemaVersion: uint, members: z.array(memberSchema), skipped: z.array(skippedSchema),
});
export type Member = z.infer<typeof memberSchema>;
export type Skipped = z.infer<typeof skippedSchema>;
export type Format = z.infer<typeof backupFormat>;
export type Manifest = z.infer<typeof backupManifest>;

const activeOperations = new Set<string>();
export function backupBusy(store: Store): boolean { return activeOperations.has(store.dataDir); }

export async function withBackupOperation<T>(store: Store, work: () => Promise<T>): Promise<T> {
  if (backupBusy(store)) throw new RpcFailure(RpcErrorCode.requestConflict, '备份或恢复正在进行');
  activeOperations.add(store.dataDir);
  try { return await work(); }
  finally { activeOperations.delete(store.dataDir); }
}

export const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

export async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

export function diskAvailable(dir: string): number {
  const { bavail, bsize } = statfsSync(dir);
  return bavail * bsize;
}

/** Bytes a backup copies: each path at its full length, since the archive stores sparse files whole. */
export function dataSize(store: Store): number {
  try {
    return payloadRoots.reduce((sum, root) => sum + fileBytes(join(store.dataDir, root), {
      entryOverhead, content: true, checkReadableFiles: root === 'workspaces' || root === 'cloud-folders',
    }), entryOverhead)
      + fileBytes(join(store.dataDir, 'abu.db-wal'), { content: true });
  } catch (error) {
    if (isUnreadableEntry(error) && error.path) backupReadFailure(store, relative(store.dataDir, error.path), error);
    throw error;
  }
}

export function backupReadFailure(store: Store, path: string, error: unknown): never {
  // envctl opened every task folder to the server account before the backup; a task that closes
  // one again meanwhile refuses this backup alone, like a task changing a folder while it is opened.
  if (inTaskFolder(path, true) && error instanceof Error && 'code' in error && error.code === 'EACCES') {
    throw new RpcFailure(RpcErrorCode.requestConflict, taskFolderConflict);
  }
  const [root, id] = path.split('/');
  if (id && ['workspaces', 'cloud-folders', 'conversations'].includes(root) && isUnreadableEntry(error)) {
    const owners = root === 'conversations' ? [id] : store.db.prepare(
      "SELECT id FROM conversations WHERE COALESCE(workspace_id,id)=? AND (COALESCE(workspace_kind,'')='cloudFolder')=? ORDER BY id"
    ).all(id, Number(root === 'cloud-folders')).map(row => row.id);
    throw new Error('任务文件夹里有无法读取的内容：' + (owners.join(', ') || id) + ' (' + path + ')', { cause: error });
  }
  throw error;
}

export function measureBackupUsage(store: Store, bucket: 'auto' | 'staging' | 'undo', dataDir = store.dataDir): void {
  const bytes = fileBytes(join(dataDir, 'backups', bucket));
  store.db.prepare(`INSERT INTO storage_usage(scope,scope_id,bytes,updated_at) VALUES('backup',?,?,?)
    ON CONFLICT(scope,scope_id) DO UPDATE SET bytes=excluded.bytes,updated_at=excluded.updated_at`)
    .run(bucket, bytes, store.now());
}

export function requireSpace(available: number, required: number): void {
  if (!Number.isSafeInteger(required) || available < required) throw new RpcFailure(RpcErrorCode.invalidParams, '服务器剩余空间不足');
}

export function allowedMember(path: string): boolean {
  return !path.includes('\\') && !path.includes('\0') && path.split('/').every(p => p && p !== '.' && p !== '..')
    && payloadRoots.some(root => path === root || (root !== 'abu.db' && root !== 'secrets/master.key' && path.startsWith(root + '/')));
}

const taskFolder = /^(?:workspaces|cloud-folders)\/[^/]+/u;

/** True for an entry inside a task or cloud folder, and with `self` for the folder itself. */
export function inTaskFolder(path: string, self = false): boolean {
  const match = taskFolder.exec(path);
  return match !== null && (self || path.length > match[0].length);
}

/**
 * Tasks write as their own account with the abu group as a supplementary group, so restored
 * task folders give that group what the owner has: directories 02770, files 0660 or 0770.
 */
export function taskFolderMode(type: 'Directory' | 'File', executable: boolean): number {
  return type === 'Directory' ? 0o2770 : executable ? 0o770 : 0o660;
}

export function specialType(stat: Stats): Skipped['type'] {
  if (stat.isFIFO()) return 'FIFO';
  if (stat.isSocket()) return 'Socket';
  if (stat.isCharacterDevice()) return 'CharacterDevice';
  if (stat.isBlockDevice()) return 'BlockDevice';
  throw new Error('Unexpected file type');
}

export function checkLink(path: string, target: string): void {
  const root = payloadRoots.find(root => path.startsWith(root + '/'));
  const resolved = posix.join(posix.dirname(path), target);
  if (!root || !target || posix.isAbsolute(target) || target.includes('\\') || target.includes('\0')
    || (resolved !== root && !resolved.startsWith(root + '/'))) throw new Error('Unsupported backup symbolic link: ' + path);
}

export function verifyResolvedLink(directory: string, path: string): void {
  const root = payloadRoots.find(root => path.startsWith(root + '/'));
  if (!root) throw new Error('Unsupported backup symbolic link: ' + path);
  const boundary = join(realpathSync.native(directory), root);
  const resolved = realpathSync.native(join(directory, path));
  if (resolved !== boundary && !resolved.startsWith(boundary + sep)) throw new Error('Unsupported backup symbolic link: ' + path);
}

export async function* tarMember(
  meta: { path: string; type: Member['type']; size: number; mode: number; linkpath?: string },
  source: Iterable<Buffer> | AsyncIterable<Buffer> = [],
): AsyncGenerator<Buffer> {
  const input = new ReadEntry(new Header(meta));
  const output = new WriteEntryTar(input, { strict: true, noMtime: true });
  try {
    const initial = output.read();
    if (initial) yield initial;
    for await (const bytes of source) {
      input.write(bytes);
      const written = output.read();
      if (written) yield written;
    }
    if (input.remain !== 0) throw new Error('Backup member changed size: ' + meta.path);
    input.end();
    const final = output.read();
    if (final) yield final;
  } finally { input.destroy(); output.destroy(); }
}

export function entryType(entry: ReadEntry): Member['type'] {
  if (entry.type === 'File' || entry.type === 'SymbolicLink' || entry.type === 'Directory') return entry.type;
  throw new Error('Unsupported backup member type: ' + entry.type);
}
