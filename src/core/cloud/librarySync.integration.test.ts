import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { createLibraryTransfers, createLibraryWatcher } from '../../../electron/cloud/libraryWatcher.cjs';
import { createProjectHost } from '../../../electron/projectHost.cjs';
import { manualClock, testDir, testStore } from '../../../server/src/testing/fixtures';
import { createLibrary } from '../../../server/src/daemon/library';
import { TransferRegistry } from '../../../server/src/link/transfers';
import { projectKey } from '../memdir/projectKey';
import { sanitizePath } from '../memdir/legacyProjectKey';
import { memoryIdentity, memoryHash, privateFilename } from '../memdir/privateMemory';
import { createLibrarySync, newLibraryState } from './librarySync';
import type { LibraryTransfer } from './librarySync';

it.each(['missing originals', 'missing folder', 'edited originals', 'same server files', 'different server files'] as const)(
  'synchronizes a released project twice with %s', async scenario => {
    const fixture = testStore();
    try {
      const { store, clock } = fixture;
      const transfers = new TransferRegistry(clock);
      const library = createLibrary(store, transfers, () => 0);
      await library.start();
      const workspace = '/work/工资';
      const folder = sanitizePath(workspace);
      const key = projectKey(workspace);
      const source = 'projects/' + folder + '/';
      const project = 'projects/' + key + '/';
      library.exchange([{ key: projectKey('/work/合同'), folder, owns: true }, { key, folder, owns: false }], []);
      const root = join(store.dataDir, 'second/.abu');
      const remote = join(store.dataDir, 'home/.abu');
      const entries = [
        ['memory/note.md', '---\nname: note\n---\n\nsaved'],
        ['skills/sample/SKILL.md', 'sample'],
        ['skills/sample/scripts/run', 'script'],
      ] as const;
      const serverFiles = scenario === 'same server files' || scenario === 'different server files';
      const suffix = scenario === 'different server files' ? ' server edit' : '';
      for (const [path, value] of entries) {
        mkdirSync(dirname(join(root, source + path)), { recursive: true });
        writeFileSync(join(root, source + path), value);
        if (serverFiles) {
          mkdirSync(dirname(join(remote, project + path)), { recursive: true });
          writeFileSync(join(remote, project + path), value + suffix);
        }
      }
      const watcher = createLibraryWatcher(root);
      const journal = createLibraryTransfers(root);
      const host = createProjectHost({ home: dirname(root), onCopies: journal.record, now: clock });
      await host.start([workspace]);
      if (scenario === 'missing originals') {
        rmSync(join(root, source + entries[0][0]));
        rmSync(join(root, source + 'skills/sample'), { recursive: true });
      } else if (scenario === 'missing folder') {
        rmSync(join(root, source), { recursive: true });
      } else if (scenario === 'edited originals') {
        for (const [path, value] of entries) writeFileSync(join(root, source + path), value + ' legacy edit');
      }
      const state = newLibraryState([]);
      if (serverFiles) {
        library.scan();
        state.cursor = library.pull('second', null).cursor;
        expect(state.cursor).not.toBeNull();
        // The previous scan already consumed the copy events. Only detaching can reset this cursor.
        state.files = watcher.snapshot();
        state.transferred = journal.since(0).length;
      }
      let serial = 0;
      const applied: string[] = [];
      const sent: string[] = [];
      const sync = createLibrarySync('second', clock, {
        snapshot: async offset => ({ files: watcher.snapshot(), transfers: journal.since(offset), projects: await host.projectAssignments() }),
        exchange: async (projects, origins) => library.exchange(projects, origins),
        assignments: (projects, folders) => host.acceptAssignments(projects, folders),
        apply: async (change, _header, expected) => {
          if (change.deleted) throw new Error('Unexpected remote deletion');
          applied.push(change.path);
          return watcher.apply(change.path, readFileSync(join(remote, change.path)), change.sha256, expected);
        },
        upload: async file => {
          const id = 'file-' + ++serial;
          writeFileSync(join(store.dataDir, id), readFileSync(join(root, file.path)));
          transfers.offerFinishedUpload('second', id, store.dataDir, file);
          return id;
        },
        pull: async since => {
          if (serverFiles && !applied.length) {
            expect(since).toBeNull();
            for (const [path] of entries) expect(existsSync(join(root, project + path))).toBe(false);
          }
          return library.pull('second', since);
        },
        push: async changes => {
          for (const change of changes) {
            expect(change.deleted).toBe(false);
            sent.push(change.path);
            expect(library.apply('second', change).status).not.toBe('failed');
          }
          return { ok: true, versions: library.versions(changes) };
        },
        save: next => Object.assign(state, next),
      }, state);
      const paths = entries.map(([path]) => project + path).sort();
      for (let i = 0; i < 2; i++) {
        await sync.synchronize();
        await host.prepare(workspace);
        for (const base of [root, remote]) {
          for (const [path, value] of entries) expect(readFileSync(join(base, project + path), 'utf8')).toBe(value + suffix);
        }
        expect(applied.slice().sort()).toEqual(serverFiles ? paths : []);
        expect(sent.filter(path => path.startsWith(project)).sort()).toEqual(serverFiles ? [] : paths);
        expect(journal.since(0).some((item: LibraryTransfer) => item.deleted)).toBe(false);
        expect(state.origins).toEqual([]);
        expect(library.pull('second', null).changes.some(change => change.deleted)).toBe(false);
      }
    } finally {
      fixture.dispose();
    }
  },
);

