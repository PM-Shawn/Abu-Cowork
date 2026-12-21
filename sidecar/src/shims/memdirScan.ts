/**
 * Sidecar-local replacement for `src/core/memdir/scan.ts`.
 *
 * `scanMemoryFiles` and `loadMemoryIndex` (subagent path) plus
 * `scanMemoryFilesCached`/`readMemoryFile` (P1-3B-3B addition below) are
 * implemented — the complete set of names any sidecar-reachable caller
 * destructures from the real module across BOTH the subagent and main-loop
 * paths (verified by grep, not assumed): `subagentLoop.ts`'s dynamic
 * `import('../memdir/scan')` destructures `scanMemoryFiles`/
 * `loadMemoryIndex`; `agentLoop.ts`'s own dynamic `await
 * import('../memdir/relevance')` (a NEW finding beyond P1-3a-pre's
 * inventory, this batch — `memdir/relevance.ts` is itself clean/pure
 * except for its OWN static import of `scanMemoryFilesCached`/
 * `readMemoryFile` from `./scan`) reaches `relevance.ts`, whose top-of-file
 * `import { scanMemoryFilesCached, readMemoryFile } from './scan'`
 * resolves through this SAME shim redirect (the `src/core/memdir/scan.ts`
 * → `memdirScan.ts` `SHIM_TARGETS` entry applies to EVERY importer, not
 * just `subagentLoop.ts`'s dynamic one).
 *
 * `@tauri-apps/plugin-fs`'s `readDir`/`readTextFile`/`stat` are replaced
 * with `node:fs/promises` equivalents — same semantic mapping already
 * established by `fsHost.ts` for the P1-2a fs bridge (see that file's
 * module doc): `readdir(dir, { withFileTypes: true })` for `readDir`,
 * `readFile(path, 'utf-8')` for `readTextFile`, `stat(path)` for `stat`
 * (both follow symlinks, matching plugin-fs's `stat()`).
 *
 * Both processes read headers through readMemoryEntry.
 *
 * P1-3d-2 addition: `invalidateScanCache`/`_resetScanCache`. `memdir/write.ts`
 * (reached once `memdirExtractorRun.ts` stopped stubbing out `extractor.ts`)
 * imports both from `./scan`, which resolves through this SAME shim redirect
 * (the `core/memdir/scan.ts` → `memdirScan.ts` `SHIM_TARGETS` entry applies to
 * every importer, not just `subagentLoop.ts`'s). Without these two exports
 * esbuild fails the build outright (named import with no matching export in
 * the shim target) the moment `write.ts` becomes reachable — this isn't a
 * runtime-only gap like the P1-3B-3B additions above, it's a hard build
 * break. Implemented against the SAME module-level `scanCache` Map
 * `scanMemoryFilesCached` already uses below (not a second, drifting cache),
 * verbatim logic ported from the real `scan.ts`.
 */
import * as fs from 'node:fs/promises';
import type { MemoryHeader, MemoryType, MemorySource } from '@/core/memdir/types';
import { MEMORY_INDEX_FILENAME, MAX_MEMORY_FILES } from '@/core/memdir/types';
import { getMemoryDir, joinPath } from './memdirPaths';
import { readMemoryEntry } from '@/core/memdir/memoryEntry';
import { promptMemoryIndex } from '@/core/memdir/privateMemory';
import { isMissingPathError } from '@/utils/fsErrors';
import { projectKey } from '@/core/memdir/projectKey';
import type { ShimThrowKind } from './shimThrowKind';

/**
 * `scanMemoryFiles` rethrows a directory read error other than a missing
 * directory when the caller counts the files, so a clear that could not list
 * the folder reports the failure.
 */
export const SHIM_THROW_KIND: ShimThrowKind = 'input-check';

const VALID_TYPES: ReadonlySet<string> = new Set(['user', 'feedback', 'project', 'reference']);
const VALID_SOURCES: ReadonlySet<string> = new Set(['agent_explicit', 'auto_flush', 'user_manual']);

