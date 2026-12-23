import { caseFold } from 'unicode-case-folding';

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
 * and a project's `memory` and `skills`, and the personality in `SOUL.md`. The generated memory index and files whose name starts
 * with a dot (markers such as `memory/.secret-sweep-v1`) are left out. Undefined for any other path.
 */
export function libraryCategory(path) {
  if (path === 'SOUL.md') return 'soul';
  const parts = path.split('/');
  if (!parts.every(isPlainPathSegment) || parts.at(-1).startsWith('.')) return undefined;
  const project = parts[0] === 'projects';
  if (parts.length < (project ? 4 : 2)) return undefined;
  if (project && parts[1].startsWith('.migrating-')) return undefined;
  const scope = parts[project ? 2 : 0];
  if (scope === 'memory' && parts.at(-1).toUpperCase() !== 'MEMORY.MD') return scope;
  if (scope === 'skills' || (!project && scope === 'agents')) return scope;
  return undefined;
}

/** The longest name macOS, Windows and Linux all hold, in UTF-8 bytes. */
const MAX_NAME_BYTES = 255;
const utf8 = new TextEncoder();

/** A name every computer can hold: plain on Windows and at most 255 bytes in UTF-8. */
export function isPortableName(name) {
  return isPlainPathSegment(name) && utf8.encode(name).length <= MAX_NAME_BYTES;
}

export function validMemoryFilename(name) {
  return isPortableName(name) && !name.startsWith('.') && name.toLowerCase().endsWith('.md')
    && !['MEMORY.MD', 'SOUL.MD'].includes(name.toUpperCase());
}

/**
 * The shared manifest key treats canonical spellings and Unicode case variants as one name.
 * Each character with a single-character uppercase takes it first, as NTFS compares names
 * through its uppercase table (dotless ı is I there, as i is); Unicode case folding follows.
 */
export function portablePathKey(path) {
  let upper = '';
  for (const character of path.normalize('NFC')) {
    const mapped = character.toUpperCase();
    upper += [...mapped].length === 1 ? mapped : character;
  }
  return caseFold(upper.normalize('NFD')).normalize('NFC');
}
