import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testDir, type TestDir } from '../testing/fixtures';
import { holdWorkingFolder, inFolder } from './heldFolder';

// A task changes its folder while the daemon works in it: a folder the daemon checked may be
// replaced by a link out of the task's folder between the check and the change.

describe('work in a held folder', () => {
  let dir: TestDir;
  let root: string;
  let outside: string;

  beforeEach(() => {
    dir = testDir();
    root = join(dir.path, 'task');
    outside = join(dir.path, 'outside');
    mkdirSync(join(root, 'docs'), { recursive: true });
    mkdirSync(outside);
  });
  afterEach(() => dir.remove());

  it('writes into the folder it checked when that folder is swapped for a link out of the task folder meanwhile', () => {
    inFolder(root, ['docs'], () => {
      // The task moves the folder away and leaves a link to a folder outside in its place.
      renameSync(join(root, 'docs'), join(root, 'moved'));
      symlinkSync(outside, join(root, 'docs'));
      writeFileSync('report.txt', 'result');
    });
    expect(readFileSync(join(root, 'moved', 'report.txt'), 'utf8')).toBe('result');
    expect(existsSync(join(outside, 'report.txt'))).toBe(false);
  });

  it('refuses a folder on the way that is a link, and makes missing folders only when asked', () => {
    symlinkSync(outside, join(root, 'link'));
    expect(() => inFolder(root, ['link'], () => writeFileSync('x', 'x'))).toThrow('link is not inside a folder');
    expect(() => inFolder(root, ['new'], () => 1)).toThrow('File not found');
    expect(inFolder(root, ['new', 'deeper'], () => 2, { create: true })).toBe(2);
    for (const made of ['new', 'new/deeper']) expect(statSync(join(root, made)).mode & 0o7777).toBe(0o2770);
    expect(existsSync(join(outside, 'x'))).toBe(false);
  });

  it('leaves the working folder of the process as it was', () => {
    const before = process.cwd();
    expect(() => inFolder(root, ['docs'], () => { throw new Error('Work failed'); })).toThrow('Work failed');
    inFolder(root, ['docs'], () => undefined);
    expect(process.cwd()).toBe(before);
  });

  it('returns to the daemon\'s own folder when the folder the process stood in was renamed meanwhile', () => {
    const before = process.cwd();
    const home = join(dir.path, 'data');
    const elsewhere = join(dir.path, 'elsewhere');
    mkdirSync(home);
    mkdirSync(elsewhere);
    try {
      holdWorkingFolder(home);
      process.chdir(elsewhere);
      inFolder(root, [], () => renameSync(elsewhere, join(dir.path, 'renamed')));
      expect(process.cwd()).toBe(realpathSync(home));
    } finally {
      holdWorkingFolder(before);
    }
  });
});
