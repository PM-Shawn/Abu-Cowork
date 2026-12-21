/**
 * Memdir Write — write memory files and maintain MEMORY.md index.
 *
 * Two-step write process (aligned with CC):
 *   1. Write the .md file with frontmatter + content
 *   2. Update MEMORY.md index to include a pointer to the new file
 *
 * All writes use a per-directory mutex to prevent concurrent corruption.
 */

import { readDir, readTextFile, remove } from '@tauri-apps/plugin-fs';
import { isMissingPathError } from '@/utils/fsErrors';
import { atomicWrite } from '../../utils/atomicFs';
import { ensureParentDir, joinPath } from '../../utils/pathUtils';
import { scanContent, evaluate, ContentSafetyError } from '../safety/contentGuard';
import { sanitizeMemoryFields } from './sanitize';
import { createLogger } from '../logging/logger';
import { getMemoryDir } from './paths';
import { deleteProjectEntry, markPrivate } from './projectAccess';
import { formatIndexLine, memoryIndex, readMemoryEntry, updateFields, type MemoryEntry } from './memoryEntry';
import { privateFilename, memoryHash, isPrivateFilename } from './privateMemory';
import { scanMemoryFiles, invalidateScanCache, _resetScanCache } from './scan';
import type { MemoryType, MemorySource, MemoryHeader } from './types';
import {
  MEMORY_INDEX_FILENAME,
  MAX_INDEX_LINES,
  MAX_MEMORY_FILES,
  toMemoryFilename,
  generateMemoryId, memoryLine, oldDefault, PRIVATE_MEMORY_NAME, PRIVATE_MEMORY_DESCRIPTION,
} from './types';

const logger = createLogger('memdir-write');

async function editable(filePath: string) {
  const entry = await readMemoryEntry(() => readTextFile(filePath));
  if (entry.status === 'missing') return;
  if (entry.status === 'unreadable') throw entry.error;
  if (entry.status === 'invalid') throw new Error('Invalid memory');
  return entry;
}

async function makePrivate(filename: string, workspacePath: string | null | undefined, entry: MemoryEntry, replacement?: string) {
  const result = await markPrivate(workspacePath ?? null, filename, memoryHash(entry.raw), replacement);
  invalidateScanCache(workspacePath);
  return result;
}

// ── Write mutex: serialize all writes per directory ──

const writeLocks = new Map<string, Promise<void>>();

async function withWriteLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeLocks.get(dir) ?? Promise.resolve();
  let releaseLock: () => void;
  const next = new Promise<void>((resolve) => { releaseLock = resolve; });
  writeLocks.set(dir, next);
  await prev;
  try {
    return await fn();
  } finally {
    releaseLock!();
  }
}

// ── Frontmatter serialization ──

function buildFileContent(
  name: string,
  description: string,
  type: MemoryType,
  source: MemorySource,
  content: string,
  created?: number,
  updated?: number,
  accessCount?: number,
  isPrivate?: boolean,
): string {
  const now = Date.now();
  return `---
name: ${name}
description: ${description}
type: ${type}
source: ${source}
created: ${created ?? now}
updated: ${updated ?? now}
accessCount: ${accessCount ?? 0}
private: ${isPrivate ? 'true' : 'false'}
---

${content}
`;
}

// ── MEMORY.md index management ──

/**
 * Rebuild the MEMORY.md index from the current set of memory files.
 * Format: `- [filename](filename) — description` (private memories get a 🔒 marker)
 */
async function rebuildIndex(dir: string, headers: MemoryHeader[]): Promise<void> {
  const indexPath = joinPath(dir, MEMORY_INDEX_FILENAME);
  await atomicWrite(indexPath, memoryIndex(headers));
}

/**
 * Add a line to MEMORY.md for a new memory file.
 * If the index doesn't exist, creates it.
 * If it exceeds MAX_INDEX_LINES, rebuilds from scratch.
 */
