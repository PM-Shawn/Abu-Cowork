import { chmodSync, chownSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RpcErrorCode } from '@abu/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FileSource, Trigger } from '@/types/trigger';
import { RpcFailure } from '../link/rpcFailure';
import { openStore, type Store } from '../store/store';
import { grantTaskFolders, setTaskFolderGrant, taskFolderConflict } from '../env/taskFolders';
import { SqliteTriggers } from './stores';
import { MAX_WATCHED_DIRECTORIES, MAX_WATCHED_ENTRIES, TriggerSources } from './triggers';

const start = 1_800_000_000_000;
let dataDir: string;
let store: Store;
let triggers: SqliteTriggers;
let sources: TriggerSources;
let published: { id: string; payload: unknown }[];
let failed: { id: string; reason: string }[];
let onEvent: () => void;

const file: Trigger = {
  id: 'file', name: 'Watch change', location: 'cloud', status: 'active', timezone: 'UTC',
  source: { type: 'file', cloudFolderId: 'shared', path: '.', pattern: '*.txt', events: ['create', 'modify', 'delete'] },
  action: { prompt: 'Read $EVENT_DATA' }, filter: { type: 'always' }, debounce: { enabled: false, windowSeconds: 0 },
  createdAt: 1, updatedAt: 1, runs: [], totalRuns: 0,
};

function addCloudFolder(id: string): string {
  const folder = join(dataDir, 'cloud-folders', id);
  mkdirSync(folder, { recursive: true });
  store.db.prepare('INSERT INTO cloud_folders (id,name,created_at) VALUES (?,?,?)').run(id, id, start);
  return folder;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(start);
  mkdirSync('.agent', { recursive: true });
  dataDir = mkdtempSync(join('.agent', 'file-triggers-'));
  store = openStore(join(dataDir, 'abu.db'), () => new Date().getTime());
  triggers = new SqliteTriggers(store);
  published = [];
  failed = [];
  onEvent = () => {};
  sources = new TriggerSources(store, triggers, (id, payload) => { published.push({ id, payload }); onEvent(); },
    (id, reason) => { failed.push({ id, reason }); });
});

function refusal(check: Promise<void>): Promise<unknown> {
  return check.then(() => undefined, (error: unknown) => error);
}

afterEach(() => {
  sources.stop();
  store.close();
  rmSync(dataDir, { recursive: true, force: true });
  vi.useRealTimers();
});

it('reacts to a matching watched file through the operating system watcher', async () => {
  const folder = addCloudFolder('shared');
  const nested = join(folder, 'nested');
  mkdirSync(nested);
  const watched = join(nested, 'notice.TXT');
  writeFileSync(watched, 'baseline');
  triggers.upsert({ ...file, source: { type: 'file', cloudFolderId: 'shared', path: 'nested/notice.TXT', pattern: '*.txt', events: ['modify'] } });
  sources.refresh();
  expect(published).toEqual([]);

  const received = new Promise<void>(resolve => { onEvent = resolve; });
  writeFileSync(join(nested, 'ignored.jpg'), 'ignored');
  await writeFile(watched, 'notice');
  await received;
  expect(published[0]).toEqual({ id: 'file', payload: { event: 'modify', paths: ['nested/notice.TXT'], watchPath: 'nested/notice.TXT' } });
});

