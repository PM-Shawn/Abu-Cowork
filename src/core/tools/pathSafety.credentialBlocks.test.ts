import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { appDataDir } from '@tauri-apps/api/path';
import { lstat, readFile, stat } from '@tauri-apps/plugin-fs';
import { canonicalizeElectronPathForPolicy } from '../../utils/electronHost';
import { authorizeWorkspace, checkListPath, checkReadPath, checkWritePath, revokeWorkspace } from './pathSafety';

vi.mock('../../utils/electronHost', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/electronHost')>()),
  canonicalizeElectronPathForPolicy: vi.fn().mockResolvedValue(null),
}));

const HOME = '/Users/testuser';

/** Credential locations a model must never read, whatever folder the user has granted. */
const CLOSED_READS = [
  `${HOME}/Library/Application Support/Google/Chrome/Profile 2/Cookies`,
  `${HOME}/Library/Application Support/Google/Chrome/Default/Local Storage/leveldb/000003.log`,
  `${HOME}/Library/Application Support/Microsoft Edge/Default/Login Data`,
  `${HOME}/Library/Application Support/Firefox/Profiles/abc.default/logins.json`,
  `${HOME}/Library/Safari/History.db`,
  `${HOME}/Library/Keychains/login.keychain-db`,
  `${HOME}/Library/Application Support/1Password/data.sqlite`,
  `${HOME}/.ssh/id_ed25519`,
  `${HOME}/.gnupg/private-keys-v1.d/a.key`,
  `${HOME}/.aws/credentials`,
  `${HOME}/.config/gh/hosts.yml`,
  `${HOME}/.aliyun/config.json`,
  `${HOME}/.config/rclone/rclone.conf`,
  `${HOME}/.codex/auth.json`,
  `${HOME}/Documents/work/id_rsa`,
  `${HOME}/Documents/vault.kdbx`,
  `${HOME}/Documents/client.p12`,
  `${HOME}/Documents/work/.env`,
  `${HOME}/Documents/work/.env.production`,
  `${HOME}/.bash_history`,
  `${HOME}/.zsh_history`,
  `${HOME}/.local/share/fish/fish_history`,
  `${HOME}/.python_history`,
  `${HOME}/.config/op/config`,
  `${HOME}/.config/doctl/config.yaml`,
  `${HOME}/Library/Application Support/Slack/Cookies`,
  `${HOME}/Library/Application Support/discord/Local Storage/leveldb/000005.ldb`,
  `${HOME}/Library/Application Support/Code/Cookies`,
  `${HOME}/Library/Application Support/Cursor/User/globalStorage/state.vscdb`,
  `${HOME}/Documents/work/id_rsa_work`,
  `${HOME}/Documents/work/id_ed25519_sk`,
  `${HOME}/Documents/work/deploy_ed25519`,
  `${HOME}/Documents/work/AuthKey_ABC123.p8`,
  `${HOME}/Documents/work/release.jks`,
];

