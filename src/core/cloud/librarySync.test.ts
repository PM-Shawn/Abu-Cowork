import { describe, expect, it } from 'vitest';
import { createLibrarySync } from './librarySync';
import { memoryHash, privateFilename } from '@/core/memdir/privateMemory';

const a = { path: 'memory/a.md', sha256: 'a'.repeat(64), size: 20 };
const b = { path: 'skills/b/SKILL.md', sha256: 'b'.repeat(64), size: 15 };
const cursor = { time: 500, counter: 0, deviceId: 'server' };
const desktopKey = 'desktop';

describe('desktop library sync', () => {
  const source = { ...a, path: 'projects/old/memory/a.md' };
  const copied = { ...a, path: 'projects/new/memory/a.md' };
  const copy = { from: source.path, path: copied.path, rename: false, sha256: a.sha256 };
  it('publishes an explicit user delete after reconciliation and before the first paired scan', async () => {
    const key = 'p2_--_' + 'f'.repeat(64);
    const path = 'projects/' + key + '/memory/local.md';
    const sent: unknown[] = [];
    const expected = { sha256: a.sha256, hlc: cursor };
    const sync = createLibrarySync(desktopKey, () => 999, {
      snapshot: async () => ({ files: [], transfers: [
        { detached: true, key }, { path, deleted: true, at: 900, sha256: a.sha256, expected },
      ] }),
      apply: async () => {}, upload: async () => 'unused',
      push: async changes => { sent.push(...changes); return { ok: true }; },
      pull: async () => ({ changes: [], cursor, transfers: [] }), save: () => {},
    }, { files: [{ ...a, path }], synced: [[path, expected]], pending: [], cursor, correction: 0 });
    await sync.synchronize();
    expect(sent).toEqual([expect.objectContaining({ path, deleted: true, expected })]);
  });
  it('does not manufacture a deletion version from an upload without a matching receipt', async () => {
    const sent: boolean[] = [];
    let present = true;
    const sync = createLibrarySync(desktopKey, () => 999, {
      snapshot: async () => present ? [a] : { files: [], transfers: [{ path: a.path, deleted: true, at: 1000, sha256: a.sha256 }] },
      apply: async () => {}, upload: async () => 'upload',
      push: async changes => { sent.push(...changes.map(change => change.deleted)); return { ok: true }; },
      pull: async () => ({ changes: [], cursor, transfers: [] }), save: () => {},
    }, { files: [], pending: [], cursor, correction: 0 });
    await sync.synchronize();
    present = false;
    await sync.synchronize();
    expect(sent).toEqual([false]);
  });
  it('rejects a deletion with a valid receipt but a different confirmed digest', async () => {
    const sent: unknown[] = [];
    const file = { ...a, syncHash: a.sha256 };
    const sync = createLibrarySync(desktopKey, () => 999, {
      snapshot: async () => ({ files: [], transfers: [{ path: a.path, deleted: true, at: 900, sha256: b.sha256,
        expected: { hlc: cursor, sha256: a.sha256 } }] }),
      apply: async () => {}, upload: async () => 'unused',
      push: async changes => { sent.push(...changes); return { ok: true }; },
      pull: async () => ({ changes: [], cursor, transfers: [] }), save: () => {},
    }, { files: [file], revisions: [[a.path, cursor]], pending: [], cursor, correction: 0 });
    await sync.synchronize();
    expect(sent).toEqual([]);
  });
  it.each([true, false])('excludes conflicting ownership from uploads and downloads (local owner=%s)', async owns => {
    const grant = { key: 'p2_--_' + 'f'.repeat(64), folder: 'old', owns };
    const item = { ...copied, path: copied.path.replace('/new/', '/' + grant.key + '/') };
    const received: string[] = [];
    const sent: unknown[] = [];
    const sync = createLibrarySync(desktopKey, () => 999, {
      snapshot: async () => ({ files: [item], projects: [grant], transfers: [] }),
      exchange: async () => ({ projects: [{ ...grant, owns: !owns }], confirmed: [] }),
      apply: async change => { received.push(change.path); }, upload: async () => 'unused',
      push: async changes => { sent.push(...changes); return { ok: true }; },
      pull: async () => ({ changes: [{ ...item, path: item.path + '.md', deleted: false, hlc: cursor, transferId: 'x' }],
        cursor, transfers: [] }), save: () => {},
    }, { files: [], pending: [], cursor, correction: 0 });
    await sync.synchronize();
    expect({ received, sent }).toEqual({ received: [], sent: [] });
  });
  it('requires evidence of the previous file on a rename during an offline edit', async () => {
    const sent: unknown[] = [];
    const sync = createLibrarySync(desktopKey, () => 999, {
      snapshot: async () => ({ files: [], transfers: [{ from: a.path, path: 'memory/' + privateFilename('a.md'),
        sha256: b.sha256, rename: true, edit: true, editedAt: 850 }] }),
      apply: async () => {}, upload: async () => 'unused',
      push: async changes => { sent.push(...changes); return { ok: true }; },
      pull: async () => ({ changes: [], cursor, transfers: [] }), save: () => {},
    }, { files: [a], revisions: [[a.path, cursor]], pending: [], cursor, correction: 0 });
    await sync.synchronize();
    expect(sent).toEqual([]);
  });
  it('does not rebind a stale journal entry to a later version of the same bytes', async () => {
    const sent: unknown[] = [];
    const sync = createLibrarySync(desktopKey, () => 999, {
      snapshot: async () => ({ files: [], transfers: [{ path: a.path, deleted: true, at: 900, sha256: a.sha256,
        expected: { hlc: { ...cursor, time: 10 }, sha256: a.sha256 } }] }),
      apply: async () => {}, upload: async () => 'unused',
      push: async changes => { sent.push(...changes); return { ok: true }; },
      pull: async () => ({ changes: [], cursor, transfers: [] }), save: () => {},
    }, { files: [a], revisions: [[a.path, cursor]], pending: [], cursor, correction: 0 });
    await sync.synchronize();
    expect(sent).toEqual([]);
  });
  it.each([false, true])('ignores a forged deletion without a local version (digest=%s)', async digest => {
    const sent: unknown[] = [];
    const sync = createLibrarySync(desktopKey, () => 999, {
      snapshot: async () => ({ files: [], transfers: [{ path: a.path, deleted: true, at: 900,
        ...(digest && { sha256: a.sha256, version: cursor }) }] }),
      apply: async () => {}, upload: async () => 'unused',
      push: async changes => { sent.push(...changes); return { ok: true }; },
      pull: async () => ({ changes: [], cursor, transfers: [] }), save: () => {},
    }, { files: [], pending: [], cursor, correction: 0 });
    await sync.synchronize();
    expect(sent).toEqual([]);
  });

  it.each([true, false])('keeps a reused name after a private deletion (same bytes=%s)', async identical => {
    const hidden = { ...b, path: 'memory/' + privateFilename('a.md') };
    const before = { time: 100, counter: 0, deviceId: 'other' };
    const applied: string[] = [];
    const sent: unknown[] = [];
    const sync = createLibrarySync(desktopKey, () => 300, {
      snapshot: async () => ({ files: [], transfers: [hidden, a].map(file =>
        ({ path: file.path, deleted: true as const, at: 300, sha256: file.sha256 })) }),
      apply: async change => { applied.push(change.path); }, upload: async () => 'unused',
      push: async changes => { sent.push(...changes); return { ok: true }; },
      pull: async () => ({ changes: [{ ...a, sha256: identical ? a.sha256 : b.sha256, deleted: false, transferId: 'new',
        hlc: { ...before, time: 200 } }], cursor, transfers: [] }), save: () => {},
    }, { files: [hidden], pending: [], cursor, correction: 0, revisions: [[hidden.path, before], [a.path, before]] });
    await sync.synchronize();
    expect.soft(applied).toEqual([a.path]);
    expect(sent).toEqual([expect.objectContaining({ path: hidden.path, deleted: true,
      expected: { sha256: hidden.sha256, hlc: before } })]);
  });

  it('retains an unacknowledged origin when the same file arrives in the first pull', async () => {
    const origin = { folder: 'old', filenameHash: memoryHash('a.md'), sha256: a.sha256 };
    const claims: unknown[] = [];
    let state = { files: [source], pending: [], cursor, correction: 0 } as Parameters<typeof createLibrarySync>[3];
    for (let attempt = 0; attempt < 3; attempt++) {
      const sync = createLibrarySync(desktopKey, () => 999, {
        snapshot: async offset => ({ files: [source, copied], transfers: offset ? [] : [{ ...copy, origin }] }),
        apply: async () => {}, upload: async () => 'offer',
        push: async () => ({ ok: true }),
        exchange: async (_projects, origins) => {
          claims.push(...origins);
          return { projects: [], confirmed: attempt ? origins : [] };
        },
        pull: async () => ({ changes: [{ ...copied, deleted: false, transferId: 'new', hlc: cursor }], cursor, transfers: [] }),
        save: value => { state = value; },
      }, state);
      await sync.synchronize();
    }
    expect(claims).toEqual(Array(2).fill({ path: copied.path, origin }));
  });
  it.each(['first pairing', 'already synced', 'awaiting upload'])(
    'does not publish an automatic eviction when the original survives (%s)', async stage => {
      const applied: string[] = [];
      const pushed: string[] = [];
      const local = stage === 'first pairing' ? [source] : [source, copied];
      const sync = createLibrarySync(desktopKey, () => 999, {
        snapshot: async () => ({ files: [source], transfers: stage === 'first pairing' ? [copy] : [] }),
        apply: async change => { applied.push(change.path); },
        upload: async () => { throw new Error('evicted file'); },
        push: async changes => { pushed.push(...changes.map(item => item.path)); return { ok: true }; },
        pull: async () => ({ cursor, transfers: [], changes: [
          { ...copied, sha256: b.sha256, deleted: false, transferId: 'edit', hlc: { ...cursor, time: 200 } },
        ] }),
        save: () => {},
      }, { files: local, pending: stage === 'awaiting upload'
        ? [{ ...copied, deleted: false, hlc: { ...cursor, deviceId: desktopKey } }] : [], cursor: null, correction: 0 });
      await sync.synchronize();
      expect({ applied, pushed }).toEqual({ applied: [copied.path], pushed: [] });
    });

  it('inherits the pending time of a rename even when the copy appears in a later scan', async () => {
    const renamed = { ...source, path: 'projects/old/memory/private_' + 'a'.repeat(32) + '.md' };
    const next = { ...renamed, path: renamed.path.replace('/old/', '/new/') };
    const transfers = [{ from: source.path, path: renamed.path, rename: true, sha256: renamed.sha256 }];
    const files = [renamed];
    const pushed: unknown[] = [];
    const hlc = { time: 300, counter: 2, deviceId: desktopKey };
    const sync = createLibrarySync(desktopKey, () => 999, {
      snapshot: async offset => ({ files, transfers: transfers.slice(offset) }),
      apply: async () => {},
      upload: async () => 'offer',
      push: async changes => { pushed.push(...changes); return { ok: true }; },
      pull: async () => ({ cursor, transfers: [], changes: [] }),
      save: () => {},
    }, { files: [source], pending: [{ ...source, hlc, deleted: false }], cursor: null, correction: 0 });
    await sync.capture();
    files.push(next);
    transfers.push({ from: renamed.path, path: next.path, rename: false, sha256: next.sha256 });
    await sync.synchronize();
    expect(pushed).toContainEqual(expect.objectContaining({ path: next.path, hlc, deleted: false }));
  });
  it('preserves malformed bytes while syncing the remaining library', async () => {
    const raw = new Uint8Array([255]);
    const files: string[] = [];
    const sync = createLibrarySync(desktopKey, () => 600, {
      snapshot: async () => [],
      download: async () => raw,
      apply: async (change, _header, _before, bytes) => {
        if (change.path === a.path) expect(bytes).toEqual(raw);
        files.push(change.path);
      },
      pull: async () => ({ cursor, transfers: [], changes: [
        { ...a, size: 1, sha256: 'a8100ae6aa1940d0b663bb31cd466142ebbdbd5187131b92d93818987832eb89', transferId: 'a', deleted: false, hlc: cursor },
        { ...b, transferId: 'b', deleted: false, hlc: cursor },
      ] }),
      upload: async () => { throw new Error('unexpected upload'); },
      push: async () => { throw new Error('unexpected upload'); },
      save: () => {},
    }, { files: [], pending: [], cursor: null, correction: 0 });
    await sync.synchronize();
    expect(files.sort()).toEqual([a.path, b.path]);
  });
  it('rechecks a previously observed remote deletion when a copy appears after the cursor', async () => {
    const sync = createLibrarySync(desktopKey, () => 999, {
      snapshot: async () => ({ files: [source, copied], transfers: [copy] }),
      apply: async change => { expect(change.deleted).toBe(true); },
      upload: async () => { throw new Error('stale copy'); },
      push: async () => { throw new Error('stale copy'); },
      pull: async since => ({ cursor, transfers: [], changes: since ? [] : [{ path: copied.path, deleted: true, hlc: cursor }] }),
      save: () => {},
    }, { files: [source], pending: [], cursor, correction: 0, revisions: [[copied.path, cursor]] });
    await sync.synchronize();
  });

  it('does not turn a historical transfer absent at pairing into a new deletion', async () => {
    const sync = createLibrarySync(desktopKey, () => 999, {
      snapshot: async () => ({ files: [], transfers: [copy] }),
      apply: async () => {},
      upload: async () => { throw new Error('missing file'); },
      push: async () => { throw new Error('spurious deletion'); },
      pull: async () => ({ cursor, transfers: [], changes: [] }),
      save: () => {},
    }, { files: [], pending: [], cursor: null, correction: 0 });
    await sync.synchronize();
  });

  it.each(['write rejected', 'older canonical tombstone', 'newer local edit', 'restored server'])(
    'retains private data when processing a legacy download (%s)', async mode => {
      const raw = '---\nname: Note\nprivate: true\ncreated: 42\n---\n\nsecret';
      const path = 'memory/' + privateFilename('a.md', '42');
      const bytes = new TextEncoder().encode(raw);
      const change = { ...a, deleted: false as const, transferId: 'legacy', size: bytes.length, sha256: memoryHash(raw), hlc: cursor };
      const local = mode === 'newer local edit';
      const files = new Set([a.path]);
      const sync = createLibrarySync(desktopKey, () => 800, {
        snapshot: async () => [a],
        download: async () => bytes,
        apply: async item => {
          if (item.path === path && mode === 'write rejected') return false;
          if (item.deleted) files.delete(item.path);
          else files.add(item.path);
        },
        upload: async () => 'new',
        push: async () => ({ ok: true }),
        pull: async () => ({ cursor, transfers: [], changes: mode === 'older canonical tombstone'
          ? [change, { path, deleted: true, hlc: { ...cursor, time: 490 } }] : [change] }),
        save: () => {},
      }, { files: [a], pending: local ? [{ ...a, deleted: false, hlc: { ...cursor, time: 600, deviceId: desktopKey } }] : [],
        cursor, correction: 0, dataEpoch: 'old', revisions: mode === 'restored server' ? [[path, { ...cursor, time: 550 }]] : [] });
      await sync.synchronize(undefined, mode === 'restored server' ? 'new' : 'old');
      expect([...files]).toEqual(local || mode === 'write rejected' ? [a.path] : [path]);
    });
  it.each([true, false])('does not overwrite the first computer’s edit or deletion (deleted=%s)', async deleted => {
    const applied: string[] = [];
    const remote = { ...copied, sha256: b.sha256, transferId: 'offer', hlc: cursor };
    const sync = createLibrarySync(desktopKey, () => 999, {
      snapshot: async () => ({ files: [source, copied], transfers: [copy] }),
      apply: async change => { applied.push(change.path); },
      upload: async () => { throw new Error('stale copy'); },
      push: async () => { throw new Error('stale copy'); },
      pull: async () => ({ cursor, transfers: [], changes: [deleted ? { path: copied.path, deleted, hlc: cursor } : { ...remote, deleted }] }),
      save: () => {},
    }, { files: [source], pending: [], cursor: null, correction: 0 });
    await sync.synchronize(1000);
    expect(applied).toEqual([copied.path]);
  });

  it.each([0, 550])('inherits pending time %i across a private rename and two sibling copies', async time => {
    const path = 'projects/old/memory/private_' + 'a'.repeat(32) + '.md';
    const file = { ...a, path, sha256: b.sha256 };
    const files = [file, ...['c1','c2'].map(key => ({ ...file, path: path.replace('/old/', '/' + key + '/') }))];
    const transfers = files.map((target, i) => ({ from: i ? path : source.path, path: target.path, sha256: target.sha256,
      fromSha256: i ? file.sha256 : source.sha256, rename: !i }));
    const pushed: unknown[] = [];
    const hlc = { time, counter: time ? 2 : 0, deviceId: desktopKey };
    const sync = createLibrarySync(desktopKey, () => 999, {
      snapshot: async offset => ({ files, transfers: transfers.slice(offset) }),
      apply: async () => { throw new Error('unexpected overwrite'); },
      upload: async () => 'offer',
      push: async changes => { pushed.push(...changes); return { ok: true }; },
      pull: async () => ({ cursor, transfers: [], changes: [] }),
      save: () => {},
    }, { files: [source], synced: [[source.path, { sha256: source.sha256, hlc }]],
      pending: time ? [{ ...source, hlc, deleted: false }] : [], cursor: null, correction: 0 });
    await sync.capture();
    await sync.synchronize(999);
    await sync.synchronize();
    expect(pushed).toHaveLength(4);
    expect(pushed).toEqual(expect.arrayContaining([
      ...files.map(item => expect.objectContaining({ path: item.path, hlc, deleted: false })),
      expect.objectContaining({ path: source.path, deleted: true, hlc: { ...hlc, counter: hlc.counter + 1 } }),
    ]));
  });
  it.each(['older deletion', 'newer deletion', 'newer edit', 'fresh'])('renames downloaded private entries before checking the target (%s)', async mode => {
    const legacy = 'user_salary_73000.md';
    const target = 'memory/' + privateFilename(legacy, '42');
    const raw = '---\nname: 73000\ndescription: 73000\ncreated: 42\nprivate: YES\n---\n\n73000';
    const bytes = new TextEncoder().encode(raw);
    const local = { ...a, path: target };
    const applied: string[] = [];
    const pushed: unknown[] = [];
    const saved = mode === 'newer edit' ? [local] : [];
    const change = { path: 'memory/' + legacy, deleted: false as const, transferId: 'offer',
      size: bytes.length, sha256: memoryHash(raw), hlc: cursor };
    const sync = createLibrarySync(desktopKey, () => 888, {
      snapshot: async () => saved,
      apply: async (item, _transfer, _expected, data) => {
        applied.push(item.path);
        expect(new TextDecoder().decode(data).split('---')[1]).not.toContain('73000');
      },
      download: async () => bytes,
      upload: async () => 'new',
      push: async changes => { pushed.push(...changes); return { ok: true }; },
      pull: async () => ({ cursor, transfers: [], changes: [change] }),
      save: () => {},
    }, { files: saved, pending: [], cursor: null, correction: 0,
      revisions: mode === 'fresh' ? [] : [[target, { ...cursor, time: mode === 'older deletion' ? 400 : 600 }]] });
    await sync.synchronize();
    expect(applied).toEqual(mode.startsWith('newer') ? [] : [target]);
    expect(pushed).toContainEqual(expect.objectContaining({ path: change.path, deleted: true,
      hlc: { time: 500, counter: 1, deviceId: desktopKey } }));
  });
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
