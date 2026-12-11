import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTemporaryNames } from './temporaryNames.cjs';
import { asideName, createTransferHost } from './transfer.cjs';
import { createUploadRecords } from './uploadRecords.cjs';
import { createWriteBackCopies } from './writeBackCopies.cjs';

const scratch = path.join(process.cwd(), '.agent', 'cloud-transfer-tests');
const SHA = 'b'.repeat(64);
const server = { serverId: 'server-1' };
const noWrites = { select: async () => { throw new Error('No write expected'); } };

/** What a write-back keeps for undo; these tests undo nothing. */
const copiesOf = (appDataDir: string, records: ReturnType<typeof createUploadRecords>) => createWriteBackCopies({
  appDataDir, publisher: noWrites, temporaryNames: createTemporaryNames(records), trash: async () => { throw new Error('No undo expected'); },
});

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
      publisher: noWrites,
      openBulk: async () => { throw new Error('No connection expected'); },
      pairedServerId: () => server.serverId,
      chooseFolder: async () => { throw new Error('No dialog expected'); },
      copies: copiesOf(path.join(dataDir, 'app'), records),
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

  it('sends a transfer only over a connection to the server it is for, and closes the old one when the server changes', async () => {
    interface Connection { serverId: string; closed: boolean; headers: string[] }
    const connections: Connection[] = [];
    let paired: string | null = 'server-1';
    let tick = 0;
    const bulkHost = createTransferHost({
      dataDir: path.join(dataDir, 'bulk'), records,
      publisher: noWrites,
      openBulk: async (target: { serverId: string }) => {
        const connection: Connection = { serverId: target.serverId, closed: false, headers: [] };
        connections.push(connection);
        return {
          async openStream() {
            let first = true;
            let answered = false;
            return {
              write: async (bytes: Uint8Array) => {
                if (first) connection.headers.push(Buffer.from(bytes).toString());
                first = false;
              },
              finish: async () => {},
              read: async () => {
                if (answered) return null;
                answered = true;
                return Buffer.from('{"ok":true}\n');
              },
            };
          },
          async close() { connection.closed = true; },
        };
      },
      pairedServerId: () => paired,
      chooseFolder: async () => { throw new Error('No dialog expected'); },
      copies: copiesOf(path.join(dataDir, 'bulk'), records),
      // Each reading of the clock is 10 seconds later, so a speed test sends one block.
      clock: () => (tick += 10_000),
    });
    const speedTest = (serverId: string, transferId: string) =>
      bulkHost.dispatch('upload.speedTest', { header: { transferId, kind: 'upload', offset: 0 } }, { serverId });
    try {
      await speedTest('server-1', 'to-first');
      paired = 'server-2';
      await speedTest('server-2', 'to-second');
      expect(connections.map(({ serverId, closed }) => ({ serverId, closed }))).toEqual([
        { serverId: 'server-1', closed: true }, { serverId: 'server-2', closed: false },
      ]);
      // Forgetting the server closes its connection.
      await bulkHost.closeBulk();
      expect(connections[1].closed).toBe(true);
      // A transfer for a server that is no longer the paired one sends no header.
      paired = 'server-3';
      await expect(speedTest('server-2', 'to-old')).rejects.toMatchObject({ code: 'invalid' });
      expect(connections).toHaveLength(2);
      expect(connections.flatMap((connection) => connection.headers).map((line) => JSON.parse(line).transferId)).toEqual(['to-first', 'to-second']);
    } finally {
      await bulkHost.dispose();
    }
  });

  it('closes the transfer and reports ENOSPC without waiting for the peer', async () => {
    const probe = await fs.open(path.join(dataDir, 'probe'), 'w');
    const handleMethods = Object.getPrototypeOf(probe);
    await probe.close();
    const write = vi.spyOn(handleMethods, 'writeFile').mockRejectedValue(Object.assign(new Error('Disk is full'), { code: 'ENOSPC' }));
    const close = vi.fn(async () => {});
    const closed = vi.fn(() => { throw new Error('Waited for the peer'); });
    const bulkHost = createTransferHost({
      dataDir, records, pairedServerId: () => server.serverId,
      copies: copiesOf(dataDir, records),
      openBulk: async () => ({ close, closed, openStream: async () => ({
        write: async () => {}, read: async () => Buffer.from('report'),
      }) }),
    });
    try {
      await expect(bulkHost.dispatch('writeBack.download', { conversationId: 'c', sha256: SHA,
        header: { transferId: 'report', kind: 'download', offset: 0 } }, server)).rejects.toMatchObject({ code: 'ENOSPC' });
      expect(close).toHaveBeenCalledOnce();
      expect(closed).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
      await bulkHost.dispose();
    }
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

  it('registers the scanned directory even when its path was replaced before the task was created', async () => {
    const root = path.join(dataDir, 'folder');
    await fs.mkdir(root);
    const prepared = await host.dispatch('upload.prepare', { root, task: { message: 'm', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } } }, server);
    const info = await fs.lstat(root, { bigint: true });
    await fs.rename(root, path.join(dataDir, 'original'));
    await fs.mkdir(root);

    await host.dispatch('upload.created', { clientRequestId: prepared.clientRequestId, conversationId: 'c-1' }, server);
    expect(records.folder(server.serverId, 'c-1')).toEqual({ root, device: String(info.dev), inode: String(info.ino) });
    await expect(host.dispatch('writeBack.inspect', { root, conversationId: 'c-1', paths: [] }, server))
      .resolves.toMatchObject({ rootExists: false });
  });

  it('adds a Keynote deck named .key to a cloud folder and refuses a key file of that name', async () => {
    const deck = path.join(dataDir, 'deck.key');
    const key = path.join(dataDir, 'server.key');
    await fs.writeFile(deck, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x0a]));
    await fs.writeFile(key, '-----BEGIN PRIVATE KEY-----\n');
    expect(await host.dispatch('file.describe', { path: deck }, server)).toMatchObject({ name: 'deck.key', size: 5 });
    await expect(host.dispatch('file.describe', { path: key }, server)).rejects.toMatchObject({ code: 'excluded' });
  });

  it.skipIf(process.platform === 'win32')('refuses to add a file that has another hard link, as a folder scan leaves it out', async () => {
    const notes = path.join(dataDir, 'notes.txt');
    await fs.writeFile(notes, 'notes');
    await fs.link(notes, path.join(dataDir, 'elsewhere.txt'));
    await expect(host.dispatch('file.describe', { path: notes }, server)).rejects.toMatchObject({ code: 'excluded' });
  });

  it.skipIf(process.platform === 'win32')('refuses to send a picked file when a hard link was added after it was picked', async () => {
    const notes = path.join(dataDir, 'notes.txt');
    await fs.writeFile(notes, 'notes');
    const picked = await host.dispatch('file.describe', { path: notes }, server);
    await fs.link(notes, path.join(dataDir, 'other.txt'));

    await expect(host.dispatch('file.send', { token: picked.token, header: { transferId: 't', kind: 'upload', offset: 0 } }, server))
      .rejects.toMatchObject({ code: 'hardLink', message: expect.stringContaining('hard link') });
  });

  it.skipIf(process.platform === 'win32')('refuses to send a chunk when a hard link was added after the directory was scanned', async () => {
    const root = path.join(dataDir, 'folder');
    await fs.mkdir(root);
    const notes = path.join(root, 'notes.txt');
    await fs.writeFile(notes, 'notes');
    const prepared = await host.dispatch('upload.prepare', { root, task: { message: 'm', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } } }, server);
    await fs.link(notes, path.join(dataDir, 'other.txt'));

    await expect(host.dispatch('upload.chunk', { clientRequestId: prepared.clientRequestId, chunkSha256: prepared.scan.files[0].chunks[0],
      header: { transferId: 't', kind: 'upload', offset: 0 } }, server))
      .rejects.toMatchObject({ code: 'hardLink', message: expect.stringContaining('hard link') });
  });

  it('names the cloud copies 「（云端）」, then 「（云端 2）」, 「（云端 3）」', () => {
    expect(asideName('report.docx', 1)).toBe('report（云端）.docx');
    expect(asideName('report.docx', 2)).toBe('report（云端 2）.docx');
    expect(asideName('Makefile', 3)).toBe('Makefile（云端 3）');
  });
});