describe('pathSafety · credential locations are closed to reads', () => {
  beforeEach(() => {
    vi.mocked(canonicalizeElectronPathForPolicy).mockReset();
    vi.mocked(canonicalizeElectronPathForPolicy).mockResolvedValue(null);
    vi.mocked(lstat).mockReset();
    vi.mocked(lstat).mockResolvedValue({ isSymlink: false } as never);
    vi.mocked(stat).mockReset();
    vi.mocked(stat).mockResolvedValue({ size: 0, isDirectory: false } as never);
    vi.mocked(readFile).mockReset();
    vi.mocked(readFile).mockResolvedValue(new Uint8Array());
    authorizeWorkspace(HOME, ['read', 'write']);
  });
  afterEach(() => revokeWorkspace(HOME));

  it.each(CLOSED_READS)('refuses %s even under a granted folder', async (path) => {
    const result = await checkReadPath(path);
    expect(result.allowed).toBe(false);
    expect(result.denialKind).toBe('blocked');
    expect(result.needsPermission).toBeUndefined();
  });

  it('matches without regard to case, as the filesystem does', async () => {
    expect((await checkReadPath(`${HOME}/.SSH/ID_RSA`)).denialKind).toBe('blocked');
    expect((await checkReadPath(`${HOME}/LIBRARY/application support/google/CHROME/Default/Cookies`)).denialKind).toBe('blocked');
  });

  it.each([
    '.env.example', '.env.sample', '.env.template', '.env.dist', '.env.defaults', '.env.schema',
    '.env.local.example', '.env.d.ts', '.ENV.DIST',
    '.env.d.mts', '.env.d.cts', '.env.default', '.env.tpl', '.env.tmpl',
  ])('keeps %s, a copy made for sharing or a type declaration, readable', async (name) => {
    const result = await checkReadPath(`${HOME}/Documents/work/${name}`);
    expect(result.allowed).toBe(true);
  });

  it.each(['.env', '.env.local', '.env.production', '.env.dev', '.env.ts', '.env.d', '.env.test', '.env.d.mts.local'])('closes %s', async (name) => {
    expect((await checkReadPath(`${HOME}/Documents/work/${name}`)).denialKind).toBe('blocked');
  });

  it('closes a .pem that holds a private key and leaves a certificate readable', async () => {
    const key = new TextEncoder().encode('-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----');
    vi.mocked(readFile).mockResolvedValueOnce(key);
    const closed = await checkReadPath(`${HOME}/Documents/work/deploy.pem`);
    expect(closed.allowed).toBe(false);
    expect(closed.denialKind).toBe('blocked');

    const cert = new TextEncoder().encode('-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----');
    vi.mocked(readFile).mockResolvedValueOnce(cert);
    expect((await checkReadPath(`${HOME}/Documents/work/site.pem`)).allowed).toBe(true);
  });

  it('closes a WireGuard config by its PrivateKey line', async () => {
    vi.mocked(readFile).mockResolvedValueOnce(new TextEncoder().encode('[Interface]\nPrivateKey = abc=\n'));
    expect((await checkReadPath(`${HOME}/Documents/wg0.conf`)).denialKind).toBe('blocked');
  });

  it('closes a key-like file whose text cannot be read to tell', async () => {
    vi.mocked(readFile).mockRejectedValueOnce(new Error('EACCES'));
    expect((await checkReadPath(`${HOME}/Documents/x.key`)).denialKind).toBe('blocked');
  });

  it('closes the app\'s own data folders to reads and listings', async () => {
    const appData = `${HOME}/Library/Application Support/Abu`;
    for (const path of [`${appData}/secrets.json`, `${appData}/Cookies`]) {
      expect((await checkReadPath(path)).denialKind).toBe('blocked');
    }
    expect((await checkListPath(appData)).denialKind).toBe('blocked');
  });

  it('keeps a public key and key-like words in ordinary names readable', async () => {
    for (const name of ['id_rsa.pub', 'id_ed25519.pub', 'id_card.png', 'rsa notes.txt']) {
      const result = await checkReadPath(`${HOME}/Documents/work/${name}`);
      expect(result.denialKind, name).toBeUndefined();
    }
  });

  it('finds a private key in a large .pem bundle past the first 64 KB', async () => {
    const filler = '-----BEGIN CERTIFICATE-----\n' + 'A'.repeat(100_000) + '\n-----END CERTIFICATE-----\n';
    const bundle = new TextEncoder().encode(filler + '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n');
    vi.mocked(stat).mockResolvedValueOnce({ size: bundle.length, isDirectory: false } as never);
    vi.mocked(readFile).mockResolvedValueOnce(bundle);
    expect((await checkReadPath(`${HOME}/Documents/work/chain.pem`)).denialKind).toBe('blocked');
  });

  it('closes an extension-less file whose text is a private key', async () => {
    vi.mocked(stat).mockResolvedValueOnce({ size: 400, isDirectory: false } as never);
    vi.mocked(readFile).mockResolvedValueOnce(new TextEncoder().encode('-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n'));
    expect((await checkReadPath(`${HOME}/Documents/work/deploy_key`)).denialKind).toBe('blocked');
  });

  it('closes a larger-than-scannable .pem and leaves a larger-than-scannable Keynote .key alone', async () => {
    vi.mocked(stat).mockResolvedValueOnce({ size: 200_000_000, isDirectory: false } as never);
    expect((await checkReadPath(`${HOME}/Documents/work/huge.pem`)).denialKind).toBe('blocked');
    vi.mocked(stat).mockResolvedValueOnce({ size: 200_000_000, isDirectory: false } as never);
    expect((await checkReadPath(`${HOME}/Documents/work/talk.key`)).allowed).toBe(true);
  });

  it('closes a closed location reached through a link', async () => {
    vi.mocked(canonicalizeElectronPathForPolicy).mockResolvedValue(`${HOME}/.ssh/id_rsa`);
    const result = await checkReadPath(`${HOME}/Documents/notes.txt`);
    expect(result.denialKind).toBe('blocked');
  });

  it('keeps ordinary files readable', async () => {
    expect((await checkReadPath(`${HOME}/Documents/report.docx`)).allowed).toBe(true);
    expect((await checkReadPath(`${HOME}/Documents/keynotes.txt`)).allowed).toBe(true);
  });
});

