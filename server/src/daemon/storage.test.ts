import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as workerProcess from './workerProcess';
import { createBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import {
  chmodSync, closeSync, constants, existsSync, ftruncateSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { environmentLimits } from '../env/driver';
import { DockerDriver } from '../env/dockerDriver';
import { EnvctlFailure, RunscDriver } from '../env/runscDriver';
import { setTaskFolderGrant } from '../env/taskFolders';
import { createEventLog } from '../link/events';
import { MethodRouter } from '../link/session';
import { LocalConnectorDriver, LocalEnvDriver } from './testing/localEnvDriver';
import { waitForEnvironmentCleanup } from './testing/runFixture';
import { searchConversations } from './conversationSearch';
import { RunService } from './runs';
import { testStore } from '../testing/fixtures';
import {
  checkDiskSpace, CLEANUP_WAIT_MS, cleanupWithRetry, deleteConversationFiles, diskPressureFailures, fileBytes, localSpaceMeter, lowSpaceWatch, notifyLowSpace, recordStorageChange,
  registerManagementSettings, registerStorageMethods, reserveSpace, startStorageMonitor, storageUsage, type EnvironmentUsage, type SpaceMeter,
} from './storage';
import { registerDevice } from '../store/devices';
import { withBackupOperation } from '../backup/operation';

const gib = 2 ** 30;
const fixtures: ReturnType<typeof testStore>[] = [];
function setup() {
  const fixture = testStore();
  fixtures.push(fixture);
  return fixture;
}
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose(); });

const scanFault = vi.hoisted(() => ({ directory: '', swap: '', swapTo: '' }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, readdirSync(...args: Parameters<typeof fs.readdirSync>) {
    const entries = fs.readdirSync(...args);
    if (scanFault.directory && fs.realpathSync.native(String(args[0])) === scanFault.directory) {
      scanFault.directory = '';
      fs.unlinkSync(join(String(args[0]), 'removed'));
    }
    return entries;
  }, openSync(...args: Parameters<typeof fs.openSync>) {
    // A task replaces the directory with a link after the walk saw a directory there.
    if (scanFault.swap && String(args[0]).endsWith('/' + scanFault.swap)) {
      scanFault.swap = '';
      fs.renameSync(String(args[0]), String(args[0]) + '.moved');
      fs.symlinkSync(scanFault.swapTo, String(args[0]));
    }
    return fs.openSync(...args);
  } };
});

const allocated = (...paths: string[]) => paths.reduce((sum, path) => sum + lstatSync(path).blocks * 512, 0);

/** A writable layer measured without the task folder. */
const separate = (bytes: number) => ({ bytes, includesWorkspace: false, initialWorkspaceBytes: 0, projectQuota: false });

/** A disk with room to spare, whatever the disk of this machine holds. */
const roomyDisk = () => ({ freeBytes: 100 * gib, totalBytes: 200 * gib });

it('expires cleanup log timestamps on a storage tick without another error', async () => {
  const { store, clock } = setup();
  const cleanup = cleanupWithRetry(store, 'cleanup');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const count = () => store.db.prepare("SELECT count(*) AS n FROM settings WHERE key GLOB 'cleanup:logged:*'").get()?.n;
  const fail = (i: number) => cleanup.run('task', async () => { throw new Error('Busy ' + i); }, true);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const stop = startStorageMonitor(store, createEventLog(store), {
    failRun: async () => {}, meter: localSpaceMeter(store.dataDir), diskSpace: roomyDisk, cleanDeleted: async () => {},
  });
  try {
    for (let i = 0; i < 256; i++) await fail(i);
    await fail(0);
    expect(log).toHaveBeenCalledTimes(256);
    clock.advance(3_599_999);
    await fail(256);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(count()).toBe(257);
    clock.advance(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(count()).toBe(1);
  } finally {
    await stop();
    log.mockRestore();
    vi.useRealTimers();
  }
});

function runningConversation(store: ReturnType<typeof testStore>['store'], id: string) {
  store.db.prepare("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES(?,'','cloud','running',0,0)").run(id);
  store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,env_state) VALUES(?,?,'user','running','running')").run(id, id);
  mkdirSync(join(store.dataDir, 'workspaces', id), { recursive: true });
}

it('skips a workspace entry that a task removes after it was listed and fails no run', async () => {
  const { store } = setup();
  for (const id of ['one', 'two']) runningConversation(store, id);
  const workspace = join(store.dataDir, 'workspaces/one');
  writeFileSync(join(workspace, 'removed'), 'content');
  writeFileSync(join(workspace, 'kept'), 'content');
  scanFault.directory = workspace;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const failRun = vi.fn(async () => {});
    const local = localSpaceMeter(store.dataDir);
    const workspaceBytes = vi.fn(local.workspaceBytes);
    const environmentBytes = vi.fn(async () => separate(0));
    const stop = startStorageMonitor(store, createEventLog(store), {
      failRun, meter: { workspaceBytes, environmentBytes }, diskSpace: roomyDisk, cleanDeleted: async () => {},
    });
    await stop();
    expect(failRun).not.toHaveBeenCalled();
    expect(await workspaceBytes.mock.results[0].value).toBe(allocated(workspace, join(workspace, 'kept')));
    expect(environmentBytes.mock.calls).toEqual([['one'], ['two']]);
  } finally {
    scanFault.directory = '';
    vi.useRealTimers();
  }
}, 30_000);

it('stops a run once the disk it reads holds less than 5 GiB, and none while the disk has room', async () => {
  const { store } = setup();
  runningConversation(store, 'one');
  let freeBytes = 100 * gib;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const failRun = vi.fn(async () => {});
  const stop = startStorageMonitor(store, createEventLog(store), {
    failRun, meter: { workspaceBytes: async () => 0, environmentBytes: async () => separate(0) },
    diskSpace: () => ({ freeBytes, totalBytes: 200 * gib }), cleanDeleted: async () => {},
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(failRun).not.toHaveBeenCalled();
    freeBytes = 4 * gib;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(failRun.mock.calls).toEqual([['one', 'lowSpace', true]]);
  } finally {
    await stop();
    vi.useRealTimers();
  }
});

it('skips a directory a task replaces with a link to another folder after the walk saw it', () => {
  const { store } = setup();
  const workspace = join(store.dataDir, 'workspaces/one');
  const outside = join(store.dataDir, 'outside');
  mkdirSync(join(workspace, 'swapped'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, 'large'), Buffer.alloc(2 ** 20, 1));
  writeFileSync(join(workspace, 'kept'), 'kept');
  for (const content of [false, true]) {
    scanFault.swap = 'swapped';
    scanFault.swapTo = outside;
    try {
      const measured = fileBytes(workspace, { content, checkReadableFiles: true, entryOverhead: 1 });
      // The workspace and `kept` are counted; the link that took the directory's place is gone from the walk.
      expect(measured).toBe(content ? 2 + 4 : 2 + allocated(workspace, join(workspace, 'kept')));
    } finally {
      scanFault.swap = '';
      if (existsSync(join(workspace, 'swapped.moved'))) {
        rmSync(join(workspace, 'swapped'));
        renameSync(join(workspace, 'swapped.moved'), join(workspace, 'swapped'));
      }
    }
  }
});

// The walk reaches entries through the directory it holds open (/proc/self/fd), which only Linux offers.
it.runIf(process.platform === 'linux')('never counts or opens what a link swapped in for a task directory points at', async () => {
  const { store } = setup();
  const workspace = join(store.dataDir, 'workspaces/task');
  const outside = join(store.dataDir, 'outside');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside);
  const big = openSync(join(outside, 'big'), 'w');
  ftruncateSync(big, 1_000_000_007);
  closeSync(big);
  expect(spawnSync('mkfifo', [join(outside, 'f')]).status).toBe(0);
  // Another process blocks in opening the FIFO for writing until something opens it for reading.
  const writer = spawn(process.execPath, ['-e', 'require("node:fs").openSync(process.argv[1], "w")', join(outside, 'f')], { stdio: 'ignore' });
  const churn = spawn(process.execPath, ['-e', `
    const { mkdirSync, renameSync, symlinkSync, writeFileSync } = require('node:fs');
    const [workspace, outside] = process.argv.slice(1);
    const real = workspace + '/d', parked = workspace + '/d.real', link = workspace + '/d.link';
    mkdirSync(real);
    writeFileSync(real + '/f', 'task file');
    process.send('ready');
    for (;;) {
      symlinkSync(outside, link);
      renameSync(real, parked);
      renameSync(link, real);
      renameSync(real, link);
      renameSync(parked, real);
      renameSync(link, workspace + '/d.old');
    }`, workspace, outside], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  try {
    await once(churn, 'message');
    for (let run = 0; run < 3000; run++) {
      expect(fileBytes(workspace, { entryOverhead: 4096, content: true, checkReadableFiles: true })).toBeLessThan(1_000_000_007);
      expect(fileBytes(workspace)).toBeLessThan(1_000_000_007);
    }
    expect(writer.exitCode).toBeNull();
  } finally {
    churn.kill();
    // Release the writer by opening the FIFO for reading ourselves.
    closeSync(openSync(join(outside, 'f'), constants.O_RDONLY | constants.O_NONBLOCK));
    writer.kill();
  }
}, 120_000);

it('measures allocated blocks and counts a hard-linked file once', () => {
  const { store } = setup();
  const upper = join(store.dataDir, 'envs/one/upper');
  mkdirSync(upper, { recursive: true });
  const sparse = join(upper, 'sparse');
  const fd = openSync(sparse, 'w');
  ftruncateSync(fd, 7 * gib);
  closeSync(fd);
  linkSync(sparse, join(upper, 'link-1'));
  linkSync(sparse, join(upper, 'link-2'));
  writeFileSync(join(upper, 'data'), Buffer.alloc(2 ** 20, 1));
  linkSync(join(upper, 'data'), join(upper, 'data-link'));
  const measured = fileBytes(upper);
  expect(measured).toBe(allocated(upper, sparse, join(upper, 'data')));
  expect(measured).toBeLessThan(2 * 2 ** 20 + 64 * 1024);
  expect(diskPressureFailures([{ runId: 'one', upperBytes: measured, workspaceBytes: 0, initialWorkspaceBytes: 0, startedAt: 0, projectQuota: false }], new Map(), 100 * gib, undefined)).toEqual([]);
});

it('fails a run whose measurement fails and keeps measuring the others', async () => {
  const { store } = setup();
  for (const id of ['one', 'two']) runningConversation(store, id);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const failRun = vi.fn(async () => {});
    const environmentBytes = vi.fn(async (id: string) => {
      if (id === 'one') throw new Error('Cannot measure the environment');
      return separate(0);
    });
    const stop = startStorageMonitor(store, createEventLog(store), {
      failRun, meter: { workspaceBytes: async () => 0, environmentBytes }, diskSpace: roomyDisk, cleanDeleted: async () => {},
    });
    await stop();
    expect(failRun.mock.calls).toEqual([['one', 'workspaceUnreadable', false]]);
    expect(environmentBytes.mock.calls).toEqual([['one'], ['two']]);
    expect(String(logged.mock.calls[0])).toContain('Cannot measure the environment');
  } finally {
    logged.mockRestore();
    vi.useRealTimers();
  }
}, 30_000);

