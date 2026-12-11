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

/** The longest name macOS, Windows and Linux all hold, in UTF-8 bytes. */
const MAX_NAME_BYTES = 255;
const utf8 = new TextEncoder();

/** A name every computer can hold: plain on Windows and at most 255 bytes in UTF-8. */
export function isPortableName(name) {
  return isPlainPathSegment(name) && utf8.encode(name).length <= MAX_NAME_BYTES;
}

/**
 * The shared manifest key treats canonical spellings and Unicode case variants as one name.
 */
export function portablePathKey(path) {
  return caseFold(path.normalize('NFD')).normalize('NFC');
}