describe('pathSafety · Docker and the GitHub CLI: the credential files, not the whole folder', () => {
  beforeEach(() => {
    vi.mocked(canonicalizeElectronPathForPolicy).mockReset();
    vi.mocked(canonicalizeElectronPathForPolicy).mockResolvedValue(null);
    vi.mocked(lstat).mockReset();
    vi.mocked(lstat).mockResolvedValue({ isSymlink: false } as never);
    vi.mocked(stat).mockReset();
    vi.mocked(stat).mockResolvedValue({ size: 0, isDirectory: false } as never);
    vi.mocked(readFile).mockReset();
    vi.mocked(readFile).mockResolvedValue(new Uint8Array());
    authorizeWorkspace(HOME, ['read', 'write']);
  });
  afterEach(() => revokeWorkspace(HOME));

  it.each([
    '.docker/config.json',
    '.docker/contexts/tls/3f2a9c/docker/key.pem',
    '.docker/contexts/tls/3f2a9c/docker/ca.pem',
    '.docker/machine/machines/default/id_rsa.pub',
    '.docker/.token_seed',
    '.config/gh/hosts.yml',
  ])('keeps ~/%s closed to reads', async (relative) => {
    const result = await checkReadPath(`${HOME}/${relative}`);
    expect(result.denialKind).toBe('blocked');
    // Closed as a listed location, not by a rule on the file's name or text.
    expect(result.reason).toContain('~/.');
  });

  it.each([
    '.docker/contexts/meta/3f2a9c/meta.json',
    '.docker/cli-plugins/docker-compose',
    '.docker/daemon.json',
    '.config/gh/config.yml',
  ])('reads ~/%s', async (relative) => {
    expect((await checkReadPath(`${HOME}/${relative}`)).allowed).toBe(true);
  });
});