it('reconciles opposite offline assignments in one sync without publishing removals or stale origins', async () => {
  const fixture = testStore();
  try {
    const { store, clock } = fixture;
    const transfers = new TransferRegistry(clock);
    const library = createLibrary(store, transfers, () => 0);
    await library.start();
    const a = '/work/合同';
    const b = '/work/工资';
    const folder = sanitizePath(a);
    const source = 'projects/' + folder + '/';
    const granted = 'projects/' + projectKey(a) + '/';
    const released = 'projects/' + projectKey(b) + '/';
    library.exchange([{ key: projectKey(a), folder, owns: true }, { key: projectKey(b), folder, owns: false }], []);
    const root = join(store.dataDir, 'second/.abu');
    const remote = join(store.dataDir, 'home/.abu');
    const note = 'memory/note.md';
    const edit = 'memory/edited.md';
    const skill = 'skills/sample/SKILL.md';
    const raw = '---\nname: note\n---\n\noriginal';
    function put(path: string, data: string) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), data);
    }
    put(source + note, raw);
    put(source + edit, raw);
    put(source + skill, 'sample');
    put(source + 'skills/changed/SKILL.md', 'changed skill');
    put(source + 'skills/changed/scripts/run', 'run');
    const watcher = createLibraryWatcher(root);
    const journal = createLibraryTransfers(root);
    const host = createProjectHost({ home: dirname(root), onCopies: journal.record, now: clock });
    await host.start([]);
    await host.prepare(b);
    await host.prepare(a);
    const state = newLibraryState(watcher.snapshot().filter(file => file.path === released + skill));
    state.revisions = [[released + skill, { time: 1, counter: 0, deviceId: 'second' }]];
    put(released + edit, raw + ' edited');
    put(released + 'skills/changed/scripts/run', 'local script');
    put(released + 'memory/new.md', raw + ' added');
    put(granted + note, raw + ' local');
    let serial = 0;
    const sync = createLibrarySync('second', clock, {
      snapshot: async offset => ({ files: watcher.snapshot(), transfers: journal.since(offset), projects: await host.projectAssignments() }),
      exchange: async (projects, origins) => library.exchange(projects, origins),
      assignments: (projects, folders) => host.acceptAssignments(projects, folders),
      apply: async (change, _header, expected) => watcher.apply(change.path, change.deleted ? null : readFileSync(join(remote, change.path)),
        change.deleted ? null : change.sha256, expected),
      upload: async file => {
        const id = 'file-' + ++serial;
        writeFileSync(join(store.dataDir, id), readFileSync(join(root, file.path)));
        transfers.offerFinishedUpload('second', id, store.dataDir, file);
        return id;
      },
      pull: async since => library.pull('second', since),
      push: async changes => {
        for (const change of changes) {
          expect(change.deleted).toBe(false);
          expect(library.apply('second', change).status).not.toBe('failed');
        }
        return { ok: true, versions: library.versions(changes) };
      },
      save: next => Object.assign(state, next),
    }, state);
    for (let i = 0; i < 2; i++) {
      await sync.synchronize();
      await host.prepare(a);
      await host.prepare(b);
      for (const base of [root, remote]) {
        expect(existsSync(join(base, released + note))).toBe(false);
        expect(existsSync(join(base, released + skill))).toBe(false);
        expect(readFileSync(join(base, released + 'skills/changed/SKILL.md'), 'utf8')).toBe('changed skill');
        expect(readFileSync(join(base, released + 'skills/changed/scripts/run'), 'utf8')).toBe('local script');
        expect(readFileSync(join(base, source + note), 'utf8')).toBe(raw);
        expect(readFileSync(join(base, granted + note), 'utf8')).toBe(raw + ' local');
        expect(readFileSync(join(base, granted + edit), 'utf8')).toBe(raw);
        expect(readFileSync(join(base, released + edit), 'utf8')).toBe(raw + ' edited');
        expect(readFileSync(join(base, released + 'memory/new.md'), 'utf8')).toBe(raw + ' added');
      }
      expect(state.origins?.filter(item => item.path.startsWith(released))).toEqual([]);
      expect(journal.initial(watcher.snapshot()).filter((file: LibraryTransfer) => file.path.startsWith(released))
        .some((file: { origin?: unknown }) => file.origin)).toBe(false);
    }
  } finally {
    fixture.dispose();
  }
});