export async function scanMemoryFiles(
  workspacePath?: string | null,
  inspect = false,
  countFiles?: (count: number) => void,
): Promise<MemoryHeader[]> {
  const dir = await getMemoryDir(workspacePath, inspect);

  let dirEntries;
  try {
    dirEntries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (countFiles && !isMissingPathError(error)) throw error;
    return []; // Directory doesn't exist yet
  }

  const mdFiles = dirEntries.filter(
    (e) => e.name.endsWith('.md') && e.name !== MEMORY_INDEX_FILENAME && e.isFile(),
  );
  countFiles?.(mdFiles.length);

  const headers: MemoryHeader[] = [];

  for (const file of mdFiles.slice(0, MAX_MEMORY_FILES)) {
    const filePath = joinPath(dir, file.name);
    try {
      const entry = await readMemoryEntry(() => fs.readFile(filePath, 'utf-8'));
      if (entry.status !== 'present') continue;
      const fm = entry.fields;

      // Fallback: use file stat for timestamps if frontmatter missing them
      let created = Number(fm.created) || 0;
      let updated = Number(fm.updated) || 0;
      if (!created || !updated) {
        try {
          const s = await fs.stat(filePath);
          if (!created && s.mtime) created = s.mtime.getTime();
          if (!updated && s.mtime) updated = s.mtime.getTime();
        } catch { /* ignore stat errors */ }
      }

      headers.push({
        filename: file.name,
        filePath,
        name: fm.name,
        description: fm.description || fm.name,
        type: VALID_TYPES.has(fm.type) ? (fm.type as MemoryType) : 'project',
        source: VALID_SOURCES.has(fm.source) ? (fm.source as MemorySource) : 'user_manual',
        created: created || Date.now(),
        updated: updated || Date.now(),
        accessCount: Number(fm.accessCount) || 0,
        private: entry.isPrivate,
      });
    } catch {
      // Skip unreadable files
    }
  }

  // Sort by updated time (newest first)
  headers.sort((a, b) => b.updated - a.updated);
  return headers;
}

export async function loadMemoryIndex(workspacePath?: string | null): Promise<string> {
  return promptMemoryIndex(await scanMemoryFiles(workspacePath));
}

// ── Added for P1-3B-3B's memdir/relevance.ts consumer (see module doc) ──

const SCAN_TTL_MS = 5 * 60 * 1000;
const scanCache = new Map<string, { headers: MemoryHeader[]; expiresAt: number }>();

function cacheKey(workspacePath: string | null | undefined): string {
  return workspacePath ? projectKey(workspacePath) : '__global__';
}

/** Verbatim-ported cached variant of scanMemoryFiles — same TTL-cache logic as the real scan.ts. */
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
 * Drop the cached headers for a workspace (or global). Verbatim port of the
 * real `scan.ts`'s `invalidateScanCache` — called by `write.ts` after every
 * write/delete so the next `scanMemoryFilesCached` read sees fresh state.
 */
export function invalidateScanCache(workspacePath?: string | null): void {
  scanCache.delete(cacheKey(workspacePath));
}

/** Test-only: clear the entire cache. Verbatim port of the real `scan.ts`. */
export function _resetScanCache(): void {
  scanCache.clear();
}

/** Verbatim-ported readMemoryFile — reads a single memory file's header + body. */
export async function readMemoryFile(filePath: string): Promise<{ header: MemoryHeader; content: string } | null> {
  try {
    const entry = await readMemoryEntry(() => fs.readFile(filePath, 'utf-8'));
    if (entry.status !== 'present') return null;
    const { fields: fm, content } = entry;

    const filename = filePath.split('/').pop() || '';

    return {
      header: {
        filename,
        filePath,
        name: fm.name,
        description: fm.description || fm.name,
        type: VALID_TYPES.has(fm.type) ? (fm.type as MemoryType) : 'project',
        source: VALID_SOURCES.has(fm.source) ? (fm.source as MemorySource) : 'user_manual',
        created: Number(fm.created) || Date.now(),
        updated: Number(fm.updated) || Date.now(),
        accessCount: Number(fm.accessCount) || 0,
        private: entry.isPrivate,
      },
      content,
    };
  } catch {
    return null;
  }
}
