import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import { environmentId } from '../env/driver';
import { setTaskFolderGrant } from '../env/taskFolders';
import { MethodRouter } from '../link/session';
import { TransferRegistry, TRANSFER_TTL_MS } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import { withBackupOperation } from '../backup/operation';
import { createCloudFolders, registerCloudFolderMethods, type CloudFolders } from './cloudFolders';
import { recordRevocation } from './inputs';
import { releaseMessageFiles } from './messageFiles';
import { bulkDownload, bulkUpload, memoryBulk, openFileSession, type FileSession, type MemoryBulk } from './testing/fileServer';

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const MTIME = 1_796_860_800_000;

describe('cloud folders', () => {
  let fixture: ReturnType<typeof testStore>;
  let session: FileSession;
  let bulk: MemoryBulk;
  let available: number;
  let folders: CloudFolders;
  /** Conversations a worker of which has not exited. */
  const live = new Set<string>();
  const foldersOf = (transfers: TransferRegistry) => createCloudFolders(fixture.store, transfers, id => live.has(id));

  beforeEach(async () => {
    fixture = testStore();
    available = 64 * 1024 ** 3;
    live.clear();
    const transfers = new TransferRegistry(fixture.clock, () => available);
    const router = new MethodRouter();
    folders = foldersOf(transfers);
    registerCloudFolderMethods(router, folders);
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
    for (const folder of ['.', 'clients', 'tools']) expect(lstatSync(join(root, folder)).mode & 0o7777).toBe(0o2770);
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

  describe('the files of a message', () => {
    const offerFor = (folderId: string, messageId: string, more: Record<string, unknown> = {}, bytes = Buffer.from('photo')) => call('cloudFolders.files.put', {
      folderId, path: `.abu-attachments/${messageId}/photo.png`, size: bytes.length, sha256: sha(bytes), mtime: MTIME, executable: false,
      conversationId: 'task', messageId, clientRequestId: randomUUID(), ...more,
    });
    const photo = (folderId: string, messageId: string) => join(fixture.store.dataDir, 'cloud-folders', folderId, '.abu-attachments', messageId, 'photo.png');
    const recorded = () => fixture.store.db.prepare('SELECT conversation_id, message_id, sent_at FROM attachment_messages ORDER BY rowid').all();
    const takeBack = (messageId: string) => recordRevocation(fixture.store, {
      deviceId: session.device.deviceId, conversationId: 'task', messageId, sourceKind: 'send', sourceRequestId: randomUUID(), mode: 'always',
    });

    it('are recorded with the message, before its task exists as well, and go with it when it is taken back', async () => {
      const folderId = await create('Work');
      expect(await bulkUpload(bulk, await offerFor(folderId, 'one'), Buffer.from('photo'))).toEqual({ ok: true });
      expect(recorded()).toEqual([{ conversation_id: 'task', message_id: 'one', sent_at: null }]);
      releaseMessageFiles(fixture.store, 'task', 'one');
      expect(existsSync(photo(folderId, 'one'))).toBe(false);
      expect(recorded()).toEqual([]);
      expect(fixture.store.db.prepare('SELECT count(*) AS n FROM cloud_folder_puts').get()).toEqual({ n: 0 });
      // The same message can bring them again.
      expect(await bulkUpload(bulk, await offerFor(folderId, 'one'), Buffer.from('photo'))).toEqual({ ok: true });
      expect(existsSync(photo(folderId, 'one'))).toBe(true);
    });

    it('are refused for another message, another folder than the conversation works in, and a deleted conversation', async () => {
      const folderId = await create('Work');
      const other = await create('Other');
      await expect(offerFor(folderId, 'one', { path: '.abu-attachments/two/photo.png' })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
      await expect(offerFor(folderId, 'one', { path: 'photo.png' })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
      fixture.store.db.prepare(`INSERT INTO conversations(id,title,location,workspace_kind,workspace_id,status,permission_mode,created_at,updated_at)
        VALUES('task','Task','cloud','cloudFolder',?,'finished','standard',1,1)`).run(folderId);
      await expect(offerFor(other, 'one')).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
      expect(await offerFor(folderId, 'one')).toHaveProperty('transferId');
      fixture.store.db.prepare("UPDATE conversations SET deleted_at=1 WHERE id='task'").run();
      await expect(offerFor(folderId, 'two')).rejects.toMatchObject({ code: RpcErrorCode.notFound });
      expect(recorded()).toEqual([]);
    });

    it('stay out when the message is taken back before they were offered or while their bytes are on the way', async () => {
      const folderId = await create('Work');
      const offer = await offerFor(folderId, 'one');
      takeBack('one');
      expect(await bulkUpload(bulk, offer, Buffer.from('photo'))).toMatchObject({ ok: false, reason: 'refused', error: { code: RpcErrorCode.createAbandoned } });
      await expect(offerFor(folderId, 'one')).rejects.toMatchObject({ code: RpcErrorCode.createAbandoned });
      expect(existsSync(photo(folderId, 'one'))).toBe(false);
      expect(recorded()).toEqual([]);
    });
  });

  it('keeps the files of a folder deleted while a backup is generated until the backup ended', async () => {
    const folderId = await create('Contracts');
    const root = join(fixture.store.dataDir, 'cloud-folders', folderId);
    expect(await put(folderId, 'clients/acme.md', Buffer.from('signed'))).toEqual({ ok: true });
    const backup = Promise.withResolvers<void>();
    const generating = withBackupOperation(fixture.store, () => backup.promise);
    await call('cloudFolders.delete', { folderId, clientRequestId: randomUUID() });
    expect((await call('cloudFolders.list', {})).items).toEqual([]);
    // The backup's database copy, taken before the delete, still lists the folder.
    expect(readFileSync(join(root, 'clients/acme.md'), 'utf8')).toBe('signed');
    backup.resolve();
    await generating;
    await foldersOf(new TransferRegistry(fixture.clock, () => available)).removeDeleted();
    expect(existsSync(root)).toBe(false);
  });

  it('keeps the files of a deleted folder while a task of a conversation still runs in it, and removes them once it stopped', async () => {
    const folderId = await create('Contracts');
    const root = join(fixture.store.dataDir, 'cloud-folders', folderId);
    expect(await put(folderId, 'clients/acme.md', Buffer.from('signed'))).toEqual({ ok: true });
    fixture.store.db.prepare(`INSERT INTO conversations (id,title,location,workspace_kind,workspace_id,status,created_at,updated_at)
      VALUES ('c','Contracts','cloud','cloudFolder',?,'finished',0,0)`).run(folderId);
    const backup = Promise.withResolvers<void>();
    const generating = withBackupOperation(fixture.store, () => backup.promise);
    await call('cloudFolders.delete', { folderId, clientRequestId: randomUUID() });
    backup.resolve();
    await generating;
    // A worker of the conversation that has not exited yet still has the folder.
    live.add('c');
    await folders.removeDeleted();
    expect(readFileSync(join(root, 'clients/acme.md'), 'utf8')).toBe('signed');
    live.delete('c');
    fixture.store.db.prepare("UPDATE conversations SET status='running' WHERE id='c'").run();
    await folders.removeDeleted();
    expect(existsSync(root)).toBe(true);
    fixture.store.db.prepare("UPDATE conversations SET status='stopped' WHERE id='c'").run();
    await folders.removeDeleted();
    expect(existsSync(root)).toBe(false);
  });

  it('refuses to delete a folder a worker of a finished task still has', async () => {
    const folderId = await create('Contracts');
    fixture.store.db.prepare(`INSERT INTO conversations (id,title,location,workspace_kind,workspace_id,status,created_at,updated_at)
      VALUES ('c','Contracts','cloud','cloudFolder',?,'finished',0,0)`).run(folderId);
    live.add('c');
    await expect(call('cloudFolders.delete', { folderId, clientRequestId: randomUUID() }))
      .rejects.toMatchObject({ code: RpcErrorCode.invalidParams, message: 'A task is still using the folder' });
    live.delete('c');
    await call('cloudFolders.delete', { folderId, clientRequestId: randomUUID() });
    expect(existsSync(join(fixture.store.dataDir, 'cloud-folders', folderId))).toBe(false);
  });

  it('removes each deleted folder on its own: one that cannot be removed is logged, kept for a later sweep, and the others go', async () => {
    const access = vi.fn<(dataDir: string, root: 'workspaces' | 'cloud-folders', id: string) => Promise<void>>(async () => undefined);
    setTaskFolderGrant(access);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const closed = await create('Closed');
      const open = await create('Open');
      const backup = Promise.withResolvers<void>();
      const generating = withBackupOperation(fixture.store, () => backup.promise);
      await call('cloudFolders.delete', { folderId: closed, clientRequestId: randomUUID() });
      await call('cloudFolders.delete', { folderId: open, clientRequestId: randomUUID() });
      backup.resolve();
      await generating;
      // Only the task account may enter a folder the task closed; envctl refuses at this moment.
      access.mockImplementation(async (_dataDir, _root, id) => {
        if (id === environmentId(closed)) throw new Error('EACCES: the task account closed the folder');
      });
      await folders.removeDeleted();
      expect(existsSync(join(fixture.store.dataDir, 'cloud-folders', closed))).toBe(true);
      expect(existsSync(join(fixture.store.dataDir, 'cloud-folders', open))).toBe(false);
      expect(logged).toHaveBeenCalledWith('Removing deleted cloud folder failed', closed, expect.any(Error));
      // A later sweep, once envctl gives the access, removes it.
      access.mockImplementation(async () => undefined);
      fixture.clock.advance(30_000);
      await folders.removeDeleted();
      expect(existsSync(join(fixture.store.dataDir, 'cloud-folders', closed))).toBe(false);
      expect(access).toHaveBeenCalledWith(fixture.store.dataDir, 'cloud-folders', environmentId(closed));
    } finally {
      setTaskFolderGrant(undefined);
      logged.mockRestore();
    }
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

  it('preserves an existing file whose name includes the public transfer ID', async () => {
    const folderId = await create('Reports');
    const root = join(fixture.store.dataDir, 'cloud-folders', folderId);
    const bytes = Buffer.from('weekly report');
    const request = { folderId, path: 'weekly.md', size: bytes.length, sha256: sha(bytes), mtime: MTIME, executable: false, clientRequestId: randomUUID() };
    const offer = await call('cloudFolders.files.put', request);
    const existing = join(root, `.abu-upload-${offer.transferId}`);
    writeFileSync(existing, 'existing file');

    expect(await bulkUpload(bulk, offer, bytes)).toEqual({ ok: true });
    expect(readFileSync(existing, 'utf8')).toBe('existing file');
    expect(readFileSync(join(root, 'weekly.md'), 'utf8')).toBe('weekly report');
  });

  describe('a put the daemon stopped in while it published the file', () => {
    /** The daemon starts again on the same data, with nothing in memory. */
    async function restart() {
      await bulk.close();
      await session.close();
      const transfers = new TransferRegistry(fixture.clock, () => available);
      const router = new MethodRouter();
      folders = foldersOf(transfers);
      registerCloudFolderMethods(router, folders);
      session = await openFileSession(fixture.store, { router });
      bulk = memoryBulk(transfers, session.device.deviceId);
    }

    const bytes = Buffer.from('weekly report');
    async function stoppedPut(renamed: boolean) {
      const folderId = await create('Reports');
      const root = join(fixture.store.dataDir, 'cloud-folders', folderId);
      const staging = join(fixture.store.dataDir, 'cloud-folder-staging', folderId);
      const request = { folderId, path: 'reports/weekly.md', size: bytes.length, sha256: sha(bytes), mtime: MTIME, executable: true, clientRequestId: randomUUID() };
      const offer = await call('cloudFolders.files.put', request);
      expect(await bulkUpload(bulk, offer, bytes)).toEqual({ ok: true });
      const parent = join(root, 'reports');
      const target = join(parent, 'weekly.md');
      const tempName = `upload-${offer.transferId}`;
      const temp = join(staging, tempName);
      fixture.store.db.prepare("UPDATE cloud_folder_puts SET state = 'publishing', temp_name = ? WHERE request_id = ?")
        .run(tempName, request.clientRequestId);
      if (!renamed) {
        renameSync(target, temp);
        writeFileSync(target, bytes);
        chmodSync(target, 0o660);
      }
      return { root, staging, parent, target, temp, tempName, request, offer };
    }

    /** Calls `observe` inside the statement that changes `cloud_folder_puts`, before (`BEFORE INSERT`) or after (`AFTER DELETE`) it. */
    function observeAt(when: 'BEFORE INSERT' | 'AFTER DELETE', observe: () => void) {
      fixture.store.db.function('observe_put', () => {
        observe();
        return null;
      });
      fixture.store.db.exec(`CREATE TEMP TRIGGER observe_put ${when} ON cloud_folder_puts BEGIN SELECT observe_put(); END`);
      return () => fixture.store.db.exec('DROP TRIGGER temp.observe_put');
    }

    it('keeps the file being published out of the folder up to its record, and the next start empties the staging folder', async () => {
      const folderId = await create('Reports');
      const root = join(fixture.store.dataDir, 'cloud-folders', folderId);
      const staging = join(fixture.store.dataDir, 'cloud-folder-staging', folderId);
      const seen: { folder: string[]; staging: string[] }[] = [];
      // The moment the daemon could stop between copying the file and recording it.
      const stop = observeAt('BEFORE INSERT', () => seen.push({ folder: readdirSync(join(root, 'reports')), staging: readdirSync(staging) }));
      const request = { folderId, path: 'reports/weekly.md', size: bytes.length, sha256: sha(bytes), mtime: MTIME, executable: false, clientRequestId: randomUUID() };
      expect(await bulkUpload(bulk, await call('cloudFolders.files.put', request), bytes)).toEqual({ ok: true });
      stop();
      expect(seen).toEqual([{ folder: [], staging: [expect.stringMatching(/^upload-/u)] }]);

      // What that stop leaves: a staged file with no record.
      writeFileSync(join(staging, `upload-${randomUUID()}`), 'half of the report');
      await restart();
      expect(readdirSync(staging)).toEqual([]);
      expect(readdirSync(join(root, 'reports'))).toEqual(['weekly.md']);
      expect((await call('cloudFolders.files.list', { folderId })).items.map((item: { path: string }) => item.path)).toEqual(['reports/weekly.md']);
    });

    it('keeps the file out of the folder when the daemon stops between forgetting an unrenamed put and deleting its file', async () => {
      const { root, staging, temp } = await stoppedPut(false);
      const seen: { folder: string[]; staging: string[] }[] = [];
      const stop = observeAt('AFTER DELETE', () => seen.push({ folder: readdirSync(join(root, 'reports')), staging: readdirSync(staging) }));
      await restart();
      stop();
      expect(seen).toEqual([{ folder: ['weekly.md'], staging: [basename(temp)] }]);
      expect(readdirSync(staging)).toEqual([]);

      // What that stop leaves: the staged file, with its record gone.
      writeFileSync(temp, bytes);
      await restart();
      expect(readdirSync(staging)).toEqual([]);
      expect(readdirSync(join(root, 'reports'))).toEqual(['weekly.md']);
    });

    it('deletes the staging folder of a folder that is deleted', async () => {
      const { staging, request } = await stoppedPut(false);
      await call('cloudFolders.delete', { folderId: request.folderId, clientRequestId: randomUUID() });
      expect(existsSync(staging)).toBe(false);
    });

    it('leaves no staging folder for a folder deleted while the bytes of a put were on their way', async () => {
      const folderId = await create('Shortlived');
      const offer = await call('cloudFolders.files.put', { folderId, path: 'a.txt', size: bytes.length, sha256: sha(bytes), mtime: MTIME, executable: false, clientRequestId: randomUUID() });
      await call('cloudFolders.delete', { folderId, clientRequestId: randomUUID() });
      expect(await bulkUpload(bulk, offer, bytes)).toEqual({ ok: false, reason: 'refused', error: { code: RpcErrorCode.notFound, message: 'Cloud folder not found' } });
      expect(readdirSync(join(fixture.store.dataDir, 'cloud-folder-staging'))).toEqual([]);
    });

    it('deletes at the next start the staging folders of folders that no longer exist', async () => {
      const kept = await create('Kept');
      const gone = await create('Gone');
      const stagingRoot = join(fixture.store.dataDir, 'cloud-folder-staging');
      for (const folderId of [kept, gone, randomUUID()]) mkdirSync(join(stagingRoot, folderId));
      fixture.store.db.prepare('UPDATE cloud_folders SET deleted_at = 1 WHERE id = ?').run(gone);
      await restart();
      expect(readdirSync(stagingRoot)).toEqual([kept]);
    });

    it('answers a repeated put as finished when the target changed before recovery', async () => {
      const { target, request, offer } = await stoppedPut(true);
      writeFileSync(target, 'a newer version');
      await restart();
      expect(await call('cloudFolders.files.put', request)).toEqual({ ...offer, offset: bytes.length });
      expect(await bulkUpload(bulk, { ...offer, offset: bytes.length }, Buffer.alloc(0))).toEqual({ ok: true });
      expect(readFileSync(target, 'utf8')).toBe('a newer version');
    });

    it('discards the temporary file and restarts an unrenamed put when the target has the same bytes', async () => {
      const { target, temp, request } = await stoppedPut(false);
      await restart();
      expect(existsSync(temp)).toBe(false);
      expect(lstatSync(target).mode & 0o777).toBe(0o660);
      const again = await call('cloudFolders.files.put', request);
      expect(again.offset).toBe(0);
      expect(await bulkUpload(bulk, again, bytes)).toEqual({ ok: true });
      expect(lstatSync(target).mode & 0o777).toBe(0o770);
    });

    it.skipIf(process.platform === 'win32')('settles a pending put without entering its folder while its parent is replaced by a link', async () => {
      const { root, parent, temp, tempName, request } = await stoppedPut(false);
      const original = join(root, 'original');
      const outside = join(fixture.store.dataDir, 'outside');
      renameSync(parent, original);
      mkdirSync(outside);
      writeFileSync(join(outside, tempName), 'outside content');
      symlinkSync(outside, parent);

      await restart();
      expect(readFileSync(join(outside, tempName), 'utf8')).toBe('outside content');
      expect(existsSync(temp)).toBe(false);
      rmSync(parent);
      renameSync(original, parent);
      const again = await call('cloudFolders.files.put', request);
      expect(again.offset).toBe(0);
      expect(await bulkUpload(bulk, again, bytes)).toEqual({ ok: true });
      expect(readdirSync(parent)).toEqual(['weekly.md']);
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
    // A file on the way has an answer of its own, as a folder in the place of the file has.
    await expect(put(folderId, 'plain.txt/x.txt', bytes)).rejects.toMatchObject({ code: RpcErrorCode.nameTakenByFile });
    // A link in the place of the file is no file; a folder there has an answer of its own.
    await expect(put(folderId, 'escape', bytes)).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    mkdirSync(join(root, 'drafts'));
    await expect(put(folderId, 'drafts', bytes)).rejects.toMatchObject({ code: RpcErrorCode.nameTakenByFolder });
    await expect(call('cloudFolders.files.get', { folderId, path: 'escape' })).rejects.toMatchObject({ code: RpcErrorCode.invalidParams });
    expect((await call('cloudFolders.files.list', { folderId })).items.map((item: { path: string }) => item.path)).toEqual(['plain.txt']);
  });

  it('refuses a put whose name some computer holds as the same file as another one in the folder', async () => {
    const folderId = await create('Shared');
    const bytes = Buffer.from('x');
    expect(await put(folderId, 'docs/i.txt', bytes)).toEqual({ ok: true });
    expect(await put(folderId, 'docs/Café.txt'.normalize('NFC'), bytes)).toEqual({ ok: true });
    for (const path of ['docs/I.txt', 'docs/ı.txt', 'Docs/new.txt', 'docs/Café.txt'.normalize('NFD'), 'docs/CAFÉ.txt'.normalize('NFC')]) {
      await expect(put(folderId, path, bytes)).rejects.toMatchObject({ code: RpcErrorCode.nameTakenBySpelling });
    }
    // The same spelling is the same file: the put replaces it.
    expect(await put(folderId, 'docs/i.txt', Buffer.from('y'))).toEqual({ ok: true });
    expect((await call('cloudFolders.files.list', { folderId })).items.map((item: { path: string }) => item.path))
      .toEqual(['docs/Café.txt'.normalize('NFC'), 'docs/i.txt']);
  });

  it('refuses the later of two puts offered at once into folders some computer holds as one, when its bytes arrive', async () => {
    const folderId = await create('Shared');
    const root = join(fixture.store.dataDir, 'cloud-folders', folderId);
    const bytes = Buffer.from('data');
    const offer = (path: string) =>
      call('cloudFolders.files.put', { folderId, path, size: bytes.length, sha256: sha(bytes), mtime: MTIME, executable: false, clientRequestId: randomUUID() });
    const first = await offer('Reports/a.txt');
    // Neither folder exists when both are offered: the check at the offer passes for each.
    const second = await offer('reports/b.txt');
    expect(await bulkUpload(bulk, first, bytes)).toEqual({ ok: true });
    expect(await bulkUpload(bulk, second, bytes)).toEqual({ ok: false, reason: 'refused',
      error: { code: RpcErrorCode.nameTakenBySpelling, message: 'reports/b.txt and Reports are one name on some computers' } });
    expect(readdirSync(root)).toEqual(['Reports']);
    expect((await call('cloudFolders.files.list', { folderId })).items.map((item: { path: string }) => item.path)).toEqual(['Reports/a.txt']);
    expect(readdirSync(join(fixture.store.dataDir, 'cloud-folder-staging', folderId))).toEqual([]);
  });

  describe('a put the folder refuses once its bytes arrived', () => {
    const bytes = Buffer.from('report');
    let folderId: string;
    let root: string;

    beforeEach(async () => {
      folderId = await create('Shared');
      root = join(fixture.store.dataDir, 'cloud-folders', folderId);
      // Room for one file of this size: a second offer is made only once the first gave its space back.
      available = bytes.length;
    });

    const offer = (path: string) =>
      call('cloudFolders.files.put', { folderId, path, size: bytes.length, sha256: sha(bytes), mtime: MTIME, executable: false, clientRequestId: randomUUID() });

    /** The refusal reached the computer, the bytes and their space are gone, and the same connection takes the next file. */
    async function refusedThenServed(answer: unknown, code: number = RpcErrorCode.invalidParams) {
      expect(answer).toEqual({ ok: false, reason: 'refused', error: { code, message: expect.any(String) } });
      expect(readdirSync(join(fixture.store.dataDir, 'staging', 'cloud-folders'))).toEqual([]);
      expect(readdirSync(join(fixture.store.dataDir, 'cloud-folder-staging', folderId))).toEqual([]);
      expect(await bulkUpload(bulk, await offer('next.txt'), bytes)).toEqual({ ok: true });
      expect(readFileSync(join(root, 'next.txt'), 'utf8')).toBe('report');
    }

    it('answers with the refusal when the folder took another spelling of the name some computer holds as the same file', async () => {
      const put = await offer('i.txt');
      // A task writes the other spelling while the bytes are on their way.
      writeFileSync(join(root, 'ı.txt'), 'task');
      await refusedThenServed(await bulkUpload(bulk, put, bytes), RpcErrorCode.nameTakenBySpelling);
      expect(readdirSync(root).sort()).toEqual(['next.txt', 'ı.txt']);
    });

    it('answers with the refusal when a folder took the place of the file meanwhile', async () => {
      const put = await offer('notes.txt');
      mkdirSync(join(root, 'notes.txt'));
      await refusedThenServed(await bulkUpload(bulk, put, bytes), RpcErrorCode.nameTakenByFolder);
      expect(lstatSync(join(root, 'notes.txt')).isDirectory()).toBe(true);
    });

    it('answers with the refusal when a file took the place of a folder on the way meanwhile', async () => {
      const put = await offer('drafts/notes.txt');
      writeFileSync(join(root, 'drafts'), 'task');
      await refusedThenServed(await bulkUpload(bulk, put, bytes), RpcErrorCode.nameTakenByFile);
      expect(readFileSync(join(root, 'drafts'), 'utf8')).toBe('task');
    });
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
