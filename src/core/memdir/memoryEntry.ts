import { isMissingPathError } from '@/utils/fsErrors';
import { isMemoryType, parseBoolField, parseMemoryFile, updateMemoryHeader, type MemoryHeader, type MemorySource } from './types';

export { formatMemoryIndex as memoryIndex } from './types';

export async function readMemoryEntry(read: () => Promise<string>) {
  const [result] = await Promise.allSettled([read()]);
  if (result.status === 'rejected') {
    if (isMissingPathError(result.reason)) return { status: 'missing' } as const;
    return { status: 'unreadable', error: result.reason as unknown } as const;
  }
  return parseMemoryEntry(result.value);
}

export function parseMemoryEntry(raw: string) {
  const parsed = parseMemoryFile(raw);
  if (!parsed) return { status: 'invalid' } as const;
  return { status: 'present', ...parsed, isPrivate: parseBoolField(parsed.fields.private), raw } as const;
}

export type MemoryEntry = Extract<Awaited<ReturnType<typeof readMemoryEntry>>, { status: 'present' }>;

export function memoryHeader(filePath: string, entry: MemoryEntry,
  created = Number(entry.fields.created), updated = Number(entry.fields.updated)): MemoryHeader {
  const fm = entry.fields;
  const source: MemorySource = fm.source === 'agent_explicit' || fm.source === 'auto_flush'
    ? fm.source : 'user_manual';
  return {
    filename: filePath.slice(filePath.lastIndexOf('/') + 1),
    filePath,
    name: fm.name,
    description: fm.description || fm.name,
    type: isMemoryType(fm.type) ? fm.type : 'project',
    source,
    created: created || Date.now(),
    updated: updated || Date.now(),
    accessCount: Number(fm.accessCount) || 0,
    private: entry.isPrivate,
  };
}

export function updateFields(entry: MemoryEntry, changes: Record<string, string>): string {
  return updateMemoryHeader(entry.raw, entry, changes);
}
