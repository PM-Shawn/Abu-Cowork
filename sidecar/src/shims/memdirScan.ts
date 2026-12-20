import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createMemoryReader, filterMemoryIndex, type MemoryScan } from '@/core/memdir/reader';
import { MEMORY_INDEX_FILENAME } from '@/core/memdir/types';
import { isMissingPathError } from '@/utils/fsErrors';
import { memoryTarget, validMemoryFilename } from '../memoryTarget';
import { currentRuntimeHost } from '../runtimeHostContext';
import { getMemoryDir, joinPath } from './memdirPaths';
import type { ShimThrowKind } from './shimThrowKind';

export const SHIM_THROW_KIND: ShimThrowKind = 'input-check';

function check(path: string, directory: boolean) {
  const host = currentRuntimeHost();
  if (host?.memoryProjectKey !== undefined && !memoryTarget(host.directories.homeDir, host.memoryProjectKey, path, directory)) {
    throw new Error(`Invalid memory ${directory ? 'directory' : 'file'}: ${path}`);
  }
}

const reader = createMemoryReader({
  directory: getMemoryDir,
  check,
  async list(dir) {
    const worker = currentRuntimeHost()?.memoryProjectKey !== undefined;
    return (await fs.readdir(dir, { withFileTypes: true }))
      .filter(entry => worker ? validMemoryFilename(entry.name) : !entry.isDirectory())
      .map(entry => ({ name: entry.name, withheld: worker && !entry.isFile() }));
  },
  async read(path) {
    if (currentRuntimeHost()?.memoryProjectKey === undefined) return { raw: await fs.readFile(path, 'utf8') };
    const bytes = await fs.readFile(path);
    return { raw: bytes.toString('utf8'), sha256: createHash('sha256').update(bytes).digest('hex') };
  },
  modified: async path => (await fs.stat(path)).mtime.getTime(),
});

export const {
  readMemory, readMemoryFile, readMemoryRecord, scanMemoryAt, scanMemoryFilesAt, invalidateScanCache, _resetScanCache,
} = reader;

export async function scanMemory(workspacePath?: string | null): Promise<MemoryScan> {
  if (workspacePath && currentRuntimeHost()?.memoryProjectKey === null) return { status: 'missing', headers: [], withheld: [] };
  return reader.scanMemory(workspacePath);
}

export async function scanMemoryFiles(workspacePath?: string | null) {
  return (await scanMemory(workspacePath)).headers;
}

export async function scanMemoryFilesCached(workspacePath?: string | null) {
  if (workspacePath && currentRuntimeHost()?.memoryProjectKey === null) return [];
  return reader.scanMemoryFilesCached(workspacePath);
}

export async function loadMemoryIndex(workspacePath?: string | null): Promise<string> {
  if (workspacePath && currentRuntimeHost()?.memoryProjectKey === null) return '';
  const dir = await getMemoryDir(workspacePath);
  const indexPath = joinPath(dir, MEMORY_INDEX_FILENAME);
  check(indexPath, false);
  let index: string;
  try {
    index = await fs.readFile(indexPath, 'utf8');
  } catch (error) {
    if (currentRuntimeHost()?.memoryProjectKey !== undefined && !isMissingPathError(error)) throw error;
    return '';
  }
  return index && filterMemoryIndex(index, await scanMemoryAt(dir));
}
