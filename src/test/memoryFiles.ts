import { vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { exists, readDir, readTextFile, remove } from '@tauri-apps/plugin-fs';
import { getParentDir, getBaseName } from '@/utils/pathUtils';

export function memoryFiles() {
  const files = new Map<string, string>();
  vi.useFakeTimers({ now: 1700000000000 });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.mocked(exists).mockImplementation(async path => files.has(String(path)));
  vi.mocked(readDir).mockImplementation(async dir => [...files.keys()]
    .filter(path => getParentDir(path) === dir)
    .map(path => ({ name: getBaseName(path), isDirectory: false, isFile: true, isSymlink: false })));
  vi.mocked(readTextFile).mockImplementation(async path => {
    const raw = files.get(String(path));
    if (raw === undefined) throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
    return raw;
  });
  vi.mocked(remove).mockImplementation(async path => { files.delete(String(path)); });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command !== 'atomic_write_text') throw new Error(command);
    const { path, content } = args as { path: string; content: string };
    files.set(path, content);
  });
  return files;
}

export function resetMemoryFiles() {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const operation of [exists, readDir, readTextFile, remove, invoke]) vi.mocked(operation).mockReset();
}
