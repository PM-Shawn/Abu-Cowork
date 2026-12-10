import { describe, expect, it } from 'vitest';
import { createLibrarySync } from './librarySync';

const a = { path: 'memory/a.md', sha256: 'a'.repeat(64), size: 20 };
const b = { path: 'skills/b/SKILL.md', sha256: 'b'.repeat(64), size: 15 };
const cursor = { time: 500, counter: 0, deviceId: 'server' };
const desktopKey = 'desktop';

describe('desktop library sync', () => {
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
