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
    kind: 'upload', clientRequestId: randomUUID(), opId: randomUUID(), serverId,
    scan: { root: '/Users/me/Reports', identity: { device: '1', inode: '2' }, totalBytes: 5, excluded: [], files: [
      { path: 'notes.txt', localPath: 'notes.txt', kind: 'file', size: 5, sha256: SHA, mtime: 1, executable: false, chunks: [SHA] },
    ] },
    commitRequestId: randomUUID(), putRequestIds: {}, uploadId: null, confirmed: [], state: 'uploading',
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

  /** The server has every message here, as a move to the cloud leaves them. */
  function takenByServer() {
    const db = new DatabaseSync(path.join(dataDir, 'cloud-transfers.sqlite'));
    db.exec(`UPDATE local_inputs SET accepted = 1, server_may_hold = 1;
      INSERT INTO sent_messages(local_conversation_id, message_id, display) SELECT local_conversation_id, message_id, 'message' FROM local_inputs`);
    db.close();
  }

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

  describe('the messages that come with a conversation from the cloud', () => {
    const place = { serverId: 'A', deviceId: 'D', dataEpoch: 'E', conversationId: 'X', localConversationId: 'local' };
    const digestOf = (content: string) => createHash('sha256').update(inputDigestSource(content, [])).digest('hex');
    type Fact = 'never' | 'mayHaveRun' | 'finished';
    const record = (messageId: string, fact: Fact = 'never', content = `Words of ${messageId}`) => ({
      conversationId: 'X', messageId, origin: [], source: 'user', hidden: false, digest: digestOf(content), body: { content, timestamp: 1 },
      attachments: [], fact, ...(fact !== 'never' && { ranIn: 'X' }),
    });
    const brought = (messages: { id: string; fact?: Fact; state?: 'queued' | 'waiting' }[], hold = 'none') => ({
      hold, records: messages.map(({ id, fact }) => record(id, fact)),
      positions: messages.map(({ id, fact = 'never', state = 'queued' }, position) => ({ messageId: id, state, position, ...(fact !== 'never' && { seenFact: fact }) })),
    });
    let records: ReturnType<typeof createUploadRecords>;
    beforeEach(() => { records = createUploadRecords(dataDir); });
    afterEach(() => records.close());
    const receive = (inputs: object, more: object = {}) =>
      records.pending('inputs.receive', { ...place, handoffId: 'move', inputs, saved: [], ...more }) as { record: { messageId: string; fact: Fact; ranIn?: string }; state: string }[];
    const places = (rows: ReturnType<typeof receive>) => rows.map(({ record: { messageId, fact }, state }) => [messageId, state, fact]);
    const ofMove = () => records.pending('inputs.list', { ...place, handoffId: 'move' }) as ReturnType<typeof receive>;
    const decide = (messageId: string, decision: string, more: object = {}) =>
      records.pending('inputs.decide', { ...place, messageId, decision, ...more });
    const run = (messageId: string, action: string, more: object = {}) =>
      records.pending('inputs.dispatch', { ...place, messageId, action, ...more });
    const confirm = () => records.pending('inputs.confirm', { ...place, handoffId: 'move' });

    it('go on in their order where the queue was going on, and wait where one may have run', () => {
      expect(places(receive(brought([{ id: 'P' }, { id: 'Q', state: 'waiting' }, { id: 'R', state: 'waiting', fact: 'mayHaveRun' }])))).toEqual([
        ['P', 'queued', 'never'], ['Q', 'waiting', 'never'], ['R', 'waiting', 'mayHaveRun'],
      ]);
      expect(run('P', 'beginHere')).toBe(true);
      run('P', 'finish');
      expect(places(ofMove())).toEqual([['P', 'ended', 'finished'], ['Q', 'waiting', 'never'], ['R', 'waiting', 'mayHaveRun']]);
    });

    it.each(['user', 'undecided'])('all wait when the queue was on hold: %s', hold => {
      expect(places(receive(brought([{ id: 'P' }, { id: 'Q' }], hold)))).toEqual([['P', 'waiting', 'never'], ['Q', 'waiting', 'never']]);
    });

    it('have ended when the files of the conversation hold them', () => {
      const rows = receive(brought([{ id: 'P', state: 'waiting', fact: 'mayHaveRun' }, { id: 'Q' }]), { saved: ['P', 'steer-Q'] });
      expect(places(rows)).toEqual([['P', 'ended', 'finished'], ['Q', 'ended', 'finished']]);
      expect(rows[1].record.ranIn).toBe('X');
      expect(records.pending('inputs.list', {})).toEqual([]);
    });

    it('stay with the person until the server knows that they arrived', () => {
      receive(brought([{ id: 'P', state: 'waiting' }, { id: 'Q', state: 'waiting' }]));
      const offer = { opId: randomUUID(), task: { conversationId: 'local', content: 'P', timestamp: 1, text: 'P', imagePaths: [], filePaths: [], folderPath: null } };
      expect(records.pending('inputs.list', {})).toMatchObject([{ unconfirmed: true, handoffId: 'move' }, { unconfirmed: true }]);
      expect(decide('P', 'drop')).toBe(false);
      expect(decide('P', 'return', { offer })).toBe(false);
      expect(run('P', 'beginHere')).toBe(true);
      run('P', 'release');
      expect(records.pending('inputs.list', {})).toMatchObject([{ unconfirmed: true, state: 'waiting' }, { unconfirmed: true }]);
      confirm();
      expect(ofMove()).toEqual([]);
      expect(records.pending('inputs.list', {})).toMatchObject([{ unconfirmed: false }, { unconfirmed: false }]);
      expect(decide('P', 'drop')).toBe(true);
      expect(decide('Q', 'return', { offer })).toBe(true);
    });

    it('keep what this computer did with them when they arrive a second time', () => {
      const inputs = brought([{ id: 'P' }, { id: 'Q' }, { id: 'R' }]);
      receive(inputs);
      confirm();
      run('P', 'beginHere');
      run('P', 'finish');
      decide('Q', 'drop');
      expect(places(receive(inputs))).toEqual([['P', 'ended', 'finished'], ['Q', 'ended', 'never'], ['R', 'queued', 'never']]);
      expect(run('P', 'beginHere')).toBe(false);
    });

    it('take the place of the messages this computer gave to the cloud', () => {
      records.pending('inputs.save', { ...place, inputs: ['P', 'Q'].map(id => ({ id, text: `Words of ${id}`, timestamp: 1 })) });
      takenByServer();
      // The cloud is done with P.
      expect(places(receive(brought([{ id: 'Q' }, { id: 'N' }])))).toEqual([['Q', 'queued', 'never'], ['N', 'queued', 'never']]);
      const all = records.pending('inputs.list', { localConversationId: 'local', messageIds: ['P', 'Q', 'N'] }) as ReturnType<typeof receive>;
      expect(places(all)).toEqual([['P', 'ended', 'never'], ['Q', 'queued', 'never'], ['N', 'queued', 'never']]);
      expect(records.pending('inputs.list', {})).toHaveLength(2);
    });

    it('have ended here when they ran here, and may have run when a copy of them did', () => {
      records.pending('inputs.save', { ...place, inputs: [{ id: 'P', text: 'Words of P', timestamp: 1, mayHaveRun: true }] });
      expect(run('P', 'beginHere', { resendId: 'copy' })).toBe(true);
      records.pending('inputs.dispatch', { ...place, messageId: 'copy', action: 'finish' });
      const db = new DatabaseSync(path.join(dataDir, 'cloud-transfers.sqlite'));
      db.exec('DELETE FROM local_inputs');
      db.close();
      const [row] = receive(brought([{ id: 'P' }]));
      expect(row).toMatchObject({ state: 'waiting', record: { fact: 'mayHaveRun', ranIn: 'local' } });
      expect(places(receive({ ...brought([]), records: [record('copy')], positions: [{ messageId: 'copy', state: 'queued', position: 0 }] }))).toContainEqual(['copy', 'ended', 'finished']);
    });

    it('are refused whole when one has other words, before and at the installation', () => {
      receive(brought([{ id: 'P' }]));
      const other = { hold: 'none', records: [record('N'), record('P', 'never', 'Changed')], positions: ['N', 'P'].map((messageId, position) => ({ messageId, state: 'queued', position })) };
      expect(() => receive(other, { check: true })).toThrow('recordMismatch');
      expect(() => receive(other)).toThrow('recordMismatch');
      expect(places(ofMove())).toEqual([['P', 'queued', 'never']]);
      expect(receive(brought([{ id: 'P' }, { id: 'N' }]), { check: true })).toEqual([]);
      expect(places(ofMove())).toEqual([['P', 'queued', 'never']]);
    });

    it('keep their files, also as a message sent again', () => {
      const attachments = [{ name: 'a.pdf', size: 1, sha256: SHA }];
      const digest = createHash('sha256').update(inputDigestSource('Read it', attachments)).digest('hex');
      const given = { ...record('P', 'mayHaveRun', 'Read it'), attachments, digest };
      receive({ hold: 'none', records: [given], positions: [{ messageId: 'P', state: 'waiting', position: 0, seenFact: 'mayHaveRun' }] });
      expect(records.pending('inputs.keepFiles', { ...place, messageId: 'P', files: { 'a.pdf': '/copies/a.pdf' } })).toBe(true);
      expect(run('P', 'beginHere', { resendId: 'again' })).toBe(true);
      records.pending('inputs.dispatch', { ...place, messageId: 'again', action: 'release' });
      expect(records.pending('inputs.list', {})).toMatchObject([
        { files: { 'a.pdf': '/copies/a.pdf' }, unconfirmed: false, record: { messageId: 'again', attachments, digest, fact: 'never', origin: [{ messageId: 'P' }] } },
      ]);
    });
  });

  it('retains an input the server took until its saved user line arrives, and takes it up no more after that', () => {
    const line = { serverId: 'server', deviceId: 'device', dataEpoch: 'line', conversationId: 'cloud', localConversationId: 'local' };
    const records = createUploadRecords(dataDir);
    const receipt = { ...line, inputs: [{ id: 'B', text: 'Body', timestamp: 1 }] };
    records.pending('inputs.save', receipt);
    takenByServer();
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

  it('takes over from version 4 the uploads of a record, without the request kept beside them', () => {
    createUploadRecords(dataDir).close();
    const db = new DatabaseSync(path.join(dataDir, 'cloud-transfers.sqlite'));
    const insert = db.prepare("INSERT INTO records(kind,client_request_id,server_id,body) VALUES('upload',?,?,?)");
    const { opId, ...own } = upload();
    const older = { task: { message: 'Write the report' }, messageId: 'P', createRequestId: randomUUID() };
    insert.run(own.clientRequestId, own.serverId, JSON.stringify({ ...own, opId, ...older }));
    const alone = randomUUID();
    insert.run(alone, own.serverId, JSON.stringify({ ...own, clientRequestId: alone, ...older }));
    db.exec('PRAGMA user_version = 4');
    db.close();
    const records = createUploadRecords(dataDir);
    expect(records.list('upload', own.serverId)).toEqual([{ ...own, opId }]);
    records.close();
  });

  it('refuses a database written by a newer version', () => {
    createUploadRecords(dataDir).close();
    const db = new DatabaseSync(path.join(dataDir, 'cloud-transfers.sqlite'));
    db.exec('PRAGMA user_version = 99');
    db.close();
    expect(() => createUploadRecords(dataDir)).toThrow('Unsupported cloud transfer database version');
  });
});
