import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createLibraryWatcher } from '../../../electron/cloud/libraryWatcher.cjs';
import { manualClock, testDir } from '../../../server/src/testing/fixtures';
import { createLibrarySync, newLibraryState } from './librarySync';

it.each([
  { skew: 300_000, edit: 490, survives: false },
  { skew: 0, edit: 510, survives: true },
])('reopens queued edits after a restore with a clock difference of $skew', async ({ skew, edit, survives }) => {
  const dir = testDir();
  try {
    const watcher = createLibraryWatcher(dir.path);
    const memory = join(dir.path, 'memory');
    const path = 'memory/note.md';
    mkdirSync(memory);
    writeFileSync(join(dir.path, path), 'original');
    writeFileSync(join(memory, 'old.md'), 'missing after restore');
    const cursor = { time: 500, counter: 0, deviceId: 'other' };
    let disk = JSON.stringify({ ...newLibraryState(watcher.snapshot()), dataEpoch: 'before', cursor });
    const now = manualClock(edit + skew);
    const uploads: number[] = [];
    function open() {
      return createLibrarySync('desktop', now, {
        snapshot: async () => watcher.snapshot(),
        apply: async (change, _transfer, expected) => watcher.apply(change.path, null, null, expected),
        pull: async since => {
          expect(since).toBeNull();
          return { changes: [{ deleted: true, path, hlc: cursor }], cursor, transfers: [] };
        },
        upload: async () => 'offer',
        push: async changes => { uploads.push(...changes.map(change => change.hlc.time)); return { ok: true }; },
        save: state => { disk = JSON.stringify(state); },
      }, JSON.parse(disk));
    }
    writeFileSync(join(dir.path, path), 'offline edit');
    await open().capture();
    expect(JSON.parse(disk).pending).toMatchObject([{ editedAt: edit + skew, clockOffset: 0 }]);
    now.advance(600 - edit);
    await open().synchronize(600, 'restored');
    expect(existsSync(join(dir.path, path))).toBe(survives);
    expect(existsSync(join(memory, 'old.md'))).toBe(false);
    expect(uploads).toEqual(survives ? [edit] : []);
  } finally {
    dir.remove();
  }
});
