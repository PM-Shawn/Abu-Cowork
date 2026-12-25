'use strict';

/**
 * Cloud task transfers this computer has not finished: folders being sent and results being
 * written back, one row per `clientRequestId`. SQLite in WAL mode with full synchronization, so
 * a record written before the computer slept or the app quit is there when it comes back.
 * Every row is checked against `src/core/cloud/uploadRecords.ts` when it is read and written.
 * Beside them, the last upload speed measured to each server (tech plan §11.1), the folder
 * each task's results may be written into, the write-back deletes in progress and the copies an
 * undo of a write-back is writing.
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createHash, randomUUID } = require('node:crypto');
const { folderIdentity } = require('./folderIdentity.cjs');

const { createOperations, TABLES: OPERATION_TABLES } = require('./operations.cjs');

const VERSION = 4;

/** The digest that both sides know a message by. */
function digestOf(content, attachments) {
  const { inputDigestSource } = require('../../protocol/src/index.ts');
  return createHash('sha256').update(inputDigestSource(content, attachments)).digest('hex');
}

/**
 * Up to version 3 a message had a format of its own, its files stood beside it as paths of this
 * computer, and one on its way to the server was a row of `ops`. The words name the files now, as
 * those of a message typed on this computer do, and one that was on its way waits for the person.
 */
function convertInputs(db) {
  for (const row of db.prepare('SELECT * FROM local_inputs').all()) {
    const { body, ranIn, goalId: _goalId, ...record } = JSON.parse(row.record);
    const { timestamp, images = [] } = JSON.parse(row.files);
    const paths = new Set([...record.attachments, ...images.flatMap(({ filePath }) => filePath ?? [])]);
    const content = [...[...paths].map(name => `[Attachment: \`${name}\`]`), body].join('\n');
    const fact = record.fact === 'never' && row.op_id !== null && row.server_may_hold ? 'mayHaveRun' : record.fact;
    db.prepare("UPDATE local_inputs SET record = ?, files = '{}', op_id = NULL, server_may_hold = accepted WHERE position = ?").run(JSON.stringify({
      ...record, body: { content, timestamp }, attachments: [], digest: digestOf(content, []), fact,
      ...(fact !== 'never' && { ranIn: ranIn ?? row.conversation_id }),
    }), row.position);
  }
  db.exec('DROP TABLE IF EXISTS ops');
}