describe('pathSafety · files received in WeChat for Mac', () => {
  const CONTAINER = `${HOME}/Library/Containers/com.tencent.xinWeChat`;
  const RECEIVED = `${CONTAINER}/Data/Documents/xwechat_files/wxid_abc123_1f2e/msg/file`;

  beforeEach(() => {
    vi.mocked(canonicalizeElectronPathForPolicy).mockReset();
    vi.mocked(canonicalizeElectronPathForPolicy).mockResolvedValue(null);
    vi.mocked(lstat).mockReset();
    vi.mocked(lstat).mockResolvedValue({ isSymlink: false } as never);
    vi.mocked(stat).mockReset();
    vi.mocked(stat).mockResolvedValue({ size: 0, isDirectory: false } as never);
    vi.mocked(readFile).mockReset();
    vi.mocked(readFile).mockResolvedValue(new Uint8Array());
    authorizeWorkspace(HOME, ['read', 'write']);
  });
  afterEach(() => revokeWorkspace(HOME));

  /** Make `from` a link that resolves to `to`; every other path resolves to itself. */
  const link = (from: string, to: string) => {
    vi.mocked(canonicalizeElectronPathForPolicy).mockImplementation(async (path) => (path === from ? to : null));
  };

  it('reads a received file and lists the received-files folder', async () => {
    expect((await checkReadPath(`${RECEIVED}/2026-11/contract.pdf`)).allowed).toBe(true);
    expect((await checkReadPath(`${RECEIVED}/report.xlsx`)).allowed).toBe(true);
    // ~/Library is not listed through the grant of home: the listing asks for the folder itself.
    expect(await checkListPath(`${RECEIVED}/2026-11`)).toMatchObject({ needsPermission: true, permissionPath: RECEIVED });
    authorizeWorkspace(RECEIVED, ['read']);
    try {
      expect((await checkListPath(RECEIVED)).allowed).toBe(true);
      expect((await checkListPath(`${RECEIVED}/2026-11`)).allowed).toBe(true);
    } finally {
      revokeWorkspace(RECEIVED);
    }
  });

  it('asks for the file or for the received-files folder when nothing above it is granted', async () => {
    revokeWorkspace(HOME);
    const read = await checkReadPath(`${RECEIVED}/2026-11/contract.pdf`);
    expect(read).toMatchObject({ allowed: false, needsPermission: true, permissionPath: `${RECEIVED}/2026-11/contract.pdf` });
    const list = await checkListPath(`${RECEIVED}/2026-11`);
    expect(list).toMatchObject({ allowed: false, needsPermission: true, permissionPath: RECEIVED, permissionIsFolder: true });

    authorizeWorkspace(RECEIVED, ['read']);
    try {
      expect((await checkListPath(`${RECEIVED}/2026-11`)).allowed).toBe(true);
      expect((await checkReadPath(`${RECEIVED}/2026-11/contract.pdf`)).allowed).toBe(true);
      // The rest of ~/Library is still not listed, and the grant opens nothing else in the container.
      expect((await checkListPath(`${HOME}/Library/Preferences`)).allowed).toBe(false);
      expect((await checkListPath(`${HOME}/Library/Preferences`)).needsPermission).toBeUndefined();
      expect((await checkReadPath(`${CONTAINER}/Data/Documents/xwechat_files/wxid_abc123_1f2e/msg/attach/a.dat`)).denialKind).toBe('blocked');
    } finally {
      revokeWorkspace(RECEIVED);
    }
  });

  it.each([
    `${CONTAINER}/Data/Documents/xwechat_files/wxid_abc123_1f2e/db_storage/message/message_0.db`,
    `${CONTAINER}/Data/Documents/xwechat_files/wxid_abc123_1f2e/msg/attach/a.dat`,
    `${CONTAINER}/Data/Documents/xwechat_files/wxid_abc123_1f2e/msg`,
    `${CONTAINER}/Data/Documents/xwechat_files/wxid_abc123_1f2e/msg/video/2026-11/a.mp4`,
    `${CONTAINER}/Data/Documents/xwechat_files/wxid_abc123_1f2e/msg/migrate/x`,
    `${CONTAINER}/Data/Documents/xwechat_files/wxid_abc123_1f2e/config/x`,
    `${CONTAINER}/Data/Documents/xwechat_files/wxid_abc123_1f2e/cache/x`,
    `${CONTAINER}/Data/Documents/xwechat_files/Backup/x`,
    `${CONTAINER}/Data/Documents/xwechat_files`,
    `${CONTAINER}/Data/Documents/xwechat_files/all_users/config/global_config`,
    `${CONTAINER}/Data/Documents/xwechat_files/msg/file/x.pdf`,
    `${CONTAINER}/Data/Documents/xwechat_files/a/b/msg/file/x.pdf`,
    `${CONTAINER}/Data/Library/Application Support/com.tencent.xinWeChat/key`,
    `${RECEIVED}/../../db_storage/message/message_0.db`,
    `${CONTAINER}`,
    `${HOME}/Library/Group Containers/5A4RE8SF68.com.tencent.xinWeChat/x`,
  ])('keeps %s closed to reads and listings', async (path) => {
    expect((await checkReadPath(path)).denialKind).toBe('blocked');
    expect((await checkListPath(path)).denialKind).toBe('blocked');
  });

  it('refuses a link among the received files that points elsewhere in the container', async () => {
    const database = `${CONTAINER}/Data/Documents/xwechat_files/wxid_abc123_1f2e/db_storage/message/message_0.db`;
    link(`${RECEIVED}/notes.txt`, database);
    expect((await checkReadPath(`${RECEIVED}/notes.txt`)).denialKind).toBe('blocked');
    link(`${RECEIVED}/folder`, `${CONTAINER}/Data/Documents/xwechat_files/wxid_abc123_1f2e/db_storage`);
    expect((await checkListPath(`${RECEIVED}/folder`)).denialKind).toBe('blocked');
  });

  it('refuses a link among the received files that points at another closed location', async () => {
    link(`${RECEIVED}/notes.txt`, `${HOME}/.ssh/config`);
    expect((await checkReadPath(`${RECEIVED}/notes.txt`)).denialKind).toBe('blocked');
  });

  it('refuses a link that leaves the received files for an ordinary folder', async () => {
    link(`${RECEIVED}/notes.txt`, `${HOME}/Documents/notes.txt`);
    expect((await checkReadPath(`${RECEIVED}/notes.txt`)).denialKind).toBe('blocked');
  });

  it('reads a received file through a link that stays among the received files', async () => {
    link(`${RECEIVED}/latest.pdf`, `${RECEIVED}/2026-11/contract.pdf`);
    expect((await checkReadPath(`${RECEIVED}/latest.pdf`)).allowed).toBe(true);
  });

  it('refuses a link outside the container that points at a received file', async () => {
    link(`${HOME}/Documents/shortcut.pdf`, `${RECEIVED}/contract.pdf`);
    expect((await checkReadPath(`${HOME}/Documents/shortcut.pdf`)).denialKind).toBe('blocked');
  });

  it('still closes a received file that is a secret by its name or its text', async () => {
    expect((await checkReadPath(`${RECEIVED}/.env`)).denialKind).toBe('blocked');
    expect((await checkReadPath(`${RECEIVED}/id_rsa`)).denialKind).toBe('blocked');
    vi.mocked(readFile).mockResolvedValueOnce(new TextEncoder().encode('-----BEGIN PRIVATE KEY-----\nabc\n'));
    expect((await checkReadPath(`${RECEIVED}/server.pem`)).denialKind).toBe('blocked');
  });

  it('does not open the received files to writes or deletes', async () => {
    expect((await checkWritePath(`${RECEIVED}/contract.pdf`)).denialKind).toBe('blocked');
    expect((await checkWritePath(`${RECEIVED}/contract.pdf`, undefined, { purpose: 'delete' })).denialKind).toBe('blocked');
  });

  it.each([
    'Library/Application Support/Code/User/settings.json',
    'Library/Application Support/Code/User/History/-1a2b3c/Xy9z.env',
    'Library/Application Support/Cursor/User/settings.json',
    'Library/Application Support/Windsurf/User/settings.json',
    'Library/Application Support/VSCodium/User/settings.json',
    'Library/Application Support/Code - Insiders/User/settings.json',
  ])('keeps the editor data folder closed: %s', async (relative) => {
    expect((await checkReadPath(`${HOME}/${relative}`)).denialKind).toBe('blocked');
    expect((await checkListPath(`${HOME}/${relative}`)).denialKind).toBe('blocked');
  });
});