it('measures the workspace a local test environment writes in, where the real drivers mount it, and fails no run', async () => {
  const { store } = setup();
  const driver = new LocalEnvDriver(join(store.dataDir, 'testing-environments'), { dataDir: store.dataDir });
  const conversation = store.db.prepare("INSERT INTO conversations(id,title,location,workspace_kind,workspace_id,status,created_at,updated_at) VALUES(?,'','cloud',?,?,'running',0,0)");
  conversation.run('one', 'empty', null);
  conversation.run('two', 'cloudFolder', 'shared');
  const run = store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,env_state) VALUES(?,?,'user','running','running')");
  run.run('one', 'one');
  run.run('two', 'two');
  const options = (workspace: { kind: 'empty' | 'cloudFolder'; id: string }) => ({ workspace, imageVersion: '1', imageKind: 'task' as const, limits: environmentLimits(4 * gib) });
  // As with the real drivers, an environment needs its folder to exist.
  await expect(driver.create('one', options({ kind: 'empty', id: 'one' }))).rejects.toThrow('ENOENT');
  mkdirSync(join(store.dataDir, 'workspaces', 'one'), { recursive: true });
  mkdirSync(join(store.dataDir, 'cloud-folders', 'shared'), { recursive: true });
  await (await driver.create('one', options({ kind: 'empty', id: 'one' }))).file.write({ root: 'workspace', path: 'note.txt' }, Buffer.from('report'));
  await (await driver.create('two', options({ kind: 'cloudFolder', id: 'shared' }))).file.write({ root: 'workspace', path: 'data.csv' }, Buffer.from('a,b'));
  expect(readFileSync(join(store.dataDir, 'workspaces', 'one', 'note.txt'), 'utf8')).toBe('report');
  expect(readFileSync(join(store.dataDir, 'cloud-folders', 'shared', 'data.csv'), 'utf8')).toBe('a,b');
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const failRun = vi.fn(async () => {});
    const local = localSpaceMeter(store.dataDir);
    const workspaceBytes = vi.fn(local.workspaceBytes);
    const environmentBytes = vi.fn(async () => separate(0));
    const stop = startStorageMonitor(store, createEventLog(store), {
      failRun, meter: { workspaceBytes, environmentBytes }, diskSpace: roomyDisk, cleanDeleted: async () => {},
    });
    await stop();
    expect(failRun).not.toHaveBeenCalled();
    expect(environmentBytes.mock.calls).toEqual([['one'], ['two']]);
    // The running runs first, then the first daily usage scan.
    expect(workspaceBytes.mock.calls).toEqual([['workspaces', 'one'], ['cloud-folders', 'shared'], ['workspaces', 'one'], ['cloud-folders', 'shared']]);
  } finally {
    vi.useRealTimers();
    for (const id of ['one', 'two']) await driver.destroy(id);
  }
}, 30_000);

it('counts conversations, shared cloud folders and backups separately and keeps symlinks inside the accounting boundary', async () => {
  const { store } = setup();
  store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('one','','cloud','finished',0,0)");
  const tree = (dir: string) => [join(store.dataDir, dir), join(store.dataDir, dir, 'file')];
  for (const dir of ['workspaces/one', 'conversations/one', 'cloud-folders/shared', 'backups/auto', 'envs/one/upper']) {
    mkdirSync(join(store.dataDir, dir), { recursive: true });
    writeFileSync(join(store.dataDir, dir, 'file'), 'abc');
  }
  symlinkSync(join(store.dataDir, 'backups'), join(store.dataDir, 'workspaces/one/ref'));
  const conversation = allocated(...tree('workspaces/one'), join(store.dataDir, 'workspaces/one/ref'), ...tree('conversations/one'), ...tree('envs/one/upper'));
  const folders = allocated(...tree('cloud-folders/shared')), backups = allocated(...tree('backups/auto'));
  const usage = await storageUsage(store, localSpaceMeter(store.dataDir));
  expect(usage).toMatchObject({ conversations: [{ conversationId: 'one', bytes: conversation }], cloudFolders: folders, backups, capacityKind: 'disk' });
  expect(usage.totalBytes).toBeGreaterThan(0);
  expect(store.db.prepare('SELECT sum(bytes) AS n FROM storage_usage').get()).toEqual({ n: conversation + folders + backups });
});

it('measures task folders through the environment meter, which reads folders the server account cannot', async () => {
  const { store } = setup();
  store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('one','','cloud','finished',0,0)");
  for (const dir of ['workspaces/one', 'conversations/one', 'cloud-folders/shared', 'envs/one/upper']) mkdirSync(join(store.dataDir, dir), { recursive: true });
  const locked = join(store.dataDir, 'workspaces/one/tmp.private');
  mkdirSync(locked, { mode: 0o000 });
  try {
    const meter = { workspaceBytes: vi.fn(async () => 7 * 4096), environmentBytes: vi.fn(async () => separate(5 * 4096)) };
    const usage = await storageUsage(store, meter);
    expect(meter.workspaceBytes.mock.calls).toEqual([['workspaces', 'one'], ['cloud-folders', 'shared']]);
    expect(meter.environmentBytes.mock.calls).toEqual([['one']]);
    expect(usage).toMatchObject({ conversations: [{ conversationId: 'one', bytes: 12 * 4096 + allocated(join(store.dataDir, 'conversations/one')) }], cloudFolders: 7 * 4096 });
  } finally { chmodSync(locked, 0o700); }
});

it('counts a task folder once when the environment project quota already covers it', async () => {
  const { store } = setup();
  store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('one','','cloud','finished',0,0)");
  for (const dir of ['workspaces/one', 'conversations/one', 'cloud-folders/shared', 'envs/one/upper']) mkdirSync(join(store.dataDir, dir), { recursive: true });
  const meter = { workspaceBytes: vi.fn(async () => 7 * 4096), environmentBytes: vi.fn(async () => ({ bytes: 9 * 4096, includesWorkspace: true, initialWorkspaceBytes: 4096, projectQuota: true })) };
  const usage = await storageUsage(store, meter);
  expect(meter.workspaceBytes.mock.calls).toEqual([['cloud-folders', 'shared']]);
  expect(usage.conversations).toEqual([{ conversationId: 'one', title: '', bytes: 9 * 4096 + allocated(join(store.dataDir, 'conversations/one')) }]);
});

it('keeps the last size of a conversation whose tree a task changed while envctl read it, and fails on other envctl errors', async () => {
  const { store } = setup();
  store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('one','','cloud','finished',0,0)");
  for (const dir of ['workspaces/one', 'conversations/one', 'envs/one/upper']) mkdirSync(join(store.dataDir, dir), { recursive: true });
  recordStorageChange(store, 'conversation', 'one', 777);
  const failing = (retryable: boolean) => ({
    workspaceBytes: async () => 0,
    environmentBytes: async (): Promise<EnvironmentUsage> => { throw new EnvctlFailure('Not a directory (os error 20)', retryable); },
  });
  expect((await storageUsage(store, failing(true))).conversations).toEqual([{ conversationId: 'one', title: '', bytes: 777 }]);
  await expect(storageUsage(store, failing(false))).rejects.toThrow('Not a directory');
});

