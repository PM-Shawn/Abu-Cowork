import { createHash } from 'node:crypto';
import { createReadStream, statfsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { Header, ReadEntry, WriteEntryTar } from 'tar';
import { RpcErrorCode } from '@abu/protocol';
import { z } from 'zod';
import { RpcFailure } from '../link/rpcFailure';
import { fileBytes } from '../daemon/storage';
import type { Store } from '../store/store';

export const payloadRoots = ['abu.db', 'secrets/master.key', 'home/.abu', 'conversations', 'workspaces', 'cloud-folders', 'shares'] as const;
export const outerMembers = ['format.json', 'identity.age', 'payload.age'] as const;
export const stagingMarker = '.abu-backup-staging-v1';
const uint = z.number().int().nonnegative();
export const backupFormat = z.strictObject({ version: z.literal(1), createdAt: uint, serverId: z.string().min(1), originalSize: uint });
export const memberSchema = z.strictObject({
  path: z.string().min(1), type: z.enum(['File', 'Directory', 'SymbolicLink']), size: uint,
  sha256: z.string().regex(/^[a-f0-9]{64}$/), link: z.string().optional(),
});
export const backupManifest = z.strictObject({ productVersion: z.string().min(1), schemaVersion: uint, members: z.array(memberSchema) });
export type Member = z.infer<typeof memberSchema>;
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

export function dataSize(store: Store): number {
  return payloadRoots.reduce((sum, root) => sum + fileBytes(join(store.dataDir, root)), 0) + fileBytes(join(store.dataDir, 'abu.db-wal'));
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

export function checkLink(path: string, target: string): void {
  const root = payloadRoots.find(root => path.startsWith(root + '/'));
  const resolved = posix.join(posix.dirname(path), target);
  if (!root || !target || posix.isAbsolute(target) || target.includes('\\') || target.includes('\0')
    || (resolved !== root && !resolved.startsWith(root + '/'))) throw new Error('Unsupported backup symbolic link: ' + path);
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
