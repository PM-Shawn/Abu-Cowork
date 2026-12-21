/**
 * Memdir Types — file-based persistent memory system (aligned with Claude Code).
 *
 * Each memory is a standalone .md file with YAML frontmatter:
 *   ~/.abu/memory/              — global memories (no workspace)
 *   ~/.abu/projects/<key>/memory/ — per-workspace memories
 *
 * MEMORY.md in each directory is the index (always injected into system prompt).
 */

import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

/** Memory type taxonomy (4 types, aligned with CC) */
export type MemoryType = 'user' | 'feedback' | 'project' | 'reference';

export function isMemoryType(value: unknown): value is MemoryType {
  return value === 'user' || value === 'feedback' || value === 'project' || value === 'reference';
}

export function isMemoryFilename(filename: string): boolean {
  return /^[^/]+\.md$/i.test(filename) && filename.toLowerCase() !== MEMORY_INDEX_FILENAME.toLowerCase();
}

export function assertMemoryFilename(filename: string): void {
  if (typeof filename !== 'string' || !isMemoryFilename(filename) || /[\\:\p{Cc}]/u.test(filename)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(filename)) {
    throw new Error('Invalid memory filename');
  }
}

export interface MemoryConfirmation {
  filename: string;
  identity: string;
  digest: string;
}

/** How this memory was created */
export type MemorySource = 'agent_explicit' | 'auto_flush' | 'user_manual';

/**
 * YAML frontmatter parsed from a memory .md file.
 *
 * ```yaml
 * ---
 * name: Avoid force-deleting files
 * description: User requires confirmation before any delete operation
 * type: feedback
 * source: agent_explicit
 * created: 1712000000000
 * updated: 1712000000000
 * accessCount: 3
 * private: false
 * ---
 * ```
 */
export interface MemoryFrontmatter {
  name: string;
  description: string;
  type: MemoryType;
  source: MemorySource;
  created: number;
  updated: number;
  /** @deprecated v0.15+: kept for backward compat / telemetry only; UI no longer surfaces it. */
  accessCount: number;
  /**
   * Private memory: never included in the per-turn relevant-memories
   * injection. Only readable via explicit read_memory tool calls, where
   * the tool result carries a restraint reminder.
   */
  private: boolean;
}

/**
 * Lightweight header returned by scan (no body content loaded).
 * Used for index listing, relevance scoring, and manifest display.
 */
export interface MemoryHeader {
  /** Digest of the bytes read for a conditional write on the server. */
  sha256?: string;
  identity?: string;
  /** Digest at scan time for conditional writes. */
  digest?: string;
  contentHash?: string;
  /** Filename relative to memory directory (e.g. "feedback_no_delete.md") */
  filename: string;
  /** Absolute path on disk */
  filePath: string;
  /** Parsed frontmatter fields */
  name: string;
  description: string;
  type: MemoryType;
  source: MemorySource;
  created: number;
  updated: number;
  /** @deprecated v0.15+: see MemoryFrontmatter.accessCount */
  accessCount: number;
  /** Whether this memory is excluded from auto-injection (see MemoryFrontmatter.private) */
  private: boolean;
}

/**
 * Full memory file: header + body content.
 */
export interface MemoryFile extends MemoryHeader {
  /** Markdown body (everything after the frontmatter) */
  content: string;
}

/** Constraints */
export const MEMORY_INDEX_FILENAME = 'MEMORY.md';
export const PRIVATE_MEMORY_NAME = 'Private memory';
export const PRIVATE_MEMORY_DESCRIPTION = 'Private details available on explicit request.';

export function memoryLine(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/gu, ' ');
}

export function memoryPrefix(text: string, length: number): string {
  return Array.from(text).slice(0, length).join('');
}

export function oldDefault(value: string, body: string, length: number): boolean {
  // Older descriptions counted UTF-16 units, including partial characters encoded as U+FFFD.
  const legacy = body.slice(0, length).replace(/[\uD800-\uDBFF]$/u, '\uFFFD');
  return [memoryPrefix(body, length), legacy].some(prefix =>
    value === prefix.split(/[\r\n\u2028\u2029]/u, 1)[0].trim() || value === memoryLine(prefix).trim());
}

export interface PendingMemoryAudit {
  workspacePath: string | null;
  filenameHash: string;
  beforeMigration: boolean;
}
export const MAX_INDEX_LINES = 200;
export const MAX_INDEX_BYTES = 25_000;
export const MAX_MEMORY_FILES = 200;
export const MAX_MEMORY_FILE_BYTES = 4_000;

