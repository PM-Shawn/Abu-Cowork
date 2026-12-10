import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { environmentLimits } from '../env/driver';
import { createEventLog } from '../link/events';
import { MethodRouter } from '../link/session';
import { LocalEnvDriver } from './testing/localEnvDriver';
import { RunService } from './runs';
import { testStore } from '../testing/fixtures';
import { checkDiskSpace, deleteConversationFiles, diskPressureFailures, notifyLowSpace, recordStorageChange, registerManagementSettings, registerStorageMethods, reserveSpace, startStorageMonitor, storageUsage } from './storage';

const gib = 2 ** 30;
const fixtures: ReturnType<typeof testStore>[] = [];
function setup() {
  const fixture = testStore();
  fixtures.push(fixture);
  return fixture;
}
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.dispose(); });

const scanFault = vi.hoisted(() => ({ directory: '' }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, readdirSync(...args: Parameters<typeof fs.readdirSync>) {
    const entries = fs.readdirSync(...args);
    if (args[0] === scanFault.directory) {
      scanFault.directory = '';
      fs.unlinkSync(join(String(args[0]), 'removed'));
    }
    return entries;
  } };
});

it('continues measuring other runs when a listed workspace entry disappears', async () => {
  const { store } = setup();
  for (const id of ['one', 'two']) {
    store.db.prepare("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES(?,'','cloud','running',0,0)").run(id);
    store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,env_state) VALUES(?,?,'user','running','running')").run(id, id);
    mkdirSync(join(store.dataDir, 'workspaces', id), { recursive: true });
  }
  const workspace = join(store.dataDir, 'workspaces/one');
  writeFileSync(join(workspace, 'removed'), 'content');
  scanFault.directory = workspace;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const failRun = vi.fn(async () => {});
    const upperBytes = vi.fn(async () => 0);
    const stop = startStorageMonitor(store, createEventLog(store), { failRun, upperBytes, cleanDeleted: async () => {} });
    await stop();
    expect(failRun.mock.calls).toEqual([['one', 'workspaceUnreadable']]);
    expect(upperBytes).toHaveBeenCalledWith('two');
  } finally {
    scanFault.directory = '';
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
  const options = (workspace: { kind: 'empty' | 'cloudFolder'; id: string }) => ({ workspace, imageVersion: '1', limits: environmentLimits(4 * gib) });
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
    const upperBytes = vi.fn(async () => 0);
    const stop = startStorageMonitor(store, createEventLog(store), { failRun, upperBytes, cleanDeleted: async () => {} });
    await stop();
    expect(failRun).not.toHaveBeenCalled();
    expect(upperBytes.mock.calls).toEqual([['one'], ['two']]);
  } finally {
    vi.useRealTimers();
    for (const id of ['one', 'two']) await driver.destroy(id);
  }
}, 30_000);

it('counts conversations, shared cloud folders and backups separately and keeps symlinks inside the accounting boundary', () => {
  const { store } = setup();
  store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('one','','cloud','finished',0,0)");
  for (const dir of ['workspaces/one', 'conversations/one', 'cloud-folders/shared', 'backups/auto', 'envs/one/upper']) {
    mkdirSync(join(store.dataDir, dir), { recursive: true });
    writeFileSync(join(store.dataDir, dir, 'file'), 'abc');
  }
  symlinkSync(join(store.dataDir, 'backups'), join(store.dataDir, 'workspaces/one/ref'));
  const usage = storageUsage(store);
  expect(usage).toMatchObject({ conversations: [{ conversationId: 'one', bytes: 9 }], cloudFolders: 3, backups: 3, capacityKind: 'disk' });
  expect(usage.totalBytes).toBeGreaterThan(0);
  expect(store.db.prepare('SELECT sum(bytes) AS n FROM storage_usage').get()).toEqual({ n: 15 });
});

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

it('deletes conversation files, a private workspace and mirror records and preserves shared folders', () => {
  const { store } = setup();
  store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('one','','cloud','finished',0,0)");
  store.db.exec("INSERT INTO conversation_mirrors VALUES ('one','device',5,0)");
  const tokenHash = 'c'.repeat(64);
  store.db.prepare("INSERT INTO shares (share_id,token_hash,conversation_id,path,created_at) VALUES ('share',?,'one','file',0)").run(tokenHash);
  mkdirSync(join(store.dataDir, 'shares', tokenHash), { recursive: true });
  writeFileSync(join(store.dataDir, 'shares', tokenHash, 'file'), 'shared copy');
  for (const dir of ['workspaces/one', 'conversations/one', 'cloud-folders/shared']) {
    mkdirSync(join(store.dataDir, dir), { recursive: true });
    writeFileSync(join(store.dataDir, dir, 'file'), 'abc');
  }
  deleteConversationFiles(store, 'one');
  expect(existsSync(join(store.dataDir, 'conversations/one'))).toBe(false);
  expect(existsSync(join(store.dataDir, 'workspaces/one'))).toBe(false);
  expect(existsSync(join(store.dataDir, 'shares', tokenHash))).toBe(false);
  expect(existsSync(join(store.dataDir, 'cloud-folders/shared/file'))).toBe(true);
  expect(store.db.prepare('SELECT count(*) AS n FROM conversation_mirrors').get()).toEqual({ n: 0 });
});

