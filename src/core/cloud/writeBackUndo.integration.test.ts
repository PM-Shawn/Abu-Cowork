import * as nodeFs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchTurnCopies } from '../../../electron/cloud/writeBackCopies.cjs';
import { startDeskApp, startDeskServer, type DeskApp, type DeskServer } from '@/test/cloudDesktop';
import type { CloudAction } from './bridge';

// Undoing a cloud task's write-back (tech plan §11.2): every file it overwrote, deleted or
// created can be undone whatever its size. The renderer's turn of changes, its undo and the
// main process's copies run for real over one disk; only the shell bridges are replaced by
// calls into the same main-process code.

const disk = vi.hoisted(() => ({ appData: '', home: '' }));

/** The file system module the main process requires, so a test can make one of its calls fail as a disk or a stop would. */
const mainFs: typeof import('node:fs/promises') = createRequire(import.meta.url)('node:fs/promises');

vi.mock('@tauri-apps/api/path', () => ({
  appDataDir: async () => disk.appData,
  homeDir: async () => disk.home,
}));

async function present(target: string): Promise<boolean> {
  return nodeFs.lstat(target).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

async function entryOf(target: string) {
  const info = await nodeFs.stat(target);
  return { isFile: info.isFile(), isDirectory: info.isDirectory(), isSymlink: false, size: info.size, mtime: info.mtime };
}

/** The host's atomic write (`electron/fsHost.cjs` `writeAtomic`): it makes the parent folder. */
async function writeAtomically(target: string, bytes: Uint8Array | string): Promise<void> {
  await nodeFs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  await nodeFs.writeFile(temporary, bytes);
  await nodeFs.rename(temporary, target);
}

// The conversation directory and the user's files, as plugin-fs and the fs bridge reach them in the app.
vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: present,
  mkdir: (target: string, options?: { recursive?: boolean }) => nodeFs.mkdir(target, options).then(() => undefined),
  readFile: async (target: string) => new Uint8Array(await nodeFs.readFile(target)),
  readTextFile: (target: string) => nodeFs.readFile(target, 'utf8'),
  writeFile: (target: string, bytes: Uint8Array) => nodeFs.writeFile(target, bytes),
  writeTextFile: (target: string, text: string) => nodeFs.writeFile(target, text),
  remove: (target: string, options?: { recursive?: boolean }) => nodeFs.rm(target, { recursive: options?.recursive ?? false }),
  readDir: async (target: string) => (await nodeFs.readdir(target, { withFileTypes: true }))
    .map((item) => ({ name: item.name, isDirectory: item.isDirectory(), isFile: item.isFile(), isSymlink: item.isSymbolicLink() })),
  stat: entryOf,
  lstat: async (target: string) => ({ isSymlink: (await nodeFs.lstat(target)).isSymbolicLink() }),
}));
vi.mock('@/core/tools/fsBridge', () => ({
  exists: present,
  stat: entryOf,
  readFile: async (target: string) => new Uint8Array(await nodeFs.readFile(target)),
  readTextFile: (target: string) => nodeFs.readFile(target, 'utf8'),
}));
vi.mock('@/utils/atomicFs', () => ({
  atomicWrite: writeAtomically,
  writeFileAtomic: writeAtomically,
}));
// The workspace list is over its limit: the turn compares what was captured and what the write-back kept.
vi.mock('@/core/files/workspaceFiles', () => ({
  listConversationWorkspaceFiles: async (_conversationId: string, root: string) => ({ root, files: [], exceeded: true }),
}));

/** Over 5 MiB, past every copy size of the file tools. */
const SIZE = 5 * 1024 * 1024 + 4096;
const ORIGINAL = 'o'.repeat(SIZE);
const CLOUD = 'c'.repeat(SIZE);
const MINE = 'm'.repeat(SIZE);

type Modules = {
  writeBack: typeof import('./writeBack');
  changes: typeof import('@/core/session/turnChanges');
  undo: typeof import('@/core/session/turnUndo');
};

