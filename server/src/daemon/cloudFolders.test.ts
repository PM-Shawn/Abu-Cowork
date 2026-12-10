import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import { MethodRouter } from '../link/session';
import { TransferRegistry } from '../link/transfers';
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
