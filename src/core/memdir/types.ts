/**
 * Memdir Types — file-based persistent memory system (aligned with Claude Code).
 *
 * Each memory is a standalone .md file with YAML frontmatter:
 *   ~/.abu/memory/              — global memories (no workspace)
 *   ~/.abu/projects/<key>/memory/ — per-workspace memories
 *
 * MEMORY.md in each directory is the index (always injected into system prompt).
 */

/** Memory type taxonomy (4 types, aligned with CC) */
export type MemoryType = 'user' | 'feedback' | 'project' | 'reference';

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
export const MAX_INDEX_LINES = 200;
export const MAX_INDEX_BYTES = 25_000;
export const MAX_MEMORY_FILES = 200;
export const MAX_MEMORY_FILE_BYTES = 4_000;
export const PRIVATE_MEMORY_NAME = 'Private memory';
export const PRIVATE_MEMORY_DESCRIPTION = 'Private details available on explicit request.';

export function formatIndexLine(filename: string, description: string, isPrivate: boolean): string {
  const lock = isPrivate ? ' 🔒' : '';
  return `- [${filename}](${filename})${lock} — ${description}`;
}

export function formatMemoryIndex(headers: Pick<MemoryHeader, 'filename' | 'description' | 'private'>[]): string {
  const lines = headers.slice(0, MAX_INDEX_LINES - 2).map(h => formatIndexLine(h.filename, h.description, h.private));
  return ['# Memory Index', '', ...lines, ''].join('\n');
}

export function memoryLine(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/gu, ' ');
}

// A separator in a legacy name or description can precede the writer's fixed suffix.
const writerSuffix = /^type: .*\r?\nsource: .*\r?\ncreated: .*\r?\nupdated: .*\r?\naccessCount: .*\r?\nprivate: .*\r?\n---\r?$/mu;

/** The persisted memdir format uses flat fields. headerEnd points at the closing separator. */
export function parseMemoryFile(raw: string) {
  const lines = raw.split('\n');
  if (lines[0].trim() !== '---') return null;
  const fields: Record<string, string> = Object.create(null);
  let headerEnd = lines[0].length + 1;
  let legacyEnd: number | undefined;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '---') {
      if (legacyEnd === undefined && fields.type === undefined && fields.private === undefined) {
        const tail = writerSuffix.exec(raw.slice(headerEnd));
        if (tail) legacyEnd = headerEnd + tail.index + tail[0].lastIndexOf('---');
      }
      if (legacyEnd === undefined || headerEnd === legacyEnd) {
        if (!fields.name) return null;
        return { fields, headerEnd, content: raw.slice(headerEnd + line.length + 1).trim() };
      }
    }
    const colonIdx = line.indexOf(':');
    if (colonIdx > 0) {
      const key = line.slice(0, colonIdx).trim();
      const value = line.slice(colonIdx + 1).trim();
      if (key === 'private' && !/^(true|yes|1|false|no|0)$/iu.test(value)) return null;
      fields[key] = value;
    }
    headerEnd += line.length + 1;
  }
  return null;
}

export type ParsedMemory = NonNullable<ReturnType<typeof parseMemoryFile>>;

export function updateMemoryHeader(raw: string, parsed: ParsedMemory,
  changes: Partial<Pick<MemoryFrontmatter, 'private' | 'description' | 'updated' | 'accessCount'>>) {
  let header = raw.slice(0, parsed.headerEnd);
  const newline = header.startsWith('---\r\n') ? '\r\n' : '\n';
  for (const [key, value] of Object.entries(changes)) {
    const line = key + ': ' + value;
    if (parsed.fields[key] === undefined) header = header.replace(/^[^\n]*\n/u, opening => opening + line + newline);
    else header = header.replace(new RegExp('^[ \\t]*' + key + '[ \\t]*:[^\\r\\n]*', 'gm'), () => line);
  }
  return header + raw.slice(parsed.headerEnd);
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
export function toMemoryFilename(type: MemoryType, name: string, suffix = ''): string {
  const safe = name
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '_')  // allow CJK chars
    .replace(/^_|_$/g, '')
    .slice(0, 60 - suffix.length);
  return `${type}_${safe || generateMemoryId()}${suffix}.md`;
}