it('charges a run its project quota once and keeps a run whose tree a task changed during the measurement', async () => {
  const { store } = setup();
  for (const id of ['one', 'two', 'three']) {
    runningConversation(store, id);
    mkdirSync(join(store.dataDir, 'envs', id, 'upper'), { recursive: true });
  }
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const failRun = vi.fn(async () => {});
    const workspaceBytes = vi.fn(async () => 0);
    const environmentBytes = vi.fn(async (id: string) => {
      if (id === 'two') throw new EnvctlFailure('No such file or directory (os error 2)', true);
      return { bytes: id === 'one' ? 21 * gib : 0, includesWorkspace: id === 'one', initialWorkspaceBytes: 0, projectQuota: id === 'one' };
    });
    const stop = startStorageMonitor(store, createEventLog(store), {
      failRun, meter: { workspaceBytes, environmentBytes }, diskSpace: roomyDisk, cleanDeleted: async () => {},
    });
    await stop();
    expect(failRun.mock.calls).toEqual([['one', 'writableLimit', false]]);
    // The running runs, then the daily scan; the project quota of `one` covers its task folder.
    expect(workspaceBytes.mock.calls).toEqual([['workspaces', 'three'], ['workspaces', 'three']]);
  } finally {
    logged.mockRestore();
    vi.useRealTimers();
  }
}, 30_000);

it('accounts for file growth and replacement in the same SQLite transaction as the writer', () => {
  const { store } = setup();
  recordStorageChange(store, 'conversation', 'one', 12);
  store.transaction(() => recordStorageChange(store, 'conversation', 'one', -5));
  expect(store.db.prepare('SELECT bytes FROM storage_usage').get()?.bytes).toBe(7);
  expect(() => store.transaction(() => {
    recordStorageChange(store, 'conversation', 'one', 2);
    throw new Error('aborted write');
  })).toThrow('aborted write');
  expect(store.db.prepare('SELECT bytes FROM storage_usage').get()?.bytes).toBe(7);
});

it('deletes conversation files, their search text, a private workspace and mirror records and preserves shared folders', async () => {
  const { store } = setup();
  store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('one','','cloud','finished',0,0)");
  const { deviceId } = registerDevice(store, { publicKey: 'desktop', type: 'desktop', name: 'Office', appVersion: '1', protocolVersion: 1 });
  store.db.prepare("INSERT INTO conversation_mirrors VALUES ('one',?,5,3,0)").run(deviceId);
  store.db.prepare("INSERT INTO mirror_chunks VALUES (?,'one','transfer',0,x'616263')").run(deviceId);
  store.db.prepare("INSERT INTO rerun_restores VALUES ('one',?,'request','awaitingComputer','one','[]',0)").run(deviceId);
  const tokenHash = 'c'.repeat(64);
  store.db.prepare("INSERT INTO shares (share_id,token_hash,conversation_id,path,created_at) VALUES ('share',?,'one','file',0)").run(tokenHash);
  mkdirSync(join(store.dataDir, 'shares', tokenHash), { recursive: true });
  writeFileSync(join(store.dataDir, 'shares', tokenHash, 'file'), 'shared copy');
  for (const dir of ['workspaces/one', 'conversations/one', 'cloud-folders/shared']) {
    mkdirSync(join(store.dataDir, dir), { recursive: true });
    writeFileSync(join(store.dataDir, dir, 'file'), 'abc');
  }
  writeFileSync(join(store.dataDir, 'conversations/one/messages.jsonl'), '{"id":"u","role":"user","content":"zebracrossing","timestamp":1}\n');
  expect(await searchConversations(store, ['zebracrossing'], 10, 'asking')).toMatchObject([{ id: 'one' }]);
  const searchIndex = () => readFileSync(join(store.dataDir, 'conversation-search.db')).includes('zebracrossing');
  expect(searchIndex()).toBe(true);
  const driver = new DockerDriver('runc', 4 * gib, false, { hostDirectory: store.dataDir }, '/var/run/docker.sock', store.dataDir);
  mkdirSync(join(store.dataDir, 'envs/one'), { recursive: true });
  deleteConversationFiles(store, 'one', driver);
  expect(searchIndex()).toBe(false);
  expect(existsSync(join(store.dataDir, 'envs/one'))).toBe(false);
  expect(existsSync(join(store.dataDir, 'conversations/one'))).toBe(false);
  expect(existsSync(join(store.dataDir, 'workspaces/one'))).toBe(false);
  expect(existsSync(join(store.dataDir, 'shares', tokenHash))).toBe(false);
  expect(existsSync(join(store.dataDir, 'cloud-folders/shared/file'))).toBe(true);
  expect(store.db.prepare('SELECT count(*) AS n FROM conversation_mirrors').get()).toEqual({ n: 0 });
  expect(store.db.prepare('SELECT count(*) AS n FROM mirror_chunks').get()).toEqual({ n: 0 });
  expect(store.db.prepare('SELECT count(*) AS n FROM rerun_restores').get()).toEqual({ n: 0 });
});

it('refuses a linked Docker environment root and keeps unowned contents on retry', () => {
  const { store } = setup();
  store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('one','','cloud','finished',0,0)");
  const driver = new DockerDriver('runc', 4 * gib, false, { hostDirectory: store.dataDir }, '/var/run/docker.sock', store.dataDir);
  const root = join(store.dataDir, 'envs');
  mkdirSync(join(store.dataDir, 'other/one'), { recursive: true });
  symlinkSync(join(store.dataDir, 'other'), root);
  expect(() => deleteConversationFiles(store, 'one', driver)).toThrow('Invalid environment directory');
  expect(existsSync(join(store.dataDir, 'other/one'))).toBe(true);
  expect(store.db.prepare("SELECT files_deleted_at FROM conversations WHERE id='one'").get()?.files_deleted_at).toBeNull();
  rmSync(root);
  mkdirSync(join(root, 'one/skills'), { recursive: true });
  deleteConversationFiles(store, 'one', driver);
  expect(existsSync(join(root, 'one/skills'))).toBe(true);
});

it('leaves runsc directories to envctl when deleting conversation files', () => {
  const { store } = setup();
  store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('one','','cloud','finished',0,0)");
  mkdirSync(join(store.dataDir, 'envs/one'), { recursive: true });
  deleteConversationFiles(store, 'one', new RunscDriver());
  expect(existsSync(join(store.dataDir, 'envs/one'))).toBe(true);
});

it('refuses to remove conversation files through a linked workspace root', () => {
  const { store } = setup();
  store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('one','','cloud','finished',0,0)");
  mkdirSync(join(store.dataDir, 'other/one'), { recursive: true });
  writeFileSync(join(store.dataDir, 'other/one/document'), 'keep');
  symlinkSync(join(store.dataDir, 'other'), join(store.dataDir, 'workspaces'));
  expect(() => deleteConversationFiles(store, 'one', new RunscDriver())).toThrow();
  expect(existsSync(join(store.dataDir, 'other/one/document'))).toBe(true);
});

function savedEnvironment(store: ReturnType<typeof testStore>['store'], id: string, state: 'ready' | 'deleting') {
  store.db.prepare('INSERT INTO task_environments(env_id,conversation_id,options,state) VALUES(?,?,?,?)').run(id, id, JSON.stringify({
    workspace: { kind: 'empty', id }, imageVersion: 'test', imageKind: 'task', limits: environmentLimits(4 * gib),
  }), state);
}

it('keeps the workspace while a failed allocation still needs cleanup', () => {
  const { store } = setup();
  runningConversation(store, 'one');
  store.db.exec("UPDATE runs SET state='failed', env_state='none' WHERE id='one'");
  savedEnvironment(store, 'one', 'deleting');
  expect(() => deleteConversationFiles(store, 'one', new RunscDriver())).toThrow('Release the conversation environment');
  expect(existsSync(join(store.dataDir, 'workspaces/one'))).toBe(true);
});

it('publishes storage.low below either threshold at most once in 24 hours across restarts', () => {
  const { store, clock } = setup();
  notifyLowSpace(store, createEventLog(store), 10 * gib, 100 * gib);
  expect(createEventLog(store).currentSeq()).toBe(0);
  notifyLowSpace(store, createEventLog(store), 9 * gib, 50 * gib);
  notifyLowSpace(store, createEventLog(store), 12 * gib, 200 * gib);
  expect(createEventLog(store).since(0)).toHaveLength(1);
  store.db.exec("DELETE FROM events WHERE type='storage.low'");
  notifyLowSpace(store, createEventLog(store), 9 * gib, 50 * gib);
  expect(createEventLog(store).since(0)).toHaveLength(0);
  clock.advance(86_400_000);
  notifyLowSpace(store, createEventLog(store), 12 * gib, 200 * gib);
  expect(createEventLog(store).since(0)).toHaveLength(1);
});

