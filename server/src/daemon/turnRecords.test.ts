import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chainsOf, judgeFile, MAX_TURN_FILE_BYTES, parseTurnChanges, parseTurnIndex, type RecordedSide } from '@/core/session/turnRules';
import { pathHashOf, sha256Hex } from '@/core/session/turnUndoRecord';
import { testStore } from '../testing/fixtures';
import { createTurnRecords, readHeldSide, type TurnRecords } from './turnRecords';

const ID = 'notes';
let fixture: ReturnType<typeof testStore>;
let records: TurnRecords;
let folder: string;
let changes: string;

beforeEach(() => {
  fixture = testStore();
  fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, workspace_kind, workspace_id, status, created_at, updated_at)
    VALUES (?, 'Notes', 'cloud', 'empty', NULL, 'running', 1, 1)`).run(ID);
  folder = join(fixture.store.dataDir, 'workspaces', ID);
  changes = join(fixture.store.dataDir, 'conversations', ID, 'changes');
  mkdirSync(folder, { recursive: true });
  records = createTurnRecords(fixture.store);
});

afterEach(() => fixture.dispose());

const inTask = (path: string) => `/workspace/${path}`;
const put = (path: string, text: string | Uint8Array) => writeFileSync(join(folder, path), text);
const saved = (runId: string) => parseTurnChanges(readFileSync(join(changes, `${runId}.json`), 'utf8'))!;
const index = () => parseTurnIndex(readFileSync(join(changes, 'index.json'), 'utf8'))!.index;
const shaOf = (text: string) => sha256Hex(new TextEncoder().encode(text));

/** A run whose file tools give each path its text, or remove it for null. */
async function run(runId: string, files: Record<string, string | null>, more: () => void = () => {}) {
  await records.begin(ID, runId);
  for (const [path, text] of Object.entries(files)) {
    await records.capture(ID, runId, inTask(path));
    if (text === null) rmSync(join(folder, path));
    else put(path, text);
  }
  more();
  await records.settle(ID, runId);
}

describe('what a run changed', () => {
  it('lists the files its tools wrote, made and removed, with their lines', async () => {
    put('plan.md', 'one\ntwo\n');
    put('old.md', 'gone\n');

    await run('r1', { 'plan.md': 'one\nthree\n', 'new.md': 'hello\n', 'old.md': null });

    expect(saved('r1').files.map(({ path, display, status, added, deleted }) => ({ path, display, status, added, deleted }))).toEqual([
      { path: '/workspace/new.md', display: 'new.md', status: 'created', added: 1, deleted: 0 },
      { path: '/workspace/old.md', display: 'old.md', status: 'deleted', added: 0, deleted: 1 },
      { path: '/workspace/plan.md', display: 'plan.md', status: 'modified', added: 1, deleted: 1 },
    ]);
    expect(index().r1).toMatchObject({ total: 3, restorable: 3, copyBytes: 13, settledAt: 1 });
  });

  it('keeps what each file held before, by what the record names', async () => {
    put('plan.md', 'one\n');
    await run('r1', { 'plan.md': 'two\n', 'new.md': 'hello\n' });

    const [turn] = await records.read(ID, ['r1']);
    expect(turn.record?.entries).toEqual([
      { path: '/workspace/new.md', hash: await pathHashOf('/workspace/new.md'), before: 'absent', after: 'file', afterSha256: await shaOf('hello\n') },
      { path: '/workspace/plan.md', hash: await pathHashOf('/workspace/plan.md'), before: 'file', after: 'file',
        beforeSha256: await shaOf('one\n'), afterSha256: await shaOf('two\n') },
    ]);
    expect(readdirSync(join(changes, 'r1')).sort()).toEqual(['before', 'undo.json']);
    expect(readdirSync(join(changes, 'r1', 'before'))).toEqual([await pathHashOf('/workspace/plan.md')]);
    expect(readFileSync(join(changes, 'r1', 'before', await pathHashOf('/workspace/plan.md')), 'utf8')).toBe('one\n');
  });

  it('names each path the runs changed once, removed ones included', async () => {
    expect(records.changedPaths(ID)).toEqual([]);
    put('old.md', 'gone\n');
    await run('r1', { 'plan.md': 'one\n', 'old.md': null });
    await run('r2', { 'plan.md': 'two\n', 'notes.md': 'hello\n' });
    expect(records.changedPaths(ID).sort()).toEqual(['/workspace/notes.md', '/workspace/old.md', '/workspace/plan.md']);
  });

  it('keeps the first content of a file that is written more than once', async () => {
    put('plan.md', 'one\n');
    await records.begin(ID, 'r1');
    for (const text of ['two\n', 'three\n']) {
      await records.capture(ID, 'r1', inTask('plan.md'));
      put('plan.md', text);
    }
    await records.settle(ID, 'r1');
    expect((await records.read(ID, ['r1']))[0].record?.entries[0]).toMatchObject({ beforeSha256: await shaOf('one\n'), afterSha256: await shaOf('three\n') });
  });

  it('lists a file a command changed, with nothing to restore', async () => {
    put('data.csv', 'a\n');
    utimesSync(join(folder, 'data.csv'), 100, 100);
    await run('r1', {}, () => { put('data.csv', 'a,b\n'); put('chart.png', 'image'); });

    expect(saved('r1').files).toEqual([
      { path: '/workspace/chart.png', display: 'chart.png', status: 'created' },
      { path: '/workspace/data.csv', display: 'data.csv', status: 'modified' },
    ]);
    expect(index().r1.restorable).toBeUndefined();
    expect(existsSync(join(changes, 'r1'))).toBe(false);
  });

  it('records nothing for a run that leaves its files as they were', async () => {
    put('plan.md', 'one\n');
    await records.begin(ID, 'r1');
    await records.capture(ID, 'r1', inTask('plan.md'));
    await records.settle(ID, 'r1');
    expect(readdirSync(changes)).toEqual([]);
    expect(await records.read(ID, ['r1'])).toEqual([]);
  });

  it('names a file too large to keep', async () => {
    put('big.bin', new Uint8Array(MAX_TURN_FILE_BYTES + 1));
    await run('r1', { 'big.bin': 'small\n', 'plan.md': 'one\n' });
    expect((await records.read(ID, ['r1']))[0].record).toMatchObject({ tooLarge: ['/workspace/big.bin'], entries: [{ path: '/workspace/plan.md' }] });
  });

  it('leaves paths outside the task folder to the environment', async () => {
    await records.begin(ID, 'r1');
    for (const path of ['/etc/hosts', '/workspace', '/workspace/../etc/hosts', '/workspace//plan.md', '/workspaces/plan.md']) await records.capture(ID, 'r1', path);
    expect(readdirSync(join(changes, 'r1'))).toEqual(['baseline.json']);
  });
});

describe('links in the task folder', () => {
  it('reads nothing outside the folder through one', async () => {
    const outside = join(fixture.store.dataDir, 'secret');
    mkdirSync(outside);
    writeFileSync(join(outside, 'key.txt'), 'secret');
    symlinkSync(outside, join(folder, 'docs'));
    symlinkSync(join(outside, 'key.txt'), join(folder, 'key.txt'));
    linkSync(join(outside, 'key.txt'), join(folder, 'hard.txt'));

    expect(readHeldSide(folder, ['docs', 'key.txt'])).toEqual({ state: 'absent' });
    expect(readHeldSide(folder, ['key.txt'])).toEqual({ state: 'other' });
    expect(readHeldSide(folder, ['hard.txt'])).toEqual({ state: 'other' });

    await records.begin(ID, 'r1');
    for (const path of ['key.txt', 'hard.txt']) await records.capture(ID, 'r1', inTask(path));
    expect(readdirSync(join(changes, 'r1'))).toEqual(['baseline.json']);
  });

  it('lists a file the run turned into a link, with nothing to restore', async () => {
    put('plan.md', 'one\n');
    await records.begin(ID, 'r1');
    await records.capture(ID, 'r1', inTask('plan.md'));
    rmSync(join(folder, 'plan.md'));
    symlinkSync('/etc/hosts', join(folder, 'plan.md'));
    await records.settle(ID, 'r1');
    expect(saved('r1').files).toEqual([{ path: '/workspace/plan.md', display: 'plan.md', status: 'modified' }]);
    expect(index().r1.restorable).toBeUndefined();
  });
});

describe('a run that stops halfway', () => {
  it('goes on with its first list and copies in the next attempt', async () => {
    put('plan.md', 'one\n');
    await records.begin(ID, 'r1');
    await records.capture(ID, 'r1', inTask('plan.md'));
    put('plan.md', 'two\n');
    put('made.md', 'by a command\n');

    records = createTurnRecords(fixture.store);
    await records.begin(ID, 'r1');
    await records.capture(ID, 'r1', inTask('plan.md'));
    put('plan.md', 'three\n');
    await records.settle(ID, 'r1');

    expect(saved('r1').files.map(file => file.display)).toEqual(['made.md', 'plan.md']);
    expect((await records.read(ID, ['r1']))[0].record?.entries[0].beforeSha256).toBe(await shaOf('one\n'));
  });

  it('gives the same record when its end is repeated', async () => {
    put('plan.md', 'one\n');
    await records.begin(ID, 'r1');
    await records.capture(ID, 'r1', inTask('plan.md'));
    put('plan.md', 'two\n');
    const baseline = readFileSync(join(changes, 'r1', 'baseline.json'));
    const manifest = readFileSync(join(changes, 'r1', 'before', 'manifest.json'));
    await records.settle(ID, 'r1');
    const first = { index: index(), turn: await records.read(ID, ['r1']) };

    // The server stopped before the list was removed.
    writeFileSync(join(changes, 'r1', 'baseline.json'), baseline);
    writeFileSync(join(changes, 'r1', 'before', 'manifest.json'), manifest);
    await records.settle(ID, 'r1');
    expect({ index: index(), turn: await records.read(ID, ['r1']) }).toEqual(first);

    // The server stopped after it, before the copies nobody needs were gone.
    writeFileSync(join(changes, 'r1', 'before', 'manifest.json'), manifest);
    put('plan.md', 'something else\n');
    await records.settle(ID, 'r1');
    expect({ index: index(), turn: await records.read(ID, ['r1']) }).toEqual(first);
    expect(readdirSync(join(changes, 'r1', 'before'))).toEqual([await pathHashOf('/workspace/plan.md')]);
  });

  it('ends without a record when the conversation has left the cloud', async () => {
    await records.begin(ID, 'r1');
    await records.capture(ID, 'r1', inTask('plan.md'));
    fixture.store.db.prepare("UPDATE conversations SET location = 'device' WHERE id = ?").run(ID);
    await records.settle(ID, 'r1');
    expect(readdirSync(changes)).toEqual([]);
  });
});

describe('the space the copies take', () => {
  it('takes the copies of the oldest runs first and keeps their lists', async () => {
    records = createTurnRecords(fixture.store, { copyLimitBytes: 8 });
    put('plan.md', '1234\n');
    await run('r1', { 'plan.md': '5678\n' });
    expect(index().r1.restorable).toBe(1);
    await run('r2', { 'plan.md': 'abcd\n' });

    expect(index().r1).toMatchObject({ total: 1 });
    expect(index().r1.restorable).toBeUndefined();
    expect(index().r2.restorable).toBe(1);
    expect(existsSync(join(changes, 'r1'))).toBe(false);
    expect(saved('r1').files).toHaveLength(1);
  });
});

describe('runs whose messages leave the conversation', () => {
  const serverRun = (id: string) =>
    fixture.store.db.prepare("INSERT INTO runs (id, conversation_id, source, state) VALUES (?, ?, 'user', 'finished')").run(id, ID);
  const forgotten = () => fixture.store.db.prepare('SELECT run_id FROM forgotten_turns').all();

  it('leaves nothing of them and keeps the others', async () => {
    put('plan.md', 'one\n');
    await run('r1', { 'plan.md': 'two\n' });
    await run('r2', { 'plan.md': 'three\n' });
    serverRun('r1');
    serverRun('r2');
    records.forget(ID, ['r2', 'ran-on-a-computer']);
    expect(readdirSync(changes).sort()).toEqual(['index.json', 'r1', 'r1.json']);
    expect(Object.keys(index())).toEqual(['r1']);
    expect(forgotten()).toEqual([]);
  });

  it('does nothing for a conversation without records', () => {
    serverRun('r1');
    records.forget(ID, ['r1']);
    expect(existsSync(changes)).toBe(false);
    expect(forgotten()).toEqual([]);
  });

  it('keeps them while the change that forgets them is not committed', async () => {
    put('plan.md', 'one\n');
    await run('r1', { 'plan.md': 'two\n' });
    serverRun('r1');
    expect(() => fixture.store.transaction(() => {
      records.forget(ID, ['r1']);
      throw new Error('Refused');
    })).toThrow('Refused');
    expect(Object.keys(index())).toEqual(['r1']);
    expect(forgotten()).toEqual([]);
  });

  it('removes what a stop of the daemon left at the next start', async () => {
    put('plan.md', 'one\n');
    await run('r1', { 'plan.md': 'two\n' });
    fixture.store.db.prepare('INSERT INTO forgotten_turns (conversation_id, run_id) VALUES (?, ?)').run(ID, 'r1');
    createTurnRecords(fixture.store).removeLeft();
    expect(readdirSync(changes)).toEqual(['index.json']);
    expect(forgotten()).toEqual([]);
  });
});

describe('judging the files of the runs a redo deletes', () => {
  const access = {
    folderExists: async () => true,
    read: async (path: string) => readHeldSide(folder, path.slice('/workspace/'.length).split('/')),
    holds: async (current: ReturnType<typeof readHeldSide>, side: RecordedSide) =>
      (side.kind === 'absent' ? current.state === 'absent' : current.state === 'file' && await sha256Hex(current.bytes) === side.sha256),
    hasBeforeCopy: async (link: { loopId: string; entry: { hash: string } }) => existsSync(join(changes, link.loopId, 'before', link.entry.hash)),
    authorize: async () => true,
  };
  const verdicts = async (runIds: string[]) => {
    const files = await Promise.all(chainsOf(await records.read(ID, runIds)).map(chain => judgeFile(chain, access)));
    return Object.fromEntries(files.flatMap(file => (file ? [[file.display, file.verdict === 'skip' ? file.reason : file.verdict]] : [])));
  };

  it('takes a file back through every run to what it held before the first', async () => {
    put('plan.md', 'one\n');
    put('data.csv', 'a\n');
    utimesSync(join(folder, 'data.csv'), 100, 100);
    await run('r1', { 'plan.md': 'two\n' });
    await run('r2', { 'plan.md': 'three\n', 'new.md': 'hello\n' }, () => put('data.csv', 'a,b\n'));
    // A command's change has no copy, and one of its runs has a record of others.
    expect(await verdicts(['r1', 'r2'])).toEqual({ 'plan.md': 'restore', 'new.md': 'restore', 'data.csv': 'by-command' });
  });

  it('leaves a file that changed between the runs or after them', async () => {
    put('plan.md', 'one\n');
    put('notes.md', 'one\n');
    await run('r1', { 'plan.md': 'two\n', 'notes.md': 'two\n' });
    put('plan.md', 'by hand\n');
    await run('r2', { 'plan.md': 'three\n' });
    put('notes.md', 'by hand\n');
    expect(await verdicts(['r1', 'r2'])).toEqual({ 'plan.md': 'changed-since', 'notes.md': 'changed-since' });
  });

  it('has nothing to do for a file that is back already', async () => {
    put('plan.md', 'one\n');
    await run('r1', { 'plan.md': 'two\n' });
    renameSync(join(folder, 'plan.md'), join(folder, 'aside.md'));
    put('plan.md', 'one\n');
    expect(await verdicts(['r1'])).toEqual({ 'plan.md': 'in-place' });
  });
});
