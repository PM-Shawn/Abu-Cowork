import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcErrorCode } from '@abu/protocol';
import { resetGoalDriverForTest } from '@/core/goal/goalDriver';
import { buildWorker } from '../../../scripts/build-worker.mjs';
import { withBackupOperation } from '../backup/operation';
import { MethodRouter } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import { createCloudFolders, registerCloudFolderMethods } from './cloudFolders';
import { createResults, registerResultMethods } from './results';
import { bulkDownload, bulkUpload, memoryBulk, openFileSession, type FileSession, type MemoryBulk } from './testing/fileServer';
import { newTaskIds, sendParams, uploadedFolder } from './testing/requests';
import { runOf, script, startRunFixture, stateIs, until, type RunFixture } from './testing/runFixture';
import { pendingItems } from './waits';
import { CHUNK_BYTES, createUploads, registerUploadMethods } from './uploads';
import { createTasks, registerTaskMethods } from './workspaces';

// A cloud task from upload to write-back with the real RunService, real worker processes,
// SQLite and the file system: the task environment works in the uploaded folder itself.

const scratch = path.join(process.cwd(), '.agent', 'cloud-task-tests');
const workerPath = path.join(scratch, 'worker.mjs');
const MTIME = 1_796_860_800_000;
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

beforeAll(async () => {
  await fs.mkdir(scratch, { recursive: true });
  await buildWorker({ outfile: workerPath });
}, 60_000);

function fileEntry(file: string, bytes: Buffer, executable = false) {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) chunks.push(sha(bytes.subarray(offset, offset + CHUNK_BYTES)));
  return { kind: 'file' as const, path: file, size: bytes.length, sha256: sha(bytes), mtime: MTIME, executable, chunks };
}

const RUN_SCRIPT = { id: 'call-script', name: 'run_command', input: { command: './bin/run.sh' } };
const REMOVE_OLD = { id: 'call-rm', name: 'run_command', input: { command: 'rm -f old.txt' } };
const WRITE = (content: string) => ({ id: `call-write-${content.length}`, name: 'run_command', input: { command: `printf '${content}' > notes.txt` } });