it('selects runs above their writable limit and the largest measured growth when less than 5 GiB remains', () => {
  const old = new Map([['one', 18 * gib], ['two', gib], ['three', 6 * gib]]);
  const current = [
    { runId: 'one', upperBytes: 21 * gib, workspaceBytes: 0, initialWorkspaceBytes: 0, startedAt: 3, projectQuota: false },
    { runId: 'two', upperBytes: gib, workspaceBytes: 3 * gib, initialWorkspaceBytes: 0, startedAt: 1, projectQuota: false },
    { runId: 'three', upperBytes: 6 * gib, workspaceBytes: gib, initialWorkspaceBytes: 0, startedAt: 2, projectQuota: false },
  ];
  expect(diskPressureFailures(current, old, 4 * gib, 10)).toEqual([
    { runId: 'one', reason: 'writableLimit', stopEnvironment: false }, { runId: 'two', reason: 'lowSpace', stopEnvironment: true },
  ]);
  expect(diskPressureFailures(current.slice(1), old, 5 * gib, undefined)).toEqual([]);
  // A run with a project quota that grew most stops with its environment kept.
  const quota = current.map(run => ({ ...run, projectQuota: true }));
  expect(diskPressureFailures(quota.slice(1), old, 4 * gib, 10)).toEqual([{ runId: 'two', reason: 'lowSpace', stopEnvironment: false }]);
});

it('stops the most recently started run at each check while less than 5 GiB remains and no run measures any growth', () => {
  const run = (runId: string, startedAt: number, projectQuota = false) =>
    ({ runId, upperBytes: gib, workspaceBytes: gib, initialWorkspaceBytes: 0, startedAt, projectQuota });
  // Without project quotas a task can hide what it writes in files it deleted and keeps open.
  let running = [run('first', 1_000), run('third', 3_000), run('second', 2_000)];
  const previous = new Map(running.map(({ runId }) => [runId, 2 * gib]));
  const stopped: string[] = [];
  for (let check = 0; check < 4; check++) {
    const failures = diskPressureFailures(running, previous, 4 * gib, 3_000);
    expect(failures.length).toBeLessThanOrEqual(1);
    for (const failure of failures) expect(failure).toMatchObject({ reason: 'lowSpace', stopEnvironment: true });
    stopped.push(...failures.map(({ runId }) => runId));
    running = running.filter(({ runId }) => !stopped.includes(runId));
  }
  expect(stopped).toEqual(['third', 'second', 'first']);
  // A run measured for the first time has no growth either.
  expect(diskPressureFailures([run('a', 1), run('b', 2)], new Map(), 4 * gib, 2)).toEqual([{ runId: 'b', reason: 'lowSpace', stopEnvironment: true }]);
  // A run that started after space ran low did not hide what made it low, so it is not stopped without growth.
  expect(diskPressureFailures([run('a', 1), run('b', 2)], new Map(), 4 * gib, 1)).toEqual([{ runId: 'a', reason: 'lowSpace', stopEnvironment: true }]);
  expect(diskPressureFailures([run('b', 2)], new Map(), 4 * gib, 1)).toEqual([]);
  // A run stopped for its writable limit is not stopped twice.
  expect(diskPressureFailures([run('a', 1), { ...run('b', 2), upperBytes: 21 * gib }], new Map(), 4 * gib, 2))
    .toEqual([{ runId: 'b', reason: 'writableLimit', stopEnvironment: false }, { runId: 'a', reason: 'lowSpace', stopEnvironment: true }]);
  expect(diskPressureFailures([run('a', 1), run('b', 2)], previous, 5 * gib, undefined)).toEqual([]);
  // A project quota charges every file a task keeps, so runs with one stop only for their growth.
  expect(diskPressureFailures([run('a', 1, true), run('b', 2, true)], previous, 4 * gib, 2)).toEqual([]);
});

it('stops no run without growth that started after space ran low, and logs once per low-space episode that none was stopped', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    let now = 1_000;
    const check = lowSpaceWatch(() => now);
    const run = (runId: string, startedAt: number) =>
      ({ runId, upperBytes: gib, workspaceBytes: gib, initialWorkspaceBytes: 0, startedAt, projectQuota: false });
    // Space runs low: the newest run that had started stops, and its environment stops with it.
    expect(check([run('old', 500), run('older', 400)], new Map(), 4 * gib)).toEqual([{ runId: 'old', reason: 'lowSpace', stopEnvironment: true }]);
    now = 31_000;
    expect(check([run('older', 400)], new Map(), 4 * gib)).toEqual([{ runId: 'older', reason: 'lowSpace', stopEnvironment: true }]);
    // Runs that started after space ran low are not stopped in turn, and that is logged once.
    now = 61_000;
    expect(check([run('fresh', 40_000)], new Map(), 4 * gib)).toEqual([]);
    now = 91_000;
    expect(check([run('fresh', 40_000), run('fresher', 70_000)], new Map(), 4 * gib)).toEqual([]);
    expect(warn.mock.calls).toEqual([[`Disk space is low (${4 * gib} bytes free) and no run that started before it ran low is left to stop`]]);
    // A run that grows is still stopped.
    now = 121_000;
    expect(check([run('fresh', 40_000), run('fresher', 70_000)], new Map([['fresh', 2 * gib], ['fresher', gib]]), 4 * gib))
      .toEqual([{ runId: 'fresher', reason: 'lowSpace', stopEnvironment: true }]);
    // Space recovers, which ends the episode; the next one stops the runs that had started by then.
    now = 151_000;
    expect(check([run('fresh', 40_000)], new Map(), 6 * gib)).toEqual([]);
    now = 181_000;
    expect(check([run('fresh', 40_000), run('late', 170_000)], new Map(), 4 * gib)).toEqual([{ runId: 'late', reason: 'lowSpace', stopEnvironment: true }]);
    now = 211_000;
    expect(check([run('fresh', 40_000)], new Map(), 4 * gib)).toEqual([{ runId: 'fresh', reason: 'lowSpace', stopEnvironment: true }]);
    now = 241_000;
    expect(check([run('new', 220_000)], new Map(), 3 * gib)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1]).toEqual([`Disk space is low (${3 * gib} bytes free) and no run that started before it ran low is left to stop`]);
  } finally { warn.mockRestore(); }
});

it('leaves a run with a project quota its writable limit on top of what its task folder held when the environment was created', async () => {
  // The project quota covers the writable layer and the task folder together.
  expect(diskPressureFailures([
    { runId: 'uploaded', upperBytes: 23 * gib, workspaceBytes: 0, initialWorkspaceBytes: 4 * gib, startedAt: 0, projectQuota: true },
    { runId: 'grown', upperBytes: 25 * gib, workspaceBytes: 0, initialWorkspaceBytes: 4 * gib, startedAt: 0, projectQuota: true },
    { runId: 'plain', upperBytes: 21 * gib, workspaceBytes: 0, initialWorkspaceBytes: 0, startedAt: 0, projectQuota: false },
  ], new Map(), 100 * gib, undefined)).toEqual([
    { runId: 'grown', reason: 'writableLimit', stopEnvironment: false }, { runId: 'plain', reason: 'writableLimit', stopEnvironment: false },
  ]);
  const { store } = setup();
  for (const id of ['uploaded', 'grown']) runningConversation(store, id);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const failRun = vi.fn(async () => {});
    const stop = startStorageMonitor(store, createEventLog(store), {
      failRun, cleanDeleted: async () => {}, diskSpace: roomyDisk, meter: {
        workspaceBytes: async () => 0,
        environmentBytes: async id => ({ bytes: (id === 'grown' ? 25 : 23) * gib, includesWorkspace: true, initialWorkspaceBytes: 4 * gib, projectQuota: true }),
      },
    });
    await stop();
    expect(failRun.mock.calls).toEqual([['grown', 'writableLimit', false]]);
  } finally { vi.useRealTimers(); }
});

it('stops a run after ten measurements in a row found its tree changed, and at once when its folder is gone', async () => {
  const { store } = setup();
  for (const id of ['changing', 'settling', 'removed']) runningConversation(store, id);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const failRun = vi.fn(async (id: string) => { store.db.prepare("UPDATE runs SET state='failed' WHERE id=?").run(id); });
    const cleanDeleted = vi.fn(async () => {});
    // The check under way: each one ends by cleaning deleted conversations.
    const check = () => cleanDeleted.mock.calls.length + 1;
    const environmentBytes = vi.fn(async (id: string) => {
      if (id === 'removed') throw new EnvctlFailure('No such file or directory (os error 2)', false);
      if (id === 'changing' || check() !== 5) throw new EnvctlFailure('No such file or directory (os error 2)', true);
      return separate(0);
    });
    const stop = startStorageMonitor(store, createEventLog(store), { failRun, cleanDeleted, diskSpace: roomyDisk, meter: { workspaceBytes: async () => 0, environmentBytes } });
    for (let tick = 1; tick <= 10; tick++) {
      if (tick > 1) await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(cleanDeleted).toHaveBeenCalledTimes(tick));
      if (tick === 9) expect(failRun.mock.calls).toEqual([['removed', 'workspaceUnreadable', false]]);
    }
    await stop();
    // `settling` measured once in between, so it never failed ten times in a row.
    expect(failRun.mock.calls).toEqual([['removed', 'workspaceUnreadable', false], ['changing', 'workspaceUnreadable', false]]);
  } finally {
    logged.mockRestore();
    vi.useRealTimers();
  }
}, 30_000);

