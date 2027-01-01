import { randomUUID } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RerunPlan } from '@abu/protocol';
import { dispatchTurnCopies } from '../../../electron/cloud/writeBackCopies.cjs';
import { markWriteBackPending } from '../../../server/src/daemon/workspaces';
import { sha, startDeskApp, startDeskServer, type DeskApp, type DeskServer, type Publishing } from '@/test/cloudDesktop';
import { newOperation } from '@/test/cloudOperations';
import type { CloudAction } from './bridge';
import type { OperationRound } from './operationRounds';
import { changedOperation, openedOperation, type Operation, type OperationChange, type OwnFiles, type RestoredFiles } from './operations';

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
  /** What happens in the folder while a file is published, between its staged copy and the rename. */
  let publishing: Publishing | null;
  const authorize = async () => true;
  const startApp = () => startDeskApp(server, {
    appData: disk.appData, chooseFolder: async () => pick, publishing: (target, staging) => publishing?.(target, staging),
  });

  beforeEach(async () => {
    server = await startDeskServer();
    local = path.join(server.dir, 'desk');
    await nodeFs.mkdir(local);
    disk.appData = path.join(server.dir, 'app');
    disk.home = path.join(server.dir, 'home');
    pick = null;
    publishing = null;
    app = startApp();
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

  // After the app starts again the conversation is not loaded, and a folder picked in place of a
  // moved one is not its workspace: the write-back is still recorded as a turn of that conversation.
  it('records the write-back of a conversation that is not open, into a folder that is not its workspace', async () => {
    const { useChatStore } = await import('@/stores/chatStore');
    await nodeFs.writeFile(path.join(local, 'notes.txt'), 'notes');
    const { conversationId, loopId } = await writeBackTask({ 'notes.txt': 'notes' }, { 'notes.txt': 'cloud', 'new.txt': 'new' });
    expect(useChatStore.getState().conversations[conversationId]).toBeUndefined();
    expect(await read('notes.txt')).toBe('cloud');
    expect(await read('new.txt')).toBe('new');
    expect((await modules.changes.readTurnIndex(conversationId))[loopId]).toMatchObject({ writeBack: true, restorable: 2 });
  });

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
    publishing = async (_target, staging) => {
      await nodeFs.truncate(staging, SIZE / 2);
      throw new Error('The app stopped');
    };
    await modules.undo.undoTurn(conversationId, loopId, { authorize }).catch(() => null);
    publishing = null;
    expect(await present(path.join(local, 'old.bin'))).toBe(false);
    const [staging] = await nodeFs.readdir(local);
    expect(staging).toMatch(/^\.abu-cloud-save\./u);
    expect(app.records.temporaryNames().map((name) => name.temporary)).toEqual([path.join(local, staging)]);

    await app.close();
    app = startApp();
    await expect(modules.undo.planTurnUndo(conversationId, loopId, 'undo', { authorize })).resolves.toEqual({
      willRestore: [{ path: `${local}/old.bin`, display: 'old.bin', action: 'put-back' }],
      wontRestore: [],
    });
    expect(await nodeFs.readdir(local)).toEqual([]);
    expect(app.records.temporaryNames()).toEqual([]);
    await expect(modules.undo.undoTurn(conversationId, loopId, { authorize })).resolves.toEqual({ done: 1, notDone: [] });
    expect(await read('old.bin')).toBe(ORIGINAL);
    expect(await nodeFs.readdir(local)).toEqual(['old.bin']);
  });

  it('keeps a file the person saved under the name of a deleted file just before the undo published it there', async () => {
    await nodeFs.writeFile(path.join(local, 'old.bin'), ORIGINAL);
    const { conversationId, loopId } = await writeBackTask({ 'old.bin': ORIGINAL }, {});
    // The person saves a file under the free name after the undo checked it and before it is published.
    publishing = (target) => {
      if (target === path.join(local, 'old.bin')) fsSync.writeFileSync(target, MINE, { flag: 'wx' });
    };
    await expect(modules.undo.undoTurn(conversationId, loopId, { authorize })).resolves.toEqual({ done: 0, notDone: [] });
    expect(await read('old.bin')).toBe(MINE);
    expect(await nodeFs.readdir(local)).toEqual(['old.bin']);
    expect(app.records.temporaryNames()).toEqual([]);
  });

  it('keeps a version the person saved over a replaced file just before the undo published the earlier one', async () => {
    await nodeFs.writeFile(path.join(local, 'big.bin'), ORIGINAL);
    const { conversationId, loopId } = await writeBackTask({ 'big.bin': ORIGINAL }, { 'big.bin': CLOUD });
    publishing = (target) => {
      if (target === path.join(local, 'big.bin')) fsSync.writeFileSync(target, MINE);
    };
    await expect(modules.undo.undoTurn(conversationId, loopId, { authorize })).resolves.toEqual({ done: 0, notDone: [] });
    expect(await read('big.bin')).toBe(MINE);
    expect(await nodeFs.readdir(local)).toEqual(['big.bin']);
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
    // The conversation is not loaded here, so the turn takes the folder when it ends, as a write-back's does.
    await modules.changes.beginTurn(conversationId, 'loop-tools', null);
    await modules.changes.captureBefore('loop-tools', path.join(local, 'note.md'));
    await nodeFs.writeFile(path.join(local, 'note.md'), 'two\n');
    await modules.changes.endTurn('loop-tools', { workspacePath: local });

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
    const stopped = {
      conversationOf: (conversationId: string) => conversationId,
      begin: async () => {}, capture: async () => {}, end: async () => { throw new Error('The app stopped'); },
    };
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

  // A redo takes the results of the turns that leave back out of the folder: from the copies of
  // their write-backs here, and with the content the server restored for a conversation there.
  describe('for a redo of the runs whose results it wrote', () => {
    let restore: typeof import('./folderRestore');
    let redo: typeof import('@/core/session/redoRestore');
    let store: typeof import('@/stores/cloudTaskStore');
    let toasts: typeof import('@/stores/toastStore');
    let task: { conversationId: string; root: string };

    beforeEach(async () => {
      restore = await import('./folderRestore');
      redo = await import('@/core/session/redoRestore');
      store = await import('@/stores/cloudTaskStore');
      toasts = await import('@/stores/toastStore');
    });

    async function put(root: string, files: Record<string, string | null>) {
      for (const [name, content] of Object.entries(files)) {
        if (content === null) await nodeFs.rm(path.join(root, name));
        else await nodeFs.writeFile(path.join(root, name), content);
      }
    }
    /** What the folder holds, by name. */
    const folder = async () => Object.fromEntries(await Promise.all((await nodeFs.readdir(local)).sort().map(async name => [name, await read(name)])));

    async function sent(files: Record<string, string>) {
      await put(local, files);
      task = await server.task({ base: files, files });
      app.chooseFor(task.conversationId, local);
    }
    /** A run in the cloud changes the task's folder. */
    async function ran(runId: string, files: Record<string, string | null>) {
      await put(task.root, files);
      server.store.db.prepare("INSERT INTO runs(id, conversation_id, source, state, ended_at) VALUES(?, ?, 'user', 'finished', 1)").run(runId, task.conversationId);
      markWriteBackPending(server.store, task.conversationId);
    }
    /** The results come into the folder of this computer, and the conversation shows them. */
    async function written(): Promise<string> {
      const result = await modules.writeBack.writeBack(app.writeBackDeps(modules.writeBack.turnRecorder), task.conversationId, local);
      store.showWriteBackInConversation(task.conversationId, result);
      if (result.status !== 'done' || result.loopId === null) throw new Error('The write-back changed nothing');
      return result.loopId;
    }
    /** A turn on this computer changes the folder. */
    async function ranHere(loopId: string, files: Record<string, string>) {
      await modules.changes.beginTurn(task.conversationId, loopId, null);
      for (const name of Object.keys(files)) await modules.changes.captureBefore(loopId, path.join(local, name));
      await put(local, files);
      await modules.changes.endTurn(loopId, { workspacePath: local });
    }

    const side = (content: string | null) => (content === null ? { kind: 'absent' as const } : { kind: 'file' as const, sha256: sha(content) });
    /** The server gives each file the content named here, null for a file it deletes. */
    function planOf(targets: Record<string, string | null>, wontRestore: RerunPlan['wontRestore'] = []): RerunPlan {
      return {
        version: { seq: 1, contentRevision: 1 }, laterTurns: 0, wontRestore,
        willRestore: Object.entries(targets).map(([name, content]) => ({
          path: name, exists: true, target: content === null ? { kind: 'absent' } : { kind: 'file', sha256: sha(content), size: content.length },
        })),
      };
    }
    const planned = (plan: RerunPlan, runs: string[]) => restore.planInFolder(plan, task.conversationId, local, runs, { authorize });
    const shows = () => (store.useCloudTaskStore.getState().writeBackTurns[task.conversationId] ?? []).map(({ loopId, runIds }) => [loopId, runIds]);

    /** The record that follows a rerun the server carried out, and the round that takes its steps. */
    function record(files: OwnFiles['files'], runs: string[], contents: Record<string, string>, root: string | null = local) {
      const op = openedOperation(newOperation('restoreFiles', 1, {
        conversation: task.conversationId, ownFiles: { conversationId: task.conversationId, runs, ...(root !== null && { root }), files },
      }), 1, randomUUID());
      const reports: RestoredFiles[] = [];
      const round = {
        read: vi.fn(async (_op: Operation, _method: string, { path: name }: { path: string }) => ({ data: Buffer.from(contents[name]).toString('base64'), executable: false })),
        change: async (before: Operation, change: OperationChange) => {
          if (change.event === 'filesRestored') reports.push(change.files);
          return changedOperation(before, change);
        },
      };
      return { reports, round, step: () => restore.restoreFiles.step(op, round as unknown as OperationRound) };
    }
    const notices = () => toasts.useToastStore.getState().toasts.map(({ title }) => title);

    it('takes the results of the last run out, and an earlier write-back can still be undone', async () => {
      await sent({ 'a.md': 'a0' });
      await ran('r1', { 'a.md': 'a1', 'b.md': 'b1' });
      const first = await written();
      await ran('r2', { 'a.md': 'a2', 'c.md': 'c2' });
      const second = await written();
      expect(shows()).toEqual([[first, ['r1']], [second, ['r2']]]);

      const { shown, files } = await planned(planOf({ 'a.md': 'a1', 'c.md': null }), ['r2']);
      expect(shown).toEqual({ wontRestore: [], willRestore: [
        { path: 'a.md', display: 'a.md', action: 'write-before' }, { path: 'c.md', display: 'c.md', action: 'trash' },
      ] });
      expect(files).toEqual([{ path: 'a.md', now: side('a2'), target: side('a1') }, { path: 'c.md', now: side('c2'), target: side(null) }]);

      const { step, reports } = record(files, ['r2'], { 'a.md': 'a1' });
      await step();
      expect(reports).toEqual([[{ path: 'a.md', outcome: 'restored' }, { path: 'c.md', outcome: 'restored' }]]);
      expect(await folder()).toEqual({ 'a.md': 'a1', 'b.md': 'b1' });
      expect(await nodeFs.readdir(app.trashDir)).toEqual([expect.stringMatching(/c\.md$/u)]);
      expect(shows()).toEqual([[first, ['r1']]]);
      expect(Object.keys(await modules.changes.readTurnIndex(task.conversationId))).toEqual([first]);
      expect(notices()).toEqual([]);
      await expect(modules.undo.undoTurn(task.conversationId, first, { authorize })).resolves.toEqual({ done: 2, notDone: [] });
      expect(await folder()).toEqual({ 'a.md': 'a0' });
    });

    it('gives a file of a write-back for several runs what the server knows it held between them', async () => {
      await sent({ 'a.md': 'a0', 'same.md': 's0' });
      await ran('r1', { 'a.md': 'a1', 'b.md': 'b1' });
      await ran('r2', { 'a.md': 'a2', 'c.md': 'c2', 'same.md': 's2' });
      const both = await written();
      expect(shows()).toEqual([[both, ['r1', 'r2']]]);
      const runs = ['r2'];
      const { files } = await planned(planOf({ 'a.md': 'a1', 'c.md': null, 'same.md': 's0' }), runs);
      expect(files.map(({ target }) => target)).toEqual([side('a1'), side(null), side('s0')]);

      await record(files, runs, { 'a.md': 'a1', 'same.md': 's0' }).step();
      expect(await folder()).toEqual({ 'a.md': 'a1', 'b.md': 'b1', 'same.md': 's0' });
      expect(shows()).toEqual([[both, ['r1']]]);
      // What it still shows is what the run that stays has changed.
      const kept = await modules.changes.readTurnChanges(task.conversationId, both);
      expect(kept?.files.map(({ path: name }) => path.basename(name)).sort()).toEqual(['a.md', 'b.md']);
      await expect(modules.undo.undoTurn(task.conversationId, both, { authorize })).resolves.toEqual({ done: 2, notDone: [] });
      expect(await folder()).toEqual({ 'a.md': 'a0', 'same.md': 's0' });
    });

    it('leaves a file alone that the person changed, before the question or after it', async () => {
      await sent({ 'a.md': 'a0', 'b.md': 'b0' });
      await ran('r1', { 'a.md': 'a1', 'b.md': 'b1' });
      await written();
      const plan = planOf({ 'a.md': 'a0', 'b.md': 'b0' });
      await put(local, { 'a.md': 'mine' });
      const asked = await planned(plan, ['r1']);
      expect(asked.shown.wontRestore).toEqual([{ path: 'a.md', display: 'a.md', reason: 'changed-since' }]);
      expect(asked.files.map(({ path: name }) => name)).toEqual(['b.md']);

      await put(local, { 'b.md': 'mine too' });
      const { step, reports } = record(asked.files, ['r1'], { 'b.md': 'b0' });
      await step();
      expect(reports).toEqual([[{ path: 'b.md', outcome: 'kept' }]]);
      expect(await folder()).toEqual({ 'a.md': 'mine', 'b.md': 'mine too' });
      expect(notices()).toEqual(['0 restored, 1 not restored']);
      expect(shows()).toEqual([]);

      // The next results of the file meet the person's version: both are kept.
      await ran('r3', { 'a.md': 'a3' });
      await written();
      expect(await folder()).toMatchObject({ 'a.md': 'mine', 'a（云端）.md': 'a3', 'b.md': 'mine too' });
    });

    it('goes on with the other files after the app stopped in the middle', async () => {
      await sent({ 'a.md': 'a0', 'b.md': 'b0' });
      await ran('r1', { 'a.md': 'a1', 'b.md': 'b1' });
      await written();
      const { files } = await planned(planOf({ 'a.md': 'a0', 'b.md': 'b0' }), ['r1']);
      const { step, round, reports } = record(files, ['r1'], { 'a.md': 'a0', 'b.md': 'b0' });
      round.read.mockImplementationOnce(round.read.getMockImplementation()!).mockRejectedValueOnce(new Error('The app stopped'));
      await expect(step()).rejects.toThrow('The app stopped');
      expect(await folder()).toEqual({ 'a.md': 'a0', 'b.md': 'b1' });
      expect(shows()).toHaveLength(1);

      await step();
      expect(reports).toEqual([[{ path: 'a.md', outcome: 'restored' }, { path: 'b.md', outcome: 'restored' }]]);
      expect(await folder()).toEqual({ 'a.md': 'a0', 'b.md': 'b0' });
      expect(shows()).toEqual([]);
    });

    it('restores a file only when both sides give it the same content', async () => {
      await sent({ 'a.md': 'a0', 'b.md': 'b0' });
      await ranHere('here', { 'a.md': 'a1', 'n.md': 'n1' });
      const { shown, files } = await planned(planOf({ 'a.md': 'other', 'b.md': 'b0', 'gone.md': 'g0' }, [{ path: 'big.md', reason: 'too-large' }]), ['here']);
      expect(files).toEqual([{ path: 'b.md', now: side('b0'), target: side('b0') }]);
      expect(shown.wontRestore).toEqual([
        { path: 'a.md', display: 'a.md', reason: 'not-on-server' }, { path: 'big.md', display: 'big.md', reason: 'too-large' },
        { path: 'gone.md', display: 'gone.md', reason: 'changed-since' }, { path: 'n.md', display: 'n.md', reason: 'not-on-server' },
      ]);

      const refused = await restore.planInFolder(planOf({ 'a.md': 'a0' }), task.conversationId, local, ['here'], { authorize: async () => false });
      expect(refused.shown.wontRestore[0]).toEqual({ path: 'a.md', display: 'a.md', reason: 'not-authorized' });
      await nodeFs.rename(local, path.join(server.dir, 'moved'));
      expect((await planned(planOf({ 'b.md': 'b0' }), [])).shown.wontRestore).toEqual([{ path: 'b.md', display: 'b.md', reason: 'folder-gone' }]);
    });

    it('forgets the turns that left and changes no file when the person keeps the files as they are', async () => {
      await sent({ 'a.md': 'a0' });
      await ran('r1', { 'a.md': 'a1' });
      await written();
      await restore.forgetRemovedTurns(task.conversationId, ['r1']);
      expect(await folder()).toEqual({ 'a.md': 'a1' });
      expect(shows()).toEqual([]);
      expect(await modules.changes.readTurnIndex(task.conversationId)).toEqual({});
    });

    it('tells the server of its own files alone when the task has no folder here', async () => {
      await sent({});
      const { step, round, reports } = record([{ path: 'a.md', now: side('a0'), target: side('a0') }], ['r1'], {}, null);
      await step();
      expect(reports).toEqual([[{ path: 'a.md', outcome: 'restored' }]]);
      expect(round.read).not.toHaveBeenCalled();
      expect(await folder()).toEqual({});
    });

    describe('in a conversation that moved back', () => {
      const removed = async (runs: string[]) => {
        const { removedChanges } = await import('@/utils/rewindImpact');
        const { loopIds, mixed } = removedChanges(runs, store.useCloudTaskStore.getState().writeBackTurns[task.conversationId]);
        return { loopIds, options: { authorize, mixed } };
      };

      it('restores through write-backs and turns of this computer in a row', async () => {
        await sent({ 'a.md': 'a0' });
        await ran('r1', { 'a.md': 'a1' });
        const first = await written();
        await ran('r2', { 'a.md': 'a2', 'b.md': 'b2' });
        const second = await written();
        await ranHere('r3', { 'a.md': 'a3' });
        const { loopIds, options } = await removed(['r2', 'r3']);
        expect(loopIds).toEqual(['r2', second, 'r3']);

        const plan = await redo.planRedoRestore(task.conversationId, loopIds, options);
        expect(plan).toEqual({ wontRestore: [], willRestore: [
          { path: `${local}/a.md`, display: 'a.md', action: 'write-before' }, { path: `${local}/b.md`, display: 'b.md', action: 'trash' },
        ] });
        await expect(redo.restoreForRedo(task.conversationId, loopIds, plan.willRestore.map(({ path: file }) => file), options)).resolves.toEqual({ done: 2, notDone: [] });
        expect(await folder()).toEqual({ 'a.md': 'a1' });
        // A stop before the turns leave keeps each of them able to be put back.
        await expect(modules.undo.reapplyTurn(task.conversationId, second, { authorize })).resolves.toEqual({ done: 2, notDone: [] });
        expect(await folder()).toEqual({ 'a.md': 'a2', 'b.md': 'b2' });
        await expect(modules.undo.reapplyTurn(task.conversationId, 'r3', { authorize })).resolves.toEqual({ done: 1, notDone: [] });
        expect(await folder()).toEqual({ 'a.md': 'a3', 'b.md': 'b2' });
        expect(Object.keys(await modules.changes.readTurnIndex(task.conversationId)).sort()).toEqual([first, second, 'r3'].sort());
      });

      it('says that a file was written together with results that stay, and gives it nothing', async () => {
        await sent({ 'a.md': 'a0' });
        await ran('r1', { 'b.md': 'b1' });
        await ran('r2', { 'a.md': 'a2' });
        const both = await written();
        const { loopIds, options } = await removed(['r2']);
        await expect(redo.planRedoRestore(task.conversationId, loopIds, options)).resolves.toEqual({ willRestore: [], wontRestore: [
          { path: `${local}/a.md`, display: 'a.md', reason: 'written-together' }, { path: `${local}/b.md`, display: 'b.md', reason: 'written-together' },
        ] });
        await restore.forgetRemovedTurns(task.conversationId, ['r2']);
        expect(shows()).toEqual([[both, ['r1']]]);
        await expect(modules.undo.undoTurn(task.conversationId, both, { authorize })).resolves.toEqual({ done: 2, notDone: [] });
        expect(await folder()).toEqual({ 'a.md': 'a0' });
      });
    });
  });
});
