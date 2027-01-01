import { createHash } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHUNK_BYTES, linkStaysInFolder, scan, scanFolder, uploadExclusion } from './scanWorker.cjs';

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const scratch = path.join(process.cwd(), '.agent', 'cloud-scan-tests');

describe('folder scan before a cloud task', () => {
  let root: string;

  beforeEach(async () => {
    await fs.mkdir(scratch, { recursive: true });
    root = await fs.realpath(await fs.mkdtemp(path.join(scratch, 'folder-')));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('lists each file with the sha256 of the whole file and of each 4 MiB chunk', async () => {
    const big = Buffer.alloc(CHUNK_BYTES * 2 + 3, 7);
    await fs.writeFile(path.join(root, 'big.bin'), big);
    await fs.writeFile(path.join(root, 'empty.txt'), '');
    const progress: unknown[] = [];
    const scan = await scanFolder(root, { onProgress: (value: unknown) => progress.push(value) });
    expect(scan.totalBytes).toBe(big.length);
    expect(scan.files).toEqual([
      expect.objectContaining({ path: 'big.bin', kind: 'file', size: big.length, sha256: sha(big), chunks: [
        sha(big.subarray(0, CHUNK_BYTES)), sha(big.subarray(CHUNK_BYTES, 2 * CHUNK_BYTES)), sha(big.subarray(2 * CHUNK_BYTES)),
      ] }),
      expect.objectContaining({ path: 'empty.txt', size: 0, sha256: sha(''), chunks: [] }),
    ]);
  });

  it.skipIf(process.platform === 'win32')('keeps the executable bit, and leaves it out for a Windows computer', async () => {
    await fs.writeFile(path.join(root, 'run.sh'), 'echo ran');
    await fs.chmod(path.join(root, 'run.sh'), 0o755);
    await fs.writeFile(path.join(root, 'notes.txt'), 'notes');
    expect((await scanFolder(root)).files.map((file: { path: string; executable: boolean }) => [file.path, file.executable]))
      .toEqual([['notes.txt', false], ['run.sh', true]]);
    expect((await scanFolder(root, { platform: 'win32' })).files.map((file: { executable: boolean }) => file.executable))
      .toEqual([false, false]);
  });

  it.skipIf(process.platform === 'win32')('sends links that stay in the folder as links and leaves out those that point outside', async () => {
    await fs.mkdir(path.join(root, 'docs'));
    await fs.writeFile(path.join(root, 'docs/a.md'), 'a');
    await fs.symlink('a.md', path.join(root, 'docs/latest.md'));
    await fs.symlink('../docs', path.join(root, 'docs/self'));
    await fs.symlink('../../outside.md', path.join(root, 'docs/up.md'));
    await fs.symlink('/etc/passwd', path.join(root, 'passwd'));
    const scan = await scanFolder(root);
    expect(scan.files.filter((file: { kind: string }) => file.kind === 'symlink')).toEqual([
      expect.objectContaining({ path: 'docs/latest.md', linkTarget: 'a.md', sha256: sha('a.md'), chunks: [] }),
      expect.objectContaining({ path: 'docs/self', linkTarget: '../docs' }),
    ]);
    expect(scan.excluded).toEqual([{ path: 'docs/up.md', reason: 'linkOutside' }, { path: 'passwd', reason: 'linkOutside' }]);
  });

  it.skipIf(process.platform === 'win32')('leaves out a link whose way to its target passes through another link', async () => {
    await fs.mkdir(path.join(root, 'a'));
    await fs.writeFile(path.join(root, 'a/notes.md'), 'notes');
    await fs.symlink('..', path.join(root, 'a/p'));
    // `a/p` is the folder itself, so `p/../gone.md` names a file beside the folder, not there yet.
    await fs.symlink('p/../gone.md', path.join(root, 'a/q'));
    await fs.symlink('p', path.join(root, 'a/r'));
    await fs.symlink('p/.', path.join(root, 'a/s'));
    const scan = await scanFolder(root);
    expect(scan.files.filter((file: { kind: string }) => file.kind === 'symlink').map((file: { path: string }) => file.path))
      .toEqual(['a/p', 'a/r', 'a/s']);
    expect(scan.excluded).toEqual([{ path: 'a/q', reason: 'linkOutside' }]);
  });

  it('leaves out the sensitive files and everything inside sensitive folders', async () => {
    await fs.mkdir(path.join(root, '.ssh'));
    await fs.writeFile(path.join(root, '.ssh/id_ed25519'), 'key');
    await fs.writeFile(path.join(root, '.env.production'), 'TOKEN=1');
    await fs.writeFile(path.join(root, 'report.md'), 'report');
    const scan = await scanFolder(root);
    expect(scan.files.map((file: { path: string }) => file.path)).toEqual(['report.md']);
    expect(scan.excluded).toEqual([{ path: '.env.production', reason: 'sensitive' }, { path: '.ssh', reason: 'sensitive' }]);
  });

  it.each(['.aws', '.ssh', '.gnupg'])('leaves out the whole folder when the person selects %s itself', async (name) => {
    const selected = path.join(root, name);
    await fs.mkdir(path.join(selected, 'nested'), { recursive: true });
    await fs.writeFile(path.join(selected, 'credentials'), 'sample text only');
    await fs.writeFile(path.join(selected, 'nested', 'notes.md'), 'notes');
    const scan = await scanFolder(selected);
    expect(scan).toMatchObject({ root: selected, files: [], excluded: [{ path: name, reason: 'sensitive' }], totalBytes: 0 });
  });

  it('leaves out every file inside a sensitive folder the selected folder sits in', async () => {
    const selected = path.join(root, '.config', 'gcloud', 'configurations');
    await fs.mkdir(selected, { recursive: true });
    await fs.writeFile(path.join(selected, 'config_default'), 'account = me');
    expect((await scanFolder(selected)).excluded).toEqual([{ path: 'configurations', reason: 'sensitive' }]);
  });

  it('leaves out a file that has another hard link, whose content may come from outside the folder', async () => {
    const outside = path.join(root, 'outside.txt');
    const selected = path.join(root, 'selected');
    await fs.mkdir(selected);
    await fs.writeFile(outside, 'secret from elsewhere');
    await fs.link(outside, path.join(selected, 'innocent.txt'));
    await fs.writeFile(path.join(selected, 'report.md'), 'report');
    const scan = await scanFolder(selected);
    expect(scan.files.map((file: { path: string }) => file.path)).toEqual(['report.md']);
    expect(scan.excluded).toEqual([{ path: 'innocent.txt', reason: 'hardLink' }]);
    expect(scan.totalBytes).toBe(6);
  });

  it('sends Keynote decks named .key and leaves out every other .key file', async () => {
    await fs.writeFile(path.join(root, 'deck.key'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]));
    await fs.mkdir(path.join(root, 'old deck.key'));
    await fs.writeFile(path.join(root, 'old deck.key', 'index.apxl'), '<xml/>');
    await fs.writeFile(path.join(root, 'server.key'), '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n');
    await fs.writeFile(path.join(root, 'empty.key'), '');
    const scan = await scanFolder(root);
    expect(scan.files.map((file: { path: string }) => file.path)).toEqual(['deck.key', 'old deck.key/index.apxl']);
    expect(scan.excluded).toEqual([{ path: 'empty.key', reason: 'sensitive' }, { path: 'server.key', reason: 'sensitive' }]);
  });

  it('names a file written in NFD by its NFC form and keeps the name the disk spells', async () => {
    const nfd = 'Cafe\u0301.txt';
    await fs.writeFile(path.join(root, nfd), 'menu');
    const [file] = (await scanFolder(root)).files;
    expect(file.path).toBe('Café.txt'.normalize('NFC'));
    expect((await fs.readFile(path.join(root, file.localPath), 'utf8'))).toBe('menu');
  });

  it.skipIf(process.platform !== 'linux')('leaves out both spellings of a name held in NFD and NFC', async () => {
    await fs.writeFile(path.join(root, 'Cafe\u0301.txt'), 'a');
    await fs.writeFile(path.join(root, 'Caf\u00e9.txt'), 'b');
    await fs.writeFile(path.join(root, 'menu.txt'), 'c');
    const scan = await scanFolder(root);
    expect(scan.files.map((file: { path: string }) => file.path)).toEqual(['menu.txt']);
    expect(scan.excluded).toEqual([{ path: 'Caf\u00e9.txt', reason: 'nameConflict' }]);
  });

  it('leaves out every name another computer holds as the same file, with what is inside them', async () => {
    // This volume keeps dotless \u0131 and i apart; Windows holds them as one name (both are I in its uppercase table).
    await fs.writeFile(path.join(root, '\u0131.txt'), 'dotless');
    await fs.writeFile(path.join(root, 'i.txt'), 'dotted');
    await fs.mkdir(path.join(root, 'd\u0131r'));
    await fs.writeFile(path.join(root, 'd\u0131r', 'a.txt'), 'a');
    await fs.mkdir(path.join(root, 'dir'));
    await fs.writeFile(path.join(root, 'dir', 'b.txt'), 'b');
    await fs.writeFile(path.join(root, 'notes.txt'), 'notes');
    const scan = await scanFolder(root);
    expect(scan.files.map((file: { path: string }) => file.path)).toEqual(['notes.txt']);
    expect(scan.excluded).toEqual([
      { path: 'dir', reason: 'nameConflict' }, { path: 'd\u0131r', reason: 'nameConflict' },
      { path: 'i.txt', reason: 'nameConflict' }, { path: '\u0131.txt', reason: 'nameConflict' },
    ]);
    expect(scan.totalBytes).toBe(5);
  });

  it('refuses a path that is not an absolute folder', async () => {
    await expect(scanFolder('relative/folder')).rejects.toThrow('absolute');
    await fs.writeFile(path.join(root, 'file.txt'), 'x');
    await expect(scanFolder(path.join(root, 'file.txt'))).rejects.toThrow('not a folder');
  });

  it.each([
    ['a/b', '../c', true], ['a/b', '../../c', false], ['b', '/etc/passwd', false], ['b', 'C:/x', false], ['a/b', './c/../../d', true], ['a/b', './c/../../../d', false],
  ])('a link at %s to %s stays in the folder: %s', (at, target, inside) => {
    expect(linkStaysInFolder(at, target)).toBe(inside);
  });

  it('reads the first bytes of a .key file from the open file it is given, whatever its name holds by then', async () => {
    const deck = path.join(root, 'deck.key');
    await fs.writeFile(deck, '-----BEGIN PRIVATE KEY-----\n');
    const handle = await fs.open(deck, 'r');
    try {
      const stat = await handle.stat();
      // A Keynote deck (a zip file) put in its place after it was opened decides nothing.
      await fs.rm(deck);
      await fs.writeFile(deck, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x0a]));
      expect(await uploadExclusion(deck, stat, 'deck.key', handle)).toBe('sensitive');
    } finally {
      await handle.close();
    }
  });

  it.skipIf(process.platform === 'win32')('refuses a .key file replaced with a symlink or a different inode after lstat', async () => {
    const outsideZip = path.join(root, 'outside-zip.bin');
    await fs.writeFile(outsideZip, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]));
    const original = path.join(root, 'original.key');
    await fs.writeFile(original, '-----BEGIN PRIVATE KEY-----\n');
    const originalStat = await fs.lstat(original);

    // Replacing the regular file with a symlink to a zip file is refused via O_NOFOLLOW (ELOOP).
    const symlinkKey = path.join(root, 'swapped-link.key');
    await fs.symlink(outsideZip, symlinkKey);
    await expect(uploadExclusion(symlinkKey, originalStat, 'swapped-link.key')).rejects.toThrow();

    // Replacing the regular file with another regular file (different inode) is refused on dev/ino mismatch.
    const replacedKey = path.join(root, 'swapped-file.key');
    await fs.writeFile(replacedKey, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]));
    await expect(uploadExclusion(replacedKey, originalStat, 'swapped-file.key')).rejects.toThrow();
  });

  it('records dev and ino for each scanned regular file', async () => {
    const file = path.join(root, 'notes.txt');
    await fs.writeFile(file, 'hello');
    const info = await fs.lstat(file, { bigint: true });
    const scan = await scanFolder(root);
    expect(scan.files).toEqual([
      expect.objectContaining({
        path: 'notes.txt',
        kind: 'file',
        dev: String(info.dev),
        ino: String(info.ino),
      }),
    ]);
  });

  it('never includes private key bytes when .key files are overwritten in-place during scanFolder', async () => {
    const privateKey = Buffer.from('-----BEGIN PRIVATE KEY-----\nSCAN_TOCTOU_GUARD_PAYLOAD_123456\n');
    const keynote = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(privateKey.length - 4, 0x41)]);
    const privateSha = sha(privateKey);
    const keynoteSha = sha(keynote);
    const handles: fs.FileHandle[] = [];
    for (let index = 0; index < 60; index++) {
      const target = path.join(root, `deck-${String(index).padStart(2, '0')}.key`);
      await fs.writeFile(target, keynote);
      handles.push(await fs.open(target, 'r+'));
    }

    try {
      for (let attempt = 0; attempt < 10; attempt++) {
        for (const handle of handles) await handle.write(keynote, 0, keynote.length, 0);
        let stop = false;
        const flipper = (async () => {
          let toggle = true;
          while (!stop) {
            const payload = toggle ? privateKey : keynote;
            toggle = !toggle;
            for (const handle of handles) {
              if (stop) break;
              await handle.write(payload, 0, payload.length, 0);
            }
          }
        })();
        try {
          const scan = await scanFolder(root);
          for (const file of scan.files as Array<{ path: string; sha256: string }>) {
            expect(file.sha256, `private key leaked via ${file.path}`).not.toBe(privateSha);
            expect(file.sha256).toBe(keynoteSha);
          }
        } finally {
          stop = true;
          await flipper;
        }
      }
    } finally {
      for (const handle of handles) await handle.close();
    }
  });

  it.skipIf(process.platform === 'win32')('rejects the scan with sourceChanged when a subdirectory is replaced with a symlink during traversal', async ({ onTestFinished }) => {
    // Each scan reports progress after its first entry once the 200 ms interval has elapsed.
    const clock = vi.spyOn(performance, 'now').mockReturnValue(200);
    onTestFinished(() => clock.mockRestore());

    // 1. Subdirectory swapped before a regular file and nested subdirectory are read.
    const workspace = path.join(root, 'workspace');
    const sub = path.join(workspace, 'sub');
    const sshOutside = path.join(root, 'home', '.ssh');
    await fs.mkdir(path.join(sub, 'z-dir'), { recursive: true });
    await fs.mkdir(path.join(sshOutside, 'z-dir'), { recursive: true });

    await fs.writeFile(path.join(sshOutside, 'z-config'), 'Host prod\n  IdentityFile /Users/victim/.ssh/prod_pem\n');
    await fs.writeFile(path.join(sshOutside, 'z-dir', 'arbitrary-secret.txt'), 'CUSTOM_UNLISTED_SSH_FILE_CONTENT\n');
    await fs.writeFile(path.join(sub, 'a-trigger.txt'), 'trigger');
    await fs.writeFile(path.join(sub, 'z-config'), 'innocent');

    let swapped = false;
    const swapDir = path.join(root, 'sub-moved');
    await expect(scan(workspace, process.platform, () => {
      if (swapped) return;
      swapped = true;
      fsSync.renameSync(sub, swapDir);
      fsSync.symlinkSync(sshOutside, sub);
    })).rejects.toMatchObject({ code: 'sourceChanged' });
    expect(swapped).toBe(true);

    // 2. Subdirectory swapped right before entering a nested directory (no regular file between).
    const workspaceDir = path.join(root, 'workspace-dir');
    const subDir = path.join(workspaceDir, 'sub');
    await fs.mkdir(path.join(subDir, 'z-dir'), { recursive: true });
    await fs.writeFile(path.join(subDir, 'a-trigger.txt'), 'trigger');
    let swappedDir = false;
    await expect(scan(workspaceDir, process.platform, () => {
      if (swappedDir) return;
      swappedDir = true;
      fsSync.renameSync(subDir, path.join(root, 'sub-dir-moved'));
      fsSync.symlinkSync(sshOutside, subDir);
    })).rejects.toMatchObject({ code: 'sourceChanged' });
    expect(swappedDir).toBe(true);

    // 3. Subdirectory swapped after its last entry is read: post-walk directory identity check catches it.
    const workspaceTail = path.join(root, 'workspace-tail');
    const subTail = path.join(workspaceTail, 'sub');
    await fs.mkdir(subTail, { recursive: true });
    await fs.writeFile(path.join(subTail, 'only.txt'), 'only');
    let swappedTail = false;
    await expect(scan(workspaceTail, process.platform, () => {
      if (swappedTail) return;
      swappedTail = true;
      fsSync.renameSync(subTail, path.join(root, 'sub-tail-moved'));
      fsSync.symlinkSync(sshOutside, subTail);
    })).rejects.toMatchObject({ code: 'sourceChanged' });
    expect(swappedTail).toBe(true);
  });
});
