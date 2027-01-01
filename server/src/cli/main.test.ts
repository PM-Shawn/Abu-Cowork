import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { testDir, type TestDir } from '../testing/fixtures';

// The group change is the system's `chgrp`; the test records the group the daemon asks for and
// stops the daemon there.
const chgrp = vi.hoisted(() => vi.fn(() => { throw new Error('Stopped after choosing the admin group'); }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFileSync: chgrp,
}));

import { main } from './main';
import { startAdminSocket } from '../daemon/adminSocket';

let dir: TestDir;
let root: string;

beforeEach(() => {
  dir = testDir();
  root = dir.path;
  chgrp.mockClear();
  vi.stubGlobal('__ABU_SERVER_VERSION__', '0.63.0');
  vi.stubEnv('ABU_ENV_IMAGE_VERSION', 'test');
  vi.stubEnv('ABU_RESOURCE_DIR', root);
  vi.stubEnv('ABU_ADMIN_GROUP', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  dir.remove();
});

it.each([
  [{}, [], 'abu'],
  [{ ABU_ADMIN_GROUP: 'staff' }, [], 'staff'],
  [{ ABU_ADMIN_GROUP: 'staff' }, ['--admin-group', 'wheel'], 'wheel'],
])('gives the admin socket folder of the daemon the group of %o and %o: %s', async (env, args, group) => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const socket = join(root, 'admin', 'admin.sock');
  await expect(main(['daemon', '--admin-socket', socket, '--data-dir', join(root, 'data'), ...args]))
    .rejects.toThrow('Stopped after choosing the admin group');
  expect(chgrp).toHaveBeenCalledExactlyOnceWith('/usr/bin/chgrp', [group, dirname(socket)]);
});

it('tells the administrator where a new backup is and that the server removes it after 24 hours', async () => {
  const path = join(root, 'admin.sock');
  const archive = '/var/lib/abu/backups/staging/00000000-0000-4000-8000-000000000001.abubackup';
  const record = { id: '00000000-0000-4000-8000-000000000001', kind: 'manual', path: archive, size: 1024, sha256: 'a'.repeat(64), createdAt: 1_796_860_800_000 };
  const socket = await startAdminSocket(path, async method => {
    expect(method).toBe('backup.create');
    return record;
  }, process.getgid!());
  const output: string[] = [];
  const notes: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((text) => { output.push(String(text)); return true; });
  const note = vi.spyOn(process.stderr, 'write').mockImplementation((text) => { notes.push(String(text)); return true; });
  try {
    expect(await main(['backup', 'create', '--admin-socket', path])).toBe(0);
  } finally {
    write.mockRestore();
    note.mockRestore();
    await socket.close();
  }
  expect(JSON.parse(output.join(''))).toEqual(record);
  expect(notes.join('')).toBe(`备份文件保存在 ${archive}。服务器会在 24 小时后删除这份文件，请在那之前把它复制到别的地方。\n`);
});
