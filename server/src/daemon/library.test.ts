import { mkdirSync, readFileSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEventLog } from '../link/events';
import { TransferRegistry } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import { createLibrary } from './library';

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