it.each(['paused', 'reclaimed'] as const)('releases a %s environment before removing its conversation through the registered method', async state => {
  const { store } = setup();
  const driver = new LocalEnvDriver(join(store.dataDir, 'testing-environments'));
  const runs = await RunService.start({
    store, events: () => createEventLog(store), envDriver: driver, imageVersion: 'test', workerPath: '', resourceDir: store.dataDir,
    settings: () => ({ revision: 1, settings: {} }), cpus: 2, totalMemoryBytes: 4 * gib, deviceTools: () => [],
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(store.dataDir, 'connector-environments')),
    egress: () => { throw new Error('Unexpected task execution'); },
  });
  try {
    store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('one','','cloud','finished',0,0)");
    store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,env_state) VALUES ('r','one','user','finished',?)").run(state);
    savedEnvironment(store, 'one', 'ready');
    const handle = await driver.create('one');
    await handle.pause();
    if (state === 'reclaimed') await handle.reclaim();
    const router = new MethodRouter();
    const cleanDeleted = registerStorageMethods(router, store, runs, driver, localSpaceMeter(store.dataDir));
    const params = { id: 'one', clientRequestId: 'ee76320d-5171-4820-9ca5-8943cc048349' };
    const context = { prepared: undefined, device: { deviceId: 'desk' } } as Parameters<NonNullable<ReturnType<MethodRouter['get']>>>[1];
    await router.get('conversations.delete')!(params, context);
    await cleanDeleted();
    expect(driver.environments.has('one')).toBe(false);
    expect(store.db.prepare("SELECT deleted_at FROM conversations WHERE id='one'").get()?.deleted_at).toBe(store.now());
  } finally { await runs.halt(); }
});

it('keeps the files of a deleted conversation while a backup is generated and removes them once it ended', async () => {
  const { store } = setup();
  const driver = new LocalEnvDriver(join(store.dataDir, 'testing-environments'));
  const runs = await RunService.start({
    store, events: () => createEventLog(store), envDriver: driver, imageVersion: 'test', workerPath: '', resourceDir: store.dataDir,
    settings: () => ({ revision: 1, settings: {} }), cpus: 2, totalMemoryBytes: 4 * gib, deviceTools: () => [],
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(store.dataDir, 'connector-environments')),
    egress: () => { throw new Error('Unexpected task execution'); },
  });
  try {
    store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('one','','cloud','finished',0,0)");
    const messages = join(store.dataDir, 'conversations/one/messages.jsonl');
    mkdirSync(join(store.dataDir, 'conversations/one'), { recursive: true });
    writeFileSync(messages, '{"id":1}\n');
    const router = new MethodRouter();
    const cleanDeleted = registerStorageMethods(router, store, runs, driver, localSpaceMeter(store.dataDir));
    const context = { prepared: undefined, device: { deviceId: 'desk' } } as Parameters<NonNullable<ReturnType<MethodRouter['get']>>>[1];
    await router.get('conversations.delete')!({ id: 'one', clientRequestId: 'ee76320d-5171-4820-9ca5-8943cc048349' }, context);
    const filesDeleted = () => store.db.prepare("SELECT files_deleted_at FROM conversations WHERE id='one'").get()?.files_deleted_at;

    // The backup's database copy, taken before the delete, still lists the conversation.
    const first = Promise.withResolvers<void>();
    const generating = withBackupOperation(store, () => first.promise);
    expect(await cleanDeleted()).toBe(0);
    expect(readFileSync(messages, 'utf8')).toBe('{"id":1}\n');
    expect(filesDeleted()).toBeNull();
    first.resolve();
    await generating;

    // A backup that starts while the environment is released.
    const second = Promise.withResolvers<void>();
    let started: Promise<void> | undefined;
    const destroy = runs.destroyEnvironment.bind(runs);
    const spy = vi.spyOn(runs, 'destroyEnvironment').mockImplementation(async (...args) => {
      started ??= withBackupOperation(store, () => second.promise);
      await destroy(...args);
    });
    expect(await cleanDeleted()).toBe(0);
    expect(readFileSync(messages, 'utf8')).toBe('{"id":1}\n');
    expect(filesDeleted()).toBeNull();
    second.resolve();
    await started;
    spy.mockRestore();

    expect(await cleanDeleted()).toBe(1);
    expect(existsSync(messages)).toBe(false);
    expect(filesDeleted()).toBe(store.now());
  } finally { await runs.halt(); }
});

/**
 * The storage methods and the storage monitor joined as the daemon joins them (`main.ts`), with
 * two finished cloud conversations, `one` and `kept`. `removed` lists the conversations whose
 * `envs/<id>` folder the driver was asked to remove: the driver keeps that folder between runs,
 * as the Docker driver does.
 */
async function monitoredStorage(measuredBy: (meter: SpaceMeter) => SpaceMeter = meter => meter) {
  const { store, clock } = setup();
  const removed: string[] = [];
  const driver = Object.assign(new LocalEnvDriver(join(store.dataDir, 'testing-environments')), {
    removeConversationDirectory(id: string) {
      removed.push(id);
      rmSync(join(store.dataDir, 'envs', id), { recursive: true, force: true });
    },
  });
  const events = createEventLog(store);
  const runs = await RunService.start({
    store, events: () => createEventLog(store), envDriver: driver, imageVersion: 'test', workerPath: '', resourceDir: store.dataDir,
    settings: () => ({ revision: 1, settings: {} }), cpus: 2, totalMemoryBytes: 4 * gib, deviceTools: () => [],
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(store.dataDir, 'connector-environments')),
    egress: () => { throw new Error('Unexpected task execution'); },
  });
  const router = new MethodRouter();
  const meter = measuredBy(localSpaceMeter(store.dataDir));
  let startCleanup = () => false;
  const cleanDeleted = vi.fn(registerStorageMethods(router, store, runs, driver, meter, () => startCleanup()));
  const stop = startStorageMonitor(store, events, { cleanDeleted, failRun: async () => {}, meter, diskSpace: roomyDisk });
  startCleanup = stop.cleanDeletedNow;
  const context = { device: { deviceId: 'desk-1', type: 'desktop' } } as Parameters<NonNullable<ReturnType<MethodRouter['get']>>>[1];
  for (const id of ['one', 'kept']) {
    store.db.prepare("INSERT INTO conversations(id,title,location,status,workspace_kind,workspace_id,created_at,updated_at) VALUES(?,?,'cloud','finished','empty',?,0,0)").run(id, id, id);
    mkdirSync(join(store.dataDir, 'workspaces', id), { recursive: true });
    writeFileSync(join(store.dataDir, 'workspaces', id, 'result.md'), 'result');
    mkdirSync(join(store.dataDir, 'conversations', id), { recursive: true });
    mkdirSync(join(store.dataDir, 'envs', id), { recursive: true });
  }
  return {
    store, clock, runs, stop, cleanDeleted, removed,
    /** The `storage.changed` events published so far. */
    changes: () => events.since(0).filter(event => event.type === 'storage.changed').length,
    remove: (id: string) => router.get('conversations.delete')!({ id, clientRequestId: 'ee76320d-5171-4820-9ca5-8943cc048349' } as never, context),
    usage: () => router.get('storage.usage')!({} as never, context) as Promise<{ conversations: { conversationId: string; bytes: number }[] }>,
  };
}

it('has the driver remove the environment folder of a conversation as soon as its delete commits', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { store, runs, stop, removed, remove, usage } = await monitoredStorage();
  try {
    expect(await remove('one')).toEqual({ ok: true });
    await usage();
    expect(removed).toEqual(['one']);
    expect(existsSync(join(store.dataDir, 'envs', 'one'))).toBe(false);
    expect(existsSync(join(store.dataDir, 'envs', 'kept'))).toBe(true);
    expect(store.db.prepare("SELECT files_deleted_at IS NOT NULL AS cleaned FROM conversations WHERE id='one'").get()).toEqual({ cleaned: 1 });
  } finally {
    vi.useRealTimers();
    await stop();
    await runs.halt();
  }
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('measures the files of a deleted conversation it could not remove, and tells the computers once a later try removed them', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { store, clock, runs, stop, changes, remove, usage } = await monitoredStorage();
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  // An entry the server account cannot remove.
  const locked = join(store.dataDir, 'workspaces/one/locked');
  mkdirSync(locked);
  writeFileSync(join(locked, 'file'), 'kept'.repeat(4096));
  chmodSync(locked, 0o500);
  try {
    expect(await remove('one')).toEqual({ ok: true });
    // The measurement does not wait for a cleanup that failed: it counts the files still there.
    const measured = await usage();
    expect(existsSync(join(locked, 'file'))).toBe(true);
    expect(measured.conversations.map(item => item.conversationId)).toEqual(['kept', 'one']);
    expect(measured.conversations[1].bytes).toBeGreaterThanOrEqual(4 * 4096);
    expect(changes()).toBe(0);
    // The next check tries again once the wait is over.
    chmodSync(locked, 0o700);
    clock.advance(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(changes()).toBe(1));
    expect(existsSync(join(store.dataDir, 'workspaces/one'))).toBe(false);
    expect((await usage()).conversations.map(item => item.conversationId)).toEqual(['kept']);
  } finally {
    if (existsSync(locked)) chmodSync(locked, 0o700);
    logged.mockRestore();
    vi.useRealTimers();
    await stop();
    await runs.halt();
  }
});

