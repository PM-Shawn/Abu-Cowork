import { invoke } from '@tauri-apps/api/core';
import { readDir } from '@tauri-apps/plugin-fs';
import { readMemoryBytes } from './lookup';
import { joinPath } from '@/utils/pathUtils';
import { isMissingPathError } from '@/utils/fsErrors';
import { getMemoryDir } from './paths';
import { projectKey } from './projectKey';
import { memoryHash } from './privateMemory';
import { memoryHeader } from './scan';
import { scanText, type SensitiveAuditResult } from './sensitiveScan';
import { readMemoryEntry } from './memoryEntry';
import { isMemoryFilename, type PendingMemoryAudit } from './types';

export interface AuditEntry {
  result: SensitiveAuditResult;
  workspacePath: string | null;
  selected: boolean;
}

function auditKey(workspace: string | null, hash: string) {
  return (workspace && projectKey(workspace)) + ':' + hash;
}

export async function failedAuditEntries(failed: AuditEntry[], answered: AuditEntry[]): Promise<PendingMemoryAudit[]> {
  const entries = failed.map(({ workspacePath, result: { header } }) => ({
    workspacePath,
    filenameHash: memoryHash(header.filename),
    beforeMigration: !!workspacePath && header.filePath.includes('/projects/')
      && !header.filePath.includes('/projects/' + projectKey(workspacePath) + '/memory/'),
  }));
  if (!entries.some(item => item.beforeMigration)) return entries;
  const [expanded] = await Promise.allSettled([invoke<PendingMemoryAudit[]>('project_audit', { entries, expand: true })]);
  if (expanded.status === 'rejected') {
    console.error('[projects] Could not expand failed memory audit entries');
    return entries;
  }
  const exclude = new Set(answered.map(item => auditKey(item.workspacePath, memoryHash(item.result.header.filename))));
  return expanded.value.filter(item => !exclude.has(auditKey(item.workspacePath, item.filenameHash)));
}

async function listFolder(workspacePath: string | null) {
  const dir = await getMemoryDir(workspacePath);
  const files = await readDir(dir);
  return new Map(files.filter(file => !file.isDirectory && !file.isSymlink && isMemoryFilename(file.name))
    .map(file => [memoryHash(file.name), joinPath(dir, file.name)]));
}

export async function retryMemoryAudit(entries: PendingMemoryAudit[]) {
  const pending: PendingMemoryAudit[] = [];
  const deferred: PendingMemoryAudit[] = [];
  const flagged: AuditEntry[] = [];
  const folders = new Map<string | null, Promise<Map<string, string>>>();
  for (const item of entries) {
    const { workspacePath, filenameHash } = item;
    if (!item.beforeMigration) {
      let folder = folders.get(workspacePath);
      if (!folder) {
        folder = listFolder(workspacePath);
        folders.set(workspacePath, folder);
      }
      const [files] = await Promise.allSettled([folder]);
      if (files.status === 'fulfilled') {
        const path = files.value.get(filenameHash);
        if (!path) continue;
        const entry = await readMemoryEntry(async () => (await readMemoryBytes(path)).raw);
        if (entry.status === 'missing') continue;
        if (entry.status === 'present') {
          if (entry.isPrivate) continue;
          const header = memoryHeader(path, entry);
          const matches = scanText([header.name, header.description, entry.content].join('\n'));
          if (!matches.length) continue;
          flagged.push({ workspacePath, result: { header, matches }, selected: true });
          pending.push(item);
          continue;
        }
      } else if (isMissingPathError(files.reason)) continue;
    }
    deferred.push(item);
    pending.push(item);
  }
  return { flagged, pending, deferred };
}
