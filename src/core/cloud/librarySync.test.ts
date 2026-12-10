import { describe, expect, it } from 'vitest';
import { createLibrarySync } from './librarySync';

const a = { path: 'memory/a.md', sha256: 'a'.repeat(64), size: 20 };
const b = { path: 'skills/b/SKILL.md', sha256: 'b'.repeat(64), size: 15 };
const cursor = { time: 500, counter: 0, deviceId: 'server' };
const desktopKey = 'desktop';

describe('desktop library sync', () => {
  it.each([
    { skew: 300_000, edited: 490, survives: false },
    { skew: 0, edited: 510, survives: true },
  ])('orders an offline edit at $edited against a deletion at 500 with skew $skew', async ({ skew, edited, survives }) => {
    let time = edited + skew;
    let files = [a];
    const pushed: number[] = [];
    const sync = createLibrarySync(desktopKey, () => time, {
      snapshot: async () => files,
      apply: async () => { files = []; },
      upload: async () => 'transfer',
      push: async changes => { pushed.push(...changes.map(change => change.hlc.time)); return { ok: true }; },
      pull: async () => ({ cursor, transfers: [], changes: [{ path: a.path, deleted: true, hlc: cursor }] }),
      save: () => {},
    }, { files: [], pending: [], cursor: null, correction: 0 });
    await sync.capture();
    time = 600 + skew;
    await sync.synchronize(600);
    expect({ files, pushed }).toEqual(survives ? { files: [a], pushed: [edited] } : { files: [], pushed: [] });
  });

  it('removes an unchanged local copy missing from a restored server', async () => {
    let files = [a];
    const sync = createLibrarySync(desktopKey, () => 501, {
      snapshot: async () => files,
      apply: async change => { expect(change.deleted).toBe(true); files = []; },
      upload: async () => { throw new Error('Unexpected upload'); },
      push: async () => { throw new Error('Unexpected push'); },
      pull: async since => { expect(since).toBeNull(); return { cursor: null, transfers: [], changes: [] }; },
      save: () => {},
    }, { files, pending: [], cursor, correction: 0, dataEpoch: 'before' });
    await sync.synchronize(501, 'restored');
    expect(files).toEqual([]);
  });

  it('pulls first after reconnecting, then pushes offline edits in HLC order', async () => {
    let time = 500;
    let files = [a];
    const calls: string[] = [];
    const sync = createLibrarySync(desktopKey, () => time, {
      snapshot: async () => files,
      apply: async () => {},
      upload: async file => file.path,
      pull: async since => {
        calls.push(since ? 'pull:incremental' : 'pull:all');
        return { changes: [], cursor, transfers: [] };
      },
      push: async changes => { calls.push(...changes.map(change => change.path)); return { ok: true }; },
      save: () => {},
    }, { files: [], pending: [], cursor: null, correction: 0 });
    await sync.capture();
    time += 30;
    files = [a, b];
    await sync.capture();
    await sync.synchronize(time);
    expect(calls).toEqual(['pull:all', a.path, b.path]);
  });

  it('applies a library event pull through the file boundary and regenerates the memory index', async () => {
    const calls: string[] = [];
    let files: typeof a[] = [];
    const sync = createLibrarySync(desktopKey, () => 501, {
      snapshot: async () => files,
      apply: async change => { calls.push(change.path); files = [a]; },
      rebuildMemoryIndex: async path => { calls.push(path); },
      upload: async file => file.path,
      pull: async () => ({
        changes: [{ ...a, deleted: false, hlc: cursor, transferId: 'download' }],
        cursor, transfers: [{ kind: 'download', offset: 0, transferId: 'download' }],
      }),
      push: async () => { throw new Error('Server changes must not echo back'); },
      save: () => {},
    }, { files: [], pending: [], cursor: null, correction: 0 });
    await sync.synchronize(501);
    expect(calls).toEqual(['memory/a.md', 'memory']);
  });

  it('does not overwrite a desktop file edited during a pull', async () => {
    const later = { ...a, sha256: 'c'.repeat(64) };
    let files = [a];
    const calls: string[] = [];
    const sync = createLibrarySync(desktopKey, () => 600, {
      snapshot: async () => files,
      apply: async () => { files = [later]; return false; },
      upload: async file => { calls.push(file.sha256); return 'upload'; },
      pull: async () => ({
        changes: [{ ...b, path: a.path, deleted: false, hlc: cursor, transferId: 'download' }],
        cursor, transfers: [{ kind: 'download', offset: 0, transferId: 'download' }],
      }),
      push: async () => ({ ok: true }),
      save: () => {},
    }, { files, pending: [], cursor: null, correction: 0 });
    await sync.synchronize();
    await sync.synchronize();
    expect(calls).toEqual([later.sha256]);
  });
});
