import type { ToolFileAccess } from '@/core/tools/fileOperation';
import { currentRuntimeHost } from '../../../../sidecar/src/runtimeHostContext';

async function access<T>(path: string, run: (files: ToolFileAccess) => Promise<T>): Promise<T> {
  const host = currentRuntimeHost();
  if (!host) throw new Error('File access requires an active task environment');
  const files = await host.openFileOperation('file', { path });
  try {
    await files.prepare();
    return await run(files);
  } finally {
    await files.dispose();
  }
}

export const readTextFile = (path: string) => access(path, files => files.readTextFile(path));
export const readFile = (path: string) => access(path, files => files.readFile(path));
export const writeTextFile = (path: string, contents: string) => access(path, files => files.writeTextFile(path, contents));
export const readDir = (path: string) => access(path, files => files.readDir(path));
export const exists = (path: string) => access(path, files => files.exists(path));
export const stat = (path: string) => access(path, files => files.stat(path));