describe('cloud tasks', () => {
  let fixture: RunFixture;
  let session: FileSession;
  let bulk: MemoryBulk;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-10T08:00:00Z'));
    resetGoalDriverForTest();
  });

  afterEach(async () => {
    await bulk?.close();
    await session?.close();
    await fixture?.close();
    vi.useRealTimers();
  });

  async function open(answer: Parameters<typeof startRunFixture>[0]['answer']) {
    fixture = await startRunFixture({ workerPath, scratch, answer, mountWorkspaces: true });
    const transfers = new TransferRegistry(() => Date.now(), () => 64 * 1024 ** 3);
    const router = new MethodRouter();
    registerUploadMethods(router, createUploads(fixture.store, transfers, () => 64 * 1024 ** 3));
    registerTaskMethods(router, createTasks(fixture.store, () => fixture.service));
    registerResultMethods(router, createResults(fixture.store, transfers));
    registerCloudFolderMethods(router, createCloudFolders(fixture.store, transfers, id => fixture.service.hasLiveAttempt(id)));
    session = await openFileSession(fixture.store, { router, events: fixture.events });
    bulk = memoryBulk(transfers, session.device.deviceId);
  }

  async function upload(files: Array<{ entry: ReturnType<typeof fileEntry>; bytes: Buffer }>) {
    const started = await session.client.call('uploads.begin', { files: files.map((file) => file.entry), clientRequestId: randomUUID() });
    if ('noSpace' in started) throw new Error('The folder does not fit');
    for (const { bytes } of files) {
      const offer = await session.client.call('uploads.put', { uploadId: started.uploadId, chunkSha256: sha(bytes), clientRequestId: randomUUID() });
      expect(await bulkUpload(bulk, offer, bytes)).toEqual({ ok: true });
    }
    await session.client.call('uploads.commit', { uploadId: started.uploadId, clientRequestId: randomUUID() });
    return started.uploadId;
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

  const create = (workspace: unknown, message: string) => session.client.call('tasks.create', {
    message, permissionMode: 'standard', model: { providerId: 'test-provider', modelId: 'test-model' }, workspace: workspace as never,
    origin: { deviceId: session.device.deviceId, path: '/Users/me/Reports' }, ...newTaskIds(),
  });
  const changes = async (conversationId: string) => (await session.client.call('results.changes', { conversationId })).changes;
  const listed = async (conversationId: string) => (await session.client.call('conversations.list', {})).items.find((item) => item.id === conversationId);

  it('runs an uploaded script in the folder, lists what changed, and compares the second round with the first write-back', async () => {
    // The second round's request carries the first round's text, so one list answers both.
    await open(script({
      '<first_message>': ['TASK_A', 'TASK_A'],
      TASK_A: [{ calls: [RUN_SCRIPT] }, { calls: [WRITE('changed')] }, { calls: [REMOVE_OLD] }, 'Done.',
        { calls: [WRITE('changed again')] }, 'Done again.'],
    }));
    const run = Buffer.from('#!/bin/sh\necho ran > ran.txt\n');
    const notes = Buffer.from('notes');
    const old = Buffer.from('old');
    const uploadId = await upload([
      { entry: fileEntry('bin/run.sh', run, true), bytes: run },
      { entry: fileEntry('notes.txt', notes), bytes: notes },
      { entry: fileEntry('old.txt', old), bytes: old },
    ]);
    const folder = uploadedFolder(fixture.store, uploadId);
    const created = await create(folder, 'TASK_A');
    // It starts at once, so it has no place in the queue.
    expect(created).not.toHaveProperty('queuePosition');
    const { conversationId } = created;
    await expect(create(folder, 'TASK_A')).rejects.toMatchObject({ code: RpcErrorCode.uploadGone });
    expect(await settle(conversationId)).toBe('finished');

    expect(await listed(conversationId)).toMatchObject({
      title: 'TASK_A', location: 'cloud', status: 'finished', workspaceKind: 'upload',
      origin: { deviceId: session.device.deviceId, path: '/Users/me/Reports' }, writeBackPending: true,
    });
    const ran = Buffer.from('ran\n');
    expect(await changes(conversationId)).toEqual([
      { path: 'notes.txt', kind: 'modified', baseSha256: sha(notes), newSha256: sha('changed'), size: 7, executable: false },
      { path: 'old.txt', kind: 'deleted', baseSha256: sha(old), size: 3, executable: false },
      { path: 'ran.txt', kind: 'created', newSha256: sha(ran), size: ran.length, executable: false },
    ]);
    const offer = await session.client.call('results.get', { conversationId, path: 'ran.txt' });
    expect(Buffer.from(await bulkDownload(bulk, offer)).equals(ran)).toBe(true);
    await expect(session.client.call('results.get', { conversationId, path: 'missing.txt' })).rejects.toMatchObject({ code: RpcErrorCode.notFound });

    expect(offer.revision).toBe(1);
    await session.client.call('results.applied', { conversationId, revision: offer.revision, clientRequestId: randomUUID(), applied: [
      { path: 'notes.txt', outcome: 'written', newSha256: sha('changed') },
      { path: 'old.txt', outcome: 'deleted' },
      { path: 'ran.txt', outcome: 'savedAside' },
    ] });
    expect(await listed(conversationId)).toMatchObject({ writeBackPending: false });
    // A file saved aside keeps no base: it is still new for the next comparison.
    expect((await changes(conversationId)).map((change) => [change.path, change.kind])).toEqual([['ran.txt', 'created']]);

    await session.client.call('tasks.send', sendParams(conversationId, 'TASK_B'));
    expect(await settle(conversationId)).toBe('finished');
    expect(await listed(conversationId)).toMatchObject({ writeBackPending: true });
    expect((await changes(conversationId)).find((change) => change.path === 'notes.txt')).toEqual({
      path: 'notes.txt', kind: 'modified', baseSha256: sha('changed'), newSha256: sha('changed again'), size: 13, executable: false,
    });
  }, 60_000);

  it('works in a cloud folder and in a new empty folder', async () => {
    await open(script({ TASK_FOLDER: [{ calls: [WRITE('in the folder')] }, 'Done.'], TASK_EMPTY: [{ calls: [WRITE('new')] }, 'Done.'] }));
    const { folderId } = await session.client.call('cloudFolders.create', { name: 'Shared', clientRequestId: randomUUID() });
    const inFolder = await create({ kind: 'cloudFolder', cloudFolderId: folderId }, 'TASK_FOLDER');
    expect(await settle(inFolder.conversationId)).toBe('finished');
    expect((await session.client.call('cloudFolders.files.list', { folderId })).items.map((item) => item.path)).toEqual(['notes.txt']);
    await expect(changes(inFolder.conversationId)).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    expect(await listed(inFolder.conversationId)).toMatchObject({ workspaceKind: 'cloudFolder', cloudFolderId: folderId, writeBackPending: false });

    const empty = await create({ kind: 'empty' }, 'TASK_EMPTY');
    expect(await settle(empty.conversationId)).toBe('finished');
    expect(await changes(empty.conversationId)).toEqual([
      { path: 'notes.txt', kind: 'created', newSha256: sha('new'), size: 3, executable: false },
    ]);
    expect(await listed(empty.conversationId)).toMatchObject({ workspaceKind: 'empty', writeBackPending: false });

    // A backup keeps the files of the folder deleted meanwhile; the conversation in it starts no run there.
    const backup = Promise.withResolvers<void>();
    const generating = withBackupOperation(fixture.store, () => backup.promise);
    await session.client.call('cloudFolders.delete', { folderId, clientRequestId: randomUUID() });
    await expect(session.client.call('tasks.send', sendParams(inFolder.conversationId, 'TASK_FOLDER')))
      .rejects.toMatchObject({ code: RpcErrorCode.notFound, message: 'Cloud folder not found' });
    expect(runOf(fixture, inFolder.conversationId).state).toBe('finished');
    backup.resolve();
    await generating;
  }, 60_000);

  it('gives a task that waits in the queue its place, 0 at the head, and none to a task that starts at once', async () => {
    // The fixture's server runs one task at a time (2 processors, 4 GiB).
    await open(script({ TASK_FIRST: ['First done.'], TASK_NEXT: ['Next done.'], TASK_LAST: ['Last done.'] }));
    const first = await create({ kind: 'empty' }, 'TASK_FIRST');
    const next = await create({ kind: 'empty' }, 'TASK_NEXT');
    const last = await create({ kind: 'empty' }, 'TASK_LAST');
    expect(first).not.toHaveProperty('queuePosition');
    expect(next.queuePosition).toBe(0);
    expect(last.queuePosition).toBe(1);
    for (const { conversationId } of [first, next, last]) expect(await settle(conversationId)).toBe('finished');
  }, 60_000);

  it('delivers follow-up message attachments to the worker in the user message', async () => {
    const msgId = '00000000-0000-4000-8000-000000000701';
    const relPhoto = `.abu-attachments/${msgId}/photo.png`;
    const relDoc = `.abu-attachments/${msgId}/extra.txt`;
    await open(script({
      '<first_message>': ['Attachment review'],
      TASK_INIT: ['Ready.', { calls: [{ id: 'read-att', name: 'run_command', input: {
        command: `cat ${relPhoto} ${relDoc} > combined.txt`,
      } }] }, 'Read both.'],
    }));
    const notes = Buffer.from('notes');
    const uploadId = await upload([{ entry: fileEntry('notes.txt', notes), bytes: notes }]);
    const { conversationId } = await create(uploadedFolder(fixture.store, uploadId), 'TASK_INIT');
    expect(await settle(conversationId)).toBe('finished');

    const photo = Buffer.from('png-');
    const doc = Buffer.from('extra');
    const begun = await session.client.call('uploads.begin', {
      conversationId,
      files: [fileEntry(relPhoto, photo), fileEntry(relDoc, doc)],
      clientRequestId: randomUUID(),
    });
    if ('noSpace' in begun) throw new Error('Expected space');
    for (const bytes of [photo, doc]) {
      const offer = await session.client.call('uploads.put', { uploadId: begun.uploadId, chunkSha256: sha(bytes), clientRequestId: randomUUID() });
      expect(await bulkUpload(bulk, offer, bytes)).toEqual({ ok: true });
    }
    await session.client.call('uploads.commit', { uploadId: begun.uploadId, clientRequestId: randomUUID() });

    await session.client.call('tasks.send', sendParams(conversationId, 'Check these attachments', { messageId: msgId, files: [
      { name: 'photo.png', size: photo.length, sha256: sha(photo) }, { name: 'extra.txt', size: doc.length, sha256: sha(doc) },
    ] }));
    expect(await settle(conversationId)).toBe('finished');

    const followUpCall = fixture.model.calls.find((call) => JSON.stringify(call.messages).includes('Check these attachments'));
    expect(followUpCall).toBeDefined();
    expect(JSON.stringify(followUpCall!.messages)).toContain(`[Attachment: \`/workspace/${relPhoto}\`]`);
    expect(JSON.stringify(followUpCall!.messages)).toContain(`[Attachment: \`/workspace/${relDoc}\`]`);
    // The worker read both attached files into combined.txt, and .abu-attachments is excluded from results.changes.
    expect(await changes(conversationId)).toEqual([
      { path: 'combined.txt', kind: 'created', newSha256: sha('png-extra'), size: 9, executable: false },
    ]);
  }, 60_000);
});