it.each([false, true])('rejects a forged disk deletion after restart (fabricated chain=%s)', async chain => {
  const dir = testDir();
  try {
    const path = 'memory/elsewhere.md';
    const sha256 = memoryHash('only on the server');
    const from = 'memory/local.md';
    const file = { path: from, sha256, size: 18 };
    const hlc = { time: 15, counter: 0, deviceId: 'server' };
    const journal = [
      ...(chain ? [{ path, from, rename: false, sha256 }] : []),
      { path, deleted: true, at: 120, sha256, expected: { sha256, hlc } },
    ];
    writeFileSync(join(dir.path, '.abu-library-transfers.json'), JSON.stringify(journal));
    const sent: unknown[] = [];
    const sync = createLibrarySync('two', manualClock(120), {
      snapshot: async offset => ({ files: [file], transfers: createLibraryTransfers(dir.path).since(offset) }),
      save: () => {}, upload: async () => 'unused', apply: async () => {},
      pull: async () => ({ changes: [{ path, deleted: false, sha256, hlc, transferId: 'file', size: file.size }], cursor: hlc, transfers: [] }),
      push: async changes => { sent.push(...changes); return { ok: true }; },
    }, { ...newLibraryState([file]), revisions: [[from, hlc]] });
    await sync.synchronize();
    expect(sent).toEqual([]);
  } finally { dir.remove(); }
});