it('starts the cleanup of a conversation when its delete commits, and measures the space once its files are gone', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { store, runs, stop, cleanDeleted, changes, remove, usage } = await monitoredStorage();
  try {
    // The first check of the monitor has run; the next one is 30 seconds away and never comes here.
    await vi.waitFor(() => expect(cleanDeleted).toHaveBeenCalledTimes(1));
    expect(await remove('one')).toEqual({ ok: true });
    expect(cleanDeleted).toHaveBeenCalledTimes(2);
    const measured = await usage();
    // Every paired computer hears that the space changed.
    await vi.waitFor(() => expect(changes()).toBe(1));
    expect(existsSync(join(store.dataDir, 'workspaces/one'))).toBe(false);
    expect(existsSync(join(store.dataDir, 'conversations/one'))).toBe(false);
    expect(store.db.prepare("SELECT files_deleted_at IS NOT NULL AS cleaned FROM conversations WHERE id='one'").get()).toEqual({ cleaned: 1 });
    expect(measured.conversations.map(item => item.conversationId)).toEqual(['kept']);
    expect(existsSync(join(store.dataDir, 'workspaces/kept/result.md'))).toBe(true);
    // A delete of the same conversation again leaves nothing for a measurement to wait for.
    expect(await remove('one')).toEqual({ ok: true });
    expect((await usage()).conversations.map(item => item.conversationId)).toEqual(['kept']);
  } finally {
    vi.useRealTimers();
    await stop();
    await runs.halt();
  }
});

it('measures once its wait for a cleanup is over, and counts the files still there', async () => {
  vi.useFakeTimers();
  const { runs, stop, remove, usage } = await monitoredStorage();
  // envctl, which opens a task folder to the server account before the folder is deleted, does not answer.
  const access = Promise.withResolvers<void>();
  setTaskFolderGrant(() => access.promise);
  let answered = false;
  try {
    expect(await remove('one')).toEqual({ ok: true });
    const measured = usage();
    void measured.then(() => { answered = true; });
    await vi.advanceTimersByTimeAsync(CLEANUP_WAIT_MS - 1);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await measured).conversations.map(item => item.conversationId)).toEqual(['kept', 'one']);
  } finally {
    access.resolve();
    setTaskFolderGrant(undefined);
    vi.useRealTimers();
    await stop();
    await runs.halt();
  }
});

it('leaves a conversation out of a measurement when its files were removed while the measurement read another conversation', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  // The conversations are measured in the order of their ids: `kept`, then `one`, whose measurement waits.
  const reading = { held: false, entered: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() };
  const { store, runs, stop, changes, remove, usage } = await monitoredStorage(meter => ({
    ...meter,
    workspaceBytes: async (root, id) => {
      if (reading.held && id === 'one') {
        reading.entered.resolve();
        await reading.released.promise;
      }
      return meter.workspaceBytes(root, id);
    },
  }));
  const recorded = () => store.db.prepare("SELECT scope_id FROM storage_usage WHERE scope='conversation' ORDER BY scope_id").all().map(row => row.scope_id);
  try {
    // A first measurement records both conversations.
    expect((await usage()).conversations.map(item => item.conversationId)).toEqual(['kept', 'one']);
    expect(recorded()).toEqual(['kept', 'one']);
    reading.held = true;
    const measured = usage();
    await reading.entered.promise;
    // `kept` has been measured again. Its delete commits and the cleanup removes its files and its record.
    expect(await remove('kept')).toEqual({ ok: true });
    await vi.waitFor(() => expect(changes()).toBe(1));
    expect(recorded()).toEqual(['one']);
    reading.released.resolve();
    expect((await measured).conversations.map(item => item.conversationId)).toEqual(['one']);
    expect(recorded()).toEqual(['one']);
  } finally {
    reading.released.resolve();
    vi.useRealTimers();
    await stop();
    await runs.halt();
  }
});

it('answers a measurement after a delete that a stopped monitor no longer cleans', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { store, runs, stop, cleanDeleted, remove, usage } = await monitoredStorage();
  try {
    await stop();
    const sweeps = cleanDeleted.mock.calls.length;
    expect(await remove('one')).toEqual({ ok: true });
    expect(cleanDeleted).toHaveBeenCalledTimes(sweeps);
    // Its files are still there, and the measurement counts them.
    expect((await usage()).conversations.map(item => item.conversationId)).toEqual(['kept', 'one']);
    expect(existsSync(join(store.dataDir, 'workspaces/one'))).toBe(true);
  } finally {
    vi.useRealTimers();
    await runs.halt();
  }
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('gets access to a task folder from envctl before it deletes the folder', async () => {
  const { store } = setup();
  const driver = new LocalEnvDriver(join(store.dataDir, 'testing-environments'));
  const runs = await RunService.start({
    store, events: () => createEventLog(store), envDriver: driver, imageVersion: 'test', workerPath: '', resourceDir: store.dataDir,
    settings: () => ({ revision: 1, settings: {} }), cpus: 2, totalMemoryBytes: 4 * gib, deviceTools: () => [],
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(store.dataDir, 'connector-environments')),
    egress: () => { throw new Error('Unexpected task execution'); },
  });
  const granted: string[] = [];
  setTaskFolderGrant(async (dataDir, root, id) => {
    granted.push(root + '/' + id);
    chmodSync(join(dataDir, root, id, 'private'), 0o700);
  });
  try {
    store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('one','','cloud','finished',0,0)");
    // A folder the task closed even to the daemon's account; the stand-in for envctl opens it.
    mkdirSync(join(store.dataDir, 'workspaces/one/private'), { recursive: true });
    writeFileSync(join(store.dataDir, 'workspaces/one/private/result'), 'result');
    chmodSync(join(store.dataDir, 'workspaces/one/private'), 0o000);
    const router = new MethodRouter();
    const cleanDeleted = registerStorageMethods(router, store, runs, driver, localSpaceMeter(store.dataDir));
    const context = { prepared: undefined, device: { deviceId: 'desk' } } as Parameters<NonNullable<ReturnType<MethodRouter['get']>>>[1];
    await router.get('conversations.delete')!({ id: 'one', clientRequestId: 'ee76320d-5171-4820-9ca5-8943cc048349' }, context);
    await cleanDeleted();
    expect(granted).toEqual(['workspaces/one']);
    expect(existsSync(join(store.dataDir, 'workspaces/one'))).toBe(false);
  } finally {
    setTaskFolderGrant(undefined);
    if (existsSync(join(store.dataDir, 'workspaces/one/private'))) chmodSync(join(store.dataDir, 'workspaces/one/private'), 0o700);
    await runs.halt();
  }
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('skips a deleted conversation whose files cannot be removed, removes the others, measures the day and tries it again later', async () => {
  const { store, clock } = setup();
  const driver = new LocalEnvDriver(join(store.dataDir, 'testing-environments'));
  const runs = await RunService.start({
    store, events: () => createEventLog(store), envDriver: driver, imageVersion: 'test', workerPath: '', resourceDir: store.dataDir,
    settings: () => ({ revision: 1, settings: {} }), cpus: 2, totalMemoryBytes: 4 * gib, deviceTools: () => [],
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(store.dataDir, 'connector-environments')),
    egress: () => { throw new Error('Unexpected task execution'); },
  });
  const locked = join(store.dataDir, 'workspaces/one/locked');
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const id of ['one', 'two', 'kept']) {
      store.db.prepare("INSERT INTO conversations(id,title,location,status,created_at,updated_at,deleted_at) VALUES(?,'','cloud','finished',0,0,?)")
        .run(id, id === 'kept' ? null : 1);
      mkdirSync(join(store.dataDir, 'workspaces', id), { recursive: true });
    }
    mkdirSync(join(store.dataDir, 'envs/kept/upper'), { recursive: true });
    // An entry the server account cannot remove.
    mkdirSync(locked);
    writeFileSync(join(locked, 'file'), 'kept');
    chmodSync(locked, 0o500);
    const cleanDeleted = registerStorageMethods(new MethodRouter(), store, runs, driver, localSpaceMeter(store.dataDir));
    const environmentBytes = vi.fn(async () => separate(0));
    const stop = startStorageMonitor(store, createEventLog(store), {
      cleanDeleted, failRun: async () => {}, meter: { workspaceBytes: localSpaceMeter(store.dataDir).workspaceBytes, environmentBytes },
      diskSpace: roomyDisk,
    });
    await stop();
    expect(existsSync(join(store.dataDir, 'workspaces/two'))).toBe(false);
    expect(existsSync(join(locked, 'file'))).toBe(true);
    // The log names the conversation and the error (EACCES on Linux, ENOTEMPTY on macOS).
    expect(logged.mock.calls.find(args => args.includes('one'))?.at(-1)).toMatchObject({ code: expect.stringMatching(/^(?:EACCES|ENOTEMPTY)$/) });
    // The day's measurement still ran.
    expect(environmentBytes.mock.calls).toEqual([['kept']]);
    chmodSync(locked, 0o700);
    clock.advance(30_000);
    await cleanDeleted();
    expect(existsSync(join(store.dataDir, 'workspaces/one'))).toBe(false);
  } finally {
    if (existsSync(locked)) chmodSync(locked, 0o700);
    logged.mockRestore();
    vi.useRealTimers();
    await runs.halt();
  }
});

