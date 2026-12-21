import { invoke } from '@tauri-apps/api/core';
import { isMissingPathError } from '@/utils/fsErrors';
import { joinPath } from '@/utils/pathUtils';
import { memoryHeader, readMemoryEntry } from './memoryEntry';
import { memoryContentHash, memoryHash, promptMemoryIndex } from './privateMemory';
import { assertMemoryFilename, isMemoryFilename, MAX_MEMORY_FILES, type MemoryHeader } from './types';

interface MemoryDirectory {
  getMemoryDir(workspacePath?: string | null, inspect?: boolean): Promise<string>;
  readDir(path: string): Promise<{ name: string; isFile: boolean; isSymlink: boolean; isDirectory: boolean }[]>;
  stat(path: string): Promise<{ mtime: Date | null }>;
}

export function readMemoryBytes(filePath: string) {
  return invoke<{ raw: string; identity: string }>('memory_read', { filePath });
}

const folded = (name: string) => name.normalize().toLowerCase();

/** Each lookup reads a fresh directory. The renderer and sidecar can both change it. */
export function createMemoryReader(fs: MemoryDirectory) {
  async function list(dir: string, strict: boolean) {
    let entries;
    try {
      entries = await fs.readDir(dir);
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      return [];
    }
    const files = entries.filter(e => isMemoryFilename(e.name));
    if (strict && files.length > MAX_MEMORY_FILES) throw new Error('Memory file limit exceeded');
    return files;
  }

  async function readMemoryFile(filePath: string) {
    await invoke('memory_check', { filePath });
    let identity = '';
    const entry = await readMemoryEntry(async () => {
      const file = await readMemoryBytes(filePath);
      identity = file.identity;
      return file.raw;
    });
    if (entry.status !== 'present') return null;
    return { header: memoryHeader(filePath, entry), content: entry.content, digest: memoryHash(entry.raw), identity };
  }

  /** A listed entry that disappears during a read cannot redirect the operation. */
  async function lookupMemory(filename: string, workspacePath: string | null, includeGlobal = true) {
    assertMemoryFilename(filename);
    const scopes = workspacePath && includeGlobal ? [workspacePath, null] : [workspacePath];
    for (const scope of scopes) {
      const dir = await fs.getMemoryDir(scope);
      const files = await list(dir, true);
      if (files.some(e => e.name !== filename && folded(e.name) === folded(filename))) {
        throw new Error('Ambiguous memory filename');
      }
      const target = files.find(e => e.name === filename);
      if (!target) {
        if (scope) await invoke('memory_check', { workspacePath: scope, filename, requireMissing: true });
        continue;
      }
      if (!target.isFile || target.isDirectory || target.isSymlink) throw new Error('Invalid memory file');
      const file = await readMemoryFile(joinPath(dir, filename));
      if (!file) throw new Error('Cannot read memory');
      return { ...file, workspacePath: scope };
    }
    return null;
  }

  async function scanMemoryFiles(
    workspacePath?: string | null,
    inspect = false,
    countFiles?: (count: number) => void,
    search?: { strict?: boolean; exclude?: ReadonlySet<string>; onReadError?: () => void },
  ): Promise<MemoryHeader[]> {
    const dir = await fs.getMemoryDir(workspacePath, inspect);
    const files = await list(dir, search?.strict === true);
    const targets = files.filter(e => {
      if (search?.exclude?.has(e.name)) return false;
      if (search?.exclude && [...search.exclude].some(name => folded(name) === folded(e.name))) {
        throw new Error('Ambiguous memory filename');
      }
      const regular = e.isFile && !e.isDirectory && !e.isSymlink;
      if (search?.strict && !regular) throw new Error('Invalid memory file');
      return regular;
    });
    countFiles?.(targets.length);
    const headers: (MemoryHeader & { digest: string })[] = [];
    for (const file of targets.slice(0, MAX_MEMORY_FILES)) {
      assertMemoryFilename(file.name);
      const filePath = joinPath(dir, file.name);
      const entry = await readMemoryEntry(async () => (await readMemoryBytes(filePath)).raw);
      if (entry.status !== 'present') {
        if (search?.strict) throw new Error('Cannot read memory');
        if (entry.status === 'unreadable') search?.onReadError?.();
        continue;
      }
      let created = Number(entry.fields.created);
      let updated = Number(entry.fields.updated);
      if (!created || !updated) {
        const { mtime } = await fs.stat(filePath);
        if (!created && mtime) created = mtime.getTime();
        if (!updated && mtime) updated = mtime.getTime();
      }
      headers.push({ ...memoryHeader(filePath, entry, created, updated),
        digest: memoryHash(entry.raw), contentHash: memoryContentHash(entry) });
    }
    return headers.sort((a, b) => b.updated - a.updated);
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

  async function loadMemoryIndex(workspacePath?: string | null): Promise<string> {
    return promptMemoryIndex(await scanMemoryFiles(workspacePath));
  }

  return { lookupMemory, scanMemoryFiles, scanScopedMemories, readMemoryFile, loadMemoryIndex };
}