it.each([true, false])('retains the replacement at a former name (replacement before delete=%s)', async before => {
  const fixture = testStore();
  try {
    const { store, clock } = fixture;
    const transfers = new TransferRegistry(clock);
    const library = createLibrary(store, transfers, () => 0);
    await library.start();
    const root = join(store.dataDir, 'first/.abu');
    const remote = join(store.dataDir, 'home/.abu');
    const path = 'memory/user_topic.md';
    const content = '---\nname: original\ncreated: 1\n---\n\nbody';
    const hidden = 'memory/' + privateFilename('user_topic.md', 1);
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    const journal = createLibraryTransfers(root);
    const host = createProjectHost({ home: dirname(root), now: clock, onCopies: journal.record,
      onTransfer: (item: LibraryTransfer) => journal.record([item]) });
    await host.start([]);
    const watcher = createLibraryWatcher(root);
    let serial = 0;
    const sync = createLibrarySync('one', clock, {
      snapshot: async offset => ({ files: watcher.snapshot(), transfers: createLibraryTransfers(root).since(offset) }),
      save: () => {},
      upload: async file => {
        const id = 'one-' + ++serial;
        writeFileSync(join(store.dataDir, id), readFileSync(join(root, file.path)));
        transfers.offerFinishedUpload('one', id, store.dataDir, file);
        return id;
      },
      apply: async (change, _transfer, expected) => watcher.apply(change.path, change.deleted ? null : readFileSync(join(remote, change.path)),
        change.deleted ? null : change.sha256, expected),
      pull: async since => library.pull('one', since),
      push: async changes => {
        for (const change of changes) expect(library.apply('one', change).status).not.toBe('failed');
        return { ok: true, versions: library.versions(changes) };
      },
    }, newLibraryState([]));
    await sync.synchronize();
    clock.advance(50);
    await host.makePrivate({ workspacePath: null, filename: 'user_topic.md', originalHash: memoryHash(content) });
    await sync.synchronize();
    expect(existsSync(join(remote, path))).toBe(false);
    const replacement = () => {
      clock.advance(50);
      const upload = { path, transferId: 'different', sha256: memoryHash(content), size: Buffer.byteLength(content) };
      writeFileSync(join(store.dataDir, upload.transferId), content);
      transfers.offerFinishedUpload('two', upload.transferId, store.dataDir, upload);
      expect(library.apply('two', { ...upload, deleted: false, hlc: { time: clock(), counter: 0, deviceId: 'two' } }).status).toBe('applied');
    };
    if (before) replacement();
    clock.advance(50);
    const confirmed = await host.memory('memory_snapshot', { workspacePath: null });
    await host.delete({ workspacePath: null, target: hidden, confirmed });
    if (!before) replacement();
    await sync.synchronize();
    for (const base of [remote, root]) {
      expect(readFileSync(join(base, path), 'utf8')).toBe(content);
      expect(existsSync(join(base, hidden))).toBe(false);
    }
  } finally { fixture.dispose(); }
});

it.each([true, false])('uses the first assignment on a second computer after pairing (empty first=%s)', async reversed => {
  const fixture = testStore();
  try {
    const { store, clock } = fixture;
    const transfers = new TransferRegistry(clock);
    let library = createLibrary(store, transfers, () => 0);
    await library.start();
    const owner = '/work/合同';
    const empty = '/work/工资';
    const folder = sanitizePath(owner);
    const legacy = 'projects/' + folder + '/memory/note.md';
    const copy = (ws: string) => 'projects/' + projectKey(ws) + '/memory/note.md';
    const home = join(store.dataDir, 'one');
    const root = join(home, '.abu');
    mkdirSync(dirname(join(root, legacy)), { recursive: true });
    writeFileSync(join(root, legacy), '---\nname: contract\n---\ncontract body');
    const journal = createLibraryTransfers(root);
    const first = createProjectHost({ home, onCopies: journal.record, now: clock });
    await first.start([]);
    await first.prepare(owner);
    await first.prepare(empty);
    const remote = join(store.dataDir, 'home/.abu');
    const projects = await first.projectAssignments();
    library.exchange(projects, []);
    let serial = 0;
    for (const item of journal.initial(createLibraryWatcher(root).snapshot())) {
      const transferId = 'copy-' + ++serial;
      writeFileSync(join(store.dataDir, transferId), readFileSync(join(root, item.path)));
      transfers.offerFinishedUpload('first', transferId, store.dataDir, item);
      library.apply('first', { ...item, transferId });
    }
    library = createLibrary(store, transfers, () => 0);
    await library.start();
    const decisions = library.exchange(projects.map(item => ({ ...item, owns: !item.owns })), []);
    expect(decisions.projects).toEqual(expect.arrayContaining(projects));
    const secondHome = join(store.dataDir, 'two');
    const secondRoot = join(secondHome, '.abu');
    const second = createProjectHost({ home: secondHome, now: clock });
    const watcher = createLibraryWatcher(secondRoot);
    await second.start([]);
    const sync = createLibrarySync('two', clock, {
      snapshot: async () => [], save: () => {},
      pull: async since => library.pull('two', since),
      assignments: (choices, folders) => second.acceptAssignments(choices, folders),
      apply: async (change, _transfer, previous) => second.withLibrary(() =>
        watcher.apply(change.path, change.deleted ? null : readFileSync(join(remote, change.path)),
          change.deleted ? null : change.sha256, previous), change.path),
      push: async () => { throw new Error('Unexpected push'); },
      upload: async () => { throw new Error('Unexpected upload'); },
    }, newLibraryState([]));
    await sync.synchronize();
    expect(existsSync(join(secondRoot, legacy))).toBe(true);
    const reopened = createProjectHost({ home: secondHome, now: clock });
    await reopened.start([]);
    for (const ws of reversed ? [empty, owner] : [owner, empty]) await reopened.prepare(ws);
    expect(existsSync(join(secondRoot, copy(empty)))).toBe(false);
    expect(readFileSync(join(secondRoot, copy(owner)), 'utf8')).toContain('contract body');
  } finally {
    fixture.dispose();
  }
});

