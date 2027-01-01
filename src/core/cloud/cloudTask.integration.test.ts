import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { createAttachmentCopies } from '../../../electron/cloud/attachmentCopies.cjs';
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
import { sendParams } from '../../../server/src/daemon/testing/requests';
import { pendingItems } from '../../../server/src/daemon/waits';
import { createUploads, registerUploadMethods } from '../../../server/src/daemon/uploads';
import { createTasks, registerTaskMethods } from '../../../server/src/daemon/workspaces';
import { getSetting } from '../../../server/src/store/settings';
import type { CloudAction } from './bridge';
import { messageWithAttachments, planCloudAttachments } from './attachments';
import { addFilesToCloudFolder, createCloudFolder, listCloudFolderFiles, saveCloudFolderFile } from './cloudFolders';
import { RpcErrorCode, UPLOAD_ENTRY_BYTES } from '@abu/protocol';
import { recordedTransport, serverReads } from '@/test/operationDesk';
import { stepCreateTask } from './createTask';
import type { DataLine } from './dataLine';
import { OperationRound, releaseUpload, type OperationEnd } from './operationRounds';
import type { Operation } from './operations';
import { checkSpace, estimateUpload, estimateUploadSeconds, scanFolder, type CloudTaskDeps } from './uploadPlan';
import type { UploadRecord } from './uploadRecords';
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
  let line: DataLine;
  /** The page of the app started last, and its records: the requests of records leave through them. */
  let page: { records: ReturnType<typeof createUploadRecords>; sender: { isDestroyed(): boolean } };
  let reads: ReturnType<typeof serverReads>;

  beforeEach(async () => {
    reads = serverReads();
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
    vi.unstubAllGlobals();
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
    session = await openFileSession(fixture.store, {
      router, events: fixture.events,
      // The connection is there before the app: only its records come from the app.
      through: recordedTransport(() => ({ get operations() { return page.records.operations; }, get sender() { return page.sender; }, line, reads })),
    });
    line = { serverId: session.identity.serverId, deviceId: session.device.deviceId, dataEpoch: getSetting(fixture.store, 'dataEpoch')! };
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
    const attachmentCopies = createAttachmentCopies(path.join(home, 'app-data'), () => records.attachmentFolders());
    const sender = { isDestroyed: () => false };
    const host = createTransferHost({
      copiesOfAttachments: attachmentCopies,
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
    const deps: CloudTaskDeps = {
      call: session.client.call.bind(session.client),
      // The renderer reaches the main process through IPC: requests and answers are copies.
      host: async <T,>(action: CloudAction, request: Record<string, unknown>) => {
        calls.push({ action, request });
        options.fail?.(action, request);
        const asked = structuredClone(request);
        return structuredClone(await (action.startsWith('operations.') ? records.operations.dispatch(action, asked, { sender, server: line, reads }) : host.dispatch(action, asked, line))) as T;
      },
      serverId: line.serverId,
      deviceId: line.deviceId,
      newRequestId: () => randomUUID(),
    };
    page = { records, sender };
    vi.stubGlobal('__ABU_SHELL__', {
      cloud: (action: CloudAction, request: Record<string, unknown> = {}) => deps.host(action, request).then(
        value => ({ ok: true, value }),
        (error: { code?: string; message: string }) => ({ ok: false, error: { code: error.code ?? 'internal', message: error.message } }),
      ),
    });
    return { deps, calls, records, attachmentCopies };
  }
  type App = ReturnType<typeof startApp>;

  interface TaskFiles { root?: string; attachments?: ReturnType<typeof planCloudAttachments>['staged']; cloudFolderId?: string; messageId?: string }

  /** Reads the files of a new task and keeps its request, as a press on send does. */
  async function prepareTask(app: App, message: string, { root, attachments = [], cloudFolderId, messageId = randomUUID() }: TaskFiles = {}) {
    const kind = cloudFolderId !== undefined ? 'cloudFolder' : root !== undefined || attachments.length > 0 ? 'upload' : 'empty';
    const [op] = await app.deps.host<Operation[]>('upload.prepareTask', {
      serverId: line.serverId, root: root ?? null, attachments,
      operation: {
        opId: randomUUID(), kind: 'createTask', line, method: 'tasks.create',
        params: {
          conversationId: randomUUID(), messageId, clientRequestId: randomUUID(), message, ...TASK,
          workspace: { kind, ...(cloudFolderId !== undefined && { cloudFolderId }) },
        },
        local: { conversationId: 'here', content: message, timestamp: 1, text: message, imagePaths: [], filePaths: [], folderPath: root ?? null },
      },
    });
    return op;
  }

  /** The files of the request, as the main process keeps them. */
  const uploadOf = (app: App, op: Operation) => app.records.get('upload', op.upload!.key!) as UploadRecord;

  /** Goes on with the request as far as it gets: how it ended, or why it stopped. */
  async function drive(op: Operation) {
    const ends: OperationEnd[] = [];
    const round = new OperationRound(session.client, line, {
      releaseUpload,
      createTask: { step: stepCreateTask, settle: async end => { ends.push(end); return undefined; } },
    });
    await round.drive(op.subject);
    return { ends, stopped: round.stopOf(op.opId) };
  }

  /** The conversation of a task the server took. */
  async function send(op: Operation): Promise<string> {
    const { ends } = await drive(op);
    expect(ends).toMatchObject([{ op: { opId: op.opId }, outcome: { accepted: true, answer: { conversationId: op.subject } } }]);
    return op.subject;
  }

  /** The app quits: nothing of it is left but what it kept on disk. */
  async function quit() {
    for (const host of hosts) await host.dispose();
    for (const records of recordSets) records.close();
    recordSets = [];
    hosts = [];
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
    const op = await prepareTask(app, 'TASK_FOLDER', { root });
    const { scan } = uploadOf(app, op);
    expect(preview).toEqual(scan);
    expect(scan!.excluded).toEqual([
      { path: '.env', reason: 'sensitive' },
      { path: '.ssh', reason: 'sensitive' },
      { path: 'certs/server.pem', reason: 'sensitive' },
      { path: 'outside.txt', reason: 'linkOutside' },
    ]);
    const conversationId = op.subject;
    const { ends } = await drive(op);
    expect(ends).toMatchObject([{ outcome: { accepted: true, answer: { conversationId } } }]);
    // It starts at once: no place in the queue.
    expect(ends[0].outcome!.answer).not.toHaveProperty('queuePosition');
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
    const run = fixture.store.db.prepare('SELECT id FROM runs WHERE conversation_id = ?').get(conversationId)!.id;
    expect(result).toEqual({
      status: 'done', conversationId, root, runId: run, runIds: [run],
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
    await session.client.call('tasks.send', sendParams(conversationId, 'TASK_FOLDER again'));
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

    const op = await prepareTask(app, 'TASK_NAMES', { root });
    expect(uploadOf(app, op).scan!.excluded).toEqual([{ path: 'i.txt', reason: 'nameConflict' }, { path: 'ı.txt', reason: 'nameConflict' }]);
    const conversationId = await send(op);
    expect(await fs.readdir(workspace(conversationId))).toEqual(['notes.txt']);
    expect(await settle(conversationId)).toBe('finished');

    expect(await session.client.call('results.changes', { conversationId })).toMatchObject({ excluded: [] });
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
    const op = await prepareTask(first, 'TASK_BIG', { root });
    expect(uploadOf(first, op).scan!.files.find((file) => file.path === 'big.bin')?.chunks).toHaveLength(3);
    expect(await drive(op)).toMatchObject({ ends: [], stopped: { message: 'The computer went to sleep' } });

    // The app quits and starts again; its records still hold the upload.
    await quit();
    const again = startApp();
    const [unfinished] = await again.records.list('upload', session.identity.serverId);
    expect(unfinished.confirmed).toHaveLength(2);
    const conversationId = await send(op);
    const resent = again.calls.filter((call) => call.action === 'upload.chunk').map((call) => call.request.chunkSha256);
    expect(resent).toHaveLength(2);
    expect(resent.some((digest) => unfinished.confirmed.includes(digest as string))).toBe(false);
    expect((await fs.readFile(path.join(workspace(conversationId), 'big.bin'))).equals(big)).toBe(true);
    expect(await again.records.list('upload', session.identity.serverId)).toEqual([]);
  }, 120_000);

  it('does not send a folder larger than the server has room for, and says both numbers', async () => {
    await open(script({}), 5 * GIB + 10);
    const root = await folder({ 'report.txt': '0123456789abcdefghij' });
    const app = startApp();
    const op = await prepareTask(app, 'TASK_FULL', { root });
    const { files } = uploadOf(app, op).scan!;
    // The file, and an entry for the file and for the folder.
    const neededBytes = 20 + 2 * UPLOAD_ENTRY_BYTES;
    expect(checkSpace(files, new Set(), 10)).toEqual({ fits: false, neededBytes, freeBytes: 10 });
    // Once the server holds the chunk, the entries are all it still needs.
    expect(checkSpace(files, new Set(files[0].chunks), 2 * UPLOAD_ENTRY_BYTES)).toEqual({ fits: true });
    expect((await drive(op)).ends).toEqual([]);
    expect(await app.deps.host('operations.list', {})).toMatchObject([{ opId: op.opId, state: 'blocked', problem: 'noSpace' }]);
    expect(uploadOf(app, op)).toMatchObject({ state: 'noSpace', space: { neededBytes, freeBytes: 10 } });
    // It waits for the person: going on by itself sends nothing.
    expect((await drive(op)).ends).toEqual([]);
    expect(app.calls.some((call) => call.action === 'upload.chunk')).toBe(false);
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
    await quit();
    const again = startApp();
    expect(await estimateUpload(again.deps)).toEqual(first);
    expect(again.calls.some((call) => call.action === 'upload.speedTest')).toBe(false);

    // A folder sent: its chunk of 2 MiB took 100 ms, which is the speed the next estimate uses.
    const root = path.join(home, 'Data');
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, 'data.bin'), Buffer.alloc(2 * 1024 * 1024, 7));
    await send(await prepareTask(again, 'TASK_SPEED', { root }));
    expect(await estimateUpload(again.deps)).toEqual({ freeBytes: 3 * GIB, capacityKind: 'disk', bytesPerSecond: 20 * 1024 * 1024 });
  }, 60_000);

  it('goes on with a write-back the app quit in the middle of, writing no file twice', async () => {
    await open(script({ TASK_THREE: [{ calls: [{ id: 'edit', name: 'run_command', input: {
      command: "printf 'X' > x.txt && printf 'Y' > y.txt && printf 'Z' > z.txt",
    } }] }, 'Done.'] }));
    const root = await folder({ 'x.txt': 'x', 'y.txt': 'y', 'z.txt': 'z' });
    const first = startApp();
    const conversationId = await send(await prepareTask(first, 'TASK_THREE', { root }));
    expect(await settle(conversationId)).toBe('finished');

    // Quits after y.txt is in place, before its outcome is kept.
    let saves = 0;
    const quitting = startApp({ fail: (action) => {
      if (action === 'writeBack.save' && ++saves === 3) throw new Error('The app quit');
    } });
    await expect(writeBack(writeBackDeps(quitting.deps, undoRecorder().recorder), conversationId, root)).rejects.toThrow('The app quit');
    expect(await read(path.join(root, 'x.txt'))).toBe('X');
    expect(await read(path.join(root, 'y.txt'))).toBe('Y');
    expect(await read(path.join(root, 'z.txt'))).toBe('z');

    await quit();
    const writes: PublisherWrite[] = [];
    // Quits again after the server took the results, before the record is gone.
    const again = startApp({ writes, fail: (action) => {
      if (action === 'writeBack.forget') throw new Error('The app quit');
    } });
    const undo = undoRecorder();
    await expect(writeBack(writeBackDeps(again.deps, undo.recorder), conversationId, root)).rejects.toThrow('The app quit');
    expect(writes.map((write) => write.name)).toEqual(['z.txt']);
    expect(await read(path.join(root, 'z.txt'))).toBe('Z');
    expect(undo.loops).toHaveLength(1);

    await quit();
    const last = startApp({ writes });
    const result = await writeBack(writeBackDeps(last.deps, undoRecorder().recorder), conversationId, root);
    // Every file was already written and the server knows it: this pass changes nothing and records no turn.
    expect(result).toEqual({ status: 'done', conversationId, root, runId: expect.any(String), runIds: [], asideNames: {}, loopId: null, excluded: [], applied: [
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
    const op = await prepareTask(app, 'TASK_BASE', { root });
    expect(uploadOf(app, op).scan!.files[0].sha256).toBe(sha('edited before scan'));
    expect(await settle(await send(op))).toBe('finished');
    const [result] = await writeBackPending(writeBackDeps(app.deps, undoRecorder().recorder));
    expect(result).toMatchObject({ status: 'done', asideNames: {}, applied: [{ path: 'notes.txt', outcome: 'written' }] });
    expect(await read(path.join(root, 'notes.txt'))).toBe('cloud');
  }, 120_000);

  it('creates no run if the source folder moves before the scan or before the first chunk is read', async () => {
    await open(script({ TASK_MOVED: ['Done.'] }));
    const root = await folder({ 'notes.txt': 'original' });
    const app = startApp();
    const op = await prepareTask(app, 'TASK_MOVED', { root });
    await fs.rename(root, path.join(home, 'Moved'));
    await expect(prepareTask(app, 'TASK_MOVED', { root })).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await drive(op)).ends).toEqual([]);
    expect(await app.deps.host('operations.list', {})).toMatchObject([{ opId: op.opId, state: 'blocked', problem: 'sourceChanged' }]);
    expect(fixture.store.db.prepare('SELECT id FROM conversations').all()).toEqual([]);
    expect(fixture.store.db.prepare('SELECT id FROM runs').all()).toEqual([]);
  }, 120_000);

  it('asks where to put the results when the folder is gone, then writes them where the person picked', async () => {
    await open(script({ TASK_GONE: [{ calls: [{ id: 'edit', name: 'run_command', input: { command: "printf 'cloud' > notes.txt" } }] }, 'Done.'] }));
    const root = await folder({ 'notes.txt': 'notes' });
    const picked = path.join(home, 'Picked');
    const app = startApp({ chooseFolder: async () => picked });
    const conversationId = await send(await prepareTask(app, 'TASK_GONE', { root }));
    expect(await settle(conversationId)).toBe('finished');
    await fs.rename(root, path.join(home, 'Moved'));

    const deps = writeBackDeps(app.deps, undoRecorder().recorder);
    expect(await writeBackPending(deps)).toEqual([{ status: 'needsFolder', conversationId }]);
    await fs.mkdir(picked);
    expect(await chooseWriteBackFolder(deps, conversationId, '选择存放位置')).toBe(picked);
    expect(await writeBack(deps, conversationId, picked)).toMatchObject({ status: 'done', root: picked, asideNames: {} });
    expect(await read(path.join(picked, 'notes.txt'))).toBe('cloud');
    expect(await read(path.join(home, 'Moved', 'notes.txt'))).toBe('notes');
  }, 60_000);

  it('sends files from a Windows computer without executable bits and writes back without changing permissions', async () => {
    await open(script({ TASK_WIN: [{ calls: [{ id: 'edit', name: 'run_command', input: { command: "printf 'cloud' > tool.sh" } }] }, 'Done.'] }));
    const root = await folder({ 'tool.sh': { content: 'echo tool', mode: 0o755 } });
    const writes: PublisherWrite[] = [];
    const app = startApp({ platform: 'win32', writes });
    const op = await prepareTask(app, 'TASK_WIN', { root });
    expect(uploadOf(app, op).scan!.files).toMatchObject([{ path: 'tool.sh', executable: false }]);
    const conversationId = await send(op);
    expect((await fs.stat(path.join(workspace(conversationId), 'tool.sh'))).mode & 0o111).toBe(0);
    expect(await settle(conversationId)).toBe('finished');

    expect(await writeBack(writeBackDeps(app.deps, undoRecorder().recorder), conversationId, root)).toMatchObject({ status: 'done' });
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

    const conversationId = await send(await prepareTask(app, message, { root, attachments: plan.staged }));
    const uploaded = workspace(conversationId);
    expect(await read(path.join(uploaded, '.abu-attachments', 'photo.png'))).toBe('png');
    expect(await read(path.join(uploaded, 'notes.txt'))).toBe('notes');
    // The task reads where each attachment is from its message.
    expect(await settle(conversationId)).toBe('finished');
    const [request] = fixture.model.calls.filter((call) => JSON.stringify(call.messages).includes('TASK_ATTACH'));
    expect(JSON.stringify(request!.messages)).toContain('[Attachment: `/workspace/.abu-attachments/photo.png`]');
    expect(JSON.stringify(request!.messages)).toContain('[Attachment: `/workspace/notes.txt`]');
    // The copy the upload read is no longer needed once its record is gone.
    await app.attachmentCopies.dropUnused();
    expect(await fs.readdir(path.join(home, 'app-data', 'cloud-attachments'))).toEqual([]);

    const result = await writeBack(writeBackDeps(app.deps, undoRecorder().recorder), conversationId, root);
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

    const op = await prepareTask(app, messageWithAttachments('TASK_IMAGE', plan.paths), { attachments: plan.staged });
    expect(uploadOf(app, op).scan).toBeNull();
    const conversationId = await send(op);
    expect(await settle(conversationId)).toBe('finished');
    expect(await read(path.join(workspace(conversationId), 'copy.png'))).toBe('png');
    const { items } = await session.client.call('conversations.list', {});
    expect(items.find((item) => item.id === conversationId)).toMatchObject({ workspaceKind: 'upload', origin: { deviceId: session.device.deviceId } });
    expect(items.find((item) => item.id === conversationId)?.origin).not.toHaveProperty('path');
    expect(await pendingWriteBacks(app.deps)).toEqual([]);
  }, 60_000);

  it('puts the attachments of a task in a cloud folder into a folder of the task', async () => {
    const messageId = randomUUID();
    await open(script({ TASK_CLOUD_ATTACH: [{ calls: [{ id: 'read', name: 'run_command', input: { command: `cp .abu-attachments/${messageId}/photo.png copy.png` } }] }, 'Done.'] }));
    const desktop = path.join(home, 'Desktop');
    await fs.mkdir(desktop);
    await fs.writeFile(path.join(desktop, 'photo.png'), 'png');
    const app = startApp();
    const folderId = await createCloudFolder(app.deps, 'Material');
    const plan = planCloudAttachments([path.join(desktop, 'photo.png')], null, messageId);

    const op = await prepareTask(app, messageWithAttachments('TASK_CLOUD_ATTACH', plan.paths), { attachments: plan.staged, cloudFolderId: folderId, messageId });
    expect(await settle(await send(op))).toBe('finished');
    expect(await listCloudFolderFiles(app.deps, folderId)).toMatchObject(expect.arrayContaining([
      expect.objectContaining({ path: `.abu-attachments/${messageId}/photo.png`, sha256: sha('png') }),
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
    const conversationId = await send(await prepareTask(app, 'TASK_EMPTY'));
    expect(await settle(conversationId)).toBe('finished');
    const { changes } = await session.client.call('results.changes', { conversationId });
    await fs.mkdir(downloads);
    await expect(saveResultFile(app.deps, { conversationId, change: changes[0], folder: downloads }))
      .rejects.toMatchObject({ code: 'invalid' });
    expect(await chooseSaveFolder(app.deps, '保存到电脑')).toBe(downloads);
    expect(titles).toEqual(['保存到电脑']);
    await fs.writeFile(path.join(downloads, 'made.txt'), 'mine');
    expect(await saveResultFile(app.deps, { conversationId, change: changes[0], folder: downloads })).toBe('made（云端）.txt');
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
});
