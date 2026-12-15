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
