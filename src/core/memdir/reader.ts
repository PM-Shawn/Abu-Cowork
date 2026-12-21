import { isMissingPathError } from '@/utils/fsErrors';
import { getBaseName, getParentDir, joinPath } from '@/utils/pathUtils';
import { memoryHeader, readMemoryEntry } from './memoryEntry';
import { memoryContentHash, memoryHash, promptMemoryIndex } from './privateMemory';
import { assertMemoryFilename, isMemoryFilename, MAX_MEMORY_FILES, type MemoryHeader } from './types';

interface MemorySourceFiles {
  directory(workspacePath?: string | null, inspect?: boolean): Promise<string>;
  list(dir: string): Promise<{ name: string; withheld?: boolean }[]>;
  read(path: string): Promise<{ raw: string; identity?: string; sha256?: string; mtime?: number }>;
  check?(path: string, directory: boolean): void;
  verifyPath?(filePath: string): Promise<void>;
  verifyMissing?(workspacePath: string, filename: string): Promise<void>;
  hasProject?(): boolean;
}

interface SearchOptions {
  strict?: boolean;
  exclude?: ReadonlySet<string>;
  onReadError?: () => void;
}

export interface MemoryScan {
  status: 'found' | 'missing' | 'unreadable';
  headers: MemoryHeader[];
  withheld: string[];
}

export class MemoryReadError extends Error {}

export function readableHeaders(scan: MemoryScan) {
  if (scan.status === 'unreadable') throw new MemoryReadError('Cannot read memory directory');
  return scan.headers;
}

const folded = (name: string) => name.normalize().toLowerCase();

