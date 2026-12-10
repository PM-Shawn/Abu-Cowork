import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Trigger } from '@/types/trigger';
import { openStore, type Store } from '../store/store';
import { SqliteTriggers } from './stores';
import { TriggerSources } from './triggers';

const start = 1_800_000_000_000;
let dataDir: string;
let store: Store;
let triggers: SqliteTriggers;
let sources: TriggerSources;
let published: { id: string; payload: unknown }[];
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
  onEvent = () => {};
  sources = new TriggerSources(store, triggers, (id, payload) => { published.push({ id, payload }); onEvent(); });
});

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
