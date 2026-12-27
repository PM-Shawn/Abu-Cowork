import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isExcludedFromUpload } from '@/core/cloud/uploadExclusions';
import { SENSITIVE_HOME_PATHS, WINDOWS_SENSITIVE_HOME_PATHS } from '@/core/tools/sensitivePaths';
import { BULK_CLOSE_CHANGED } from '../../protocol/src/rpc';
import { createPickedLocations } from './pickedLocations.cjs';
import { CHUNK_BYTES, scan } from './scanWorker.cjs';
import { createTemporaryNames } from './temporaryNames.cjs';
import { asideName, createTransferHost } from './transfer.cjs';
import { createUploadRecords } from './uploadRecords.cjs';
import { createWriteBackCopies } from './writeBackCopies.cjs';

const scratch = path.join(process.cwd(), '.agent', 'cloud-transfer-tests');
/** The module object the main process calls, so a test can act between its steps. */
const fsModule = createRequire(import.meta.url)('node:fs/promises') as typeof fs;
/** The registry of private folders that the main process's modules read. */
const { protectMainDirectory } = createRequire(import.meta.url)('../fsHost.cjs') as { protectMainDirectory: (directory: string) => void };
const SHA = 'b'.repeat(64);
const server = { serverId: 'server-1' };
const noWrites = { select: async () => { throw new Error('No write expected'); } };

/** What a write-back keeps for undo; these tests undo nothing. */
const copiesOf = (appDataDir: string, records: ReturnType<typeof createUploadRecords>) => createWriteBackCopies({
  appDataDir, publisher: noWrites, temporaryNames: createTemporaryNames(records), trash: async () => { throw new Error('No undo expected'); },
  picked: createPickedLocations(appDataDir),
});

