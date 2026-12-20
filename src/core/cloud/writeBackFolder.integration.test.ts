import { randomUUID } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCloudHost } from '../../../electron/cloud/linkHost.cjs';
import { createPickedLocations } from '../../../electron/cloud/pickedLocations.cjs';
import { createUploadRecords } from '../../../electron/cloud/uploadRecords.cjs';
import { filePublisher, sha, startDeskApp, startDeskServer, type DeskApp, type DeskServer } from '@/test/cloudDesktop';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { chooseWriteBackFolder, writeBack, writeBackPending } from './writeBack';

const LOOP = '10000000-0000-4000-8000-000000000002';
/** The title the window gives the dialog of 「选择存放位置」. */
const CHOOSE = '选择存放位置';

// Which folders a write-back may change: only the one this computer sent the task from or the
// one the person picked in the main process's dialog. A folder the renderer names is checked
// against those; a folder that has become a link is refused.

describe('folders a write-back may change', () => {
  let server: DeskServer;
  let app: DeskApp;
  let local: string;
  let elsewhere: string;

  beforeEach(async () => {
    server = await startDeskServer();
    local = path.join(server.dir, 'desk');
    elsewhere = path.join(server.dir, 'elsewhere');
    await fs.mkdir(local);
    await fs.mkdir(elsewhere);
    await fs.writeFile(path.join(local, 'notes.txt'), 'notes');
    await fs.writeFile(path.join(elsewhere, 'notes.txt'), 'notes');
  });

  afterEach(async () => {
    await app?.close();
    await server.close();
  });

  const request = (conversationId: string, root: string) => ({
    serverId: server.session.identity.serverId, conversationId, turnConversationId: conversationId, loopId: 'loop-1', root, path: 'notes.txt',
    expectedSha256: sha('notes'),
  });

  async function recordRemoval(conversationId: string, hidden: string, original: string) {
    const parent = await fs.lstat(local, { bigint: true });
    const identity = { device: String(parent.dev), inode: String(parent.ino) };
    app.records.addRemoval({ hidden, original, root: local, rootIdentity: identity, parentIdentity: identity, conversationId, loopId: LOOP });
  }

  it('asks for a folder when this computer never chose the one named, and changes nothing there', async () => {
    const task = await server.task({ base: { 'notes.txt': 'notes' }, files: { 'notes.txt': 'cloud' } });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app') });

    expect(await writeBack(app.writeBackDeps(), task.conversationId, elsewhere)).toEqual({ status: 'needsFolder', conversationId: task.conversationId });
    await expect(app.host.dispatch('writeBack.remove', request(task.conversationId, elsewhere), { serverId: server.session.identity.serverId }))
      .rejects.toMatchObject({ code: 'invalid' });
    await expect(app.host.dispatch('writeBack.link', { ...request(task.conversationId, elsewhere), linkTarget: 'x', how: 'create' },
      { serverId: server.session.identity.serverId })).rejects.toMatchObject({ code: 'invalid' });
    expect(await fs.readFile(path.join(elsewhere, 'notes.txt'), 'utf8')).toBe('notes');
  });

  it('writes into the folder the person picked in the dialog, and into no other folder the renderer names', async () => {
    const task = await server.task({ base: { 'notes.txt': 'notes' }, files: { 'notes.txt': 'cloud' } });
    const titles: Array<string | undefined> = [];
    app = startDeskApp(server, { appData: path.join(server.dir, 'app'), chooseFolder: async (title) => {
      titles.push(title);
      return local;
    } });

    expect(await chooseWriteBackFolder(app.deps, task.conversationId, CHOOSE)).toBe(local);
    // The dialog shows the window's title for the action.
    expect(titles).toEqual([CHOOSE]);
    // A dialog without a title is not shown.
    await expect(app.host.dispatch('writeBack.chooseFolder', { conversationId: task.conversationId, title: '' }, { serverId: server.session.identity.serverId }))
      .rejects.toMatchObject({ code: 'invalid' });
    expect(titles).toEqual([CHOOSE]);
    await expect(app.host.dispatch('writeBack.remove', request(task.conversationId, elsewhere), { serverId: server.session.identity.serverId }))
      .rejects.toMatchObject({ code: 'invalid' });
    expect(await writeBack(app.writeBackDeps(), task.conversationId, local)).toMatchObject({ status: 'done', root: local });
    expect(await fs.readFile(path.join(local, 'notes.txt'), 'utf8')).toBe('cloud');
    expect(await fs.readFile(path.join(elsewhere, 'notes.txt'), 'utf8')).toBe('notes');
  });

  it.skipIf(process.platform === 'win32')('refuses a picked folder that has become a link to another folder', async () => {
    const task = await server.task({ base: { 'notes.txt': 'notes' }, files: { 'notes.txt': 'cloud' } });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app'), chooseFolder: async () => local });
    await chooseWriteBackFolder(app.deps, task.conversationId, CHOOSE);
    await fs.rename(local, path.join(server.dir, 'moved'));
    await fs.symlink(elsewhere, local);

    expect(await writeBack(app.writeBackDeps(), task.conversationId, local)).toEqual({ status: 'needsFolder', conversationId: task.conversationId });
    await expect(app.host.dispatch('writeBack.remove', request(task.conversationId, local), { serverId: server.session.identity.serverId }))
      .rejects.toMatchObject({ code: 'invalid' });
    expect(await fs.readFile(path.join(elsewhere, 'notes.txt'), 'utf8')).toBe('notes');
  });

  it('asks for a folder again when another folder of the same name took the place of the chosen one', async () => {
    const task = await server.task({ base: { 'notes.txt': 'notes' }, files: { 'notes.txt': 'cloud' } });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app'), chooseFolder: async () => local });
    await chooseWriteBackFolder(app.deps, task.conversationId, CHOOSE);
    await fs.rename(local, path.join(server.dir, 'moved'));
    await fs.mkdir(local);
    await fs.writeFile(path.join(local, 'notes.txt'), 'notes');

    expect(await app.host.dispatch('writeBack.inspect', { ...request(task.conversationId, local), paths: [] },
      { serverId: server.session.identity.serverId })).toMatchObject({ rootExists: false });
    expect(await writeBack(app.writeBackDeps(), task.conversationId, local)).toEqual({ status: 'needsFolder', conversationId: task.conversationId });
    await expect(app.host.dispatch('writeBack.remove', request(task.conversationId, local), { serverId: server.session.identity.serverId }))
      .rejects.toMatchObject({ code: 'invalid' });
    expect(await fs.readFile(path.join(local, 'notes.txt'), 'utf8')).toBe('notes');
  });

  it('writes pending results at the next connection into the folder the person picked in place of the one the task came from', async () => {
    const task = await server.task({ base: {}, files: { 'report.txt': 'cloud' } });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app'), chooseFolder: async () => elsewhere });
    await chooseWriteBackFolder(app.deps, task.conversationId, CHOOSE);

    expect(await writeBackPending(app.writeBackDeps())).toEqual([expect.objectContaining({ status: 'done', root: elsewhere })]);
    expect(await fs.readFile(path.join(elsewhere, 'report.txt'), 'utf8')).toBe('cloud');
  });

  it('writes back the other pending conversations, and shows each, when one cannot be written into its folder', async () => {
    const blocked = await server.task({ base: {}, files: { '资料/report.docx': 'cloud' } });
    const other = await server.task({ base: {}, files: { 'report.txt': 'cloud' } });
    // The folder 「资料」 of the first conversation's folder became a file.
    await fs.writeFile(path.join(local, '资料'), 'a file');
    app = startDeskApp(server, { appData: path.join(server.dir, 'app'), chooseFolder: async (title) => title === blocked.conversationId ? local : elsewhere });
    await chooseWriteBackFolder(app.deps, blocked.conversationId, blocked.conversationId);
    await chooseWriteBackFolder(app.deps, other.conversationId, other.conversationId);

    const shown: unknown[] = [];
    await expect(writeBackPending(app.writeBackDeps(), (result) => shown.push(result))).rejects.toMatchObject({ code: 'blocked' });
    expect(shown).toEqual([expect.objectContaining({ status: 'done', conversationId: other.conversationId, root: elsewhere })]);
    expect(await fs.readFile(path.join(elsewhere, 'report.txt'), 'utf8')).toBe('cloud');
    expect(await fs.readFile(path.join(local, '资料'), 'utf8')).toBe('a file');
  });

  it.skipIf(process.platform === 'win32')('leaves in the cloud a link that would lead through a link made here since the upload, and writes the other results', async () => {
    const task = await server.task({ base: { 'docs/report.txt': 'report' }, files: { 'docs/report.txt': 'report', 'z.txt': 'cloud' } });
    await fs.symlink('docs/report.txt', path.join(task.root, 'a-link'));
    // Here 「docs」 became a link to another folder of the same folder.
    await fs.mkdir(path.join(local, 'other'));
    await fs.writeFile(path.join(local, 'other', 'report.txt'), 'report');
    await fs.symlink('other', path.join(local, 'docs'));
    app = startDeskApp(server, { appData: path.join(server.dir, 'app'), chooseFolder: async () => local });
    await chooseWriteBackFolder(app.deps, task.conversationId, CHOOSE);

    const result = await writeBack(app.writeBackDeps(), task.conversationId, local);

    expect(result).toMatchObject({
      status: 'done',
      applied: expect.arrayContaining([{ path: 'a-link', outcome: 'skipped' }, { path: 'z.txt', outcome: 'written', newSha256: sha('cloud') }]),
      excluded: [{ name: 'a-link', reason: 'linkOutside' }],
    });
    expect(await fs.readFile(path.join(local, 'z.txt'), 'utf8')).toBe('cloud');
    expect(fsSync.existsSync(path.join(local, 'a-link'))).toBe(false);
    expect(await fs.readlink(path.join(local, 'docs'))).toBe('other');
    // The receipt was taken: the next write-back has nothing left to write.
    expect(await writeBackPending(app.writeBackDeps())).toEqual([]);
  });

  it('writes every result into a newly selected directory at the same path before sending a receipt', async () => {
    const task = await server.task({ base: {}, files: { 'a.txt': 'first', 'b.txt': 'second' } });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app'), chooseFolder: async () => local });
    await chooseWriteBackFolder(app.deps, task.conversationId, CHOOSE);
    const deps = app.writeBackDeps();
    const interrupted: typeof deps.call = async (method, params) => {
      if (method === 'results.get' && 'path' in params && params.path === 'b.txt') throw new Error('Interrupted');
      return deps.call(method, params);
    };
    await expect(writeBack({ ...deps, call: interrupted }, task.conversationId, local)).rejects.toThrow('Interrupted');
    expect((await fs.readdir(local)).sort()).toEqual(['a.txt', 'notes.txt']);
    await fs.rename(local, path.join(server.dir, 'moved'));
    await fs.mkdir(local);
    await expect(writeBack(deps, task.conversationId, local)).resolves.toMatchObject({ status: 'needsFolder' });

    await chooseWriteBackFolder(app.deps, task.conversationId, CHOOSE);
    const call: typeof deps.call = async (method, params) => {
      if (method === 'results.applied') {
        expect((await fs.readdir(local)).sort()).toEqual(['a.txt', 'b.txt']);
        expect(await fs.readFile(path.join(local, 'a.txt'), 'utf8')).toBe('first');
        expect(await fs.readFile(path.join(local, 'b.txt'), 'utf8')).toBe('second');
      }
      return deps.call(method, params);
    };
    await expect(writeBack({ ...deps, call }, task.conversationId, local)).resolves.toMatchObject({ status: 'done' });
  });

  it('withholds the receipt if the directory is replaced as the turn finishes', async () => {
    const task = await server.task({ base: {}, files: { 'report.txt': 'cloud' } });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app') });
    app.chooseFor(task.conversationId, local);
    const deps = app.writeBackDeps();
    const recorder = { ...deps.recorder, end: async () => {
      await fs.rename(local, path.join(server.dir, 'moved'));
      await fs.mkdir(local);
    } };
    const call: typeof deps.call = async (method, params) => {
      if (method === 'results.applied') throw new Error('Unexpected receipt');
      return deps.call(method, params);
    };

    await expect(writeBack({ ...deps, call, recorder }, task.conversationId, local))
      .resolves.toEqual({ status: 'needsFolder', conversationId: task.conversationId });
  });

  it('resumes only unfinished results when the same directory is selected under its new name', async () => {
    const task = await server.task({ base: {}, files: { 'a.txt': 'first', 'b.txt': 'second' } });
    let selected = local;
    app = startDeskApp(server, { appData: path.join(server.dir, 'app'), chooseFolder: async () => selected });
    await chooseWriteBackFolder(app.deps, task.conversationId, CHOOSE);
    const deps = app.writeBackDeps();
    const interrupted: typeof deps.call = async (method, params) => {
      if (method === 'results.get' && 'path' in params && params.path === 'b.txt') throw new Error('Interrupted');
      return deps.call(method, params);
    };
    await expect(writeBack({ ...deps, call: interrupted }, task.conversationId, local)).rejects.toThrow('Interrupted');
    selected = path.join(server.dir, 'moved');
    await fs.rename(local, selected);
    await chooseWriteBackFolder(app.deps, task.conversationId, CHOOSE);

    const host: typeof deps.host = async (action, params) => {
      if (action === 'writeBack.inspect') expect(params.paths).not.toContain('a.txt');
      return deps.host(action, params);
    };
    await expect(writeBack({ ...deps, host }, task.conversationId, selected)).resolves.toMatchObject({ status: 'done', root: selected });
    expect((await fs.readdir(selected)).sort()).toEqual(['a.txt', 'b.txt', 'notes.txt']);
  });

  it('asks for the list again and writes the newer version when a result is written over on the server during its download', async () => {
    const task = await server.task({ base: {}, files: { 'report.txt': 'first' } });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app') });
    app.chooseFor(task.conversationId, local);
    const deps = app.writeBackDeps();
    let overwritten = false;
    const call = (async (method: string, params: unknown) => {
      const answer = await deps.call(method as never, params as never);
      if (method === 'results.get' && !overwritten) {
        overwritten = true;
        // The task writes into the same file after the computer was offered it.
        await fs.writeFile(path.join(task.root, 'report.txt'), 'fresh');
      }
      return answer;
    }) as typeof deps.call;

    expect(await writeBack({ ...deps, call }, task.conversationId, local)).toMatchObject({ status: 'done', root: local });
    expect(overwritten).toBe(true);
    expect(await fs.readFile(path.join(local, 'report.txt'), 'utf8')).toBe('fresh');
    expect((await fs.readdir(local)).sort()).toEqual(['notes.txt', 'report.txt']);
  });

  it('keeps a version the person saved before the delete, under its own name and with nothing hidden left behind', async () => {
    const task = await server.task({ base: { 'notes.txt': 'notes' }, files: {} });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app') });
    app.chooseFor(task.conversationId, local);
    await fs.writeFile(path.join(local, 'notes.txt'), 'saved by the person');

    expect(await app.host.dispatch('writeBack.remove', request(task.conversationId, local), { serverId: server.session.identity.serverId }))
      .toEqual({ removed: false });
    expect(await fs.readdir(local)).toEqual(['notes.txt']);
    expect(await fs.readFile(path.join(local, 'notes.txt'), 'utf8')).toBe('saved by the person');

    await fs.writeFile(path.join(local, 'notes.txt'), 'notes');
    expect(await app.host.dispatch('writeBack.remove', request(task.conversationId, local), { serverId: server.session.identity.serverId }))
      .toEqual({ removed: true });
    expect(await fs.readdir(local)).toEqual([]);
  });

  it('leaves the file in place and answers with the failure when what it holds cannot be kept for undoing', async () => {
    const task = await server.task({ base: { 'notes.txt': 'notes' }, files: {} });
    const appData = path.join(server.dir, 'app');
    app = startDeskApp(server, { appData });
    app.chooseFor(task.conversationId, local);
    // A file where the turn keeps its copies: the copy cannot be written.
    const turn = path.join(createConversationPaths(appData).changesDir(task.conversationId), LOOP, 'write-back');
    await fs.mkdir(turn, { recursive: true });
    await fs.writeFile(path.join(turn, 'before'), 'in the way');

    await expect(app.host.dispatch('writeBack.remove', { ...request(task.conversationId, local), loopId: LOOP },
      { serverId: server.session.identity.serverId })).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await fs.readdir(local)).toEqual(['notes.txt']);
    expect(await fs.readFile(path.join(local, 'notes.txt'), 'utf8')).toBe('notes');
    expect(app.records.removals()).toEqual([]);
  });

  it('puts an entry left under its hidden name back under its own name when the app stopped in the middle of a delete', async () => {
    const task = await server.task({ base: { 'notes.txt': 'notes' }, files: {} });
    const appData = path.join(server.dir, 'app');
    app = startDeskApp(server, { appData });
    app.chooseFor(task.conversationId, local);
    const original = path.join(local, 'notes.txt');
    const hidden = path.join(local, '.abu-cloud-remove.10000000-0000-4000-8000-000000000003');
    // What a delete leaves when the app stops after moving the file aside and before deleting it.
    await recordRemoval(task.conversationId, hidden, original);
    await fs.rename(original, hidden);
    await app.close();

    app = startDeskApp(server, { appData });
    expect(await app.host.dispatch('writeBack.inspect', { ...request(task.conversationId, local), paths: ['notes.txt'] },
      { serverId: server.session.identity.serverId })).toMatchObject({ rootExists: true, files: { 'notes.txt': { kind: 'file', sha256: sha('notes') } } });
    expect(await fs.readdir(local)).toEqual(['notes.txt']);
    expect(app.records.removals()).toEqual([]);
  });

  it('keeps the new file and the turn backup when the original name was taken during deletion', async () => {
    const task = await server.task({ base: { 'notes.txt': 'notes' }, files: {} });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app') });
    app.chooseFor(task.conversationId, local);
    const original = path.join(local, 'notes.txt');
    const hidden = path.join(local, '.abu-cloud-remove.10000000-0000-4000-8000-000000000003');
    const kept = { conversationId: task.conversationId, loopId: LOOP, root: local, absolute: original, after: { kind: 'absent' } };
    await recordRemoval(task.conversationId, hidden, original);
    await fs.rename(original, hidden);
    await fs.writeFile(original, 'saved by the person');

    const inspect = () => app.host.dispatch('writeBack.inspect', { ...request(task.conversationId, local), paths: ['notes.txt'] },
      { serverId: server.session.identity.serverId });
    await expect(inspect()).resolves.toMatchObject({ rootExists: true });
    expect(await fs.readFile(original, 'utf8')).toBe('saved by the person');
    expect(await fs.readdir(local)).toEqual(['notes.txt']);
    expect(app.records.removals()).toEqual([]);
    await fs.rename(original, path.join(local, 'saved.txt'));
    await expect(app.copies.restore({ ...kept, direction: 'undo', path: original })).resolves.toBe('done');
    expect(await fs.readFile(original, 'utf8')).toBe('notes');
    expect(await fs.readFile(path.join(local, 'saved.txt'), 'utf8')).toBe('saved by the person');
  });

  it.skipIf(process.platform === 'win32')('puts an interrupted delete of a link back as the same link, leaving its target alone', async () => {
    const task = await server.task({ base: {}, files: {} });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app') });
    app.chooseFor(task.conversationId, local);
    const original = path.join(local, 'ref');
    const hidden = path.join(local, '.abu-cloud-remove.10000000-0000-4000-8000-000000000003');
    await fs.symlink('notes.txt', original);
    await recordRemoval(task.conversationId, hidden, original);
    await fs.rename(original, hidden);

    await app.deps.host('writeBack.list', { serverId: app.deps.serverId });
    expect((await fs.lstat(original)).isSymbolicLink()).toBe(true);
    expect(await fs.readlink(original)).toBe('notes.txt');
    expect((await fs.lstat(path.join(local, 'notes.txt'))).nlink).toBe(1);
    expect((await fs.readdir(local)).sort()).toEqual(['notes.txt', 'ref']);
    expect(app.records.removals()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('puts an interrupted delete of a link to a missing file back, and every conversation keeps writing back', async () => {
    const task = await server.task({ base: {}, files: {} });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app') });
    app.chooseFor(task.conversationId, local);
    const original = path.join(local, 'ref');
    const hidden = path.join(local, '.abu-cloud-remove.10000000-0000-4000-8000-000000000003');
    await fs.symlink('missing.txt', original);
    await recordRemoval(task.conversationId, hidden, original);
    await fs.rename(original, hidden);
    const other = await server.task({ base: {}, files: { 'report.txt': 'report' } });
    app.chooseFor(other.conversationId, elsewhere);

    await expect(app.host.dispatch('writeBack.inspect', { ...request(other.conversationId, elsewhere), paths: [] },
      { serverId: server.session.identity.serverId })).resolves.toMatchObject({ rootExists: true });
    expect(await fs.readlink(original)).toBe('missing.txt');
    expect((await fs.readdir(local)).sort()).toEqual(['notes.txt', 'ref']);
    expect(app.records.removals()).toEqual([]);
  });

  it('finishes a put-back the app stopped after copying the file, and keeps no delete in the turn', async () => {
    const task = await server.task({ base: { 'notes.txt': 'notes' }, files: {} });
    const appData = path.join(server.dir, 'app');
    app = startDeskApp(server, { appData });
    app.chooseFor(task.conversationId, local);
    const original = path.join(local, 'notes.txt');
    const hidden = path.join(local, '.abu-cloud-remove.10000000-0000-4000-8000-000000000003');
    await recordRemoval(task.conversationId, hidden, original);
    await fs.rename(original, hidden);
    // The put-back copied the hidden file under its own name; the app stopped before deleting the hidden one.
    await fs.copyFile(hidden, original);

    await app.deps.host('writeBack.list', { serverId: app.deps.serverId });
    expect(await fs.readdir(local)).toEqual(['notes.txt']);
    expect(await fs.readFile(original, 'utf8')).toBe('notes');
    expect(app.records.removals()).toEqual([]);
    const turn = path.join(createConversationPaths(appData).changesDir(task.conversationId), LOOP, 'write-back');
    await expect(fs.access(path.join(turn, 'entries.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('leaves no part of a file under its name when the app stopped while putting it back, and puts it back whole at the next start', async () => {
    const task = await server.task({ base: { 'notes.txt': 'notes' }, files: {} });
    const appData = path.join(server.dir, 'app');
    app = startDeskApp(server, { appData });
    app.chooseFor(task.conversationId, local);
    const original = path.join(local, 'notes.txt');
    const hidden = path.join(local, '.abu-cloud-remove.10000000-0000-4000-8000-000000000003');
    await recordRemoval(task.conversationId, hidden, original);
    await fs.rename(original, hidden);
    await app.close();
    // The app stops halfway through copying the hidden file back.
    app = startDeskApp(server, { appData, publishing: async (_target, staging) => {
      await fs.writeFile(staging, 'no');
      throw new Error('The app stopped');
    } });
    await expect(app.deps.host('writeBack.list', { serverId: app.deps.serverId })).rejects.toThrow('The app stopped');
    expect(await fs.access(original).then(() => true, () => false)).toBe(false);
    const [copy] = app.records.temporaryNames().map((name) => path.basename(name.temporary));
    expect(copy).toMatch(/^\.abu-cloud-save\./u);
    expect((await fs.readdir(local)).sort()).toEqual([path.basename(hidden), copy].sort());
    await app.close();

    app = startDeskApp(server, { appData });
    await app.deps.host('writeBack.list', { serverId: app.deps.serverId });
    expect(await fs.readdir(local)).toEqual(['notes.txt']);
    expect(await fs.readFile(original, 'utf8')).toBe('notes');
    expect(app.records.removals()).toEqual([]);
    expect(app.records.temporaryNames()).toEqual([]);
  });

  it('keeps a file the person saved under the name just before the put-back published the deleted one, and the deleted one in the turn backup', async () => {
    const task = await server.task({ base: { 'notes.txt': 'notes' }, files: {} });
    const original = path.join(local, 'notes.txt');
    // The person saves a file under the free name after the put-back checked it and before it is published.
    let saved = false;
    app = startDeskApp(server, { appData: path.join(server.dir, 'app'), publishing: (target) => {
      if (target !== original || saved) return;
      saved = true;
      fsSync.writeFileSync(target, 'saved by the person', { flag: 'wx' });
    } });
    app.chooseFor(task.conversationId, local);
    const hidden = path.join(local, '.abu-cloud-remove.10000000-0000-4000-8000-000000000003');
    const kept = { conversationId: task.conversationId, loopId: LOOP, root: local, absolute: original, after: { kind: 'absent' } };
    await recordRemoval(task.conversationId, hidden, original);
    await fs.rename(original, hidden);
    await app.deps.host('writeBack.list', { serverId: app.deps.serverId });
    expect(saved).toBe(true);
    expect(await fs.readdir(local)).toEqual(['notes.txt']);
    expect(await fs.readFile(original, 'utf8')).toBe('saved by the person');
    expect(app.records.removals()).toEqual([]);
    await fs.rename(original, path.join(local, 'saved.txt'));
    await expect(app.copies.restore({ ...kept, direction: 'undo', path: original })).resolves.toBe('done');
    expect(await fs.readFile(original, 'utf8')).toBe('notes');
  });

  it.skipIf(process.platform === 'win32')('keeps the new file and the link in the turn backup when the name of a deleted link was taken', async () => {
    const task = await server.task({ base: {}, files: {} });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app') });
    app.chooseFor(task.conversationId, local);
    const original = path.join(local, 'ref');
    const hidden = path.join(local, '.abu-cloud-remove.10000000-0000-4000-8000-000000000003');
    const kept = { conversationId: task.conversationId, loopId: LOOP, root: local, absolute: original, after: { kind: 'absent' } };
    await fs.symlink('missing.txt', original);
    await recordRemoval(task.conversationId, hidden, original);
    await fs.rename(original, hidden);
    await fs.writeFile(original, 'saved by the person');

    await app.deps.host('writeBack.list', { serverId: app.deps.serverId });
    expect(await fs.readFile(original, 'utf8')).toBe('saved by the person');
    expect((await fs.readdir(local)).sort()).toEqual(['notes.txt', 'ref']);
    expect(app.records.removals()).toEqual([]);
    await fs.rename(original, path.join(local, 'saved.txt'));
    await expect(app.copies.restore({ ...kept, direction: 'undo', path: original })).resolves.toBe('done');
    expect(await fs.readlink(original)).toBe('missing.txt');
  });

  it.skipIf(process.platform === 'win32')('puts back a link the person made in place of the file just before it was moved aside', async () => {
    const task = await server.task({ base: { 'notes.txt': 'notes' }, files: {} });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app') });
    app.chooseFor(task.conversationId, local);
    const original = path.join(local, 'notes.txt');
    const addRemoval = app.records.addRemoval;
    app.records.addRemoval = (removal) => {
      addRemoval(removal);
      // The person replaces the file with a link to a missing file between the check and the move.
      fsSync.rmSync(original);
      fsSync.symlinkSync('missing.txt', original);
    };

    await expect(app.host.dispatch('writeBack.remove', { ...request(task.conversationId, local), loopId: LOOP },
      { serverId: server.session.identity.serverId })).resolves.toEqual({ removed: false });
    expect(await fs.readlink(original)).toBe('missing.txt');
    expect(await fs.readdir(local)).toEqual(['notes.txt']);
    expect(app.records.removals()).toEqual([]);
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('retries an interrupted removal after directory permissions are restored', async () => {
    const task = await server.task({ base: { 'notes.txt': 'notes' }, files: {} });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app') });
    app.chooseFor(task.conversationId, local);
    const original = path.join(local, 'notes.txt');
    const hidden = path.join(local, '.abu-cloud-remove.interrupted');
    await recordRemoval(task.conversationId, hidden, original);
    await fs.rename(original, hidden);
    const list = () => app.deps.host('writeBack.list', { serverId: app.deps.serverId });
    await fs.chmod(local, 0o500);
    try {
      await expect(list()).rejects.toMatchObject({ code: 'EACCES' });
      expect(app.records.removals()).toHaveLength(1);
    } finally {
      await fs.chmod(local, 0o700);
    }
    await list();
    expect(await fs.readFile(original, 'utf8')).toBe('notes');
    expect(app.records.removals()).toEqual([]);
  });

  it('leaves the original in place and does not register a deletion interrupted before the rename', async () => {
    const task = await server.task({ base: { 'notes.txt': 'notes' }, files: {} });
    const appData = path.join(server.dir, 'app');
    app = startDeskApp(server, { appData });
    app.chooseFor(task.conversationId, local);
    app.records.addRemoval = () => { throw new Error('Interrupted before rename'); };
    const turn = path.join(createConversationPaths(appData).changesDir(task.conversationId), LOOP, 'write-back');

    await expect(app.host.dispatch('writeBack.remove', { ...request(task.conversationId, local), loopId: LOOP },
      { serverId: server.session.identity.serverId })).rejects.toThrow('Interrupted before rename');
    expect(await fs.readFile(path.join(local, 'notes.txt'), 'utf8')).toBe('notes');
    expect(await fs.readdir(turn)).toEqual(['before']);
  });

  it('keeps the recovery record while the directory is unavailable and restores the original when it returns', async () => {
    const task = await server.task({ base: { 'notes.txt': 'notes' }, files: {} });
    app = startDeskApp(server, { appData: path.join(server.dir, 'app') });
    app.chooseFor(task.conversationId, local);
    const original = path.join(local, 'notes.txt');
    const hidden = path.join(local, '.abu-cloud-remove.10000000-0000-4000-8000-000000000003');
    await recordRemoval(task.conversationId, hidden, original);
    await fs.rename(original, hidden);
    const moved = path.join(server.dir, 'moved');
    await fs.rename(local, moved);
    await fs.mkdir(local);

    const inspect = () => app.host.dispatch('writeBack.inspect', { ...request(task.conversationId, local), paths: ['notes.txt'] },
      { serverId: server.session.identity.serverId });
    await expect(inspect()).resolves.toMatchObject({ rootExists: false });
    expect(app.records.removals()).toHaveLength(1);
    await fs.rmdir(local);
    await fs.rename(moved, local);

    await expect(inspect()).resolves.toMatchObject({ files: { 'notes.txt': { sha256: sha('notes') } } });
    expect(app.records.removals()).toEqual([]);
  });
});

describe('what the app left in a folder when it stopped', () => {
  let server: DeskServer;
  let local: string;

  beforeEach(async () => {
    server = await startDeskServer();
    local = path.join(server.dir, 'desk');
    await fs.mkdir(local);
    await fs.writeFile(path.join(local, 'report.txt'), 'report');
  });

  afterEach(async () => {
    await server.close();
  });

  async function identityOf(folder: string) {
    const stat = await fs.lstat(folder, { bigint: true });
    return { device: String(stat.dev), inode: String(stat.ino) };
  }

  it('neither sends nor lists as left out the names the app writes in a folder for a moment', async () => {
    const app = startDeskApp(server, { appData: path.join(server.dir, 'app') });
    try {
      for (const name of ['.abu-cloud-restore.1', '.abu-cloud-remove.2', '.abu-cloud-save.3', '.abu-cloud-link.4']) {
        await fs.writeFile(path.join(local, name), 'part of a file');
      }
      const scan = await app.deps.host<{ files: Array<{ path: string }>; excluded: unknown[] }>('upload.scan', { serverId: app.deps.serverId, root: local });
      expect(scan.files.map((file) => file.path)).toEqual(['report.txt']);
      expect(scan.excluded).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('puts back an interrupted delete and deletes a half-written copy once the app connects after it starts', async () => {
    const dataDir = path.join(server.dir, 'cloud');
    const libraryRoot = path.join(server.dir, 'library');
    await fs.mkdir(libraryRoot);
    const original = path.join(local, 'notes.txt');
    const hidden = path.join(local, '.abu-cloud-remove.10000000-0000-4000-8000-000000000003');
    const staging = path.join(local, `.abu-cloud-save.${'0'.repeat(64)}`);
    await fs.writeFile(original, 'notes');
    // The app stopped in a delete, after moving the file aside, and while it published another file.
    const identity = await identityOf(local);
    const records = createUploadRecords(dataDir);
    records.addRemoval({ hidden, original, root: local, rootIdentity: identity, parentIdentity: identity, conversationId: randomUUID(), loopId: LOOP });
    await fs.rename(original, hidden);
    records.addTemporaryName(staging, identity);
    await fs.writeFile(staging, 'half of a fi');
    records.close();
    await fs.writeFile(path.join(dataDir, 'server.json'), JSON.stringify({ deviceId: 'desktop', serverId: 'office', serverName: 'Office', serverEndpointId: 'endpoint' }));
    // The network side of the connection; the folders and records are real.
    const native = { LinkEndpoint: { bind: async () => ({
      connect: async () => ({ openBi: async () => ({}), close: () => {} }),
      close: async () => {},
    }) } };
    const host = createCloudHost({
      native, dataDir, libraryRoot, appDataDir: path.join(server.dir, 'app'), publisher: filePublisher(),
      secrets: { get: () => Buffer.alloc(32, 1).toString('base64'), set: () => {} },
      trash: async () => { throw new Error('No undo expected'); }, chooseFolder: async () => null,
      picked: createPickedLocations(dataDir),
    });
    try {
      expect((await fs.readdir(local)).sort()).toEqual([path.basename(hidden), path.basename(staging), 'report.txt'].sort());
      await host.dispatch('link.open', { serverId: 'office' });
      expect((await fs.readdir(local)).sort()).toEqual(['notes.txt', 'report.txt']);
      expect(await fs.readFile(original, 'utf8')).toBe('notes');
    } finally {
      await host.dispose();
    }
    const after = createUploadRecords(dataDir);
    expect(after.removals()).toEqual([]);
    expect(after.temporaryNames()).toEqual([]);
    after.close();
  });
});