it.each(['delete', 'clear'] as const)('keeps a user %s before the first scan of a renamed and copied private note', async action => {
  const fixture = testStore();
  try {
    const { store, clock } = fixture;
    const workspace = '/work/合同';
    const sibling = '/work/工资';
    const source = 'projects/' + sanitizePath(workspace) + '/memory/';
    const copy = 'projects/' + projectKey(workspace) + '/memory/';
    const other = 'projects/' + projectKey(sibling) + '/memory/';
    const remote = join(store.dataDir, 'home/.abu');
    const root = join(store.dataDir, 'first/.abu');
    const old = 'user_salary_73000.md';
    const name = privateFilename(old, '14');
    for (const path of [workspace, sibling]) {
      store.db.prepare(`INSERT INTO conversations
        (id, title, location, status, workspace_kind, origin_path, created_at, updated_at)
        VALUES (?, 'Notes', 'cloud', 'idle', 'upload', ?, 1, 1)`).run(path, path);
    }
    for (const home of [root, remote]) {
      mkdirSync(join(home, source), { recursive: true });
      writeFileSync(join(home, source, old), '---\nname: 73000\nprivate: yes\ncreated: 14\n---\n\n73000');
    }
    const library = createLibrary(store, new TransferRegistry(clock), () => 0);
    library.scan();
    await library.start();
    clock.advance(500);
    const watcher = createLibraryWatcher(root);
    const before = newLibraryState(watcher.snapshot());
    const journal = createLibraryTransfers(root);
    const host = createProjectHost({ home: dirname(root), onTransfer: (item: LibraryTransfer) => journal.record([item]),
      onCopies: journal.record, now: clock });
    await host.start([workspace, sibling]);
    const confirmed = await host.memory('memory_snapshot', { workspacePath: workspace });
    await host.delete({ workspacePath: workspace, target: action === 'clear' ? 'memory' : 'memory/' + name, confirmed });
    const sync = createLibrarySync('first', clock, {
      snapshot: async offset => ({ files: watcher.snapshot(), transfers: createLibraryTransfers(root).since(offset) }),
      apply: async (change, _header, expected) => watcher.apply(change.path, change.deleted ? null : readFileSync(join(remote, change.path)),
        change.deleted ? null : change.sha256, expected),
      upload: async () => { throw new Error('No new upload expected'); },
      pull: async since => library.pull('first', since),
      push: async changes => {
        for (const change of changes) expect(library.apply('first', change).status).not.toBe('failed');
        return { ok: true, versions: library.versions(changes) };
      },
      save: () => {},
    }, before);
    await sync.synchronize();
    await sync.synchronize();
    for (const home of [remote, root]) {
      expect(existsSync(join(home, copy, name))).toBe(false);
      expect(existsSync(join(home, other, name))).toBe(true);
      expect(existsSync(join(home, source, name))).toBe(false);
      expect(existsSync(join(home, source, old))).toBe(false);
    }
  } finally {
    fixture.dispose();
  }
});