it('refuses to remove conversation files through a linked workspace root', () => {
  const { store } = setup();
  store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('one','','cloud','finished',0,0)");
  mkdirSync(join(store.dataDir, 'other/one'), { recursive: true });
  writeFileSync(join(store.dataDir, 'other/one/document'), 'keep');
  symlinkSync(join(store.dataDir, 'other'), join(store.dataDir, 'workspaces'));
  expect(() => deleteConversationFiles(store, 'one')).toThrow();
  expect(existsSync(join(store.dataDir, 'other/one/document'))).toBe(true);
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
    { runId: 'one', upperBytes: 21 * gib, workspaceBytes: 0 },
    { runId: 'two', upperBytes: gib, workspaceBytes: 3 * gib },
    { runId: 'three', upperBytes: 6 * gib, workspaceBytes: gib },
  ];
  expect(diskPressureFailures(current, old, 4 * gib)).toEqual([
    { runId: 'one', reason: 'writableLimit' }, { runId: 'two', reason: 'lowSpace' },
  ]);
  expect(diskPressureFailures(current.slice(1), old, 5 * gib)).toEqual([]);
  expect(diskPressureFailures(current.slice(1), new Map(), 4 * gib)).toEqual([]);
});

it.each(['paused', 'reclaimed'] as const)('releases a %s environment before removing its conversation through the registered method', async state => {
  const { store } = setup();
  const driver = new LocalEnvDriver(join(store.dataDir, 'testing-environments'));
  const runs = await RunService.start({
    store, events: () => createEventLog(store), envDriver: driver, imageVersion: 'test', workerPath: '', resourceDir: store.dataDir,
    settings: () => ({ revision: 1, settings: {} }), cpus: 2, totalMemoryBytes: 4 * gib, deviceTools: () => [],
    egress: () => { throw new Error('Unexpected task execution'); },
  });
  try {
    store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('one','','cloud','finished',0,0)");
    store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,env_state) VALUES ('r','one','user','finished',?)").run(state);
    const handle = await driver.create('one');
    await handle.pause();
    if (state === 'reclaimed') await handle.reclaim();
    const router = new MethodRouter();
    const cleanDeleted = registerStorageMethods(router, store, runs, driver);
    const params = { id: 'one', clientRequestId: 'ee76320d-5171-4820-9ca5-8943cc048349' };
    const context = { prepared: undefined } as Parameters<NonNullable<ReturnType<MethodRouter['get']>>>[1];
    await router.get('conversations.delete')!(params, context);
    await cleanDeleted();
    expect(driver.environments.has('one')).toBe(false);
    expect(store.db.prepare("SELECT deleted_at FROM conversations WHERE id='one'").get()?.deleted_at).toBe(store.now());
  } finally { await runs.halt(); }
});

it('finishes interrupted environment disposal before restarting tasks and keeps workspace files', async () => {
  const { store } = setup();
  const root = join(store.dataDir, 'environments');
  const driver = new LocalEnvDriver(root);
  const options = { store, envDriver: driver, imageVersion: '1', cpus: 2, totalMemoryBytes: 4 * gib,
    workerPath: '', resourceDir: root, events: () => createEventLog(store), settings: () => undefined, deviceTools: () => [],
    egress: () => { throw new Error('Unexpected task'); } };
  const runs = await RunService.start(options);
  const insert = store.db.prepare("INSERT INTO runs(id,conversation_id,source,state,env_state) VALUES(?,?,'user','finished',?)");
  for (const state of ['paused', 'reclaimed', 'running']) insert.run(state, state, state);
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
  expect(store.db.prepare("SELECT env_state FROM runs WHERE id='running'").get()?.env_state).toBe('running');
  driver.destroy = destroy;
  const reopened = await RunService.start(options);
  try {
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
  const context = { device: { deviceId: 'desktop' }, session: { presence: { allowRemoteControl: false } } } as Parameters<NonNullable<ReturnType<MethodRouter['get']>>>[1];
  expect(await router.get('settings.get')!({}, context)).toEqual({ concurrency: 3, autoUpdate: false, autoBackup: false, backupKeySet: false, allowRemoteControl: false });
  await router.get('settings.patch')!({ concurrency: 2, autoUpdate: true, clientRequestId: 'ee76320d-5171-4820-9ca5-8943cc048349' }, context);
  const again = new MethodRouter();
  registerManagementSettings(again, store, 6, 12 * gib);
  expect(await again.get('settings.get')!({}, context)).toMatchObject({ concurrency: 2, autoUpdate: true });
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