describe('undoing a write-back', () => {
  let server: DeskServer;
  let app: DeskApp;
  let local: string;
  let modules: Modules;
  let pick: string | null;
  const authorize = async () => true;

  beforeEach(async () => {
    server = await startDeskServer();
    local = path.join(server.dir, 'desk');
    await nodeFs.mkdir(local);
    disk.appData = path.join(server.dir, 'app');
    disk.home = path.join(server.dir, 'home');
    pick = null;
    app = startDeskApp(server, { appData: disk.appData, chooseFolder: async () => pick });
    // The window reaches the main process over `abu:cloud`: requests and answers are copies.
    (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = {
      cloud: async (action: CloudAction, request: Record<string, unknown>) => ({
        ok: true, value: structuredClone(await dispatchTurnCopies(app.copies, action, structuredClone(request))),
      }),
    };
    vi.resetModules();
    modules = {
      writeBack: await import('./writeBack'),
      changes: await import('@/core/session/turnChanges'),
      undo: await import('@/core/session/turnUndo'),
    };
  });

  afterEach(async () => {
    delete (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__;
    modules.changes.__testing.setConversationCopyLimit();
    await app.close();
    await server.close();
  });

  async function writeBackTask(base: Record<string, string>, files: Record<string, string>) {
    const task = await server.task({ base, files });
    app.chooseFor(task.conversationId, local);
    const result = await modules.writeBack.writeBack(app.writeBackDeps(modules.writeBack.turnRecorder), task.conversationId, local);
    if (result.status !== 'done' || result.loopId === null) throw new Error('The write-back changed nothing');
    return { conversationId: task.conversationId, loopId: result.loopId };
  }

  const read = (name: string) => nodeFs.readFile(path.join(local, name), 'utf8');

  it('restores a file over 5 MiB the write-back replaced, and puts the cloud version back', async () => {
    await nodeFs.writeFile(path.join(local, 'big.bin'), ORIGINAL);
    const { conversationId, loopId } = await writeBackTask({ 'big.bin': ORIGINAL }, { 'big.bin': CLOUD });
    expect(await read('big.bin')).toBe(CLOUD);

    expect((await modules.changes.readTurnIndex(conversationId))[loopId]).toMatchObject({ restorable: 1, writeBack: true });
    await expect(modules.undo.planTurnUndo(conversationId, loopId, 'undo', { authorize })).resolves.toEqual({
      willRestore: [{ path: `${local}/big.bin`, display: 'big.bin', action: 'write-before' }],
      wontRestore: [],
    });
    await expect(modules.undo.undoTurn(conversationId, loopId, { authorize })).resolves.toEqual({ done: 1, notDone: [] });
    expect(await read('big.bin')).toBe(ORIGINAL);

    await expect(modules.undo.reapplyTurn(conversationId, loopId, { authorize })).resolves.toEqual({ done: 1, notDone: [] });
    expect(await read('big.bin')).toBe(CLOUD);
  });

  it('puts back a file over 5 MiB the write-back deleted', async () => {
    await nodeFs.writeFile(path.join(local, 'old.bin'), ORIGINAL);
    const { conversationId, loopId } = await writeBackTask({ 'old.bin': ORIGINAL }, {});
    expect(await present(path.join(local, 'old.bin'))).toBe(false);

    await expect(modules.undo.undoTurn(conversationId, loopId, { authorize })).resolves.toEqual({ done: 1, notDone: [] });
    expect(await read('old.bin')).toBe(ORIGINAL);
  });

  it('puts back a file the write-back deleted on a disk that makes no hard links', async () => {
    await nodeFs.writeFile(path.join(local, 'old.bin'), ORIGINAL);
    const { conversationId, loopId } = await writeBackTask({ 'old.bin': ORIGINAL }, {});
    const link = vi.spyOn(mainFs, 'link').mockRejectedValue(Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' }));
    try {
      await expect(modules.undo.undoTurn(conversationId, loopId, { authorize })).resolves.toEqual({ done: 1, notDone: [] });
      expect(link).not.toHaveBeenCalled();
    } finally {
      link.mockRestore();
    }
    expect(await read('old.bin')).toBe(ORIGINAL);
    expect(await nodeFs.readdir(local)).toEqual(['old.bin']);
  });

  it('leaves no part of a deleted file in the folder when the app stopped while putting it back, and clears its copy at the next start', async () => {
    await nodeFs.writeFile(path.join(local, 'old.bin'), ORIGINAL);
    const { conversationId, loopId } = await writeBackTask({ 'old.bin': ORIGINAL }, {});
    // The app stops halfway through copying the kept file into the folder.
    const copyFile = vi.spyOn(mainFs, 'copyFile').mockImplementationOnce(async (_source, target) => {
      await mainFs.writeFile(target, ORIGINAL.slice(0, SIZE / 2));
      throw new Error('The app stopped');
    });
    try {
      await modules.undo.undoTurn(conversationId, loopId, { authorize }).catch(() => null);
    } finally {
      copyFile.mockRestore();
    }
    expect(await present(path.join(local, 'old.bin'))).toBe(false);

    await app.close();
    app = startDeskApp(server, { appData: disk.appData, chooseFolder: async () => pick });
    await expect(modules.undo.planTurnUndo(conversationId, loopId, 'undo', { authorize })).resolves.toEqual({
      willRestore: [{ path: `${local}/old.bin`, display: 'old.bin', action: 'put-back' }],
      wontRestore: [],
    });
    expect(await nodeFs.readdir(local)).toEqual([]);
    await expect(modules.undo.undoTurn(conversationId, loopId, { authorize })).resolves.toEqual({ done: 1, notDone: [] });
    expect(await read('old.bin')).toBe(ORIGINAL);
    expect(await nodeFs.readdir(local)).toEqual(['old.bin']);
  });

  it('treats a replacement directory as missing when undoing a cloud deletion', async () => {
    await nodeFs.writeFile(path.join(local, 'old.bin'), ORIGINAL);
    const { conversationId, loopId } = await writeBackTask({ 'old.bin': ORIGINAL }, {});
    const original = path.join(server.dir, 'original');
    await nodeFs.rename(local, original);
    await nodeFs.mkdir(local);

    await expect(modules.undo.planTurnUndo(conversationId, loopId, 'undo', { authorize })).resolves.toEqual({
      willRestore: [],
      wontRestore: [{ path: `${local}/old.bin`, display: 'old.bin', reason: 'folder-gone' }],
    });
    expect(await nodeFs.readdir(local)).toEqual([]);

    await nodeFs.rmdir(local);
    await nodeFs.rename(original, local);
    await expect(modules.undo.undoTurn(conversationId, loopId, { authorize })).resolves.toEqual({ done: 1, notDone: [] });
    expect(await read('old.bin')).toBe(ORIGINAL);
  });

  it('restores at the same directory after it is moved and selected, using the original backup', async () => {
    await nodeFs.mkdir(path.join(local, 'sub'));
    await nodeFs.writeFile(path.join(local, 'sub', 'old.bin'), ORIGINAL);
    const { conversationId, loopId } = await writeBackTask({ 'sub/old.bin': ORIGINAL }, {});
    const moved = path.join(server.dir, 'moved');
    await nodeFs.rename(local, moved);
    await nodeFs.mkdir(local);
    const destination = path.join(moved, 'sub', 'old.bin');
    const authorizeSelected = vi.fn(async (target: string) => target === destination);
    const options = { authorize: authorizeSelected, chooseMovedFolder: true };

    await expect(modules.undo.planTurnUndo(conversationId, loopId, 'undo', options)).resolves.toMatchObject({
      willRestore: [], wontRestore: [expect.objectContaining({ reason: 'folder-gone' })],
    });
    pick = local;
    await expect(modules.undo.planTurnUndo(conversationId, loopId, 'undo', options)).resolves.toMatchObject({
      willRestore: [], wontRestore: [expect.objectContaining({ reason: 'folder-gone' })],
    });
    expect(await nodeFs.readdir(local)).toEqual([]);

    pick = moved;
    await expect(modules.undo.planTurnUndo(conversationId, loopId, 'undo', options)).resolves.toMatchObject({
      willRestore: [expect.objectContaining({ path: destination, action: 'put-back' })], wontRestore: [],
    });
    expect(await present(destination)).toBe(false);
    await expect(modules.undo.undoTurn(conversationId, loopId, options)).resolves.toEqual({ done: 1, notDone: [] });
    expect(authorizeSelected).toHaveBeenLastCalledWith(destination, true);
    expect(await nodeFs.readFile(destination, 'utf8')).toBe(ORIGINAL);
    expect(await nodeFs.readdir(local)).toEqual([]);
  });

  it('moves a file over 5 MiB the write-back created to the trash', async () => {
    const { conversationId, loopId } = await writeBackTask({}, { 'new.bin': CLOUD });
    expect(await read('new.bin')).toBe(CLOUD);

    await expect(modules.undo.planTurnUndo(conversationId, loopId, 'undo', { authorize })).resolves.toEqual({
      willRestore: [{ path: `${local}/new.bin`, display: 'new.bin', action: 'trash' }],
      wontRestore: [],
    });
    await expect(modules.undo.undoTurn(conversationId, loopId, { authorize })).resolves.toEqual({ done: 1, notDone: [] });
    expect(await nodeFs.readdir(local)).toEqual([]);
    expect(await nodeFs.readdir(app.trashDir)).toEqual([expect.stringMatching(/new\.bin$/u)]);
  });

  it('moves the cloud copy saved beside a changed file to the trash and leaves the person\'s file', async () => {
    await nodeFs.writeFile(path.join(local, 'doc.bin'), MINE);
    const { conversationId, loopId } = await writeBackTask({ 'doc.bin': ORIGINAL }, { 'doc.bin': CLOUD });
    expect((await nodeFs.readdir(local)).sort()).toEqual(['doc.bin', 'doc（云端）.bin']);

    await expect(modules.undo.planTurnUndo(conversationId, loopId, 'undo', { authorize })).resolves.toEqual({
      willRestore: [{ path: `${local}/doc（云端）.bin`, display: 'doc（云端）.bin', action: 'trash' }],
      wontRestore: [],
    });
    await expect(modules.undo.undoTurn(conversationId, loopId, { authorize })).resolves.toEqual({ done: 1, notDone: [] });
    expect(await nodeFs.readdir(local)).toEqual(['doc.bin']);
    expect(await read('doc.bin')).toBe(MINE);
  });

  it('leaves a file the person changed after the write-back as it is', async () => {
    await nodeFs.writeFile(path.join(local, 'big.bin'), ORIGINAL);
    const { conversationId, loopId } = await writeBackTask({ 'big.bin': ORIGINAL }, { 'big.bin': CLOUD });
    await nodeFs.writeFile(path.join(local, 'big.bin'), MINE);

    await expect(modules.undo.planTurnUndo(conversationId, loopId, 'undo', { authorize })).resolves.toEqual({
      willRestore: [],
      wontRestore: [{ path: `${local}/big.bin`, display: 'big.bin', reason: 'changed-since' }],
    });
    expect(await read('big.bin')).toBe(MINE);
  });

  it('keeps the copies past the copy limit for as long as the turn\'s record, and removes them with it', async () => {
    modules.changes.__testing.setConversationCopyLimit(0);
    await nodeFs.writeFile(path.join(local, 'big.bin'), ORIGINAL);
    const { conversationId, loopId } = await writeBackTask({ 'big.bin': ORIGINAL }, { 'big.bin': CLOUD });
    // A later turn of the file tools keeps a copy over the limit: the oldest turns lose theirs.
    await nodeFs.writeFile(path.join(local, 'note.md'), 'one\n');
    await modules.changes.beginTurn(conversationId, 'loop-tools', local);
    await modules.changes.captureBefore('loop-tools', path.join(local, 'note.md'));
    await nodeFs.writeFile(path.join(local, 'note.md'), 'two\n');
    await modules.changes.endTurn('loop-tools');

    const copies = path.join(disk.appData, 'conversations', conversationId, 'changes', loopId, 'write-back');
    const index = await modules.changes.readTurnIndex(conversationId);
    expect(index[loopId]).toMatchObject({ restorable: 1, writeBack: true });
    expect(index['loop-tools'].restorable).toBeUndefined();
    expect(await present(path.join(copies, 'entries.json'))).toBe(true);
    await expect(modules.undo.undoTurn(conversationId, loopId, { authorize })).resolves.toEqual({ done: 1, notDone: [] });
    expect(await read('big.bin')).toBe(ORIGINAL);

    await modules.changes.forgetTurns(conversationId, [loopId]);
    expect(await present(copies)).toBe(false);
  });

  it('keeps what a write-back changed when the app stopped before the turn was settled', async () => {
    await nodeFs.writeFile(path.join(local, 'old.bin'), ORIGINAL);
    const task = await server.task({ base: { 'old.bin': ORIGINAL }, files: {} });
    app.chooseFor(task.conversationId, local);
    // The app stops after the delete: the turn was never ended, so nothing settled it.
    const stopped = { begin: async () => {}, capture: async () => {}, end: async () => { throw new Error('The app stopped'); } };
    await expect(modules.writeBack.writeBack(app.writeBackDeps(stopped), task.conversationId, local)).rejects.toThrow('The app stopped');
    expect(await present(path.join(local, 'old.bin'))).toBe(false);

    vi.resetModules();
    const changes = await import('@/core/session/turnChanges');
    const undo = await import('@/core/session/turnUndo');
    const index = await changes.readTurnIndex(task.conversationId);
    const [loopId] = Object.keys(index);
    expect(index[loopId]).toMatchObject({ restorable: 1, writeBack: true });
    await expect(undo.undoTurn(task.conversationId, loopId, { authorize })).resolves.toEqual({ done: 1, notDone: [] });
    expect(await read('old.bin')).toBe(ORIGINAL);
  });
});