async function addToIndex(
  dir: string,
  filename: string,
  description: string,
  isPrivate: boolean,
  workspacePath?: string | null,
): Promise<void> {
  const indexPath = joinPath(dir, MEMORY_INDEX_FILENAME);
  let content: string;
  try {
    content = await readTextFile(indexPath);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    content = '# Memory Index\n';
  }

  const newLine = formatIndexLine(filename, description, isPrivate);
  const lines = content.split('\n');

  // Check if already in index (idempotent). Match on the link TARGET
  // `](filename)` — not the label — so lines with a foreign label format
  // (hand-edited or imported indexes use `[name](filename)`) are replaced
  // instead of duplicated, which would leave the stale description live.
  if (lines.some(l => l.includes(`](${filename})`))) {
    // Update the existing line
    const updated = lines.map(l =>
      l.includes(`](${filename})`) ? newLine : l
    );
    await atomicWrite(indexPath, updated.join('\n'));
    return;
  }

  lines.push(newLine);

  // Enforce line limit
  const nonEmpty = lines.filter(l => l.trim().length > 0);
  if (nonEmpty.length > MAX_INDEX_LINES) {
    // Rebuild from disk scan to drop stale entries
    const headers = await scanMemoryFiles(workspacePath);
    await rebuildIndex(dir, headers);
    return;
  }

  await atomicWrite(indexPath, lines.join('\n'));
}

/**
 * Remove a file entry from MEMORY.md index.
 */
async function removeFromIndex(dir: string, filename: string): Promise<void> {
  const indexPath = joinPath(dir, MEMORY_INDEX_FILENAME);
  const [index] = await Promise.allSettled([readTextFile(indexPath)]);
  if (index.status === 'rejected') {
    if (isMissingPathError(index.reason)) return;
    throw index.reason;
  }
  const filtered = index.value.split('\n').filter(l => !l.includes(`](${filename})`));
  await atomicWrite(indexPath, filtered.join('\n'));
}

// ── Public API ──

export interface WriteMemoryOptions {
  name: string;
  description: string;
  type: MemoryType;
  content: string;
  source?: MemorySource;
  workspacePath?: string | null;
  /** Override filename (for updates) */
  filename?: string;
  /**
   * Mark as private: excluded from per-turn relevant-memories injection.
   * Defaults to false. See MemoryFrontmatter.private for semantics.
   */
  private?: boolean;
  /**
   * Skip the contentGuard safety scan.
   *
   * Intended for grandfathering historical data during migration, where
   * old entries predate the scanner and blocking them would strand the
   * user's existing memory. **DO NOT** use for agent-originated writes —
   * those must always be scanned.
   */
  bypassScan?: boolean;
  /**
   * Preserve original frontmatter metadata when rewriting an existing file
   * in place (hygiene sweep, metadata-preserving edits). Defaults: created/
   * updated = now, accessCount = 0 — correct for new writes, wrong for
   * rewrites (a sweep-touched 8-month-old memory must not look freshly
   * updated to staleness warnings, recency scoring, or eviction order).
   */
  created?: number;
  updated?: number;
  accessCount?: number;
}

/**
 * Write a new memory file and update the index.
 * Returns the filename of the created file.
 */
