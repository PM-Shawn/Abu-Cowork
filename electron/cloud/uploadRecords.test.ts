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

  it('checks the original create request independently of the current pairing', () => {
    const records = createUploadRecords(dataDir);
    const record = { ...upload(), creating: true };
    records.put(record);
    const target = { kind: 'createTask', serverId: record.serverId, requestId: record.createRequestId, uploadKey: record.clientRequestId };
    expect(records.pending('ops.get', target)).toEqual(record);
    expect(records.pending('ops.get', { ...target, serverId: 'another' })).toBeNull();
    expect(records.pending('ops.get', { ...target, requestId: 'another' })).toBeNull();
    records.close();
  });

  it('rejects a contradictory nested owner before storing any input or reopening an ended identity', () => {
    const owner = { serverId: 'B', deviceId: 'D', dataEpoch: 'E', conversationId: 'X' };
    const location = { ...owner, localConversationId: 'local' };
    const item = { id: 'P', text: 'Private P', timestamp: 1 };
    const records = createUploadRecords(dataDir);
    for (const field of Object.keys(owner)) {
      const inputs = [{ ...item, id: 'first' }, { ...item, cloudOrigin: { ...owner, [field]: 'A' } }];
      expect.soft(() => records.pending('inputs.save', { ...location, inputs })).toThrow();
    }
    expect.soft(() => records.pending('inputs.save', { ...location, inputs: [{ ...item, extra: true }] })).toThrow();
    const check = new DatabaseSync(path.join(dataDir, 'cloud-transfers.sqlite'));
    expect.soft(check.prepare('SELECT message_id FROM local_inputs').all()).toEqual([]);
    records.pending('inputs.save', { ...location, inputs: [{ ...item, cloudOrigin: owner }] });
    records.pending('inputs.decide', { ...location, messageId: 'P', decision: 'drop' });
    records.close();
    const reopened = createUploadRecords(dataDir);
    for (const field of Object.keys(owner)) {
      expect.soft(() => reopened.pending('inputs.save', { ...location, [field]: 'A', inputs: [item] })).toThrow('Input owner mismatch');
    }
    expect.soft(() => reopened.pending('ops.open', { ...location, serverId: 'A', messageId: 'P', requestId: 'P', kind: 'followUp',
      text: item.text, timestamp: 1, attachmentPaths: [], messageContent: item.text, task: upload().task, mayHaveRun: false })).toThrow();
    expect(check.prepare('SELECT server_id, state FROM local_inputs').all()).toEqual([{ server_id: 'B', state: 'ended' }]);
    check.close();
    reopened.close();
  });

  it('rejects an embedded input in follow-up display content before opening an operation', () => {
    const db = createUploadRecords(dataDir);
    const cloudOrigin = { serverId: 'A', deviceId: 'D', dataEpoch: 'E', conversationId: 'X' };
    expect(() => db.pending('ops.open', { ...cloudOrigin, localConversationId: 'local', serverId: 'B',
      requestId: 'P', messageId: 'P', kind: 'followUp', text: 'Private P', timestamp: 1, attachmentPaths: [],
      messageContent: [{ type: 'text', text: 'Private P', cloudOrigin }], task: upload().task, mayHaveRun: false })).toThrow();
    expect(db.pending('ops.list', {})).toEqual([]);
    db.close();
  });

  it('keeps the image edit of a follow-up across a restart and refuses one with unknown fields', () => {
    const place = { serverId: 'A', deviceId: 'D', dataEpoch: 'E', conversationId: 'X', localConversationId: 'local' };
    const imageEdit = {
      schemaVersion: 1, id: 'P', scope: 'local', conversationId: 'local', messageId: 'P',
      sourceArtifactId: 'image', sourceCaptureId: 'capture', sourceDigest: SHA, prompt: 'Make it green',
      comments: [], markup: [], region: [], backendId: 'images', capabilityVersion: '1',
      attachmentRefs: [{ kind: 'source', mimeType: 'image/png', width: 8, height: 8, byteLength: 1,
        fileRef: { originalPath: '/outputs/cloud-edits/P/image-edit-source.png', captureId: 'capture', contentDigest: SHA } }],
    };
    const input = { ...place, messageId: 'P', requestId: 'P', kind: 'followUp', text: 'Make it green', timestamp: 1,
      attachmentPaths: ['/outputs/cloud-edits/P/image-edit-source.png'], messageContent: 'Make it green', task: upload().task, mayHaveRun: false };
    const records = createUploadRecords(dataDir);
    expect(() => records.pending('ops.open', { ...input, imageEdit: { ...imageEdit, apiKey: 'secret' } })).toThrow();
    records.pending('ops.open', { ...input, imageEdit });
    records.close();
    const reopened = createUploadRecords(dataDir);
    expect(reopened.pending('ops.list', {})).toMatchObject([{ messageId: 'P', imageEdit }]);
    reopened.close();
  });

  it('does not bind an offline input when another send opens or a stop arrives', () => {
    const place = { serverId: 'A', deviceId: 'D', conversationId: 'X', localConversationId: 'local' };
    const input = { ...place, messageId: 'P', requestId: 'P', kind: 'followUp', text: 'P', timestamp: 1,
      attachmentPaths: [], messageContent: 'P', task: upload().task, mayHaveRun: false };
    const records = createUploadRecords(dataDir);
    records.pending('ops.open', input);
    records.pending('ops.open', { ...input, messageId: 'Q', requestId: 'Q', dataEpoch: 'E' });
    records.pending('inputs.save', { ...place, dataEpoch: 'E', inputs: [{ id: 'S', text: 'stopped', timestamp: 3 }] });
    records.close();
    const reopened = createUploadRecords(dataDir);
    expect(reopened.pending('ops.list', {})).toMatchObject([{ messageId: 'P', dataEpoch: undefined }, { messageId: 'Q', dataEpoch: 'E' }]);
    const line = { serverId: 'A', deviceId: 'D', conversationId: 'X', dataEpoch: 'E' };
    expect(() => reopened.pending('ops.advance', line)).toThrow();
    expect(() => reopened.pending('ops.advance', { ...line, connectionRevision: 2, listRevision: 1 })).toThrow();
    reopened.pending('inputs.save', { ...place, dataEpoch: '', handoffId: 'legacy', inputs: [{ id: 'L', text: 'L', timestamp: 1 }], saved: [] });
    expect.soft(reopened.pending('ops.list', {})).toMatchObject([{ messageId: 'P', dataEpoch: undefined }, { messageId: 'Q', dataEpoch: 'E' }]);
    reopened.pending('ops.advance', { ...line, connectionRevision: 2, listRevision: 2 });
    expect(reopened.pending('ops.list', {})).toMatchObject([{ messageId: 'P', dataEpoch: 'E' }, { messageId: 'Q', dataEpoch: 'E' }]);
    expect(reopened.pending('inputs.list', {})).toMatchObject([
      { record: { messageId: 'S' }, dataEpoch: 'E' }, { record: { messageId: 'L' }, dataEpoch: undefined },
    ]);
    reopened.close();
  });

  it('keeps each stopped identity until cancellation or execution even across restarts', () => {
    const line = { serverId: 'server', deviceId: 'device', dataEpoch: 'line', conversationId: 'cloud', localConversationId: 'local' };
    const other = { ...line, localConversationId: 'other-local', deviceId: 'other' };
    const inputs = [{ id: 'id', text: 'Body', timestamp: 4 }];
    const records = createUploadRecords(dataDir);
    records.pending('inputs.save', { ...line, inputs });
    records.pending('inputs.save', { ...other, inputs });
    expect(() => records.pending('inputs.save', { ...line, inputs: [{ ...inputs[0], text: 'Changed' }] })).toThrow('recordMismatch');
    records.close();
    const db = createUploadRecords(dataDir);
    expect(db.pending('inputs.list', {})).toHaveLength(2);
    const target = { ...line, messageId: 'id' };
    expect(db.pending('inputs.dispatch', { ...target, action: 'beginHere' })).toBe(true);
    expect(db.pending('inputs.dispatch', { ...target, action: 'beginHere' })).toBe(false);
    db.pending('inputs.dispatch', { ...target, action: 'finish' });
    db.pending('inputs.decide', { ...other, messageId: 'id', decision: 'drop' });
    db.close();
    const reopened = createUploadRecords(dataDir);
    reopened.pending('inputs.save', { ...line, inputs });
    reopened.pending('inputs.save', { ...other, inputs });
    expect(reopened.pending('inputs.list', {})).toEqual([]);
    reopened.close();
  });

  it('holds a running input for a new decision after an interrupted local dispatch', () => {
    const line = { serverId: 'server', deviceId: 'device', dataEpoch: 'line', conversationId: 'cloud', localConversationId: 'local' };
    const records = createUploadRecords(dataDir);
    records.pending('inputs.save', { ...line, inputs: [{ id: 'B', text: 'Body', timestamp: 1 }] });
    const start = { ...line, messageId: 'B', action: 'beginHere' };
    expect(records.pending('inputs.dispatch', start)).toBe(true);
    const inspect = new DatabaseSync(path.join(dataDir, 'cloud-transfers.sqlite'));
    const grants = () => inspect.prepare('SELECT message_id, ran_message_id FROM started_here ORDER BY rowid').all();
    expect.soft(grants()).toEqual([{ message_id: 'B', ran_message_id: 'B' }]);
    records.close();
    const reopened = createUploadRecords(dataDir);
    expect(reopened.pending('inputs.list', {})).toMatchObject([{ state: 'waiting', record: { fact: 'mayHaveRun', body: 'Body' } }]);
    expect(reopened.pending('inputs.dispatch', start)).toBe(false);
    expect(reopened.pending('inputs.dispatch', { ...start, resendId: 'retry' })).toBe(true);
    expect(grants()).toEqual([
      { message_id: 'B', ran_message_id: 'B' }, { message_id: 'retry', ran_message_id: 'retry' }, { message_id: 'B', ran_message_id: 'retry' },
    ]);
    inspect.close();
    reopened.pending('inputs.dispatch', { ...start, messageId: 'retry', action: 'finish' });
    expect(reopened.pending('inputs.list', {})).toEqual([]);
    reopened.close();
  });

  it('retains accepted input until its saved user line arrives and ignores late receipts', () => {
    const line = { serverId: 'server', deviceId: 'device', dataEpoch: 'line', conversationId: 'cloud', localConversationId: 'local' };
    const records = createUploadRecords(dataDir);
    const target = { ...line, messageId: 'B' };
    const input = { ...target, requestId: 'B', kind: 'followUp', text: 'Body', timestamp: 1, attachmentPaths: [],
      messageContent: 'Body', task: upload().task, mayHaveRun: true };
    records.pending('ops.open', input);
    const db = new DatabaseSync(path.join(dataDir, 'cloud-transfers.sqlite'));
    const op = db.prepare('SELECT input FROM ops WHERE message_id=?').get('B')!;
    expect.soft(JSON.parse(String(op.input))).toMatchObject({ cloudConversationId: 'cloud', localText: 'Body',
      record: { conversationId: 'cloud', messageId: 'B', origin: [], fact: 'never', ranIn: null, body: 'Body' } });
    records.pending('ops.finish', { ...target, outcome: 'accepted' });
    expect(records.pending('ops.list', {})).toEqual([]);
    expect(records.pending('inputs.list', {})).toEqual([]);
    records.pending('inputs.save', { ...line, inputs: [], installed: ['A'] });
    const sent = () => db.prepare('SELECT message_id FROM sent_messages').all();
    expect(sent()).toEqual([{ message_id: 'B' }]);
    records.pending('inputs.save', { ...line, inputs: [], installed: ['steer-B'] });
    expect(sent()).toEqual([]);
    expect(records.pending('ops.open', { ...input, failure: { kind: 'offline' } })).toBe(false);
    expect(records.pending('inputs.list', {})).toEqual([]);
    db.close();
    records.close();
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

  it('takes over a database of version 2 with what it holds', () => {
    const records = createUploadRecords(dataDir);
    const record = upload();
    records.put(record);
    records.close();
    const db = new DatabaseSync(path.join(dataDir, 'cloud-transfers.sqlite'));
    db.exec('DROP TABLE operations; DROP TABLE operation_packages; PRAGMA user_version = 2');
    db.close();
    const reopened = createUploadRecords(dataDir);
    expect(reopened.get('upload', record.clientRequestId)).toEqual(record);
    expect(reopened.operations.dispatch('operations.list', {}, null)).toEqual([]);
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
