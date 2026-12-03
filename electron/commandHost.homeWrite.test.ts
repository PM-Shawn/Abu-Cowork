/**
 * The home folder is never one write unit for a command: the sandbox profile
 * leaves it (and every folder above it) out of the writable folders, whether
 * it arrives as the working directory or among the writable paths, as it does
 * when the user picked `~` as the workspace. The profile is read as text: what
 * Seatbelt is given is what is asserted.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require_ = createRequire(import.meta.url);
const { generateSeatbeltProfile } = require_('./commandHost.cjs') as {
  generateSeatbeltProfile: (cwd: string | undefined, extra: string[], home: string, proxyPort?: number) => string;
};

const HOME = '/Users/tester';

/** The folders the profile makes writable, as Seatbelt reads them: SBPL strings escape `\` and `"` with a `\`. */
function writableFolders(profile: string): string[] {
  return profile.split('\n')
    .map((line) => /^\(allow file-write\* \(subpath "(.*)"\)\)$/.exec(line)?.[1]?.replace(/\\(.)/g, '$1'))
    .filter((folder): folder is string => folder !== undefined);
}

describe('Seatbelt profile · the home folder as a write unit', () => {
  it('does not make home writable when it is the working directory and the workspace', () => {
    const folders = writableFolders(generateSeatbeltProfile(HOME, [HOME], HOME));
    expect(folders).not.toContain(HOME);
    expect(folders.filter((folder) => HOME.startsWith(folder) || folder.startsWith(`${HOME}/`))).toEqual([]);
  });

  it('leaves out the folders above home, in any spelling of the path', () => {
    const folders = writableFolders(generateSeatbeltProfile('/Users', ['/', '/Users/', '/users/tester', `${HOME}/`, `${HOME}/proj/..`], HOME));
    for (const folder of ['/', '/Users', '/Users/', '/users/tester', `${HOME}/`, `${HOME}/proj/..`]) {
      expect(folders).not.toContain(folder);
    }
  });

  it('keeps the folders granted inside home, and a working directory below it, writable', () => {
    const folders = writableFolders(generateSeatbeltProfile(`${HOME}/proj`, [HOME, `${HOME}/Documents`], HOME));
    expect(folders).toContain(`${HOME}/proj`);
    expect(folders).toContain(`${HOME}/Documents`);
    expect(folders).not.toContain(HOME);
  });

  it('leaves out a link that leads to home', () => {
    // The real path, as `writableRoots` compares it: `os.tmpdir()` may name the folder otherwise
    // (`/var/folders/…` for `/private/var/folders/…` on macOS, a `RUNNER~1` short name on Windows).
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'abu-home-link-')));
    try {
      const home = path.join(root, 'home');
      fs.mkdirSync(path.join(home, 'proj'), { recursive: true });
      const link = path.join(root, 'link-to-home');
      fs.symlinkSync(home, link, 'dir');
      const folders = writableFolders(generateSeatbeltProfile(link, [link, path.join(home, 'proj')], home));
      expect(folders).not.toContain(link);
      expect(folders).toContain(path.join(home, 'proj'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
