import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { readTextFile } from '@tauri-apps/plugin-fs';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import { runtimeHostContext } from '../../../sidecar/src/runtimeHostContext';
import { workerMemoryTools, withMemoryLock } from '../worker/hosts/workerMemory';
import type { DaemonParams } from '../worker/daemonChannel';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEventLog } from '../link/events';
import { TransferRegistry } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import { createLibrary } from './library';

vi.mock('@/core/memdir/paths', () => import('../../../sidecar/src/shims/memdirPaths'));
vi.mock('@/core/memdir/scan', () => import('../../../sidecar/src/shims/memdirScan'));

describe('server library', () => {
  let fixture: ReturnType<typeof testStore>;
  let library: ReturnType<typeof createLibrary>;
  let events: ReturnType<typeof createEventLog>;

  beforeEach(() => {
    fixture = testStore();
    events = createEventLog(fixture.store);
    library = createLibrary(fixture.store, new TransferRegistry(fixture.clock), (...args) => events.publishEvent(...args));
  });
  afterEach(() => fixture.dispose());

  it.each(['edit', 'delete'])('keeps a desktop %s arriving between a memory read and its access update', async change => {
    vi.useFakeTimers({ toFake: ['Date'], now: fixture.clock() });
    const { store } = fixture;
    const home = join(store.dataDir, 'home');
    const path = 'memory/note.md';
    const target = join(home, '.abu', path);
    const note = '---\nname: note\ncreated: 1\nupdated: 1\naccessCount: 0\n---\n';
    writeMemory('note.md');
    writeFileSync(target, note + 'old');
    const transfers = new TransferRegistry(fixture.clock);
    library = createLibrary(store, transfers, events.publishEvent);
    library.scan();
    const staged = join(store.dataDir, 'incoming');
    const content = note + 'new';
    writeFileSync(staged, content);
    vi.spyOn(transfers, 'confirmedUpload').mockReturnValue(staged);
    const deviceId = 'desktop';
    const hlc = { deviceId, time: fixture.clock() + 1, counter: 0 };
    const apply = () => library.apply(deviceId, change === 'delete' ? { path, hlc, deleted: true } : {
      path, hlc, deleted: false, transferId: 'incoming', size: Buffer.byteLength(content),
      sha256: createHash('sha256').update(content).digest('hex'),
    });
    let applied: ReturnType<typeof apply> | undefined;
    vi.mocked(readTextFile).mockImplementation(async file => {
      const raw = readFileSync(file, 'utf8');
      applied ??= apply();
      return raw;
    });
    const host = { memoryProjectKey: null, directories: { homeDir: home, appDataDir: store.dataDir } } as unknown as RuntimeHost;
    const tools = workerMemoryTools({ request: async (method: string, params: unknown) => {
      if (method !== 'memory.commit') throw new Error('Unexpected request');
      return library.commitMemory(null, params as DaemonParams<'memory.commit'>) as never;
    } });
    try {
      const read = tools.find(tool => tool.name === 'read_memory')!;
      const result = await runtimeHostContext.run(host, () => read.execute({ filename: 'note.md' }));
      expect(applied).toEqual({ status: 'applied' });
      if (change === 'delete') expect(existsSync(target)).toBe(false);
      else {
        expect(readFileSync(target, 'utf8')).toContain('new');
        expect(readFileSync(target, 'utf8')).toContain('accessCount: 1');
        expect(result).toContain('new');
      }
    } finally {
      vi.mocked(readTextFile).mockReset();
      vi.useRealTimers();
    }
  });

  it('returns a memory whose access count keeps conflicting', async () => {
    const home = join(fixture.store.dataDir, 'home');
    writeMemory('note.md');
    writeFileSync(join(home, '.abu/memory/note.md'), '---\nname: note\naccessCount: 0\n---\nBODY_MARKER');
    vi.mocked(readTextFile).mockImplementation(async file => readFileSync(file, 'utf8'));
    let commits = 0;
    const tools = workerMemoryTools({ request: async () => { commits++; return { committed: false } as never; } });
    const host = { memoryProjectKey: null, directories: { homeDir: home, appDataDir: fixture.store.dataDir } } as unknown as RuntimeHost;
    try {
      const read = tools.find(tool => tool.name === 'read_memory')!;
      expect(await runtimeHostContext.run(host, () => read.execute({ filename: 'note.md' }))).toContain('BODY_MARKER');
      expect(commits).toBe(3);
    } finally { vi.mocked(readTextFile).mockReset(); }
  });

  it('commits while the worker holds its lock and registers edits made since the scan', async () => {
    const path = 'memory/note.md';
    const content = '---\nname: note\n---\nbody';
    const folder = join(fixture.store.dataDir, 'home/.abu/memory');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, '.abu-sync-temp.md'), content);
    library.scan();
    const commit = (sha256: string | null) => library.commitMemory(null, { changes: [{ path, content, sha256 }] });
    await withMemoryLock(fixture.store.dataDir, async () => {
      expect(commit(null)).toEqual({ committed: true });
    });
    const sha = createHash('sha256').update(content).digest('hex');
    expect(readFileSync(join(folder, 'MEMORY.md'), 'utf8')).toContain('note.md');
    expect(readFileSync(join(folder, 'MEMORY.md'), 'utf8')).not.toContain('.abu-sync-');
    expect(library.pull('desk', null).changes).toMatchObject([{ path, sha256: sha }]);
    writeFileSync(join(folder, 'note.md'), 'external');
    expect(commit(sha)).toEqual({ committed: false });
    expect(library.pull('desk', null).changes).toMatchObject([{ path, sha256: createHash('sha256').update('external').digest('hex') }]);
    unlinkSync(join(folder, 'note.md'));
    expect(commit(sha)).toEqual({ committed: false });
    expect(library.pull('desk', null).changes).toMatchObject([{ path, deleted: true }]);
    for (const invalid of ['projects/other/memory/note.md', 'memory/MEMORY.md', 'memory/../memory/note.md']) {
      expect(() => library.commitMemory('demo', { changes: [{ path: invalid, content, sha256: null }] })).toThrow();
    }
    symlinkSync(join(folder, 'MEMORY.md'), join(folder, 'note.md'));
    expect(() => commit(null)).toThrow();
  });

  it('refuses linked parents, linked indexes and oversized existing memory files', () => {
    const root = join(fixture.store.dataDir, 'home/.abu');
    const path = 'projects/demo/memory/note.md';
    const commit = () => library.commitMemory('demo', { changes: [{ path, content: 'new', sha256: null }] });
    mkdirSync(join(root, 'projects'));
    symlinkSync(root, join(root, 'projects/demo'));
    expect(commit).toThrow('Invalid memory path');
    unlinkSync(join(root, 'projects/demo'));
    const folder = join(root, 'projects/demo/memory');
    mkdirSync(folder, { recursive: true });
    symlinkSync(join(root, 'missing'), join(folder, 'MEMORY.md'));
    expect(commit).toThrow('Invalid memory path');
    expect(existsSync(join(root, path))).toBe(false);
    unlinkSync(join(folder, 'MEMORY.md'));
    writeFileSync(join(root, path), '');
    truncateSync(join(root, path), 512 * 1024 ** 2 + 1);
    expect(commit).toThrow('Memory file is too large');
  });

  function writeMemory(name: string) {
    const root = join(fixture.store.dataDir, 'home', '.abu', 'memory');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, name), 'A memory written by the cloud worker.');
  }

  it('syncs creation, revision and deletion of worker notes without staging files', () => {
    const dir = join(fixture.store.dataDir, 'home', '.abu', 'projects', 'cloud_folder_42', 'memory');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.abu-sync-note'), 'pending');
    const note = join(dir, 'note.md');
    for (const content of ['first', 'second revision', null]) {
      fixture.clock.advance(10);
      if (content === null) unlinkSync(note);
      else writeFileSync(note, content);
      library.scan();
      expect(library.pull('desktop-a', null).changes).toMatchObject([
        { path: 'projects/cloud_folder_42/memory/note.md', deleted: content === null },
      ]);
    }
  });

  it('keeps offline library changes available through pull without replaying notifications', () => {
    const since = events.currentSeq();
    writeMemory('travel.md');
    library.scan();
    expect(library.pull('desktop-a', null).changes.map(change => change.path)).toEqual(['memory/travel.md']);
    expect(events.since(since).map(event => event.type)).not.toContain('library.changed');
  });

  it('rejects an offer above the desktop download limit', () => {
    expect(() => library.offer('desktop-a', {
      path: 'memory/travel.md', size: 512 * 1024 ** 2 + 1, sha256: 'a'.repeat(64),
    })).toThrow();
  });

  it('keeps an oversized server file out of the list of downloads', () => {
    writeMemory('large.md');
    writeMemory('small.md');
    truncateSync(join(fixture.store.dataDir, 'home', '.abu', 'memory', 'large.md'), 512 * 1024 ** 2 + 1);
    library.scan();
    expect(library.pull('desktop', null).changes.map(change => change.path)).toEqual(['memory/small.md']);
  });

  it('publishes a cloud memory change and an online desktop pulls the corresponding file', async () => {
    const observed: unknown[] = [];
    const transfers = new TransferRegistry(fixture.clock);
    library = createLibrary(fixture.store, transfers, (...args) => events.publishEvent(...args));
    let transferId: string | undefined;
    events.listen((event) => {
      observed.push(event);
      const pulled = library.pull('desktop-a', null);
      transferId = pulled.transfers[0]?.transferId;
      observed.push(pulled);
    });
    writeMemory('preferences.md');
    writeMemory('MEMORY.md');
    library.scan();
    expect(observed).toMatchObject([
      { type: 'library.changed', payload: { cursor: { time: fixture.clock() } } },
      { changes: [{ path: 'memory/preferences.md', deleted: false }] },
    ]);
    const streamEnded = new Error('Test download complete');
    const chunks: Uint8Array[] = [];
    let first = true;
    let header: Buffer | null = Buffer.from(JSON.stringify({ transferId, kind: 'download', offset: 0 }) + '\n');
    await expect(transfers.serve({
      async acceptBi() {
        if (!first) throw streamEnded;
        first = false;
        return {
          async read() { const bytes = header; header = null; return bytes; },
          async write(bytes) { chunks.push(Uint8Array.from(bytes)); },
          async finish() {},
        };
      },
      close() { throw new Error('Unexpected connection close'); },
    }, 'desktop-a', () => {})).rejects.toBe(streamEnded);
    expect(Buffer.concat(chunks).toString()).toBe('A memory written by the cloud worker.');
  });

  it('rejects an unconfirmed transfer in both migration and library updates', () => {
    const file = { path: 'memory/preferences.md', sha256: 'a'.repeat(64), size: 12 };
    const transferId = library.offer('desktop-a', file).transferId;
    expect(library.apply('desktop-a', { ...file, transferId })).toEqual({ status: 'failed', reason: 'unconfirmedUpload' });
    const hlc = { time: fixture.clock(), counter: 0, deviceId: 'desktop-a' };
    expect(library.apply('desktop-a', { ...file, transferId, deleted: false, hlc })).toEqual({
      status: 'failed', reason: 'unconfirmedUpload',
    });
    expect(library.pull('desktop-a', null).changes).toEqual([]);
  });

  it('keeps later file changes and returns offline tombstones after the last server cursor', () => {
    writeMemory('preferences.md');
    library.scan();
    const before = library.pull('desktop-a', null);
    const latest = before.changes[0].hlc;
    const path = 'memory/preferences.md';
    expect(library.apply('desktop-a', { path, deleted: true, hlc: { ...latest, deviceId: 'desktop-a', time: latest.time - 1 } })).toEqual({
      status: 'unchanged',
    });
    expect(readFileSync(join(fixture.store.dataDir, 'home', '.abu', path), 'utf8')).toContain('cloud worker');
    expect(library.apply('desktop-a', { path, deleted: true, hlc: { ...latest, deviceId: 'desktop-a', counter: latest.counter + 1 } })).toEqual({
      status: 'applied',
    });
    expect(library.pull('desktop-b', before.cursor).changes).toMatchObject([{ path, deleted: true }]);
  });

  it('fails a change stamped more than an hour after the server time and keeps the file', () => {
    writeMemory('preferences.md');
    library.scan();
    const path = 'memory/preferences.md';
    const now = fixture.clock();
    const result = library.apply('desktop-a', { path, deleted: true, hlc: { time: now + 60 * 60 * 1000 + 1, counter: 0, deviceId: 'desktop-a' } });
    expect(result).toEqual({ status: 'failed', reason: expect.stringMatching(/^clockAhead: /) });
    expect(readFileSync(join(fixture.store.dataDir, 'home', '.abu', path), 'utf8')).toContain('cloud worker');
    expect(library.apply('desktop-a', { path, deleted: true, hlc: { time: now + 60 * 60 * 1000, counter: 0, deviceId: 'desktop-a' } }))
      .toEqual({ status: 'applied' });
  });
});
