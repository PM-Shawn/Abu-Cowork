import { describe, expect, it } from 'vitest';
import { isExcludedFromUpload, needsKeyHead, UPLOAD_EXCLUDED_NAMES, type UploadEntry } from './uploadExclusions';

const FILE: UploadEntry = { kind: 'file', head: new Uint8Array([0x2d, 0x2d, 0x2d, 0x2d]) };
const ZIP: UploadEntry = { kind: 'file', head: new Uint8Array([0x50, 0x4b, 0x03, 0x04]) };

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
    ['*id_rsa*', 'keys/id_rsa.pub'],
    ['*id_ed25519*', 'id_ed25519'],
    ['*id_ecdsa*', 'backup/id_ecdsa_old'],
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
    expect(isExcludedFromUpload(path, FILE)).toBe(true);
  });

  it.each(['.id_rsa', 'ID_RSA', 'keys/old.id_rsa', 'backup_id_ed25519', '.ID_ECDSA.bak', '.ENV.LOCAL', 'certs/.hidden.PEM'])(
    'leaves out %s, a private key or secret file named with another case or a prefix', (path) => {
      expect(isExcludedFromUpload(path, FILE)).toBe(true);
    });

  it.each([
    '.config/gcloud/credentials.db', '.kube/config', '.docker/config.json', '.git-credentials', '.zshrc',
    'Library/Keychains/login.keychain', 'AppData/Roaming/Microsoft/Credentials/blob', '_netrc',
  ])('leaves out the sensitive home path %s that file tools refuse', (path) => {
    expect(isExcludedFromUpload(path, { kind: 'file' })).toBe(true);
  });

  it.each(['report.md', 'environment.md', 'src/env.ts', 'keys.txt', 'notes/ssh.md', 'pem/readme.md', 'credentials.md', 'aws/credentials.md'])(
    'keeps %s', (path) => {
      expect(isExcludedFromUpload(path, { kind: 'file' })).toBe(false);
    });

  describe('a .key file is sent only when it is a Keynote deck', () => {
    it('sends a zip file and a Keynote folder', () => {
      expect(isExcludedFromUpload('slides/deck.key', ZIP)).toBe(false);
      expect(isExcludedFromUpload('slides/Deck.KEY', { kind: 'directory' })).toBe(false);
    });

    it('leaves out any other .key file, an empty one and a link', () => {
      expect(isExcludedFromUpload('server.key', FILE)).toBe(true);
      expect(isExcludedFromUpload('empty.key', { kind: 'file', head: new Uint8Array() })).toBe(true);
      expect(isExcludedFromUpload('short.key', { kind: 'file', head: new Uint8Array([0x50, 0x4b]) })).toBe(true);
      expect(isExcludedFromUpload('link.key', { kind: 'other' })).toBe(true);
    });

    it('asks for the first bytes of a .key file only', () => {
      expect(needsKeyHead('slides/deck.key')).toBe(true);
      expect(needsKeyHead('slides/deck.keynote')).toBe(false);
      expect(() => isExcludedFromUpload('deck.key', { kind: 'file' })).toThrow('first bytes');
    });
  });
});
