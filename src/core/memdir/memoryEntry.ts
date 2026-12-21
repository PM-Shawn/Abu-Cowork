import { isMissingPathError } from '@/utils/fsErrors';
import { isMemoryType, MAX_INDEX_LINES, type MemoryHeader, type MemorySource } from './types';

// The legacy writer allowed separators in names and descriptions before these six fields.
const writerSuffix = /^type: .*\r?\nsource: .*\r?\ncreated: .*\r?\nupdated: .*\r?\naccessCount: .*\r?\nprivate: (.*)\r?\n---\r?$/mu;

// Abu writes flat, unquoted fields. Values can contain colons and YAML punctuation.
function parseFrontmatter(text: string) {
  const lines = text.split('\n');
  if (lines[0]?.trim() !== '---') return;

  const result: Record<string, string> = Object.create(null);
  const suffix = writerSuffix.exec(text);
  const legacyEnd = suffix ? text.slice(0, suffix.index).split('\n').length - 1 + 6 : 0;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '---') {
      // The writer separates the body with a blank line. A public example there
      // cannot override a private header.
      const bodyBoundary = lines[i + 1]?.trim() === '' && memoryPrivacy(suffix?.[1]) === false;
      if (i < legacyEnd && !bodyBoundary) continue;
      // Remove only the writer's framing newlines. Spaces count in old defaults.
      const content = lines.slice(i + 1).join('\n').replace(/^\r?\n/, '').replace(/\r?\n$/, '');
      return { fields: result, headerEnd: i, content };
    }
    const colonIdx = line.indexOf(':');
    if (colonIdx > 0) {
      const key = line.slice(0, colonIdx).trim();
      const value = line.slice(colonIdx + 1).trim();
      result[key] = value;
    }
  }
}

function memoryPrivacy(value: string | undefined): boolean | undefined {
  if (value === undefined) return false;
  switch (value.trim().toLowerCase()) {
    case 'true':
    case 'yes':
    case '1':
      return true;
    case 'false':
    case 'no':
    case '0':
      return false;
    default:
      return undefined;
  }
}

export async function readMemoryEntry(read: () => Promise<string>) {
  const [result] = await Promise.allSettled([read()]);
  if (result.status === 'rejected') {
    if (isMissingPathError(result.reason)) return { status: 'missing' } as const;
    return { status: 'unreadable', error: result.reason as unknown } as const;
  }
  const parsed = parseFrontmatter(result.value);
  const isPrivate = memoryPrivacy(parsed?.fields.private);
  if (!parsed?.fields.name || isPrivate === undefined) {
    return { status: 'invalid' } as const;
  }
  return { status: 'present', ...parsed, isPrivate, raw: result.value } as const;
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

/** Replace only header fields, keeping the body and all other lines byte-for-byte. */
export function updateFields(entry: MemoryEntry, changes: Record<string, string>): string {
  const lines = entry.raw.split('\n');
  const end = lines[0].endsWith('\r') ? '\r' : '';
  for (const [field, value] of Object.entries(changes)) {
    let found = false;
    for (let i = entry.headerEnd - 1; i > 0; i--) {
      const colon = lines[i].indexOf(':');
      if (colon < 1 || lines[i].slice(0, colon).trim() !== field) continue;
      lines[i] = field + ': ' + value + end;
      found = true;
      break;
    }
    if (!found) {
      const legacy = lines.slice(1, entry.headerEnd).some(line => line.trim() === '---');
      lines.splice(legacy ? entry.headerEnd - 6 : entry.headerEnd, 0, field + ': ' + value + end);
    }
  }
  return lines.join('\n');
}

export function formatIndexLine(filename: string, description: string, isPrivate: boolean): string {
  const lock = isPrivate ? ' 🔒' : '';
  return `- [${filename}](${filename})${lock} — ${description}`;
}

export function memoryIndex(headers: { filename: string; description: string; private: boolean }[]): string {
  const lines = ['# Memory Index', ''];
  for (const h of headers.slice(0, MAX_INDEX_LINES - 2)) {
    lines.push(formatIndexLine(h.filename, h.description, h.private));
  }
  return lines.join('\n') + '\n';
}