it.each([
  { action: 'delete', synced: false }, { action: 'clear', synced: false },
  { action: 'delete', synced: true }, { action: 'clear', synced: true },
  { action: 'delete', synced: 'simultaneous' }, { action: 'clear', synced: 'simultaneous' },
] as const)('uses a late desktop assignment for a cloud $action after live sync and restart (existing copy=$synced)', async ({ action, synced }) => {
  const fixture = testStore();
  try {
    const { store, clock } = fixture;
    const transfers = new TransferRegistry(clock);
    let library = createLibrary(store, transfers, () => 0);
    await library.start();
    const workspace = '/work/合同';
    const empty = '/work/工资';
    const source = 'projects/' + sanitizePath(workspace) + '/memory/note.md';
    const key = projectKey(workspace);
    const copy = 'projects/' + key + '/memory/note.md';
    const root = join(store.dataDir, 'first/.abu');
    const remote = join(store.dataDir, 'home/.abu');
    const watcher = createLibraryWatcher(root);
    const journal = createLibraryTransfers(root);
    const host = createProjectHost({ home: dirname(root), onTransfer: (item: LibraryTransfer) => journal.record([item]),
      onCopies: journal.record, now: clock });
    await host.start([]);
    mkdirSync(dirname(join(root, source)), { recursive: true });
    writeFileSync(join(root, source), '---\nname: note\n---\n\noriginal');
    if (synced) {
      mkdirSync(dirname(join(remote, copy)), { recursive: true });
      writeFileSync(join(remote, copy), readFileSync(join(root, source)));
      library.scan();
    }
    let serial = 0;
    const sync = createLibrarySync('first', clock, {
      snapshot: async offset => ({ files: watcher.snapshot(), transfers: journal.since(offset), projects: await host.projectAssignments() }),
      exchange: async (projects, origins) => library.exchange(projects, origins),
      apply: async (change, _header, expected) => watcher.apply(change.path, change.deleted ? null : readFileSync(join(remote, change.path)),
        change.deleted ? null : change.sha256, expected),
      upload: async file => {
        const id = 'file-' + ++serial;
        writeFileSync(join(store.dataDir, id), readFileSync(join(root, file.path)));
        transfers.offerFinishedUpload('first', id, store.dataDir, file);
        return id;
      },
      pull: async since => library.pull('first', since),
      push: async changes => {
        for (const change of changes) expect(library.apply('first', change).status).not.toBe('failed');
        return { ok: true, versions: library.versions(changes) };
      },
      save: () => {},
    }, newLibraryState([]));
    if (synced === true) await sync.synchronize();
    await host.prepare(workspace);
    await host.prepare(empty);
    const before = library.pull('first', null).changes.find(change => change.path === copy);
    await sync.synchronize();
    if (before) expect(library.pull('first', null).changes.find(change => change.path === copy)?.hlc).toEqual(before.hlc);
    for (const path of [workspace, empty]) {
      store.db.prepare(`INSERT INTO conversations
        (id, title, location, status, workspace_kind, origin_path, created_at, updated_at)
        VALUES (?, 'Notes', 'cloud', 'idle', 'upload', ?, 1, 1)`).run(path, path);
    }
    library = createLibrary(store, transfers, () => 0);
    await library.start();
    expect(existsSync(join(remote, 'projects', projectKey(empty), 'memory/note.md'))).toBe(false);
    const file = join(remote, copy);
    expect(await library.commitMemory(key, { action, changes: [{ path: copy, content: null,
      identity: memoryIdentity(lstatSync(file, { bigint: true })), sha256: memoryHash(readFileSync(file, 'utf8')) }] })).toEqual({ committed: true });
    await sync.synchronize();
    for (const home of [remote, root]) {
      expect(existsSync(join(home, copy))).toBe(false);
      expect(existsSync(join(home, source))).toBe(false);
    }
  } finally {
    fixture.dispose();
  }
});

