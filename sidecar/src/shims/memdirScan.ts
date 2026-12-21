import { createMemoryReader } from '@/core/memdir/lookup';
import { getMemoryDir } from './memdirPaths';
import { readDir, stat } from './pluginFsRun';

export { memoryHeader } from '@/core/memdir/memoryEntry';

export const { lookupMemory, scanMemoryFiles, scanScopedMemories, readMemoryFile, loadMemoryIndex } =
  createMemoryReader({ getMemoryDir, readDir, stat });