export function formatIndexLine(filename: string, description: string, isPrivate: boolean): string {
  const lock = isPrivate ? ' 🔒' : '';
  return `- [${filename}](${filename})${lock} — ${description}`;
}

export function formatMemoryIndex(headers: Pick<MemoryHeader, 'filename' | 'description' | 'private'>[]): string {
  const lines = headers.slice(0, MAX_INDEX_LINES - 2).map(h => formatIndexLine(h.filename, h.description, h.private));
  return ['# Memory Index', '', ...lines, ''].join('\n');
}

// A separator in a legacy name or description can precede the writer's fixed suffix.
const writerSuffix = /^type: .*\r?\nsource: .*\r?\ncreated: .*\r?\nupdated: .*\r?\naccessCount: .*\r?\nprivate: (.*)\r?\n---\r?$/gmu;

/** Abu stores literal, unquoted fields. The last occurrence supplies both the value and its line. */
export function parseMemoryFile(raw: string) {
  const lines = raw.split('\n');
  if (lines[0].trim() !== '---') return null;
  const fields: Record<string, string> = Object.create(null);
  const positions: Record<string, number> = Object.create(null);
  const suffixes = raw.matchAll(writerSuffix);
  const suffix = suffixes.next().value;
  // A complete example can occur in either the description or the body.
  // Leave the file untouched if any of several possible endings marks it private.
  if (suffix) {
    for (const candidate of suffixes) {
      if (parseBoolField(suffix[1]) || parseBoolField(candidate[1])) return null;
    }
  }
  const legacyEnd = suffix ? raw.slice(0, suffix.index).split('\n').length - 1 + 6 : 0;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '---') {
      // A quoted public example in the body cannot override a private header.
      const bodyBoundary = parseBoolField(fields.private)
        || (lines[i + 1]?.trim() === '' && /^(false|no|0)$/iu.test(suffix?.[1].trim() ?? ''));
      if (i < legacyEnd && !bodyBoundary) continue;
      if (!fields.name || (fields.private !== undefined && !/^(true|yes|1|false|no|0)$/iu.test(fields.private))) return null;
      // The writer adds one framing newline on each side. Leading spaces count in old defaults.
      const content = lines.slice(i + 1).join('\n').replace(/^\r?\n/, '').replace(/\r?\n$/, '');
      return { fields, positions, headerEnd: i, content };
    }
    const colonIdx = line.indexOf(':');
    if (colonIdx > 0) {
      const key = line.slice(0, colonIdx).trim();
      const value = line.slice(colonIdx + 1).trim();
      fields[key] = value;
      positions[key] = i;
    }
  }
  return null;
}

export type ParsedMemory = NonNullable<ReturnType<typeof parseMemoryFile>>;

export function updateMemoryHeader(raw: string, parsed: ParsedMemory,
  changes: Partial<MemoryFrontmatter> | Record<string, string>) {
  const lines = raw.split('\n');
  const additions: string[] = [];
  for (const [key, value] of Object.entries(changes)) {
    const position = parsed.positions[key];
    const line = key + ': ' + value + (lines[position ?? 0].endsWith('\r') ? '\r' : '');
    if (position === undefined) additions.push(line);
    else lines[position] = line;
  }
  const legacy = lines.slice(1, parsed.headerEnd).some(line => line.trim() === '---');
  lines.splice(legacy ? parsed.headerEnd - 6 : parsed.headerEnd, 0, ...additions);
  return lines.join('\n');
}

export function recordMemoryAccess(raw: string, parsed: ParsedMemory, updated: number) {
  return updateMemoryHeader(raw, parsed, { accessCount: (Number(parsed.fields.accessCount) || 0) + 1, updated });
}

export function parseBoolField(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === 'true' || normalized === 'yes' || normalized === '1';
}

/** Filename-safe ID generator (same convention as the rest of Abu) */
export function generateMemoryId(): string {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
}

/**
 * Generate a filesystem-safe filename from type + name.
 * Example: "feedback", "no force delete" → "feedback_no_force_delete.md"
 */
export function toMemoryFilename(type: MemoryType, name: string, content = ''): string {
  if (!isMemoryType(type)) throw new Error('Invalid memory type');
  const safe = name
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '_')  // allow CJK chars
    .replace(/^_|_$/g, '')
    .slice(0, 60);
  const key = safe || bytesToHex(sha256(JSON.stringify([type, content]))).slice(0, 32);
  return `${type}_${key}.md`;
}
