/**
 * Memdir Paths — memory directory resolution.
 *
 * Resolution (aligned with Claude Code):
 *   With project:    ~/.abu/projects/<project-key>/memory/
 *   Without:         ~/.abu/memory/                    (global fallback)
 */

import { homeDir } from '@tauri-apps/api/path';
import { invoke } from '@tauri-apps/api/core';
import { joinPath, normalizeSeparators } from '../../utils/pathUtils';
import { MEMORY_INDEX_FILENAME } from './types';
import { resolveProjectKey } from './projectKey';

import { inspectProject, prepareProject, waitForProjectStartup } from './projectAccess';

// ── Cached home dir (avoid repeated IPC) ──

let cachedHome: string | null = null;

async function getCachedHome(): Promise<string> {
  if (!cachedHome) cachedHome = await homeDir();
  return cachedHome;
}

// ── Memory directory paths ──

/**
 * Get the memory directory for the project key, workspace or global scope.
 */
export async function getMemoryDir(workspacePath?: string | null, projectKey?: string | boolean): Promise<string> {
  await waitForProjectStartup();
  const home = await getCachedHome();
  if (typeof projectKey === 'string' || workspacePath) {
    const key = typeof projectKey === 'string' ? resolveProjectKey(null, projectKey)!
      : await (projectKey ? inspectProject : prepareProject)(workspacePath!);
    return joinPath(home, '.abu', 'projects', key, 'memory');
  }
  await invoke('memory_check', {});
  return joinPath(home, '.abu', 'memory');
}

/**
 * Get the MEMORY.md entrypoint path for a given workspace.
 */
export async function getMemoryEntrypoint(workspacePath?: string | null, projectKey?: string): Promise<string> {
  const dir = await getMemoryDir(workspacePath, projectKey);
  return joinPath(dir, MEMORY_INDEX_FILENAME);
}

/**
 * Check if an absolute path is inside any Abu memory directory.
 * Used by pathSafety.ts to whitelist memory directories for file tools.
 */
export async function isMemoryPath(absolutePath: string): Promise<boolean> {
  const home = await getCachedHome();
  const normalized = normalizeSeparators(absolutePath);

  // Global memory dir: ~/.abu/memory/
  const globalDir = joinPath(home, '.abu', 'memory');
  if (normalized.startsWith(globalDir + '/') || normalized === globalDir) {
    return true;
  }

  // Per-project memory dir: ~/.abu/projects/*/memory/
  const projectsPrefix = joinPath(home, '.abu', 'projects');
  if (normalized.startsWith(projectsPrefix + '/')) {
    const rest = normalized.slice(projectsPrefix.length + 1);
    // The first segment identifies the project.
    const parts = rest.split('/');
    if (parts.length >= 2 && parts[1] === 'memory') {
      return true;
    }
  }

  return false;
}

/** Reset cached home (for testing) */
export function _resetCachedHome(): void {
  cachedHome = null;
}
