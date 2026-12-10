import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import { MethodRouter } from '../link/session';
import { TransferRegistry, TRANSFER_TTL_MS } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import { createCloudFolders, registerCloudFolderMethods } from './cloudFolders';
import { bulkDownload, bulkUpload, memoryBulk, openFileSession, type FileSession, type MemoryBulk } from './testing/fileServer';

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const MTIME = 1_796_860_800_000;

describe('cloud folders', () => {
  let fixture: ReturnType<typeof testStore>;
  let session: FileSession;
  let bulk: MemoryBulk;

  beforeEach(async () => {
    fixture = testStore();
    const transfers = new TransferRegistry(fixture.clock, () => 64 * 1024 ** 3);
    const router = new MethodRouter();
    registerCloudFolderMethods(router, createCloudFolders(fixture.store, transfers));
    session = await openFileSession(fixture.store, { router });
    bulk = memoryBulk(transfers, session.device.deviceId);
  });

  afterEach(async () => {
    await bulk.close();
    await session.close();
    fixture.dispose();
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test names its method's own result fields
  const call = (method: string, params: Record<string, unknown>): Promise<any> => session.client.call(method as never, params as never);
  const create = async (name: string) => (await call('cloudFolders.create', { name, clientRequestId: randomUUID() })).folderId as string;
  const put = async (folderId: string, path: string, bytes: Buffer, executable = false) => {
    const offer = await call('cloudFolders.files.put', { folderId, path, size: bytes.length, sha256: sha(bytes), mtime: MTIME, executable, clientRequestId: randomUUID() });
    return bulkUpload(bulk, offer, bytes);
  };

  it('creates a folder, keeps files in it and lists, downloads and deletes them', async () => {
    const folderId = await create('Contracts');
    expect((await call('cloudFolders.list', {})).items).toEqual([{ id: folderId, name: 'Contracts', createdAt: fixture.clock() }]);
    const root = join(fixture.store.dataDir, 'cloud-folders', folderId);
    expect(lstatSync(root).isDirectory()).toBe(true);

    const contract = Buffer.from('signed');
    const script = Buffer.from('#!/bin/sh\n');
    expect(await put(folderId, 'clients/acme.md', contract)).toEqual({ ok: true });
    expect(await put(folderId, 'tools/run.sh', script, true)).toEqual({ ok: true });
    expect(lstatSync(join(root, 'tools/run.sh')).mode & 0o777).toBe(0o770);
    expect((await call('cloudFolders.files.list', { folderId })).items).toEqual([
      { path: 'clients/acme.md', size: contract.length, sha256: sha(contract), mtime: MTIME, executable: false },
      { path: 'tools/run.sh', size: script.length, sha256: sha(script), mtime: MTIME, executable: true },
    ]);
    expect((await call('cloudFolders.files.list', { folderId, path: 'clients' })).items.map((item: { path: string }) => item.path)).toEqual(['clients/acme.md']);

    const offer = await call('cloudFolders.files.get', { folderId, path: 'clients/acme.md' });
    expect(Buffer.from(await bulkDownload(bulk, offer)).equals(contract)).toBe(true);

    expect(await put(folderId, 'clients/acme.md', Buffer.from('signed twice'))).toEqual({ ok: true });
    await call('cloudFolders.files.delete', { folderId, path: 'clients/acme.md', clientRequestId: randomUUID() });
    expect((await call('cloudFolders.files.list', { folderId })).items.map((item: { path: string }) => item.path)).toEqual(['tools/run.sh']);
    await expect(call('cloudFolders.files.delete', { folderId, path: 'clients/acme.md', clientRequestId: randomUUID() }))
      .rejects.toMatchObject({ code: RpcErrorCode.notFound });

    await call('cloudFolders.delete', { folderId, clientRequestId: randomUUID() });
    expect((await call('cloudFolders.list', {})).items).toEqual([]);
    expect(existsSync(root)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('lists nothing through a folder that a link out of the cloud folder took the place of', async () => {
    const folderId = await create('Contracts');
    const root = join(fixture.store.dataDir, 'cloud-folders', folderId);
    expect(await put(folderId, 'notes.md', Buffer.from('notes'))).toEqual({ ok: true });
    const outside = join(fixture.store.dataDir, 'outside');
    mkdirSync(join(outside, 'deep'), { recursive: true });
    writeFileSync(join(outside, 'deep', 'secret.md'), 'secret');
    symlinkSync(outside, join(root, 'clients'));
    expect((await call('cloudFolders.files.list', { folderId })).items.map((item: { path: string }) => item.path)).toEqual(['notes.md']);
    await expect(call('cloudFolders.files.list', { folderId, path: 'clients' })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    await expect(call('cloudFolders.files.list', { folderId, path: 'clients/deep' })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    await expect(call('cloudFolders.files.get', { folderId, path: 'clients/deep/secret.md' })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  });

  it('answers a repeated put that already finished with its first offer, and leaves a newer version in place', async () => {
    const folderId = await create('Reports');
    const root = join(fixture.store.dataDir, 'cloud-folders', folderId);
    const first = Buffer.from('weekly report, first');
    const request = { folderId, path: 'weekly.md', size: first.length, sha256: sha(first), mtime: MTIME, executable: false, clientRequestId: randomUUID() };
    const offer = await call('cloudFolders.files.put', request);
    expect(await bulkUpload(bulk, offer, first)).toEqual({ ok: true });
    expect(await put(folderId, 'weekly.md', Buffer.from('weekly report, second'))).toEqual({ ok: true });

    // The first request comes again after its transfer offer has long ended.
    fixture.clock.advance(TRANSFER_TTL_MS + 1);
    const again = await call('cloudFolders.files.put', request);
    expect(again).toEqual({ ...offer, offset: first.length });
    expect(await bulkUpload(bulk, again, Buffer.alloc(0))).toEqual({ ok: true });
    expect(readFileSync(join(root, 'weekly.md'), 'utf8')).toBe('weekly report, second');
    // Bytes sent to a finished put change nothing.
    expect(await bulkUpload(bulk, again, first)).toEqual({ ok: false, reason: 'sizeMismatch' });
    expect(readFileSync(join(root, 'weekly.md'), 'utf8')).toBe('weekly report, second');
  });

  describe('a put the daemon stopped in while it published the file', () => {
    /** The daemon starts again on the same data, with nothing in memory. */
    async function restart() {
      await bulk.close();
      await session.close();
      const transfers = new TransferRegistry(fixture.clock, () => 64 * 1024 ** 3);
      const router = new MethodRouter();
      registerCloudFolderMethods(router, createCloudFolders(fixture.store, transfers));
      session = await openFileSession(fixture.store, { router });
      bulk = memoryBulk(transfers, session.device.deviceId);
    }

    const bytes = Buffer.from('weekly report');
    async function stoppedPut(published: boolean) {
      const folderId = await create('Reports');
      const root = join(fixture.store.dataDir, 'cloud-folders', folderId);
      const request = { folderId, path: 'weekly.md', size: bytes.length, sha256: sha(bytes), mtime: MTIME, executable: false, clientRequestId: randomUUID() };
      const offer = await call('cloudFolders.files.put', request);
      expect(await bulkUpload(bulk, offer, bytes)).toEqual({ ok: true });
      // As the daemon left it: the record says publishing, and the file was moved in or was not.
      fixture.store.db.prepare("UPDATE cloud_folder_puts SET state = 'publishing' WHERE request_id = ?").run(request.clientRequestId);
      if (!published) rmSync(join(root, 'weekly.md'));
      await restart();
      return { root, request, offer };
    }

    it('answers the repeated put as finished when the file is in place', async () => {
      const { root, request, offer } = await stoppedPut(true);
      writeFileSync(join(root, 'weekly.md'), 'a newer version');
      expect(await call('cloudFolders.files.put', request)).toEqual({ ...offer, offset: bytes.length });
      expect(readFileSync(join(root, 'weekly.md'), 'utf8')).toBe('a newer version');
    });

    it('takes the repeated put again from its start when the file never arrived', async () => {
      const { root, request } = await stoppedPut(false);
      const again = await call('cloudFolders.files.put', request);
      expect(again.offset).toBe(0);
      expect(await bulkUpload(bulk, again, bytes)).toEqual({ ok: true });
      expect(readFileSync(join(root, 'weekly.md'), 'utf8')).toBe('weekly report');
    });
  });

  it('keeps files out of links and paths that leave the folder', async () => {
    const folderId = await create('Shared');
    const root = join(fixture.store.dataDir, 'cloud-folders', folderId);
    const outside = join(fixture.store.dataDir, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(root, 'escape'));
    writeFileSync(join(root, 'plain.txt'), 'plain');
    const bytes = Buffer.from('x');
    const request = { folderId, path: '../x', size: 1, sha256: sha(bytes), mtime: MTIME, executable: false, clientRequestId: randomUUID() };
    expect(methods['cloudFolders.files.put'].params.safeParse(request).success).toBe(false);
    await expect(put(folderId, 'escape/x.txt', bytes)).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    await expect(put(folderId, 'plain.txt/x.txt', bytes)).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    await expect(call('cloudFolders.files.get', { folderId, path: 'escape' })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    expect((await call('cloudFolders.files.list', { folderId })).items.map((item: { path: string }) => item.path)).toEqual(['plain.txt']);
  });

  it('neither lists nor sends a file that has another hard link, whose content may come from outside the folder', async () => {
    const folderId = await create('Shared');
    const root = join(fixture.store.dataDir, 'cloud-folders', folderId);
    writeFileSync(join(fixture.store.dataDir, 'outside.txt'), 'secret');
    linkSync(join(fixture.store.dataDir, 'outside.txt'), join(root, 'linked.txt'));
    writeFileSync(join(root, 'plain.txt'), 'plain');
    expect((await call('cloudFolders.files.list', { folderId })).items.map((item: { path: string }) => item.path)).toEqual(['plain.txt']);
    await expect(call('cloudFolders.files.get', { folderId, path: 'linked.txt' })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
  });

  it('keeps a folder while a task in it has not ended', async () => {
    const folderId = await create('Busy');
    fixture.store.db.prepare(`INSERT INTO conversations (id, title, location, workspace_kind, workspace_id, status, created_at, updated_at)
      VALUES ('task', 'Task', 'cloud', 'cloudFolder', ?, 'waiting', 1, 1)`).run(folderId);
    await expect(call('cloudFolders.delete', { folderId, clientRequestId: randomUUID() })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    fixture.store.db.prepare("UPDATE conversations SET status = 'finished' WHERE id = 'task'").run();
    await call('cloudFolders.delete', { folderId, clientRequestId: randomUUID() });
    await expect(call('cloudFolders.files.list', { folderId })).rejects.toMatchObject({ code: RpcErrorCode.notFound });
  });
});
