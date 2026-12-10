/**
 * Files a folder sent to the cloud leaves out (tech plan §11.1): the names below and the
 * sensitive home paths that file tools refuse. The list is shown under 「不上传的文件」; it
 * has no per-file choice. Links that point out of the folder are left out as well, by the scan.
 * Relative imports only: the Electron scan worker loads this file directly.
 */
import { SENSITIVE_HOME_PATHS, WINDOWS_SENSITIVE_HOME_PATHS } from '../tools/sensitivePaths.ts';

export const UPLOAD_EXCLUDED_NAMES: readonly string[] = [
  '.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx', '*.keystore', '*.jks', '*id_rsa*', '*id_ed25519*', '*id_ecdsa*',
  '.ssh/', '.gnupg/', '.aws/credentials', '.netrc', '.npmrc', '.pypirc', 'credentials.json', '*.kdbx', '*.keychain-db',
];

/** The first bytes of a zip file, which a Keynote deck is. */
const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04];
/** How many bytes of a `.key` file decide whether it is a Keynote deck. */
export const KEY_HEAD_BYTES = ZIP_SIGNATURE.length;

/**
 * What the scan found at a path. A `.key` file brings its first `KEY_HEAD_BYTES` bytes:
 * a Keynote deck (a zip file, or a folder for older Keynote) is sent, any other `.key` is not.
 */
export type UploadEntry = { kind: 'directory' } | { kind: 'file'; head?: Uint8Array } | { kind: 'other' };

/** A `*` in a name stands for any run of characters. */
function namePattern(rule: string): RegExp {
  const escaped = rule.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${escaped}$`, 'u');
}

const KEY_RULE = namePattern('*.key');
const NAME_RULES = UPLOAD_EXCLUDED_NAMES.filter((rule) => !rule.includes('/') && rule !== '*.key').map(namePattern);
/** Folders and paths left out wherever they sit in the folder, with everything below them. */
const SEQUENCES = [...new Set([
  ...UPLOAD_EXCLUDED_NAMES.filter((rule) => rule.includes('/')).map((rule) => rule.replace(/\/$/u, '')),
  ...SENSITIVE_HOME_PATHS, ...WINDOWS_SENSITIVE_HOME_PATHS,
].map((rule) => rule.toLowerCase()))].map((rule) => rule.split('/'));

const lastName = (path: string) => path.normalize('NFC').toLowerCase().split('/').pop()!;

/** Whether the contents of a file at `path` decide if it is sent: the name ends with `.key`. */
export function needsKeyHead(path: string): boolean {
  return KEY_RULE.test(lastName(path));
}

function isKeynoteDeck(entry: UploadEntry): boolean {
  if (entry.kind === 'directory') return true;
  if (entry.kind !== 'file') return false;
  if (!entry.head) throw new Error('A .key file needs its first bytes to decide whether it is sent');
  return ZIP_SIGNATURE.every((byte, index) => entry.head![index] === byte);
}

/** Whether a relative path (slash separated) is left out of an upload. Names compare without case. */
export function isExcludedFromUpload(path: string, entry: UploadEntry): boolean {
  const parts = path.normalize('NFC').toLowerCase().split('/');
  const name = parts[parts.length - 1];
  if (NAME_RULES.some((rule) => rule.test(name))) return true;
  if (KEY_RULE.test(name) && !isKeynoteDeck(entry)) return true;
  return SEQUENCES.some((sequence) => {
    for (let start = 0; start + sequence.length <= parts.length; start++) {
      if (sequence.every((part, index) => parts[start + index] === part)) return true;
    }
    return false;
  });
}
