import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryIdentity, privateFilename } from '@/core/memdir/privateMemory';
import { TransferRegistry } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import { createLibrary } from './library';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const project = (workspace: string) => 'p2_--_' + hash(workspace);
const workspace = '/work/合同';
const sibling = '/work/工资';
const key = project(workspace);
const old = 'projects/-work---';
const current = 'projects/' + key;
const other = 'projects/' + project(sibling);
const note = '/memory/project_note.md';
const publicNote = '---\nname: delivery\ndescription: delivery\ncreated: 12\nupdated: 22\nprivate: false\n---\n\nreport\n';
const original = 'user_salary_73000.md';
const hidden = privateFilename(original, '12');
const secret = (body: string) =>
  `---\nname: ${body}\ndescription: ${body}\ncreated: 12\nupdated: 22\naccessCount: 2\nprivate: true\n---\n\n${body}\n`;
const stamp = (time: number, counter = 0) => ({ time, counter, deviceId: 'desktop' });

describe('server project upgrade and library synchronization', () => {
  let fixture: ReturnType<typeof testStore>;
  let library: ReturnType<typeof createLibrary>;
  let transfers: TransferRegistry;
  let cursor: number;
  let home: string;
  beforeEach(() => {
    fixture = testStore();
    cursor = 0;
    home = join(fixture.store.dataDir, 'home', '.abu');
    transfers = new TransferRegistry(fixture.clock);
    library = createLibrary(fixture.store, transfers, () => 0);
  });
  afterEach(() => fixture.dispose());

  function known(path: string, kind = 'upload') {
    fixture.store.db.prepare(`INSERT INTO conversations
      (id, title, location, status, workspace_kind, origin_path, created_at, updated_at)
      VALUES (?, 'Notes', 'cloud', 'idle', ?, ?, 1, 1)`).run(path, kind, path);
  }

  function seed(path: string, content: string | null, time: number) {
    if (content !== null) {
      mkdirSync(dirname(join(home, path)), { recursive: true });
      writeFileSync(join(home, path), content);
    }
    fixture.store.db.prepare(`INSERT INTO library_entries (path, sha256, size, hlc, change_cursor, deleted)
      VALUES (?, ?, ?, ?, ?, ?)`).run(path, content === null ? null : hash(content), Buffer.byteLength(content ?? ''),
      JSON.stringify(stamp(time)), ++cursor, Number(content === null));
  }

  const read = (path: string) => readFileSync(join(home, path), 'utf8');
  function confirmed(path: string, content: string | null = null) {
    const identity = memoryIdentity(lstatSync(join(home, path), { bigint: true }));
    return { path, content, sha256: hash(read(path)), identity };
  }
  const exists = (path: string) => existsSync(join(home, path));
  const changes = () => library.pull('desk', null).changes;
  function removeVersion(path: string, hlc: ReturnType<typeof stamp>) {
    const item = changes().find(row => row.path === path);
    if (!item || item.deleted) throw new Error('Missing version');
    return library.apply('desktop', { path, hlc, deleted: true, expected: { sha256: item.sha256, hlc: item.hlc } });
  }
  async function restart() {
    library = createLibrary(fixture.store, transfers, () => 0);
    await library.start();
  }

  function upload(path: string, content: string, time?: number,
    origin?: { folder: string; filenameHash: string; sha256: string }, former?: { sha256: string; hlc: ReturnType<typeof stamp> }) {
    const transferId = 'copy-' + ++cursor;
    const file = join(fixture.store.dataDir, transferId);
    writeFileSync(file, content);
    const offered = { path, transferId, size: Buffer.byteLength(content), sha256: hash(content), origin, former };
    transfers.offerFinishedUpload('desktop', transferId, fixture.store.dataDir, offered);
    return library.apply('desktop', time === undefined ? offered : { ...offered, hlc: stamp(time), deleted: false });
  }

  const source = (name: string, content: string) =>
    ({ folder: old.slice('projects/'.length), filenameHash: hash(name), sha256: hash(content) });
  it.each([
    { action: 'delete', same: false }, { action: 'clear', same: false },
    { action: 'delete', same: true }, { action: 'clear', same: true },
  ] as const)('does not follow a forged source during $action (same bytes=$same)', async ({ action, same }) => {
    await restart();
    known(workspace);
    library.exchange([{ key, folder: '-work---', owns: true }], []);
    const b = old + '/memory/b.md';
    const otherNote = same ? publicNote : publicNote + 'unrelated';
    upload(old + note, publicNote, 10);
    upload(b, otherNote, 11);
    const target = current + note;
    upload(target, publicNote, 12, source('b.md', otherNote));
    await library.commitMemory(key, { action, changes: [confirmed(target)] });
    expect.soft(exists(b)).toBe(true);
    expect.soft(exists(old + note)).toBe(true);
    expect(readdirSync(dirname(join(home, target))).filter(name => name.startsWith('import_'))).toEqual([]);
  });

  it('cannot turn a recorded empty project into an owner with an identical file', async () => {
    known(workspace);
    await restart();
    upload(old + note, publicNote, 11);
    upload(current + note, publicNote, 12, source('project_note.md', publicNote));
    await library.commitMemory(key, { action: 'delete', changes: [confirmed(current + note)] });
    expect(exists(old + note)).toBe(true);
    await restart();
    expect(exists(current + note)).toBe(false);
  });

  it.each([
    { action: 'delete', reverse: false }, { action: 'clear', reverse: false },
    { action: 'delete', reverse: true }, { action: 'clear', reverse: true },
  ] as const)('updates verified digests before an immediate $action (reverse=$reverse)', async ({ action, reverse }) => {
    known(workspace);
    seed(old + note, publicNote, 10);
    await restart();
    const updated = publicNote + 'pending';
    const pair = [old + note, current + note];
    if (reverse) pair.reverse();
    for (const path of pair) upload(path, updated, 31, path.startsWith(current) ? source('project_note.md', updated) : undefined);
    await library.commitMemory(key, { action, changes: [confirmed(current + note)] });
    expect.soft(exists(old + note)).toBe(false);
    expect(readdirSync(join(home, current, 'memory')).filter(name => name.startsWith('import_'))).toEqual([]);
    await restart();
    expect(exists(current + note)).toBe(false);
  });

  it.each([false, true])('binds only a matching first version and never redirects it (target first=%s)', async reverse => {
    await restart();
    known(workspace);
    library.exchange([{ key, folder: '-work---', owns: true }], []);
    const origin = source('project_note.md', publicNote);
    const target = current + note;
    if (reverse) upload(target, publicNote, 12, origin);
    upload(old + note, publicNote, 10);
    upload(old + '/memory/b.md', publicNote, 11);
    if (!reverse) upload(target, publicNote, 12, origin);
    expect(library.exchange([], [{ path: target, origin }]).confirmed).toHaveLength(1);
    upload(target, publicNote + ' edit', 15, source('b.md', publicNote));
    await restart();
    await library.commitMemory(key, { action: 'delete', changes: [confirmed(target)] });
    expect(exists(old + '/memory/b.md')).toBe(true);
    expect(exists(old + note)).toBe(false);
  });

  it('refuses an unrelated first version even after the two paths converge', async () => {
    await restart();
    library.exchange([{ key, folder: '-work---', owns: true }], []);
    upload(old + note, publicNote, 10);
    upload(current + note, publicNote + ' another memory', 11);
    upload(current + note, publicNote, 12);
    expect(library.exchange([], [{ path: current + note, origin: source('project_note.md', publicNote) }]).confirmed).toEqual([]);
  });

  it.each([true, false])('preserves a tombstone when touched bytes arrive (initial=%s)', async initial => {
    const path = 'memory/read.md';
    upload(path, publicNote, 20);
    removeVersion(path, stamp(30));
    await restart();
    upload(path, publicNote.replace('updated: 22', 'updated: 60\naccessCount: 2'), initial ? undefined : 99);
    expect(changes().find(item => item.path === path)).toMatchObject({ deleted: true, hlc: stamp(30) });
    expect(exists(path)).toBe(false);
  });

  it('does not retire a new memory when a legacy private upload reuses its name', async () => {
    const path = 'memory/' + original;
    upload(path, publicNote, 20);
    upload(path, secret('unrelated'), 30);
    expect(read(path)).toBe(publicNote);
  });

  it('does not remove a file rewritten between scanning and applying a deletion', async () => {
    const path = 'memory/topic.md';
    upload(path, publicNote, 20);
    writeFileSync(join(home, path), publicNote + ' another edit');
    library.apply('desktop', { path, deleted: true, hlc: stamp(50), expected: { hlc: stamp(20), sha256: hash(publicNote) } });
    expect(read(path)).toBe(publicNote + ' another edit');
  });

  it('recognizes an access-only source change after the copy was edited', async () => {
    known(workspace);
    seed(old + note, publicNote, 10);
    await restart();
    upload(current + note, publicNote + ' edited', 20);
    writeFileSync(join(home, old + note), publicNote.replace('updated: 22', 'updated: 35\naccessCount: 1'));
    library.scan();
    await library.commitMemory(key, { action: 'delete', changes: [confirmed(current + note)] });
    expect(exists(old + note)).toBe(false);
    expect(readdirSync(join(home, current, 'memory')).filter(name => name.startsWith('import_'))).toEqual([]);
  });

  it.each([true, false])('keeps an identical recreation of the original after deleting the old copy (restart=$restart)', async restartFirst => {
    known(workspace);
    seed(old + note, publicNote, 10);
    await restart();
    removeVersion(old + note, stamp(30));
    upload(old + note, publicNote, 40);
    if (restartFirst) await restart();
    await library.commitMemory(key, { action: 'delete', changes: [confirmed(current + note)] });
    expect(read(old + note)).toBe(publicNote);
  });

  it.each(['missing', 'wrong hash', 'older version'] as const)('refuses a deletion with %s evidence', async reason => {
    await restart();
    const path = 'memory/topic.md';
    upload(path, publicNote, 200);
    const expected = { sha256: reason === 'wrong hash' ? hash('unrelated') : hash(publicNote),
      hlc: stamp(reason === 'older version' ? 100 : 200) };
    const change = { path, deleted: true as const, hlc: stamp(300), ...(reason === 'missing' ? {} : { expected }) };
    library.apply('desktop', change as Parameters<typeof library.apply>[1]);
    expect(read(path)).toBe(publicNote);
    expect(changes().find(item => item.path === path)?.hlc).toEqual(stamp(200));
  });

  it('retains the sync version when a worker reads or a desktop only touches a memory', async () => {
    const path = 'memory/topic.md';
    seed(path, publicNote, 10);
    await restart();
    library.touchMemory(null, { paths: [path] });
    expect.soft(changes().find(item => item.path === path)?.hlc).toEqual(stamp(10));
    upload(path, publicNote.replace('updated: 22', 'updated: 67').replace('private: false', 'accessCount: 2\nprivate: false'), 99);
    expect(changes().find(item => item.path === path)?.hlc).toEqual(stamp(10));
  });

  it('publishes the offline task copies before scanning, preserving each original clock and both owners', async () => {
    known(workspace);
    known(sibling);
    seed(old + note, publicNote, 10);
    const skill = '/skills/drafts/todo/SKILL.md';
    seed(old + skill, 'todo', 14);
    await restart();
    for (const root of [current, other]) {
      expect(read(root + note)).toBe(publicNote);
      expect(read(root + skill)).toBe('todo');
      expect(read(root + '/memory/MEMORY.md')).toContain('delivery');
      expect(changes()).toContainEqual(expect.objectContaining({ path: root + note, hlc: stamp(10) }));
      expect(changes()).toContainEqual(expect.objectContaining({ path: root + skill, hlc: stamp(14) }));
    }
    expect(changes()).toHaveLength(6);
    const before = library.pull('desk', null).cursor;
    await restart();
    expect(library.pull('desk', before).changes).toEqual([]);
  });

  it('keeps newer edits and tombstones when the server copies after a desktop', async () => {
    known(workspace);
    seed(old + note, publicNote, 10);
    seed(current + note, publicNote + 'edited', 30);
    seed(old + '/memory/removed.md', publicNote, 12);
    seed(current + '/memory/removed.md', null, 20);
    seed(old + '/memory/revised.md', publicNote + 'offline', 36);
    seed(current + '/memory/revised.md', publicNote, 8);
    await restart();
    expect(read(current + note)).toBe(publicNote + 'edited');
    expect(read(current + '/memory/revised.md')).toBe(publicNote + 'offline');
    expect(readdirSync(join(home, current, 'memory')).sort()).toEqual(['MEMORY.md', 'project_note.md', 'revised.md']);
    expect(changes()).toContainEqual(expect.objectContaining({ path: current + '/memory/removed.md', deleted: true, hlc: stamp(20) }));
    expect(changes()).toContainEqual(expect.objectContaining({ path: current + '/memory/revised.md', hlc: stamp(36) }));
  });

  it('assigns the earliest clock to an untracked source and never syncs staging folders', async () => {
    known(workspace);
    for (const root of [old, 'projects/.migrating-unfinished']) {
      mkdirSync(join(home, root, 'memory'), { recursive: true });
      writeFileSync(join(home, root + note), publicNote);
    }
    await restart();
    expect(changes()).toHaveLength(2);
    expect(changes()).toContainEqual(expect.objectContaining({ path: current + note,
      hlc: expect.objectContaining({ time: 0, counter: 0 }) }));
    expect(upload(old + note, publicNote + 'pending', 11)).toEqual({ status: 'applied' });
    await restart();
    expect(read(current + note)).toBe(publicNote + 'pending');
  });

  it.each(['missing identity', 'missing action', 'missing both', 'missing digest'] as const)(
    'rejects a project deletion after an identical replacement with %s', async missing => {
      known(workspace);
      seed(old + note, publicNote, 10);
      await restart();
      const path = current + note;
      const { sha256, identity } = confirmed(path);
      const file = join(home, path);
      renameSync(file, file + '.previous');
      writeFileSync(file, publicNote);
      const replacement = confirmed(path);
      expect(replacement.sha256).toBe(sha256);
      expect(replacement.identity).not.toBe(identity);
      const params = {
        ...(missing !== 'missing action' && missing !== 'missing both' && { action: 'delete' }),
        changes: [{ path, content: null, ...(missing !== 'missing digest' && { sha256 }),
          ...(missing !== 'missing identity' && missing !== 'missing both' && { identity }) }],
      };
      await expect(library.commitMemory(key, params as Parameters<typeof library.commitMemory>[1])).rejects.toThrow();
      expect(read(path)).toBe(publicNote);
      expect(read(old + note)).toBe(publicNote);
    });

  it.each(['edit', 'delete', 'clear'] as const)('checks the confirmed identity and digest before a project %s', async action => {
    known(workspace);
    seed(old + note, publicNote, 10);
    await restart();
    const path = current + note;
    const previous = confirmed(path, action === 'edit' ? publicNote + 'changed' : null);
    const file = join(home, path);
    renameSync(file, file + '.previous');
    writeFileSync(file, publicNote);
    expect(await library.commitMemory(key, { action, changes: [previous] })).toEqual({ committed: false });
    const changed = { ...previous, identity: confirmed(path).identity, sha256: hash('unconfirmed') };
    expect(await library.commitMemory(key, { action, changes: [changed] })).toEqual({ committed: false });
    expect(read(path)).toBe(publicNote);
    expect(read(old + note)).toBe(publicNote);
  });

  it.each(['add', 'edit', 'clear'] as const)('rejects a mixed project and global %s batch before writing either directory', async action => {
    known(workspace);
    seed(old + note, publicNote, 10);
    const global = 'memory/global.md';
    seed(global, publicNote, 11);
    await restart();
    const path = current + note;
    const fresh = 'memory/new.md';
    const changes = action === 'add'
      ? [{ path: fresh, content: publicNote, sha256: null }, confirmed(path)]
      : [confirmed(global, action === 'edit' ? publicNote + 'changed' : null), confirmed(path)];
    await expect(library.commitMemory(key, { action, changes })).rejects.toThrow();
    expect(read(global)).toBe(publicNote);
    expect(read(path)).toBe(publicNote);
    expect(read(old + note)).toBe(publicNote);
    expect(exists(fresh)).toBe(false);
  });

  it('remembers an identical desktop copy with the same clock when deleting later in the cloud', async () => {
    known(workspace);
    seed(old + note, publicNote, 10);
    seed(current + note, publicNote, 10);
    await restart();
    const changes = [confirmed(current + note)];
    expect(await library.commitMemory(key, { changes, action: 'delete' })).toEqual({ committed: true });
    expect(exists(old + note)).toBe(false);
    expect(exists(current + note)).toBe(false);
  });

  it('keeps an offline edit to an already renamed legacy file across restarts and respects other owners', async () => {
    known(workspace);
    known(sibling);
    const former = old + '/memory/' + original;
    const renamed = '/memory/' + hidden;
    seed(former, secret('earlier'), 15);
    await restart();
    expect(upload(other + renamed, secret('personal'), 41)).toEqual({ status: 'applied' });
    expect(upload(former, secret('offline'), 32)).toEqual({ status: 'applied' });
    await restart();
    expect(read(current + renamed)).toContain('offline');
    expect(read(other + renamed)).toContain('personal');
    expect(read(old + renamed)).toContain('offline');
    expect(exists(former)).toBe(false);
    const after = library.pull('desk', null).cursor;
    await restart();
    expect(library.pull('desk', after).changes).toEqual([]);
    expect(changes()).toContainEqual(expect.objectContaining({ path: current + renamed, hlc: stamp(32) }));
    expect(changes()).toContainEqual(expect.objectContaining({ path: other + renamed, hlc: stamp(41) }));
  });

  it('keeps an offline edit from a first upload out of a later unassigned project', async () => {
    known(workspace);
    seed(old + note, publicNote, 12);
    await restart();
    known(sibling);
    expect(upload(old + note, publicNote + 'pending', 20)).toEqual({ status: 'applied' });
    await restart();
    expect(read(current + note)).toBe(publicNote + 'pending');
    expect(exists(other + note)).toBe(false);
    const path = other + '/memory/new.md';
    expect(upload(path, publicNote + 'unrelated', 40)).toEqual({ status: 'applied' });
    await restart();
    expect(exists(other + note)).toBe(false);
    expect(read(path)).toBe(publicNote + 'unrelated');
  });

  it('keeps a newer tombstone for a renamed private file over a stale first upload', async () => {
    seed('memory/' + hidden, null, 21);
    seed('memory/' + original, null, 8);
    await restart();
    expect(upload('memory/' + original, secret('old'))).toEqual({ status: 'unchanged' });
    await restart();
    expect(exists('memory/' + original)).toBe(false);
    expect(exists('memory/' + hidden)).toBe(false);
    expect(changes()).toContainEqual(expect.objectContaining({ path: 'memory/' + hidden, deleted: true, hlc: stamp(21) }));
  });

  it('compares the private destination even when the former name has a newer tombstone', async () => {
    seed('memory/' + hidden, secret('old'), 10);
    seed('memory/' + original, null, 80);
    expect(upload('memory/' + original, secret('revised'), 55)).toEqual({ status: 'applied' });
    await restart();
    expect(read('memory/' + hidden)).toContain('revised');
    expect(exists('memory/' + original)).toBe(false);
    expect(changes()).toContainEqual(expect.objectContaining({ path: 'memory/' + original, deleted: true, hlc: stamp(80) }));
    expect(changes()).toContainEqual(expect.objectContaining({ path: 'memory/' + hidden, hlc: stamp(55) }));
  });

  it('updates the model epoch on a memory change and leaves it unchanged on a touch', () => {
    const start = library.epoch();
    expect(upload('memory/new.md', publicNote, 15)).toEqual({ status: 'applied' });
    const updated = library.epoch();
    expect(updated).not.toBe(start);
    library.touchMemory(null, { paths: ['memory/new.md'] });
    library.scan();
    expect(library.epoch()).toBe(updated);
    expect(removeVersion('memory/new.md', stamp(fixture.clock() + 2)))
      .toEqual({ status: 'applied' });
    expect(library.epoch()).not.toBe(updated);
  });

  it('keeps an edited private filename linked to its original project entry for deletion', async () => {
    known(workspace);
    seed(old + note, publicNote, 10);
    await restart();
    const path = current + '/memory/' + privateFilename('project_note.md', '12');
    const content = publicNote.replace('private: false', 'private: true');
    const batch = [{ path, content, sha256: null }, confirmed(current + note)];
    expect(await library.commitMemory(key, { action: 'edit', changes: batch })).toEqual({ committed: true });
    expect(exists(current + note)).toBe(false);
    expect(read(path)).toContain('private: true');
    await restart();
    expect(await library.commitMemory(key, { action: 'delete', changes: [confirmed(path)] }))
      .toEqual({ committed: true });
    expect(exists(old + note)).toBe(false);
    expect(exists(path)).toBe(false);
  });

  it('reuses a verified identical private destination and never overwrites a different destination', async () => {
    const former = 'memory/' + original;
    const path = 'memory/' + hidden;
    const content = publicNote.replace('private: false', 'private: true');
    seed(former, publicNote, 10);
    seed(path, content, 12);
    const batch = (data: string) => [
      confirmed(path, data),
      confirmed(former),
    ];
    await expect(library.commitMemory(null, { action: 'edit', changes: batch(content + 'different') }))
      .rejects.toThrow('Invalid private memory edit');
    expect(read(former)).toBe(publicNote);
    expect(read(path)).toBe(content);
    expect(await library.commitMemory(null, { action: 'edit', changes: batch(content) })).toEqual({ committed: true });
    expect(read(path)).toBe(content);
    expect(exists(former)).toBe(false);
  });

  it('does not publish a private replacement when the requested name does not match the original', async () => {
    const former = 'memory/' + original;
    const path = 'memory/' + privateFilename('different.md', 12);
    seed(former, publicNote, 10);
    await expect(library.commitMemory(null, { action: 'edit', changes: [
      { path, content: secret('new'), sha256: null },
      confirmed(former),
    ] })).rejects.toThrow();
    expect(readdirSync(join(home, 'memory'))).toEqual([original]);
    expect(read(former)).toBe(publicNote);
  });

  it('copies unreadable bytes without blocking the valid memories of an uploaded project', async () => {
    known(workspace);
    seed(old + '/memory/' + original, secret('salary 73000'), 12);
    seed(old + note, publicNote, 15);
    const file = join(home, old, 'memory', original);
    const raw = Buffer.concat([readFileSync(file), Buffer.from([0xff, 0x82])]);
    writeFileSync(file, raw);
    await restart();
    await restart();
    expect(readFileSync(file)).toEqual(raw);
    expect(readFileSync(join(home, current, 'memory', original))).toEqual(raw);
    expect(read(current + '/memory/MEMORY.md')).not.toContain('73000');
    expect(read(current + '/memory/MEMORY.md')).toContain('delivery');
  });

  it('leaves invalid private UTF-8 on disk at startup and rebuilds the index from valid notes only', async () => {
    seed('memory/' + original, secret('salary 73000'), 12);
    seed('memory/note.md', publicNote, 15);
    const file = join(home, 'memory', original);
    const raw = Buffer.concat([readFileSync(file), Buffer.from([0xff, 0x82])]);
    writeFileSync(file, raw);
    await restart();
    expect(readFileSync(file)).toEqual(raw);
    expect(read('memory/MEMORY.md')).not.toContain('73000');
    expect(read('memory/MEMORY.md')).toContain('delivery');
  });

  it.each(['desktop', 'server'] as const)('removes the matching source after the %s renames a synced public copy', async side => {
    known(workspace);
    known(sibling);
    seed(old + note, publicNote, 10);
    await restart();
    const path = current + '/memory/' + privateFilename('project_note.md', '12');
    const before = current + note;
    const privateNote = publicNote.replace('private: false', 'private: true');
    if (side === 'desktop') {
      expect(upload(path, privateNote, 32)).toEqual({ status: 'applied' });
      expect(removeVersion(before, stamp(32, 1))).toEqual({ status: 'applied' });
      await restart();
    } else {
      expect(upload(before, privateNote, 32, undefined, { sha256: hash(publicNote), hlc: stamp(10) })).toEqual({ status: 'applied' });
    }
    expect(read(path)).toContain('private: true');
    expect(exists(before)).toBe(false);
    const remove = [confirmed(path)];
    expect(await library.commitMemory(key, { action: 'delete', changes: remove })).toEqual({ committed: true });
    expect(exists(old + note)).toBe(false);
    expect(exists(path)).toBe(false);
    expect(read(other + note)).toBe(publicNote);
    expect(changes()).toContainEqual(expect.objectContaining({ path: old + note, deleted: true }));
  });

  it.each([true, false])('distinguishes a synchronized private collision from its occupied destination (delete copy=%s)', async removeCopy => {
    known(workspace);
    known(sibling);
    seed(old + note, publicNote, 10);
    const occupied = current + '/memory/' + privateFilename('project_note.md', '12');
    const target = current + '/memory/' + privateFilename('project_note.md', '12', hash(publicNote));
    seed(occupied, secret('different'), 14);
    await restart();
    expect(upload(target, publicNote.replace('private: false', 'private: true'), 32)).toEqual({ status: 'applied' });
    expect(removeVersion(current + note, stamp(32, 1))).toEqual({ status: 'applied' });
    await restart();
    const path = removeCopy ? target : occupied;
    const remove = [confirmed(path)];
    expect(await library.commitMemory(key, { action: 'delete', changes: remove })).toEqual({ committed: true });
    expect(exists(old + note)).toBe(!removeCopy);
    expect(exists(removeCopy ? occupied : target)).toBe(true);
    expect(read(other + note)).toBe(publicNote);
  });

  it('uses the original clock when a cloud deletion preserves a changed legacy note as a separate copy', async () => {
    known(workspace);
    seed(old + note, publicNote, 10);
    await restart();
    const changed = publicNote + 'offline';
    expect(upload(old + note, changed, 24)).toEqual({ status: 'applied' });
    const remove = [confirmed(current + note)];
    expect(await library.commitMemory(key, { action: 'delete', changes: remove })).toEqual({ committed: true });
    const replacement = changes().find(item => item.path.startsWith(current + '/memory/import_'));
    expect(replacement).toMatchObject({ hlc: stamp(24), sha256: hash(changed) });
    expect(read(old + note)).toBe(changed);
    expect(exists(current + note)).toBe(false);
    await restart();
    expect(read(replacement!.path)).toBe(changed);
    expect(exists(current + note)).toBe(false);
  });

  it('accepts pending edits after the server copied and rejects later uploads of an unchanged copy', async () => {
    known(workspace);
    seed(old + note, publicNote, 10);
    await restart();
    expect(upload(old + note, publicNote + 'pending', 40)).toEqual({ status: 'applied' });
    expect(upload(current + note, publicNote + 'pending', 40)).toEqual({ status: 'applied' });
    expect(upload(current + note, publicNote, 0)).toEqual({ status: 'unchanged' });
    await restart();
    expect(read(current + note)).toBe(publicNote + 'pending');
    expect(read(old + note)).toBe(publicNote + 'pending');
    expect(changes()).toHaveLength(2);
  });

  it('never assigns a legacy folder to a later upload or a cloud folder, including on restart', async () => {
    known(sibling, 'cloudFolder');
    seed(old + note, publicNote, 10);
    await restart();
    known(workspace);
    await restart();
    expect(exists(current + note)).toBe(false);
    expect(exists(other + note)).toBe(false);
    expect(read(old + note)).toBe(publicNote);
  });

  it.each(['delete', 'clear'] as const)('propagates a cloud %s to the legacy entry and keeps the other copy', async action => {
    known(workspace);
    known(sibling);
    seed(old + note, publicNote, 10);
    await restart();
    const path = current + note;
    const content = publicNote + 'edited';
    expect(await library.commitMemory(key, { action: 'edit', changes: [confirmed(path, content)] }))
      .toEqual({ committed: true });
    expect(await library.commitMemory(key, { action, changes: [confirmed(path)] }))
      .toEqual({ committed: true });
    for (const root of [old, current]) {
      expect(exists(root + note)).toBe(false);
      expect(read(root + '/memory/MEMORY.md')).not.toContain('project_note.md');
      expect(changes()).toContainEqual(expect.objectContaining({ path: root + note, deleted: true }));
    }
    await restart();
    expect(read(other + note)).toBe(publicNote);
    expect(exists(current + note)).toBe(false);
  });

  it.each(['missing name', 'invalid type', 'lossy encoding', 'private eviction'])(
    'refuses the whole cloud capacity update for %s', async reason => {
      known(workspace);
      seed(old + note, publicNote, 10);
      await restart();
      const target = current + '/memory/fresh.md';
      const previous = reason === 'private eviction' ? publicNote.replace('private: false', 'private: true') : publicNote;
      if (reason === 'private eviction') writeFileSync(join(home, current + note), previous);
      const content = reason === 'missing name' ? publicNote.replace('name: delivery', 'name:    ')
        : reason === 'invalid type' ? publicNote.replace('name:', 'type: ../user\nname:')
        : reason === 'lossy encoding' ? publicNote + '\uD800' : publicNote;
      await expect(library.commitMemory(key, { action: 'add', changes: [
        { path: target, sha256: null, content },
        confirmed(current + note),
      ] })).rejects.toThrow();
      expect(read(current + note)).toBe(previous);
      expect(exists(target)).toBe(false);
    });

  it('keeps the legacy note during a capacity eviction', async () => {
    known(workspace);
    seed(old + note, publicNote, 10);
    await restart();
    for (let i = 1; i < 200; i++) writeFileSync(join(home, current, 'memory', i + '.md'), publicNote);
    expect(await library.commitMemory(key, { action: 'add', changes: [
      { path: current + '/memory/fresh.md', sha256: null, content: publicNote + 'new' },
      confirmed(current + note),
    ] })).toEqual({ committed: true });
    await restart();
    expect(read(old + note)).toBe(publicNote);
    expect(exists(current + note)).toBe(false);
    expect(changes().some(item => item.path === current + note)).toBe(false);
  });

  it('refuses an add that would silently remove a note below capacity', async () => {
    known(workspace);
    seed(old + note, publicNote, 10);
    await restart();
    await expect(library.commitMemory(key, { action: 'add', changes: [
      { path: current + '/memory/fresh.md', sha256: null, content: publicNote + 'new' },
      confirmed(current + note),
    ] })).rejects.toThrow();
    expect(read(current + note)).toBe(publicNote);
    expect(exists(current + '/memory/fresh.md')).toBe(false);
  });

  it('keeps an unassigned legacy original at the earliest time until it changes', async () => {
    const path = old + note;
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), publicNote);
    await restart();
    expect(changes().find(item => item.path === path)?.hlc).toMatchObject({ time: 0, counter: 0 });
    expect(upload(path, publicNote + 'offline', 42)).toEqual({ status: 'applied' });
    await restart();
    expect(changes().find(item => item.path === path)?.hlc).toEqual(stamp(42));
    expect(exists(current + note)).toBe(false);
    writeFileSync(join(home, path), publicNote + 'later');
    library.scan();
    expect(changes().find(item => item.path === path)?.hlc.time).toBeGreaterThan(42);
  });

  it('never gives an unstamped first upload of a legacy project file a new edit time', async () => {
    known(workspace);
    seed(old + note, null, 110);
    seed(current + note, null, 110);
    await restart();
    expect(upload(old + note, publicNote)).toEqual({ status: 'unchanged' });
    await restart();
    expect(exists(old + note)).toBe(false);
    expect(exists(current + note)).toBe(false);
  });

  it('finishes both copies before a desktop deletion and accepts a newer offline change', async () => {
    known(workspace);
    known(sibling);
    seed(old + note, publicNote, 10);
    await restart();
    for (const root of [old, current]) {
      expect(removeVersion(root + note, stamp(35))).toEqual({ status: 'applied' });
      expect(upload(root + note, publicNote, 0)).toEqual({ status: 'unchanged' });
    }
    expect(read(other + note)).toBe(publicNote);
    expect(upload(old + note, publicNote + 'newer', 50)).toEqual({ status: 'applied' });
    expect(read(old + note)).toBe(publicNote + 'newer');
  });

  it('renames before copying, preserving the source clock and advancing the old name by one counter', async () => {
    known(workspace);
    const before = secret('salary 73000');
    for (const prefix of ['', old + '/', 'projects/cloud_folder_42/']) seed(prefix + 'memory/' + original, before, 21);
    await restart();
    for (const prefix of ['', old + '/', 'projects/cloud_folder_42/', current + '/']) {
      const root = prefix + 'memory/';
      expect(exists(root + original)).toBe(false);
      expect(read(root + hidden)).toContain('accessCount: 2');
      expect(read(root + hidden)).toMatch(/\n\nsalary 73000\n$/);
      expect(read(root + 'MEMORY.md')).not.toContain('73000');
      expect(changes()).toContainEqual(expect.objectContaining({ path: root + hidden, hlc: stamp(21) }));
      if (prefix !== current + '/') {
        expect(changes()).toContainEqual(expect.objectContaining({ path: root + original, hlc: stamp(21, 1), deleted: true }));
      }
    }
    const saved = library.pull('desk', null).cursor;
    await restart();
    expect(library.pull('desk', saved).changes).toEqual([]);
  });

  it.each(['desktop', 'server'] as const)('converges private uploads with %s renaming first', async first => {
    if (first === 'server') {
      seed('memory/' + original, secret('older'), 20);
      await restart();
    } else {
      upload('memory/' + hidden, secret('older'), 20);
      expect(library.apply('desktop', { path: 'memory/' + original, hlc: stamp(20, 1), deleted: true,
        expected: { sha256: hash(secret('older')), hlc: stamp(20) } })).toEqual({ status: 'unchanged' });
    }
    expect(upload('memory/' + original, secret('newer'), 40)).toEqual({ status: 'applied' });
    expect(upload('memory/' + original, secret('stale'), 30)).toEqual({ status: 'unchanged' });
    expect(read('memory/' + hidden)).toContain('newer');
    expect(exists('memory/' + original)).toBe(false);
    expect(readdirSync(join(home, 'memory')).sort()).toEqual(['MEMORY.md', hidden]);
    expect(changes()).toContainEqual(expect.objectContaining({ path: 'memory/' + hidden, hlc: stamp(40) }));
    expect(changes()).toContainEqual(expect.objectContaining({ path: 'memory/' + original, hlc: stamp(40, 1), deleted: true }));
    expect(removeVersion('memory/' + hidden, stamp(60))).toEqual({ status: 'applied' });
    expect(upload('memory/' + original, secret('offline'), 45)).toEqual({ status: 'unchanged' });
    expect(exists('memory/' + hidden)).toBe(false);
    expect(exists('memory/' + original)).toBe(false);
  });

  it('stores a first upload under the private name even with a tombstone for the former name', () => {
    seed('memory/' + original, null, 10);
    expect(upload('memory/' + original, secret('salary 73000'))).toEqual({ status: 'applied' });
    expect(exists('memory/' + original)).toBe(false);
    expect(read('memory/' + hidden)).toContain('salary 73000');
    expect(read('memory/MEMORY.md')).not.toContain('73000');
  });

  it('keeps a malformed UTF-8 body byte-for-byte on memory.touch', () => {
    const path = 'memory/binary.md';
    seed(path, publicNote, 10);
    const bytes = Buffer.concat([Buffer.from(publicNote), Buffer.from([0x80, 0xff, 0xa2])]);
    writeFileSync(join(home, path), bytes);
    library.touchMemory(null, { paths: [path] });
    const after = readFileSync(join(home, path));
    expect(after.subarray(after.length - 3)).toEqual(bytes.subarray(bytes.length - 3));
  });
});
