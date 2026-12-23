import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { createPickedLocations } from '../../../electron/cloud/pickedLocations.cjs';
import { createTemporaryNames } from '../../../electron/cloud/temporaryNames.cjs';
import { createTransferHost } from '../../../electron/cloud/transfer.cjs';
import { createUploadRecords } from '../../../electron/cloud/uploadRecords.cjs';
import { createWriteBackCopies } from '../../../electron/cloud/writeBackCopies.cjs';
import { MethodRouter } from '../../../server/src/link/session';
import { TransferRegistry } from '../../../server/src/link/transfers';
import { createCloudFolders, registerCloudFolderMethods } from '../../../server/src/daemon/cloudFolders';
import { createResults, registerResultMethods } from '../../../server/src/daemon/results';
import { memoryBulk, openFileSession, type FileSession, type MemoryBulk } from '../../../server/src/daemon/testing/fileServer';
import { runOf, script, startRunFixture, stateIs, until, type RunFixture } from '../../../server/src/daemon/testing/runFixture';
import { pendingItems } from '../../../server/src/daemon/waits';
import { registerStorageMethods } from '../../../server/src/daemon/storage';
import { createUploads, registerUploadMethods } from '../../../server/src/daemon/uploads';
import { createTasks, registerTaskMethods } from '../../../server/src/daemon/workspaces';
import type { CloudAction } from './bridge';
import { messageWithAttachments, planCloudAttachments } from './attachments';
import { addAttachmentsToCloudFolder, addFilesToCloudFolder, createCloudFolder, listCloudFolderFiles, saveCloudFolderFile } from './cloudFolders';
import { RpcErrorCode, UPLOAD_ENTRY_BYTES } from '@abu/protocol';
import {
  abortUpload, checkSpace, estimateUpload, estimateUploadSeconds, prepareCloudTask, resumeCloudTasks, scanFolder, sendCloudFollowUpMessage, sendCloudTask, startCloudTask,
  type CloudTaskDeps,
} from './uploadPlan';
import { CloudDisconnectedError } from './client';
import {
  chooseSaveFolder, chooseWriteBackFolder, pendingWriteBacks, saveResultFile, writeBack, writeBackPending, type WriteBackDeps, type WriteBackRecorder,
} from './writeBack';

// A cloud task from this computer and back: the Electron main process's transfer host (folder
// scan in a worker thread, SQLite records, `abu-bulk/1` streams) and the renderer's steps,
// against the real server methods, RunService, worker processes, SQLite and file system.
// The bulk connection is in memory and served by the real transfer registry; the native
// helper's no-overwrite rename is the file-system publisher below (the helper itself is
// covered by electron/filePublication.native.test.cjs).

const scratch = path.join(process.cwd(), '.agent', 'cloud-desktop-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const GIB = 1024 ** 3;
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const TASK = { permissionMode: 'standard' as const, model: { providerId: 'test-provider', modelId: 'test-model' } };
/** The main process's clock for transfer speeds: 100 ms pass each time it is read. */
const stepClock = () => {
  let now = 0;
  return () => (now += 100);
};

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);

interface PublisherWrite { directory: string; name: string; replace: boolean; mode: number | undefined }

/** Publishes the way the native helper does: a staging file, then a rename that never replaces unless asked. */
function filePublisher(writes: PublisherWrite[]) {
  return {
    async select(directory: string, name: string, sourcePath: string) {
      const target = path.join(directory, name);
      const exists = await fs.lstat(target).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      return {
        exists,
        async write({ size, replace, mode }: { size: number; replace: boolean; mode?: number }) {
          writes.push({ directory, name, replace, mode });
          const staging = path.join(directory, `.abu-cloud-save.${randomUUID()}`);
          await fs.copyFile(sourcePath, staging);
          if ((await fs.stat(staging)).size !== size) throw new Error('Size mismatch');
          if (mode !== undefined) await fs.chmod(staging, mode);
          if (replace) await fs.rename(staging, target);
          else {
            await fs.link(staging, target);
            await fs.unlink(staging);
          }
        },
        release: async () => {},
      };
    },
  };
}

/** Keeps each file's content before the write-back changes it, and puts it back on undo. */
function undoRecorder() {
  const before = new Map<string, Buffer | null>();
  const turns: string[] = [];
  const loops: string[] = [];
  const recorder: WriteBackRecorder = {
    conversationOf: (conversationId) => conversationId,
    begin: async (conversationId, loopId) => {
      turns.push(conversationId);
      loops.push(loopId);
    },
    capture: async (_conversationId, _loopId, absolutePath) => {
      if (before.has(absolutePath)) return;
      before.set(absolutePath, await fs.readFile(absolutePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      }));
    },
    end: async () => {},
  };
  return {
    recorder, turns, loops, before,
    async undo() {
      for (const [file, content] of before) {
        if (content === null) await fs.rm(file);
        else await fs.writeFile(file, content);
      }
    },
  };
}

