/**
 * Files a folder sent to the cloud leaves out (tech plan §11.1): the names below and the
 * sensitive home paths that file tools refuse. The list is shown under 「不上传的文件」; it
 * has no per-file choice. Links that point out of the folder are left out as well, by the scan.
 * Relative imports only: the Electron scan worker loads this file directly.
 */
import { SENSITIVE_HOME_PATHS, WINDOWS_SENSITIVE_HOME_PATHS } from '../tools/sensitivePaths.ts';

export const UPLOAD_EXCLUDED_NAMES: readonly string[] = [
  '.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx', '*.keystore', '*.jks', 'id_rsa*', 'id_ed25519*', 'id_ecdsa*',
  '.ssh/', '.gnupg/', '.aws/credentials', '.netrc', '.npmrc', '.pypirc', 'credentials.json', '*.kdbx', '*.keychain-db',
];

/** A `*` in a name stands for any run of characters. */
function namePattern(rule: string): RegExp {
  const escaped = rule.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${escaped}$`, 'u');
}

const NAME_RULES = UPLOAD_EXCLUDED_NAMES.filter((rule) => !rule.includes('/')).map(namePattern);
/** Folders and paths left out wherever they sit in the folder, with everything below them. */
const SEQUENCES = [...new Set([
  ...UPLOAD_EXCLUDED_NAMES.filter((rule) => rule.includes('/')).map((rule) => rule.replace(/\/$/u, '')),
  ...SENSITIVE_HOME_PATHS, ...WINDOWS_SENSITIVE_HOME_PATHS,
].map((rule) => rule.toLowerCase()))].map((rule) => rule.split('/'));

/** Whether a relative path (slash separated) is left out of an upload. Names compare without case. */
export function isExcludedFromUpload(path: string): boolean {
  const parts = path.normalize('NFC').toLowerCase().split('/');
  const name = parts[parts.length - 1];
  if (NAME_RULES.some((rule) => rule.test(name))) return true;
  return SEQUENCES.some((sequence) => {
    for (let start = 0; start + sequence.length <= parts.length; start++) {
      if (sequence.every((part, index) => parts[start + index] === part)) return true;
    }
    return false;
  });
}
