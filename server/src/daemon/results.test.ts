import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_EXCLUDED_NAME_BYTES, methods, RpcErrorCode } from '@abu/protocol';
import { TransferRegistry, TRANSFER_TTL_MS } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import { createResults, heldEntries, MAX_PENDING_DOWNLOADS, openInFolder, readInFolder, shownName } from './results';
import { bulkDownload, memoryBulk } from './testing/fileServer';
import { createTurnRecords } from './turnRecords';
import { markWriteBackPending, workspaceDirectory } from './workspaces';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const NFC = 'Café.txt';
const NFD = NFC.normalize('NFD');
const REQUEST = '10000000-0000-4000-8000-000000000001';

/**
 * A cloud task whose folder came from `desktop-a`, with `base` as the uploaded manifest, after
 * its first run ended (results revision 1).
 */
function taskFolder(base: Record<string, string>) {
  const db = testStore();
  const id = 'weekly-report';
  db.store.db.prepare(`INSERT INTO conversations (id, title, location, origin_device_id, workspace_kind, workspace_id, status,
    created_at, updated_at) VALUES (?, 'Weekly report', 'cloud', 'desktop-a', 'upload', ?, 'finished', 1, 1)`).run(id, id);
  for (const [path, content] of Object.entries(base)) {
    db.store.db.prepare(`INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable)
      VALUES (?, ?, 'file', ?, ?, 1, 0)`).run(id, path, Buffer.byteLength(content), sha(content));
  }
  const root = workspaceDirectory(db.store.dataDir, 'upload', id);
  mkdirSync(root, { recursive: true });
  markWriteBackPending(db.store, id);
  const transfers = new TransferRegistry(db.clock);
  const pending = () => (db.store.db.prepare('SELECT write_back_pending FROM conversations WHERE id = ?').get(id) as { write_back_pending: number })
    .write_back_pending === 1;
  return { ...db, id, root, transfers, pending, results: createResults(db.store, transfers), dispose() {
    transfers.revoke('desktop-a');
    transfers.revoke('desktop-b');
    db.dispose();
  } };
}

describe('the files of a task for a computer without its folder', () => {
  it('lists what the runs changed as the folder holds it now, written back or not', async () => {
    const task = taskFolder({ 'plan.md': 'one', 'untouched.md': 'same' });
    try {
      writeFileSync(join(task.root, 'plan.md'), 'one');
      writeFileSync(join(task.root, 'untouched.md'), 'same');
      expect(await task.results.files(task.id)).toEqual({ files: [] });

      const records = createTurnRecords(task.store);
      await records.begin(task.id, 'run-1');
      for (const [path, text] of [['plan.md', 'two'], [NFD, 'sample'], ['draft.md', 'draft']]) {
        await records.capture(task.id, 'run-1', `/workspace/${path}`);
        writeFileSync(join(task.root, path), text);
      }
      await records.settle(task.id, 'run-1');
      rmSync(join(task.root, 'draft.md'));
      const listed = { files: [
        { path: NFC, size: 6, sha256: sha('sample'), executable: false },
        { path: 'plan.md', size: 3, sha256: sha('two'), executable: false },
      ] };
      expect(methods['results.files'].result.parse(await task.results.files(task.id))).toEqual(listed);

      task.results.applied('desktop-a', { conversationId: task.id, revision: 1, clientRequestId: REQUEST, applied: [
        { path: 'plan.md', outcome: 'written', newSha256: sha('two') }, { path: NFC, outcome: 'written', newSha256: sha('sample') },
      ] });
      expect(await task.results.files(task.id)).toEqual(listed);
    } finally {
      task.dispose();
    }
  });
});