export function createMemoryReader(files: MemorySourceFiles) {
  async function list(dir: string) {
    files.check?.(dir, true);
    const [listing] = await Promise.allSettled([files.list(dir)]);
    if (listing.status === 'rejected') {
      return { status: isMissingPathError(listing.reason) ? 'missing' as const : 'unreadable' as const };
    }
    const notes = listing.value.filter(({ name }) => isMemoryFilename(name));
    return { status: 'found' as const, notes };
  }

  async function readListed(dir: string, filename: string, listed = true) {
    assertMemoryFilename(filename);
    const filePath = joinPath(dir, filename);
    files.check?.(filePath, false);
    let data: Awaited<ReturnType<MemorySourceFiles['read']>> | undefined;
    const parsed = await readMemoryEntry(async () => {
      data = await files.read(filePath);
      return data.raw;
    });
    if (parsed.status === 'invalid') return { status: 'invalid' as const };
    if (!listed && parsed.status === 'missing') return { status: 'missing' as const };
    // Disappearance after listing must never redirect the lookup to another scope.
    if (parsed.status !== 'present' || !data) return { status: 'unreadable' as const };
    const digest = data.sha256 ?? memoryHash(parsed.raw);
    const header: MemoryHeader = {
      ...memoryHeader(filePath, parsed, Number(parsed.fields.created) || data.mtime, Number(parsed.fields.updated) || data.mtime),
      digest, contentHash: memoryContentHash(parsed), ...(data.sha256 && { sha256: data.sha256, identity: data.identity }),
    };
    return { status: 'found' as const, header, parsed, raw: parsed.raw, digest, identity: data.identity };
  }

  async function readMemoryRecord(dir: string, filename: string, mode?: 'strict' | 'checked') {
    if (mode === 'checked') return readListed(dir, filename, false);
    const listing = await list(dir);
    if (listing.status !== 'found') return { status: listing.status };
    const { notes } = listing;
    if (mode === 'strict' && (notes.length > MAX_MEMORY_FILES || notes.some(e => e.name !== filename && folded(e.name) === folded(filename)))) {
      return { status: 'unreadable' as const };
    }
    const match = notes.find(entry => entry.name === filename);
    if (!match) return { status: 'missing' as const };
    if (match.withheld) return { status: 'unreadable' as const };
    return readListed(dir, filename);
  }

  async function readMemory(dir: string, filename: string, scope?: { workspacePath: string | null }) {
    const record = await readMemoryRecord(dir, filename, scope ? 'strict' : undefined);
    if (record.status === 'missing' && scope?.workspacePath) {
      await files.verifyMissing?.(scope.workspacePath, filename);
    }
    if (record.status !== 'found') return record;
    return { status: 'found' as const, header: record.header, content: record.parsed.content,
      originalDescription: record.parsed.fields.description,
      identity: record.identity, digest: record.digest };
  }

  async function readMemoryFile(filePath: string) {
    await files.verifyPath?.(filePath);
    const file = await readListed(getParentDir(filePath), getBaseName(filePath));
    if (file.status !== 'found') return null;
    return { header: file.header, content: file.parsed.content, digest: file.digest, identity: file.identity };
  }

  async function scanMemoryAt(dir: string, countFiles?: (count: number) => void, search?: SearchOptions): Promise<MemoryScan> {
    const listing = await list(dir);
    const scan: MemoryScan = { status: listing.status, headers: [], withheld: [] };
    if (listing.status !== 'found') return scan;
    if (search?.strict && listing.notes.length > MAX_MEMORY_FILES) throw new MemoryReadError('Memory file limit exceeded');
    const excluded = new Set(Array.from(search?.exclude ?? [], folded));
    const targets = listing.notes.filter(({ name }) => {
      if (search?.exclude?.has(name)) return false;
      if (excluded.has(folded(name))) throw new MemoryReadError('Ambiguous memory filename');
      return true;
    });
    countFiles?.(targets.length);
    for (const { name, withheld } of targets) {
      const record = withheld ? { status: 'unreadable' as const } : await readListed(dir, name);
      if (record.status === 'found') scan.headers.push(record.header);
      else {
        if (search?.strict) throw new MemoryReadError('Cannot read memory file');
        if (record.status === 'unreadable') search?.onReadError?.();
        scan.withheld.push(name);
      }
    }
    scan.headers.sort((a, b) => b.updated - a.updated);
    return scan;
  }

  async function scanMemory(workspacePath?: string | null, inspect = false, countFiles?: (count: number) => void,
    search?: SearchOptions): Promise<MemoryScan> {
    if (workspacePath && files.hasProject?.() === false) return { status: 'missing', headers: [], withheld: [] };
    return scanMemoryAt(await files.directory(workspacePath, inspect), countFiles, search);
  }

  async function scanMemoryFiles(workspacePath?: string | null, inspect = false, countFiles?: (count: number) => void,
    search?: SearchOptions) {
    return readableHeaders(await scanMemory(workspacePath, inspect, countFiles, search));
  }

  async function scanScopedMemories(workspacePath: string | null) {
    const project = workspacePath ? await scanMemoryFiles(workspacePath, false, undefined, { strict: true }) : [];
    const names = new Set(project.map(h => h.filename));
    const global = await scanMemoryFiles(null, false, undefined, { strict: true, exclude: names });
    return [
      ...project.map(h => ({ ...h, workspacePath })),
      ...global.map(h => ({ ...h, workspacePath: null })),
    ];
  }

  async function loadMemoryIndex(workspacePath?: string | null) {
    return promptMemoryIndex(await scanMemoryFiles(workspacePath));
  }

  const cache = new Map<string, { dir: string; headers: Promise<MemoryHeader[]>; expiresAt: number }>();
  async function scanMemoryFilesCached(workspacePath?: string | null) {
    if (workspacePath && files.hasProject?.() === false) return [];
    // Different worker projects may use exactly the same workspace mount.
    const dir = await files.directory(workspacePath);
    const key = workspacePath || '__global__';
    const cached = cache.get(key);
    if (cached?.dir === dir && cached.expiresAt > Date.now()) {
      files.check?.(dir, true);
      return cached.headers;
    }
    // Invalidate the pending scan along with completed scans when a write finishes.
    const headers = scanMemoryAt(dir).then(readableHeaders);
    cache.set(key, { dir, headers, expiresAt: Date.now() + 5 * 60 * 1000 });
    headers.catch(() => {
      if (cache.get(key)?.headers === headers) cache.delete(key);
    });
    return headers;
  }

  return {
    readMemory, readMemoryFile, readMemoryRecord, scanMemory, scanMemoryAt, scanMemoryFiles, scanMemoryFilesCached,
    scanScopedMemories, loadMemoryIndex,
    scanMemoryFilesAt: async (dir: string) => readableHeaders(await scanMemoryAt(dir)),
    invalidateScanCache: (workspacePath?: string | null) => { cache.delete(workspacePath || '__global__'); },
    _resetScanCache: () => cache.clear(),
  };
}
