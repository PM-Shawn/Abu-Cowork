import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createMemoryReader } from '@/core/memdir/reader';
import { memoryIdentity } from '@/core/memdir/privateMemory';
import { readMemoryBytes, verifyMemoryPath, verifyMissing } from '@/core/memdir/lookup';
import { memoryTarget, validMemoryFilename } from '../memoryTarget';
import { currentRuntimeHost } from '../runtimeHostContext';
import { getMemoryDir } from './memdirPaths';
import type { ShimThrowKind } from './shimThrowKind';

export { memoryHeader } from '@/core/memdir/memoryEntry';
export const SHIM_THROW_KIND: ShimThrowKind = 'input-check';

function check(path: string, directory: boolean) {
  const host = currentRuntimeHost();
  if (host?.memoryProjectKey !== undefined && !memoryTarget(host.directories.homeDir, host.memoryProjectKey, path, directory)) {
    throw new Error(`Invalid memory ${directory ? 'directory' : 'file'}`);
  }
}

export const {
  readMemory, readMemoryFile, readMemoryRecord, scanMemory, scanMemoryAt, scanMemoryFiles,
  scanMemoryFilesAt, scanMemoryFilesCached, scanScopedMemories, loadMemoryIndex, invalidateScanCache, _resetScanCache,
} = createMemoryReader({
  directory: getMemoryDir,
  check,
  hasProject: () => currentRuntimeHost()?.memoryProjectKey !== null,
  async verifyPath(path) {
    if (currentRuntimeHost()?.memoryProjectKey === undefined) await verifyMemoryPath(path);
  },
  async verifyMissing(workspacePath, filename) {
    if (currentRuntimeHost()?.memoryProjectKey === undefined) await verifyMissing(workspacePath, filename);
  },
  async list(dir) {
    const worker = currentRuntimeHost()?.memoryProjectKey !== undefined;
    return (await fs.readdir(dir, { withFileTypes: true }))
      .filter(entry => !worker || validMemoryFilename(entry.name))
      .map(entry => ({ name: entry.name, withheld: !entry.isFile() }));
  },
  async read(path) {
    if (currentRuntimeHost()?.memoryProjectKey === undefined) return readMemoryBytes(path);
    const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile()) throw new Error('Invalid memory file');
      const bytes = await handle.readFile();
      const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      return { raw, sha256: createHash('sha256').update(bytes).digest('hex'), mtime: Number(info.mtimeMs), identity: memoryIdentity(info) };
    } finally {
      await handle.close();
    }
  },
});
