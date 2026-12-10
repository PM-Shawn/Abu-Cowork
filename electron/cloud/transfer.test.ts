import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asideName, createTransferHost } from './transfer.cjs';
import { createUploadRecords } from './uploadRecords.cjs';
import { createWriteBackCopies } from './writeBackCopies.cjs';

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
      chooseFolder: async () => { throw new Error('No dialog expected'); },
      copies: createWriteBackCopies({ appDataDir: path.join(dataDir, 'app'), trash: async () => { throw new Error('No undo expected'); } }),
    });
  });

  afterEach(async () => {
    await host.dispose();
    records.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it.each(['../a', '/etc/passwd', 'a/../../b', 'C:/Windows/x', 'a\\b', 'a//b', './a'])('refuses to write the result path %s', async (relative) => {
    records.setFolder(server.serverId, 'c-1', dataDir);
    await expect(host.dispatch('writeBack.place', { root: dataDir, path: relative, conversationId: 'c-1', loopId: 'l-1', sha256: SHA, how: 'create' }, server))
      .rejects.toMatchObject({ code: 'invalid' });
    await expect(host.dispatch('writeBack.remove', { root: dataDir, path: relative, conversationId: 'c-1', loopId: 'l-1', expectedSha256: SHA }, server))
      .rejects.toMatchObject({ code: 'invalid' });
  });

  it('refuses a folder that is not absolute and a link that leaves the folder', async () => {
    records.setFolder(server.serverId, 'c-1', dataDir);
    await expect(host.dispatch('writeBack.inspect', { root: 'Reports', conversationId: 'c-1', paths: [] }, server)).rejects.toMatchObject({ code: 'invalid' });
    await expect(host.dispatch('writeBack.link', { root: dataDir, conversationId: 'c-1', loopId: 'l-1', path: 'a/link', linkTarget: '../../outside', how: 'create' }, server))
      .rejects.toMatchObject({ code: 'invalid' });
  });

  it('writes no file through a link standing where a folder is expected', async () => {
    await fs.mkdir(path.join(dataDir, 'outside'));
    await fs.mkdir(path.join(dataDir, 'root'));
    await fs.symlink('../outside', path.join(dataDir, 'root', 'sub'));
    records.setFolder(server.serverId, 'c-1', path.join(dataDir, 'root'));
    await expect(host.dispatch('writeBack.link', { root: path.join(dataDir, 'root'), conversationId: 'c-1', loopId: 'l-1', path: 'sub/link', linkTarget: 'x', how: 'create' }, server))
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

  it('names the cloud copies 「（云端）」, then 「（云端 2）」, 「（云端 3）」', () => {
    expect(asideName('report.docx', 1)).toBe('report（云端）.docx');
    expect(asideName('report.docx', 2)).toBe('report（云端 2）.docx');
    expect(asideName('Makefile', 3)).toBe('Makefile（云端 3）');
  });
});
