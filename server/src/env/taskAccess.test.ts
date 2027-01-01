import { closeSync, mkdirSync, openSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeWorkspace } from '../daemon/workspaces';
import { testDir, type TestDir } from '../testing/fixtures';
import { setTaskAccount, shareDescriptor, shareEntry } from './taskAccess';

const owners = vi.hoisted(() => ({ calls: [] as Array<[number, number]> }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, fchownSync: (_fd: number, uid: number, gid: number) => { owners.calls.push([uid, gid]); } };
});

const modeOf = (path: string) => statSync(path).mode & 0o7777;

describe('what the daemon puts into a task folder', () => {
  let dir: TestDir;
  let umask: number;

  beforeEach(() => {
    dir = testDir();
    owners.calls.length = 0;
    // The default of a systemd service: it takes the write permission of the group.
    umask = process.umask(0o022);
  });
  afterEach(() => {
    setTaskAccount(undefined);
    process.umask(umask);
    vi.restoreAllMocks();
    dir.remove();
  });

  it('lets the group of the tasks read and write new folders and files', () => {
    const folder = join(dir.path, 'folder');
    mkdirSync(folder, { mode: 0o770 });
    expect(modeOf(folder)).toBe(0o750);
    shareEntry(folder);
    expect(modeOf(folder)).toBe(0o2770);
    for (const [name, executable, mode] of [['notes.txt', false, 0o660], ['run.sh', true, 0o770]] as const) {
      writeFileSync(join(folder, name), 'x', { mode: 0o600 });
      shareEntry(join(folder, name), executable);
      expect(modeOf(join(folder, name))).toBe(mode);
    }
    expect(owners.calls).toEqual([]);
  });

  it.each(['empty', 'cloudFolder'] as const)('makes the %s folder of a task, and leaves its content when it is there', kind => {
    const root = join(dir.path, kind === 'empty' ? 'workspaces' : 'cloud-folders', 'c1');
    makeWorkspace(dir.path, kind, 'c1');
    expect(modeOf(root)).toBe(0o2770);
    writeFileSync(join(root, 'kept'), 'x');
    makeWorkspace(dir.path, kind, 'c1');
    expect(statSync(join(root, 'kept')).size).toBe(1);
  });

  it('gives new entries to the task account where the daemon runs as root', () => {
    setTaskAccount({ uid: 1000, gid: 1000 });
    makeWorkspace(dir.path, 'empty', 'c1');
    expect(owners.calls).toEqual([[1000, 1000]]);
  });

  it('follows no link and changes nothing that belongs to a task', () => {
    const outside = join(dir.path, 'outside');
    writeFileSync(outside, 'x', { mode: 0o600 });
    symlinkSync(outside, join(dir.path, 'link'));
    expect(() => shareEntry(join(dir.path, 'link'))).toThrow('ELOOP');
    expect(modeOf(outside)).toBe(0o600);
    vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1);
    setTaskAccount({ uid: 1000, gid: 1000 });
    const fd = openSync(outside, 'r');
    try { shareDescriptor(fd); } finally { closeSync(fd); }
    expect(modeOf(outside)).toBe(0o600);
    expect(owners.calls).toEqual([]);
  });
});