function createUploadRecords(dataDir, now = Date.now) {
  const { transferRecordSchema } = require('../../src/core/cloud/uploadRecords.ts');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dataDir).isDirectory()) throw new Error('Invalid cloud transfer data directory');
  const file = path.join(dataDir, 'cloud-transfers.sqlite');
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error('Invalid cloud transfer database file');
  const db = new DatabaseSync(file);
  let ready = false;
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version > VERSION) throw new Error('Unsupported cloud transfer database version');
    db.exec(`
      CREATE TABLE IF NOT EXISTS local_inputs (
        position INTEGER PRIMARY KEY AUTOINCREMENT, local_conversation_id TEXT NOT NULL,
        server_id TEXT NOT NULL, device_id TEXT NOT NULL, data_epoch TEXT NOT NULL,
        conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, record TEXT NOT NULL, files TEXT NOT NULL,
        state TEXT NOT NULL, handoff_id TEXT, received INTEGER NOT NULL DEFAULT 1,
        receipt_pending INTEGER NOT NULL DEFAULT 0, server_may_hold INTEGER NOT NULL DEFAULT 0,
        op_id TEXT, accepted INTEGER NOT NULL DEFAULT 0, seen_fact TEXT, uncertain_from TEXT,
        UNIQUE (local_conversation_id,server_id,device_id,data_epoch,conversation_id,message_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS started_here (
        server_id TEXT NOT NULL, device_id TEXT NOT NULL, data_epoch TEXT NOT NULL,
        conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, ran_conversation_id TEXT NOT NULL, ran_message_id TEXT NOT NULL,
        UNIQUE (server_id,device_id,data_epoch,conversation_id,message_id,ran_conversation_id,ran_message_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sent_messages (
        local_conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, accepted_seq INTEGER, display TEXT NOT NULL,
        PRIMARY KEY(local_conversation_id, message_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS records (
        kind TEXT NOT NULL CHECK (kind IN ('upload', 'writeBack')),
        client_request_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY (kind, client_request_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS records_by_server ON records (server_id, kind);
      CREATE TABLE IF NOT EXISTS upload_speeds (
        server_id TEXT PRIMARY KEY,
        bytes_per_second INTEGER NOT NULL CHECK (bytes_per_second > 0)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS write_back_folders (
        server_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        root TEXT NOT NULL,
        device TEXT NOT NULL,
        inode TEXT NOT NULL,
        PRIMARY KEY (server_id, conversation_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS removals (
        hidden TEXT PRIMARY KEY,
        original TEXT NOT NULL,
        root TEXT NOT NULL,
        root_device TEXT NOT NULL,
        root_inode TEXT NOT NULL,
        parent_device TEXT NOT NULL,
        parent_inode TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        loop_id TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS temporary_names (
        temporary TEXT PRIMARY KEY,
        parent_device TEXT NOT NULL,
        parent_inode TEXT NOT NULL
      ) STRICT;
      ${OPERATION_TABLES}
    `);
    if (version < 4) convertInputs(db);
    db.exec(`UPDATE local_inputs SET state='waiting',
      record=json_set(record,'$.fact','mayHaveRun','$.ranIn',COALESCE(json_extract(record,'$.ranIn'),local_conversation_id))
      WHERE state='running';
      PRAGMA user_version = ${VERSION}; COMMIT;`);
    ready = true;
  } finally {
    if (!ready) db.close();
  }

  const decode = (row) => transferRecordSchema.parse(JSON.parse(row.body));

  const records = {
    /** Writes the record whole; it replaces the one with the same kind and request. */
    put(value) {
      const record = transferRecordSchema.parse(value);
      db.prepare(`INSERT INTO records (kind, client_request_id, server_id, body) VALUES (?, ?, ?, ?)
        ON CONFLICT (kind, client_request_id) DO UPDATE SET server_id = excluded.server_id, body = excluded.body`)
        .run(record.kind, record.clientRequestId, record.serverId, JSON.stringify(record));
      return record;
    },
    get(kind, clientRequestId) {
      const row = db.prepare('SELECT body FROM records WHERE kind = ? AND client_request_id = ?').get(kind, clientRequestId);
      return row ? decode(row) : null;
    },
    list(kind, serverId) {
      return db.prepare('SELECT body FROM records WHERE kind = ? AND server_id = ? ORDER BY rowid').all(kind, serverId).map(decode);
    },
    remove(kind, clientRequestId) {
      db.prepare('DELETE FROM records WHERE kind = ? AND client_request_id = ?').run(kind, clientRequestId);
    },
    /** The last upload speed measured to a server, in bytes per second; null before the first. */
    speed(serverId) {
      return db.prepare('SELECT bytes_per_second FROM upload_speeds WHERE server_id = ?').get(serverId)?.bytes_per_second ?? null;
    },
    saveSpeed(serverId, bytesPerSecond) {
      if (!Number.isSafeInteger(bytesPerSecond) || bytesPerSecond <= 0) throw new Error('Invalid upload speed');
      db.prepare(`INSERT INTO upload_speeds (server_id, bytes_per_second) VALUES (?, ?)
        ON CONFLICT (server_id) DO UPDATE SET bytes_per_second = excluded.bytes_per_second`).run(serverId, bytesPerSecond);
    },
    /**
     * The folder a task's results may be written into: the one this computer sent it from, or
     * the one the person picked for it, with the identity (`device`, `inode`) it had then, so a
     * folder of the same name put in its place is not taken for it. Null when there is none.
     */
    folder(serverId, conversationId) {
      const row = db.prepare('SELECT root, device, inode FROM write_back_folders WHERE server_id = ? AND conversation_id = ?')
        .get(serverId, conversationId);
      return row ? { root: row.root, device: row.device, inode: row.inode } : null;
    },
    /** Registers the scanned folder or captures the identity of a newly selected folder. */
    setFolder(serverId, conversationId, root, identity = folderIdentity(root)) {
      if (identity === null) throw new Error('A write-back folder is a folder');
      db.prepare(`INSERT INTO write_back_folders (server_id, conversation_id, root, device, inode) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (server_id, conversation_id) DO UPDATE SET root = excluded.root, device = excluded.device, inode = excluded.inode`)
        .run(serverId, conversationId, root, identity.device, identity.inode);
    },
    /**
     * A delete in progress: the entry at `original` is moved to `hidden` and deleted there, for
     * the write-back turn `loopId` of `conversationId`. Written before the move and forgotten
     * after the delete, so a row left at start names an entry to move back.
     */
    addRemoval({ hidden, original, root, rootIdentity, parentIdentity, conversationId, loopId }) {
      db.prepare(`INSERT INTO removals (hidden, original, root, root_device, root_inode, parent_device, parent_inode, conversation_id, loop_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(hidden, original, root, rootIdentity.device, rootIdentity.inode, parentIdentity.device, parentIdentity.inode, conversationId, loopId);
    },
    removals() {
      return db.prepare('SELECT * FROM removals ORDER BY rowid').all()
        .map((row) => ({ hidden: row.hidden, original: row.original, root: row.root,
          rootIdentity: { device: row.root_device, inode: row.root_inode },
          parentIdentity: { device: row.parent_device, inode: row.parent_inode }, conversationId: row.conversation_id, loopId: row.loop_id }));
    },
    forgetRemoval(hidden) {
      db.prepare('DELETE FROM removals WHERE hidden = ?').run(hidden);
    },
    /**
     * A temporary name the app writes at `temporary`, beside the file it will be renamed to, in
     * the folder with the identity `parentIdentity` (`temporaryNames.cjs`). Written before the
     * name exists and forgotten once it is gone, so a row left at start names a file to delete.
     */
    addTemporaryName(temporary, parentIdentity) {
      db.prepare('INSERT INTO temporary_names (temporary, parent_device, parent_inode) VALUES (?, ?, ?)')
        .run(temporary, parentIdentity.device, parentIdentity.inode);
    },
    temporaryNames() {
      return db.prepare('SELECT * FROM temporary_names ORDER BY rowid').all()
        .map((row) => ({ temporary: row.temporary, parentIdentity: { device: row.parent_device, inode: row.parent_inode } }));
    },
    forgetTemporaryName(temporary) {
      db.prepare('DELETE FROM temporary_names WHERE temporary = ?').run(temporary);
    },
    /** The folders under which the copies of attachments are kept (`attachmentCopies.cjs`). */
    attachmentFolders() {
      return new Set(db.prepare("SELECT body FROM records WHERE kind = 'upload'").all().map(decode)
        .map(({ opId, clientRequestId }) => opId ?? clientRequestId));
    },
    close() {
      db.close();
    },
  };
  /** What the server has been asked and has not finished (`operations.cjs`). */
  const operations = createOperations(db, now, records);
  return { ...records, pending: pendingActions(db, decode, operations.keepOffer), operations };
}

/** The messages of `src/core/cloud/pendingOps.ts`. `keepOffer` keeps one for the message field, in the same transaction. */
function pendingActions(db, decode, keepOffer) {
  const { localInput, pendingRequests } = require('../../src/core/cloud/pendingOps.ts');
  const { inputRecord } = require('../../protocol/src/index.ts');
  const scope = 'local_conversation_id=? AND server_id=? AND device_id=? AND data_epoch=? AND conversation_id=?';
  const owner = p => [p.localConversationId, p.serverId, p.deviceId, p.dataEpoch ?? '', p.conversationId];
  const find = (p, id) => db.prepare(`SELECT * FROM local_inputs WHERE ${scope} AND message_id=?`).get(...owner(p), id);
  const read = row => localInput.parse({
    localConversationId: row.local_conversation_id, serverId: row.server_id, deviceId: row.device_id,
    dataEpoch: row.data_epoch || undefined, conversationId: row.conversation_id, position: row.position,
    record: JSON.parse(row.record), state: row.state, accepted: !!row.accepted, opId: row.op_id,
  });
  function close(row, state, accepted = false) {
    db.prepare('UPDATE local_inputs SET state=?, accepted=?, server_may_hold=?, op_id=NULL WHERE position=?')
      .run(state, Number(accepted), Number(accepted), row.position);
    if (accepted) {
      db.prepare("INSERT OR REPLACE INTO sent_messages(local_conversation_id,message_id,display) VALUES(?,?,'message')")
        .run(row.local_conversation_id, row.message_id);
    } else {
      db.prepare('DELETE FROM sent_messages WHERE local_conversation_id=? AND message_id=?').run(row.local_conversation_id, row.message_id);
    }
  }
  function save(p, item) {
    const prior = find(p, item.id);
    if (!prior && db.prepare('SELECT 1 FROM local_inputs WHERE local_conversation_id=? AND message_id=?')
      .get(p.localConversationId, item.id)) throw new Error('Input owner mismatch');
    // What was decided about a message, and that it ran, stands with the conversation that has it.
    if (!prior && db.prepare(`SELECT 1 FROM local_inputs WHERE server_id=? AND device_id=? AND data_epoch=? AND conversation_id=? AND message_id=?`)
      .get(...owner(p).slice(1), item.id)) throw new Error('The input belongs to another conversation of this computer');
    if (prior?.state === 'ended' || prior?.state === 'running') return prior;
    const previous = prior && read(prior).record;
    const attachments = previous?.attachments ?? [];
    const digest = digestOf(item.text, attachments);
    if (previous && previous.digest !== digest) throw new Error('recordMismatch');
    const uncertain = item.mayHaveRun || previous?.fact === 'mayHaveRun';
    const record = inputRecord.parse({
      messageId: item.id, conversationId: p.conversationId, source: 'user', hidden: false,
      origin: previous?.origin ?? item.origin ?? [], digest, body: { content: item.text, timestamp: item.timestamp }, attachments,
      fact: uncertain ? 'mayHaveRun' : 'never', ...(uncertain && { ranIn: previous?.ranIn ?? p.conversationId }),
    });
    db.prepare(`INSERT INTO local_inputs(local_conversation_id,server_id,device_id,data_epoch,conversation_id,message_id,record,files,state,handoff_id)
      VALUES(?,?,?,?,?,?,?,'{}','waiting',?) ON CONFLICT DO UPDATE SET record=excluded.record,
      handoff_id=COALESCE(excluded.handoff_id,local_inputs.handoff_id)`)
      .run(...owner(p), item.id, JSON.stringify(record), p.handoffId ?? null);
    return find(p, item.id);
  }
  function resend(p, row, messageId) {
    const { record } = read(row);
    if (find(p, messageId)) throw new Error('Duplicate local message');
    const copy = save(p, { id: messageId, text: record.body.content, timestamp: record.body.timestamp,
      origin: [...record.origin, { conversationId: p.conversationId, messageId: p.messageId }] });
    close(row, 'ended');
    return copy;
  }
  function apply(action, p) {
    if (action === 'ops.get') {
      const row = db.prepare("SELECT body FROM records WHERE kind='upload' AND server_id=? AND client_request_id=?").get(p.serverId, p.uploadKey);
      const upload = row && decode(row);
      return upload?.createRequestId === p.requestId ? upload : null;
    }
    if (action === 'inputs.list') {
      if (p.messageIds) return db.prepare(`SELECT * FROM local_inputs WHERE local_conversation_id=?
        AND message_id IN (SELECT value FROM json_each(?)) ORDER BY position`).all(p.localConversationId, JSON.stringify(p.messageIds)).map(read);
      return db.prepare("SELECT * FROM local_inputs WHERE state!='ended' AND accepted=0 AND op_id IS NULL ORDER BY position").all().map(read);
    }
    if (action === 'inputs.save') {
      for (const item of p.inputs) {
        // A transfer receipt or an old package cannot replace a later stop, decision or execution.
        if ((p.accepted || (p.saved && !p.transferred)) && find(p, item.id)) continue;
        const row = save(p, item);
        if (row.state === 'waiting') close(row, 'waiting', p.accepted);
      }
      if (p.saved || p.installed) {
        const saved = new Set(p.saved ?? p.installed);
        for (const row of db.prepare(`SELECT * FROM local_inputs WHERE ${scope} AND state='waiting'`).all(...owner(p))) {
          if (!p.dataEpoch && (row.op_id || row.handoff_id !== p.handoffId)) continue;
          if (p.installed && row.op_id) continue;
          if (saved.has(row.message_id) || saved.has('steer-' + row.message_id)) close(row, 'ended');
          else if (p.saved && (row.op_id || row.accepted)) {
            const transferred = p.transferred?.includes(row.message_id);
            if (!transferred && row.server_may_hold) {
              db.prepare(`UPDATE local_inputs SET record=json_set(record,'$.fact','mayHaveRun',
                '$.ranIn',COALESCE(json_extract(record,'$.ranIn'),conversation_id)) WHERE position=?`).run(row.position);
            }
            close(row, 'waiting', transferred);
          }
        }
      }
      return db.prepare(`SELECT * FROM local_inputs WHERE ${scope} AND state='waiting' AND accepted=0 AND op_id IS NULL ORDER BY position`).all(...owner(p)).map(read);
    }
    let row = find(p, p.messageId);
    if (!row || row.state === 'ended' || row.accepted || row.op_id) return false;
    if (action === 'inputs.decide') {
      if (row.state !== 'waiting') return false;
      if (p.decision === 'return') {
        // The server still has a message it handed over until it knows that it arrived.
        if (!row.received && row.server_may_hold) return false;
        const { record } = read(row);
        const { serverId, deviceId, dataEpoch, conversationId, offer: { opId, task } } = p;
        keepOffer({
          opId, messageId: record.fact === 'never' ? p.messageId : randomUUID(), aside: true, task: { ...task, record },
          ...(dataEpoch && { origin: { line: { serverId, deviceId, dataEpoch }, conversationId } }),
        });
        close(row, 'ended');
        return true;
      }
      close(row, p.decision === 'drop' ? 'ended' : 'waiting', p.decision === 'send');
      return true;
    }
    const record = read(row).record;
    if (p.action === 'beginHere') {
      if (row.state !== 'waiting' || (record.fact === 'mayHaveRun') !== !!p.resendId) return false;
      const line = [p.serverId, p.deviceId, p.dataEpoch];
      if (p.resendId) row = resend(p, row, p.resendId);
      const current = read(row).record;
      const started = db.prepare('INSERT INTO started_here VALUES(?,?,?,?,?,?,?)');
      const seen = db.prepare('SELECT 1 FROM started_here WHERE server_id=? AND device_id=? AND data_epoch=? AND conversation_id=? AND message_id=?');
      if (seen.get(...line, current.conversationId, current.messageId)) throw new Error('Input already started here');
      for (const source of [current, ...current.origin]) {
        started.run(...line, source.conversationId, source.messageId, p.localConversationId, current.messageId);
      }
      db.prepare("UPDATE local_inputs SET state='running' WHERE position=?").run(row.position);
    } else {
      if (row.state !== 'running') return false;
      if (p.action === 'release') {
        db.prepare(`DELETE FROM started_here WHERE server_id=? AND device_id=? AND data_epoch=?
          AND ran_conversation_id=? AND ran_message_id=?`).run(p.serverId, p.deviceId, p.dataEpoch, p.localConversationId, p.messageId);
        close(row, 'waiting');
      } else if (p.action === 'uncertain') {
        db.prepare('UPDATE local_inputs SET record=? WHERE position=?')
          .run(JSON.stringify({ ...record, fact: 'mayHaveRun', ranIn: record.ranIn ?? p.localConversationId }), row.position);
        close(row, 'waiting');
      } else {
        db.prepare('UPDATE local_inputs SET record=? WHERE position=?')
          .run(JSON.stringify({ ...record, fact: 'finished', ranIn: record.ranIn ?? p.localConversationId }), row.position);
        close(row, 'ended');
      }
    }
    return true;
  }
  return (action, request) => {
    if (!Object.hasOwn(pendingRequests, action)) throw new Error('Unknown pending operation');
    const value = pendingRequests[action].parse(request);
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = apply(action, value);
      db.exec('COMMIT');
      return result;
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
    }
  };
}

module.exports = { createUploadRecords };
