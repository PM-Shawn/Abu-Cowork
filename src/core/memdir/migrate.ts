import { invoke } from '@tauri-apps/api/core';
import { getMemoryDir } from './paths';
import { writeMemory } from './write';
import { scanMemoryFiles } from './scan';
import { memoryHash } from './privateMemory';
import { memoryPrefix, type MemoryType, type MemorySource } from './types';

interface OldEntry {
  category: string;
  summary: string;
  content: string;
  sourceType: string;
}

function mapCategory(category: string): MemoryType | null {
  switch (category) {
    case 'user_preference': return 'user';
    case 'feedback': return 'feedback';
    case 'conversation_index': return null;
    default: return 'project';
  }
}

function mapSource(sourceType: string): MemorySource {
  return sourceType === 'agent_explicit' || sourceType === 'auto_flush' ? sourceType : 'user_manual';
}

// Keep both source files as backups. Only a completed import or an explicit
// clear retires them; an interrupted import retries on the next startup.
async function importLegacy(workspacePath: string | null): Promise<void> {
  try {
    await getMemoryDir(workspacePath);
    const imported = await invoke<string[] | null>('memory_import', { workspacePath });
    if (imported === null) return;
    const done = new Set(imported);
    const raw = await invoke<string | undefined>('memory_import', { workspacePath, source: 'entries' });
    if (raw !== undefined) {
      const entries: OldEntry[] = JSON.parse(raw);
      if (!Array.isArray(entries)) throw new Error('Invalid legacy memories');
      for (const entry of entries) {
        const type = mapCategory(entry.category);
        if (!type) continue;
        const importHash = memoryHash(JSON.stringify([type, entry.summary, entry.content]));
        if (done.has(importHash)) continue;
        await writeMemory({
          importHash,
          name: memoryPrefix(entry.summary, 80),
          description: entry.summary,
          type,
          content: entry.content,
          source: mapSource(entry.sourceType),
          workspacePath,
          bypassScan: true,
        });
        done.add(importHash);
      }
    }
    const content = await invoke<string | undefined>('memory_import', { workspacePath, source: 'markdown' });
    if (content?.trim() && !done.has(memoryHash(content))) {
      await writeMemory({
        importHash: memoryHash(content),
        name: '从旧版记忆迁移的内容',
        description: '旧版记忆文件的完整内容，已迁移到新系统',
        type: 'project',
        content: content.trim(),
        source: 'user_manual',
        workspacePath,
        bypassScan: true,
      });
    }
    await invoke('memory_import', { workspacePath, complete: true });
  } catch {
    console.warn('[Memdir] Legacy import incomplete');
  }
}

export function migrateMemdirIfNeeded(): Promise<void> {
  return importLegacy(null);
}

export function migrateWorkspaceIfNeeded(workspacePath: string): Promise<void> {
  return importLegacy(workspacePath);
}

export async function hasMemdirFiles(workspacePath?: string | null): Promise<boolean> {
  try {
    const headers = await scanMemoryFiles(workspacePath);
    return headers.length > 0;
  } catch {
    return false;
  }
}
