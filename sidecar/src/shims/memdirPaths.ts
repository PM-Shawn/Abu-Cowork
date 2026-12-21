import { resolveHomeDir } from '../bootstrap';
import { invoke } from '@tauri-apps/api/core';
import { inspectProject, prepareProject } from '@/core/memdir/projectAccess';
import { joinPath } from '@/utils/pathUtils';

export { joinPath };

export async function getMemoryDir(workspacePath?: string | null, inspect = false): Promise<string> {
  const home = resolveHomeDir();
  if (!workspacePath) {
    await invoke('memory_check', {});
    return joinPath(home, '.abu', 'memory');
  }
  const key = await (inspect ? inspectProject : prepareProject)(workspacePath);
  return joinPath(home, '.abu', 'projects', key, 'memory');
}
