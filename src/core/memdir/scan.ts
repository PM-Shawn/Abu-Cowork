import { readDir, readTextFile, stat } from '@tauri-apps/plugin-fs';
import { joinPath } from '@/utils/pathUtils';
import { getMemoryDir } from './paths';
import { createMemoryReader, filterMemoryIndex } from './reader';
import { MEMORY_INDEX_FILENAME, type MemoryHeader } from './types';

export const {
  readMemory, readMemoryFile, readMemoryRecord, scanMemory, scanMemoryAt, scanMemoryFiles,
  scanMemoryFilesAt, scanMemoryFilesCached, invalidateScanCache, _resetScanCache,
} = createMemoryReader({
  directory: getMemoryDir,
  list: async dir => (await readDir(dir)).filter(entry => !entry.isDirectory),
  read: async path => ({ raw: await readTextFile(path) }),
  modified: async path => (await stat(path)).mtime?.getTime(),
});

export async function loadMemoryIndex(workspacePath?: string | null): Promise<string> {
  const dir = await getMemoryDir(workspacePath);
  let index: string;
  try {
    index = await readTextFile(joinPath(dir, MEMORY_INDEX_FILENAME));
  } catch {
    return '';
  }
  return index && filterMemoryIndex(index, await scanMemoryAt(dir));
}

export function formatMemoryManifest(headers: MemoryHeader[]): string {
  return headers
    .map((h) => {
      const date = new Date(h.updated).toISOString().split('T')[0];
      return `- [${h.type}] ${h.filename} (${date}): ${h.description}`;
    })
    .join('\n');
}
