import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { memoryIndex, updateFields, type MemoryEntry } from './memoryEntry';
import { isMemoryFilename, oldDefault, PRIVATE_MEMORY_DESCRIPTION, PRIVATE_MEMORY_NAME, type MemoryHeader } from './types';

export const memoryHash = (text: string) => bytesToHex(sha256(text));
export function memoryIdentity(info: { dev: bigint; ino: bigint; birthtimeNs: bigint; ctimeNs: bigint }) {
  return memoryHash([info.dev, info.ino, info.birthtimeNs, info.ctimeNs].join(':'));
}
export const memoryContentHash = (entry: MemoryEntry) =>
  memoryHash(JSON.stringify([entry.fields.name, entry.fields.description, entry.content]));
/** Reading a note updates two fields without changing its sync version. */
export function memorySyncHash(entry: MemoryEntry) {
  const fields = Object.entries(entry.fields).filter(([key]) => key !== 'accessCount' && key !== 'updated');
  return memoryHash(JSON.stringify([memoryContentHash(entry), fields]));
}
export const isPrivateFilename = (filename: string) =>
  isMemoryFilename(filename) && /^private_[a-f0-9]{32}$/.test(filename.slice(0, -3));

export function promptMemoryIndex(headers: MemoryHeader[]): string {
  const visible = headers.filter(h => !h.private || isPrivateFilename(h.filename));
  return visible.length ? memoryIndex(visible) : '';
}

export function privateFilename(original: string, created?: string | number, conflictHash?: string): string {
  if (!conflictHash && isPrivateFilename(original)) return original;
  const valid = /^\d+$/.test(String(created)) && Number.isSafeInteger(Number(created)) && Number(created) > 0;
  const key = original + (valid ? '\0' + created : '') + (conflictHash ? '\0' + conflictHash : '');
  return 'private_' + memoryHash(key).slice(0, 32) + '.md';
}

export function memoryCollisionFilename(filename: string, n: number, privateCreated?: string): string {
  if (privateCreated !== undefined) return privateFilename(filename, privateCreated, String(n));
  const prefix = filename.indexOf('_') + 1;
  const suffix = '_' + n;
  return filename.slice(0, -3).slice(0, prefix + 60 - suffix.length) + suffix + '.md';
}

export function privateContent(entry: MemoryEntry): string {
  const { name, description } = entry.fields;
  const changes: Record<string, string> = {};
  if (!entry.isPrivate) changes.private = 'true';
  if (oldDefault(name, entry.content, 40)) changes.name = PRIVATE_MEMORY_NAME;
  if (!description || oldDefault(description, entry.content, 80)) changes.description = PRIVATE_MEMORY_DESCRIPTION;
  return updateFields(entry, changes);
}
