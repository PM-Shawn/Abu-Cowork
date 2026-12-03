import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { homeDir } from '@tauri-apps/api/path';
import { lstat } from '@tauri-apps/plugin-fs';

vi.mock('../../utils/electronHost', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/electronHost')>()),
  canonicalizeElectronPathForPolicy: vi.fn().mockResolvedValue(null),
}));

const HOME = '/Users/testuser';
const PROJECT = `${HOME}/project`;

// A grant of the home folder must never write. Whether a grant is one is known
// only once the home folder is: these cases cover the time before that, and a
// lookup that fails. Each starts from a module that has not found home yet.
describe('pathSafety · a home grant before the home folder is known', () => {
  let pathSafety: typeof import('./pathSafety');

  beforeEach(async () => {
    vi.resetModules();
    vi.mocked(lstat).mockReset();
    vi.mocked(lstat).mockResolvedValue({ isSymlink: false } as never);
    pathSafety = await import('./pathSafety');
  });
  afterEach(() => {
    vi.mocked(homeDir).mockReset();
    vi.mocked(homeDir).mockResolvedValue(HOME);
  });

  it('fails the write check and the writable list while homeDir() fails, and never lists home', async () => {
    vi.mocked(homeDir).mockRejectedValue(new Error('home lookup failed'));
    pathSafety.authorizeWorkspace(HOME, ['read', 'write']);
    pathSafety.authorizeWorkspace(PROJECT, ['read', 'write']);

    await expect(pathSafety.checkWritePath(`${HOME}/Documents/a.txt`)).rejects.toThrow('home lookup failed');
    await expect(pathSafety.checkWritePath(HOME)).rejects.toThrow('home lookup failed');
    // No list at all: the sandbox is given no writable folder from a failed check.
    await expect(pathSafety.getAuthorizedWritablePaths()).rejects.toThrow('home lookup failed');

    // The lookup works again: the check that failed is made now, and home is not writable.
    vi.mocked(homeDir).mockResolvedValue(HOME);
    expect(await pathSafety.getAuthorizedWritablePaths()).toEqual([PROJECT]);
    expect((await pathSafety.checkWritePath(`${HOME}/Library/Application Support/Foo/x.txt`)).allowed).toBe(false);
    expect((await pathSafety.checkWritePath(`${PROJECT}/a.txt`)).allowed).toBe(true);
  });

  it('waits for a slow homeDir() before it lists the writable folders', async () => {
    let release: (home: string) => void = () => {};
    vi.mocked(homeDir).mockReturnValue(new Promise<string>((resolve) => { release = resolve; }));
    pathSafety.authorizeWorkspace(HOME, ['read', 'write']);
    pathSafety.authorizeWorkspace(PROJECT, ['read', 'write']);

    const listed = pathSafety.getAuthorizedWritablePaths();
    release(HOME);
    expect(await listed).toEqual([PROJECT]);
  });

  it('gives a scope the same wait', async () => {
    let release: (home: string) => void = () => {};
    vi.mocked(homeDir).mockReturnValue(new Promise<string>((resolve) => { release = resolve; }));
    const scopeId = pathSafety.createAuthorizationScope();
    pathSafety.scopedAuthorizeWorkspace(scopeId, HOME, ['read', 'write']);

    const listed = pathSafety.getAuthorizedWritablePaths(scopeId);
    release(HOME);
    expect(await listed).toEqual([]);
    pathSafety.disposeAuthorizationScope(scopeId);
  });
});
