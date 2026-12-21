import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

export function projectKey(workspacePath: string): string {
  const slashes = workspacePath.replace(/\\/g, '/');
  const unc = slashes.startsWith('//');
  let path = (unc ? '/' : '') + slashes.replace(/\/{2,}/g, '/').normalize('NFC');
  const drive = /^[a-z]:/i.test(path);
  if (!/^(?:\/{1,2}|[a-z]:\/)$/i.test(path)) path = path.replace(/\/$/, '');
  if (drive || unc) path = path.toLowerCase();
  const label = path.slice(path.lastIndexOf('/') + 1).replace(/[^a-zA-Z0-9]/gu, '-').slice(0, 32);
  return `p2_${label}_${bytesToHex(sha256(path))}`;
}

/** Hosted runs supply a key for their origin instead of the mounted path. */
export function resolveProjectKey(workspacePath?: string | null, supplied?: string): string | undefined {
  if (supplied !== undefined) {
    if (!/^[a-zA-Z0-9_-]+$/.test(supplied)) throw new Error('Invalid project key');
    return supplied;
  }
  return workspacePath ? projectKey(workspacePath) : undefined;
}
