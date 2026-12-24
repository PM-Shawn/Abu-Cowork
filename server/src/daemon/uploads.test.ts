import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import { createPayload } from '../backup/create';
import { withBackupOperation } from '../backup/operation';
import { prepareRestoreDatabase } from '../backup/restore';
import { unpackPayload } from '../backup/verify';
import { openStore } from '../store/store';
import { TransferRegistry } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import { bulkUpload as send, memoryBulk, openFileSession, type FileSession, type MemoryBulk } from './testing/fileServer';
import { IDEMPOTENCY_TTL_MS, pruneRequestResults } from '../link/idempotency';
import { MethodRouter } from '../link/session';
import { createCloudFolders, registerCloudFolderMethods } from './cloudFolders';
import { keepMessageFiles } from './messageFiles';
import { CHUNK_BYTES, createUploads, IDLE_SWEEP_MS, registerUploadMethods, RESERVED_BYTES, UPLOAD_IDLE_MS } from './uploads';
import type { RunService } from './runs';
import { createTasks, registerTaskMethods } from './workspaces';

const GIB = 1024 ** 3;
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const MTIME = 1_796_860_800_000;

/** Bytes that differ in every chunk, so each 4 MiB chunk has its own digest. */
function content(size: number, seed: number): Buffer {
  const bytes = Buffer.alloc(size);
  for (let index = 0; index < size; index += 4096) bytes.writeUInt32LE((index / 4096 + seed * 7919) >>> 0, index);
  return bytes;
}

function chunksOf(bytes: Buffer): Buffer[] {
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) chunks.push(bytes.subarray(offset, offset + CHUNK_BYTES));
  return chunks;
}

function fileEntry(path: string, bytes: Buffer, executable = false) {
  return { kind: 'file' as const, path, size: bytes.length, sha256: sha(bytes), mtime: MTIME, executable, chunks: chunksOf(bytes).map((chunk) => sha(chunk)) };
}

function linkEntry(path: string, linkTarget: string) {
  return { kind: 'symlink' as const, path, size: Buffer.byteLength(linkTarget), sha256: sha(linkTarget), mtime: MTIME, executable: false, chunks: [], linkTarget };
}
/** The runs of a task these tests create: queued, and never started. */
const tasksRuns = { queueFollowUp: () => false, enqueue: () => 'run-1', queuePositionAfterCommit: () => undefined } as unknown as RunService;