export function writeMemory(options: WriteMemoryOptions & { filename?: undefined }): Promise<string>;
export function writeMemory(options: WriteMemoryOptions): Promise<string | undefined>;
export async function writeMemory(options: WriteMemoryOptions): Promise<string | undefined> {
  const {
    type,
    source = 'agent_explicit',
    workspacePath,
    filename: overrideFilename,
    private: isPrivate = false,
    bypassScan = false,
  } = options;

  // Secret hygiene at the single write funnel: memories are replayed into
  // every future prompt (index → system prompt, relevant memories → context
  // tail), so credential-shaped text is redacted BEFORE persistence — for
  // every caller (explicit tool, extractor, migration, UI). Idempotent, so
  // callers that pre-sanitize to surface a redaction note (memoryTools) are
  // unaffected. Unlike contentGuard below this never rejects: the memory is
  // kept, only the secret value is replaced.
  const sanitized = sanitizeMemoryFields({
    name: options.name,
    description: options.description,
    content: options.content,
  });
  const { content, redactions } = sanitized;
  // Empty name/description default to slices of the SANITIZED content — never
  // slice the raw input: a credential straddling the cut point gets truncated
  // below the redaction patterns' length thresholds and the fragment would
  // ride the always-injected MEMORY.md index verbatim.
  const name = isPrivate && (!sanitized.name || oldDefault(sanitized.name, content, 40))
    ? PRIVATE_MEMORY_NAME : memoryLine(sanitized.name || content.slice(0, 40));
  const description = isPrivate && (!sanitized.description || oldDefault(sanitized.description, content, 80))
    ? PRIVATE_MEMORY_DESCRIPTION : memoryLine(sanitized.description || content.slice(0, 80));
  if (redactions.length > 0) {
    logger.info('Memory write redacted credential-shaped content', { redactions });
  }

  // Safety scan before any disk I/O. Memory content is injected into the
  // system prompt — a blocked injection pattern here is as bad as a prompt
  // injection attack, so we fail fast.
  //
  // Scanner can be disabled entirely via `settings.safety.enableContentGuard`
  // (kill switch — no UI, JSON only), and individual pattern IDs can be
  // allow-listed via `settings.safety.bypass`. Lazy-import the settings port
  // to avoid a module cycle on cold start (memdir is used during settingsStore
  // rehydration in some edge cases) — dynamic import() defers the whole
  // settingsReader→settingsStore subgraph to call time, same as importing
  // settingsStore directly did, so the cycle-avoidance property is preserved.
  if (!bypassScan) {
    const { getSettingsReader } = await import('../agent/ports/settingsReader');
    const safety = getSettingsReader().getSnapshot().safety;
    if (safety.enableContentGuard) {
      const scan = scanContent(content, { bypass: new Set(safety.bypass) });
      if (evaluate(scan, 'memory') === 'block') {
        throw new ContentSafetyError(scan, 'memory');
      }
    }
  }

  const dir = await getMemoryDir(workspacePath);

  return withWriteLock(dir, async () => {
    const created = options.created ?? Date.now();
    const filename = overrideFilename || (isPrivate ? privateFilename(generateMemoryId(), created) : toMemoryFilename(type, name));
    const filePath = joinPath(dir, filename);
    const entry = await editable(filePath);
    if (overrideFilename && !entry) return;
    if (isPrivate && !overrideFilename && entry) throw new Error('Private memory already exists');

    // Evict if at capacity
    const existing = await scanMemoryFiles(workspacePath);
    if (existing.length >= MAX_MEMORY_FILES && !entry) {
      // Evict the least-recently-updated file. accessCount is no longer
      // factored in: under the pull-based recall model it only counts real
      // recall-tool hits, so it is too sparse to be a reliable signal at
      // eviction time and historically produced the wrong outcome (delete
      // brand-new accessCount=0 memories before stale high-count ones).
      const sorted = [...existing].sort((a, b) => a.updated - b.updated);
      const evictTarget = sorted[0];
      if (evictTarget) {
        await remove(evictTarget.filePath);
        await removeFromIndex(dir, evictTarget.filename);
      }
    }

    await ensureParentDir(filePath);

    const fileContent = buildFileContent(
      name, description, type, source, content,
      created, options.updated, options.accessCount, isPrivate,
    );
    if (entry && isPrivate && !isPrivateFilename(filename)) {
      return makePrivate(filename, workspacePath, entry, fileContent);
    }
    await atomicWrite(filePath, fileContent);
    await addToIndex(dir, filename, description, isPrivate, workspacePath);

    // Invalidate scan cache so the next per-turn injection sees fresh state.
    invalidateScanCache(workspacePath);

    return filename;
  });
}

