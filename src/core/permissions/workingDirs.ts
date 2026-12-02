/**
 * Working-directory boundary — the single set of directories the agent may
 * operate in freely. Unifies the workspace, user-authorized directories, and a
 * small always-inside whitelist so both file and command gates share one notion
 * of "inside vs outside".
 */

import {
  getAuthorizedDirs,
  getAuthorizedWritablePaths,
  isHomeOrAncestor,
  type AuthorizationScopeId,
} from '../tools/pathSafety';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import { isWindows } from '../../utils/platform';

// Temp dirs are always considered inside (scratch space, never sensitive).
const ALWAYS_INSIDE = ['/tmp', '/private/tmp', '/var/tmp'];

function norm(raw: string): string {
  let p = raw.replace(/\\/g, '/').replace(/\/+/g, '/');
  const driveMatch = /^([A-Za-z]:)(?:\/|$)/.exec(p);
  const drive = driveMatch?.[1] ?? '';
  if (drive) p = p.slice(drive.length);
  const absolute = p.startsWith('/');
  const parts: string[] = [];

  for (const segment of p.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (parts.length > 0) {
        parts.pop();
      } else if (!absolute && !drive) {
        parts.push(segment);
      }
      continue;
    }
    parts.push(segment);
  }

  let normalized: string;
  if (drive) {
    normalized = `${drive}${absolute ? '/' : ''}${parts.join('/')}`;
  } else {
    normalized = `${absolute ? '/' : ''}${parts.join('/')}`;
  }
  if (!normalized) normalized = drive ? `${drive}${absolute ? '/' : ''}` : absolute ? '/' : '.';
  if (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return isWindows() ? normalized.toLowerCase() : normalized;
}

/**
 * Every directory the agent has been given, for reading or for writing. Not the
 * set a command may write to: a read-only grant is in here
 * (`commandWritableDirectories`).
 */
export function allWorkingDirectories(scopeId?: AuthorizationScopeId): string[] {
  const ws = useWorkspaceStore.getState().currentPath;
  const dirs = [
    ...(scopeId === undefined && ws ? [ws] : []),
    ...getAuthorizedDirs(scopeId),
    ...ALWAYS_INSIDE,
  ];
  return dirs.map(norm);
}

/**
 * Whether an absolute path is inside the working set.
 * @param dirs - optional pre-computed working dirs (avoids recomputing in loops)
 */
export function isInsideWorkingDirs(absPath: string, dirs: string[] = allWorkingDirectories()): boolean {
  const p = norm(absPath);
  return dirs.some((d) => p === d || p.startsWith(d + '/'));
}

/**
 * Directories a command may write to without that counting as leaving the
 * working set: the workspace, the folders granted for writing, and the temp
 * folders. A read-only grant lets commands inspect a tree, but never makes it
 * a write target (or, for a scoped run, a writable cwd): reading a file grants
 * its folder for reading without asking, and that must not let a command write
 * there unasked when `write_file` to the same place would ask.
 *
 * A workspace that is the home folder or a folder above it is left out, as a
 * grant of one is (`getAuthorizedWritablePaths`): `write_file` there asks for
 * a top-level folder, and a command writing there asks too. The command
 * sandbox leaves it out of its writable folders the same way
 * (`electron/commandHost.cjs` `writableRoots`).
 *
 * Scoped unattended runs do not inherit the ambient workspace.
 *
 * Asynchronous because the write grants are read only after each one's home
 * check has finished (`getAuthorizedWritablePaths`), and the workspace after
 * its own (`isHomeOrAncestor`); both reject when home cannot be found.
 */
export async function commandWritableDirectories(scopeId?: AuthorizationScopeId): Promise<string[]> {
  const ws = useWorkspaceStore.getState().currentPath;
  const workspace = scopeId === undefined && ws && !(await isHomeOrAncestor(ws)) ? [ws] : [];
  return [
    ...workspace,
    ...await getAuthorizedWritablePaths(scopeId),
    ...ALWAYS_INSIDE,
  ].map(norm);
}
