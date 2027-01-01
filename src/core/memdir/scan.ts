import { readDir } from '@tauri-apps/plugin-fs';
import { readMemoryBytes, verifyMemoryPath, verifyMissing } from './lookup';
import { getMemoryDir } from './paths';
import { createMemoryReader } from './reader';
import type { MemoryHeader } from './types';

export { memoryHeader } from './memoryEntry';

export const {
  readMemory, readMemoryFile, readMemoryRecord, scanMemory, scanMemoryAt, scanMemoryFiles,
  scanMemoryFilesAt, scanMemoryFilesCached, scanScopedMemories, loadMemoryIndex, invalidateScanCache, _resetScanCache,
} = createMemoryReader({
  directory: getMemoryDir,
  list: async dir => (await readDir(dir)).map(entry => ({
    name: entry.name, withheld: !entry.isFile || entry.isDirectory || entry.isSymlink,
  })),
  read: readMemoryBytes,
  verifyPath: verifyMemoryPath,
  verifyMissing,
});

export function formatMemoryManifest(headers: MemoryHeader[]): string {
  return headers
    .map((h) => {
      const date = new Date(h.updated).toISOString().split('T')[0];
      return `- [${h.type}] ${h.filename} (${date}): ${h.description}`;
    })
    .join('\n');
}