/**
 * Update the `description` field on an existing memory file in-place, plus
 * the corresponding MEMORY.md index line. Body content is untouched, so we
 * skip the contentGuard re-scan.
 *
 * Used by the UI flow that nudges users to simplify a private memory's
 * description so it doesn't leak the value through the always-injected
 * MEMORY.md index. See PersonalMemorySection's privateDescHint.
 */
export async function setMemoryDescription(
  filename: string,
  newDescription: string,
  workspacePath?: string | null,
): Promise<void> {
  const dir = await getMemoryDir(workspacePath);
  const filePath = joinPath(dir, filename);

  return withWriteLock(dir, async () => {
    const entry = await editable(filePath);
    if (!entry) return;
    const description = memoryLine(newDescription);
    const updated = updateFields(entry, { description });
    await atomicWrite(filePath, updated);

    await addToIndex(dir, filename, description, entry.isPrivate, workspacePath);

    invalidateScanCache(workspacePath);
  });
}

/** Return the filename that the list should use after the change. */
export async function setMemoryPrivate(
  filename: string,
  isPrivate: boolean,
  workspacePath?: string | null,
): Promise<string | undefined> {
  const dir = await getMemoryDir(workspacePath);
  const filePath = joinPath(dir, filename);

  return withWriteLock(dir, async () => {
    const entry = await editable(filePath);
    if (!entry) return;
    if (isPrivate) return makePrivate(filename, workspacePath, entry);
    await atomicWrite(filePath, updateFields(entry, { private: 'false' }));
    await addToIndex(dir, filename, entry.fields.description || entry.fields.name, false, workspacePath);
    invalidateScanCache(workspacePath);
    return filename;
  });
}

/**
 * Update an existing memory file's frontmatter (e.g. bump accessCount or updated time).
 */
export async function touchMemory(filePath: string): Promise<void> {
  const dir = filePath.substring(0, filePath.lastIndexOf('/'));

  return withWriteLock(dir, async () => {
    const entry = await editable(filePath);
    if (!entry) return;
    await atomicWrite(filePath, updateFields(entry, {
      accessCount: String((Number(entry.fields.accessCount) || 0) + 1),
      updated: String(Date.now()),
    }));
    _resetScanCache();
  });
}

/**
 * Delete a memory file and remove it from the index.
 */
export async function deleteMemory(
  filename: string,
  workspacePath?: string | null,
  automatic = false,
): Promise<void> {
  if (!/^[^/\\\0]+\.md$/.test(filename) || filename.toLowerCase() === 'memory.md') {
    throw new Error('Invalid memory filename');
  }
  const dir = await getMemoryDir(workspacePath);

  return withWriteLock(dir, async () => {
    if (workspacePath && !automatic) {
      await deleteProjectEntry(workspacePath, 'memory/' + filename);
      invalidateScanCache(workspacePath);
      return;
    }
    const filePath = joinPath(dir, filename);
    if (!await editable(filePath)) return;
    await remove(filePath);
    await removeFromIndex(dir, filename);
    invalidateScanCache(workspacePath);
  });
}

/**
 * Clear all memory files and the index in a directory.
 */
export async function clearAllMemories(workspacePath?: string | null): Promise<number> {
  const dir = await getMemoryDir(workspacePath);

  return withWriteLock(dir, async () => {
    if (workspacePath) {
      const count = await deleteProjectEntry(workspacePath, 'memory');
      invalidateScanCache(workspacePath);
      return count;
    }
    const [files] = await Promise.allSettled([readDir(dir)]);
    if (files.status === 'rejected') {
      if (isMissingPathError(files.reason)) return 0;
      throw files.reason;
    }
    const targets: string[] = [];
    for (const file of files.value) {
      if (file.isDirectory || file.isSymlink || !file.name.endsWith('.md') || file.name === MEMORY_INDEX_FILENAME) continue;
      const path = joinPath(dir, file.name);
      if (await editable(path)) targets.push(path);
    }
    invalidateScanCache(workspacePath);
    for (const file of targets) await remove(file);
    await atomicWrite(joinPath(dir, MEMORY_INDEX_FILENAME), '# Memory Index\n');
    return targets.length;
  });
}
