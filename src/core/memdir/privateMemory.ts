import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { memoryIndex, updateFields, type MemoryEntry } from './memoryEntry';
import { oldDefault, PRIVATE_MEMORY_DESCRIPTION, PRIVATE_MEMORY_NAME, type MemoryHeader } from './types';

export const memoryHash = (text: string) => bytesToHex(sha256(text));
export const isPrivateFilename = (filename: string) => /^private_[a-f0-9]{32}\.md$/.test(filename);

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

export function privateContent(entry: MemoryEntry): string {
  const { name, description } = entry.fields;
  const changes: Record<string, string> = {};
  if (!entry.isPrivate) changes.private = 'true';
  if (oldDefault(name, entry.content, 40)) changes.name = PRIVATE_MEMORY_NAME;
  if (!description || oldDefault(description, entry.content, 80)) changes.description = PRIVATE_MEMORY_DESCRIPTION;
  return updateFields(entry, changes);
}
