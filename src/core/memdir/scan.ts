import { readDir, stat } from '@tauri-apps/plugin-fs';
import { createMemoryReader } from './lookup';
import { getMemoryDir } from './paths';
import type { MemoryHeader } from './types';

export { memoryHeader } from './memoryEntry';

export const { lookupMemory, scanMemoryFiles, scanScopedMemories, readMemoryFile, loadMemoryIndex } =
  createMemoryReader({ getMemoryDir, readDir: path => readDir(path), stat: path => stat(path) });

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
