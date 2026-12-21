/**
 * Memdir Scan — scan memory directory for .md files and parse frontmatter.
 *
 * Returns MemoryHeader[] sorted by updated time (newest first), capped at MAX_MEMORY_FILES.
 * MEMORY.md (the index) is excluded from scan results.
 */

import { readDir, readTextFile, stat } from '@tauri-apps/plugin-fs';
import { joinPath } from '../../utils/pathUtils';
import type { MemoryHeader, MemoryType, MemorySource } from './types';
import { MEMORY_INDEX_FILENAME, MAX_MEMORY_FILES } from './types';
import { getMemoryDir } from './paths';
import { readMemoryEntry, type MemoryEntry } from './memoryEntry';
import { promptMemoryIndex } from './privateMemory';
import { isMissingPathError } from '@/utils/fsErrors';
import { projectKey } from './projectKey';

const VALID_TYPES: ReadonlySet<string> = new Set(['user', 'feedback', 'project', 'reference']);
const VALID_SOURCES: ReadonlySet<string> = new Set(['agent_explicit', 'auto_flush', 'user_manual']);

/**
 * Scan a memory directory and return headers for all memory files.
 * Excludes MEMORY.md (the index file).
 */
export async function scanMemoryFiles(
  workspacePath?: string | null,
  inspect = false,
  countFiles?: (count: number) => void,
): Promise<MemoryHeader[]> {
  const dir = await getMemoryDir(workspacePath, inspect);

  let dirEntries;
  try {
    dirEntries = await readDir(dir);
  } catch (error) {
    if (countFiles && !isMissingPathError(error)) throw error;
    return []; // Directory doesn't exist yet
  }

  const mdFiles = dirEntries.filter(
    (e) => e.name?.endsWith('.md') && e.name !== MEMORY_INDEX_FILENAME && !e.isDirectory && !e.isSymlink,
  );
  // An invalid or unreadable file still counts after a failed clear.
  countFiles?.(mdFiles.length);

  const headers: MemoryHeader[] = [];

  for (const file of mdFiles.slice(0, MAX_MEMORY_FILES)) {
    const filePath = joinPath(dir, file.name!);
    try {
      const entry = await readMemoryEntry(() => readTextFile(filePath));
      if (entry.status !== 'present') continue;
      const fm = entry.fields;

      // Fallback: use file stat for timestamps if frontmatter missing them
      let created = Number(fm.created) || 0;
      let updated = Number(fm.updated) || 0;
      if (!created || !updated) {
        try {
          const s = await stat(filePath);
          if (!created && s.mtime) created = s.mtime.getTime();
          if (!updated && s.mtime) updated = s.mtime.getTime();
        } catch { /* ignore stat errors */ }
      }

      headers.push(memoryHeader(filePath, entry, created, updated));
    } catch {
      // Skip unreadable files
    }
  }

  // Sort by updated time (newest first)
  headers.sort((a, b) => b.updated - a.updated);
  return headers;
}

// ── In-memory scan cache ──
//
// scanMemoryFiles() does N+1 fs reads (one per .md file). For Phase 2
// relevant-memory injection it runs every turn — caching avoids paying that
// per turn while the memory set is unchanged. TTL is short enough that
// stale reads after manual file edits self-heal within minutes; write paths
// (writeMemory / deleteMemory / clearAllMemories) actively invalidate to
// avoid showing pre-write state to the next turn.
//
// Per `feedback_ttl_cache_needs_caller.md`: TTL caches must have a sync
// invalidation path. invalidateScanCache() is exported and called by write.ts.

const SCAN_TTL_MS = 5 * 60 * 1000;
const scanCache = new Map<string, { headers: MemoryHeader[]; expiresAt: number }>();

function cacheKey(workspacePath: string | null | undefined): string {
  return workspacePath ? projectKey(workspacePath) : '__global__';
}

/**
 * Cached variant of scanMemoryFiles. Use this from hot paths (per-turn
 * injection); use the raw scanMemoryFiles when freshness matters more
 * than latency (settings UI, manual refresh).
 */
export async function scanMemoryFilesCached(workspacePath?: string | null): Promise<MemoryHeader[]> {
  const key = cacheKey(workspacePath);
  const cached = scanCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.headers;
  }
  const headers = await scanMemoryFiles(workspacePath);
  scanCache.set(key, { headers, expiresAt: Date.now() + SCAN_TTL_MS });
  return headers;
}

/**
 * Drop the cached headers for a workspace (or global). Called by write
 * operations so the next read sees the updated set.
 */
export function invalidateScanCache(workspacePath?: string | null): void {
  scanCache.delete(cacheKey(workspacePath));
}

/** Test-only: clear the entire cache. */
export function _resetScanCache(): void {
  scanCache.clear();
}

/**
 * Read a single memory file fully (header + body content).
 */
export async function readMemoryFile(filePath: string): Promise<{ header: MemoryHeader; content: string } | null> {
  const entry = await readMemoryEntry(() => readTextFile(filePath));
  if (entry.status !== 'present') return null;
  return { header: memoryHeader(filePath, entry), content: entry.content };
}

export function memoryHeader(filePath: string, entry: MemoryEntry,
  created = Number(entry.fields.created), updated = Number(entry.fields.updated)): MemoryHeader {
  const fm = entry.fields;
  return {
    filename: filePath.split('/').pop() || '',
    filePath,
    name: fm.name,
    description: fm.description || fm.name,
    type: VALID_TYPES.has(fm.type) ? (fm.type as MemoryType) : 'project',
    source: VALID_SOURCES.has(fm.source) ? (fm.source as MemorySource) : 'user_manual',
    created: created || Date.now(),
    updated: updated || Date.now(),
    accessCount: Number(fm.accessCount) || 0,
    private: entry.isPrivate,
  };
}

/** A stale on-disk index can still refer to a deleted private filename. */
export async function loadMemoryIndex(workspacePath?: string | null): Promise<string> {
  return promptMemoryIndex(await scanMemoryFiles(workspacePath));
}

/**
 * Format a manifest of memory files for display or LLM context.
 * Example: "- [feedback] no_force_delete.md (2026-04-09): User requires confirmation before delete"
 */
export function formatMemoryManifest(headers: MemoryHeader[]): string {
  return headers
    .map((h) => {
      const date = new Date(h.updated).toISOString().split('T')[0];
      return `- [${h.type}] ${h.filename} (${date}): ${h.description}`;
    })
    .join('\n');
}