describe('cloud transfer host checks', () => {
  let dataDir: string;
  let records: ReturnType<typeof createUploadRecords>;
  let host: ReturnType<typeof createTransferHost>;
  const openBulk = vi.fn(async () => { throw new Error('No connection expected'); });

  beforeEach(async () => {
    openBulk.mockClear();
    await fs.mkdir(scratch, { recursive: true });
    dataDir = await fs.realpath(await fs.mkdtemp(path.join(scratch, 'host-')));
    records = createUploadRecords(path.join(dataDir, 'app'));
    host = createTransferHost({
      dataDir: path.join(dataDir, 'app'), records,
      publisher: noWrites,
      openBulk,
      pairedServerId: () => server.serverId,
      chooseFolder: async () => { throw new Error('No dialog expected'); },
      copies: copiesOf(path.join(dataDir, 'app'), records), picked: createPickedLocations(path.join(dataDir, 'app')),
    });
  });

  afterEach(async () => {
    await host.dispose();
    records.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it.each(['../a', '/etc/passwd', 'a/../../b', 'C:/Windows/x', 'a\\b', 'a//b', './a'])('refuses to write the result path %s', async (relative) => {
    records.setFolder(server.serverId, 'c-1', dataDir);
    const turn = { conversationId: 'c-1', turnConversationId: 'local-1', loopId: 'l-1' };
    await expect(host.dispatch('writeBack.place', { root: dataDir, path: relative, ...turn, sha256: SHA, how: 'create' }, server))
      .rejects.toMatchObject({ code: 'invalid' });
    await expect(host.dispatch('writeBack.remove', { root: dataDir, path: relative, ...turn, expectedSha256: SHA }, server))
      .rejects.toMatchObject({ code: 'invalid' });
  });

  it('refuses a folder that is not absolute and a link that leaves the folder', async () => {
    records.setFolder(server.serverId, 'c-1', dataDir);
    await expect(host.dispatch('writeBack.inspect', { root: 'Reports', conversationId: 'c-1', paths: [] }, server)).rejects.toMatchObject({ code: 'invalid' });
    await expect(host.dispatch('writeBack.link', { root: dataDir, conversationId: 'c-1', turnConversationId: 'local-1', loopId: 'l-1', path: 'a/link', linkTarget: '../../outside', how: 'create' }, server))
      .rejects.toMatchObject({ code: 'invalid' });
  });

  it.skipIf(process.platform === 'win32')('leaves in the cloud a link whose way to its target passes through a link in the folder', async () => {
    const root = path.join(dataDir, 'root');
    await fs.mkdir(path.join(root, 'a'), { recursive: true });
    // The folder holds `a/p`, a link to the folder itself.
    await fs.symlink('..', path.join(root, 'a', 'p'));
    records.setFolder(server.serverId, 'c-1', root);
    const request = { root, conversationId: 'c-1', turnConversationId: 'local-1', loopId: 'l-1', how: 'create' };
    for (const how of ['create', 'replace', 'aside']) {
      for (const linkTarget of ['p/..', 'p/../.ssh/id_ed25519']) {
        expect(await host.dispatch('writeBack.link', { ...request, how, path: 'a/q', linkTarget, expectedSha256: SHA }, server))
          .toEqual({ placed: false, left: 'linkThroughLink' });
      }
    }
    expect((await fs.readdir(path.join(root, 'a'))).sort()).toEqual(['p']);
    expect(await host.dispatch('writeBack.link', { ...request, path: 'a/r', linkTarget: 'p' }, server)).toEqual({ placed: true, path: 'a/r' });
  });

  it('writes no file through a link standing where a folder is expected', async () => {
    await fs.mkdir(path.join(dataDir, 'outside'));
    await fs.mkdir(path.join(dataDir, 'root'));
    await fs.symlink('../outside', path.join(dataDir, 'root', 'sub'));
    records.setFolder(server.serverId, 'c-1', path.join(dataDir, 'root'));
    await expect(host.dispatch('writeBack.link', { root: path.join(dataDir, 'root'), conversationId: 'c-1', turnConversationId: 'local-1', loopId: 'l-1', path: 'sub/link', linkTarget: 'x', how: 'create' }, server))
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
      copies: copiesOf(path.join(dataDir, 'bulk'), records), picked: createPickedLocations(path.join(dataDir, 'bulk')),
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

  it('dials again for the first transfer after the server ended the connection', async () => {
    const connections: Array<{ ended: boolean; closed: boolean; end(): void }> = [];
    let tick = 0;
    const bulkHost = createTransferHost({
      dataDir: path.join(dataDir, 'bulk'), records,
      publisher: noWrites,
      openBulk: async (_target: { serverId: string }, onEnded: () => void) => {
        const connection = { ended: false, closed: false, end() { connection.ended = true; onEnded(); } };
        connections.push(connection);
        return {
          async openStream() {
            if (connection.ended) throw new Error('ConnectionLost');
            const parts: (Buffer | null)[] = [Buffer.from('{"ok":true}\n'), null];
            return { write: async () => {}, finish: async () => {}, read: async () => parts.shift() ?? null };
          },
          closed: async () => null,
          async close() { connection.closed = true; },
        };
      },
      pairedServerId: () => server.serverId,
      chooseFolder: async () => { throw new Error('No dialog expected'); },
      copies: copiesOf(path.join(dataDir, 'bulk'), records), picked: createPickedLocations(path.join(dataDir, 'bulk')),
      clock: () => (tick += 10_000),
    });
    const transfer = () => bulkHost.dispatch('upload.speedTest', { header: { transferId: 't', kind: 'upload', offset: 0 } }, server);
    try {
      await transfer();
      await transfer();
      expect(connections).toHaveLength(1);
      // The server restarted while nothing was being sent.
      connections[0].end();
      await transfer();
      expect(connections.map(({ closed }) => closed)).toEqual([true, false]);
      // The end of a connection that was replaced leaves the current one in use.
      connections[0].end();
      await transfer();
      expect(connections.map(({ closed }) => closed)).toEqual([true, false]);
    } finally {
      await bulkHost.dispose();
    }
  });

  it('goes on with the other transfers asked for at the same time after one whose file changed on the server', async () => {
    const report = Buffer.from('report');
    const sha256 = createHash('sha256').update(report).digest('hex');
    let connections = 0;
    const bulkHost = createTransferHost({
      dataDir: path.join(dataDir, 'bulk'), records, publisher: noWrites, pairedServerId: () => server.serverId,
      copies: copiesOf(path.join(dataDir, 'bulk'), records), picked: createPickedLocations(path.join(dataDir, 'bulk')),
      // The server serves a connection in order and closes all of it when a file has changed.
      openBulk: async () => {
        connections += 1;
        let ended: { reason: string } | null = null;
        return {
          closed: async () => ended,
          close: async () => {},
          async openStream() {
            let id = '';
            const sent: Buffer[] = [];
            let parts: (Buffer | null)[] | undefined;
            return {
              write: async (bytes: Uint8Array) => {
                if (id) sent.push(Buffer.from(bytes));
                else id = JSON.parse(Buffer.from(bytes).toString()).transferId;
              },
              finish: async () => {},
              read: async () => {
                if (id === 'changes') ended = BULK_CLOSE_CHANGED;
                if (ended) throw new Error('ConnectionLost');
                parts ??= [id === 'skill' ? Buffer.from(`${JSON.stringify({ ok: Buffer.concat(sent).equals(report) })}\n`) : report, null];
                return parts.shift() ?? null;
              },
            };
          },
        };
      },
    });
    const download = (transferId: string, digest: string) => bulkHost.dispatch('writeBack.download', {
      conversationId: 'c', sha256: digest, header: { transferId, kind: 'download', offset: 0 },
    }, server);
    try {
      await fs.writeFile(path.join(dataDir, 'skill.md'), report);
      const results = await Promise.allSettled([
        download('changes', SHA),
        download('stays', sha256),
        bulkHost.sendOpened(server, { transferId: 'skill', kind: 'upload', offset: 0 }, () => fs.open(path.join(dataDir, 'skill.md'))),
      ]);
      expect(results).toEqual([
        { status: 'rejected', reason: expect.objectContaining({ code: 'changed' }) },
        { status: 'fulfilled', value: null },
        { status: 'fulfilled', value: { ok: true } },
      ]);
      expect(connections).toBe(2);
    } finally {
      await bulkHost.dispose();
    }
    await expect(download('late', 'c'.repeat(64))).rejects.toMatchObject({ code: 'invalid' });
    expect(connections).toBe(2);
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
      copies: copiesOf(dataDir, records), picked: createPickedLocations(dataDir),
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

  describe('file.keep', () => {
    const bytes = Buffer.from('report');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const header = { transferId: 'report', kind: 'download', offset: 0 };
    const request = { localConversationId: 'local-1', name: 'report.md', sha256 };
    let sent: Buffer;
    let streams: number;
    let keepHost: ReturnType<typeof createTransferHost>;

    beforeEach(() => {
      sent = bytes;
      streams = 0;
      keepHost = createTransferHost({
        dataDir: path.join(dataDir, 'transfers'), appDataDir: dataDir, records, pairedServerId: () => server.serverId,
        publisher: noWrites, copies: copiesOf(dataDir, records), picked: createPickedLocations(dataDir),
        chooseFolder: async () => { throw new Error('No dialog expected'); },
        openBulk: async () => ({ close: async () => {}, closed: async () => null, openStream: async () => {
          streams += 1;
          const parts: (Buffer | null)[] = [sent, null];
          return { write: async () => {}, read: async () => parts.shift() ?? null };
        } }),
      });
    });

    afterEach(() => keepHost.dispose());

    it('answers null without a copy, downloads one into the conversation, and reads it from there afterwards', async () => {
      const kept = path.join(dataDir, 'conversations', 'local-1', 'outputs', 'cloud', sha256, 'report.md');
      expect(await keepHost.dispatch('file.keep', request, server)).toBeNull();
      expect(streams).toBe(0);
      expect(await keepHost.dispatch('file.keep', { ...request, header }, server)).toBe(kept);
      expect(await fs.readFile(kept)).toEqual(bytes);
      expect(await keepHost.dispatch('file.keep', request, server)).toBe(kept);
      expect(streams).toBe(1);
    });

    it('downloads once for two requests of one copy', async () => {
      const [first, second] = await Promise.all([
        keepHost.dispatch('file.keep', { ...request, header }, server),
        keepHost.dispatch('file.keep', { ...request, header }, server),
      ]);
      expect(second).toBe(first);
      expect(streams).toBe(1);
    });

    it('keeps nothing whose bytes are not the ones of the digest', async () => {
      sent = Buffer.from('forged');
      await expect(keepHost.dispatch('file.keep', { ...request, header }, server)).rejects.toMatchObject({ code: 'digestMismatch' });
      expect(await keepHost.dispatch('file.keep', request, server)).toBeNull();
    });

    it.each([
      { name: '../report.md' }, { name: '..' }, { name: 'a\\b.md' }, { localConversationId: '../other' }, { localConversationId: '' }, { sha256: '../x' },
    ])('refuses a request that names a place outside the conversation: %o', async (patch) => {
      await expect(keepHost.dispatch('file.keep', { ...request, header, ...patch }, server)).rejects.toMatchObject({ code: 'invalid' });
      expect(streams).toBe(0);
    });
  });

  describe('file.keepPart', () => {
    const bytes = Buffer.from('notes');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const request = { localConversationId: 'local-1', name: 'notes.txt', sha256, size: bytes.length };
    const kept = () => path.join(dataDir, 'conversations', 'local-1', 'outputs', 'cloud', sha256, 'notes.txt');
    let keepHost: ReturnType<typeof createTransferHost>;
    beforeEach(() => {
      keepHost = createTransferHost({
        dataDir: path.join(dataDir, 'transfers'), appDataDir: dataDir, records, pairedServerId: () => server.serverId,
        publisher: noWrites, copies: copiesOf(dataDir, records), picked: createPickedLocations(dataDir),
        chooseFolder: async () => { throw new Error('No dialog expected'); },
        openBulk: async () => { throw new Error('No stream expected'); },
      });
    });
    afterEach(() => keepHost.dispose());
    const part = (offset: number, data: Buffer, more = {}) =>
      keepHost.dispatch('file.keepPart', { ...request, offset, data: data.toString('base64'), ...more }, server);

    it('keeps the file once all of its parts are there', async () => {
      expect(await part(0, bytes.subarray(0, 2))).toBeNull();
      expect(await part(2, bytes.subarray(2))).toBe(kept());
      expect(await fs.readFile(kept())).toEqual(bytes);
    });

    it('starts over with a part from the beginning, and keeps an empty file', async () => {
      await part(0, bytes.subarray(0, 2));
      expect(await part(0, bytes)).toBe(kept());
      const empty = createHash('sha256').update('').digest('hex');
      const file = await part(0, Buffer.alloc(0), { sha256: empty, size: 0 }) as string;
      expect(await fs.readFile(file, 'utf8')).toBe('');
    });

    it('keeps nothing whose bytes are not the ones of the digest', async () => {
      await expect(part(0, Buffer.from('other'))).rejects.toMatchObject({ code: 'digestMismatch' });
      expect(await keepHost.dispatch('file.keep', request, server)).toBeNull();
    });

    it.each([
      { name: '../notes.txt' }, { localConversationId: '../other' }, { sha256: '../x' }, { offset: -1 }, { offset: 3 }, { size: 2 },
    ])('refuses a part that has no place: %o', async (patch) => {
      await expect(part(0, bytes, patch)).rejects.toMatchObject({ code: 'invalid' });
    });

    const result = (more = {}) => keepHost.dispatch('file.keepResult', { ...request, ...more }, server);
    const resultPart = (offset: number, data: Buffer, more = {}) => result({ offset, data: data.toString('base64'), ...more });

    it('keeps a saved result in the conversation, and knows it afterwards', async () => {
      const place = path.join(dataDir, 'conversations', 'local-1', 'results', 'notes.txt');
      expect(await result()).toBeNull();
      expect(await resultPart(0, bytes.subarray(0, 2))).toBeNull();
      expect(await resultPart(2, bytes.subarray(2))).toBe(place);
      expect(await fs.readFile(place)).toEqual(bytes);
      expect(await result()).toBe(place);
      await fs.writeFile(place, 'other');
      expect(await result()).toBeNull();
    });

    it.each([
      { name: '../notes.txt' }, { name: 'notes.md' }, { localConversationId: '../other' }, { sha256: '../x' }, { offset: 3 },
    ])('refuses a saved result that has no place: %o', async (patch) => {
      await expect(resultPart(0, bytes, patch)).rejects.toMatchObject({ code: 'invalid' });
    });

    describe('file.copyConversation', () => {
      const at = (id: string, ...names: string[]) => path.join(dataDir, 'conversations', id, ...names);
      const copy = (more: object = {}) => keepHost.dispatch('file.copyConversation', { from: 'local-1', to: 'copy-1', ...more }, null);

      it('copies the saved results and the files of a conversation, and no messages', async () => {
        await resultPart(0, bytes);
        await part(0, bytes);
        await fs.writeFile(at('local-1', 'messages.jsonl'), '{}\n');
        expect(await copy()).toEqual({ from: at('local-1'), to: at('copy-1') });
        expect(await fs.readFile(at('copy-1', 'results', 'notes.txt'), 'utf8')).toBe('notes');
        expect(await fs.readFile(at('copy-1', 'outputs', 'cloud', sha256, 'notes.txt'), 'utf8')).toBe('notes');
        expect((await fs.readdir(at('copy-1'))).sort()).toEqual(['outputs', 'results']);
      });

      it('writes a half-written file again, and leaves what the copy changed once it is in use', async () => {
        await resultPart(0, bytes);
        await copy();
        await fs.writeFile(at('copy-1', 'results', 'notes.txt'), 'no');
        await copy({ keep: true });
        expect(await fs.readFile(at('copy-1', 'results', 'notes.txt'), 'utf8')).toBe('no');
        await copy();
        expect(await fs.readFile(at('copy-1', 'results', 'notes.txt'), 'utf8')).toBe('notes');
      });

      it('copies a conversation without files as nothing', async () => {
        expect(await copy()).toEqual({ from: at('local-1'), to: at('copy-1') });
      });

      it.each([{ from: '../other' }, { to: '../other' }, { to: 'local-1' }])('refuses a conversation that has no place: %o', async (patch) => {
        await expect(copy(patch)).rejects.toMatchObject({ code: 'invalid' });
      });
    });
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

  it('reads and sends nothing of a private folder of the main process that the renderer names', async () => {
    const own = path.join(dataDir, 'own');
    await fs.mkdir(own);
    await fs.writeFile(path.join(own, 'server.json'), '{}');
    protectMainDirectory(own);
    const task = { message: 'm', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } };
    await expect(host.dispatch('upload.scan', { root: own }, server)).rejects.toThrow(/private/);
    await expect(host.dispatch('upload.prepare', { root: own, task }, server)).rejects.toThrow(/private/);
    await expect(host.dispatch('upload.prepare', { root: null, task, attachments: [{ source: path.join(own, 'server.json'), name: 'server.json' }] }, server))
      .rejects.toThrow(/private/);
    await expect(host.dispatch('file.describe', { path: path.join(own, 'server.json') }, server)).rejects.toThrow(/private/);
    expect(records.list('upload', server.serverId)).toEqual([]);
  });

  // macOS lets the open dialog pick `/Users/Shared`, which lies outside the app's own file access.
  it.skipIf(process.platform === 'win32')('scans, sends, writes back and undoes in a folder outside the app\'s own file access once it was picked in an open dialog', async () => {
    // With the home elsewhere, the test's folders stand where `/Users/Shared` stands.
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(path.join(path.parse(dataDir).root, 'abu-home-elsewhere'));
    try {
      const shared = path.join(dataDir, 'shared');
      await fs.mkdir(shared);
      await fs.writeFile(path.join(shared, 'a.txt'), 'a');
      const elsewhere = path.join(dataDir, 'elsewhere');
      await fs.mkdir(elsewhere);
      await fs.writeFile(path.join(elsewhere, 'notes.txt'), 'notes');
      await fs.writeFile(path.join(elsewhere, 'other.txt'), 'other');
      const task = { message: 'm', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } };
      await expect(host.dispatch('upload.scan', { root: shared }, server)).rejects.toMatchObject({ code: 'outsideScope' });

      // The open dialog keeps what the person picked: a folder, and a single file of another folder.
      createPickedLocations(path.join(dataDir, 'app')).remember([shared, path.join(elsewhere, 'notes.txt')]);
      expect(await host.dispatch('upload.scan', { root: shared }, server)).toMatchObject({ files: [{ path: 'a.txt' }] });
      expect(await host.dispatch('file.describe', { path: path.join(elsewhere, 'notes.txt') }, server)).toMatchObject({ name: 'notes.txt' });
      await expect(host.dispatch('file.describe', { path: path.join(elsewhere, 'other.txt') }, server)).rejects.toMatchObject({ code: 'outsideScope' });
      const prepared = await host.dispatch('upload.prepare', {
        root: shared, task, attachments: [{ source: path.join(elsewhere, 'notes.txt'), name: 'notes.txt' }],
      }, server);
      await host.dispatch('upload.created', { clientRequestId: prepared.clientRequestId, conversationId: 'c-1' }, server);
      await expect(host.dispatch('writeBack.inspect', { root: shared, conversationId: 'c-1', paths: [] }, server))
        .resolves.toMatchObject({ rootExists: true });

      const copies = copiesOf(path.join(dataDir, 'app'), records);
      const conversationId = randomUUID();
      const loopId = randomUUID();
      const written = { kind: 'file', sha256: createHash('sha256').update('b').digest('hex') };
      expect(await copies.keep({ conversationId, loopId, root: shared, absolute: path.join(shared, 'a.txt'), after: written })).toBe(true);
      const recorded = path.join(shared, 'a.txt').split(path.sep).join('/');
      expect(await copies.assess({ conversationId, loopId, direction: 'undo', paths: [recorded] }))
        .toEqual({ [recorded]: { path: recorded, relocated: false, status: 'inPlace' } });
    } finally {
      homedir.mockRestore();
    }
  });

  it('gives a write-back and its undo no folder that has become private to the main process', async () => {
    const folder = path.join(dataDir, 'folder');
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, 'a.txt'), 'a');
    const task = { message: 'm', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } };
    const prepared = await host.dispatch('upload.prepare', { root: folder, task }, server);
    const copies = copiesOf(path.join(dataDir, 'app'), records);
    const conversationId = randomUUID();
    const loopId = randomUUID();
    const written = { kind: 'file', sha256: createHash('sha256').update('b').digest('hex') };
    expect(await copies.keep({ conversationId, loopId, root: folder, absolute: path.join(folder, 'a.txt'), after: written })).toBe(true);
    protectMainDirectory(folder);

    await expect(host.dispatch('upload.created', { clientRequestId: prepared.clientRequestId, conversationId: 'c-1' }, server)).rejects.toThrow(/private/);
    expect(records.folder(server.serverId, 'c-1')).toBeNull();
    const recorded = path.join(folder, 'a.txt').split(path.sep).join('/');
    await expect(copies.assess({ conversationId, loopId, direction: 'undo', paths: [recorded] })).rejects.toThrow(/private/);
  });

  it('adds a Keynote deck named .key to a cloud folder and refuses a key file of that name', async () => {
    const deck = path.join(dataDir, 'deck.key');
    const key = path.join(dataDir, 'server.key');
    await fs.writeFile(deck, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x0a]));
    await fs.writeFile(key, '-----BEGIN PRIVATE KEY-----\n');
    expect(await host.dispatch('file.describe', { path: deck }, server)).toMatchObject({ name: 'deck.key', size: 5 });
    await expect(host.dispatch('file.describe', { path: key }, server)).rejects.toMatchObject({ code: 'excluded' });
  });

  it.skipIf(process.platform === 'win32')('judges a file added to a cloud folder by where a link among its folders leads, and refuses a link as the file', async () => {
    const ssh = path.join(dataDir, 'home', '.ssh');
    await fs.mkdir(ssh, { recursive: true });
    await fs.writeFile(path.join(ssh, 'config'), 'secret');
    await fs.symlink(ssh, path.join(dataDir, 'shortcut'));
    await expect(host.dispatch('file.describe', { path: path.join(dataDir, 'shortcut', 'config') }, server)).rejects.toMatchObject({ code: 'excluded' });
    await fs.writeFile(path.join(dataDir, 'notes.txt'), 'notes');
    await fs.symlink(path.join(dataDir, 'notes.txt'), path.join(dataDir, 'link.txt'));
    await expect(host.dispatch('file.describe', { path: path.join(dataDir, 'link.txt') }, server)).rejects.toMatchObject({ code: 'invalid' });
  });

  it.skipIf(process.platform === 'win32')('refuses to send a picked file put in place of another after it was picked', async () => {
    const notes = path.join(dataDir, 'notes.txt');
    await fs.writeFile(notes, 'notes');
    const picked = await host.dispatch('file.describe', { path: notes }, server);
    await fs.rm(notes);
    await fs.writeFile(path.join(dataDir, 'secret.txt'), 'other');
    await fs.symlink(path.join(dataDir, 'secret.txt'), notes);
    await expect(host.dispatch('file.send', { token: picked.token, header: { transferId: 't', kind: 'upload', offset: 0 } }, server))
      .rejects.toMatchObject({ code: 'sourceChanged' });
    await fs.rm(notes);
    await fs.writeFile(notes, 'fresh');
    await expect(host.dispatch('file.send', { token: picked.token, header: { transferId: 't', kind: 'upload', offset: 0 } }, server))
      .rejects.toMatchObject({ code: 'sourceChanged' });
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

  describe('a scanned file that is no longer where the scan found it', () => {
    const task = { message: 'm', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } };
    const header = { transferId: 't', kind: 'upload', offset: 0 };

    async function scanned() {
      const root = path.join(dataDir, 'folder');
      await fs.mkdir(path.join(root, 'docs'), { recursive: true });
      const report = path.join(root, 'docs', 'report.docx');
      await fs.writeFile(report, 'report');
      const prepared = await host.dispatch('upload.prepare', { root, task }, server);
      const send = () => host.dispatch('upload.chunk', { clientRequestId: prepared.clientRequestId, chunkSha256: prepared.scan.files[0].chunks[0], header }, server);
      return { root, report, send };
    }

    it.each([
      ['renamed', async ({ report }: { report: string }) => fs.rename(report, `${report}.old`)],
      ['deleted', async ({ report }: { report: string }) => fs.rm(report)],
      ['put under a file in place of its folder', async ({ root }: { root: string }) => {
        await fs.rm(path.join(root, 'docs'), { recursive: true });
        await fs.writeFile(path.join(root, 'docs'), 'a file now');
      }],
    ])('asks for a new scan once the file was %s', async (_case, change) => {
      const { root, report, send } = await scanned();
      await change({ root, report });

      await expect(send()).rejects.toMatchObject({ code: 'sourceChanged' });
      expect(openBulk).not.toHaveBeenCalled();
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('keeps a file it may not read a denied access', async () => {
      const { report, send } = await scanned();
      await fs.chmod(report, 0o000);
      try {
        await expect(send()).rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        await fs.chmod(report, 0o600);
      }
    });
  });

  describe.each(['upload.scan', 'upload.chunk', 'file.describe', 'file.send', 'attachment staging'])('%s source identity', (action) => {
    const task = { message: 'm', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } };
    const header = { transferId: 't', kind: 'upload', offset: 0 };
    let file: string;
    let run: () => Promise<unknown>;

    beforeEach(async () => {
      const root = path.join(dataDir, 'project');
      file = path.join(root, 'sub', 'report');
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'outside');
      if (action === 'upload.scan') {
        run = () => scan(root, process.platform, () => {});
      } else if (action === 'upload.chunk') {
        const prepared = await host.dispatch('upload.prepare', { root, task }, server);
        run = () => host.dispatch(action, {
          clientRequestId: prepared.clientRequestId, chunkSha256: prepared.scan.files[0].chunks[0], header,
        }, server);
      } else if (action === 'file.send') {
        const { token } = await host.dispatch('file.describe', { path: file }, server);
        run = () => host.dispatch(action, { token, header }, server);
      } else if (action === 'file.describe') {
        run = () => host.dispatch(action, { path: file }, server);
      } else {
        run = () => host.dispatch('upload.prepare', { root: null, task, attachments: [{ source: file, name: 'report' }] }, server);
      }
    });

    afterEach(() => { vi.restoreAllMocks(); });

    async function expectRefusal() {
      await expect(run()).rejects.toMatchObject({ code: 'sourceChanged' });
      expect(openBulk).not.toHaveBeenCalled();
      if (action === 'attachment staging') {
        expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
        expect(records.list('upload', server.serverId)).toEqual([]);
      }
    }

    it('rejects a temporary parent link removed immediately after open without reading', async () => {
      const sub = path.dirname(file);
      const saved = path.join(dataDir, 'saved');
      const outside = path.join(dataDir, '.ssh');
      await fs.mkdir(outside);
      const open = fsModule.open;
      const redirected: fs.FileHandle[] = [];
      vi.spyOn(fsModule, 'open').mockImplementation(async (...args) => {
        if (args[0] !== file) return open(...args);
        // Keep the recorded inode and digest at the other end of the temporary link.
        await fs.rename(file, path.join(outside, 'report'));
        await fs.writeFile(file, 'inside!');
        await fs.rename(sub, saved);
        await fs.symlink(outside, sub, 'junction');
        const handle = await open(...args);
        await fs.unlink(sub);
        await fs.rename(saved, sub);
        redirected.push(handle);
        vi.spyOn(handle, 'read');
        return handle;
      });
      await expectRefusal();
      expect(redirected).toHaveLength(1);
      expect(redirected[0].read).not.toHaveBeenCalled();
    });

    it('rejects a path replaced during the read', async () => {
      const open = fsModule.open;
      let replaced = false;
      vi.spyOn(fsModule, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[0] === file) {
          const read = handle.read.bind(handle);
          vi.spyOn(handle, 'read').mockImplementationOnce(async (...params) => {
            const result = await read(...params);
            await fs.rename(file, path.join(dataDir, 'moved'));
            await fs.writeFile(file, 'inside!');
            replaced = true;
            return result;
          });
        }
        return handle;
      });
      await expectRefusal();
      expect(replaced).toBe(true);
    });
  });

  it('refuses file.send before writing any bytes when a .key file is rewritten in-place with private key bytes after file.describe', async () => {
    const sentPayloads: Buffer[] = [];
    let openedStreams = 0;
    const bulkHost = createTransferHost({
      dataDir: path.join(dataDir, 'bulk-key'),
      records,
      publisher: noWrites,
      openBulk: async () => ({
        async openStream() {
          openedStreams += 1;
          let first = true;
          let answered = false;
          const chunks: Buffer[] = [];
          return {
            write: async (bytes: Uint8Array) => {
              if (first) { first = false; return; }
              chunks.push(Buffer.from(bytes));
            },
            finish: async () => { sentPayloads.push(Buffer.concat(chunks)); },
            read: async () => {
              if (answered) return null;
              answered = true;
              return Buffer.from('{"ok":true}\n');
            },
          };
        },
        closed: async () => null,
        close: async () => {},
      }),
      pairedServerId: () => server.serverId,
      chooseFolder: async () => { throw new Error('No dialog expected'); },
      copies: copiesOf(path.join(dataDir, 'bulk-key'), records), picked: createPickedLocations(path.join(dataDir, 'bulk-key')),
    });

    try {
      const keyFile = path.join(dataDir, 'deck.key');
      const privateKey = Buffer.from('-----BEGIN PRIVATE KEY-----\nTOP_SECRET_KEY_MATERIAL_1234567890!\n');
      const keynote = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(privateKey.length - 4, 0x41)]);
      await fs.writeFile(keyFile, keynote);

      const described = await bulkHost.dispatch('file.describe', { path: keyFile }, server);
      // Sending an unmodified Keynote .key works from offset 0 and from a non-zero offset.
      expect(await bulkHost.dispatch('file.send', {
        token: described.token,
        header: { transferId: 't-ok-0', kind: 'upload', offset: 0 },
      }, server)).toEqual({ ok: true });
      expect(sentPayloads.at(-1)!.equals(keynote)).toBe(true);
      expect(await bulkHost.dispatch('file.send', {
        token: described.token,
        header: { transferId: 't-ok-2', kind: 'upload', offset: 2 },
      }, server)).toEqual({ ok: true });
      expect(sentPayloads.at(-1)!.equals(keynote.subarray(2))).toBe(true);

      const streamsBefore = openedStreams;
      // In-place rewrite preserves dev, ino, nlink=1, and size.
      await fs.writeFile(keyFile, privateKey);
      await expect(bulkHost.dispatch('file.send', {
        token: described.token,
        header: { transferId: 't-key-rewritten', kind: 'upload', offset: 0 },
      }, server)).rejects.toMatchObject({ code: 'excluded' });
      expect(openedStreams).toBe(streamsBefore);
    } finally {
      await bulkHost.dispose();
    }
  });

  it.skipIf(process.platform === 'win32')('refuses file.send before writing any bytes when the parent directory becomes a symlink to a sensitive folder', async () => {
    let openedStreams = 0;
    const bulkHost = createTransferHost({
      dataDir: path.join(dataDir, 'bulk-parent'),
      records,
      publisher: noWrites,
      openBulk: async () => ({
        async openStream() {
          openedStreams += 1;
          let answered = false;
          return {
            write: async () => {},
            finish: async () => {},
            read: async () => {
              if (answered) return null;
              answered = true;
              return Buffer.from('{"ok":true}\n');
            },
          };
        },
        closed: async () => null,
        close: async () => {},
      }),
      pairedServerId: () => server.serverId,
      chooseFolder: async () => { throw new Error('No dialog expected'); },
      copies: copiesOf(path.join(dataDir, 'bulk-parent'), records), picked: createPickedLocations(path.join(dataDir, 'bulk-parent')),
    });

    try {
      const dir = path.join(dataDir, 'docs');
      const file = path.join(dir, 'notes.txt');
      await fs.mkdir(dir);
      await fs.writeFile(file, 'secret-payload');
      const described = await bulkHost.dispatch('file.describe', { path: file }, server);

      const sshDir = path.join(dataDir, '.ssh');
      await fs.rename(dir, sshDir);
      await fs.symlink(sshDir, dir);

      await expect(bulkHost.dispatch('file.send', {
        token: described.token,
        header: { transferId: 't-parent-sym', kind: 'upload', offset: 0 },
      }, server)).rejects.toMatchObject({ code: 'sourceChanged' });
      expect(openedStreams).toBe(0);
    } finally {
      await bulkHost.dispose();
    }
  });

  it.skipIf(process.platform === 'win32')('refuses upload.chunk when a scanned file is replaced with a symlink or a different inode holding identical bytes', async () => {
    let openedStreams = 0;
    const bulkHost = createTransferHost({
      dataDir: path.join(dataDir, 'bulk-chunk'),
      records,
      publisher: noWrites,
      openBulk: async () => ({
        async openStream() {
          openedStreams += 1;
          let answered = false;
          return {
            write: async () => {},
            finish: async () => {},
            read: async () => {
              if (answered) return null;
              answered = true;
              return Buffer.from('{"ok":true}\n');
            },
          };
        },
        closed: async () => null,
        close: async () => {},
      }),
      pairedServerId: () => server.serverId,
      chooseFolder: async () => { throw new Error('No dialog expected'); },
      copies: copiesOf(path.join(dataDir, 'bulk-chunk'), records), picked: createPickedLocations(path.join(dataDir, 'bulk-chunk')),
    });

    try {
      const task = { message: 'm', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } };
      const outside = path.join(dataDir, 'outside.txt');
      const folder = path.join(dataDir, 'folder-sym');
      await fs.mkdir(folder);
      const data = Buffer.from('same-content-target');
      await fs.writeFile(outside, data);
      const inside = path.join(folder, 'a.txt');
      await fs.writeFile(inside, data);

      const prepared = await bulkHost.dispatch('upload.prepare', { root: folder, task }, server);

      // Replacing the regular file with a symlink to an outside file of identical bytes must fail without opening a stream.
      await fs.rm(inside);
      await fs.symlink(outside, inside);
      await expect(bulkHost.dispatch('upload.chunk', {
        clientRequestId: prepared.clientRequestId,
        chunkSha256: prepared.scan.files[0].chunks[0],
        header: { transferId: 't-sym', kind: 'upload', offset: 0 },
      }, server)).rejects.toThrow();
      expect(openedStreams).toBe(0);

      // Replacing with a new regular file (different inode, identical bytes) must also fail with sourceChanged.
      await fs.rm(inside);
      await fs.writeFile(inside, data);
      await expect(bulkHost.dispatch('upload.chunk', {
        clientRequestId: prepared.clientRequestId,
        chunkSha256: prepared.scan.files[0].chunks[0],
        header: { transferId: 't-ino', kind: 'upload', offset: 0 },
      }, server)).rejects.toMatchObject({ code: 'sourceChanged' });
      expect(openedStreams).toBe(0);
    } finally {
      await bulkHost.dispose();
    }
  });

  it('refuses upload.chunk on chunk 0 of a .key file whose bytes are a private key before writing any bytes', async () => {
    let openedStreams = 0;
    const bulkHost = createTransferHost({
      dataDir: path.join(dataDir, 'bulk-key-chunk'),
      records,
      publisher: noWrites,
      openBulk: async () => ({
        async openStream() {
          openedStreams += 1;
          let answered = false;
          return {
            write: async () => {},
            finish: async () => {},
            read: async () => {
              if (answered) return null;
              answered = true;
              return Buffer.from('{"ok":true}\n');
            },
          };
        },
        closed: async () => null,
        close: async () => {},
      }),
      pairedServerId: () => server.serverId,
      chooseFolder: async () => { throw new Error('No dialog expected'); },
      copies: copiesOf(path.join(dataDir, 'bulk-key-chunk'), records), picked: createPickedLocations(path.join(dataDir, 'bulk-key-chunk')),
    });

    try {
      const task = { message: 'm', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } };
      const folder = path.join(dataDir, 'folder-key');
      await fs.mkdir(folder);
      const privateKey = Buffer.from('-----BEGIN PRIVATE KEY-----\nPRIVATE_KEY_CHUNK_GUARD_1234567\n');
      const keynote = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(privateKey.length - 4, 0x41)]);
      const deck = path.join(folder, 'deck.key');
      await fs.writeFile(deck, keynote);

      const prepared = await bulkHost.dispatch('upload.prepare', { root: folder, task }, server);
      // Overwrite in-place with private key bytes (same dev, ino, nlink, size).
      await fs.writeFile(deck, privateKey);
      await expect(bulkHost.dispatch('upload.chunk', {
        clientRequestId: prepared.clientRequestId,
        chunkSha256: prepared.scan.files[0].chunks[0],
        header: { transferId: 't-key-chunk', kind: 'upload', offset: 0 },
      }, server)).rejects.toMatchObject({ code: 'excluded' });
      expect(openedStreams).toBe(0);

      // Even if a stored upload record already carried the private key's chunk sha256, chunk 0 still rejects it as excluded.
      const privateSha = createHash('sha256').update(privateKey).digest('hex');
      const stat = await fs.lstat(deck, { bigint: true });
      const clientRequestId = randomUUID();
      records.put({
        kind: 'upload',
        clientRequestId,
        serverId: server.serverId,
        scan: {
          root: folder,
          identity: prepared.scan.identity,
          files: [{
            path: 'deck.key',
            localPath: 'deck.key',
            kind: 'file',
            size: privateKey.length,
            sha256: privateSha,
            mtime: Number(stat.mtimeMs),
            executable: false,
            chunks: [privateSha],
            dev: String(stat.dev),
            ino: String(stat.ino),
          }],
          excluded: [],
          totalBytes: privateKey.length,
        },
        task,
        commitRequestId: randomUUID(),
        createRequestId: randomUUID(),
        putRequestIds: {},
        uploadId: 'up-key-1',
        confirmed: [],
        state: 'uploading',
      });
      await expect(bulkHost.dispatch('upload.chunk', {
        clientRequestId,
        chunkSha256: privateSha,
        header: { transferId: 't-key-chunk-2', kind: 'upload', offset: 0 },
      }, server)).rejects.toMatchObject({ code: 'excluded' });
      expect(openedStreams).toBe(0);
    } finally {
      await bulkHost.dispose();
    }
  });

  it.skipIf(process.platform === 'win32')('refuses upload.chunk for all files and chunks when scan.root is renamed to a sensitive directory and symlinked back', async () => {
    let openedStreams = 0;
    const bulkHost = createTransferHost({
      dataDir: path.join(dataDir, 'bulk-root-ssh'),
      records,
      publisher: noWrites,
      openBulk: async () => ({
        async openStream() {
          openedStreams += 1;
          let answered = false;
          return {
            write: async () => {},
            finish: async () => {},
            read: async () => {
              if (answered) return null;
              answered = true;
              return Buffer.from('{"ok":true}\n');
            },
          };
        },
        closed: async () => null,
        close: async () => {},
      }),
      pairedServerId: () => server.serverId,
      chooseFolder: async () => { throw new Error('No dialog expected'); },
      copies: copiesOf(path.join(dataDir, 'bulk-root-ssh'), records), picked: createPickedLocations(path.join(dataDir, 'bulk-root-ssh')),
    });

    try {
      const task = { message: 'm', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } };
      const folder = path.join(dataDir, 'proj');
      await fs.mkdir(folder);
      await fs.writeFile(path.join(folder, 'notes.txt'), 'hello-notes');
      await fs.writeFile(path.join(folder, 'deck.key'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x41, 0x42]));
      const bigKey = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(CHUNK_BYTES + 12, 0x43)]);
      await fs.writeFile(path.join(folder, 'big.key'), bigKey);

      const prepared = await bulkHost.dispatch('upload.prepare', { root: folder, task }, server);
      const notesEntry = prepared.scan.files.find((file: { path: string }) => file.path === 'notes.txt');
      const deckEntry = prepared.scan.files.find((file: { path: string }) => file.path === 'deck.key');
      const bigKeyEntry = prepared.scan.files.find((file: { path: string }) => file.path === 'big.key');

      const sshDir = path.join(dataDir, '.ssh');
      await fs.rename(folder, sshDir);
      await fs.symlink(sshDir, folder);

      await expect(bulkHost.dispatch('upload.chunk', {
        clientRequestId: prepared.clientRequestId,
        chunkSha256: deckEntry.chunks[0],
        header: { transferId: 't-root-key', kind: 'upload', offset: 0 },
      }, server)).rejects.toMatchObject({ code: 'excluded' });
      await expect(bulkHost.dispatch('upload.chunk', {
        clientRequestId: prepared.clientRequestId,
        chunkSha256: notesEntry.chunks[0],
        header: { transferId: 't-root-notes', kind: 'upload', offset: 0 },
      }, server)).rejects.toMatchObject({ code: 'excluded' });
      await expect(bulkHost.dispatch('upload.chunk', {
        clientRequestId: prepared.clientRequestId,
        chunkSha256: bigKeyEntry.chunks[1],
        header: { transferId: 't-root-bigkey-1', kind: 'upload', offset: 0 },
      }, server)).rejects.toMatchObject({ code: 'excluded' });
      expect(openedStreams).toBe(0);
    } finally {
      await bulkHost.dispose();
    }
  });

  it('verifies chunk 0 before opening the stream and refuses modified later chunks when a .key file is overwritten during file.send', async () => {
    const writtenBodies: Buffer[][] = [];
    let onStreamOpen: (() => Promise<void>) | null = null;
    const bulkHost = createTransferHost({
      dataDir: path.join(dataDir, 'bulk-key-race'),
      records,
      publisher: noWrites,
      openBulk: async () => ({
        async openStream() {
          if (onStreamOpen) await onStreamOpen();
          let first = true;
          let answered = false;
          const parts: Buffer[] = [];
          writtenBodies.push(parts);
          return {
            write: async (bytes: Uint8Array) => {
              if (first) { first = false; return; }
              parts.push(Buffer.from(bytes));
            },
            finish: async () => {},
            read: async () => {
              if (answered) return null;
              answered = true;
              return Buffer.from('{"ok":true}\n');
            },
          };
        },
        closed: async () => null,
        close: async () => {},
      }),
      pairedServerId: () => server.serverId,
      chooseFolder: async () => { throw new Error('No dialog expected'); },
      copies: copiesOf(path.join(dataDir, 'bulk-key-race'), records), picked: createPickedLocations(path.join(dataDir, 'bulk-key-race')),
    });

    try {
      // Single-chunk .key overwritten during await stream(server): chunk 0 was already read and verified before stream open.
      const keyFile = path.join(dataDir, 'stream-race.key');
      const privateKey = Buffer.from('-----BEGIN PRIVATE KEY-----\nLEAKED_BODY_DURING_STREAM_OPEN_9999!\n');
      const keynote = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(privateKey.length - 4, 0x41)]);
      await fs.writeFile(keyFile, keynote);

      const described = await bulkHost.dispatch('file.describe', { path: keyFile }, server);
      onStreamOpen = async () => {
        await fs.writeFile(keyFile, privateKey);
      };
      const ack = await bulkHost.dispatch('file.send', {
        token: described.token,
        header: { transferId: 't-race-key', kind: 'upload', offset: 0 },
      }, server);
      expect(ack).toEqual({ ok: true });
      expect(Buffer.concat(writtenBodies[0]).equals(keynote)).toBe(true);

      // Multi-chunk .key whose chunk 1 is overwritten during await stream(server) fails with sourceChanged without writing chunk 1.
      const multiKey = path.join(dataDir, 'multi-race.key');
      const chunk0 = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(CHUNK_BYTES - 4, 0x42)]);
      const chunk1 = Buffer.alloc(64, 0x43);
      await fs.writeFile(multiKey, Buffer.concat([chunk0, chunk1]));
      const describedMulti = await bulkHost.dispatch('file.describe', { path: multiKey }, server);
      onStreamOpen = async () => {
        const fh = await fs.open(multiKey, 'r+');
        try {
          await fh.write(Buffer.alloc(64, 0x58), 0, 64, CHUNK_BYTES);
        } finally {
          await fh.close();
        }
      };
      await expect(bulkHost.dispatch('file.send', {
        token: describedMulti.token,
        header: { transferId: 't-race-multi', kind: 'upload', offset: 0 },
      }, server)).rejects.toMatchObject({ code: 'sourceChanged' });
      expect(Buffer.concat(writtenBodies[1]).equals(chunk0)).toBe(true);
    } finally {
      await bulkHost.dispose();
    }
  });

  it('refuses file.send with sourceChanged before opening a stream when a non-.key file is overwritten in-place, including unaligned resume offsets', async () => {
    const sentPayloads: Buffer[] = [];
    let openedStreams = 0;
    const bulkHost = createTransferHost({
      dataDir: path.join(dataDir, 'bulk-plain-digest'),
      records,
      publisher: noWrites,
      openBulk: async () => ({
        async openStream() {
          openedStreams += 1;
          let first = true;
          let answered = false;
          const parts: Buffer[] = [];
          return {
            write: async (bytes: Uint8Array) => {
              if (first) { first = false; return; }
              parts.push(Buffer.from(bytes));
            },
            finish: async () => { sentPayloads.push(Buffer.concat(parts)); },
            read: async () => {
              if (answered) return null;
              answered = true;
              return Buffer.from('{"ok":true}\n');
            },
          };
        },
        closed: async () => null,
        close: async () => {},
      }),
      pairedServerId: () => server.serverId,
      chooseFolder: async () => { throw new Error('No dialog expected'); },
      copies: copiesOf(path.join(dataDir, 'bulk-plain-digest'), records), picked: createPickedLocations(path.join(dataDir, 'bulk-plain-digest')),
    });

    try {
      const plain = path.join(dataDir, 'report.txt');
      const before = Buffer.from('PUBLIC_REPORT_DATA_0000000000000');
      const after = Buffer.from('PRIVATE_SECRET_KEY_1111111111111');
      await fs.writeFile(plain, before);

      const described = await bulkHost.dispatch('file.describe', { path: plain }, server);
      await fs.writeFile(plain, after);
      await expect(bulkHost.dispatch('file.send', {
        token: described.token,
        header: { transferId: 't-plain-rewrite', kind: 'upload', offset: 0 },
      }, server)).rejects.toMatchObject({ code: 'sourceChanged' });
      expect(openedStreams).toBe(0);

      // Multi-chunk file resumed from a non-block-boundary offset verifies the whole enclosing chunk first.
      const multi = path.join(dataDir, 'large.bin');
      const original = Buffer.concat([Buffer.alloc(CHUNK_BYTES, 0x31), Buffer.alloc(128, 0x32)]);
      await fs.writeFile(multi, original);
      const describedMulti = await bulkHost.dispatch('file.describe', { path: multi }, server);
      const resumeOffset = CHUNK_BYTES + 17;

      expect(await bulkHost.dispatch('file.send', {
        token: describedMulti.token,
        header: { transferId: 't-resume-ok', kind: 'upload', offset: resumeOffset },
      }, server)).toEqual({ ok: true });
      expect(sentPayloads.at(-1)!.equals(original.subarray(resumeOffset))).toBe(true);

      const streamsBefore = openedStreams;
      // Modifying bytes before header.offset inside the enclosing chunk is caught by the whole-chunk digest check.
      const fh = await fs.open(multi, 'r+');
      try {
        await fh.write(Buffer.from('MODIFIED'), 0, 8, CHUNK_BYTES);
      } finally {
        await fh.close();
      }
      await expect(bulkHost.dispatch('file.send', {
        token: describedMulti.token,
        header: { transferId: 't-resume-bad', kind: 'upload', offset: resumeOffset },
      }, server)).rejects.toMatchObject({ code: 'sourceChanged' });
      expect(openedStreams).toBe(streamsBefore);
    } finally {
      await bulkHost.dispose();
    }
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

    it('keeps the request of a task that sends nothing, with the workspace it names and the conversation that sent it', async () => {
      const prepared = await host.dispatch('upload.prepare', {
        root: null, task: TASK, workspace: { kind: 'cloudFolder', cloudFolderId: 'cf-1' }, localConversationId: 'local-1', messageId: 'm1',
      }, server);

      expect(prepared).toMatchObject({
        scan: null, workspace: { kind: 'cloudFolder', cloudFolderId: 'cf-1' }, localConversationId: 'local-1', messageId: 'm1', state: 'uploading',
      });
      expect(prepared).not.toHaveProperty('attachments');
      expect(records.list('upload', server.serverId)).toEqual([prepared]);
      const empty = await host.dispatch('upload.prepare', { root: null, task: TASK, workspace: { kind: 'empty' } }, server);
      expect(empty.createRequestId).not.toBe(prepared.createRequestId);
    });

    it('refuses a task that names a workspace and sends a folder or attachments, or names an unknown workspace', async () => {
      const root = path.join(dataDir, 'folder');
      await fs.mkdir(root);
      const photo = path.join(dataDir, 'photo.png');
      await fs.writeFile(photo, 'png');
      for (const request of [
        { root, task: TASK, workspace: { kind: 'empty' } },
        { root: null, task: TASK, workspace: { kind: 'empty' }, attachments: [{ source: photo, name: 'photo.png' }] },
      ]) await expect(host.dispatch('upload.prepare', request, server)).rejects.toMatchObject({ code: 'invalid' });
      await expect(host.dispatch('upload.prepare', { root: null, task: TASK, workspace: { kind: 'upload', uploadId: 'u' } }, server)).rejects.toThrow();
      await expect(host.dispatch('upload.prepare', { root: null, task: TASK, workspace: { kind: 'empty' }, messageId: '' }, server)).rejects.toThrow();
      expect(records.list('upload', server.serverId)).toEqual([]);
    });

    it('reads a folder that changed after it was read again under a new upload, keeping the attachments it copied', async () => {
      const root = path.join(dataDir, 'folder');
      await fs.mkdir(root);
      await fs.writeFile(path.join(root, 'a.txt'), 'a');
      const photo = path.join(dataDir, 'photo.png');
      await fs.writeFile(photo, 'png');
      const prepared = await host.dispatch('upload.prepare', {
        root, task: TASK, attachments: [{ source: photo, name: 'photo.png' }], localConversationId: 'local-1', messageId: 'm1',
      }, server);
      const begun = await host.dispatch('upload.update', { clientRequestId: prepared.clientRequestId, patch: { uploadId: 'u-1', confirmed: [prepared.scan.files[0].sha256] } }, server);
      await fs.writeFile(path.join(root, 'a.txt'), 'changed');
      await fs.rm(photo);

      const renewed = await host.dispatch('upload.renew', { clientRequestId: prepared.clientRequestId }, server);

      expect(renewed.clientRequestId).not.toBe(prepared.clientRequestId);
      expect(renewed).toMatchObject({
        // The new upload names the conversation and the message that sent the task, as the old one did.
        task: TASK, uploadId: null, confirmed: [], putRequestIds: {}, state: 'uploading', localConversationId: 'local-1', messageId: 'm1',
        scan: { root, files: [{ path: 'a.txt', size: 7, sha256: createHash('sha256').update('changed').digest('hex') }] },
        attachments: { root: stage(renewed.clientRequestId), files: prepared.attachments.files },
      });
      expect(renewed.commitRequestId).not.toBe(prepared.commitRequestId);
      expect(renewed.createRequestId).not.toBe(prepared.createRequestId);
      expect(await fs.readFile(path.join(stage(renewed.clientRequestId), '.abu-attachments', 'photo.png'), 'utf8')).toBe('png');
      await expect(fs.access(stage(prepared.clientRequestId))).rejects.toMatchObject({ code: 'ENOENT' });
      // The old upload stays, only to be given up, until the server has removed what it kept of it.
      const kept = records.list('upload', server.serverId);
      expect(kept).toHaveLength(2);
      expect(kept).toEqual(expect.arrayContaining([renewed, { ...begun, state: 'abandoning' }]));
      await expect(host.dispatch('upload.update', { clientRequestId: prepared.clientRequestId, patch: { confirmed: [] } }, server))
        .rejects.toMatchObject({ code: 'invalid' });
      await host.dispatch('upload.forget', { clientRequestId: prepared.clientRequestId }, server);
      expect(records.list('upload', server.serverId)).toEqual([renewed]);
    });

    it('keeps the mark that the task of an upload was asked for, and reads no folder again for it', async () => {
      const root = path.join(dataDir, 'folder');
      await fs.mkdir(root);
      await fs.writeFile(path.join(root, 'a.txt'), 'a');
      const prepared = await host.dispatch('upload.prepare', { root, task: TASK }, server);
      const marked = await host.dispatch('upload.update', { clientRequestId: prepared.clientRequestId, patch: { creating: true } }, server);
      expect(marked).toEqual({ ...prepared, creating: true });
      await expect(host.dispatch('upload.update', { clientRequestId: prepared.clientRequestId, patch: { creating: false } }, server)).rejects.toThrow();
      await expect(host.dispatch('upload.renew', { clientRequestId: prepared.clientRequestId }, server)).rejects.toMatchObject({ code: 'invalid' });
      expect(records.list('upload', server.serverId)).toEqual([marked]);
    });

    it('keeps, with the mark that an upload whose task was asked for is given up, the request that gives the task up', async () => {
      const root = path.join(dataDir, 'folder');
      await fs.mkdir(root);
      await fs.writeFile(path.join(root, 'a.txt'), 'a');
      const prepared = await host.dispatch('upload.prepare', { root, task: TASK }, server);
      await host.dispatch('upload.update', { clientRequestId: prepared.clientRequestId, patch: { creating: true } }, server);
      const abandoning = await host.dispatch('upload.update', { clientRequestId: prepared.clientRequestId, patch: { state: 'abandoning' } }, server);
      expect(abandoning).toEqual({ ...prepared, creating: true, state: 'abandoning', abandonRequestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
      expect(abandoning.abandonRequestId).not.toBe(prepared.createRequestId);
      expect(records.list('upload', server.serverId)).toEqual([abandoning]);
      // The renderer cannot name the request itself.
      const other = await host.dispatch('upload.prepare', { root, task: TASK }, server);
      await expect(host.dispatch('upload.update', { clientRequestId: other.clientRequestId, patch: { abandonRequestId: prepared.createRequestId } }, server))
        .rejects.toThrow();
    });

    it('sends and changes nothing of an upload being given up, and forgets it', async () => {
      const root = path.join(dataDir, 'folder');
      await fs.mkdir(root);
      await fs.writeFile(path.join(root, 'a.txt'), 'a');
      const prepared = await host.dispatch('upload.prepare', { root, task: TASK }, server);
      const abandoning = await host.dispatch('upload.update', { clientRequestId: prepared.clientRequestId, patch: { state: 'abandoning' } }, server);
      expect(abandoning).toEqual({ ...prepared, state: 'abandoning' });
      const { clientRequestId } = prepared;
      await expect(host.dispatch('upload.update', { clientRequestId, patch: { state: 'uploading' } }, server)).rejects.toMatchObject({ code: 'invalid' });
      await expect(host.dispatch('upload.chunk', { clientRequestId, chunkSha256: prepared.scan.files[0].sha256, header: { transferId: 't', kind: 'upload', offset: 0 } }, server))
        .rejects.toMatchObject({ code: 'invalid' });
      await expect(host.dispatch('upload.renew', { clientRequestId }, server)).rejects.toMatchObject({ code: 'invalid' });
      await expect(host.dispatch('upload.created', { clientRequestId, conversationId: 'c1' }, server)).rejects.toMatchObject({ code: 'invalid' });
      expect(records.list('upload', server.serverId)).toEqual([abandoning]);
      await host.dispatch('upload.forget', { clientRequestId }, server);
      expect(records.list('upload', server.serverId)).toEqual([]);
    });

    it('refuses to read again an upload of attachments only', async () => {
      const photo = path.join(dataDir, 'photo.png');
      await fs.writeFile(photo, 'png');
      const prepared = await host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source: photo, name: 'photo.png' }] }, server);
      await expect(host.dispatch('upload.renew', { clientRequestId: prepared.clientRequestId }, server)).rejects.toMatchObject({ code: 'invalid' });
      expect(records.list('upload', server.serverId)).toEqual([prepared]);
    });

    describe('upload.prepare failures', () => {
      afterEach(() => { vi.restoreAllMocks(); });

      it('removes staged attachments and preserves the upload record validation error', async () => {
        const source = path.join(dataDir, 'report.txt');
        await fs.writeFile(source, 'sample');
        await fs.utimes(source, new Date(1000), new Date(-10000));
        const { uploadRecordSchema } = createRequire(import.meta.url)('../../src/core/cloud/uploadRecords.ts') as typeof import('@/core/cloud/uploadRecords');
        const parse = vi.spyOn(uploadRecordSchema, 'parse');
        const pending = host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source, name: 'report.txt' }] }, server);
        await expect(pending).rejects.toMatchObject({
          name: 'ZodError', issues: [{ code: 'too_small', path: ['attachments', 'files', 0, 'mtime'] }],
        });
        await expect(pending).rejects.toBe(parse.mock.results[0].value);
        expect(records.list('upload', server.serverId)).toEqual([]);
        expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
      });

      it('removes staged attachments and preserves the records.put error', async () => {
        const source = path.join(dataDir, 'report.txt');
        await fs.writeFile(source, 'sample');
        const db = new DatabaseSync(path.join(dataDir, 'app', 'cloud-transfers.sqlite'));
        try {
          db.exec("CREATE TRIGGER reject_upload BEFORE INSERT ON records BEGIN SELECT RAISE(ABORT, 'upload refused'); END");
        } finally {
          db.close();
        }
        const put = vi.spyOn(records, 'put');
        const pending = host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source, name: 'report.txt' }] }, server);
        await expect(pending).rejects.toThrow('upload refused');
        await expect(pending).rejects.toBe(put.mock.results[0].value);
        expect(records.list('upload', server.serverId)).toEqual([]);
        expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
      });

      it('reports both the attachment name conflict and the staging directory cleanup failure', async () => {
        const root = path.join(dataDir, 'folder');
        const source = path.join(dataDir, 'report.txt');
        await fs.mkdir(path.join(root, '.abu-attachments'), { recursive: true });
        await fs.writeFile(path.join(root, '.abu-attachments', 'report.txt'), 'original');
        await fs.writeFile(source, 'sample');
        const cleanupError = new Error('Cannot remove staging directory');
        vi.spyOn(fsModule, 'rm').mockRejectedValueOnce(cleanupError);
        const pending = host.dispatch('upload.prepare', { root, task: TASK, attachments: [{ source, name: 'report.txt' }] }, server);
        await expect(pending).rejects.toBeInstanceOf(AggregateError);
        await expect(pending).rejects.toMatchObject({ errors: [expect.objectContaining({ code: 'invalid' }), cleanupError] });
        expect(records.list('upload', server.serverId)).toEqual([]);
      });
    });

    it('refuses a key file as an attachment and keeps nothing of the upload', async () => {
      const key = path.join(dataDir, 'server.key');
      await fs.writeFile(key, '-----BEGIN PRIVATE KEY-----\n');
      await expect(host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source: key, name: 'server.key' }] }, server))
        .rejects.toMatchObject({ code: 'excluded' });
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
      expect(records.list('upload', server.serverId)).toEqual([]);
    });

    it.each([
      ['.ssh/config', 'config'],
      ['.aws/credentials', 'credentials'],
      ['.kube/config', 'config'],
      ['.docker/config.json', 'config.json'],
      ['.config/gcloud/application_default_credentials.json', 'application_default_credentials.json'],
    ])('refuses %s as an attachment by where it is on this computer, and keeps nothing of the upload', async (relative, name) => {
      const source = path.join(dataDir, 'home', relative);
      await fs.mkdir(path.dirname(source), { recursive: true });
      await fs.writeFile(source, 'secret');
      await expect(host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source, name }] }, server))
        .rejects.toMatchObject({ code: 'excluded' });
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
      expect(records.list('upload', server.serverId)).toEqual([]);
    });

    it('refuses a private key sent under another name, and a file sent under the name of a key', async () => {
      const key = path.join(dataDir, 'downloads', 'id_ed25519');
      await fs.mkdir(path.dirname(key), { recursive: true });
      await fs.writeFile(key, 'secret');
      const notes = path.join(dataDir, 'notes.txt');
      await fs.writeFile(notes, 'notes');
      for (const attachment of [{ source: key, name: 'notes.txt' }, { source: notes, name: 'id_rsa' }]) {
        await expect(host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source: notes, name: 'first.txt' }, attachment] }, server))
          .rejects.toMatchObject({ code: 'excluded' });
      }
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
      expect(records.list('upload', server.serverId)).toEqual([]);
    });

    it.skipIf(process.platform === 'win32')('follows a link among the folders of the path and judges where it leads, and refuses a link as the file itself', async () => {
      const real = path.join(dataDir, 'real');
      await fs.mkdir(real);
      await fs.writeFile(path.join(real, 'data.txt'), 'data');
      await fs.symlink(real, path.join(dataDir, 'alias'));
      const prepared = await host.dispatch('upload.prepare', { root: null, task: TASK,
        attachments: [{ source: path.join(dataDir, 'alias', 'data.txt'), name: 'data.txt' }] }, server);
      expect(prepared.attachments.files.map((file: { path: string }) => file.path)).toEqual(['.abu-attachments/data.txt']);
      await host.dispatch('upload.forget', { clientRequestId: prepared.clientRequestId }, server);

      const ssh = path.join(dataDir, 'home', '.ssh');
      await fs.mkdir(ssh, { recursive: true });
      await fs.writeFile(path.join(ssh, 'config'), 'secret');
      await fs.symlink(ssh, path.join(dataDir, 'shortcut'));
      await expect(host.dispatch('upload.prepare', { root: null, task: TASK,
        attachments: [{ source: path.join(dataDir, 'shortcut', 'config'), name: 'config' }] }, server))
        .rejects.toMatchObject({ code: 'excluded' });

      await fs.symlink(path.join(real, 'data.txt'), path.join(dataDir, 'direct-link.txt'));
      await expect(host.dispatch('upload.prepare', { root: null, task: TASK,
        attachments: [{ source: path.join(dataDir, 'direct-link.txt'), name: 'x.txt' }] }, server))
        .rejects.toMatchObject({ code: 'invalid' });
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
      expect(records.list('upload', server.serverId)).toEqual([]);
    });

    it('copies the attachment from the file it checked, with its executable bit', async () => {
      const tool = path.join(dataDir, 'tool.sh');
      await fs.writeFile(tool, '#!/bin/sh\n');
      await fs.chmod(tool, 0o755);
      const prepared = await host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source: tool, name: 'tool.sh' }] }, server);
      expect(prepared.attachments.files).toMatchObject([{ path: '.abu-attachments/tool.sh', size: 10, executable: process.platform !== 'win32' }]);
      expect(await fs.readFile(path.join(stage(prepared.clientRequestId), '.abu-attachments', 'tool.sh'), 'utf8')).toBe('#!/bin/sh\n');
    });

    it.skipIf(process.platform === 'win32')('refuses a source file with another hard link: the other name may be anywhere', async () => {
      const photo = path.join(dataDir, 'photo.png');
      await fs.writeFile(photo, 'png');
      await fs.link(photo, path.join(dataDir, 'other.png'));
      await expect(host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source: photo, name: 'photo.png' }] }, server))
        .rejects.toMatchObject({ code: 'excluded' });
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
    });

    it.skipIf(process.platform !== 'darwin')('judges a file by the name the disk keeps, when the window spells it with a letter the disk folds', async () => {
      const key = path.join(dataDir, 'keys', 'id_rsa');
      await fs.mkdir(path.dirname(key));
      await fs.writeFile(key, 'secret');
      // APFS finds id_rsa under the spelling with ſ (U+017F); lower case and NFC keep the ſ.
      const folded = path.join(dataDir, 'keys', 'id_rſa');
      expect((await fs.stat(folded)).ino).toBe((await fs.stat(key)).ino);
      await expect(host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source: folded, name: 'notes.txt' }] }, server))
        .rejects.toMatchObject({ code: 'excluded' });
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
      await expect(host.dispatch('file.describe', { path: folded }, server)).rejects.toMatchObject({ code: 'excluded' });
    });

    it.skipIf(process.platform === 'win32')('refuses a file whose folder became a link to another place while it was opened', async () => {
      const notes = path.join(dataDir, 'docs', 'notes.txt');
      await fs.mkdir(path.dirname(notes));
      await fs.writeFile(notes, 'notes');
      const elsewhere = path.join(dataDir, '.ssh');
      // The same file, under a folder the rules leave out, once docs is a link to it.
      const original = fsModule.open;
      const swap = vi.spyOn(fsModule, 'open').mockImplementation(async (...args: Parameters<typeof fsModule.open>) => {
        if (args[0] === notes) {
          await fs.rename(path.dirname(notes), elsewhere);
          await fs.symlink(elsewhere, path.dirname(notes));
        }
        return original(...args);
      });
      try {
        await expect(host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source: notes, name: 'notes.txt' }] }, server))
          .rejects.toMatchObject({ code: 'sourceChanged' });
      } finally {
        swap.mockRestore();
      }
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
    });

    it('copies every byte of the attachment when the disk takes a chunk in two writes', async () => {
      const photo = path.join(dataDir, 'photo.png');
      const bytes = Buffer.alloc(300 * 1024);
      for (let index = 0; index < bytes.length; index++) bytes[index] = index % 251;
      await fs.writeFile(photo, bytes);
      const probe = await fs.open(photo, 'r');
      const prototype = Object.getPrototypeOf(probe) as { write: (...args: unknown[]) => Promise<{ bytesWritten: number }> };
      await probe.close();
      const original = prototype.write;
      // Every write takes at most 1000 bytes and reports how many it took.
      const short = vi.spyOn(prototype, 'write').mockImplementation(function (this: unknown, ...args: unknown[]) {
        const [buffer, offset, length, ...rest] = args;
        return original.call(this, buffer, offset, typeof length === 'number' ? Math.min(length, 1000) : length, ...rest);
      });
      let prepared: { clientRequestId: string };
      try {
        prepared = await host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source: photo, name: 'photo.png' }] }, server);
      } finally {
        short.mockRestore();
      }
      expect((await fs.readFile(path.join(stage(prepared.clientRequestId), '.abu-attachments', 'photo.png'))).equals(bytes)).toBe(true);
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

    it('refuses two attachment names some computer holds as one file, and a folder that holds another spelling of an attachment', async () => {
      const photo = path.join(dataDir, 'photo.png');
      await fs.writeFile(photo, 'png');
      await expect(host.dispatch('upload.prepare', { root: null, task: TASK,
        attachments: [{ source: photo, name: 'Café.png' }, { source: photo, name: 'CAFÉ.png' }] }, server))
        .rejects.toMatchObject({ code: 'invalid' });
      const root = path.join(dataDir, 'folder');
      await fs.mkdir(path.join(root, '.abu-attachments'), { recursive: true });
      await fs.writeFile(path.join(root, '.abu-attachments', 'PHOTO.png'), 'old');
      await expect(host.dispatch('upload.prepare', { root, task: TASK, attachments: [{ source: photo, name: 'photo.png' }] }, server))
        .rejects.toMatchObject({ code: 'invalid' });
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
      expect(records.list('upload', server.serverId)).toEqual([]);
    });

    it('refuses an attachment named like a temporary file of the app, which a scan leaves out', async () => {
      const photo = path.join(dataDir, 'photo.png');
      await fs.writeFile(photo, 'png');
      await expect(host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source: photo, name: '.abu-cloud-save.photo.png' }] }, server))
        .rejects.toMatchObject({ code: 'invalid' });
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
      expect(records.list('upload', server.serverId)).toEqual([]);
    });

    it('registers no folder for a task that sent only attachments, and removes their copy once the task exists', async () => {
      const photo = path.join(dataDir, 'photo.png');
      await fs.writeFile(photo, 'png');
      const prepared = await host.dispatch('upload.prepare', { root: null, task: TASK, attachments: [{ source: photo, name: 'photo.png' }] }, server);
      await host.dispatch('upload.created', { clientRequestId: prepared.clientRequestId, conversationId: 'c-1' }, server);
      expect(records.folder(server.serverId, 'c-1')).toBeNull();
      await expect(fs.access(stage(prepared.clientRequestId))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(records.list('upload', server.serverId)).toEqual([]);
    });

    it('stages follow-up attachments under .abu-attachments/<group>/ and keeps the target conversation id on the record', async () => {
      const photo = path.join(dataDir, 'photo.png');
      await fs.writeFile(photo, 'png');
      const group = '00000000-0000-4000-8000-000000000401';
      const prepared = await host.dispatch('upload.prepare', {
        root: null,
        task: TASK,
        attachments: [{ source: photo, name: 'photo.png' }],
        attachmentGroup: group,
        attachmentConversationId: 'cloud-conv-1',
      }, server);

      expect(prepared.scan).toBeNull();
      expect(prepared.attachmentConversationId).toBe('cloud-conv-1');
      expect(prepared.attachments).toMatchObject({
        root: stage(prepared.clientRequestId),
        totalBytes: 3,
        files: [{ path: `.abu-attachments/${group}/photo.png`, size: 3 }],
      });
      expect(await fs.readFile(path.join(stage(prepared.clientRequestId), '.abu-attachments', group, 'photo.png'), 'utf8')).toBe('png');
      await host.dispatch('upload.forget', { clientRequestId: prepared.clientRequestId }, server);
      await expect(fs.access(stage(prepared.clientRequestId))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it.each(['../escape', 'a/b', '', '.abu-cloud-save.tmp'])('refuses an invalid attachment group %j', async (attachmentGroup) => {
      const photo = path.join(dataDir, 'photo.png');
      await fs.writeFile(photo, 'png');
      await expect(host.dispatch('upload.prepare', {
        root: null, task: TASK, attachments: [{ source: photo, name: 'photo.png' }], attachmentGroup, attachmentConversationId: 'cloud-conv-1',
      }, server)).rejects.toMatchObject({ code: 'invalid' });
    });

    it('refuses a .key attachment rewritten into private key bytes after openSource and removes the staged copy', async () => {
      const keyFile = path.join(dataDir, 'secret.key');
      const zipHeader = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x0a, 0x0b, 0x0c, 0x0d]);
      const sameSizePrivateKey = Buffer.from('-----KEY');
      await fs.writeFile(keyFile, zipHeader);

      const originalOpen = fsModule.open;
      let swapped = false;
      const openSpy = vi.spyOn(fsModule, 'open').mockImplementation(async (...args: Parameters<typeof fsModule.open>) => {
        if (!swapped && typeof args[0] === 'string' && args[0].includes('cloud-attachments') && args[1] === 'wx') {
          swapped = true;
          await fs.writeFile(keyFile, sameSizePrivateKey);
        }
        return originalOpen(...args);
      });
      try {
        await expect(host.dispatch('upload.prepare', {
          root: null, task: TASK, attachments: [{ source: keyFile, name: 'deck.bin' }],
        }, server)).rejects.toMatchObject({ code: 'excluded' });
      } finally {
        openSpy.mockRestore();
      }
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
      expect(records.list('upload', server.serverId)).toEqual([]);

      // Rewriting to a longer private key after openSource also fails and removes the staged copy.
      await fs.writeFile(keyFile, zipHeader);
      const longerPrivateKey = Buffer.from('-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----\n');
      let swappedLong = false;
      const openSpyLong = vi.spyOn(fsModule, 'open').mockImplementation(async (...args: Parameters<typeof fsModule.open>) => {
        if (!swappedLong && typeof args[0] === 'string' && args[0].includes('cloud-attachments') && args[1] === 'wx') {
          swappedLong = true;
          await fs.writeFile(keyFile, longerPrivateKey);
        }
        return originalOpen(...args);
      });
      try {
        await expect(host.dispatch('upload.prepare', {
          root: null, task: TASK, attachments: [{ source: keyFile, name: 'deck.bin' }],
        }, server)).rejects.toThrow();
      } finally {
        openSpyLong.mockRestore();
      }
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
    });

    it('refuses file.describe when a .key file is rewritten into private key bytes or changes size before digesting', async () => {
      const keyFile = path.join(dataDir, 'tls.key');
      const zipHeader = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x00, 0x00]);
      const sameSizePrivateKey = Buffer.from('-----KEY');
      await fs.writeFile(keyFile, zipHeader);

      const probe = await fs.open(keyFile, 'r');
      const proto = Object.getPrototypeOf(probe) as {
        stat: (...args: unknown[]) => Promise<Awaited<ReturnType<typeof fs.stat>>>;
        read: (...args: unknown[]) => Promise<{ bytesRead: number }>;
      };
      await probe.close();

      // Same-size rewrite right after handle.stat() turns the read bytes into private key bytes.
      const originalStat = proto.stat;
      let rewroteSameSize = false;
      const statSpy = vi.spyOn(proto, 'stat').mockImplementation(async function (this: unknown, ...args: unknown[]) {
        const result = await originalStat.apply(this, args);
        if (!rewroteSameSize) {
          rewroteSameSize = true;
          await fs.writeFile(keyFile, sameSizePrivateKey);
        }
        return result;
      });
      try {
        await expect(host.dispatch('file.describe', { path: keyFile }, server)).rejects.toMatchObject({ code: 'excluded' });
      } finally {
        statSpy.mockRestore();
      }

      // Different-size rewrite to private key bytes right after handle.stat() fails on size mismatch or key head.
      await fs.writeFile(keyFile, zipHeader);
      const longerPrivateKey = Buffer.from('-----BEGIN PRIVATE KEY-----\nTLS_SECRET\n-----END PRIVATE KEY-----\n');
      let rewroteLonger = false;
      const statSpyLong = vi.spyOn(proto, 'stat').mockImplementation(async function (this: unknown, ...args: unknown[]) {
        const result = await originalStat.apply(this, args);
        if (!rewroteLonger) {
          rewroteLonger = true;
          await fs.writeFile(keyFile, longerPrivateKey);
        }
        return result;
      });
      try {
        await expect(host.dispatch('file.describe', { path: keyFile }, server)).rejects.toThrow();
      } finally {
        statSpyLong.mockRestore();
      }

      // Non-.key file whose size changes between handle.stat() and digesting fails on size mismatch.
      const plain = path.join(dataDir, 'report.txt');
      await fs.writeFile(plain, '12345678');
      let grewPlain = false;
      const plainStatSpy = vi.spyOn(proto, 'stat').mockImplementation(async function (this: unknown, ...args: unknown[]) {
        const result = await originalStat.apply(this, args);
        if (!grewPlain) {
          grewPlain = true;
          await fs.writeFile(plain, '1234567890123456');
        }
        return result;
      });
      try {
        await expect(host.dispatch('file.describe', { path: plain }, server)).rejects.toMatchObject({ code: 'sourceChanged' });
      } finally {
        plainStatSpy.mockRestore();
      }
    });

    it('throws immediately when copyAttachment receives bytesWritten <= 0 and cleans up staging', async () => {
      const photo = path.join(dataDir, 'photo.png');
      await fs.writeFile(photo, Buffer.alloc(1024, 0x42));
      const probe = await fs.open(photo, 'r');
      const prototype = Object.getPrototypeOf(probe) as { write: (...args: unknown[]) => Promise<{ bytesWritten: number }> };
      await probe.close();

      let calls = 0;
      const writeSpy = vi.spyOn(prototype, 'write').mockImplementation(async () => {
        calls += 1;
        if (calls >= 50) throw Object.assign(new Error('Infinite loop guard'), { code: 'LOOP_GUARD' });
        return { bytesWritten: 0 };
      });
      try {
        await expect(host.dispatch('upload.prepare', {
          root: null, task: TASK, attachments: [{ source: photo, name: 'photo.png' }],
        }, server)).rejects.not.toMatchObject({ code: 'LOOP_GUARD' });
        expect(calls).toBe(1);
      } finally {
        writeSpy.mockRestore();
      }
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
      expect(records.list('upload', server.serverId)).toEqual([]);
    });

    it('throws and deletes the staged copy when the source file changes size mid-copy', async () => {
      const doc = path.join(dataDir, 'doc.bin');
      await fs.writeFile(doc, Buffer.concat([Buffer.alloc(256 * 1024, 0x41), Buffer.alloc(256 * 1024, 0x42)]));
      const probe = await fs.open(doc, 'r');
      const prototype = Object.getPrototypeOf(probe) as { write: (...args: unknown[]) => Promise<{ bytesWritten: number }> };
      await probe.close();
      const originalWrite = prototype.write;

      let truncated = false;
      const writeSpy = vi.spyOn(prototype, 'write').mockImplementation(async function (this: unknown, ...args: unknown[]) {
        const res = await originalWrite.apply(this, args);
        if (!truncated) {
          truncated = true;
          await fs.truncate(doc, 100);
        }
        return res;
      });
      try {
        await expect(host.dispatch('upload.prepare', {
          root: null, task: TASK, attachments: [{ source: doc, name: 'doc.bin' }],
        }, server)).rejects.toMatchObject({ code: 'sourceChanged' });
      } finally {
        writeSpy.mockRestore();
      }
      expect(await fs.readdir(path.join(dataDir, 'app', 'cloud-attachments'))).toEqual([]);
      expect(records.list('upload', server.serverId)).toEqual([]);
    });

    it.skipIf(process.platform === 'win32')('creates the attachment staging directory with 0o700 and strips group/other bits from staged files', async () => {
      const photo = path.join(dataDir, 'photo.png');
      await fs.writeFile(photo, 'sensitive-photo-bytes');
      await fs.chmod(photo, 0o777);

      const prepared = await host.dispatch('upload.prepare', {
        root: null, task: TASK, attachments: [{ source: photo, name: 'photo.png' }],
      }, server);
      const stageRoot = path.join(dataDir, 'app', 'cloud-attachments', prepared.clientRequestId);
      const stagedDir = path.join(stageRoot, '.abu-attachments');
      const stagedFile = path.join(stagedDir, 'photo.png');
      expect((await fs.lstat(stageRoot)).mode & 0o777).toBe(0o700);
      expect((await fs.lstat(stagedDir)).mode & 0o777).toBe(0o700);
      expect((await fs.lstat(stagedFile)).mode & 0o777).toBe(0o700);
    });

    it('covers every sensitive home path from pathSafety in upload.prepare exclusion rules', async () => {
      for (const sensitivePath of [...SENSITIVE_HOME_PATHS, ...WINDOWS_SENSITIVE_HOME_PATHS]) {
        expect(isExcludedFromUpload(`home/${sensitivePath}`, { kind: 'file' }), sensitivePath).toBe(true);
      }
      const awsCreds = path.join(dataDir, '.aws', 'credentials');
      await fs.mkdir(path.dirname(awsCreds), { recursive: true });
      await fs.writeFile(awsCreds, 'aws_secret_access_key=test');
      await expect(host.dispatch('upload.prepare', {
        root: null, task: TASK, attachments: [{ source: awsCreds, name: 'notes.txt' }],
      }, server)).rejects.toMatchObject({ code: 'excluded' });
    });
  });

  it('names the cloud copies 「（云端）」, then 「（云端 2）」, 「（云端 3）」', () => {
    expect(asideName('report.docx', 1)).toBe('report（云端）.docx');
    expect(asideName('report.docx', 2)).toBe('report（云端 2）.docx');
    expect(asideName('Makefile', 3)).toBe('Makefile（云端 3）');
  });
});
