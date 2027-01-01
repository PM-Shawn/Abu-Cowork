import { resolveHomeDir } from '../bootstrap';
import { currentRuntimeHost } from '../runtimeHostContext';
import { invoke } from '@tauri-apps/api/core';
import { inspectProject, prepareProject } from '@/core/memdir/projectAccess';
import { resolveProjectKey } from '@/core/memdir/projectKey';
import { joinPath } from '@/utils/pathUtils';

export { joinPath };

export async function getMemoryDir(workspacePath?: string | null, projectKey?: string | boolean): Promise<string> {
  const taskKey = currentRuntimeHost()?.memoryProjectKey;
  const home = resolveHomeDir();
  if (taskKey !== undefined || typeof projectKey === 'string') {
    const key = resolveProjectKey(null, taskKey === undefined ? String(projectKey) : workspacePath ? taskKey ?? undefined : undefined);
    return key ? joinPath(home, '.abu', 'projects', key, 'memory') : joinPath(home, '.abu', 'memory');
  }
  if (!workspacePath) {
    await invoke('memory_check', {});
    return joinPath(home, '.abu', 'memory');
  }
  const key = await (projectKey ? inspectProject : prepareProject)(workspacePath);
  return joinPath(home, '.abu', 'projects', key, 'memory');
}
