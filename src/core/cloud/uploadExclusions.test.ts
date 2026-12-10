import { describe, expect, it } from 'vitest';
import { isExcludedFromUpload, UPLOAD_EXCLUDED_NAMES } from './uploadExclusions';

describe('files a cloud task never receives (tech plan §11.1)', () => {
  it.each([
    ['.env', '.env'],
    ['.env.*', 'app/.env.local'],
    ['*.pem', 'certs/server.pem'],
    ['*.key', 'certs/server.key'],
    ['*.p12', 'signing/apple.p12'],
    ['*.pfx', 'signing/windows.PFX'],
    ['*.keystore', 'android/release.keystore'],
    ['*.jks', 'android/upload.jks'],
    ['id_rsa*', 'keys/id_rsa.pub'],
    ['id_ed25519*', 'id_ed25519'],
    ['id_ecdsa*', 'backup/id_ecdsa_old'],
    ['.ssh/', '.ssh/config'],
    ['.gnupg/', 'home/.gnupg/pubring.kbx'],
    ['.aws/credentials', '.aws/credentials'],
    ['.netrc', '.netrc'],
    ['.npmrc', 'web/.npmrc'],
    ['.pypirc', '.pypirc'],
    ['credentials.json', 'google/credentials.json'],
    ['*.kdbx', 'vault/passwords.kdbx'],
    ['*.keychain-db', 'login.keychain-db'],
  ])('leaves out %s (%s)', (rule, path) => {
    expect(UPLOAD_EXCLUDED_NAMES).toContain(rule);
    expect(isExcludedFromUpload(path)).toBe(true);
  });

  it.each([
    '.config/gcloud/credentials.db', '.kube/config', '.docker/config.json', '.git-credentials', '.zshrc',
    'Library/Keychains/login.keychain', 'AppData/Roaming/Microsoft/Credentials/blob', '_netrc',
  ])('leaves out the sensitive home path %s that file tools refuse', (path) => {
    expect(isExcludedFromUpload(path)).toBe(true);
  });

  it.each(['report.md', 'environment.md', 'src/env.ts', 'keys.txt', 'notes/ssh.md', 'pem/readme.md', 'credentials.md', 'aws/credentials.md'])(
    'keeps %s', (path) => {
      expect(isExcludedFromUpload(path)).toBe(false);
    });
});