it('reconciles changes by scanning, skips symbolic links, and respects changed and deleted folders', () => {
  const folder = addCloudFolder('shared');
  const alternate = addCloudFolder('alternate');
  const external = join(dataDir, 'external');
  mkdirSync(external);
  const watched = join(folder, 'watched.txt');
  mkdirSync(join(folder, 'nested'));
  writeFileSync(watched, 'start');
  symlinkSync(external, join(folder, 'external-link'), 'junction');
  triggers.upsert(file);
  sources.refresh();

  writeFileSync(join(external, 'private.txt'), 'outside');
  writeFileSync(watched, 'updated');
  writeFileSync(join(folder, 'nested', 'notice.TXT'), 'nested');
  sources.refresh();
  rmSync(watched);
  sources.refresh();
  expect(published).toEqual([
    { id: 'file', payload: { event: 'create', paths: ['nested/notice.TXT'], watchPath: '.' } },
    { id: 'file', payload: { event: 'modify', paths: ['watched.txt'], watchPath: '.' } },
    { id: 'file', payload: { event: 'delete', paths: ['watched.txt'], watchPath: '.' } },
  ]);

  triggers.upsert({ ...file, source: { type: 'file', cloudFolderId: 'alternate', path: '.', events: ['create'] } });
  sources.refresh();
  writeFileSync(join(folder, 'old.txt'), 'ignored');
  writeFileSync(join(alternate, 'new.txt'), 'received');
  sources.refresh();
  expect(published.at(-1)).toEqual({ id: 'file', payload: { event: 'create', paths: ['new.txt'], watchPath: '.' } });
  store.db.prepare('UPDATE cloud_folders SET deleted_at=? WHERE id=?').run(start, 'alternate');
  writeFileSync(join(alternate, 'deleted.txt'), 'ignored');
  sources.refresh();
  triggers.remove(file.id);
  sources.refresh();
  expect(published).toHaveLength(4);
});

it('rejects paths outside a registered cloud folder and symbolic links in the configured path', () => {
  const folder = addCloudFolder('shared');
  const external = join(dataDir, 'external');
  mkdirSync(external);
  symlinkSync(external, join(folder, 'external-link'), 'junction');
  const fakeFolder = join(dataDir, 'cloud-folders', 'symlinked');
  symlinkSync(external, fakeFolder, 'junction');
  store.db.prepare('INSERT INTO cloud_folders (id,name,created_at) VALUES (?,?,?)').run('symlinked', 'symlinked', start);
  triggers.upsert({ ...file, source: { type: 'file', cloudFolderId: 'shared', path: 'external-link', events: ['create'] } });
  triggers.upsert({ ...file, id: 'escape', source: { type: 'file', cloudFolderId: 'shared', path: '../external', events: ['create'] } });
  triggers.upsert({ ...file, id: 'symlink', source: { type: 'file', cloudFolderId: 'symlinked', path: '.', events: ['create'] } });
  sources.refresh();
  writeFileSync(join(external, 'private.txt'), 'outside');
  sources.refresh();
  expect(published).toEqual([]);
});

it('uses the desktop cron timing and resets the interval on reconfiguration, pause and removal', async () => {
  const cron: Trigger = { ...file, id: 'cron', source: { type: 'cron', intervalSeconds: 15 } };
  triggers.upsert(cron);
  sources.refresh();
  await vi.advanceTimersByTimeAsync(14_999);
  sources.refresh();
  expect(published).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(published).toEqual([{ id: 'cron', payload: { event: 'cron', run: 1, timestamp: start + 15_000 } }]);

  triggers.upsert({ ...cron, source: { type: 'cron', intervalSeconds: 10 } });
  sources.refresh();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(published.at(-1)).toEqual({ id: 'cron', payload: { event: 'cron', run: 1, timestamp: start + 25_000 } });
  triggers.upsert({ ...cron, status: 'paused' });
  sources.refresh();
  await vi.advanceTimersByTimeAsync(30_000);
  triggers.remove(cron.id);
  sources.refresh();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(published).toHaveLength(2);
});