// Review W15e finding 3: a deleted conversation whose files or environment cannot be removed is tried
// again after 30 seconds, then after twice as long each time up to an hour, and an error that stays
// the same is logged once an hour. A conversation whose files are gone is not taken up again.
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('tries a deleted conversation again later and later, logs the same error once an hour and leaves a cleaned one alone', async () => {
  const { store, clock } = setup();
  const driver = new LocalEnvDriver(join(store.dataDir, 'testing-environments'));
  const runs = await RunService.start({
    store, events: () => createEventLog(store), envDriver: driver, imageVersion: 'test', workerPath: '', resourceDir: store.dataDir,
    settings: () => ({ revision: 1, settings: {} }), cpus: 2, totalMemoryBytes: 4 * gib, deviceTools: () => [],
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(store.dataDir, 'connector-environments')),
    egress: () => { throw new Error('Unexpected task execution'); },
  });
  const locked = join(store.dataDir, 'workspaces/one/locked');
  const start = clock();
  const attempts: Record<string, number[]> = { one: [], two: [], three: [] };
  const seconds = () => (clock() - start) / 1000;
  // The grant runs once per attempt at a conversation's files; with the local driver it changes nothing.
  setTaskFolderGrant(async (_dataDir, _root, id) => { attempts[id].push(seconds()); });
  const destroy = driver.destroy.bind(driver);
  driver.destroy = async id => {
    if (id !== 'three') return destroy(id);
    attempts.three.push(seconds());
    if (seconds() === 30) throw new Error('Environment busy');
    throw new Error('Environment did not stop');
  };
  const logs: Record<string, number[]> = { one: [], two: [], three: [] };
  const logged = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    for (const id of Object.keys(logs)) if (args.includes(id)) logs[id].push(seconds());
  });
  try {
    for (const id of ['one', 'two', 'three']) {
      store.db.prepare("INSERT INTO conversations(id,title,location,status,created_at,updated_at,deleted_at) VALUES(?,'','cloud','finished',0,0,1)").run(id);
      mkdirSync(join(store.dataDir, 'workspaces', id), { recursive: true });
    }
    store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,env_state) VALUES('run-three','three','user','finished','paused')").run();
    savedEnvironment(store, 'three', 'deleting');
    mkdirSync(locked);
    writeFileSync(join(locked, 'file'), 'kept');
    chmodSync(locked, 0o500);
    const cleanDeleted = registerStorageMethods(new MethodRouter(), store, runs, driver, localSpaceMeter(store.dataDir));
    // Three hours of the monitor's checks, one every ten seconds.
    for (let tick = 0; tick <= 1080; tick += 1) {
      await cleanDeleted();
      clock.advance(10_000);
    }
    const tries = [0, 30, 90, 210, 450, 930, 1890, 3810, 7410];
    expect(attempts.one).toEqual(tries);
    expect(attempts.three).toEqual(tries);
    expect(attempts.two).toEqual([0]);
    expect(existsSync(join(store.dataDir, 'workspaces/two'))).toBe(false);
    expect(logs.one).toEqual([0, 3810, 7410]);
    expect(logs.three).toEqual([0, 30, 3810, 7410]);
    expect(logs.two).toEqual([]);
    // Once its files can go, the conversation is cleaned at its next try and then left alone.
    chmodSync(locked, 0o700);
    driver.destroy = destroy;
    for (let tick = 0; tick <= 400; tick += 1) {
      await cleanDeleted();
      clock.advance(10_000);
    }
    expect(attempts.one).toEqual([...tries, 11010]);
    expect(existsSync(join(store.dataDir, 'workspaces/one'))).toBe(false);
    // The environment stops this time, so the grant before the files go is the attempt's second step.
    expect(attempts.three).toEqual([...tries, 11010]);
    expect(existsSync(join(store.dataDir, 'workspaces/three'))).toBe(false);
    expect(attempts.two).toEqual([0]);
  } finally {
    if (existsSync(locked)) chmodSync(locked, 0o700);
    setTaskFolderGrant(undefined);
    logged.mockRestore();
    await runs.halt();
  }
}, 60_000);

it('finishes interrupted environment disposal before restarting tasks and keeps workspace files', async () => {
  const { store } = setup();
  const root = join(store.dataDir, 'environments');
  const driver = new LocalEnvDriver(root);
  const options = { store, envDriver: driver, imageVersion: '1', cpus: 2, totalMemoryBytes: 4 * gib,
    workerPath: '', resourceDir: root, events: () => createEventLog(store), settings: () => undefined, deviceTools: () => [],
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(store.dataDir, 'connector-environments')),
    egress: () => { throw new Error('Unexpected task'); } };
  const runs = await RunService.start(options);
  const insert = store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,env_state) VALUES(?,?,'user','finished',?)");
  const conversation = store.db.prepare("INSERT INTO conversations(id,title,location,workspace_kind,status,created_at,updated_at) VALUES(?,'','cloud','empty','finished',0,0)");
  for (const state of ['paused', 'reclaimed', 'running']) {
    conversation.run(state);
    insert.run(state, state, state);
    savedEnvironment(store, state, 'ready');
  }
  await (await driver.create('paused')).pause();
  await (await driver.create('reclaimed')).reclaim();
  await driver.create('running');
  mkdirSync(join(store.dataDir, 'workspaces'));
  writeFileSync(join(store.dataDir, 'workspaces', 'result'), 'saved file');
  await runs.halt();
  const destroy = driver.destroy.bind(driver);
  driver.destroy = async id => {
    await destroy(id);
    if (id === 'reclaimed') throw new Error('Receipt lost');
  };
  await expect(runs.disposeRestoreEnvironments()).rejects.toThrow('Receipt lost');
  expect(store.db.prepare("SELECT env_state FROM runs WHERE id='paused'").get()?.env_state).toBe('none');
  expect(store.db.prepare("SELECT env_state FROM runs WHERE id='running'").get()?.env_state).toBe('paused');
  expect(await driver.status('running')).toBe('paused');
  driver.destroy = destroy;
  const reopened = await RunService.start(options);
  try {
    await waitForEnvironmentCleanup(reopened, 'reclaimed');
    expect(store.db.prepare("SELECT env_state FROM runs WHERE id='reclaimed'").get()?.env_state).toBe('none');
  } finally { await reopened.halt(); }
  await reopened.disposeRestoreEnvironments();
  expect(driver.environments.size).toBe(0);
  expect(store.db.prepare("SELECT id FROM runs WHERE env_state!='none'").all()).toEqual([]);
  expect(readFileSync(join(store.dataDir, 'workspaces', 'result'), 'utf8')).toBe('saved file');
});

it('reports the hardware concurrency default and persists changes to concurrency and automatic updates', async () => {
  const { store } = setup();
  const router = new MethodRouter();
  registerManagementSettings(router, store, 6, 12 * gib);
  const context = { device: { deviceId: 'desktop', type: 'desktop' }, session: { presence: { allowRemoteControl: false } } } as Parameters<NonNullable<ReturnType<MethodRouter['get']>>>[1];
  expect(await router.get('settings.get')!({}, context)).toEqual({ concurrency: 3, autoUpdate: false, autoBackup: false, backupKeySet: false, allowRemoteControl: false });
  await router.get('settings.patch')!({ concurrency: 2, autoUpdate: true, clientRequestId: 'ee76320d-5171-4820-9ca5-8943cc048349' }, context);
  const again = new MethodRouter();
  registerManagementSettings(again, store, 6, 12 * gib);
  expect(await again.get('settings.get')!({}, context)).toMatchObject({ concurrency: 2, autoUpdate: true });
  mkdirSync(join(store.dataDir, 'backups/undo'), { recursive: true });
  writeFileSync(join(store.dataDir, 'backups/undo', store.now() + '.tar.gz'), '');
  expect(await again.get('settings.get')!({}, context)).toMatchObject({ undoRestoreAt: store.now() });
});

