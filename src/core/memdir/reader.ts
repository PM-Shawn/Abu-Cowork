import { isMissingPathError } from '@/utils/fsErrors';
import { getBaseName, getParentDir, joinPath } from '@/utils/pathUtils';
import {
  MAX_MEMORY_FILES, MEMORY_INDEX_FILENAME, parseBoolField, parseMemoryFile,
  type MemoryHeader, type MemorySource, type MemoryType,
} from './types';

const VALID_TYPES: ReadonlySet<string> = new Set(['user', 'feedback', 'project', 'reference']);
const VALID_SOURCES: ReadonlySet<string> = new Set(['agent_explicit', 'auto_flush', 'user_manual']);

interface MemorySourceFiles {
  directory(workspacePath?: string | null): Promise<string>;
  list(dir: string): Promise<{ name: string; withheld?: boolean }[]>;
  read(path: string): Promise<{ raw: string; sha256?: string }>;
  modified(path: string): Promise<number | undefined>;
  check?(path: string, directory: boolean): void;
}

type MemoryRead = { status: 'found'; header: MemoryHeader; content: string }
  | { status: 'missing' | 'invalid' | 'unreadable' };
export interface MemoryScan {
  status: 'found' | 'missing' | 'unreadable';
  headers: MemoryHeader[];
  withheld: string[];
}

export function filterMemoryIndex(index: string, { status, withheld }: MemoryScan) {
  if (status === 'unreadable') return '';
  if (!withheld.length) return index;
  return index.split('\n').filter(line => !withheld.some(name => line.includes(`](${name})`))).join('\n');
}

export class MemoryReadError extends Error {}

export function readableHeaders(scan: MemoryScan) {
  if (scan.status === 'unreadable') throw new MemoryReadError('Cannot read memory directory');
  return scan.headers;
}

export function createMemoryReader(files: MemorySourceFiles) {
  async function list(dir: string) {
    files.check?.(dir, true);
    let entries;
    try {
      entries = await files.list(dir);
    } catch (error) {
      return { status: isMissingPathError(error) ? 'missing' as const : 'unreadable' as const };
    }
    const notes = entries.filter(({ name }) => name.endsWith('.md') && name !== MEMORY_INDEX_FILENAME && !/[\\/]/u.test(name));
    return { status: 'found' as const, notes };
  }

  async function readListed(dir: string, filename: string) {
    const filePath = joinPath(dir, filename);
    files.check?.(filePath, false);
    let data;
    try {
      data = await files.read(filePath);
    } catch {
      return { status: 'unreadable' as const };
    }
    const parsed = parseMemoryFile(data.raw);
    if (!parsed) return { status: 'invalid' as const };
    const fm = parsed.fields;
    let modified: number | undefined;
    if (!Number(fm.created) || !Number(fm.updated)) {
      try {
        modified = await files.modified(filePath);
      } catch { /* Older notes can lack both timestamps and file metadata. */ }
    }
    const header: MemoryHeader = {
      ...(data.sha256 && { sha256: data.sha256 }), filename, filePath,
      name: fm.name, description: fm.description || fm.name,
      type: VALID_TYPES.has(fm.type) ? fm.type as MemoryType : 'project',
      source: VALID_SOURCES.has(fm.source) ? fm.source as MemorySource : 'user_manual',
      created: Number(fm.created) || modified || Date.now(),
      updated: Number(fm.updated) || modified || Date.now(),
      accessCount: Number(fm.accessCount) || 0, private: parseBoolField(fm.private),
    };
    return { status: 'found' as const, header, parsed, raw: data.raw };
  }

  async function readMemoryRecord(dir: string, filename: string) {
    const listing = await list(dir);
    if (listing.status !== 'found') return { status: listing.status };
    if (!listing.notes.some(entry => entry.name === filename)) return { status: 'missing' as const };
    return readListed(dir, filename);
  }

  async function readMemory(dir: string, filename: string): Promise<MemoryRead> {
    const record = await readMemoryRecord(dir, filename);
    if (record.status !== 'found') return record;
    return { status: 'found', header: record.header, content: record.parsed.content };
  }

  async function readMemoryFile(filePath: string) {
    const file = await readMemory(getParentDir(filePath), getBaseName(filePath));
    return file.status === 'found' ? { header: file.header, content: file.content } : null;
  }

  async function scanMemoryAt(dir: string): Promise<MemoryScan> {
    const listing = await list(dir);
    const scan: MemoryScan = { status: listing.status, headers: [], withheld: [] };
    if (listing.status !== 'found') return scan;
    for (const { name, withheld } of listing.notes) {
      if (withheld) {
        scan.withheld.push(name);
        continue;
      }
      const record = await readListed(dir, name);
      if (record.status !== 'found') scan.withheld.push(name);
      else if (scan.headers.length < MAX_MEMORY_FILES) scan.headers.push(record.header);
    }
    scan.headers.sort((a, b) => b.updated - a.updated);
    return scan;
  }

  async function scanMemory(workspacePath?: string | null) {
    return scanMemoryAt(await files.directory(workspacePath));
  }

  async function scanMemoryFiles(workspacePath?: string | null) {
    return (await scanMemory(workspacePath)).headers;
  }

  const cache = new Map<string, { headers: MemoryHeader[]; expiresAt: number }>();
  async function scanMemoryFilesCached(workspacePath?: string | null) {
    const key = workspacePath || '__global__';
    const cached = cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.headers;
    const headers = await scanMemoryFiles(workspacePath);
    cache.set(key, { headers, expiresAt: Date.now() + 5 * 60 * 1000 });
    return headers;
  }

  return {
    readMemory, readMemoryFile, readMemoryRecord, scanMemory, scanMemoryAt, scanMemoryFiles, scanMemoryFilesCached,
    scanMemoryFilesAt: async (dir: string) => (await scanMemoryAt(dir)).headers,
    invalidateScanCache: (workspacePath?: string | null) => { cache.delete(workspacePath || '__global__'); },
    _resetScanCache: () => cache.clear(),
  };
}