// A folder's mode refuses no reader on Windows, nor root anywhere.
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'stops only the trigger whose folder the server may not read, reports it once, and tries again after a pause',
  () => {
    const open = addCloudFolder('shared');
    const locked = addCloudFolder('private');
    const privateTrigger: Trigger = { ...file, id: 'private', source: { ...file.source as FileSource, cloudFolderId: 'private' } };
    triggers.upsert(file);
    triggers.upsert(privateTrigger);
    chmodSync(locked, 0o000);
    try {
      sources.refresh();
      sources.refresh();
      expect(failed).toEqual([{ id: 'private', reason: 'watchPermissionDenied' }]);
      writeFileSync(join(open, 'new.txt'), 'created');
      sources.refresh();
      expect(published).toEqual([{ id: 'file', payload: { event: 'create', paths: ['new.txt'], watchPath: '.' } }]);
    } finally {
      chmodSync(locked, 0o755);
    }
    triggers.upsert({ ...privateTrigger, status: 'paused' });
    sources.refresh();
    triggers.upsert(privateTrigger);
    sources.refresh();
    writeFileSync(join(locked, 'later.txt'), 'created');
    sources.refresh();
    expect(failed).toHaveLength(1);
    expect(published.at(-1)).toEqual({ id: 'private', payload: { event: 'create', paths: ['later.txt'], watchPath: '.' } });
  },
);

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'gets access to a cloud folder from envctl before watching it, and once more when a task closes a folder in it meanwhile',
  async () => {
    const folder = addCloudFolder('shared');
    const inner = join(folder, 'inner');
    mkdirSync(inner);
    const granted: string[] = [];
    let opens = true;
    // envctl gives the abu group what the task account has; the stand-in opens the folder a task closed.
    setTaskFolderGrant(async (dir, root, id) => {
      granted.push(root + '/' + id);
      expect(dir).toBe(dataDir);
      if (opens) chmodSync(inner, 0o755);
    });
    try {
      chmodSync(inner, 0o000);
      triggers.upsert(file);
      sources.refresh();
      await vi.waitFor(() => expect(granted).toEqual(['cloud-folders/shared']));
      // The first scan runs once the grant has resolved.
      await new Promise(resolve => setImmediate(resolve));
      writeFileSync(join(folder, 'new.txt'), 'created');
      sources.refresh();
      await vi.waitFor(() => expect(published).toEqual([{ id: 'file', payload: { event: 'create', paths: ['new.txt'], watchPath: '.' } }]));
      chmodSync(inner, 0o000);
      sources.refresh();
      await vi.waitFor(() => expect(granted).toHaveLength(2));
      await vi.waitFor(() => expect(lstatSync(inner).mode & 0o777).toBe(0o755));
      await new Promise(resolve => setImmediate(resolve));
      writeFileSync(join(folder, 'later.txt'), 'created');
      sources.refresh();
      await vi.waitFor(() => expect(published.at(-1)).toEqual({ id: 'file', payload: { event: 'create', paths: ['later.txt'], watchPath: '.' } }));
      expect(failed).toEqual([]);
      // envctl cannot open it: one more attempt, then the trigger stops as before.
      opens = false;
      chmodSync(inner, 0o000);
      sources.refresh();
      await vi.waitFor(() => expect(failed).toEqual([{ id: 'file', reason: 'watchPermissionDenied' }]));
      expect(granted).toHaveLength(3);
    } finally {
      setTaskFolderGrant(undefined);
      chmodSync(inner, 0o755);
    }
  },
);

const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise(resolve => setImmediate(resolve));
};

