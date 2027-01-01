import { invoke } from '@tauri-apps/api/core';

export function readMemoryBytes(filePath: string) {
  return invoke<{ raw: string; identity: string; mtime?: number }>('memory_read', { filePath });
}

export function verifyMemoryPath(filePath: string) {
  return invoke<void>('memory_check', { filePath });
}

export function verifyMissing(workspacePath: string, filename: string) {
  return invoke<void>('memory_check', { workspacePath, filename, requireMissing: true });
}