it.each(['desktop', 'server'])('keeps two computers and the server in sync when the %s upgrades first', async first => {
  const fixture = testStore();
  const { store, clock } = fixture;
  const transfers = new TransferRegistry(clock);
  const library = createLibrary(store, transfers, () => 0);
  const remote = join(store.dataDir, 'home', '.abu');
  const one = '/work/合同';
  const two = '/work/工资';
  const old = 'projects/' + sanitizePath(one) + '/memory/';
  const current = 'projects/' + projectKey(one) + '/memory/';
  const sibling = 'projects/' + projectKey(two) + '/memory/';
  const original = 'user_salary_73000.md';
  const hidden = privateFilename(original, '12');
  const note = '---\nname: delivery\ncreated: 12\nprivate: false\n---\n\nreport';
  const secret = '---\nname: 73000\ndescription: 73000\ncreated: 12\nprivate: true\n---\n\n73000';
  let serial = 0;
  function seed(root: string) {
    mkdirSync(join(root, old), { recursive: true });
    writeFileSync(join(root, old, 'edit.md'), note);
    writeFileSync(join(root, old, 'remove.md'), note);
    writeFileSync(join(root, old, original), secret);
  }
  function computer(device: string) {
    const root = join(store.dataDir, device, '.abu');
    seed(root);
    const watcher = createLibraryWatcher(root);
    const journal = createLibraryTransfers(root);
    const host = createProjectHost({ home: dirname(root), onTransfer: (item: LibraryTransfer) => journal.record([item]),
      onCopies: journal.record, now: clock });
    const sync = createLibrarySync(device, clock, {
      snapshot: offset => host.withLibrary(() => ({ files: watcher.snapshot(), transfers: journal.since(offset) })),
      download: async change => readFileSync(join(remote, change.path)),
      apply: (change, _transfer, expected, data) => host.withLibrary(() =>
        watcher.apply(change.path, change.deleted ? null : data, change.deleted ? null : change.sha256, expected), change.path),
      rebuildMemoryIndex: relative => host.memory('memory_reindex', { relative }),
      pull: async since => library.pull(device, since),
      upload: async file => {
        const id = 'copy-' + ++serial;
        writeFileSync(join(store.dataDir, id), readFileSync(watcher.fileForUpload(file.path)));
        transfers.offerFinishedUpload(device, id, store.dataDir, file);
        return id;
      },
      push: async changes => {
        for (const change of changes) expect(library.apply(device, change).status).not.toBe('failed');
        return { ok: true, versions: library.versions(changes) };
      },
      save: () => {},
    }, newLibraryState(watcher.snapshot()));
    return { root, host, sync };
  }
  try {
    for (const path of [one, two]) {
      store.db.prepare(`INSERT INTO conversations
        (id, title, location, status, workspace_kind, origin_path, created_at, updated_at)
        VALUES (?, 'Notes', 'cloud', 'idle', 'upload', ?, 1, 1)`).run(path, path);
    }
    seed(remote);
    library.scan();
    const a = computer('a');
    const b = computer('b');
    if (first === 'server') await library.start();
    await a.host.start([one, two]);
    if (first === 'desktop') await library.start();
    await a.sync.synchronize();
    clock.advance(100);
    writeFileSync(join(a.root, current, 'edit.md'), note + ' changed');
    await a.host.delete({ workspacePath: one, target: 'memory/remove.md' });
    await a.host.delete({ workspacePath: one, target: 'memory/' + hidden });
    await a.sync.synchronize();
    await b.host.start([one, two]);
    await b.sync.synchronize();
    await a.sync.synchronize();
    for (const root of [a.root, b.root, remote]) {
      expect(readFileSync(join(root, current, 'edit.md'), 'utf8')).toBe(note + ' changed');
      for (const dir of [current, old, sibling]) {
        expect(existsSync(join(root, dir, original))).toBe(false);
        expect(existsSync(join(root, dir, 'remove.md'))).toBe(dir === sibling);
        expect(existsSync(join(root, dir, hidden))).toBe(dir === sibling);
        expect(readFileSync(join(root, dir, 'MEMORY.md'), 'utf8')).not.toContain('73000');
      }
    }
  } finally {
    fixture.dispose();
  }
});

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