// Review W15e finding 2: a grant may change the group and mode of files nobody wrote, which moves
// their change time. That is no change to a file: modify follows size, modification time and inode.
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'reports no modify for files a grant gave group access and one for a file whose content changed',
  async () => {
    const folder = addCloudFolder('shared');
    const inner = join(folder, 'inner');
    mkdirSync(inner);
    writeFileSync(join(folder, 'a.txt'), 'a', { mode: 0o640 });
    writeFileSync(join(folder, 'b.txt'), 'b', { mode: 0o660 });
    chmodSync(join(folder, 'a.txt'), 0o640);
    let grants = 0;
    // As envctl does for entries of the task account: the abu group, group read and write.
    setTaskFolderGrant(async () => {
      grants += 1;
      for (const name of ['a.txt', 'b.txt']) {
        const path = join(folder, name);
        const stat = lstatSync(path);
        chownSync(path, -1, stat.gid);
        chmodSync(path, (stat.mode & 0o777) | 0o060);
      }
      chmodSync(inner, 0o755);
    });
    try {
      triggers.upsert(file);
      sources.refresh();
      await vi.waitFor(() => expect(grants).toBe(1));
      await settle();
      // modify-after-grant: a task closes only the inner folder, so the watcher asks for access again.
      chmodSync(join(folder, 'a.txt'), 0o640);
      chmodSync(inner, 0o000);
      sources.refresh();
      await vi.waitFor(() => expect(grants).toBe(2));
      await settle();
      // modify-after-backup-grant: a backup asks for access to every task and cloud folder.
      chmodSync(join(folder, 'a.txt'), 0o640);
      await grantTaskFolders(dataDir);
      sources.refresh();
      await settle();
      expect(grants).toBe(3);
      // A change of permissions alone is no change to the file either.
      chmodSync(join(folder, 'b.txt'), 0o600);
      sources.refresh();
      await settle();
      expect(published).toEqual([]);
      writeFileSync(join(folder, 'b.txt'), 'b and more');
      sources.refresh();
      await vi.waitFor(() => expect(published).toEqual([{ id: 'file', payload: { event: 'modify', paths: ['b.txt'], watchPath: '.' } }]));
      // Content of the same size with another modification time.
      writeFileSync(join(folder, 'a.txt'), 'z');
      utimesSync(join(folder, 'a.txt'), new Date(start), new Date(start + 60_000));
      sources.refresh();
      await vi.waitFor(() => expect(published.at(-1)).toEqual({ id: 'file', payload: { event: 'modify', paths: ['a.txt'], watchPath: '.' } }));
      expect(failed).toEqual([]);
    } finally {
      setTaskFolderGrant(undefined);
      chmodSync(inner, 0o755);
    }
  },
);

// Review W15e, to be confirmed 3: saving a trigger reads its folder as watching it does, so the
// server asks envctl for access first.
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'gets access to a cloud folder from envctl before checking the file source of a trigger being saved',
  async () => {
    const folder = addCloudFolder('shared');
    const inner = join(folder, 'inner');
    mkdirSync(inner);
    const granted: string[] = [];
    setTaskFolderGrant(async (_dir, root, id) => {
      granted.push(root + '/' + id);
      chmodSync(inner, 0o755);
    });
    try {
      chmodSync(inner, 0o000);
      await sources.check(file.source as FileSource);
      expect(granted).toEqual(['cloud-folders/shared']);
      // A grant that fails refuses the save with the grant's own error.
      setTaskFolderGrant(async () => { throw new RpcFailure(RpcErrorCode.requestConflict, taskFolderConflict); });
      await expect(sources.check(file.source as FileSource)).rejects.toMatchObject({ code: RpcErrorCode.requestConflict, message: taskFolderConflict });
      // Without a grant the closed folder refuses the save as before.
      setTaskFolderGrant(undefined);
      chmodSync(inner, 0o000);
      await expect(sources.check(file.source as FileSource)).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    } finally {
      setTaskFolderGrant(undefined);
      chmodSync(inner, 0o755);
    }
  },
);

it('stops a saved trigger that watches more folders than allowed and refuses to save one over either limit', async () => {
  const wide = addCloudFolder('shared');
  for (let index = 0; index < MAX_WATCHED_DIRECTORIES; index += 1) mkdirSync(join(wide, `folder-${index}`));
  // The watched folder itself is one of the entries.
  const crowded = addCloudFolder('crowded');
  for (let index = 1; index < MAX_WATCHED_ENTRIES; index += 1) writeFileSync(join(crowded, `file-${index}.txt`), '');
  const crowdedSource: FileSource = { ...file.source as FileSource, cloudFolderId: 'crowded' };
  triggers.upsert(file);
  sources.refresh();
  expect(failed).toEqual([{ id: 'file', reason: 'watchTooLarge' }]);

  // The watched folder itself is one of the folders.
  expect(await refusal(sources.check(file.source as FileSource))).toMatchObject({
    code: RpcErrorCode.invalidParams, message: expect.stringContaining(String(MAX_WATCHED_DIRECTORIES)),
  });
  expect(await refusal(sources.check(crowdedSource))).toBeUndefined();
  writeFileSync(join(crowded, 'one-more.txt'), '');
  expect(await refusal(sources.check(crowdedSource))).toMatchObject({
    code: RpcErrorCode.invalidParams, message: expect.stringContaining(String(MAX_WATCHED_ENTRIES)),
  });
}, 60_000);