describe('task results', () => {
  describe('names in another Unicode spelling', () => {
    it('keeps a base file when the excluded spelling uses final sigma', async () => {
      const task = taskFolder({ 'σ.txt': 'notes' });
      try {
        const original = join(task.dir.path, 'original');
        writeFileSync(original, 'notes');
        linkSync(original, join(task.root, 'ς.txt'));
        expect(await task.results.changes(task.id)).toEqual({ revision: 1, runIds: [], changes: [], excluded: [{ name: 'ς.txt', reason: 'hardLink' }] });
      } finally {
        task.dispose();
      }
    });

    it.skipIf(process.platform === 'win32')('excludes a link with an invalid protocol target and keeps the other changes', async () => {
      const task = taskFolder({ 'notes-link': 'old' });
      try {
        symlinkSync('C:notes', join(task.root, 'notes-link'));
        writeFileSync(join(task.root, 'report.txt'), 'report');
        const listing = methods['results.changes'].result.parse(await task.results.changes(task.id));
        expect(listing.changes.map((change) => change.path)).toEqual(['report.txt']);
        expect(listing.excluded).toEqual([{ name: 'notes-link', reason: 'linkOutside' }]);
      } finally {
        task.dispose();
      }
    });

    it('lists nothing for a file the task spells in NFD with the content the computer sent in NFC', async () => {
      const task = taskFolder({ [NFC]: 'sample' });
      try {
        writeFileSync(join(task.root, NFD), 'sample');
        expect(await task.results.changes(task.id)).toEqual({ revision: 1, runIds: [], changes: [], excluded: [] });
      } finally {
        task.dispose();
      }
    });

    it('lists a changed file the task spells in NFD as modified under its NFC name, and serves and records it by that name', async () => {
      const task = taskFolder({ [NFC]: 'sample' });
      try {
        writeFileSync(join(task.root, NFD), 'changed');
        expect(await task.results.changes(task.id)).toEqual({
          revision: 1, runIds: [],
          changes: [{ path: NFC, kind: 'modified', baseSha256: sha('sample'), newSha256: sha('changed'), size: 7, executable: false }],
          excluded: [],
        });
        await expect(task.results.get('desktop-a', task.id, NFC)).resolves.toMatchObject({ kind: 'download', offset: 0, revision: 1 });
        task.results.applied('desktop-a', { conversationId: task.id, revision: 1, clientRequestId: REQUEST,
          applied: [{ path: NFC, outcome: 'written', newSha256: sha('changed') }] });
        expect(await task.results.changes(task.id)).toEqual({ revision: 1, runIds: [], changes: [], excluded: [] });
      } finally {
        task.dispose();
      }
    });

    it.skipIf(process.platform === 'win32')('holds back a hard link, a link out of the folder and a named pipe, and does not list them as deleted', async () => {
      const task = taskFolder({ 'linked.txt': 'secret', 'out.txt': 'x', 'pipe': 'y' });
      try {
        writeFileSync(join(task.dir.path, 'outside.txt'), 'secret');
        linkSync(join(task.dir.path, 'outside.txt'), join(task.root, 'linked.txt'));
        symlinkSync('../../outside.txt', join(task.root, 'out.txt'));
        execFileSync('mkfifo', [join(task.root, 'pipe')]);
        expect(await task.results.changes(task.id)).toEqual({ revision: 1, runIds: [], changes: [], excluded: [
          { name: 'linked.txt', reason: 'hardLink' }, { name: 'out.txt', reason: 'linkOutside' }, { name: 'pipe', reason: 'special' },
        ] });
        await expect(task.results.get('desktop-a', task.id, 'linked.txt')).rejects.toThrow('linked.txt is not a file');
      } finally {
        task.dispose();
      }
    });

    it.skipIf(process.platform === 'win32')('holds back a link whose target goes through another link of the folder', async () => {
      const task = taskFolder({});
      try {
        mkdirSync(join(task.root, 'docs'));
        writeFileSync(join(task.root, 'docs', 'notes.md'), 'notes');
        // Each target stays inside when read alone; `q` reaches the folder's parent through `p`.
        symlinkSync('.', join(task.root, 'p'));
        symlinkSync('p/..', join(task.root, 'q'));
        symlinkSync('docs/../p/../..', join(task.root, 'r'));
        symlinkSync('docs/notes.md', join(task.root, 'notes'));
        symlinkSync('p', join(task.root, 'same'));
        const listed = await task.results.changes(task.id);
        expect(listed.excluded).toEqual([{ name: 'q', reason: 'linkOutside' }, { name: 'r', reason: 'linkOutside' }]);
        expect(listed.changes.map((change) => change.path).sort()).toEqual(['docs/notes.md', 'notes', 'p', 'same']);
      } finally {
        task.dispose();
      }
    });

    it.skipIf(process.platform === 'win32')('holds back a link whose target names another link of the folder in another case or Unicode form', async () => {
      const task = taskFolder({});
      try {
        mkdirSync(join(task.root, 'café'));
        // A computer whose disk ignores case and Unicode form takes `P` for `p` and `CAFÉ` for `café`.
        symlinkSync('.', join(task.root, 'p'));
        symlinkSync('P/..', join(task.root, 'q'));
        symlinkSync('.', join(task.root, 'café', 'here'));
        symlinkSync('CAFÉ/HERE/../..', join(task.root, 'r'));
        const listed = await task.results.changes(task.id);
        expect(listed.excluded).toEqual([{ name: 'q', reason: 'linkOutside' }, { name: 'r', reason: 'linkOutside' }]);
        expect(listed.changes.map((change) => change.path).sort()).toEqual(['café/here', 'p']);
      } finally {
        task.dispose();
      }
    });

    it('holds back names a computer cannot hold, with what is below them, and does not list their base files as deleted', async () => {
      const task = taskFolder({ 'CON.txt': 'x', 'AUX/notes.txt': 'y', 'kept.txt': 'z' });
      try {
        writeFileSync(join(task.root, 'CON.txt'), 'changed');
        mkdirSync(join(task.root, 'AUX'));
        writeFileSync(join(task.root, 'AUX', 'notes.txt'), 'changed');
        writeFileSync(join(task.root, 'draft.'), 'new');
        writeFileSync(join(task.root, 'a:b.txt'), 'new');
        writeFileSync(join(task.root, 'kept.txt'), 'z');
        const listed = await task.results.changes(task.id);
        expect(listed).toEqual({ revision: 1, runIds: [], changes: [], excluded: [
          { name: 'AUX', reason: 'unportableName' }, { name: 'CON.txt', reason: 'unportableName' },
          { name: 'a:b.txt', reason: 'unportableName' }, { name: 'draft.', reason: 'unportableName' },
        ] });
        // What the computer receives passes the protocol's check, though no computer can write these names.
        expect(methods['results.changes'].result.parse(listed)).toEqual(listed);
        await expect(task.results.get('desktop-a', task.id, 'CON.txt')).rejects.toThrow('CON.txt is not a name every computer can hold');
      } finally {
        task.dispose();
      }
    });

    // A path this long fits only on a disk whose paths may pass 1024 bytes (Linux, where tasks run).
    it('shows a held-back path longer than the protocol takes cut short', () => {
      const held = [...['报', '告', '书', '稿', '表'].map((character) => character.repeat(80)), 'x:y.txt'].join('/');
      const name = shownName(held);
      expect(Buffer.byteLength(held)).toBeGreaterThan(MAX_EXCLUDED_NAME_BYTES);
      expect(Buffer.byteLength(name)).toBeLessThanOrEqual(MAX_EXCLUDED_NAME_BYTES);
      expect(name.endsWith('…') && held.startsWith(name.slice(0, -1))).toBe(true);
      expect(Buffer.byteLength(shownName(held.slice(0, -1)))).toBeGreaterThan(MAX_EXCLUDED_NAME_BYTES - 6);
      expect(shownName('a:b.txt')).toBe('a:b.txt');
      expect(methods['results.changes'].result.parse({ revision: 1, changes: [], excluded: [{ name, reason: 'unportableName' }] }))
        .toEqual({ revision: 1, changes: [], excluded: [{ name, reason: 'unportableName' }] });
    });

    it('does not list a base file as deleted when the name held back above it differs only in case', async () => {
      const task = taskFolder({ 'AUX/notes.txt': 'y' });
      try {
        mkdirSync(join(task.root, 'aux'));
        writeFileSync(join(task.root, 'aux', 'notes.txt'), 'y');
        expect(await task.results.changes(task.id)).toEqual({ revision: 1, runIds: [], changes: [], excluded: [{ name: 'aux', reason: 'unportableName' }] });
      } finally {
        task.dispose();
      }
    });

    // Only a disk that compares names with their case (Linux, where tasks run) holds both at once.
    it.runIf(process.platform === 'linux')('holds back two names that differ only in case, and does not list the base file as deleted', async () => {
      const task = taskFolder({ 'Report.txt': 'sample' });
      try {
        writeFileSync(join(task.root, 'Report.txt'), 'one');
        writeFileSync(join(task.root, 'report.txt'), 'two');
        expect(await task.results.changes(task.id)).toEqual({ revision: 1, runIds: [], changes: [], excluded: [
          { name: 'Report.txt', reason: 'nameConflict' }, { name: 'report.txt', reason: 'nameConflict' },
        ] });
      } finally {
        task.dispose();
      }
    });

    // Only a disk that compares names byte for byte (Linux, where tasks run) holds both spellings at once.
    it.runIf(process.platform === 'linux')('holds back two names that are one name in NFC, and does not list the base file as deleted', async () => {
      const task = taskFolder({ [NFC]: 'sample' });
      try {
        writeFileSync(join(task.root, NFC), 'one');
        writeFileSync(join(task.root, NFD), 'two');
        expect(await task.results.changes(task.id)).toEqual({ revision: 1, runIds: [], changes: [], excluded: [{ name: NFC, reason: 'nameConflict' }] });
      } finally {
        task.dispose();
      }
    });
  });

  describe('receipts of a write-back', () => {
    it('takes a receipt only from the computer the task came from', async () => {
      const task = taskFolder({ 'notes.txt': 'notes' });
      try {
        writeFileSync(join(task.root, 'notes.txt'), 'cloud');
        expect(() => task.results.applied('desktop-b', { conversationId: task.id, revision: 1, clientRequestId: REQUEST,
          applied: [{ path: 'notes.txt', outcome: 'written', newSha256: sha('cloud') }] })).toThrow(expect.objectContaining({ code: RpcErrorCode.invalidParams }));
        expect(task.pending()).toBe(true);
        expect((await task.results.changes(task.id)).changes).toMatchObject([{ path: 'notes.txt', kind: 'modified' }]);
      } finally {
        task.dispose();
      }
    });

    it('answers a receipt for an earlier list of results as handled and keeps the newer results pending', async () => {
      const task = taskFolder({ 'notes.txt': 'notes' });
      try {
        writeFileSync(join(task.root, 'notes.txt'), 'cloud');
        const listed = await task.results.changes(task.id);
        // A later run of the conversation ended while the computer wrote the first list back.
        writeFileSync(join(task.root, 'notes.txt'), 'cloud again');
        markWriteBackPending(task.store, task.id);

        expect(task.results.applied('desktop-a', { conversationId: task.id, revision: listed.revision, clientRequestId: REQUEST,
          applied: [{ path: 'notes.txt', outcome: 'written', newSha256: sha('cloud') }] })).toEqual({ ok: true });
        expect(task.pending()).toBe(true);
        expect(await task.results.changes(task.id)).toEqual({ revision: 2, runIds: [], excluded: [], changes: [
          { path: 'notes.txt', kind: 'modified', baseSha256: sha('notes'), newSha256: sha('cloud again'), size: 11, executable: false },
        ] });

        task.results.applied('desktop-a', { conversationId: task.id, revision: 2, clientRequestId: '10000000-0000-4000-8000-000000000002',
          applied: [{ path: 'notes.txt', outcome: 'written', newSha256: sha('cloud again') }] });
        expect(task.pending()).toBe(false);
        expect(await task.results.changes(task.id)).toEqual({ revision: 2, runIds: [], changes: [], excluded: [] });
      } finally {
        task.dispose();
      }
    });

    it('names the runs whose results have not been written back', async () => {
      const task = taskFolder({ 'notes.txt': 'notes' });
      const add = (id: string, endedAt: number | null, compaction: string | null = null) => task.store.db
        .prepare("INSERT INTO runs (id, conversation_id, source, state, ended_at, compaction) VALUES (?, ?, 'user', ?, ?, ?)")
        .run(id, task.id, endedAt === null ? 'running' : 'finished', endedAt, compaction);
      const receive = (clientRequestId: string) => task.results.applied('desktop-a', { conversationId: task.id, revision: 1, clientRequestId, applied: [] });
      try {
        add('run-1', 1);
        add('compacted', 2, 'done');
        add('run-2', 3);
        add('run-3', null);
        expect(await task.results.changes(task.id)).toMatchObject({ runId: 'run-2', runIds: ['run-1', 'run-2'] });

        receive(REQUEST);
        expect(await task.results.changes(task.id)).toMatchObject({ runId: 'run-2', runIds: [] });

        task.store.db.prepare("UPDATE runs SET state = 'finished', ended_at = 4 WHERE id = 'run-3'").run();
        expect(await task.results.changes(task.id)).toMatchObject({ runId: 'run-3', runIds: ['run-3'] });
      } finally {
        task.dispose();
      }
    });
  });

  describe('a folder on the way turned into a link out of the task folder', () => {
    /** The files this process has open. */
    const openFiles = () => readdirSync('/dev/fd').length;

    it.skipIf(process.platform === 'win32')('reads no folder and no file through it', async () => {
      const task = taskFolder({});
      try {
        const outside = join(task.store.dataDir, 'outside');
        mkdirSync(outside);
        writeFileSync(join(outside, 'secret.txt'), 'secret');
        symlinkSync(outside, join(task.root, 'reports'));
        expect(() => heldEntries(task.root, ['reports'])).toThrow('reports is not inside a folder');
        await expect(readInFolder(task.root, ['reports'], 'secret.txt', 'reports/secret.txt')).rejects.toThrow('reports is not inside a folder');
        // Listed as a link out of the folder; nothing below it is read.
        expect(await task.results.changes(task.id)).toEqual({ revision: 1, runIds: [], changes: [], excluded: [{ name: 'reports', reason: 'linkOutside' }] });
      } finally {
        task.dispose();
      }
    });

    it.skipIf(process.platform === 'win32')('closes the file it opened through it', async () => {
      const task = taskFolder({});
      try {
        const outside = join(task.store.dataDir, 'outside');
        mkdirSync(outside);
        writeFileSync(join(outside, 'secret.txt'), 'secret');
        symlinkSync(outside, join(task.root, 'reports'));
        const before = openFiles();
        await expect(openInFolder(task.root, ['reports'], 'secret.txt', 'reports/secret.txt')).rejects.toThrow('reports is not inside a folder');
        await expect(task.results.get('desktop-a', task.id, 'reports/secret.txt')).rejects.toThrow();
        // Files closed meanwhile elsewhere in the process may lower the count; none opened here stays open.
        expect(openFiles()).toBeLessThanOrEqual(before);
        expect(task.transfers.pendingFileDownloads('desktop-a')).toBe(0);
      } finally {
        task.dispose();
      }
    });
  });

  describe('downloads', () => {
    it('reserves the last download before opening the file', async () => {
      const task = taskFolder({});
      try {
        writeFileSync(join(task.root, 'report.txt'), 'report');
        for (let index = 1; index < MAX_PENDING_DOWNLOADS; index++) await task.results.get('desktop-a', task.id, 'report.txt');
        const get = () => task.results.get('desktop-a', task.id, 'report.txt');
        const results = await Promise.allSettled([get(), get()]);
        expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(task.transfers.pendingFileDownloads('desktop-a')).toBe(MAX_PENDING_DOWNLOADS);
      } finally {
        task.dispose();
      }
    });

    it('lets only one connection read a registered result', async () => {
      const task = taskFolder({});
      const first = memoryBulk(task.transfers, 'desktop-a');
      const second = memoryBulk(task.transfers, 'desktop-a');
      try {
        writeFileSync(join(task.root, 'report.txt'), 'report');
        const offer = await task.results.get('desktop-a', task.id, 'report.txt');
        const reads = await Promise.allSettled([bulkDownload(first, offer), bulkDownload(second, offer)]);
        expect(reads.map((read) => read.status).sort()).toEqual(['fulfilled', 'rejected']);
      } finally {
        await first.close();
        await second.close();
        task.dispose();
      }
    });

    it('returns the digest and size of the registered file', async () => {
      const task = taskFolder({});
      try {
        writeFileSync(join(task.root, 'report.txt'), 'report');
        expect(await task.results.get('desktop-a', task.id, 'report.txt')).toMatchObject({ sha256: sha('report'), size: 6 });
      } finally {
        task.dispose();
      }
    });

    it('serves a result as it was when the computer asked, without copying it on the server', async () => {
      const task = taskFolder({});
      const bulk = memoryBulk(task.transfers, 'desktop-a');
      try {
        writeFileSync(join(task.root, 'report.txt'), 'first');
        const offer = await task.results.get('desktop-a', task.id, 'report.txt');
        // The task writes a new version in its place after the offer.
        writeFileSync(join(task.root, 'next.txt'), 'second');
        renameSync(join(task.root, 'next.txt'), join(task.root, 'report.txt'));
        expect(Buffer.from(await bulkDownload(bulk, offer)).toString()).toBe('first');
        expect(existsSync(join(task.store.dataDir, 'staging'))).toBe(false);
        // An offer is read once; a computer that resumes asks again and reads from its offset.
        await expect(bulkDownload(bulk, { ...offer, offset: 2 })).rejects.toThrow('closed');
        expect(await bulk.closed()).toEqual({ code: 1, reason: 'unknown transfer' });
        const again = memoryBulk(task.transfers, 'desktop-a');
        try {
          const next = await task.results.get('desktop-a', task.id, 'report.txt');
          expect(Buffer.from(await bulkDownload(again, { ...next, offset: 2 })).toString()).toBe('cond');
        } finally {
          await again.close();
        }
      } finally {
        await bulk.close();
        task.dispose();
      }
    });

    it('stops a download as changed when the file was written over in place after the offer', async () => {
      const task = taskFolder({});
      const bulk = memoryBulk(task.transfers, 'desktop-a');
      try {
        writeFileSync(join(task.root, 'report.txt'), 'first');
        const offer = await task.results.get('desktop-a', task.id, 'report.txt');
        // Same file, same length, other bytes.
        writeFileSync(join(task.root, 'report.txt'), 'fresh');
        await expect(bulkDownload(bulk, offer)).rejects.toThrow('closed');
        expect(await bulk.closed()).toEqual({ code: 1, reason: 'changed' });
        expect(task.transfers.pendingFileDownloads('desktop-a')).toBe(0);
      } finally {
        await bulk.close();
        task.dispose();
      }
    });

    it('sends no more than the size offered, and stops as changed when the file shrank', async () => {
      const task = taskFolder({});
      const offered = async (later: string) => {
        writeFileSync(join(task.root, 'report.txt'), 'first');
        const offer = await task.results.get('desktop-a', task.id, 'report.txt');
        writeFileSync(join(task.root, 'report.txt'), later);
        return offer;
      };
      try {
        const grown = memoryBulk(task.transfers, 'desktop-a');
        try {
          // Bytes added after the offer are not sent: what is sent is the file offered.
          expect(Buffer.from(await bulkDownload(grown, await offered('first and more'))).toString()).toBe('first');
        } finally {
          await grown.close();
        }
        const shrunk = memoryBulk(task.transfers, 'desktop-a');
        try {
          await expect(bulkDownload(shrunk, await offered('fir'))).rejects.toThrow('closed');
          expect(await shrunk.closed()).toEqual({ code: 1, reason: 'changed' });
        } finally {
          await shrunk.close();
        }
      } finally {
        task.dispose();
      }
    });

    it('offers at most 64 downloads to one computer at a time', async () => {
      const task = taskFolder({});
      try {
        writeFileSync(join(task.root, 'report.txt'), 'report');
        for (let index = 0; index < MAX_PENDING_DOWNLOADS; index++) await task.results.get('desktop-a', task.id, 'report.txt');
        await expect(task.results.get('desktop-a', task.id, 'report.txt')).rejects.toThrow('Too many downloads are waiting');
        await expect(task.results.get('desktop-b', task.id, 'report.txt')).resolves.toMatchObject({ kind: 'download' });
        // Offers end after 10 minutes, and their files are closed.
        task.clock.advance(TRANSFER_TTL_MS + 1);
        await expect(task.results.get('desktop-a', task.id, 'report.txt')).resolves.toMatchObject({ kind: 'download' });
      } finally {
        task.dispose();
      }
    });

    it('frees the place of a download read to its end, so a computer may download more files one after another', async () => {
      const task = taskFolder({});
      const bulk = memoryBulk(task.transfers, 'desktop-a');
      try {
        writeFileSync(join(task.root, 'report.txt'), 'report');
        for (let index = 0; index <= MAX_PENDING_DOWNLOADS; index++) {
          const offer = await task.results.get('desktop-a', task.id, 'report.txt');
          expect(Buffer.from(await bulkDownload(bulk, offer)).toString()).toBe('report');
        }
        expect(task.transfers.pendingFileDownloads('desktop-a')).toBe(0);
      } finally {
        await bulk.close();
        task.dispose();
      }
    });

    it('frees the place of a download whose connection closed while it was read', async () => {
      const task = taskFolder({});
      const bulk = memoryBulk(task.transfers, 'desktop-a');
      try {
        writeFileSync(join(task.root, 'report.txt'), 'r'.repeat(4 * 1024 * 1024));
        const offer = await task.results.get('desktop-a', task.id, 'report.txt');
        const stream = await bulk.openStream();
        await stream.write(Buffer.from(JSON.stringify({ transferId: offer.transferId, kind: offer.kind, offset: 0 }) + '\n'));
        expect(await stream.read(1024)).not.toBeNull();
        await bulk.close();
        expect(task.transfers.pendingFileDownloads('desktop-a')).toBe(0);
      } finally {
        task.dispose();
      }
    });
  });
});