it.each(['mobile', 'web'] as const)('refuses server storage and settings methods from a paired %s device', async type => {
  const { store } = setup();
  const router = new MethodRouter();
  registerManagementSettings(router, store, 6, 12 * gib);
  const driver = new LocalEnvDriver(join(store.dataDir, 'testing-environments'));
  const runs = await RunService.start({
    store, events: () => createEventLog(store), envDriver: driver, imageVersion: 'test', workerPath: '', resourceDir: store.dataDir,
    settings: () => ({ revision: 1, settings: {} }), cpus: 2, totalMemoryBytes: 4 * gib, deviceTools: () => [],
    connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(store.dataDir, 'connector-environments')),
    egress: () => { throw new Error('Unexpected task execution'); },
  });
  try {
    registerStorageMethods(router, store, runs, driver, localSpaceMeter(store.dataDir));
    const context = { device: { deviceId: 'phone', type }, session: { presence: { allowRemoteControl: true } } } as Parameters<NonNullable<ReturnType<MethodRouter['get']>>>[1];
    const calls = [
      ['storage.usage', {}], ['settings.get', {}],
      ['settings.patch', { concurrency: 1, clientRequestId: 'ee76320d-5171-4820-9ca5-8943cc048349' }],
    ] as const;
    for (const [method, params] of calls) {
      await expect(async () => router.get(method)!(params as never, context)).rejects.toMatchObject({ code: -32600, message: 'Server management requires a paired desktop' });
    }
    expect(store.db.prepare("SELECT value FROM settings WHERE key='concurrency'").get()).toBeUndefined();
  } finally { await runs.halt(); }
});

it('allocates a 256 MiB reserve and releases it before writing the low-space event', () => {
  const { store, clock } = setup();
  const path = reserveSpace(store.dataDir);
  expect(statSync(path).size).toBe(256 * 2 ** 20);
  expect(statSync(path).blocks * 512).toBeGreaterThanOrEqual(256 * 2 ** 20);
  const events = createEventLog(store);
  checkDiskSpace(store, events, 4 * gib, 100 * gib);
  expect(existsSync(path)).toBe(true);
  clock.advance(86_400_000);
  events.listen(() => expect(existsSync(path)).toBe(false));
  checkDiskSpace(store, events, 0, 100 * gib);
  expect(existsSync(path)).toBe(false);
  checkDiskSpace(store, events, 20 * gib, 100 * gib);
  expect(statSync(path).size).toBe(256 * 2 ** 20);
}, 30_000);

it.each(['worker.settings', 'worker.start', 'running', 'waiting', 'waiting with normal exit'])('defers deletion until the worker exits during %s', async phase => {
  vi.useFakeTimers();
  const { store, clock } = setup();
  vi.setSystemTime(clock());
  const driver = new LocalEnvDriver(join(store.dataDir, 'testing-environments'), { dataDir: store.dataDir });
  const destroySpy = vi.spyOn(driver, 'destroy');
  const events = createEventLog(store);
  const config = createBrowserPermissionConfig();
  const workers: Array<{ handler: workerProcess.WorkerHandler; started: Promise<void>; exit(): void; alive: boolean }> = [];
  const firstSpawned = Promise.withResolvers<void>();
  const killed = vi.fn();

  using _spawn = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(({ handler }) => {
    const done = Promise.withResolvers<number>();
    const started = Promise.withResolvers<void>();
    const entry = {
      handler,
      started: started.promise,
      alive: true,
      exit() { entry.alive = false; done.resolve(0); },
    };
    workers.push(entry);
    firstSpawned.resolve();
    return {
      exited: done.promise,
      kill: async () => { killed(); entry.alive = false; done.resolve(137); return 137; },
      running: () => entry.alive,
      stderr: () => '',
      notify: () => {},
      request: async method => {
        if (method === phase) started.resolve();
        else if (method === 'worker.start') queueMicrotask(started.resolve);
        if (method === phase || method === 'worker.abort') {
          await done.promise;
          throw new Error('Worker exited');
        }
        return { ok: true };
      },
    };
  });

  const runs = await RunService.start({
    store,
    events: () => events,
    envDriver: driver,
    imageVersion: 'test',
    cpus: 2,
    totalMemoryBytes: 4 * gib,
    workerPath: '',
    resourceDir: store.dataDir,
    settings: () => ({ revision: 1, settings: { language: 'en-US', browserPermissionConfigV2: structuredClone(config) } }),
    connectors: () => [],
    connectorDriver: async () => new LocalConnectorDriver(join(store.dataDir, 'connector-environments')),
    deviceTools: () => [],
    egress: () => { throw new Error('Unexpected task execution'); },
  });

  let stopMonitor: ReturnType<typeof startStorageMonitor> | undefined;
  try {
    const router = new MethodRouter();
    // The storage methods and the monitor, joined as the daemon joins them (`main.ts`): the cleanup
    // a delete asks for is a sweep of the monitor, started only once the worker has gone.
    const meter = localSpaceMeter(store.dataDir);
    let startCleanup = () => false;
    const cleanDeleted = vi.fn(registerStorageMethods(router, store, runs, driver, meter, () => startCleanup()));
    stopMonitor = startStorageMonitor(store, events, { cleanDeleted, failRun: async () => {}, meter, diskSpace: roomyDisk });
    startCleanup = stopMonitor.cleanDeletedNow;
    // The monitor's first check has swept; its next one is 30 seconds away and never comes here.
    await vi.advanceTimersByTimeAsync(0);
    expect(cleanDeleted).toHaveBeenCalledTimes(1);

    const conversationId = 'conv-delete-wait';
    const workspaceDir = join(store.dataDir, 'workspaces', conversationId);
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(workspaceDir, 'keep.txt'), 'until-exit');
    store.db.prepare(`INSERT INTO conversations (id,title,location,status,workspace_kind,workspace_id,permission_mode,model,created_at,updated_at)
      VALUES (?,?,'cloud','idle','empty',?,'standard','{}',0,0)`).run(conversationId, 'DeleteWait', conversationId);

    const runId = runs.enqueue({ conversationId, source: 'user', message: 'go', hidden: false });
    await firstSpawned.promise;
    const worker = workers[0];
    await worker.started;
    const waiting = phase.startsWith('waiting') && worker.handler.request('wait.enter', {
      kind: 'login',
      toolUseId: 'signin-del',
      detail: { site: 'shop.example', origin: 'https://shop.example', targetId: 'page-1' },
    });
    expect(runs.run(runId).state).toBe(waiting ? 'waiting' : 'running');

    // A browser wait can publish its end independently of worker exit.
    const stopped = Promise.withResolvers<void>();
    const offStopped = events.listen(event => {
      if (event.type === 'run.state' && event.conversationId === conversationId && runs.run(runId).state === 'stopped') {
        offStopped();
        stopped.resolve();
      }
    });
    router.get('conversations.delete')!({ id: conversationId, clientRequestId: 'ee76320d-5171-4820-9ca5-8943cc048349' } as never, {
      device: { deviceId: 'desk-1', type: 'desktop' },
    } as Parameters<NonNullable<ReturnType<MethodRouter['get']>>>[1]);
    if (waiting) await expect(waiting).rejects.toThrow('Browser wait interrupted');

    expect(worker.alive).toBe(true);
    if (waiting) expect(runs.activeRun(conversationId)).toBeUndefined();

    // A worker that was never given its run has nothing to finish and ends at once.
    const unstarted = phase === 'worker.settings';
    await vi.advanceTimersByTimeAsync(9999);
    expect(killed).toHaveBeenCalledTimes(unstarted ? 1 : 0);
    if (!unstarted) {
      expect(cleanDeleted).toHaveBeenCalledTimes(1);
      expect(destroySpy).not.toHaveBeenCalled();
      expect(existsSync(join(workspaceDir, 'keep.txt'))).toBe(true);
    }

    const normalExit = phase === 'waiting with normal exit';
    const settled = Promise.withResolvers<void>();
    const off = runs.onChange(() => {
      if (runs.hasLiveAttempt(conversationId)) return;
      off();
      settled.resolve();
    });
    if (normalExit) worker.exit();
    await vi.advanceTimersByTimeAsync(1);
    expect(killed).toHaveBeenCalledTimes(normalExit ? 0 : 1);
    expect(worker.alive).toBe(false);
    await Promise.all([stopped.promise, settled.promise]);
    expect(runs.run(runId).state).toBe('stopped');
    expect(runs.hasLiveAttempt(conversationId)).toBe(false);
    // The worker's exit started the sweep that removes the environment and the files; nothing else did.
    expect(cleanDeleted).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(existsSync(workspaceDir)).toBe(false));
    expect(destroySpy).toHaveBeenCalledWith(conversationId, { imageKind: 'task', imageVersion: 'test', workspace: { kind: 'empty', id: conversationId } });
    expect(events.since(0).filter(event => event.type === 'storage.changed')).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    await stopMonitor?.();
    await runs.halt();
  }
});
