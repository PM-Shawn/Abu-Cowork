import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { filePublisher, sha } from '@/test/cloudDesktop';
import { createPickedLocations } from './pickedLocations.cjs';
import { createTemporaryNames, recordStaging } from './temporaryNames.cjs';
import { createUploadRecords } from './uploadRecords.cjs';
import { createWriteBackCopies, dispatchTurnCopies } from './writeBackCopies.cjs';

const scratch = path.join(process.cwd(), '.agent', 'write-back-copies-tests');
/** The registry of private folders that the main process's modules read. */
const { protectMainDirectory } = createRequire(import.meta.url)('../fsHost.cjs') as { protectMainDirectory: (directory: string) => void };

const absent = { kind: 'absent' as const };
const holding = (content: string) => ({ kind: 'file' as const, sha256: sha(content) });
const base64 = (content: string) => Buffer.from(content).toString('base64');

describe('files a rerun in the cloud gives back in the folder of this computer', () => {
  let home: string;
  let root: string;
  let appData: string;
  let trashed: string[];
  let records: ReturnType<typeof createUploadRecords>;
  let copies: ReturnType<typeof createWriteBackCopies>;

  beforeEach(async () => {
    await fs.mkdir(scratch, { recursive: true });
    home = await fs.realpath(await fs.mkdtemp(path.join(scratch, 'home-')));
    root = path.join(home, 'work');
    appData = path.join(home, 'app');
    await fs.mkdir(path.join(root, 'sub'), { recursive: true });
    trashed = [];
    records = createUploadRecords(appData);
    const temporaryNames = createTemporaryNames(records);
    copies = createWriteBackCopies({
      appDataDir: appData, temporaryNames, publisher: recordStaging(filePublisher(), temporaryNames), picked: createPickedLocations(appData),
      trash: async (absolute: string) => {
        trashed.push(absolute);
        await fs.rm(absolute);
      },
    });
  });

  afterEach(async () => {
    records.close();
    await fs.rm(home, { recursive: true });
  });

  const at = (name: string) => path.join(root, name);
  const ask = (request: object) => dispatchTurnCopies(copies, 'turnCopies.restoreFile', { root, ...request });
  /** Nothing of a restore stays outside the file it gave back. */
  async function expectNoRest() {
    expect(await fs.readdir(path.join(appData, 'cloud', 'restoring')).catch(() => [])).toEqual([]);
    expect(records.temporaryNames()).toEqual([]);
    expect((await fs.readdir(root)).filter(name => name.startsWith('.'))).toEqual([]);
  }

  it('gives each file its content while it holds what the person was asked about', async () => {
    await fs.writeFile(at('a.sh'), 'second', { mode: 0o750 });
    await fs.writeFile(at('made.md'), 'new');
    await expect(ask({ path: 'a.sh', now: holding('second'), target: holding('first'), data: base64('first'), executable: false })).resolves.toBe('done');
    await expect(ask({ path: 'sub/gone.sh', now: absent, target: holding('kept'), data: base64('kept'), executable: true })).resolves.toBe('done');
    await expect(ask({ path: 'made.md', now: holding('new'), target: absent })).resolves.toBe('done');
    expect([await fs.readFile(at('a.sh'), 'utf8'), await fs.readFile(at('sub/gone.sh'), 'utf8')]).toEqual(['first', 'kept']);
    if (process.platform !== 'win32') expect([(await fs.stat(at('a.sh'))).mode & 0o777, (await fs.stat(at('sub/gone.sh'))).mode & 0o777]).toEqual([0o750, 0o755]);
    expect(trashed).toEqual([at('made.md')]);
    await expectNoRest();

    // The same request after a restart finds them done.
    await expect(ask({ path: 'a.sh', now: holding('second'), target: holding('first'), data: base64('first'), executable: false })).resolves.toBe('done');
    await expect(ask({ path: 'made.md', now: holding('new'), target: absent })).resolves.toBe('done');
    expect(trashed).toHaveLength(1);
  });

  it('leaves a file that holds something else, and one whose folder is gone', async () => {
    await fs.writeFile(at('a.md'), 'mine');
    await expect(ask({ path: 'a.md', now: holding('second'), target: holding('first'), data: base64('first'), executable: false })).resolves.toBe('changed');
    await expect(ask({ path: 'a.md', now: holding('second'), target: absent })).resolves.toBe('changed');
    await expect(ask({ path: 'a.md', now: absent, target: holding('first'), data: base64('first'), executable: false })).resolves.toBe('changed');
    await expect(ask({ path: 'no/b.md', now: absent, target: holding('b'), data: base64('b'), executable: false })).resolves.toBe('folderGone');
    expect(await fs.readFile(at('a.md'), 'utf8')).toBe('mine');
    expect(trashed).toEqual([]);
    await expectNoRest();
  });

  it('writes no content but the one the person was asked about', async () => {
    await fs.writeFile(at('a.md'), 'second');
    await expect(ask({ path: 'a.md', now: holding('second'), target: holding('first'), data: base64('else'), executable: false })).rejects.toMatchObject({ code: 'invalid' });
    expect(await fs.readFile(at('a.md'), 'utf8')).toBe('second');
    await expectNoRest();
  });

  it.skipIf(process.platform === 'win32')('follows no link out of the folder, and takes a link for no file', async () => {
    await fs.mkdir(path.join(home, 'other'));
    await fs.writeFile(path.join(home, 'other', 'a.md'), 'second');
    await fs.symlink(path.join(home, 'other'), at('link'));
    await fs.symlink(path.join(home, 'other', 'a.md'), at('a.md'));
    const request = { now: holding('second'), target: holding('first'), data: base64('first'), executable: false };
    await expect(ask({ path: 'link/a.md', ...request })).resolves.toBe('folderGone');
    await expect(ask({ path: 'a.md', ...request })).resolves.toBe('changed');
    expect(await fs.readFile(path.join(home, 'other', 'a.md'), 'utf8')).toBe('second');
  });

  it('stays inside the folder and out of what the main process keeps for itself', async () => {
    const request = { now: absent, target: holding('x'), data: base64('x'), executable: false };
    for (const name of ['../x.md', '.', 'sub/../../x.md']) await expect(ask({ path: name, ...request })).rejects.toMatchObject({ code: 'invalid' });
    // A leading slash names a place in the folder.
    await expect(ask({ path: '/sub/x.md', ...request })).resolves.toBe('done');
    expect(await fs.readFile(at('sub/x.md'), 'utf8')).toBe('x');
    const secret = path.join(home, 'secret');
    await fs.mkdir(secret);
    protectMainDirectory(secret);
    await expect(ask({ root: secret, path: 'x.md', ...request })).rejects.toThrow('private');
    expect(await fs.readdir(secret)).toEqual([]);
    expect((await fs.readdir(home)).sort()).toEqual(['app', 'secret', 'work']);
  });

  it.each([
    ['restoreFile', { root: 'work', path: 'a.md', now: absent, target: absent }],
    ['restoreFile', { path: '', now: absent, target: absent }],
    ['restoreFile', { path: 'a.md', now: { kind: 'file', sha256: 'short' }, target: absent }],
    ['restoreFile', { path: 'a.md', now: absent, target: holding('x') }],
    ['restoreTurns', { conversationId: 'c', path: 'a.md', turns: [] }],
    ['restoreTurns', { conversationId: 'c', path: 'a.md', turns: [{ loopId: 'l', undone: false, writeBack: false }] }],
    ['restoreTurns', { conversationId: '../c', path: 'a.md', turns: [{ loopId: 'l', undone: false, writeBack: true }] }],
    ['inspect', { conversationId: 'c', loopId: '../l', path: 'a.md' }],
    ['inspect', { conversationId: 'c', loopId: 'l' }],
    ['settle', { conversationId: 'c', loopId: 'l', files: [{ path: 'a.md' }] }],
  ])('refuses a request to %s that names no file or content as it should (%j)', async (name, request) => {
    await expect((async () => dispatchTurnCopies(copies, `turnCopies.${name}`, { root, ...request }))()).rejects.toMatchObject({ code: 'invalid' });
  });

  it('restores through turns only a file one of their write-backs wrote', async () => {
    const turn = { conversationId: 'c', loopId: 'l' };
    await fs.writeFile(at('a.md'), 'first');
    await copies.keep({ ...turn, root, absolute: at('a.md'), after: holding('second') });
    await fs.writeFile(at('a.md'), 'second');
    const turns = [{ loopId: 'l', undone: false, writeBack: true }];
    // A turn names its files with '/' separators on every system.
    const recorded = (name: string) => at(name).split(path.sep).join('/');
    await expect(copies.restoreTurns({ conversationId: 'c', path: recorded('b.md'), turns })).rejects.toMatchObject({ code: 'invalid' });
    await expect(copies.restoreTurns({ conversationId: 'c', path: recorded('a.md'), turns: [{ loopId: 'x', undone: false, writeBack: false, start: absent, end: holding('second') }] }))
      .rejects.toMatchObject({ code: 'invalid' });
    await expect(copies.inspect({ ...turn, path: recorded('a.md') })).resolves.toEqual({ ...holding('second'), beforeKept: true });
    await expect(copies.restoreTurns({ conversationId: 'c', path: recorded('a.md'), turns })).resolves.toBe('done');
    expect(await fs.readFile(at('a.md'), 'utf8')).toBe('first');
  });
});
