import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createUploadRecords } from './uploadRecords.cjs';

const scratch = path.join(process.cwd(), '.agent', 'cloud-record-tests');
const SHA = 'a'.repeat(64);

function upload(serverId = 'server-1') {
  return {
    kind: 'upload', clientRequestId: randomUUID(), serverId,
    scan: { root: '/Users/me/Reports', identity: { device: '1', inode: '2' }, totalBytes: 5, excluded: [], files: [
      { path: 'notes.txt', localPath: 'notes.txt', kind: 'file', size: 5, sha256: SHA, mtime: 1, executable: false, chunks: [SHA] },
    ] },
    task: { message: 'Write the report', permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' } },
    commitRequestId: randomUUID(), createRequestId: randomUUID(), putRequestIds: {}, uploadId: null, confirmed: [], state: 'uploading',
  };
}

describe('cloud transfer records', () => {
  let dataDir: string;

  beforeEach(async () => {
    await fs.mkdir(scratch, { recursive: true });
    dataDir = await fs.mkdtemp(path.join(scratch, 'records-'));
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it('keeps every record across a restart, in WAL mode with full synchronization', () => {
    const records = createUploadRecords(dataDir);
    const first = upload();
    const other = upload('server-2');
    records.put(first);
    records.put(other);
    records.put({ ...first, confirmed: [SHA], uploadId: 'upload-1' });
    records.close();

    const reopened = createUploadRecords(dataDir);
    expect(reopened.list('upload', 'server-1')).toEqual([{ ...first, confirmed: [SHA], uploadId: 'upload-1' }]);
    expect(reopened.get('upload', other.clientRequestId)).toEqual(other);
    reopened.remove('upload', first.clientRequestId);
    expect(reopened.list('upload', 'server-1')).toEqual([]);
    reopened.close();

    const db = new DatabaseSync(path.join(dataDir, 'cloud-transfers.sqlite'));
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    db.close();
  });

  it('refuses a record that does not match its schema, when written and when read', () => {
    const records = createUploadRecords(dataDir);
    expect(() => records.put({ ...upload(), state: 'paid' })).toThrow();
    expect(() => records.put({ ...upload(), scan: { ...upload().scan, files: [{ path: 'a', kind: 'file' }] } })).toThrow();
    const kept = upload();
    records.put(kept);
    records.close();

    const db = new DatabaseSync(path.join(dataDir, 'cloud-transfers.sqlite'));
    db.prepare('UPDATE records SET body = ? WHERE client_request_id = ?').run(JSON.stringify({ ...kept, confirmed: 'all' }), kept.clientRequestId);
    db.close();
    const reopened = createUploadRecords(dataDir);
    expect(() => reopened.get('upload', kept.clientRequestId)).toThrow();
    reopened.close();
  });

  it('keeps the last measured upload speed of each server across a restart', () => {
    const records = createUploadRecords(dataDir);
    expect(records.speed('server-1')).toBeNull();
    records.saveSpeed('server-1', 1000);
    records.saveSpeed('server-1', 2500);
    records.saveSpeed('server-2', 70);
    expect(() => records.saveSpeed('server-1', 0)).toThrow();
    expect(() => records.saveSpeed('server-1', 1.5)).toThrow();
    records.close();

    const reopened = createUploadRecords(dataDir);
    expect(reopened.speed('server-1')).toBe(2500);
    expect(reopened.speed('server-2')).toBe(70);
    reopened.close();
  });

  it('refuses a database written by a newer version', () => {
    createUploadRecords(dataDir).close();
    const db = new DatabaseSync(path.join(dataDir, 'cloud-transfers.sqlite'));
    db.exec('PRAGMA user_version = 99');
    db.close();
    expect(() => createUploadRecords(dataDir)).toThrow('Unsupported cloud transfer database version');
  });
});
