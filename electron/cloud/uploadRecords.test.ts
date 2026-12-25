import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inputDigestSource } from '@abu/protocol';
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
    expect(check.prepare('SELECT server_id, state FROM local_inputs').all()).toEqual([{ server_id: 'B', state: 'ended' }]);
    check.close();
    reopened.close();
  });

  describe('a message that waits on this computer', () => {
    const place = { serverId: 'A', deviceId: 'D', dataEpoch: 'E', conversationId: 'X', localConversationId: 'local' };
    const target = { ...place, messageId: 'P' };
    const digestOf = (content: string) => createHash('sha256').update(inputDigestSource(content, [])).digest('hex');
    const offer = (conversationId = 'local') => ({ opId: randomUUID(), task: {
      conversationId, content: 'Sort them', timestamp: 1, text: 'Sort them', imagePaths: [], filePaths: ['/work/a.pdf'], folderPath: null,
    } });

    it('is kept as the record both sides know it by', () => {
      const records = createUploadRecords(dataDir);
      records.pending('inputs.save', { ...place, inputs: [{ id: 'P', text: 'Sort them', timestamp: 1 }, { id: 'Q', text: 'Then this', timestamp: 2, mayHaveRun: true }] });
      const record = { conversationId: 'X', origin: [], source: 'user', hidden: false, attachments: [] };
      expect(records.pending('inputs.list', {}).map((row: { record: unknown }) => row.record)).toEqual([
        { ...record, messageId: 'P', digest: digestOf('Sort them'), body: { content: 'Sort them', timestamp: 1 }, fact: 'never' },
        { ...record, messageId: 'Q', digest: digestOf('Then this'), body: { content: 'Then this', timestamp: 2 }, fact: 'mayHaveRun', ranIn: 'X' },
      ]);
      records.close();
    });

    it('goes to the message field with its record, once', () => {
      const records = createUploadRecords(dataDir);
      records.pending('inputs.save', { ...place, inputs: [{ id: 'P', text: 'Sort them', timestamp: 1 }] });
      const [{ record }] = records.pending('inputs.list', {});
      const first = offer();
      expect(() => records.pending('inputs.decide', { ...target, decision: 'return', offer: offer('another') })).toThrow('Input owner mismatch');
      expect(records.pending('inputs.decide', { ...target, decision: 'return', offer: first })).toBe(true);
      expect(records.pending('inputs.decide', { ...target, decision: 'return', offer: offer() })).toBe(false);
      expect(records.pending('inputs.list', {})).toEqual([]);
      records.pending('inputs.save', { ...place, inputs: [{ id: 'P', text: 'Sort them', timestamp: 1 }] });
      expect(records.pending('inputs.list', {})).toEqual([]);
      records.close();
      const reopened = createUploadRecords(dataDir);
      expect(reopened.operations.dispatch('operations.offers', {})).toEqual([{
        opId: first.opId, messageId: 'P', aside: true, task: { ...first.task, record },
        origin: { line: { serverId: 'A', deviceId: 'D', dataEpoch: 'E' }, conversationId: 'X' },
      }]);
      reopened.close();
    });

    it('gets a new id in the message field when it may have run', () => {
      const records = createUploadRecords(dataDir);
      records.pending('inputs.save', { ...place, inputs: [{ id: 'P', text: 'Sort them', timestamp: 1, mayHaveRun: true }] });
      records.pending('inputs.decide', { ...target, decision: 'return', offer: offer() });
      const [kept] = records.operations.dispatch('operations.offers', {});
      expect(kept.messageId).not.toBe('P');
      expect(kept.task.record).toMatchObject({ messageId: 'P', fact: 'mayHaveRun', ranIn: 'X' });
      records.close();
    });

    it('stays here while the server may still hold it, and when its offer cannot be kept', () => {
      const records = createUploadRecords(dataDir);
      records.pending('inputs.save', { ...place, inputs: [{ id: 'P', text: 'Sort them', timestamp: 1 }] });
      const db = new DatabaseSync(path.join(dataDir, 'cloud-transfers.sqlite'));
      db.exec('UPDATE local_inputs SET received = 0, server_may_hold = 1');
      expect(records.pending('inputs.decide', { ...target, decision: 'return', offer: offer() })).toBe(false);
      db.exec('UPDATE local_inputs SET received = 1, server_may_hold = 0');
      const taken = offer();
      records.operations.dispatch('operations.keepOffer', { offer: { ...taken, messageId: randomUUID(), aside: true } });
      expect(() => records.pending('inputs.decide', { ...target, decision: 'return', offer: taken })).toThrow();
      expect(records.pending('inputs.list', {})).toMatchObject([{ state: 'waiting', record: { messageId: 'P' } }]);
      db.close();
      records.close();
    });

    it('belongs to one conversation of this computer', () => {
      const records = createUploadRecords(dataDir);
      const inputs = [{ id: 'P', text: 'Sort them', timestamp: 1 }];
      records.pending('inputs.save', { ...place, inputs });
      records.pending('inputs.decide', { ...target, decision: 'drop' });
      expect(() => records.pending('inputs.save', { ...place, localConversationId: 'second', inputs })).toThrow('another conversation');
      expect(records.pending('inputs.list', {})).toEqual([]);
      records.close();
    });

    it('is taken over from version 3 with its files named in its words', () => {
      createUploadRecords(dataDir).close();
      const db = new DatabaseSync(path.join(dataDir, 'cloud-transfers.sqlite'));
      db.exec('CREATE TABLE ops (op_id TEXT); PRAGMA user_version = 3');
      const insert = db.prepare(`INSERT INTO local_inputs(local_conversation_id,server_id,device_id,data_epoch,conversation_id,message_id,record,files,state,op_id,server_may_hold)
        VALUES('local','A','D','E','X',?,?,?,'waiting',?,?)`);
      const old = (messageId: string, body: string, attachments: string[] = []) => JSON.stringify({
        messageId, conversationId: 'X', source: 'user', hidden: false, goalId: null, origin: [], body, attachments, digest: SHA, fact: 'never', ranIn: null,
      });
      insert.run('P', old('P', 'Sort them', ['/work/a.pdf']), JSON.stringify({ timestamp: 1, attachments: ['/work/a.pdf'] }), null, 0);
      insert.run('Q', old('Q', 'Then this'), JSON.stringify({ timestamp: 2, attachments: [] }), 'sent', 1);
      db.close();
      const records = createUploadRecords(dataDir);
      const content = '[Attachment: `/work/a.pdf`]\nSort them';
      expect(records.pending('inputs.list', {})).toMatchObject([
        { opId: null, record: { messageId: 'P', attachments: [], digest: digestOf(content), body: { content, timestamp: 1 }, fact: 'never' } },
        { opId: null, record: { messageId: 'Q', body: { content: 'Then this', timestamp: 2 }, fact: 'mayHaveRun', ranIn: 'X' } },
      ]);
      records.close();
    });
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
    expect(reopened.pending('inputs.list', {})).toMatchObject([{ state: 'waiting', record: { fact: 'mayHaveRun', body: { content: 'Body' }, ranIn: 'local' } }]);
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
    const receipt = { ...line, handoffId: 'move', accepted: true, inputs: [{ id: 'B', text: 'Body', timestamp: 1 }] };
    records.pending('inputs.save', receipt);
    const db = new DatabaseSync(path.join(dataDir, 'cloud-transfers.sqlite'));
    expect(records.pending('inputs.list', {})).toEqual([]);
    records.pending('inputs.save', { ...line, inputs: [], installed: ['A'] });
    const sent = () => db.prepare('SELECT message_id FROM sent_messages').all();
    expect(sent()).toEqual([{ message_id: 'B' }]);
    records.pending('inputs.save', { ...line, inputs: [], installed: ['steer-B'] });
    expect(sent()).toEqual([]);
    records.pending('inputs.save', receipt);
    expect(sent()).toEqual([]);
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
