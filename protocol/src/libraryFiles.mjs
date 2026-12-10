export const MAX_LIBRARY_FILE_BYTES = 512 * 1024 ** 2;

const windowsDeviceName = /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(\..*)?$/i;

export function isPlainPathSegment(segment) {
  if (!segment || /[. ]$|[\\/:<>"|?*]/u.test(segment) || windowsDeviceName.test(segment)) return false;
  for (const character of segment) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

/**
 * The synced library a desktop and its server keep the same: `memory`, `skills` and `agents`,
 * and a project's `memory` and `skills`. The generated memory index and files whose name starts
 * with a dot (markers such as `memory/.secret-sweep-v1`) are left out. Undefined for any other path.
 */
export function libraryCategory(path) {
  const parts = path.split('/');
  if (!parts.every(isPlainPathSegment) || parts.at(-1).startsWith('.')) return undefined;
  const project = parts[0] === 'projects';
  if (parts.length < (project ? 4 : 2)) return undefined;
  const scope = parts[project ? 2 : 0];
  if (scope === 'memory' && parts.at(-1).toUpperCase() !== 'MEMORY.MD') return scope;
  if (scope === 'skills' || (!project && scope === 'agents')) return scope;
  return undefined;
}