describe('cloud tasks from this computer', () => {
  let fixture: RunFixture;
  let session: FileSession;
  let transfers: TransferRegistry;
  let hosts: Array<ReturnType<typeof createTransferHost>>;
  let recordSets: Array<ReturnType<typeof createUploadRecords>>;
  let bulks: MemoryBulk[];
  let home: string;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-10T08:00:00Z'));
    resetGoalDriverForTest();
    hosts = [];
    recordSets = [];
    bulks = [];
    home = await fs.realpath(await fs.mkdtemp(path.join(scratch, 'home-')));
  });

  afterEach(async () => {
    for (const host of hosts) await host.dispose();
    for (const records of recordSets) records.close();
    for (const bulk of bulks) await bulk.close();
    await session?.close();
    await fixture?.close();
    await fs.rm(home, { recursive: true, force: true });
    vi.useRealTimers();
  });

  async function open(answer: Parameters<typeof startRunFixture>[0]['answer'], available = 64 * GIB) {
    fixture = await startRunFixture({ workerPath, scratch, answer, mountWorkspaces: true });
    transfers = new TransferRegistry(() => fixture.store.now(), () => available);
    const router = new MethodRouter();
    registerUploadMethods(router, createUploads(fixture.store, transfers, () => available));
    registerTaskMethods(router, createTasks(fixture.store, () => fixture.service));
    registerResultMethods(router, createResults(fixture.store, transfers));
    registerCloudFolderMethods(router, createCloudFolders(fixture.store, transfers));
    // `tasks.abandonCreate`; no method here measures space or removes files.
    registerStorageMethods(router, fixture.store, () => fixture.service, undefined as never, undefined as never);
    session = await openFileSession(fixture.store, { router, events: fixture.events });
  }

  /** The Electron main process as it is after the app starts: records on disk, no connection yet. */
  function startApp(options: {
    platform?: string; writes?: PublisherWrite[]; fail?: (action: string, request: Record<string, unknown>) => void; clock?: () => number;
    chooseFolder?: (title?: string) => Promise<string | null>;
  } = {}) {
    const records = createUploadRecords(path.join(home, 'app-data'));
    recordSets.push(records);
    const publisher = filePublisher(options.writes ?? []);
    const picked = createPickedLocations(path.join(home, 'app-data'));
    const host = createTransferHost({
      dataDir: path.join(home, 'app-data'), appDataDir: path.join(home, 'app-data'), records, publisher, platform: options.platform ?? process.platform,
      clock: options.clock ?? stepClock(), chooseFolder: options.chooseFolder ?? (async () => null), picked,
      copies: createWriteBackCopies({
        appDataDir: path.join(home, 'app-data'), publisher, temporaryNames: createTemporaryNames(records),
        trash: async () => { throw new Error('No undo expected'); }, picked,
      }),
      openBulk: async () => {
        const bulk = memoryBulk(transfers, session.device.deviceId);
        bulks.push(bulk);
        return bulk;
      },
      pairedServerId: () => session.identity.serverId,
    });
    hosts.push(host);
    const calls: Array<{ action: string; request: Record<string, unknown> }> = [];
    const server = { serverId: session.identity.serverId };
    const deps: CloudTaskDeps = {
      call: session.client.call.bind(session.client),
      // The renderer reaches the main process through IPC: requests and answers are copies.
      host: async <T,>(action: CloudAction, request: Record<string, unknown>) => {
        calls.push({ action, request });
        options.fail?.(action, request);
        return structuredClone(await host.dispatch(action, structuredClone(request), server)) as T;
      },
      serverId: server.serverId,
      deviceId: session.device.deviceId,
      newRequestId: () => randomUUID(),
    };
    return { deps, calls, records };
  }

  function writeBackDeps(deps: CloudTaskDeps, recorder: WriteBackRecorder): WriteBackDeps {
    return { ...deps, recorder, join: (root, relative) => path.join(root, ...relative.split('/')) };
  }

  /** Runs the conversation to its end, allowing every command it asks for. */
  async function settle(conversationId: string) {
    for (;;) {
      await until(fixture, stateIs(fixture, conversationId, 'waiting', 'finished', 'failed'));
      const run = runOf(fixture, conversationId);
      if (run.state !== 'waiting') return run.state;
      const [item] = pendingItems(fixture.store, run.id);
      fixture.service.decideApproval({ approvalId: item.id, revision: item.revision, allow: true, deviceId: session.device.deviceId });
    }
  }

  async function folder(files: Record<string, string | { content: string; mode?: number } | { link: string }>) {
    const root = path.join(home, 'Reports');
    for (const [relative, value] of Object.entries(files)) {
      const absolute = path.join(root, relative);
      await fs.mkdir(path.dirname(absolute), { recursive: true });
      if (typeof value === 'string') await fs.writeFile(absolute, value);
      else if ('link' in value) await fs.symlink(value.link, absolute);
      else {
        await fs.writeFile(absolute, value.content);
        if (value.mode !== undefined) await fs.chmod(absolute, value.mode);
      }
    }
    return root;
  }

  /** The folder a conversation's task works in, on the server. */
  const workspace = (conversationId: string) => {
    const row = fixture.store.db.prepare('SELECT workspace_id FROM conversations WHERE id = ?').get(conversationId) as { workspace_id: string };
    return path.join(fixture.root, 'data', 'workspaces', row.workspace_id);
  };
  const read = (file: string) => fs.readFile(file, 'utf8');
  const mode = async (file: string) => (await fs.stat(file)).mode & 0o777;

  it('sends a folder without its sensitive files, writes the results back in the four ways, and updates directly the second time', async () => {
    const CLOUD_EDIT = [
      "printf 'cloud notes' > notes.txt", "printf 'cloud a' > a.txt", "printf 'cloud b' > b.txt", 'echo cloud >> bin/run.sh',
      'rm old.txt edited-old.txt', 'mkdir -p sub', "printf 'new' > sub/new.txt", 'ln -s ../notes.txt sub/link.txt',
    ].join(' && ');
    await open(script({
      TASK_FOLDER: [{ calls: [{ id: 'edit', name: 'run_command', input: { command: CLOUD_EDIT } }] }, 'Done.',
        { calls: [{ id: 'edit-2', name: 'run_command', input: { command: "printf 'cloud notes 2' > notes.txt" } }] }, 'Done again.'],
    }));
    const root = await folder({
      'notes.txt': { content: 'notes', mode: 0o640 },
      'bin/run.sh': { content: '#!/bin/sh\necho ran\n', mode: 0o755 },
      'a.txt': 'a', 'b.txt': 'b', 'old.txt': 'old', 'edited-old.txt': 'eo',
      'latest.txt': { link: 'notes.txt' }, 'outside.txt': { link: '../../secrets.txt' },
      '.env': 'TOKEN=1', '.ssh/id_rsa': 'key', 'certs/server.pem': 'pem',
    });
    const writes: PublisherWrite[] = [];
    const app = startApp({ writes });

    // The preview before sending keeps nothing: an app that quits here has no upload to resume.
    const preview = await scanFolder(app.deps, root);
    expect(await app.records.list('upload', session.identity.serverId)).toEqual([]);
    const prepared = await prepareCloudTask(app.deps, { root, task: { message: 'TASK_FOLDER', ...TASK } });
    expect(preview).toEqual(prepared.scan);
    expect(prepared.scan.excluded).toEqual([
      { path: '.env', reason: 'sensitive' },
      { path: '.ssh', reason: 'sensitive' },
      { path: 'certs/server.pem', reason: 'sensitive' },
      { path: 'outside.txt', reason: 'linkOutside' },
    ]);
    const sent = await sendCloudTask(app.deps, prepared);
    // It starts at once: no place in the queue.
    expect(sent).toMatchObject({ status: 'created' });
    expect(sent).not.toHaveProperty('queuePosition');
    if (sent.status !== 'created') throw new Error('not created');
    const { conversationId } = sent;
    expect(await app.records.list('upload', session.identity.serverId)).toEqual([]);

    const uploaded = workspace(conversationId);
    expect((await fs.readdir(uploaded)).sort()).toEqual(['a.txt', 'b.txt', 'bin', 'edited-old.txt', 'latest.txt', 'notes.txt', 'old.txt']);
    expect(await fs.readlink(path.join(uploaded, 'latest.txt'))).toBe('notes.txt');
    expect((await fs.stat(path.join(uploaded, 'bin/run.sh'))).mode & 0o111).not.toBe(0);
    expect(await settle(conversationId)).toBe('finished');

    // The person kept working on the computer meanwhile.
    await fs.writeFile(path.join(root, 'a.txt'), 'a local');
    await fs.writeFile(path.join(root, 'b.txt'), 'b local');
    await fs.writeFile(path.join(root, 'b（云端）.txt'), 'older copy');
    await fs.writeFile(path.join(root, 'b（云端 2）.txt'), 'older copy 2');
    await fs.writeFile(path.join(root, 'edited-old.txt'), 'eo local');

    expect(await pendingWriteBacks(app.deps)).toEqual([{ conversationId, root }]);
    const undo = undoRecorder();
    const [result] = await writeBackPending(writeBackDeps(app.deps, undo.recorder));
    expect(result).toEqual({
      status: 'done', conversationId, root, runId: fixture.store.db.prepare('SELECT id FROM runs WHERE conversation_id = ?').get(conversationId)!.id,
      applied: [
        { path: 'a.txt', outcome: 'savedAside' },
        { path: 'b.txt', outcome: 'savedAside' },
        { path: 'bin/run.sh', outcome: 'written', newSha256: sha('#!/bin/sh\necho ran\ncloud\n') },
        { path: 'edited-old.txt', outcome: 'skipped' },
        { path: 'notes.txt', outcome: 'written', newSha256: sha('cloud notes') },
        { path: 'old.txt', outcome: 'deleted' },
        { path: 'sub/link.txt', outcome: 'written', newSha256: sha('../notes.txt') },
        { path: 'sub/new.txt', outcome: 'written', newSha256: sha('new') },
      ],
      asideNames: { 'a.txt': 'a（云端）.txt', 'b.txt': 'b（云端 3）.txt' },
      loopId: undo.loops[0],
      excluded: [],
    });
    // Unchanged here: written in place, permissions as they were.
    expect(await read(path.join(root, 'notes.txt'))).toBe('cloud notes');
    expect(await mode(path.join(root, 'notes.txt'))).toBe(0o640);
    expect(await mode(path.join(root, 'bin/run.sh'))).toBe(0o755);
    expect(await read(path.join(root, 'sub/new.txt'))).toBe('new');
    expect(await fs.readlink(path.join(root, 'sub/link.txt'))).toBe('../notes.txt');
    // Changed here too: nothing overwritten, the cloud version beside it.
    expect(await read(path.join(root, 'a.txt'))).toBe('a local');
    expect(await read(path.join(root, 'a（云端）.txt'))).toBe('cloud a');
    expect(await read(path.join(root, 'b（云端）.txt'))).toBe('older copy');
    expect(await read(path.join(root, 'b（云端 2）.txt'))).toBe('older copy 2');
    expect(await read(path.join(root, 'b（云端 3）.txt'))).toBe('cloud b');
    // Deleted in the cloud: gone when unchanged here, kept when changed.
    await expect(fs.lstat(path.join(root, 'old.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await read(path.join(root, 'edited-old.txt'))).toBe('eo local');
    // Files never sent stay as they are.
    expect(await read(path.join(root, '.env'))).toBe('TOKEN=1');
    expect(writes.every((write) => !write.replace || write.mode !== undefined)).toBe(true);
    expect(await pendingWriteBacks(app.deps)).toEqual([]);
    expect(await app.records.list('writeBack', session.identity.serverId)).toEqual([]);

    // The write-back is one turn of changes that undo restores.
    expect(undo.turns).toEqual([conversationId]);
    expect([...undo.before.keys()].sort()).toEqual(['bin/run.sh', 'notes.txt', 'old.txt', 'sub/link.txt', 'sub/new.txt'].map((file) => path.join(root, file)));
    await undo.undo();
    expect(await read(path.join(root, 'notes.txt'))).toBe('notes');
    expect(await read(path.join(root, 'old.txt'))).toBe('old');
    await fs.writeFile(path.join(root, 'notes.txt'), 'cloud notes');

    // The second round compares with the first write-back: the same file is updated in place.
    await session.client.call('tasks.send', { conversationId, message: 'TASK_FOLDER again', clientRequestId: randomUUID() });
    expect(await settle(conversationId)).toBe('finished');
    writes.length = 0;
    const second = await writeBack(writeBackDeps(app.deps, undoRecorder().recorder), conversationId, root);
    // A file saved aside keeps its base, so it is listed again; the copy beside it already holds that version.
    expect(second).toMatchObject({ status: 'done', asideNames: { 'a.txt': 'a（云端）.txt', 'b.txt': 'b（云端 3）.txt' } });
    expect(writes.map((write) => write.name)).toEqual(['notes.txt']);
    expect(second.status === 'done' && second.applied.find((file) => file.path === 'notes.txt')).toEqual({ path: 'notes.txt', outcome: 'written', newSha256: sha('cloud notes 2') });
    expect(await read(path.join(root, 'notes.txt'))).toBe('cloud notes 2');
    await expect(fs.lstat(path.join(root, 'notes（云端）.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 120_000);

  it('leaves names some computer holds as one file out of the upload, so the task leaves no result on the server for them', async () => {
    await open(script({ TASK_NAMES: [{ calls: [{ id: 'edit', name: 'run_command', input: { command: "printf 'cloud notes' > notes.txt" } }] }, 'Done.'] }));
    // Two names this volume keeps apart and Windows holds as one file (dotless ı is I there, as i is).
    const root = await folder({ 'notes.txt': 'notes', 'ı.txt': 'dotless', 'i.txt': 'dotted' });
    const app = startApp();

    const prepared = await prepareCloudTask(app.deps, { root, task: { message: 'TASK_NAMES', ...TASK } });
    expect(prepared.scan.excluded).toEqual([{ path: 'i.txt', reason: 'nameConflict' }, { path: 'ı.txt', reason: 'nameConflict' }]);
    const sent = await sendCloudTask(app.deps, prepared);
    if (sent.status !== 'created') throw new Error('not created');
    expect(await fs.readdir(workspace(sent.conversationId))).toEqual(['notes.txt']);
    expect(await settle(sent.conversationId)).toBe('finished');

    expect(await session.client.call('results.changes', { conversationId: sent.conversationId })).toMatchObject({ excluded: [] });
    const [result] = await writeBackPending(writeBackDeps(app.deps, undoRecorder().recorder));
    expect(result).toMatchObject({ status: 'done', applied: [{ path: 'notes.txt', outcome: 'written', newSha256: sha('cloud notes') }] });
    expect(await read(path.join(root, 'notes.txt'))).toBe('cloud notes');
    expect(await read(path.join(root, 'ı.txt'))).toBe('dotless');
    expect(await read(path.join(root, 'i.txt'))).toBe('dotted');
  }, 120_000);

  it('goes on with an upload the computer stopped in the middle of, sending only the chunks the server does not have', async () => {
    await open(script({ TASK_BIG: ['Done.'] }));
    const big = Buffer.alloc(9 * 1024 * 1024 + 5);
    for (let index = 0; index < big.length; index++) big[index] = (index * 7 + 3) % 251;
    const root = await folder({ 'small.txt': 'small' });
    await fs.writeFile(path.join(root, 'big.bin'), big);

    let chunks = 0;
    const first = startApp({ fail: (action) => {
      if (action === 'upload.chunk' && ++chunks === 3) throw new Error('The computer went to sleep');
    } });
    const prepared = await prepareCloudTask(first.deps, { root, task: { message: 'TASK_BIG', ...TASK } });
    expect(prepared.scan.files.find((file) => file.path === 'big.bin')?.chunks).toHaveLength(3);
    await expect(sendCloudTask(first.deps, prepared)).rejects.toThrow('The computer went to sleep');

    // The app quits and starts again; its records still hold the upload.
    for (const host of hosts) await host.dispose();
    for (const records of recordSets) records.close();
    recordSets = [];
    hosts = [];
    const again = startApp();
    const [unfinished] = await again.records.list('upload', session.identity.serverId);
    expect(unfinished.confirmed).toHaveLength(2);
    const results = await resumeCloudTasks(again.deps);
    expect(results).toMatchObject([{ result: { status: 'created' } }]);
    const resent = again.calls.filter((call) => call.action === 'upload.chunk').map((call) => call.request.chunkSha256);
    expect(resent).toHaveLength(2);
    expect(resent.some((digest) => unfinished.confirmed.includes(digest as string))).toBe(false);
    const created = results[0].result;
    if (created.status !== 'created') throw new Error('not created');
    expect((await fs.readFile(path.join(workspace(created.conversationId), 'big.bin'))).equals(big)).toBe(true);
    expect(await again.records.list('upload', session.identity.serverId)).toEqual([]);
  }, 120_000);

  /** `deps` whose `tasks.create` is lost with the connection, before the server gets it or after it answered. */
  function losingCreate(deps: CloudTaskDeps, when: 'before' | 'after'): CloudTaskDeps {
    const call = (async (method: string, params: unknown, options?: unknown) => {
      if (method !== 'tasks.create') return (deps.call as (...args: unknown[]) => Promise<unknown>)(method, params, options);
      if (when === 'after') await (deps.call as (...args: unknown[]) => Promise<unknown>)(method, params, options);
      throw new CloudDisconnectedError();
    }) as CloudTaskDeps['call'];
    return { ...deps, call };
  }
  const conversationsOf = () => fixture.store.db.prepare('SELECT id, deleted_at FROM conversations').all() as Array<{ id: string; deleted_at: number | null }>;

  it('gives up a task whose request never reached the server, and the same request sent later creates none', async () => {
    await open(script({ TASK_GIVEN_UP: ['Done.'] }));
    const root = await folder({ 'a.txt': 'a' });
    const app = startApp();
    const lost = losingCreate(app.deps, 'before');
    const prepared = await prepareCloudTask(lost, { root, task: { message: 'TASK_GIVEN_UP', ...TASK } });
    await expect(sendCloudTask(lost, prepared)).rejects.toBeInstanceOf(CloudDisconnectedError);

    await abortUpload(app.deps, prepared);

    expect(app.calls.map((call) => call.action)).toContain('upload.forget');
    expect(await app.records.list('upload', session.identity.serverId)).toEqual([]);
    await expect(app.deps.call('tasks.create', {
      ...prepared.task, workspace: { kind: 'empty' }, origin: { deviceId: app.deps.deviceId }, clientRequestId: prepared.createRequestId,
    })).rejects.toMatchObject({ code: RpcErrorCode.createAbandoned });
    expect(conversationsOf()).toEqual([]);
  });

  it('gives up a task the server created whose answer was lost: the server deletes it', async () => {
    await open(script({ TASK_ANSWER_LOST: ['Done.'] }));
    const root = await folder({ 'a.txt': 'a' });
    const app = startApp();
    const lost = losingCreate(app.deps, 'after');
    const prepared = await prepareCloudTask(lost, { root, task: { message: 'TASK_ANSWER_LOST', ...TASK } });
    await expect(sendCloudTask(lost, prepared)).rejects.toBeInstanceOf(CloudDisconnectedError);
    const [made] = conversationsOf();
    expect(made).toMatchObject({ deleted_at: null });

    await abortUpload(app.deps, prepared);

    expect(conversationsOf()).toEqual([{ id: made!.id, deleted_at: expect.any(Number) }]);
    expect(await app.records.list('upload', session.identity.serverId)).toEqual([]);
  });

  it('does not send a folder larger than the server has room for, and says both numbers', async () => {
    await open(script({}), 5 * GIB + 10);
    const root = await folder({ 'report.txt': '0123456789abcdefghij' });
    const app = startApp();
    const prepared = await prepareCloudTask(app.deps, { root, task: { message: 'TASK_FULL', ...TASK } });
    // The file, and an entry for the file and for the folder.
    const neededBytes = 20 + 2 * UPLOAD_ENTRY_BYTES;
    expect(checkSpace(prepared.scan.files, new Set(), 10)).toEqual({ fits: false, neededBytes, freeBytes: 10 });
    // Once the server holds the chunk, the entries are all it still needs.
    expect(checkSpace(prepared.scan.files, new Set(prepared.scan.files[0].chunks), 2 * UPLOAD_ENTRY_BYTES)).toEqual({ fits: true });
    expect(await sendCloudTask(app.deps, prepared)).toEqual({ status: 'noSpace', neededBytes, freeBytes: 10 });
    expect(app.calls.some((call) => call.action === 'upload.chunk')).toBe(false);
    const [kept] = await app.records.list('upload', session.identity.serverId);
    expect(kept).toMatchObject({ state: 'noSpace', space: { neededBytes, freeBytes: 10 } });
    expect(await resumeCloudTasks(app.deps)).toEqual([]);
  }, 60_000);

  it('measures the speed with test data the first time, then estimates from the last upload to this server', async () => {
    await open(script({ TASK_SPEED: ['Done.'] }), 5 * GIB + 3 * GIB);
    const app = startApp();
    const first = await estimateUpload(app.deps);
    expect(first).toEqual({ freeBytes: 3 * GIB, capacityKind: 'disk', bytesPerSecond: expect.any(Number) });
    expect(first.bytesPerSecond).toBeGreaterThan(0);
    expect(app.calls.filter((call) => call.action === 'upload.speedTest')).toHaveLength(1);
    expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM uploads').get()).toEqual({ count: 0 });
    expect(estimateUploadSeconds(first.bytesPerSecond * 30, first.bytesPerSecond)).toBe(30);

    // Known from now on: no test data is sent again, also after the app starts again.
    expect(await estimateUpload(app.deps)).toEqual(first);
    for (const host of hosts) await host.dispose();
    for (const records of recordSets) records.close();
    recordSets = [];
    hosts = [];
    const again = startApp();
    expect(await estimateUpload(again.deps)).toEqual(first);
    expect(again.calls.some((call) => call.action === 'upload.speedTest')).toBe(false);

    // A folder sent: its chunk of 2 MiB took 100 ms, which is the speed the next estimate uses.
    const root = path.join(home, 'Data');
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, 'data.bin'), Buffer.alloc(2 * 1024 * 1024, 7));
    const sent = await sendCloudTask(again.deps, await prepareCloudTask(again.deps, { root, task: { message: 'TASK_SPEED', ...TASK } }));
    expect(sent).toMatchObject({ status: 'created' });
    expect(await estimateUpload(again.deps)).toEqual({ freeBytes: 3 * GIB, capacityKind: 'disk', bytesPerSecond: 20 * 1024 * 1024 });
  }, 60_000);

  it('goes on with a write-back the app quit in the middle of, writing no file twice', async () => {
    await open(script({ TASK_THREE: [{ calls: [{ id: 'edit', name: 'run_command', input: {
      command: "printf 'X' > x.txt && printf 'Y' > y.txt && printf 'Z' > z.txt",
    } }] }, 'Done.'] }));
    const root = await folder({ 'x.txt': 'x', 'y.txt': 'y', 'z.txt': 'z' });
    const first = startApp();
    const sent = await sendCloudTask(first.deps, await prepareCloudTask(first.deps, { root, task: { message: 'TASK_THREE', ...TASK } }));
    if (sent.status !== 'created') throw new Error('not created');
    expect(await settle(sent.conversationId)).toBe('finished');

    // Quits after y.txt is in place, before its outcome is kept.
    let saves = 0;
    const quitting = startApp({ fail: (action) => {
      if (action === 'writeBack.save' && ++saves === 3) throw new Error('The app quit');
    } });
    await expect(writeBack(writeBackDeps(quitting.deps, undoRecorder().recorder), sent.conversationId, root)).rejects.toThrow('The app quit');
    expect(await read(path.join(root, 'x.txt'))).toBe('X');
    expect(await read(path.join(root, 'y.txt'))).toBe('Y');
    expect(await read(path.join(root, 'z.txt'))).toBe('z');

    for (const host of hosts) await host.dispose();
    for (const records of recordSets) records.close();
    recordSets = [];
    hosts = [];
    const writes: PublisherWrite[] = [];
    // Quits again after the server took the results, before the record is gone.
    const again = startApp({ writes, fail: (action) => {
      if (action === 'writeBack.forget') throw new Error('The app quit');
    } });
    const undo = undoRecorder();
    await expect(writeBack(writeBackDeps(again.deps, undo.recorder), sent.conversationId, root)).rejects.toThrow('The app quit');
    expect(writes.map((write) => write.name)).toEqual(['z.txt']);
    expect(await read(path.join(root, 'z.txt'))).toBe('Z');
    expect(undo.loops).toHaveLength(1);

    for (const host of hosts) await host.dispose();
    for (const records of recordSets) records.close();
    recordSets = [];
    hosts = [];
    const last = startApp({ writes });
    const result = await writeBack(writeBackDeps(last.deps, undoRecorder().recorder), sent.conversationId, root);
    // Every file was already written: this pass changes nothing and records no turn.
    expect(result).toEqual({ status: 'done', conversationId: sent.conversationId, root, runId: expect.any(String), asideNames: {}, loopId: null, excluded: [], applied: [
      { path: 'x.txt', outcome: 'written', newSha256: sha('X') }, { path: 'y.txt', outcome: 'written', newSha256: sha('Y') },
      { path: 'z.txt', outcome: 'written', newSha256: sha('Z') },
    ] });
    expect(writes.map((write) => write.name)).toEqual(['z.txt']);
    expect(await pendingWriteBacks(last.deps)).toEqual([]);
    expect(await last.records.list('writeBack', session.identity.serverId)).toEqual([]);
  }, 120_000);

  it('uses edits made before the upload scan as the write-back baseline', async () => {
    await open(script({ TASK_BASE: [{ calls: [{ id: 'edit', name: 'run_command', input: { command: "printf 'cloud' > notes.txt" } }] }, 'Done.'] }));
    const root = await folder({ 'notes.txt': 'original' });
    const app = startApp();
    await fs.writeFile(path.join(root, 'notes.txt'), 'edited before scan');
    const prepared = await prepareCloudTask(app.deps, { root, task: { message: 'TASK_BASE', ...TASK } });
    expect(prepared.scan?.files[0].sha256).toBe(sha('edited before scan'));
    const sent = await sendCloudTask(app.deps, prepared);
    if (sent.status !== 'created') throw new Error('not created');
    expect(await settle(sent.conversationId)).toBe('finished');
    const [result] = await writeBackPending(writeBackDeps(app.deps, undoRecorder().recorder));
    expect(result).toMatchObject({ status: 'done', asideNames: {}, applied: [{ path: 'notes.txt', outcome: 'written' }] });
    expect(await read(path.join(root, 'notes.txt'))).toBe('cloud');
  }, 120_000);

  it('creates no run if the source folder moves before the scan or before the first chunk is read', async () => {
    await open(script({ TASK_MOVED: ['Done.'] }));
    const root = await folder({ 'notes.txt': 'original' });
    const app = startApp();
    const input = { root, task: { message: 'TASK_MOVED', ...TASK } };
    const prepared = await prepareCloudTask(app.deps, input);
    await fs.rename(root, path.join(home, 'Moved'));
    await expect(prepareCloudTask(app.deps, input)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(sendCloudTask(app.deps, prepared)).rejects.toMatchObject({ code: 'sourceChanged' });
    expect(conversationsOf()).toEqual([]);
    expect(fixture.store.db.prepare('SELECT id FROM runs').all()).toEqual([]);
  }, 120_000);

  it('asks where to put the results when the folder is gone, then writes them where the person picked', async () => {
    await open(script({ TASK_GONE: [{ calls: [{ id: 'edit', name: 'run_command', input: { command: "printf 'cloud' > notes.txt" } }] }, 'Done.'] }));
    const root = await folder({ 'notes.txt': 'notes' });
    const picked = path.join(home, 'Picked');
    const app = startApp({ chooseFolder: async () => picked });
    const sent = await sendCloudTask(app.deps, await prepareCloudTask(app.deps, { root, task: { message: 'TASK_GONE', ...TASK } }));
    if (sent.status !== 'created') throw new Error('not created');
    expect(await settle(sent.conversationId)).toBe('finished');
    await fs.rename(root, path.join(home, 'Moved'));

    const deps = writeBackDeps(app.deps, undoRecorder().recorder);
    expect(await writeBackPending(deps)).toEqual([{ status: 'needsFolder', conversationId: sent.conversationId }]);
    await fs.mkdir(picked);
    expect(await chooseWriteBackFolder(deps, sent.conversationId, '选择存放位置')).toBe(picked);
    expect(await writeBack(deps, sent.conversationId, picked)).toMatchObject({ status: 'done', root: picked, asideNames: {} });
    expect(await read(path.join(picked, 'notes.txt'))).toBe('cloud');
    expect(await read(path.join(home, 'Moved', 'notes.txt'))).toBe('notes');
  }, 60_000);

  it('sends files from a Windows computer without executable bits and writes back without changing permissions', async () => {
    await open(script({ TASK_WIN: [{ calls: [{ id: 'edit', name: 'run_command', input: { command: "printf 'cloud' > tool.sh" } }] }, 'Done.'] }));
    const root = await folder({ 'tool.sh': { content: 'echo tool', mode: 0o755 } });
    const writes: PublisherWrite[] = [];
    const app = startApp({ platform: 'win32', writes });
    const prepared = await prepareCloudTask(app.deps, { root, task: { message: 'TASK_WIN', ...TASK } });
    expect(prepared.scan.files).toMatchObject([{ path: 'tool.sh', executable: false }]);
    const sent = await sendCloudTask(app.deps, prepared);
    if (sent.status !== 'created') throw new Error('not created');
    expect((await fs.stat(path.join(workspace(sent.conversationId), 'tool.sh'))).mode & 0o111).toBe(0);
    expect(await settle(sent.conversationId)).toBe('finished');

    expect(await writeBack(writeBackDeps(app.deps, undoRecorder().recorder), sent.conversationId, root)).toMatchObject({ status: 'done' });
    expect(writes).toEqual([{ directory: root, name: 'tool.sh', replace: true, mode: undefined }]);
  }, 60_000);

  it('sends the attached image and files with the folder, and writes nothing of the attachment folder back', async () => {
    await open(script({ TASK_ATTACH: [{ calls: [{ id: 'read', name: 'run_command', input: {
      command: "cat .abu-attachments/photo.png notes.txt > seen.txt && printf 'edited' > .abu-attachments/photo.png",
    } }] }, 'Done.'] }));
    const root = await folder({ 'notes.txt': 'notes' });
    const desktop = path.join(home, 'Desktop');
    await fs.mkdir(desktop);
    await fs.writeFile(path.join(desktop, 'photo.png'), 'png');
    const plan = planCloudAttachments([path.join(root, 'notes.txt'), path.join(desktop, 'photo.png')], root);
    const message = messageWithAttachments('TASK_ATTACH', plan.paths);
    const app = startApp();

    const prepared = await prepareCloudTask(app.deps, { root, task: { message, ...TASK }, attachments: plan.staged });
    const sent = await sendCloudTask(app.deps, prepared);
    if (sent.status !== 'created') throw new Error('not created');
    const uploaded = workspace(sent.conversationId);
    expect(await read(path.join(uploaded, '.abu-attachments', 'photo.png'))).toBe('png');
    expect(await read(path.join(uploaded, 'notes.txt'))).toBe('notes');
    // The task reads where each attachment is from its message.
    expect(await settle(sent.conversationId)).toBe('finished');
    const [request] = fixture.model.calls.filter((call) => JSON.stringify(call.messages).includes('TASK_ATTACH'));
    expect(JSON.stringify(request!.messages)).toContain('[Attachment: `/workspace/.abu-attachments/photo.png`]');
    expect(JSON.stringify(request!.messages)).toContain('[Attachment: `/workspace/notes.txt`]');
    // The copy the upload read is gone with its record.
    expect(await fs.readdir(path.join(home, 'app-data', 'cloud-attachments'))).toEqual([]);

    const result = await writeBack(writeBackDeps(app.deps, undoRecorder().recorder), sent.conversationId, root);
    expect(result).toMatchObject({ status: 'done', applied: [{ path: 'seen.txt', outcome: 'written', newSha256: sha('pngnotes') }] });
    expect((await fs.readdir(root)).sort()).toEqual(['notes.txt', 'seen.txt']);
    expect(await pendingWriteBacks(app.deps)).toEqual([]);
  }, 60_000);

  it('sends only the attachments of a task without a folder of this computer, and asks for no write-back', async () => {
    await open(script({ TASK_IMAGE: [{ calls: [{ id: 'read', name: 'run_command', input: { command: 'cp .abu-attachments/photo.png copy.png' } }] }, 'Done.'] }));
    const desktop = path.join(home, 'Desktop');
    await fs.mkdir(desktop);
    await fs.writeFile(path.join(desktop, 'photo.png'), 'png');
    const plan = planCloudAttachments([path.join(desktop, 'photo.png')], null);
    const app = startApp();

    const prepared = await prepareCloudTask(app.deps, {
      root: null, task: { message: messageWithAttachments('TASK_IMAGE', plan.paths), ...TASK }, attachments: plan.staged,
    });
    expect(prepared.scan).toBeNull();
    const sent = await sendCloudTask(app.deps, prepared);
    if (sent.status !== 'created') throw new Error('not created');
    expect(await settle(sent.conversationId)).toBe('finished');
    expect(await read(path.join(workspace(sent.conversationId), 'copy.png'))).toBe('png');
    const { items } = await session.client.call('conversations.list', {});
    expect(items.find((item) => item.id === sent.conversationId)).toMatchObject({ workspaceKind: 'upload', origin: { deviceId: session.device.deviceId } });
    expect(items.find((item) => item.id === sent.conversationId)?.origin).not.toHaveProperty('path');
    expect(await pendingWriteBacks(app.deps)).toEqual([]);
  }, 60_000);

  it('puts the attachments of a task in a cloud folder into a folder of the task', async () => {
    await open(script({ TASK_CLOUD_ATTACH: [{ calls: [{ id: 'read', name: 'run_command', input: { command: 'cp .abu-attachments/m1/photo.png copy.png' } }] }, 'Done.'] }));
    const desktop = path.join(home, 'Desktop');
    await fs.mkdir(desktop);
    await fs.writeFile(path.join(desktop, 'photo.png'), 'png');
    const app = startApp();
    const folderId = await createCloudFolder(app.deps, 'Material');
    const plan = planCloudAttachments([path.join(desktop, 'photo.png')], null, 'm1');

    await addAttachmentsToCloudFolder(app.deps, folderId, plan.staged, 'm1');
    const created = await startCloudTask(app.deps, { task: { message: messageWithAttachments('TASK_CLOUD_ATTACH', plan.paths), ...TASK }, cloudFolderId: folderId });
    expect(await settle(created.conversationId)).toBe('finished');
    expect(await listCloudFolderFiles(app.deps, folderId)).toMatchObject(expect.arrayContaining([
      expect.objectContaining({ path: '.abu-attachments/m1/photo.png', sha256: sha('png') }),
      expect.objectContaining({ path: 'copy.png', sha256: sha('png') }),
    ]));
  }, 60_000);

  it('saves a result of a task without a folder, and fills a cloud folder from this computer', async () => {
    await open(script({ TASK_EMPTY: [{ calls: [{ id: 'edit', name: 'run_command', input: { command: "printf 'made' > made.txt" } }] }, 'Done.'] }));
    const downloads = path.join(home, 'Downloads');
    const titles: Array<string | undefined> = [];
    const app = startApp({ chooseFolder: async (title) => {
      titles.push(title);
      return downloads;
    } });
    const created = await startCloudTask(app.deps, { task: { message: 'TASK_EMPTY', ...TASK } });
    expect(await settle(created.conversationId)).toBe('finished');
    const { changes } = await session.client.call('results.changes', { conversationId: created.conversationId });
    await fs.mkdir(downloads);
    await expect(saveResultFile(app.deps, { conversationId: created.conversationId, change: changes[0], folder: downloads }))
      .rejects.toMatchObject({ code: 'invalid' });
    expect(await chooseSaveFolder(app.deps, '保存到电脑')).toBe(downloads);
    expect(titles).toEqual(['保存到电脑']);
    await fs.writeFile(path.join(downloads, 'made.txt'), 'mine');
    expect(await saveResultFile(app.deps, { conversationId: created.conversationId, change: changes[0], folder: downloads })).toBe('made（云端）.txt');
    expect(await read(path.join(downloads, 'made（云端）.txt'))).toBe('made');
    expect(await read(path.join(downloads, 'made.txt'))).toBe('mine');

    const material = await folder({ 'data.csv': 'a,b', '.env': 'TOKEN=1' });
    const folderId = await createCloudFolder(app.deps, 'Material');
    const added = await addFilesToCloudFolder(app.deps, folderId, [path.join(material, 'data.csv')]);
    expect(added).toMatchObject([{ name: 'data.csv', sha256: sha('a,b') }]);
    await expect(addFilesToCloudFolder(app.deps, folderId, [path.join(material, '.env')])).rejects.toMatchObject({ code: 'excluded' });
    expect(await listCloudFolderFiles(app.deps, folderId)).toMatchObject([{ path: 'data.csv', sha256: sha('a,b') }]);
    expect(await saveCloudFolderFile(app.deps, { folderId, path: 'data.csv', sha256: sha('a,b'), executable: false, folder: downloads })).toBe('data.csv');
    expect(await read(path.join(downloads, 'data.csv'))).toBe('a,b');
  }, 60_000);

  it('tells the person a file was refused when the cloud folder took another spelling of its name while it was sent, and sends it once', async () => {
    await open(script({}));
    const material = await folder({ 'i.txt': 'mine' });
    const app = startApp();
    const folderId = await createCloudFolder(app.deps, 'Material');
    const serverFolder = path.join(fixture.store.dataDir, 'cloud-folders', folderId);
    const puts: string[] = [];
    const call: CloudTaskDeps['call'] = async (method, params) => {
      const answer = await app.deps.call(method, params);
      if (method === 'cloudFolders.files.put') {
        puts.push(method);
        // A task in the folder writes the other spelling while the file is on its way.
        await fs.writeFile(path.join(serverFolder, 'ı.txt'), 'task');
      }
      return answer;
    };
    await expect(addFilesToCloudFolder({ ...app.deps, call }, folderId, [path.join(material, 'i.txt')]))
      .rejects.toMatchObject({ name: 'CloudRpcError', code: RpcErrorCode.nameTakenBySpelling });
    expect(puts).toHaveLength(1);
    expect(await fs.readdir(serverFolder)).toEqual(['ı.txt']);
  }, 20_000);

  it('uploads follow-up image and file attachments into .abu-attachments/<messageId>/ and sends them to the worker', async () => {
    const msgId = '00000000-0000-4000-8000-000000000801';
    await open(script({
      TASK_FOLLOW_BASE: ['Ready.', { calls: [{ id: 'read-follow', name: 'run_command', input: {
        command: `cat .abu-attachments/${msgId}/photo.png .abu-attachments/${msgId}/extra.txt > seen-follow.txt`,
      } }] }, 'Done.'],
    }));
    const root = await folder({ 'notes.txt': 'notes' });
    const desktop = path.join(home, 'Desktop');
    await fs.mkdir(desktop);
    await fs.writeFile(path.join(desktop, 'photo.png'), 'png-');
    await fs.writeFile(path.join(desktop, 'extra.txt'), 'extra');
    const app = startApp();

    const sent = await sendCloudTask(app.deps, await prepareCloudTask(app.deps, { root, task: { message: 'TASK_FOLLOW_BASE', ...TASK } }));
    if (sent.status !== 'created') throw new Error('not created');
    expect(await settle(sent.conversationId)).toBe('finished');

    const followUp = await sendCloudFollowUpMessage(app.deps, {
      conversationId: sent.conversationId,
      messageId: msgId,
      message: 'Please check both',
      attachments: [path.join(desktop, 'photo.png'), path.join(desktop, 'extra.txt')],
      task: { message: 'Please check both', ...TASK },
    });
    expect(followUp).toEqual({ status: 'sent' });
    expect(await settle(sent.conversationId)).toBe('finished');

    const [request] = fixture.model.calls.filter((call) => JSON.stringify(call.messages).includes('Please check both'));
    expect(JSON.stringify(request!.messages)).toContain(`[Attachment: \`/workspace/.abu-attachments/${msgId}/photo.png\`]`);
    expect(JSON.stringify(request!.messages)).toContain(`[Attachment: \`/workspace/.abu-attachments/${msgId}/extra.txt\`]`);
    // Staging directory is cleaned up after sending.
    expect(await fs.readdir(path.join(home, 'app-data', 'cloud-attachments'))).toEqual([]);
    // Write-back gets seen-follow.txt and excludes .abu-attachments.
    const result = await writeBack(writeBackDeps(app.deps, undoRecorder().recorder), sent.conversationId, root);
    expect(result).toMatchObject({ status: 'done', applied: [{ path: 'seen-follow.txt', outcome: 'written', newSha256: sha('png-extra') }] });
    expect((await fs.readdir(root)).sort()).toEqual(['notes.txt', 'seen-follow.txt']);
  }, 60_000);

  it('uploads follow-up attachments into a cloud folder conversation and sends them to the worker', async () => {
    const msgId = '00000000-0000-4000-8000-000000000802';
    await open(script({
      TASK_CF_FOLLOW: ['Ready.', { calls: [{ id: 'read-cf-follow', name: 'run_command', input: {
        command: `cp .abu-attachments/${msgId}/photo.png copy-follow.png`,
      } }] }, 'Done.'],
    }));
    const desktop = path.join(home, 'Desktop');
    await fs.mkdir(desktop);
    await fs.writeFile(path.join(desktop, 'photo.png'), 'png');
    const app = startApp();
    const folderId = await createCloudFolder(app.deps, 'Material');

    const created = await startCloudTask(app.deps, { task: { message: 'TASK_CF_FOLLOW', ...TASK }, cloudFolderId: folderId });
    expect(await settle(created.conversationId)).toBe('finished');

    const followUp = await sendCloudFollowUpMessage(app.deps, {
      conversationId: created.conversationId,
      messageId: msgId,
      message: 'Check cloud folder attachment',
      attachments: [path.join(desktop, 'photo.png')],
      cloudFolderId: folderId,
      task: { message: 'Check cloud folder attachment', ...TASK },
    });
    expect(followUp).toEqual({ status: 'sent' });
    expect(await settle(created.conversationId)).toBe('finished');

    expect(await listCloudFolderFiles(app.deps, folderId)).toMatchObject(expect.arrayContaining([
      expect.objectContaining({ path: `.abu-attachments/${msgId}/photo.png`, sha256: sha('png') }),
      expect.objectContaining({ path: 'copy-follow.png', sha256: sha('png') }),
    ]));
  }, 60_000);

  it('stops without sending tasks.send when the server has no space for follow-up attachments', async () => {
    let available = 64 * GIB;
    fixture = await startRunFixture({ workerPath, scratch, answer: script({ TASK_SPACE: ['Ready.'] }), mountWorkspaces: true });
    transfers = new TransferRegistry(() => fixture.store.now(), () => available);
    const router = new MethodRouter();
    registerUploadMethods(router, createUploads(fixture.store, transfers, () => available));
    registerTaskMethods(router, createTasks(fixture.store, () => fixture.service));
    registerResultMethods(router, createResults(fixture.store, transfers));
    registerCloudFolderMethods(router, createCloudFolders(fixture.store, transfers));
    session = await openFileSession(fixture.store, { router, events: fixture.events });

    const root = await folder({ 'notes.txt': 'notes' });
    const desktop = path.join(home, 'Desktop');
    await fs.mkdir(desktop);
    await fs.writeFile(path.join(desktop, 'photo.png'), 'png');
    const app = startApp();
    const sent = await sendCloudTask(app.deps, await prepareCloudTask(app.deps, { root, task: { message: 'TASK_SPACE', ...TASK } }));
    if (sent.status !== 'created') throw new Error('not created');
    expect(await settle(sent.conversationId)).toBe('finished');

    // Fill the server disk before the follow-up upload.
    available = 0;
    const msgId = '00000000-0000-4000-8000-000000000803';
    const outcome = await sendCloudFollowUpMessage(app.deps, {
      conversationId: sent.conversationId,
      messageId: msgId,
      message: 'Should not send',
      attachments: [path.join(desktop, 'photo.png')],
      task: { message: 'Should not send', ...TASK },
    });
    expect(outcome).toMatchObject({ status: 'noSpace', freeBytes: 0 });
    expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM runs WHERE conversation_id = ?').get(sent.conversationId)).toEqual({ count: 1 });
  }, 60_000);
});