describe('uploads', () => {
  let fixture: ReturnType<typeof testStore>;
  let session: FileSession;
  let bulk: MemoryBulk;
  let available: number;
  let uploads: ReturnType<typeof createUploads>;

  beforeEach(async () => {
    fixture = testStore();
    available = 64 * GIB;
    const transfers = new TransferRegistry(fixture.clock, () => available);
    const router = new MethodRouter();
    uploads = createUploads(fixture.store, transfers, () => available);
    registerUploadMethods(router, uploads);
    registerTaskMethods(router, createTasks(fixture.store, () => tasksRuns));
    session = await openFileSession(fixture.store, { router });
    bulk = memoryBulk(transfers, session.device.deviceId);
  });

  afterEach(async () => {
    await bulk.close();
    await session.close();
    uploads.stop();
    fixture.dispose();
  });

  const beginAnswer = (files: unknown[], clientRequestId = randomUUID()) =>
    session.client.call('uploads.begin', { files, clientRequestId } as never);
  /** An upload that fits. */
  async function begin(files: unknown[], clientRequestId = randomUUID()) {
    const answer = await beginAnswer(files, clientRequestId);
    if ('noSpace' in answer) throw new Error('The folder does not fit');
    return answer;
  }
  const put = (uploadId: string, chunkSha256: string, clientRequestId = randomUUID()) =>
    session.client.call('uploads.put', { uploadId, chunkSha256, clientRequestId });
  const commit = (uploadId: string, clientRequestId = randomUUID()) => session.client.call('uploads.commit', { uploadId, clientRequestId });
  const abort = (uploadId: string, client: FileSession['client'] = session.client) =>
    client.call('uploads.abort', { uploadId, clientRequestId: randomUUID() });
  const uploadIds = () => (fixture.store.db.prepare('SELECT id FROM uploads').all() as Array<{ id: string }>).map((row) => row.id);
  const workspace = (id: string) => join(fixture.store.dataDir, 'workspaces', id);
  const cached = (requestId: string) => fixture.store.db.prepare('SELECT result FROM request_results WHERE device_id = ? AND request_id = ?')
    .get(session.device.deviceId, requestId);

  async function uploadAll(uploadId: string, files: Array<{ bytes: Buffer }>, missing: string[]) {
    const byDigest = new Map<string, Buffer>();
    for (const { bytes } of files) for (const chunk of chunksOf(bytes)) byDigest.set(sha(chunk), chunk);
    for (const digest of missing) expect(await send(bulk, await put(uploadId, digest), byDigest.get(digest)!)).toEqual({ ok: true });
  }

  it.each([
    ['a parent directory', '../a'],
    ['an absolute path', '/etc/passwd'],
    ['a Windows drive', 'C:/Windows/win.ini'],
  ])('refuses a manifest entry with %s at the request check', (_name, path) => {
    const request = { files: [fileEntry(path, Buffer.from('x'))], clientRequestId: randomUUID() };
    expect(methods['uploads.begin'].params.safeParse(request).success).toBe(false);
  });

  it('refuses a link that points out of the folder at the request check', () => {
    const request = { files: [linkEntry('docs/current', '../../outside')], clientRequestId: randomUUID() };
    expect(methods['uploads.begin'].params.safeParse(request).success).toBe(false);
    expect(methods['uploads.begin'].params.safeParse({ ...request, files: [linkEntry('docs/current', '../notes.txt')] }).success).toBe(true);
  });

  it('treats the NFD and NFC spellings of a name as one file and stores the NFC name', async () => {
    const nfc = 'caf\u00e9.txt';
    const nfd = 'cafe\u0301.txt';
    const bytes = Buffer.from('menu');
    await expect(begin([fileEntry(nfc, bytes), fileEntry(nfd, bytes)])).rejects.toMatchObject({ code: RpcErrorCode.nameTakenBySpelling });
    const started = await begin([fileEntry(nfd, bytes)]);
    await uploadAll(started.uploadId, [{ bytes }], started.missing);
    const { workspaceId } = await commit(started.uploadId);
    expect(readdirSync(workspace(workspaceId))).toEqual([nfc]);
    expect(fixture.store.db.prepare('SELECT path FROM file_manifests WHERE workspace_id = ?').all(workspaceId)).toEqual([{ path: nfc }]);
  });

  it('refuses a manifest with two names a computer holds as one file, as the results compare them', async () => {
    const bytes = Buffer.from('x');
    for (const [left, right] of [['Straße.txt', 'Strasse.txt'], ['ı.txt', 'i.txt'], ['Docs/a.txt', 'docs/b.txt']]) {
      await expect(begin([fileEntry(left, bytes), fileEntry(right, bytes)])).rejects.toMatchObject({ code: RpcErrorCode.nameTakenBySpelling });
    }
    await expect(begin([fileEntry('Notes', bytes), fileEntry('notes/a.txt', bytes)])).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  });

  it('refuses a file inside a link or a file of the same manifest', async () => {
    const bytes = Buffer.from('x');
    await expect(begin([linkEntry('docs', 'other'), fileEntry('docs/a.txt', bytes)])).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    await expect(begin([fileEntry('notes', bytes), fileEntry('notes/a.txt', bytes)])).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  });

  it('asks only for missing chunks, saves a chunk once its digest matches and resumes an interrupted one', async () => {
    const large = content(9 * 1024 * 1024, 1);
    const zeros = Buffer.alloc(8 * 1024 * 1024);
    const chunks = chunksOf(large);
    const requestId = randomUUID();
    const started = await begin([fileEntry('video.bin', large), fileEntry('zeros.bin', zeros)], requestId);
    // The two zero chunks are one chunk.
    expect(started.missing).toEqual([...chunks.map((chunk) => sha(chunk)), sha(zeros.subarray(0, CHUNK_BYTES))]);

    const first = await put(started.uploadId, sha(chunks[0]));
    expect(first).toMatchObject({ kind: 'upload', offset: 0 });
    expect(await send(bulk, first, Buffer.alloc(CHUNK_BYTES))).toEqual({ ok: false, reason: 'digestMismatch' });
    expect((await begin([fileEntry('video.bin', large), fileEntry('zeros.bin', zeros)], requestId)).missing).toContain(sha(chunks[0]));
    expect(await send(bulk, await put(started.uploadId, sha(chunks[0])), chunks[0])).toEqual({ ok: true });

    // The connection breaks after half of the second chunk; the same request resumes it.
    const secondRequest = randomUUID();
    const second = await put(started.uploadId, sha(chunks[1]), secondRequest);
    expect(await send(bulk, second, chunks[1].subarray(0, CHUNK_BYTES / 2))).toEqual({ ok: false, reason: 'sizeMismatch' });
    const resumed = await put(started.uploadId, sha(chunks[1]), secondRequest);
    expect(resumed).toEqual({ ...second, offset: CHUNK_BYTES / 2 });
    expect(await send(bulk, resumed, chunks[1].subarray(CHUNK_BYTES / 2))).toEqual({ ok: true });

    const again = await begin([fileEntry('video.bin', large), fileEntry('zeros.bin', zeros)], requestId);
    expect(again).toEqual({ ...started, missing: [sha(chunks[2]), sha(zeros.subarray(0, CHUNK_BYTES))] });
    await expect(put(started.uploadId, sha(chunks[0]))).rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
    await expect(put(started.uploadId, sha('not in the manifest'))).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    await expect(commit(started.uploadId)).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });

    await uploadAll(started.uploadId, [{ bytes: large }, { bytes: zeros }], again.missing);
    const { workspaceId } = await commit(started.uploadId);
    expect(readFileSync(join(workspace(workspaceId), 'video.bin')).equals(large)).toBe(true);
    expect(readFileSync(join(workspace(workspaceId), 'zeros.bin')).equals(zeros)).toBe(true);
    expect(existsSync(join(fixture.store.dataDir, 'uploads', started.uploadId))).toBe(false);
    expect((await begin([fileEntry('video.bin', large), fileEntry('zeros.bin', zeros)], requestId)).missing).toEqual([]);
  });

  it('takes a lost chunk again under the request that sent it first, from its start', async () => {
    const bytes = Buffer.from('notes');
    const requestId = randomUUID();
    const started = await begin([fileEntry('notes.txt', bytes)], requestId);
    const putRequest = randomUUID();
    expect(await send(bulk, await put(started.uploadId, sha(bytes), putRequest), bytes)).toEqual({ ok: true });
    rmSync(join(fixture.store.dataDir, 'uploads', started.uploadId, 'chunks', sha(bytes)));
    await expect(commit(started.uploadId)).rejects.toThrow();
    expect((await begin([fileEntry('notes.txt', bytes)], requestId)).missing).toEqual([sha(bytes)]);

    const again = await put(started.uploadId, sha(bytes), putRequest);
    expect(again.offset).toBe(0);
    expect(await send(bulk, again, bytes)).toEqual({ ok: true });
    const { workspaceId } = await commit(started.uploadId);
    expect(readFileSync(join(workspace(workspaceId), 'notes.txt'), 'utf8')).toBe('notes');
  });

  it('checks the content of a one-chunk file at commit, and publishes nothing when its chunk changed on disk', async () => {
    const bytes = Buffer.from('notes');
    const started = await begin([fileEntry('notes.txt', bytes)]);
    await uploadAll(started.uploadId, [{ bytes }], started.missing);
    writeFileSync(join(fixture.store.dataDir, 'uploads', started.uploadId, 'chunks', sha(bytes)), 'votes');
    await expect(commit(started.uploadId)).rejects.toMatchObject({ code: RpcErrorCode.invalidParams, message: expect.stringContaining('notes.txt') });
    expect(existsSync(workspace(started.uploadId))).toBe(false);
  });

  it('requests and replaces a saved chunk that changed on disk once a commit found it', async () => {
    const bytes = Buffer.from('notes');
    const files = [fileEntry('notes.txt', bytes)];
    const beginId = randomUUID();
    const putId = randomUUID();
    const commitId = randomUUID();
    const { uploadId } = await begin(files, beginId);
    expect(await send(bulk, await put(uploadId, sha(bytes), putId), bytes)).toEqual({ ok: true });
    const chunk = join(fixture.store.dataDir, 'uploads', uploadId, 'chunks', sha(bytes));
    writeFileSync(chunk, 'votes');
    // The chunk was checked as it arrived: a begin of the same run reads it no more.
    expect((await begin(files, beginId)).missing).toEqual([]);
    await expect(commit(uploadId, commitId)).rejects.toThrow('does not match its digest');

    available = RESERVED_BYTES + bytes.length + 2 * 4096;
    expect((await begin(files, beginId)).missing).toEqual([sha(bytes)]);
    expect(existsSync(chunk)).toBe(false);
    const again = await put(uploadId, sha(bytes), putId);
    expect(again.offset).toBe(0);
    expect(await send(bulk, again, bytes)).toEqual({ ok: true });
    await expect(commit(uploadId, commitId)).resolves.toEqual({ workspaceId: uploadId });
    expect(readFileSync(join(workspace(uploadId), 'notes.txt'), 'utf8')).toBe('notes');
  });

  it('keeps a concurrent duplicate commit from caching a temporary refusal', async () => {
    const { uploadId } = await begin([]);
    const requestId = randomUUID();
    const replies = await Promise.allSettled([commit(uploadId, requestId), commit(uploadId, requestId)]);

    expect(replies).toEqual(expect.arrayContaining([{ status: 'fulfilled', value: { workspaceId: uploadId } }]));
    await expect(commit(uploadId, requestId)).resolves.toEqual({ workspaceId: uploadId });
    expect(cached(requestId)).toEqual({ result: JSON.stringify({ result: { workspaceId: uploadId } }) });
    const other = await begin([]);
    await expect(commit(other.uploadId, requestId)).rejects.toMatchObject({ code: RpcErrorCode.requestConflict });
  });

  it('reserves space for concurrent commits and retries the refused request after space is available', async () => {
    const first = await begin([]);
    const second = await begin([]);
    const requestId = randomUUID();
    available = RESERVED_BYTES + 4096;

    const replies = await Promise.allSettled([commit(first.uploadId), commit(second.uploadId, requestId)]);
    expect(replies).toEqual([
      { status: 'fulfilled', value: { workspaceId: first.uploadId } },
      { status: 'rejected', reason: expect.objectContaining({ message: 'Not enough space on the server' }) },
    ]);

    available = RESERVED_BYTES;
    await expect(commit(second.uploadId, requestId)).rejects.toThrow('Not enough space on the server');
    expect(cached(requestId)).toBeUndefined();
    available += 4096;
    await expect(commit(second.uploadId, requestId)).resolves.toEqual({ workspaceId: second.uploadId });
  });

  it('checks the digest of each whole file at commit', async () => {
    const bytes = Buffer.from('report');
    const wrong = { ...fileEntry('report.md', bytes), sha256: sha('other') };
    const started = await begin([wrong]);
    await uploadAll(started.uploadId, [{ bytes }], started.missing);
    await expect(commit(started.uploadId)).rejects.toMatchObject({ code: RpcErrorCode.invalidParams, message: expect.stringContaining('report.md') });
    expect(existsSync(workspace(started.uploadId))).toBe(false);
  });

  it('creates executable files, links inside the folder and the base manifest', async () => {
    const script = Buffer.from('#!/bin/sh\necho ran\n');
    const notes = Buffer.from('notes');
    const files = [fileEntry('bin/run.sh', script, true), fileEntry('notes.txt', notes), linkEntry('docs/current.txt', '../notes.txt')];
    const started = await begin(files);
    await uploadAll(started.uploadId, [{ bytes: script }, { bytes: notes }], started.missing);
    const { workspaceId } = await commit(started.uploadId);
    const root = workspace(workspaceId);
    expect(lstatSync(join(root, 'bin/run.sh')).mode & 0o777).toBe(0o770);
    expect(lstatSync(join(root, 'notes.txt')).mode & 0o777).toBe(0o660);
    expect(lstatSync(join(root, 'notes.txt')).mtimeMs).toBe(MTIME);
    expect(readlinkSync(join(root, 'docs/current.txt'))).toBe('../notes.txt');
    expect(fixture.store.db.prepare('SELECT path, kind, size, sha256, mtime, executable, link_target FROM file_manifests WHERE workspace_id = ? ORDER BY path').all(workspaceId)).toEqual([
      { path: 'bin/run.sh', kind: 'file', size: script.length, sha256: sha(script), mtime: MTIME, executable: 1, link_target: null },
      { path: 'docs/current.txt', kind: 'symlink', size: 12, sha256: sha('../notes.txt'), mtime: MTIME, executable: 0, link_target: '../notes.txt' },
      { path: 'notes.txt', kind: 'file', size: notes.length, sha256: sha(notes), mtime: MTIME, executable: 0, link_target: null },
    ]);
    // A repeated commit answers with the same folder.
    expect(await commit(started.uploadId)).toEqual({ workspaceId });
  });

  it('reports the free space as the available space less 5 GiB', async () => {
    available = RESERVED_BYTES + GIB;
    const started = await begin([fileEntry('a.txt', Buffer.from('a'))]);
    expect(started).toMatchObject({ freeBytes: GIB, capacityKind: 'disk' });
    available = 4 * GIB;
    await expect(put(started.uploadId, started.missing[0])).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  });

  it('answers that a folder does not fit and keeps nothing of it, counting an entry for each file and folder', async () => {
    available = RESERVED_BYTES;
    const files = [fileEntry('a.txt', Buffer.from('a')), fileEntry('empty/b.txt', Buffer.alloc(0))];
    const requestId = randomUUID();
    // Two files, the folder `empty` and the folder itself.
    expect(await beginAnswer(files, requestId)).toEqual({ noSpace: true, neededBytes: 1 + 4 * 4096, freeBytes: 0, capacityKind: 'disk' });
    expect(cached(requestId)).toBeUndefined();
    expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM uploads').get()).toEqual({ count: 0 });
    expect(readdirSync(join(fixture.store.dataDir, 'uploads'))).toEqual([]);
    available += 1 + 4 * 4096;
    expect(await begin(files, requestId)).toMatchObject({ missing: [sha('a')] });
  });

  it('keeps at most 10 unfinished uploads for each computer', async () => {
    const bytes = Buffer.from('x');
    const requestId = randomUUID();
    const extraId = randomUUID();
    const extra = [fileEntry('one-more.txt', bytes)];
    const started = [await begin([fileEntry('0.txt', bytes)], requestId)];
    for (let index = 1; index < 10; index++) started.push(await begin([fileEntry(`${index}.txt`, bytes)]));
    await expect(begin(extra, extraId)).rejects.toMatchObject({ code: RpcErrorCode.tooManyUploads });
    expect(cached(extraId)).toBeUndefined();
    // An upload asked for again is no new one, and another computer has its own count.
    expect(await begin([fileEntry('0.txt', bytes)], requestId)).toEqual(started[0]);
    const other = await openFileSession(fixture.store, { router: session.router, name: 'other' });
    try {
      expect(await other.client.call('uploads.begin', { files: [fileEntry('a.txt', bytes)], clientRequestId: randomUUID() } as never))
        .toMatchObject({ missing: [sha(bytes)] });
    } finally { await other.close(); }
    // A folder that became a task's leaves room for another.
    await uploadAll(started[0].uploadId, [{ bytes }], started[0].missing);
    await commit(started[0].uploadId);
    await expect(begin(extra, extraId)).rejects.toMatchObject({ code: RpcErrorCode.tooManyUploads });
    fixture.store.db.prepare("UPDATE uploads SET target_id = 'task' WHERE id = ?").run(started[0].uploadId);
    expect(await begin(extra, extraId)).toMatchObject({ missing: [sha(bytes)] });
  });

  it('removes an upload no one has touched for 7 days, with its folder, its record and what it kept in memory', async () => {
    const notes = Buffer.from('notes');
    const idle = await begin([fileEntry('notes.txt', notes), fileEntry('more.txt', Buffer.from('more'))]);
    expect(await send(bulk, await put(idle.uploadId, sha(notes)), notes)).toEqual({ ok: true });
    const unused = await begin([fileEntry('notes.txt', notes)]);
    await uploadAll(unused.uploadId, [{ bytes: notes }], unused.missing);
    await commit(unused.uploadId);
    fixture.clock.advance(6 * 24 * 60 * 60 * 1000);
    const active = await begin([fileEntry('active.txt', notes)]);
    fixture.clock.advance(24 * 60 * 60 * 1000 + 1);

    await begin([fileEntry('later.txt', notes)]);
    const ids = (fixture.store.db.prepare('SELECT id FROM uploads').all() as Array<{ id: string }>).map((row) => row.id);
    expect(ids).toContain(active.uploadId);
    expect(ids).not.toContain(idle.uploadId);
    expect(ids).not.toContain(unused.uploadId);
    expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM upload_chunks WHERE upload_id = ?').get(idle.uploadId)).toEqual({ count: 0 });
    expect(existsSync(join(fixture.store.dataDir, 'uploads', idle.uploadId))).toBe(false);
    // The folder no task took is removed with its manifest.
    expect(existsSync(workspace(unused.uploadId))).toBe(false);
    expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM file_manifests WHERE workspace_id = ?').get(unused.uploadId)).toEqual({ count: 0 });
    await expect(put(idle.uploadId, sha(Buffer.from('more')))).rejects.toMatchObject({ code: RpcErrorCode.notFound });
  });

  it('gives up an upload at once while a backup runs, keeps its folder and record until the backup ended, then removes them', async () => {
    const notes = Buffer.from('notes');
    const unusedRequest = randomUUID();
    const unused = await begin([fileEntry('notes.txt', notes)], unusedRequest);
    await uploadAll(unused.uploadId, [{ bytes: notes }], unused.missing);
    await commit(unused.uploadId);
    const openRequest = randomUUID();
    const open = await begin([fileEntry('open.txt', notes)], openRequest);
    const idle = await begin([fileEntry('idle.txt', notes)]);
    const backup = Promise.withResolvers<void>();
    const running = withBackupOperation(fixture.store, () => backup.promise);
    try {
      // The backup's copy of the database names the folder and its manifest: both stay, and no request uses them.
      expect(await abort(unused.uploadId)).toEqual({ ok: true });
      expect(await abort(open.uploadId)).toEqual({ ok: true });
      expect(existsSync(workspace(unused.uploadId))).toBe(true);
      expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM file_manifests WHERE workspace_id = ?').get(unused.uploadId)).toEqual({ count: 1 });
      await expect(put(open.uploadId, sha(notes))).rejects.toMatchObject({ code: RpcErrorCode.notFound });
      await expect(commit(unused.uploadId)).rejects.toMatchObject({ code: RpcErrorCode.notFound });
      await expect(beginAnswer([fileEntry('open.txt', notes)], openRequest)).rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
      await expect(session.client.call('tasks.create', {
        message: 'Use it', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' },
        workspace: { kind: 'upload', uploadId: unused.uploadId }, origin: { deviceId: session.device.deviceId }, clientRequestId: randomUUID(),
      })).rejects.toMatchObject({ code: RpcErrorCode.notFound });
      fixture.clock.advance(UPLOAD_IDLE_MS + 1);
      await begin([fileEntry('later.txt', notes)]);
      expect(uploadIds()).toEqual(expect.arrayContaining([unused.uploadId, open.uploadId, idle.uploadId]));
    } finally {
      backup.resolve();
      await running;
    }
    await begin([fileEntry('after.txt', notes)]);
    expect(uploadIds()).not.toContain(idle.uploadId);
    expect(uploadIds()).not.toContain(unused.uploadId);
    expect(uploadIds()).not.toContain(open.uploadId);
    expect(existsSync(workspace(unused.uploadId))).toBe(false);
    expect(existsSync(join(fixture.store.dataDir, 'uploads', open.uploadId))).toBe(false);
  });

  it('counts no upload given up while a backup runs, and keeps it given up until its files are removed', async () => {
    const notes = Buffer.from('notes');
    const unused = await begin([fileEntry('notes.txt', notes)]);
    await uploadAll(unused.uploadId, [{ bytes: notes }], unused.missing);
    await commit(unused.uploadId);
    const started = [unused];
    for (let index = 1; index < 10; index++) started.push(await begin([fileEntry(`${index}.txt`, notes)]));
    const backup = Promise.withResolvers<void>();
    const running = withBackupOperation(fixture.store, () => backup.promise);
    try {
      for (const { uploadId } of started) expect(await abort(uploadId)).toEqual({ ok: true });
      // The ten given up keep their files for the backup, and leave their places free.
      expect(await begin([fileEntry('one-more.txt', notes)])).toMatchObject({ missing: [sha(notes)] });
      // A day later, with the backup still running, the folder is still given up.
      fixture.clock.advance(IDEMPOTENCY_TTL_MS + 1);
      await begin([fileEntry('a-day-later.txt', notes)]);
      expect(uploadIds()).toContain(unused.uploadId);
      await expect(session.client.call('tasks.create', {
        message: 'Use it', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' },
        workspace: { kind: 'upload', uploadId: unused.uploadId }, origin: { deviceId: session.device.deviceId }, clientRequestId: randomUUID(),
      })).rejects.toMatchObject({ code: RpcErrorCode.notFound });
    } finally {
      backup.resolve();
      await running;
    }
    await begin([fileEntry('after.txt', notes)]);
    expect(uploadIds()).not.toContain(unused.uploadId);
    // With its upload removed, the record of the request that began it ends with the receipts.
    fixture.clock.advance(IDEMPOTENCY_TTL_MS + 1);
    pruneRequestResults(fixture.store);
    expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM aborted_uploads').get()).toEqual({ count: 0 });
  });

  it('gives up a folder committed for no task with its manifest, and refuses to give up an upload of another computer', async () => {
    const notes = Buffer.from('notes');
    const unused = await begin([fileEntry('notes.txt', notes)]);
    await uploadAll(unused.uploadId, [{ bytes: notes }], unused.missing);
    await commit(unused.uploadId);
    expect(await abort(unused.uploadId)).toEqual({ ok: true });
    expect(uploadIds()).toEqual([]);
    expect(existsSync(workspace(unused.uploadId))).toBe(false);
    expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM file_manifests WHERE workspace_id = ?').get(unused.uploadId)).toEqual({ count: 0 });
    // An upload already gone is given up again with the same answer.
    expect(await abort(unused.uploadId)).toEqual({ ok: true });

    const open = await begin([fileEntry('a.txt', notes)]);
    const other = await openFileSession(fixture.store, { router: session.router, name: 'other' });
    try {
      // Unknown and other-device upload ids both answer { ok: true } and touch nothing.
      expect(await abort(randomUUID(), other.client)).toEqual({ ok: true });
      expect(await abort(open.uploadId, other.client)).toEqual({ ok: true });
    } finally { await other.close(); }
    expect(uploadIds()).toEqual([open.uploadId]);
  });

  it('gives up an upload by the request that began it, when the computer never got the answer of uploads.begin', async () => {
    const notes = Buffer.from('notes');
    const beginRequestId = randomUUID();
    const lost = await begin([fileEntry('notes.txt', notes)], beginRequestId);
    const abortBy = (id: string, client: FileSession['client'] = session.client) =>
      client.call('uploads.abort', { beginRequestId: id, clientRequestId: randomUUID() });

    const other = await openFileSession(fixture.store, { router: session.router, name: 'other' });
    try {
      // Unknown and other-device beginRequestIds both answer { ok: true } and touch nothing.
      expect(await abortBy(randomUUID(), other.client)).toEqual({ ok: true });
      expect(await abortBy(beginRequestId, other.client)).toEqual({ ok: true });
    } finally { await other.close(); }
    expect(uploadIds()).toEqual([lost.uploadId]);
    expect(await abortBy(beginRequestId)).toEqual({ ok: true });
    expect(uploadIds()).toEqual([]);
    expect(existsSync(join(fixture.store.dataDir, 'uploads', lost.uploadId))).toBe(false);
    // A request that never reached the server began nothing, and is answered the same.
    expect(await abortBy(randomUUID())).toEqual({ ok: true });
    // An upload is named one way.
    expect(methods['uploads.abort'].params.safeParse({ uploadId: lost.uploadId, beginRequestId, clientRequestId: randomUUID() }).success).toBe(false);
  });

  it('records aborted beginRequestId so out-of-order and replayed uploads.begin fail with alreadyHandled and create no upload', async () => {
    const outOfOrderId = randomUUID();
    const bytes = Buffer.from('payload');
    // Out-of-order: abort arrives before uploads.begin.
    expect(await session.client.call('uploads.abort', { beginRequestId: outOfOrderId, clientRequestId: randomUUID() })).toEqual({ ok: true });
    await expect(session.client.call('uploads.begin', {
      files: [fileEntry('doc.txt', bytes)], clientRequestId: outOfOrderId,
    })).rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
    expect(uploadIds()).toEqual([]);

    // Replay: begin succeeds, abort removes it, then replayed begin with the same id is refused.
    const replayedId = randomUUID();
    const files = [fileEntry('doc.txt', bytes)];
    const first = await begin(files, replayedId);
    expect(await session.client.call('uploads.abort', { beginRequestId: replayedId, clientRequestId: randomUUID() })).toEqual({ ok: true });
    expect(uploadIds()).toEqual([]);
    expect(existsSync(join(fixture.store.dataDir, 'uploads', first.uploadId))).toBe(false);
    await expect(session.client.call('uploads.begin', { files, clientRequestId: replayedId }))
      .rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
    expect(uploadIds()).toEqual([]);

    // Another device aborting the same beginRequestId does not block this device.
    const sharedId = randomUUID();
    const other = await openFileSession(fixture.store, { router: session.router, name: 'other-abort' });
    try {
      expect(await other.client.call('uploads.abort', { beginRequestId: sharedId, clientRequestId: randomUUID() })).toEqual({ ok: true });
    } finally { await other.close(); }
    const begunBySelf = await begin([fileEntry('own.txt', bytes)], sharedId);
    expect(uploadIds()).toEqual([begunBySelf.uploadId]);
    expect(await abort(begunBySelf.uploadId)).toEqual({ ok: true });

    // Aborted records are pruned by pruneRequestResults on the same TTL as request_results.
    fixture.clock.advance(IDEMPOTENCY_TTL_MS - 1);
    pruneRequestResults(fixture.store);
    await expect(session.client.call('uploads.begin', { files, clientRequestId: outOfOrderId }))
      .rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
    fixture.clock.advance(1);
    pruneRequestResults(fixture.store);
    const freshAfterExpiry = await begin(files, outOfOrderId);
    expect(uploadIds()).toEqual([freshAfterExpiry.uploadId]);
  });

  it('keeps committing locked through the commit transaction so a concurrent abort cannot break commit or remove its workspace', async () => {
    const bytes = Buffer.from('hello');
    const beginRequestId = randomUUID();
    const started = await begin([fileEntry('hello.txt', bytes)], beginRequestId);
    await uploadAll(started.uploadId, [{ bytes }], started.missing);

    // Direct assemble-to-commit window for a new-task upload: abort must see committing and leave files intact.
    const assembled = await uploads.assemble(session.device.deviceId, started.uploadId);
    expect(assembled.moved).toBe(true);
    expect(() => uploads.abortBegun(session.device.deviceId, beginRequestId)).toThrow(/being committed/);
    expect(() => uploads.abort(session.device.deviceId, started.uploadId)).toThrow(/being committed/);
    expect(existsSync(workspace(started.uploadId))).toBe(true);
    expect(uploads.commit(started.uploadId, assembled, () => {})).toEqual({ workspaceId: started.uploadId });
    expect(readFileSync(join(workspace(started.uploadId), 'hello.txt'), 'utf8')).toBe('hello');
  });

  it('keeps committing locked through commit for conversation attachments when abort arrives mid-commit', async () => {
    fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, origin_device_id, workspace_kind, workspace_id,
      status, write_back_pending, created_at, updated_at) VALUES ('conv-race', 'Task', 'cloud', ?, 'empty', 'conv-race', 'finished', 0, 1, 1)`)
      .run(session.device.deviceId);
    mkdirSync(workspace('conv-race'), { recursive: true });
    const bytes = Buffer.from('photo');
    const group = randomUUID();
    const beginRequestId = randomUUID();
    const started = await session.client.call('uploads.begin', {
      conversationId: 'conv-race', files: [fileEntry(`.abu-attachments/${group}/photo.png`, bytes)], clientRequestId: beginRequestId,
    });
    if ('noSpace' in started) throw new Error('Expected space');
    await uploadAll(started.uploadId, [{ bytes }], started.missing);

    // Direct assemble-to-commit window for a conversation attachment upload: abort must fail retryably and leave manifest intact.
    const secondGroup = randomUUID();
    const secondBeginId = randomUUID();
    const secondStarted = await session.client.call('uploads.begin', {
      conversationId: 'conv-race', files: [fileEntry(`.abu-attachments/${secondGroup}/photo.png`, bytes)], clientRequestId: secondBeginId,
    });
    if ('noSpace' in secondStarted) throw new Error('Expected space');
    await uploadAll(secondStarted.uploadId, [{ bytes }], secondStarted.missing);
    const assembled = await uploads.assemble(session.device.deviceId, secondStarted.uploadId);
    expect(assembled.moved).toBe(true);
    expect(() => uploads.abortBegun(session.device.deviceId, secondBeginId)).toThrow(/being committed/);
    expect(uploads.commit(secondStarted.uploadId, assembled, () => {})).toEqual({ workspaceId: secondStarted.uploadId });
    expect(readFileSync(join(workspace('conv-race'), '.abu-attachments', secondGroup, 'photo.png'), 'utf8')).toBe('photo');

    // Concurrent RPC: fire commit and abort while commit is assembling / finishing.
    const state = fixture.store.db.prepare('SELECT state FROM uploads WHERE id = ?');
    const commitCall = commit(started.uploadId);
    while ((state.get(started.uploadId) as { state: string }).state !== 'committing') {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const abortCall = session.client.call('uploads.abort', { beginRequestId, clientRequestId: randomUUID() });
    const [commitResult, abortOutcome] = await Promise.allSettled([commitCall, abortCall]);
    expect(commitResult).toEqual({ status: 'fulfilled', value: { workspaceId: started.uploadId } });
    // Either abort hit the committing guard (retryable invalidParams) or arrived right after commit finished ({ ok: true }).
    if (abortOutcome.status === 'rejected') {
      expect(abortOutcome.reason).toMatchObject({ code: RpcErrorCode.invalidParams });
    } else {
      expect(abortOutcome.value).toEqual({ ok: true });
    }
    expect(readFileSync(join(workspace('conv-race'), '.abu-attachments', group, 'photo.png'), 'utf8')).toBe('photo');
  });

  it('refuses a chunk that arrives after its upload was given up, and keeps nothing of it', async () => {
    const bytes = Buffer.from('late');
    const started = await begin([fileEntry('late.txt', bytes)]);
    const offer = await put(started.uploadId, sha(bytes));
    expect(await abort(started.uploadId)).toEqual({ ok: true });
    expect(await send(bulk, offer, bytes)).toEqual({ ok: false, reason: 'unknownTransfer' });
    expect(existsSync(join(fixture.store.dataDir, 'uploads', started.uploadId))).toBe(false);
    expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM upload_chunks').get()).toEqual({ count: 0 });
  });

  it('removes an idle upload within the hour while no computer asks anything, until it is stopped', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const uploads = createUploads(fixture.store, new TransferRegistry(fixture.clock, () => available), () => available);
      const notes = Buffer.from('notes');
      const begin = (name: string) => {
        const answer = uploads.begin('desktop-a', { files: [fileEntry(name, notes)], clientRequestId: randomUUID() } as never);
        if (!('uploadId' in answer)) throw new Error('The upload did not start');
        return answer;
      };
      const idle = begin('notes.txt');
      const kept = begin('kept.txt');
      fixture.store.db.prepare('UPDATE uploads SET last_active_at = ? WHERE id = ?').run(fixture.clock() - UPLOAD_IDLE_MS, idle.uploadId);
      const ids = () => (fixture.store.db.prepare('SELECT id FROM uploads').all() as Array<{ id: string }>).map((row) => row.id);

      vi.advanceTimersByTime(IDLE_SWEEP_MS - 1);
      expect(ids()).toContain(idle.uploadId);
      vi.advanceTimersByTime(1);
      expect(ids()).toEqual([kept.uploadId]);

      uploads.stop();
      fixture.store.db.prepare('UPDATE uploads SET last_active_at = ? WHERE id = ?').run(fixture.clock() - UPLOAD_IDLE_MS, kept.uploadId);
      vi.advanceTimersByTime(IDLE_SWEEP_MS);
      expect(ids()).toEqual([kept.uploadId]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('commits a folder whose chunks filled the space it was sent into, moving each chunk into its file', async () => {
    const parts = [content(3 * 1024 * 1024, 5), content(3 * 1024 * 1024, 6), content(3 * 1024 * 1024, 7)];
    const files = parts.map((bytes, index) => fileEntry(`part-${index}.bin`, bytes));
    // Room for the folder and its entries, and one more MiB.
    available = RESERVED_BYTES + 9 * 1024 * 1024 + 4 * 4096 + 1024 * 1024;
    const started = await begin(files);
    for (const bytes of parts) {
      expect(await send(bulk, await put(started.uploadId, sha(bytes)), bytes)).toEqual({ ok: true });
      // The disk the test stands for holds the chunk now.
      available -= bytes.length;
    }
    const chunk = join(fixture.store.dataDir, 'uploads', started.uploadId, 'chunks', sha(parts[0]));
    const inode = lstatSync(chunk).ino;

    const { workspaceId } = await commit(started.uploadId);
    parts.forEach((bytes, index) => expect(readFileSync(join(workspace(workspaceId), `part-${index}.bin`)).equals(bytes)).toBe(true));
    expect(lstatSync(join(workspace(workspaceId), 'part-0.bin')).ino).toBe(inode);
  });

  it('takes a chunk only at the size its file declares, and refuses a chunk named with two sizes', async () => {
    const bytes = Buffer.from('short');
    const declared = { ...fileEntry('short.txt', bytes), size: 6 };
    const started = await begin([declared]);
    expect(await send(bulk, await put(started.uploadId, sha(bytes)), bytes)).toEqual({ ok: false, reason: 'sizeMismatch' });
    // A chunk named with two sizes is refused when the upload begins.
    await expect(begin([fileEntry('a.txt', bytes), { ...fileEntry('b.txt', bytes), size: 6 }]))
      .rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  });

  it('tells the free space before sending without keeping an upload, and takes the test data of one speed test', async () => {
    available = RESERVED_BYTES + 3 * GIB;
    expect(await session.client.call('uploads.estimate', { speedTest: false })).toEqual({ freeBytes: 3 * GIB, capacityKind: 'disk' });
    const estimate = await session.client.call('uploads.estimate', { speedTest: true });
    expect(estimate).toMatchObject({ freeBytes: 3 * GIB, capacityKind: 'disk', speedTest: { kind: 'upload', offset: 0 } });
    expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM uploads').get()).toEqual({ count: 0 });

    // The test data is thrown away: nothing is staged, and the offer is used once.
    expect(await send(bulk, estimate.speedTest!, content(6 * 1024 * 1024, 3))).toEqual({ ok: true });
    expect(readdirSync(join(fixture.store.dataDir, 'uploads'))).toEqual([]);
    expect(await send(bulk, estimate.speedTest!, Buffer.from('again'))).toEqual({ ok: false, reason: 'unknownTransfer' });

    const other = await openFileSession(fixture.store, { router: session.router, name: 'other' });
    try {
      const offer = (await other.client.call('uploads.estimate', { speedTest: true })).speedTest!;
      expect(await send(bulk, offer, Buffer.from('not mine'))).toEqual({ ok: false, reason: 'unknownTransfer' });
    } finally { await other.close(); }
  });

  describe('a commit the daemon stopped in', () => {
    /** The daemon starts again on the same data, with nothing in memory. */
    async function restart() {
      await bulk.close();
      await session.close();
      const transfers = new TransferRegistry(fixture.clock, () => available);
      const router = new MethodRouter();
      registerUploadMethods(router, createUploads(fixture.store, transfers, () => available));
      session = await openFileSession(fixture.store, { router });
      bulk = memoryBulk(transfers, session.device.deviceId);
    }

    const notes = Buffer.from('notes');
    const large = content(5 * 1024 * 1024, 4);
    const files = [fileEntry('notes.txt', notes), fileEntry('data/large.bin', large)];

    /** A folder whose chunks have all arrived. */
    async function sentFolder() {
      const requestId = randomUUID();
      const started = await begin(files, requestId);
      await uploadAll(started.uploadId, [{ bytes: notes }, { bytes: large }], started.missing);
      return { requestId, uploadId: started.uploadId };
    }

    const uploadDirectory = (uploadId: string) => join(fixture.store.dataDir, 'uploads', uploadId);
    const stateOf = (uploadId: string) => (fixture.store.db.prepare('SELECT state FROM uploads WHERE id = ?').get(uploadId) as { state: string }).state;
    const setState = (uploadId: string, state: string) => fixture.store.db.prepare('UPDATE uploads SET state = ? WHERE id = ?').run(state, uploadId);

    function expectFolder(root: string) {
      expect(readFileSync(join(root, 'notes.txt')).equals(notes)).toBe(true);
      expect(readFileSync(join(root, 'data/large.bin')).equals(large)).toBe(true);
    }

    it('opens the upload again when it stopped before the folder moved, and the commit runs again', async () => {
      const { requestId, uploadId } = await sentFolder();
      // Stopped while assembling: the record says committing, half a folder is assembled.
      setState(uploadId, 'committing');
      mkdirSync(join(uploadDirectory(uploadId), 'assembled'), { recursive: true });
      writeFileSync(join(uploadDirectory(uploadId), 'assembled', 'notes.txt'), 'no');

      await restart();

      expect(stateOf(uploadId)).toBe('open');
      expect(existsSync(join(uploadDirectory(uploadId), 'assembled'))).toBe(false);
      expect(existsSync(workspace(uploadId))).toBe(false);
      expect((await begin(files, requestId)).missing).toEqual([]);
      expect(await commit(uploadId)).toEqual({ workspaceId: uploadId });
      expectFolder(workspace(uploadId));
      expect(existsSync(uploadDirectory(uploadId))).toBe(false);
    });

    it('finishes the commit at the start when it stopped after the folder moved, and answers the commit from it', async () => {
      const { uploadId } = await sentFolder();
      // Stopped between the move and the record: the folder is in place, the record says committing.
      setState(uploadId, 'committing');
      mkdirSync(join(workspace(uploadId), 'data'), { recursive: true });
      writeFileSync(join(workspace(uploadId), 'notes.txt'), notes);
      writeFileSync(join(workspace(uploadId), 'data/large.bin'), large);

      await restart();

      expect(stateOf(uploadId)).toBe('committed');
      expect(fixture.store.db.prepare('SELECT path FROM file_manifests WHERE workspace_id = ? ORDER BY path').all(uploadId))
        .toEqual([{ path: 'data/large.bin' }, { path: 'notes.txt' }]);
      expect(existsSync(uploadDirectory(uploadId))).toBe(false);
      expect(await commit(uploadId)).toEqual({ workspaceId: uploadId });
      expectFolder(workspace(uploadId));
    });

    it('removes the upload folder at the start when it stopped after the record', async () => {
      const { uploadId } = await sentFolder();
      expect(await commit(uploadId)).toEqual({ workspaceId: uploadId });
      // Stopped before the folder was removed after the reply.
      mkdirSync(join(uploadDirectory(uploadId), 'chunks'), { recursive: true });
      writeFileSync(join(uploadDirectory(uploadId), 'chunks', sha(notes)), notes);

      await restart();

      expect(existsSync(uploadDirectory(uploadId))).toBe(false);
      expect(stateOf(uploadId)).toBe('committed');
      expectFolder(workspace(uploadId));
    });

    it('keeps the chunks of a commit that failed, so the computer can commit again', async () => {
      const { requestId, uploadId } = await sentFolder();
      // The folder cannot be assembled: a chunk file went missing on the server's disk.
      const chunk = join(uploadDirectory(uploadId), 'chunks', sha(notes));
      const kept = readFileSync(chunk);
      rmSync(chunk);
      await expect(commit(uploadId)).rejects.toThrow();
      expect(existsSync(workspace(uploadId))).toBe(false);

      // The computer asks again: only the lost chunk is missing, and the commit goes through.
      expect((await begin(files, requestId)).missing).toEqual([sha(notes)]);
      expect(stateOf(uploadId)).toBe('open');
      expect(await send(bulk, await put(uploadId, sha(notes)), kept)).toEqual({ ok: true });
      expect(await commit(uploadId)).toEqual({ workspaceId: uploadId });
      expectFolder(workspace(uploadId));
    });
  });

  describe('the chunks an upload saved before the daemon started again', () => {
    /** The daemon starts again on the same data, with nothing in memory; cloud folders answer beside uploads. */
    async function restart() {
      await bulk.close();
      await session.close();
      uploads.stop();
      const transfers = new TransferRegistry(fixture.clock, () => available);
      const router = new MethodRouter();
      uploads = createUploads(fixture.store, transfers, () => available);
      registerUploadMethods(router, uploads);
      registerCloudFolderMethods(router, createCloudFolders(fixture.store, transfers, () => false));
      session = await openFileSession(fixture.store, { router });
      bulk = memoryBulk(transfers, session.device.deviceId);
    }

    const chunkPath = (uploadId: string, digest: string) => join(fixture.store.dataDir, 'uploads', uploadId, 'chunks', digest);
    /** Changes a saved chunk on disk and keeps its size. */
    const damage = (uploadId: string, digest: string) => {
      const bytes = readFileSync(chunkPath(uploadId, digest));
      bytes[0] ^= 0xff;
      writeFileSync(chunkPath(uploadId, digest), bytes);
    };

    async function sentChunks(bytes: Buffer) {
      const requestId = randomUUID();
      const files = [fileEntry('data.bin', bytes)];
      const started = await begin(files, requestId);
      await uploadAll(started.uploadId, [{ bytes }], started.missing);
      return { requestId, files, uploadId: started.uploadId, digests: chunksOf(bytes).map((chunk) => sha(chunk)) };
    }

    it('reads each saved chunk once in a run, and a repeated begin checks only its size', async () => {
      const { requestId, files, uploadId, digests } = await sentChunks(content(3 * CHUNK_BYTES, 5));
      await restart();
      expect((await begin(files, requestId)).missing).toEqual([]);

      // Read once already: a change that keeps the size is not read again, a change of size is seen.
      damage(uploadId, digests[0]);
      writeFileSync(chunkPath(uploadId, digests[1]), 'short');
      expect((await begin(files, requestId)).missing).toEqual([digests[1]]);
    });

    it('takes a damaged chunk again after the daemon started again', async () => {
      const { requestId, files, uploadId, digests } = await sentChunks(content(2 * CHUNK_BYTES, 6));
      damage(uploadId, digests[1]);
      await restart();
      expect((await begin(files, requestId)).missing).toEqual([digests[1]]);
      expect(existsSync(chunkPath(uploadId, digests[1]))).toBe(false);
    });

    it('lets a put of the same upload wait for the reading a begin started', async () => {
      const { requestId, files, uploadId, digests } = await sentChunks(content(2 * CHUNK_BYTES, 7));
      damage(uploadId, digests[1]);
      await restart();
      const [again, offer] = await Promise.all([begin(files, requestId), put(uploadId, digests[1])]);
      expect(again.missing).toEqual([digests[1]]);
      expect(offer).toMatchObject({ kind: 'upload', offset: 0 });
    });

    it('answers other requests while it reads the saved chunks', async () => {
      const { requestId, files } = await sentChunks(content(32 * CHUNK_BYTES, 8));
      await restart();
      const answered: string[] = [];
      // The begin goes first on the connection: the daemon takes the list request only once the begin lets it.
      const again = begin(files, requestId).then((answer) => {
        answered.push('uploads.begin');
        return answer;
      });
      const folders = session.client.call('cloudFolders.list', {}).then(() => answered.push('cloudFolders.list'));
      await Promise.all([again, folders]);
      expect(answered).toEqual(['cloudFolders.list', 'uploads.begin']);
      expect((await again).missing).toEqual([]);
    }, 30_000);
  });

  it('keeps an upload to the computer that began it', async () => {
    const bytes = Buffer.from('mine');
    const started = await begin([fileEntry('a.txt', bytes)]);
    const other = await openFileSession(fixture.store, { router: session.router, name: 'other' });
    try {
      await expect(other.client.call('uploads.put', { uploadId: started.uploadId, chunkSha256: started.missing[0], clientRequestId: randomUUID() }))
        .rejects.toMatchObject({ code: RpcErrorCode.notFound });
    } finally { await other.close(); }
  });

  describe('attachments for an existing conversation', () => {
    function insertConversation(id: string, workspaceKind: 'upload' | 'empty' | 'cloudFolder', workspaceId: string) {
      fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, origin_device_id, workspace_kind, workspace_id,
        permission_mode, model, status, write_back_pending, created_at, updated_at)
        VALUES (?, 'Task', 'cloud', ?, ?, ?, 'standard', '{"providerId":"p","modelId":"m"}', 'finished', 0, 1, 1)`)
        .run(id, session.device.deviceId, workspaceKind, workspaceId);
    }

    async function beginInto(conversationId: string, group: string, bytes: Buffer, name = 'photo.png') {
      const answer = await session.client.call('uploads.begin', {
        conversationId, files: [fileEntry(`.abu-attachments/${group}/${name}`, bytes)], clientRequestId: randomUUID(),
      });
      if ('noSpace' in answer) throw new Error('Expected space');
      return answer;
    }
    const manifestPaths = (workspaceId: string) => (fixture.store.db.prepare('SELECT path FROM file_manifests WHERE workspace_id = ? ORDER BY path')
      .all(workspaceId) as Array<{ path: string }>).map((row) => row.path);

    it('frees the place of each upload into a conversation the computer gives up, so the eleventh can begin', async () => {
      insertConversation('conv-abort', 'empty', 'conv-abort');
      mkdirSync(workspace('conv-abort'), { recursive: true });
      const bytes = Buffer.from('x');
      const started = [];
      for (let index = 0; index < 10; index++) started.push(await beginInto('conv-abort', randomUUID(), bytes));
      await expect(beginInto('conv-abort', randomUUID(), bytes)).rejects.toMatchObject({ code: RpcErrorCode.tooManyUploads });
      expect(await send(bulk, await put(started[0].uploadId, sha(bytes)), bytes)).toEqual({ ok: true });

      for (const { uploadId } of started) expect(await abort(uploadId)).toEqual({ ok: true });
      expect(uploadIds()).toEqual([]);
      expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM upload_chunks').get()).toEqual({ count: 0 });
      expect(existsSync(join(fixture.store.dataDir, 'uploads', started[0].uploadId))).toBe(false);
      expect(await beginInto('conv-abort', randomUUID(), bytes)).toHaveProperty('uploadId');
    });

    it('makes a backup taken while uploads are committed hold none of them, and a server restored from it starts', async () => {
      insertConversation('conv-backup', 'empty', 'conv-backup');
      mkdirSync(workspace('conv-backup'), { recursive: true });
      const bytes = Buffer.from('photo');
      const group = randomUUID();
      const attachment = await beginInto('conv-backup', group, bytes);
      await uploadAll(attachment.uploadId, [{ bytes }], attachment.missing);
      const folder = await begin([fileEntry('notes.txt', bytes)]);
      await uploadAll(folder.uploadId, [{ bytes }], folder.missing);
      const open = await begin([fileEntry('open.txt', Buffer.from('open'))]);
      const device = session.device.deviceId;

      // The backup copies the database while both commits assemble, and reads the files after they moved into place.
      const assemblingAttachment = uploads.assemble(device, attachment.uploadId);
      const assemblingFolder = uploads.assemble(device, folder.uploadId);
      const info = { originalSize: 0, manifestSha256: '' };
      const payload = createPayload(fixture.store, mkdtempSync(join(fixture.store.dataDir, 'snapshot-')), true, '1', info);
      uploads.commit(attachment.uploadId, await assemblingAttachment, (work) => work());
      uploads.commit(folder.uploadId, await assemblingFolder, (work) => work());
      const archive = join(fixture.store.dataDir, 'payload.gz');
      await pipeline(payload, createGzip(), createWriteStream(archive));

      const staged = mkdtempSync(join(fixture.store.dataDir, 'restored-'));
      await unpackPayload(createReadStream(archive), staged, info.originalSize);
      const restored = openStore(join(staged, 'abu.db'), fixture.clock);
      try {
        const started = createUploads(restored, new TransferRegistry(fixture.clock, () => available), () => available);
        started.stop();
        expect(restored.db.prepare('SELECT id FROM uploads').all()).toEqual([]);
        expect(restored.db.prepare('SELECT upload_id FROM upload_chunks').all()).toEqual([]);
        expect(restored.db.prepare('SELECT workspace_id FROM file_manifests').all()).toEqual([]);
        expect(existsSync(join(staged, 'workspaces', folder.uploadId))).toBe(false);
        expect(existsSync(join(staged, 'workspaces', 'conv-backup', '.abu-attachments', group))).toBe(false);
        expect(existsSync(join(staged, 'workspaces', 'conv-backup'))).toBe(true);
      } finally { restored.close(); }
      expect(uploadIds().sort()).toEqual([attachment.uploadId, folder.uploadId, open.uploadId].sort());
    });

    it('keeps attachments already committed into a conversation when the computer gives up their upload', async () => {
      insertConversation('conv-kept', 'upload', 'ws-kept');
      mkdirSync(workspace('ws-kept'), { recursive: true });
      const group = randomUUID();
      const bytes = Buffer.from('kept');
      const started = await beginInto('conv-kept', group, bytes);
      await uploadAll(started.uploadId, [{ bytes }], started.missing);
      await commit(started.uploadId);
      expect(await abort(started.uploadId)).toEqual({ ok: true });
      expect(readFileSync(join(workspace('ws-kept'), '.abu-attachments', group, 'photo.png'), 'utf8')).toBe('kept');
      expect(manifestPaths('ws-kept')).toEqual([`.abu-attachments/${group}/photo.png`]);
    });

    describe('uploads.release', () => {
      const release = (beginRequestId: string, client: FileSession['client'] = session.client) => client.call('uploads.release', { beginRequestId });
      const messageFolder = (group: string) => join(workspace('ws-release'), '.abu-attachments', group);
      const beginMessage = (group: string, bytes: Buffer, clientRequestId: string) => session.client.call('uploads.begin', {
        conversationId: 'conv-release', files: [fileEntry(`.abu-attachments/${group}/photo.png`, bytes)], clientRequestId,
      });
      beforeEach(() => {
        insertConversation('conv-release', 'upload', 'ws-release');
        mkdirSync(workspace('ws-release'), { recursive: true });
      });

      it('gives up an upload for good, also one whose request arrives later', async () => {
        const bytes = Buffer.from('photo');
        const [begun, later] = [randomUUID(), randomUUID()];
        const { uploadId } = await begin([fileEntry('notes.txt', bytes)], begun);
        const other = await openFileSession(fixture.store, { router: session.router, name: 'other' });
        try {
          expect(await release(begun, other.client)).toEqual({ state: 'released' });
        } finally { await other.close(); }
        expect(uploadIds()).toEqual([uploadId]);
        expect(await release(begun)).toEqual({ state: 'released' });
        expect(await release(later)).toEqual({ state: 'released' });
        expect(uploadIds()).toEqual([]);
        fixture.clock.advance(IDEMPOTENCY_TTL_MS + 1);
        pruneRequestResults(fixture.store);
        for (const id of [begun, later]) {
          await expect(begin([fileEntry('notes.txt', bytes)], id)).rejects.toMatchObject({ code: RpcErrorCode.alreadyHandled });
        }
        expect(uploadIds()).toEqual([]);
      });

      it('removes the files of a message that was never sent, and leaves those of one that was', async () => {
        const bytes = Buffer.from('photo');
        const [unsent, sent] = [randomUUID(), randomUUID()];
        const requests = new Map([[unsent, randomUUID()], [sent, randomUUID()]]);
        for (const [group, request] of requests) {
          const answer = await beginMessage(group, bytes, request);
          if ('noSpace' in answer) throw new Error('Expected space');
          await uploadAll(answer.uploadId, [{ bytes }], answer.missing);
          await commit(answer.uploadId);
          expect(existsSync(join(messageFolder(group), 'photo.png'))).toBe(true);
        }
        keepMessageFiles(fixture.store, 'conv-release', sent);
        expect(await release(requests.get(sent)!)).toEqual({ state: 'taken' });
        expect(await release(requests.get(unsent)!)).toEqual({ state: 'released' });
        expect(existsSync(messageFolder(unsent))).toBe(false);
        expect(manifestPaths('ws-release')).toEqual([`.abu-attachments/${sent}/photo.png`]);
        expect(readFileSync(join(messageFolder(sent), 'photo.png'), 'utf8')).toBe('photo');
        // Asked again, it has the same answer.
        expect(await release(requests.get(unsent)!)).toEqual({ state: 'released' });
      });

      it('changes nothing while the upload is being committed', async () => {
        const bytes = Buffer.from('photo');
        const [group, request] = [randomUUID(), randomUUID()];
        const answer = await beginMessage(group, bytes, request);
        if ('noSpace' in answer) throw new Error('Expected space');
        await uploadAll(answer.uploadId, [{ bytes }], answer.missing);
        const assembling = uploads.assemble(session.device.deviceId, answer.uploadId);
        expect(await release(request)).toEqual({ state: 'busy' });
        uploads.commit(answer.uploadId, await assembling, (work) => work());
        expect(existsSync(join(messageFolder(group), 'photo.png'))).toBe(true);
        expect(await release(request)).toEqual({ state: 'released' });
        expect(existsSync(messageFolder(group))).toBe(false);
      });

      it('keeps the files a running backup may still read, and removes them after it', async () => {
        const bytes = Buffer.from('photo');
        const [group, request] = [randomUUID(), randomUUID()];
        const answer = await beginMessage(group, bytes, request);
        if ('noSpace' in answer) throw new Error('Expected space');
        await uploadAll(answer.uploadId, [{ bytes }], answer.missing);
        await commit(answer.uploadId);
        await withBackupOperation(fixture.store, async () => {
          expect(await release(request)).toEqual({ state: 'released' });
          expect(existsSync(join(messageFolder(group), 'photo.png'))).toBe(true);
        });
        // The next upload sweeps what was given up during the backup.
        await begin([fileEntry('other.txt', bytes)]);
        expect(existsSync(messageFolder(group))).toBe(false);
        expect(manifestPaths('ws-release')).toEqual([]);
      });
    });

    it('frees the places of uploads into a conversation that was deleted or went back to a computer', async () => {
      insertConversation('conv-deleted', 'empty', 'conv-deleted');
      insertConversation('conv-moved', 'empty', 'conv-moved');
      mkdirSync(workspace('conv-deleted'), { recursive: true });
      mkdirSync(workspace('conv-moved'), { recursive: true });
      const bytes = Buffer.from('x');
      const deleted = [];
      for (let index = 0; index < 5; index++) deleted.push(await beginInto('conv-deleted', randomUUID(), bytes));
      for (let index = 0; index < 5; index++) await beginInto('conv-moved', randomUUID(), bytes);
      await expect(begin([fileEntry('new.txt', bytes)])).rejects.toMatchObject({ code: RpcErrorCode.tooManyUploads });

      fixture.store.db.prepare('UPDATE conversations SET deleted_at = 1 WHERE id = ?').run('conv-deleted');
      fixture.store.db.prepare("UPDATE conversations SET location = 'device' WHERE id = ?").run('conv-moved');
      const fresh = await begin([fileEntry('new.txt', bytes)]);
      expect(uploadIds()).toEqual([fresh.uploadId]);
      expect(existsSync(join(fixture.store.dataDir, 'uploads', deleted[0].uploadId))).toBe(false);
    });

    it('removes a message folder no message named once it waited 7 days, with its manifest rows, and keeps one a message named', async () => {
      insertConversation('conv-msg', 'upload', 'ws-msg');
      mkdirSync(workspace('ws-msg'), { recursive: true });
      writeFileSync(join(workspace('ws-msg'), 'keep.txt'), 'keep');
      fixture.store.db.prepare(`INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable)
        VALUES ('ws-msg', 'keep.txt', 'file', 4, ?, 1, 0)`).run(sha('keep'));
      const unsent = randomUUID();
      const sent = randomUUID();
      for (const group of [unsent, sent]) {
        const bytes = Buffer.from(group);
        const started = await beginInto('conv-msg', group, bytes, 'draft.txt');
        await uploadAll(started.uploadId, [{ bytes }], started.missing);
        await commit(started.uploadId);
      }
      expect(await session.client.call('tasks.send', {
        conversationId: 'conv-msg', message: 'Look', attachments: [`.abu-attachments/${sent}/draft.txt`], clientRequestId: sent,
      })).toEqual({ ok: true });

      fixture.clock.advance(UPLOAD_IDLE_MS - 1);
      await begin([fileEntry('first.txt', Buffer.from('1'))]);
      expect(readdirSync(join(workspace('ws-msg'), '.abu-attachments')).sort()).toEqual([unsent, sent].sort());
      fixture.clock.advance(1);
      await begin([fileEntry('second.txt', Buffer.from('2'))]);
      expect(readdirSync(join(workspace('ws-msg'), '.abu-attachments'))).toEqual([sent]);
      expect(manifestPaths('ws-msg')).toEqual([`.abu-attachments/${sent}/draft.txt`, 'keep.txt']);
      // A message sent later with the removed folder is refused, and the record of the folder is gone.
      await expect(session.client.call('tasks.send', {
        conversationId: 'conv-msg', message: 'Late', attachments: [`.abu-attachments/${unsent}/draft.txt`], clientRequestId: unsent,
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    });

    it('answers a repeated begin and commit of an upload a task already works in', async () => {
      const bytes = Buffer.from('notes');
      const requestId = randomUUID();
      const started = await begin([fileEntry('notes.txt', bytes)], requestId);
      await uploadAll(started.uploadId, [{ bytes }], started.missing);
      expect(await commit(started.uploadId)).toEqual({ workspaceId: started.uploadId });
      // `tasks.create` takes the upload as the task's folder; the computer stopped before it heard back.
      insertConversation('conv-task', 'upload', started.uploadId);
      fixture.store.db.prepare('UPDATE uploads SET target_id = ? WHERE id = ?').run('conv-task', started.uploadId);

      expect(await begin([fileEntry('notes.txt', bytes)], requestId)).toMatchObject({ uploadId: started.uploadId, missing: [] });
      expect(await commit(started.uploadId)).toEqual({ workspaceId: started.uploadId });
    });

    it('puts nothing into a conversation deleted before its attachments are committed', async () => {
      insertConversation('conv-gone', 'empty', 'conv-gone');
      mkdirSync(workspace('conv-gone'), { recursive: true });
      const bytes = Buffer.from('photo');
      const answer = await session.client.call('uploads.begin', {
        conversationId: 'conv-gone', files: [fileEntry('.abu-attachments/m-gone/photo.png', bytes)], clientRequestId: randomUUID(),
      });
      if ('noSpace' in answer) throw new Error('Expected space');
      await uploadAll(answer.uploadId, [{ bytes }], answer.missing);
      const state = fixture.store.db.prepare('SELECT state FROM uploads WHERE id = ?');
      const committed = commit(answer.uploadId);
      // The conversation is deleted while the folder is assembled.
      while ((state.get(answer.uploadId) as { state: string }).state !== 'committing') await new Promise((resolve) => setImmediate(resolve));
      fixture.store.db.prepare('UPDATE conversations SET deleted_at = 1 WHERE id = ?').run('conv-gone');
      rmSync(workspace('conv-gone'), { recursive: true, force: true });

      await expect(committed).rejects.toMatchObject({ code: RpcErrorCode.notFound });
      expect(existsSync(workspace('conv-gone'))).toBe(false);
    });

    it('refuses a second upload into a message folder that already holds attachments and keeps the first', async () => {
      insertConversation('conv-twice', 'upload', 'ws-twice');
      mkdirSync(workspace('ws-twice'), { recursive: true });
      const group = '00000000-0000-4000-8000-000000000311';
      const first = Buffer.from('first');
      const second = Buffer.from('second');
      const beginInto = async (bytes: Buffer) => {
        const answer = await session.client.call('uploads.begin', {
          conversationId: 'conv-twice', files: [fileEntry(`.abu-attachments/${group}/photo.png`, bytes)], clientRequestId: randomUUID(),
        });
        if ('noSpace' in answer) throw new Error('Expected space');
        await uploadAll(answer.uploadId, [{ bytes }], answer.missing);
        return answer.uploadId;
      };
      await commit(await beginInto(first));
      const secondId = await beginInto(second);
      // A daemon that stopped before it assembled the second upload finds the first's folder in place on start.
      fixture.store.db.prepare("UPDATE uploads SET state = 'committing' WHERE id = ?").run(secondId);
      // A backup taken while the second commit is under way holds the first's attachment, as its record names it.
      const info = { originalSize: 0, manifestSha256: '' };
      const archive = join(fixture.store.dataDir, 'payload.gz');
      await pipeline(createPayload(fixture.store, mkdtempSync(join(fixture.store.dataDir, 'snapshot-')), true, '1', info),
        createGzip(), createWriteStream(archive));
      await expect(commit(secondId)).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
      await expect(commit(secondId)).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });

      expect(readFileSync(join(workspace('ws-twice'), '.abu-attachments', group, 'photo.png'), 'utf8')).toBe('first');
      expect(fixture.store.db.prepare('SELECT sha256 FROM file_manifests WHERE workspace_id = ?').all('ws-twice'))
        .toEqual([{ sha256: sha(first) }]);

      const staged = mkdtempSync(join(fixture.store.dataDir, 'restored-'));
      await unpackPayload(createReadStream(archive), staged, info.originalSize);
      const restored = openStore(join(staged, 'abu.db'), fixture.clock);
      try {
        const saved = readFileSync(join(staged, 'workspaces', 'ws-twice', '.abu-attachments', group, 'photo.png'));
        expect(saved.toString()).toBe('first');
        expect(restored.db.prepare('SELECT path, sha256 FROM file_manifests WHERE workspace_id = ?').all('ws-twice'))
          .toEqual([{ path: `.abu-attachments/${group}/photo.png`, sha256: sha(saved) }]);
      } finally { restored.close(); }
    });

    it('commits follow-up attachments into the conversation workspace and keeps existing manifests', async () => {
      const wsId = 'ws-existing';
      insertConversation('conv-1', 'upload', wsId);
      mkdirSync(workspace(wsId), { recursive: true });
      writeFileSync(join(workspace(wsId), 'notes.txt'), 'original');
      fixture.store.db.prepare(`INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable)
        VALUES (?, 'notes.txt', 'file', 8, ?, 1, 0)`).run(wsId, sha('original'));

      const group = '00000000-0000-4000-8000-000000000301';
      const photo = Buffer.from('png-data');
      const report = Buffer.from('pdf-data');
      const files = [
        fileEntry(`.abu-attachments/${group}/photo.png`, photo),
        fileEntry(`.abu-attachments/${group}/report.pdf`, report),
      ];
      const started = await session.client.call('uploads.begin', {
        conversationId: 'conv-1', files, clientRequestId: randomUUID(),
      });
      if ('noSpace' in started) throw new Error('Expected space');
      await uploadAll(started.uploadId, [{ bytes: photo }, { bytes: report }], started.missing);
      await commit(started.uploadId);

      expect(readFileSync(join(workspace(wsId), '.abu-attachments', group, 'photo.png')).equals(photo)).toBe(true);
      expect(readFileSync(join(workspace(wsId), '.abu-attachments', group, 'report.pdf')).equals(report)).toBe(true);
      expect(readFileSync(join(workspace(wsId), 'notes.txt'), 'utf8')).toBe('original');
      const paths = (fixture.store.db.prepare('SELECT path FROM file_manifests WHERE workspace_id = ? ORDER BY path').all(wsId) as Array<{ path: string }>)
        .map((row) => row.path);
      expect(paths).toEqual([
        `.abu-attachments/${group}/photo.png`,
        `.abu-attachments/${group}/report.pdf`,
        'notes.txt',
      ]);
    });

    it('answers noSpace when the server has no room for follow-up attachments', async () => {
      insertConversation('conv-space', 'upload', 'ws-space');
      mkdirSync(workspace('ws-space'), { recursive: true });
      available = RESERVED_BYTES;
      const photo = Buffer.from('abc');
      const answer = await session.client.call('uploads.begin', {
        conversationId: 'conv-space',
        files: [fileEntry('.abu-attachments/msg-1/photo.png', photo)],
        clientRequestId: randomUUID(),
      });
      expect(answer).toMatchObject({ noSpace: true, freeBytes: 0 });
      expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM uploads').get()).toEqual({ count: 0 });
    });

    it('refuses files outside one message folder, links, a cloud folder conversation and an unknown one', async () => {
      insertConversation('conv-upload', 'upload', 'ws-u');
      mkdirSync(workspace('ws-u'), { recursive: true });
      insertConversation('conv-cf', 'cloudFolder', 'cf-1');
      const bytes = Buffer.from('x');

      // Outside .abu-attachments/<group>/<name>
      await expect(session.client.call('uploads.begin', {
        conversationId: 'conv-upload', files: [fileEntry('notes.txt', bytes)], clientRequestId: randomUUID(),
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
      // Nested inside .abu-attachments/<group>/sub/file
      await expect(session.client.call('uploads.begin', {
        conversationId: 'conv-upload', files: [fileEntry('.abu-attachments/msg-1/sub/a.png', bytes)], clientRequestId: randomUUID(),
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
      // Two different groups in one upload
      await expect(session.client.call('uploads.begin', {
        conversationId: 'conv-upload',
        files: [fileEntry('.abu-attachments/msg-1/a.png', bytes), fileEntry('.abu-attachments/msg-2/b.png', bytes)],
        clientRequestId: randomUUID(),
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
      // Symlink entry
      await expect(session.client.call('uploads.begin', {
        conversationId: 'conv-upload', files: [linkEntry('.abu-attachments/msg-1/link.png', 'other.png')], clientRequestId: randomUUID(),
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
      // Cloud folder conversation must use cloudFolders.files.put
      await expect(session.client.call('uploads.begin', {
        conversationId: 'conv-cf', files: [fileEntry('.abu-attachments/msg-1/a.png', bytes)], clientRequestId: randomUUID(),
      })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
      // Unknown conversation
      await expect(session.client.call('uploads.begin', {
        conversationId: 'missing-conv', files: [fileEntry('.abu-attachments/msg-1/a.png', bytes)], clientRequestId: randomUUID(),
      })).rejects.toMatchObject({ code: RpcErrorCode.notFound });
    });

    it('keeps the conversation workspace intact when an idle follow-up upload is swept', async () => {
      insertConversation('conv-sweep', 'upload', 'ws-sweep');
      mkdirSync(workspace('ws-sweep'), { recursive: true });
      writeFileSync(join(workspace('ws-sweep'), 'keep.txt'), 'keep');
      const started = await session.client.call('uploads.begin', {
        conversationId: 'conv-sweep',
        files: [fileEntry('.abu-attachments/msg-idle/a.png', Buffer.from('a'))],
        clientRequestId: randomUUID(),
      });
      if ('noSpace' in started) throw new Error('Expected space');

      fixture.clock.advance(UPLOAD_IDLE_MS + 1);
      await begin([fileEntry('trigger.txt', Buffer.from('t'))]);
      const ids = (fixture.store.db.prepare('SELECT id FROM uploads').all() as Array<{ id: string }>).map((row) => row.id);
      expect(ids).not.toContain(started.uploadId);
      expect(readFileSync(join(workspace('ws-sweep'), 'keep.txt'), 'utf8')).toBe('keep');
    });
  });

  describe('a server restored from a backup', () => {
    type Served = Awaited<ReturnType<typeof serve>>;
    /** A server started on the data in `staged`, serving this computer. */
    async function serve(staged: string) {
      const store = openStore(join(staged, 'abu.db'), fixture.clock);
      const transfers = new TransferRegistry(fixture.clock, () => available);
      const router = new MethodRouter();
      const restored = createUploads(store, transfers, () => available);
      registerUploadMethods(router, restored);
      registerTaskMethods(router, createTasks(store, () => tasksRuns));
      const desk = await openFileSession(store, { router });
      const serverBulk = memoryBulk(transfers, desk.device.deviceId);
      return {
        store, desk, bulk: serverBulk,
        /** Begins, sends and commits a folder of `bytes` on this server. */
        async upload(bytes: Buffer, clientRequestId = randomUUID()) {
          const started = await desk.client.call('uploads.begin', { files: [fileEntry('notes.txt', bytes)], clientRequestId });
          if ('noSpace' in started) throw new Error('Expected space');
          for (const digest of started.missing) {
            const offer = await desk.client.call('uploads.put', { uploadId: started.uploadId, chunkSha256: digest, clientRequestId: randomUUID() });
            expect(await send(serverBulk, offer, bytes)).toEqual({ ok: true });
          }
          await desk.client.call('uploads.commit', { uploadId: started.uploadId, clientRequestId: randomUUID() });
          return started.uploadId;
        },
        async close() { await serverBulk.close(); await desk.close(); restored.stop(); store.close(); },
      };
    }
    /**
     * A backup of `source` now, or with `undo` the undo point a restore keeps of it; `restore`
     * puts it in place of the data of `current` as a restore or an undo does, and serves this
     * computer from it.
     */
    async function snapshot(source = fixture.store, undo = false) {
      const info = { originalSize: 0, manifestSha256: '' };
      const archive = join(mkdtempSync(join(fixture.store.dataDir, 'snapshot-')), 'payload.gz');
      await pipeline(createPayload(source, mkdtempSync(join(fixture.store.dataDir, 'scratch-')), !undo, '1', info),
        createGzip(), createWriteStream(archive));
      return async (current = fixture.store) => {
        const staged = mkdtempSync(join(fixture.store.dataDir, 'restored-'));
        await unpackPayload(createReadStream(archive), staged, info.originalSize, !undo);
        prepareRestoreDatabase(current, staged, undo);
        return serve(staged);
      };
    }
    const backupNow = () => snapshot();
    const createTask = (desk: FileSession, uploadId: string, clientRequestId = randomUUID()) => ({
      message: 'Use it', permissionMode: 'standard' as const, model: { providerId: 'p', modelId: 'm' },
      workspace: { kind: 'upload' as const, uploadId }, origin: { deviceId: desk.device.deviceId }, clientRequestId,
    });
    async function committed(bytes = Buffer.from('notes')) {
      const started = await begin([fileEntry('notes.txt', bytes)]);
      await uploadAll(started.uploadId, [{ bytes }], started.missing);
      const commitRequest = randomUUID();
      await commit(started.uploadId, commitRequest);
      return { uploadId: started.uploadId, commitRequest };
    }
    const refusesTaskIn = async (server: Served, uploadId: string) => {
      expect(server.store.db.prepare('SELECT id FROM uploads WHERE id = ?').get(uploadId)).toBeUndefined();
      await expect(server.desk.client.call('tasks.create', createTask(server.desk, uploadId))).rejects.toMatchObject({ code: RpcErrorCode.notFound });
    };

    it('removes a folder the computer gave up more than a day before the restore', async () => {
      const { uploadId } = await committed();
      const restore = await backupNow();
      expect(await abort(uploadId)).toEqual({ ok: true });
      fixture.clock.advance(IDEMPOTENCY_TTL_MS + 60 * 60_000);
      pruneRequestResults(fixture.store);
      const server = await restore();
      try { await refusesTaskIn(server, uploadId); } finally { await server.close(); }
    });

    it('removes a folder the computer gave up while a restore had taken it away, once the restore is undone', async () => {
      const restoreEarlier = await backupNow();
      const { uploadId } = await committed();
      const undo = await snapshot(fixture.store, true);
      const restored = await restoreEarlier();
      let undone: Served | undefined;
      try {
        expect(restored.store.db.prepare('SELECT id FROM uploads WHERE id = ?').get(uploadId)).toBeUndefined();
        expect(await restored.desk.client.call('uploads.abort', { uploadId, clientRequestId: randomUUID() })).toEqual({ ok: true });
        undone = await undo(restored.store);
        await refusesTaskIn(undone, uploadId);
      } finally {
        await undone?.close();
        await restored.close();
      }
    });

    it('creates the task again for a create request whose answer was lost when the restored data does not hold its task', async () => {
      const kept = await committed(Buffer.from('kept'));
      const keptRequest = createTask(session, kept.uploadId);
      const keptTask = await session.client.call('tasks.create', keptRequest);
      const restore = await backupNow();
      const { uploadId } = await committed();
      const request = createTask(session, uploadId);
      const lost = await session.client.call('tasks.create', request);
      const server = await restore();
      try {
        // The task made before the backup keeps its answer.
        expect(await server.desk.client.call('tasks.create', keptRequest)).toEqual(keptTask);
        // The task whose answer was lost is not in the restored data, nor its folder: the computer sends the folder again.
        expect(server.store.db.prepare('SELECT id FROM uploads WHERE id = ?').get(uploadId)).toBeUndefined();
        const again = await server.upload(Buffer.from('notes'));
        const made = await server.desk.client.call('tasks.create', { ...request, workspace: { kind: 'upload', uploadId: again } });
        expect(made.conversationId).not.toBe(lost.conversationId);
        expect((server.store.db.prepare('SELECT id FROM conversations').all() as Array<{ id: string }>).map(({ id }) => id).sort())
          .toEqual([keptTask.conversationId, made.conversationId].sort());
      } finally { await server.close(); }
    });

    it('answers the commit of a folder the computer gave up as gone, also after a restore of a backup that holds it', async () => {
      const removed = await committed(Buffer.from('removed'));
      expect(await abort(removed.uploadId)).toEqual({ ok: true });
      await expect(commit(removed.uploadId, removed.commitRequest)).rejects.toMatchObject({ code: RpcErrorCode.notFound });

      const { uploadId, commitRequest } = await committed();
      const restore = await backupNow();
      expect(await abort(uploadId)).toEqual({ ok: true });
      const server = await restore();
      try {
        await expect(server.desk.client.call('uploads.commit', { uploadId, clientRequestId: commitRequest }))
          .rejects.toMatchObject({ code: RpcErrorCode.notFound });
      } finally { await server.close(); }
    });

    it('leaves the folder of a task given up by the request that began it, and forgets the request after a day', async () => {
      const notes = Buffer.from('notes');
      const beginRequest = randomUUID();
      const started = await begin([fileEntry('notes.txt', notes)], beginRequest);
      await uploadAll(started.uploadId, [{ bytes: notes }], started.missing);
      await commit(started.uploadId);
      const { conversationId } = await session.client.call('tasks.create', createTask(session, started.uploadId));
      expect(await session.client.call('uploads.abort', { beginRequestId: beginRequest, clientRequestId: randomUUID() })).toEqual({ ok: true });
      fixture.clock.advance(10 * IDEMPOTENCY_TTL_MS);
      pruneRequestResults(fixture.store);
      expect(fixture.store.db.prepare('SELECT COUNT(*) AS count FROM aborted_uploads').get()).toEqual({ count: 0 });
      const restore = await backupNow();
      const server = await restore();
      try {
        expect(server.store.db.prepare('SELECT target_id FROM uploads WHERE id = ?').get(started.uploadId)).toEqual({ target_id: conversationId });
      } finally { await server.close(); }
    });

    it('sends an upload the backup does not hold again under the requests of its first try', async () => {
      const bytes = content(5 * 1024 * 1024, 3);
      const files = [fileEntry('report.bin', bytes)];
      const beginRequest = randomUUID();
      const first = await begin(files, beginRequest);
      const [chunk, rest] = chunksOf(bytes);
      const putRequest = randomUUID();
      expect(await send(bulk, await put(first.uploadId, sha(chunk), putRequest), chunk)).toEqual({ ok: true });
      const restore = await backupNow();
      // The commit after the backup has its receipt; the folder it made is not in the backup.
      const commitRequest = randomUUID();
      await uploadAll(first.uploadId, [{ bytes: rest }], [sha(rest)]);
      expect(await commit(first.uploadId, commitRequest)).toEqual({ workspaceId: first.uploadId });
      const server = await restore();
      try {
        const again = await server.desk.client.call('uploads.begin', { files, clientRequestId: beginRequest });
        if ('noSpace' in again) throw new Error('Expected space');
        expect(again.uploadId).not.toBe(first.uploadId);
        expect(again.missing.sort()).toEqual([sha(chunk), sha(rest)].sort());
        const offer = await server.desk.client.call('uploads.put', { uploadId: again.uploadId, chunkSha256: sha(chunk), clientRequestId: putRequest });
        expect(await send(server.bulk, offer, chunk)).toEqual({ ok: true });
        await expect(server.desk.client.call('uploads.commit', { uploadId: first.uploadId, clientRequestId: commitRequest }))
          .rejects.toMatchObject({ code: RpcErrorCode.notFound });
      } finally { await server.close(); }
    });

    it('keeps a folder the computer gave up after the backup given up, and removes it', async () => {
      const { uploadId } = await committed();
      const restore = await backupNow();
      expect(await abort(uploadId)).toEqual({ ok: true });
      const server = await restore();
      try { await refusesTaskIn(server, uploadId); } finally { await server.close(); }
    });
  });
});
