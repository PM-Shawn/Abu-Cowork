import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TransferRegistry } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import { createResults } from './results';
import { workspaceDirectory } from './workspaces';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const NFC = 'Café.txt';
const NFD = NFC.normalize('NFD');

/** A finished cloud task whose folder came from `desktop-a`, with `base` as the uploaded manifest. */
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
  const transfers = new TransferRegistry(db.clock);
  return { ...db, id, root, transfers, results: createResults(db.store, transfers) };
}

describe('task results', () => {
  describe('names in another Unicode spelling', () => {
    it('lists nothing for a file the task spells in NFD with the content the computer sent in NFC', async () => {
      const task = taskFolder({ [NFC]: 'sample' });
      try {
        writeFileSync(join(task.root, NFD), 'sample');
        expect(await task.results.changes(task.id)).toEqual({ changes: [], excluded: [] });
      } finally {
        task.dispose();
      }
    });

    it('lists a changed file the task spells in NFD as modified under its NFC name, and serves and records it by that name', async () => {
      const task = taskFolder({ [NFC]: 'sample' });
      try {
        writeFileSync(join(task.root, NFD), 'changed');
        expect(await task.results.changes(task.id)).toEqual({
          changes: [{ path: NFC, kind: 'modified', baseSha256: sha('sample'), newSha256: sha('changed'), size: 7, executable: false }],
          excluded: [],
        });
        await expect(task.results.get('desktop-a', task.id, NFC)).resolves.toMatchObject({ kind: 'download', offset: 0 });
        task.results.applied({ conversationId: task.id, clientRequestId: '10000000-0000-4000-8000-000000000001',
          applied: [{ path: NFC, outcome: 'written', newSha256: sha('changed') }] });
        expect(await task.results.changes(task.id)).toEqual({ changes: [], excluded: [] });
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
        expect(await task.results.changes(task.id)).toEqual({ changes: [], excluded: [
          { path: 'linked.txt', reason: 'hardLink' }, { path: 'out.txt', reason: 'linkOutside' }, { path: 'pipe', reason: 'special' },
        ] });
        await expect(task.results.get('desktop-a', task.id, 'linked.txt')).rejects.toThrow('linked.txt is not a file');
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
        expect(await task.results.changes(task.id)).toEqual({ changes: [], excluded: [{ path: NFC, reason: 'nameConflict' }] });
      } finally {
        task.dispose();
      }
    });
  });
});
