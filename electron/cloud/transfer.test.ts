import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asideName, createTransferHost } from './transfer.cjs';
import { createUploadRecords } from './uploadRecords.cjs';

const scratch = path.join(process.cwd(), '.agent', 'cloud-transfer-tests');
const SHA = 'b'.repeat(64);
const server = { serverId: 'server-1' };

describe('cloud transfer host checks', () => {
  let dataDir: string;
  let records: ReturnType<typeof createUploadRecords>;
  let host: ReturnType<typeof createTransferHost>;

  beforeEach(async () => {
    await fs.mkdir(scratch, { recursive: true });
    dataDir = await fs.realpath(await fs.mkdtemp(path.join(scratch, 'host-')));
    records = createUploadRecords(path.join(dataDir, 'app'));
    host = createTransferHost({
      dataDir: path.join(dataDir, 'app'), records,
      publisher: { select: async () => { throw new Error('No write expected'); } },
      openBulk: async () => { throw new Error('No connection expected'); },
    });
  });

  afterEach(async () => {
    await host.dispose();
    records.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it.each(['../a', '/etc/passwd', 'a/../../b', 'C:/Windows/x', 'a\\b', 'a//b', './a'])('refuses to write the result path %s', async (relative) => {
    await expect(host.dispatch('writeBack.place', { root: dataDir, path: relative, conversationId: 'c-1', sha256: SHA, how: 'create' }, server))
      .rejects.toMatchObject({ code: 'invalid' });
    await expect(host.dispatch('writeBack.remove', { root: dataDir, path: relative, expectedSha256: SHA }, server))
      .rejects.toMatchObject({ code: 'invalid' });
  });

  it('refuses a folder that is not absolute and a link that leaves the folder', async () => {
    await expect(host.dispatch('writeBack.inspect', { root: 'Reports', paths: [] }, server)).rejects.toMatchObject({ code: 'invalid' });
    await expect(host.dispatch('writeBack.link', { root: dataDir, path: 'a/link', linkTarget: '../../outside', how: 'create' }, server))
      .rejects.toMatchObject({ code: 'invalid' });
  });

  it('writes no file through a link standing where a folder is expected', async () => {
    await fs.mkdir(path.join(dataDir, 'outside'));
    await fs.mkdir(path.join(dataDir, 'root'));
    await fs.symlink('../outside', path.join(dataDir, 'root', 'sub'));
    await expect(host.dispatch('writeBack.link', { root: path.join(dataDir, 'root'), path: 'sub/link', linkTarget: 'x', how: 'create' }, server))
      .rejects.toMatchObject({ code: 'blocked' });
    expect(await fs.readdir(path.join(dataDir, 'outside'))).toEqual([]);
  });

  it('sends only chunks of an upload this computer prepared for the same server', async () => {
    await expect(host.dispatch('upload.chunk', { clientRequestId: randomUUID(), chunkSha256: SHA, header: { transferId: 't', kind: 'upload', offset: 0 } }, server))
      .rejects.toMatchObject({ code: 'invalid' });
    const root = path.join(dataDir, 'folder');
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, 'a.txt'), 'a');
    const prepared = await host.dispatch('upload.prepare', { root, task: { message: 'm', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } } }, server);
    await expect(host.dispatch('upload.chunk', { clientRequestId: prepared.clientRequestId, chunkSha256: SHA, header: { transferId: 't', kind: 'upload', offset: 0 } }, server))
      .rejects.toMatchObject({ code: 'invalid' });
    await expect(host.dispatch('upload.update', { clientRequestId: prepared.clientRequestId, patch: { state: 'created' } }, { serverId: 'server-2' }))
      .rejects.toMatchObject({ code: 'invalid' });
    await expect(host.dispatch('upload.update', { clientRequestId: prepared.clientRequestId, patch: { scan: prepared.scan } }, server)).rejects.toThrow();
  });

  it('scans a folder for the preview without keeping an upload, and knows no speed before one was measured', async () => {
    const root = path.join(dataDir, 'folder');
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, 'a.txt'), 'abc');
    await fs.writeFile(path.join(root, '.env'), 'TOKEN=1');
    const scan = await host.dispatch('upload.scan', { root }, server);
    expect(scan).toMatchObject({ root, totalBytes: 3, files: [{ path: 'a.txt', size: 3 }], excluded: [{ path: '.env', reason: 'sensitive' }] });
    expect(records.list('upload', server.serverId)).toEqual([]);
    await expect(host.dispatch('upload.scan', { root: 'folder' }, server)).rejects.toMatchObject({ code: 'invalid' });
    expect(await host.dispatch('upload.speed', {}, server)).toBeNull();
    await expect(host.dispatch('upload.speedTest', { header: { transferId: 't', kind: 'download', offset: 0 } }, server))
      .rejects.toMatchObject({ code: 'invalid' });
  });

  it('adds a Keynote deck named .key to a cloud folder and refuses a key file of that name', async () => {
    const deck = path.join(dataDir, 'deck.key');
    const key = path.join(dataDir, 'server.key');
    await fs.writeFile(deck, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x0a]));
    await fs.writeFile(key, '-----BEGIN PRIVATE KEY-----\n');
    expect(await host.dispatch('file.describe', { path: deck }, server)).toMatchObject({ name: 'deck.key', size: 5 });
    await expect(host.dispatch('file.describe', { path: key }, server)).rejects.toMatchObject({ code: 'excluded' });
  });

  describe('attachments of an upload', () => {
    const TASK = { message: 'm', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } };
    const stage = (clientRequestId: string) => path.join(dataDir, 'app', 'cloud-attachments', clientRequestId);

    it('copies the attachments under .abu-attachments of a folder of their own, and forgetting the upload removes that folder', async () => {
      const photo = path.join(dataDir, 'photo.png');
      await fs.writeFile(photo, 'png');
      const prepared = await host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source: photo, name: 'photo.png' }] }, server);

      expect(prepared.scan).toBeNull();
      expect(prepared.attachments).toMatchObject({ root: stage(prepared.clientRequestId), totalBytes: 3, files: [{ path: '.abu-attachments/photo.png', size: 3 }] });
      // A file changed after sending leaves the copy the upload reads alone.
      await fs.writeFile(photo, 'changed');
      expect(await fs.readFile(path.join(stage(prepared.clientRequestId), '.abu-attachments', 'photo.png'), 'utf8')).toBe('png');
      expect(records.list('upload', server.serverId)).toHaveLength(1);

      await host.dispatch('upload.forget', { clientRequestId: prepared.clientRequestId }, server);
      await expect(fs.access(stage(prepared.clientRequestId))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(records.list('upload', server.serverId)).toEqual([]);
    });

    it('keeps the folder scan beside the attachments', async () => {
      const root = path.join(dataDir, 'folder');
      await fs.mkdir(root);
      await fs.writeFile(path.join(root, 'a.txt'), 'a');
      const photo = path.join(dataDir, 'photo.png');
      await fs.writeFile(photo, 'png');
      const prepared = await host.dispatch('upload.prepare', { root, task: TASK, attachments: [{ source: photo, name: 'photo.png' }] }, server);
      expect(prepared.scan).toMatchObject({ root, files: [{ path: 'a.txt' }] });
      expect(prepared.attachments.files.map((file: { path: string }) => file.path)).toEqual(['.abu-attachments/photo.png']);
    });

    it('refuses a key file as an attachment and keeps nothing of the upload', async () => {
      const key = path.join(dataDir, 'server.key');
      await fs.writeFile(key, '-----BEGIN PRIVATE KEY-----\n');
      await expect(host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source: key, name: 'server.key' }] }, server))
        .rejects.toMatchObject({ code: 'excluded' });
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
      expect(records.list('upload', server.serverId)).toEqual([]);
    });

    it.each(['../x.png', 'a/b.png', '', '..', 'x`.png'])('refuses the attachment name %j', async (name) => {
      const photo = path.join(dataDir, 'photo.png');
      await fs.writeFile(photo, 'png');
      await expect(host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source: photo, name }] }, server))
        .rejects.toMatchObject({ code: 'invalid' });
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
    });

    it('refuses a folder in place of a file, a folder that already holds an attachment name, and an upload of nothing', async () => {
      const root = path.join(dataDir, 'folder');
      await fs.mkdir(path.join(root, '.abu-attachments'), { recursive: true });
      await fs.writeFile(path.join(root, '.abu-attachments', 'photo.png'), 'old');
      const photo = path.join(dataDir, 'photo.png');
      await fs.writeFile(photo, 'png');
      await expect(host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source: root, name: 'folder' }] }, server))
        .rejects.toMatchObject({ code: 'invalid' });
      await expect(host.dispatch('upload.prepare', { root, task: TASK, attachments: [{ source: photo, name: 'photo.png' }] }, server))
        .rejects.toMatchObject({ code: 'invalid' });
      await expect(host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [] }, server)).rejects.toMatchObject({ code: 'invalid' });
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
      expect(records.list('upload', server.serverId)).toEqual([]);
    });
  });

  it('names the cloud copies 「（云端）」, then 「（云端 2）」, 「（云端 3）」', () => {
    expect(asideName('report.docx', 1)).toBe('report（云端）.docx');
    expect(asideName('report.docx', 2)).toBe('report（云端 2）.docx');
    expect(asideName('Makefile', 3)).toBe('Makefile（云端 3）');
  });
});