describe('pathSafety · start-at-sign-in locations are closed to writes', () => {
  beforeEach(() => {
    vi.mocked(canonicalizeElectronPathForPolicy).mockReset();
    vi.mocked(canonicalizeElectronPathForPolicy).mockResolvedValue(null);
    vi.mocked(lstat).mockReset();
    vi.mocked(lstat).mockResolvedValue({ isSymlink: false } as never);
    vi.mocked(appDataDir).mockResolvedValue(`${HOME}/Library/Application Support/Abu`);
    authorizeWorkspace(HOME, ['read', 'write']);
  });
  afterEach(() => revokeWorkspace(HOME));

  it.each([
    `${HOME}/Library/LaunchAgents/com.example.job.plist`,
    `${HOME}/Library/LaunchDaemons/x.plist`,
    `${HOME}/.config/fish/config.fish`,
    `${HOME}/.zlogin`,
  ])('refuses a write to %s in every case', async (path) => {
    const result = await checkWritePath(path);
    expect(result.allowed).toBe(false);
    expect(result.needsPermission).toBeUndefined();
    expect(result.denialKind).toBe('blocked');
  });

  it('refuses a write to a PowerShell profile wherever Documents is', async () => {
    const result = await checkWritePath('/Volumes/Cloud/Documents/PowerShell/Microsoft.PowerShell_profile.ps1');
    expect(result.denialKind).toBe('blocked');
  });

  it('asks instead of refusing when the write is a delete', async () => {
    const result = await checkWritePath(`${HOME}/Library/LaunchAgents/com.example.job.plist`, undefined, { purpose: 'delete' });
    expect(result.denialKind).toBeUndefined();
  });
});
