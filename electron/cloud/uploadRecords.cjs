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

const VERSION = 5;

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
    // From version 5 on every upload belongs to a record of `operations.cjs`, which has the request it is for.
    if (version < 5) {
      db.exec(`DELETE FROM records WHERE kind='upload' AND json_extract(body,'$.opId') IS NULL;
        UPDATE records SET body=json_remove(body,'$.task','$.messageId','$.createRequestId') WHERE kind='upload';`);
    }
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
        .map(({ opId }) => opId));
    },
    close() {
      db.close();
    },
  };
  /** What the server has been asked and has not finished (`operations.cjs`). */
  const moving = movingInputs(db);
  const operations = createOperations(db, now, records, moving);
  return { ...records, pending: pendingActions(db, operations), operations, waitingInputs: moving.waiting };
}

/** Where a message goes on. The server holds one it handed over until `inputs.confirm`, whatever becomes of it here. */
function closeInput(db, row, state, accepted = false) {
  db.prepare(`UPDATE local_inputs SET state=?, accepted=?, op_id=NULL,
    server_may_hold=CASE WHEN received=0 THEN server_may_hold ELSE ? END WHERE position=?`)
    .run(state, Number(accepted), Number(accepted), row.position);
  if (accepted) {
    db.prepare("INSERT OR REPLACE INTO sent_messages(local_conversation_id,message_id,display) VALUES(?,?,'message')")
      .run(row.local_conversation_id, row.message_id);
  } else {
    db.prepare('DELETE FROM sent_messages WHERE local_conversation_id=? AND message_id=?').run(row.local_conversation_id, row.message_id);
  }
}

/**
 * The messages a move to the cloud takes along, from its package to its answer. Each step belongs to
 * the transaction of the record (`operations.cjs`). Meanwhile nothing else decides about them.
 */
function movingInputs(db) {
  const rows = opId => db.prepare('SELECT * FROM local_inputs WHERE op_id=? ORDER BY position').all(opId);
  const own = `local_conversation_id=? AND server_id=? AND device_id=? AND data_epoch=? AND conversation_id=? AND message_id=?
    AND op_id IS NULL AND accepted=0 AND received=1 AND state IN ('queued','waiting')`;
  const ownedBy = ({ handOver, line, subject }) => [handOver.localId, line.serverId, line.deviceId, line.dataEpoch, subject];
  return {
    /** The messages `messageIds` as they wait here, for their files to go along. */
    waiting(op, messageIds) {
      return messageIds.map(messageId => {
        const row = db.prepare(`SELECT record, files FROM local_inputs WHERE ${own}`).get(...ownedBy(op), messageId);
        if (!row) throw new Error('A message of the move does not wait on this computer');
        return { record: JSON.parse(row.record), files: JSON.parse(row.files) };
      });
    },
    /** Whether each message of the package counts here as it does there. */
    asPacked(op, records) {
      return records.every(({ messageId, fact }) => {
        const row = db.prepare(`SELECT record FROM local_inputs WHERE ${own}`).get(...ownedBy(op), messageId);
        return !row || JSON.parse(row.record).fact === fact;
      });
    },
    /**
     * A message ran, or goes out again at a risk the person knows (`noteRun` in `operations.cjs`):
     * the others of the same origin that wait here wait for the person. One the person sent again
     * all the same goes on. Returns them, each with the move that takes it along.
     */
    hold(run) {
      const { heldBy } = require('../../src/core/cloud/operations.ts');
      return db.prepare("SELECT * FROM local_inputs WHERE accepted=0 AND seen_fact IS NULL AND state IN ('queued','waiting')").all().flatMap(row => {
        const record = heldBy(run, JSON.parse(row.record));
        if (!record) return [];
        db.prepare("UPDATE local_inputs SET record=?, state='waiting' WHERE position=?").run(JSON.stringify(record), row.position);
        return [{ opId: row.op_id }];
      });
    },
    take(op, messageIds) {
      for (const messageId of messageIds) {
        if (db.prepare(`UPDATE local_inputs SET op_id=? WHERE ${own}`).run(op.opId, ...ownedBy(op), messageId).changes !== 1) {
          throw new Error('A message of the move does not wait on this computer');
        }
      }
    },
    asked(opId) {
      db.prepare('UPDATE local_inputs SET server_may_hold=1 WHERE op_id=?').run(opId);
    },
    /** The conversation stays here, and they wait as before. `uncertain`: the server may have them, and never said so. */
    giveBack(opId, uncertain) {
      for (const row of uncertain ? rows(opId) : []) {
        const record = JSON.parse(row.record);
        db.prepare("UPDATE local_inputs SET record=?, state='waiting' WHERE position=?")
          .run(JSON.stringify({ ...record, fact: 'mayHaveRun', ranIn: record.ranIn ?? row.conversation_id }), row.position);
      }
      db.prepare('UPDATE local_inputs SET op_id=NULL, server_may_hold=0 WHERE op_id=?').run(opId);
    },
    /** The server has them. They stay here until the conversation shows them. */
    given(opId) {
      for (const row of rows(opId)) closeInput(db, row, row.state, true);
    },
    /**
     * The server took them and the conversation was deleted there: each becomes an offer to the
     * person, with what `drafts` shows of it. Returns the offers in the order of the messages.
     */
    toOffers: (opId, drafts) => offered(rows(opId), drafts),
    /** The same for those the server has had since, and the copy here never showed. */
    keptToOffers: (localId, drafts) => offered(db.prepare(`SELECT * FROM local_inputs WHERE local_conversation_id=? AND ${KEPT} ORDER BY position`)
      .all(localId), drafts),
    /**
     * This computer left the server data these came from: each that waits here or that the server
     * has becomes an offer. `line` is the server data there is now (`isOnLine`). A message without
     * a draft was changed meanwhile, and stays.
     */
    leftToOffers(localId, line, drafts) {
      const left = leftBehind(db, line)
        .filter(row => row.local_conversation_id === localId && drafts.some(({ messageId }) => messageId === row.message_id));
      return offered(left, drafts.filter(({ messageId }) => left.some(row => row.message_id === messageId)));
    },
    /** The conversation is saved as another one of this computer: each of `drafts` that waits here becomes an offer. */
    waitingToOffers(localId, drafts) {
      const waiting = db.prepare("SELECT * FROM local_inputs WHERE local_conversation_id=? AND op_id IS NULL AND accepted=0 AND state IN ('queued','waiting') ORDER BY position")
        .all(localId).filter(row => drafts.some(({ messageId }) => messageId === row.message_id));
      return offered(waiting, drafts.filter(({ messageId }) => waiting.some(row => row.message_id === messageId)));
    },
    /** Whether the conversation has had messages of other server data than `line`, whatever became of them. */
    hadOther(localId, line) {
      const { isOnLine } = require('../../src/core/cloud/operations.ts');
      return db.prepare('SELECT server_id, device_id, data_epoch FROM local_inputs WHERE local_conversation_id=?').all(localId)
        .some(row => !isOnLine(line, { serverId: row.server_id, deviceId: row.device_id, dataEpoch: row.data_epoch }));
    },
    /** The conversation is deleted. What ran here stands in `started_here`, and a move to the cloud still needs the messages it took along. */
    forget(localId) {
      db.prepare('DELETE FROM local_inputs WHERE local_conversation_id=? AND op_id IS NULL').run(localId);
      db.prepare('DELETE FROM sent_messages WHERE local_conversation_id=?').run(localId);
    },
  };
  function offered(taken, drafts) {
    if (drafts.length !== taken.length) throw new Error('A message of the move has no draft');
    return taken.map(row => {
      const draft = drafts.find(({ messageId }) => messageId === row.message_id);
      if (!draft || draft.task.conversationId !== row.local_conversation_id) throw new Error('A message of the move has no draft');
      const record = JSON.parse(row.record);
      const files = JSON.parse(row.files);
      const missing = record.attachments.map(({ name }) => name).filter(name => !Object.hasOwn(files, name));
      // One that waited here alone, and never ran, can run without a question.
      const atServer = !!row.accepted || !!row.server_may_hold;
      const { imageEdit } = draft.task;
      closeInput(db, row, 'ended');
      const messageId = randomUUID();
      return {
        opId: draft.opId, messageId, aside: true,
        ...(row.data_epoch && {
          origin: { line: { serverId: row.server_id, deviceId: row.device_id, dataEpoch: row.data_epoch }, conversationId: row.conversation_id },
        }),
        task: {
          ...draft.task, ...(missing.length && { missing }), ...(imageEdit && { imageEdit: { ...imageEdit, id: messageId, messageId } }),
          record: atServer ? { ...record, fact: 'mayHaveRun', ranIn: record.ranIn ?? row.conversation_id } : record,
        },
      };
    });
  }
}

/** The rows of messages the server has and the conversation here does not show yet. */
const KEPT = "accepted=1 AND op_id IS NULL AND state!='ended'";

/** The rows of messages of other server data than `line` that wait here or that the server has. One a move holds, or that runs here, is not among them. */
function leftBehind(db, line) {
  const { isOnLine } = require('../../src/core/cloud/operations.ts');
  return db.prepare(`SELECT * FROM local_inputs WHERE (${KEPT}) OR (op_id IS NULL AND state IN ('queued','waiting')) ORDER BY position`).all()
    .filter(row => !isOnLine(line, { serverId: row.server_id, deviceId: row.device_id, dataEpoch: row.data_epoch }));
}

/**
 * The messages of `src/core/cloud/pendingOps.ts`. `keepOffer` keeps one for the message field, and
 * the others of `operations.cjs` know which messages of one origin ran, all in the same transaction.
 */
function pendingActions(db, { keepOffer, noteRun, withKnownRun, dropRun }) {
  const { runOf } = require('../../src/core/cloud/operations.ts');
  const { localInput, pendingRequests } = require('../../src/core/cloud/pendingOps.ts');
  const { inputRecord, joinRecords, rootOf } = require('../../protocol/src/index.ts');
  const scope = 'local_conversation_id=? AND server_id=? AND device_id=? AND data_epoch=? AND conversation_id=?';
  const owner = p => [p.localConversationId, p.serverId, p.deviceId, p.dataEpoch ?? '', p.conversationId];
  const find = (p, id) => db.prepare(`SELECT * FROM local_inputs WHERE ${scope} AND message_id=?`).get(...owner(p), id);
  const read = row => localInput.parse({
    localConversationId: row.local_conversation_id, serverId: row.server_id, deviceId: row.device_id,
    dataEpoch: row.data_epoch || undefined, conversationId: row.conversation_id, position: row.position,
    record: JSON.parse(row.record), state: row.state, accepted: !!row.accepted, opId: row.op_id,
    files: JSON.parse(row.files), handoffId: row.handoff_id, unconfirmed: !row.received && !!row.server_may_hold,
  });
  const close = (row, state, accepted) => closeInput(db, row, state, accepted);
  /** The row of the message. One of another conversation cannot be taken for it. */
  function own(p, messageId) {
    const prior = find(p, messageId);
    if (prior) return prior;
    if (db.prepare('SELECT 1 FROM local_inputs WHERE local_conversation_id=? AND message_id=?')
      .get(p.localConversationId, messageId)) throw new Error('Input owner mismatch');
    // What was decided about a message, and that it ran, stands with the conversation that has it.
    if (db.prepare(`SELECT 1 FROM local_inputs WHERE server_id=? AND device_id=? AND data_epoch=? AND conversation_id=? AND message_id=?`)
      .get(...owner(p).slice(1), messageId)) throw new Error('The input belongs to another conversation of this computer');
    return undefined;
  }
  function save(p, item) {
    const prior = own(p, item.id);
    if (prior?.state === 'ended' || prior?.state === 'running') return prior;
    const previous = prior && read(prior).record;
    const attachments = previous?.attachments ?? item.attachments ?? [];
    const digest = digestOf(item.text, attachments);
    if (previous && previous.digest !== digest) throw new Error('recordMismatch');
    const uncertain = item.mayHaveRun || previous?.fact === 'mayHaveRun';
    const imageEdit = previous?.body?.imageEdit ?? item.imageEdit;
    const saved = inputRecord.parse({
      messageId: item.id, conversationId: p.conversationId, source: 'user', hidden: false,
      origin: previous?.origin ?? item.origin ?? [], digest, attachments,
      body: { content: item.text, timestamp: item.timestamp, ...(imageEdit && { imageEdit }) },
      fact: uncertain ? 'mayHaveRun' : 'never', ...(uncertain && { ranIn: previous?.ranIn ?? p.conversationId }),
    });
    const seenFact = item.seenFact ?? prior?.seen_fact ?? null;
    const record = seenFact ? saved : withKnownRun(saved);
    db.prepare(`INSERT INTO local_inputs(local_conversation_id,server_id,device_id,data_epoch,conversation_id,message_id,record,files,state,handoff_id,seen_fact)
      VALUES(?,?,?,?,?,?,?,?,'waiting',?,?) ON CONFLICT DO UPDATE SET record=excluded.record,
      handoff_id=COALESCE(excluded.handoff_id,local_inputs.handoff_id), seen_fact=excluded.seen_fact`)
      .run(...owner(p), item.id, JSON.stringify(record), item.files ?? '{}', p.handoffId ?? null, seenFact);
    return find(p, item.id);
  }
  /**
   * The messages a move brought, in their order. What this computer did with one since it was sent
   * to the cloud stands; a message only the cloud had begins as it stood there.
   */
  function receive(p) {
    const { hold, records, positions } = p.inputs;
    const saved = new Set(p.saved);
    const isSaved = messageId => saved.has(messageId) || saved.has('steer-' + messageId);
    const startedHere = db.prepare(`SELECT ran_conversation_id, ran_message_id FROM started_here
      WHERE server_id=? AND device_id=? AND data_epoch=? AND conversation_id=? AND message_id=?`);
    const note = record => { const run = runOf(record); if (run) noteRun(run); };
    if (!p.check) records.forEach(note);
    for (const { messageId, state: place, seenFact } of positions) {
      const brought = records.find(record => record.messageId === messageId);
      if (!brought) throw new Error('The package has no record of a message');
      const prior = own(p, messageId);
      const joined = prior ? joinRecords(read(prior).record, brought) : brought;
      if (!joined) throw new Error('recordMismatch');
      if (p.check) continue;
      const progress = prior && !prior.accepted;
      const runs = startedHere.all(...owner(p).slice(1), messageId);
      const ranItself = runs.find(run => run.ran_message_id === messageId);
      let record = joined;
      let state = progress ? prior.state : hold === 'none' && place === 'queued' ? 'queued' : 'waiting';
      if (state !== 'running' && state !== 'ended') {
        if (isSaved(messageId) || (ranItself && !progress)) {
          record = { ...joined, fact: 'finished', ranIn: joined.ranIn ?? ranItself?.ran_conversation_id ?? p.conversationId };
          state = 'ended';
        } else if (runs.length && joined.fact === 'never') {
          record = { ...joined, fact: 'mayHaveRun', ranIn: runs[0].ran_conversation_id };
        } else if (!seenFact && !prior?.seen_fact) record = withKnownRun(joined);
        if (state === 'queued' && record.fact !== 'never') state = 'waiting';
        note(record);
      }
      if (progress) {
        db.prepare(`UPDATE local_inputs SET record=?, state=?, handoff_id=?, received=0, server_may_hold=1,
          seen_fact=COALESCE(?,seen_fact) WHERE position=?`)
          .run(JSON.stringify(record), state, p.handoffId, seenFact ?? null, prior.position);
        continue;
      }
      if (prior) {
        close(prior, 'ended');
        db.prepare('DELETE FROM local_inputs WHERE position=?').run(prior.position);
      }
      db.prepare(`INSERT INTO local_inputs(local_conversation_id,server_id,device_id,data_epoch,conversation_id,message_id,record,files,state,
        handoff_id,received,server_may_hold,seen_fact) VALUES(?,?,?,?,?,?,?,?,?,?,0,1,?)`)
        .run(...owner(p), messageId, JSON.stringify(record), prior?.files ?? '{}', state, p.handoffId, seenFact ?? null);
    }
    if (p.check) return [];
    // The cloud is done with every other message this computer gave it.
    const brought = new Set(positions.map(({ messageId }) => messageId));
    for (const row of db.prepare(`SELECT * FROM local_inputs WHERE ${scope} AND state IN ('queued','waiting')`).all(...owner(p))) {
      if (!brought.has(row.message_id) && (row.accepted || isSaved(row.message_id))) close(row, 'ended');
    }
    return ofMove(p);
  }
  const ofMove = p => db.prepare(`SELECT * FROM local_inputs WHERE ${scope} AND handoff_id=? AND received=0 ORDER BY position`)
    .all(...owner(p), p.handoffId).map(read);
  function resend(p, row, messageId) {
    const { record } = read(row);
    if (find(p, messageId)) throw new Error('Duplicate local message');
    const { content: text, timestamp, imageEdit } = record.body;
    const copy = save(p, { id: messageId, text, timestamp, imageEdit, attachments: record.attachments, files: row.files,
      seenFact: record.fact, origin: [...record.origin, { conversationId: p.conversationId, messageId: p.messageId }] });
    close(row, 'ended');
    return copy;
  }
  function apply(action, p) {
    if (action === 'inputs.list') {
      if (p.messageIds) return db.prepare(`SELECT * FROM local_inputs WHERE local_conversation_id=?
        AND message_id IN (SELECT value FROM json_each(?)) ORDER BY position`).all(p.localConversationId, JSON.stringify(p.messageIds)).map(read);
      if (p.handoffId) return ofMove(p);
      if (p.leftFor !== undefined) return leftBehind(db, p.leftFor).map(read);
      if (p.localConversationId) {
        return db.prepare(`SELECT * FROM local_inputs WHERE local_conversation_id=? AND ${KEPT} ORDER BY position`).all(p.localConversationId).map(read);
      }
      return db.prepare("SELECT * FROM local_inputs WHERE state!='ended' AND accepted=0 ORDER BY position").all().map(read);
    }
    if (action === 'inputs.owners') {
      return db.prepare('SELECT local_conversation_id AS id FROM local_inputs UNION SELECT local_conversation_id FROM sent_messages').all().map(({ id }) => id);
    }
    if (action === 'inputs.receive') return receive(p);
    if (action === 'inputs.confirm') {
      db.prepare(`UPDATE local_inputs SET received=1, server_may_hold=0 WHERE ${scope} AND handoff_id=? AND received=0`).run(...owner(p), p.handoffId);
      return null;
    }
    if (action === 'inputs.keepFiles') {
      return db.prepare(`UPDATE local_inputs SET files=? WHERE ${scope} AND message_id=?`).run(JSON.stringify(p.files), ...owner(p), p.messageId).changes > 0;
    }
    if (action === 'inputs.save') {
      for (const item of p.inputs) {
        const prior = find(p, item.id);
        // An old package cannot replace a later stop, decision or execution, and a move to the cloud has its messages.
        if (prior && (p.saved || prior.op_id)) continue;
        const row = save(p, item);
        if (row.state === 'waiting' || row.state === 'queued') close(row, 'waiting');
      }
      if (p.saved || p.installed) {
        const saved = new Set(p.saved ?? p.installed);
        for (const row of db.prepare(`SELECT * FROM local_inputs WHERE ${scope} AND state IN ('queued','waiting')`).all(...owner(p))) {
          if (row.op_id || (!p.dataEpoch && row.handoff_id !== p.handoffId)) continue;
          if (saved.has(row.message_id) || saved.has('steer-' + row.message_id)) close(row, 'ended');
          else if (p.saved && row.accepted) {
            if (row.server_may_hold) {
              db.prepare(`UPDATE local_inputs SET record=json_set(record,'$.fact','mayHaveRun',
                '$.ranIn',COALESCE(json_extract(record,'$.ranIn'),conversation_id)) WHERE position=?`).run(row.position);
            }
            close(row, 'waiting');
          }
        }
      }
      return db.prepare(`SELECT * FROM local_inputs WHERE ${scope} AND state IN ('queued','waiting') AND accepted=0 AND op_id IS NULL ORDER BY position`).all(...owner(p)).map(read);
    }
    let row = find(p, p.messageId);
    if (!row || row.state === 'ended' || row.accepted || row.op_id) return false;
    if (action === 'inputs.decide') {
      if (row.state === 'running') return false;
      // The server still has a message it handed over until it knows that it arrived.
      if (p.decision !== 'send' && !row.received && row.server_may_hold) return false;
      if (p.decision === 'return') {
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
      if (row.state === 'running' || (record.fact === 'mayHaveRun') !== !!p.resendId) return false;
      const known = p.resendId || row.seen_fact ? record : withKnownRun(record);
      if (known.fact !== record.fact) {
        db.prepare("UPDATE local_inputs SET record=?, state='waiting' WHERE position=?").run(JSON.stringify(known), row.position);
        return false;
      }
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
      noteRun({ root: rootOf(current), messageId: current.messageId, ranIn: p.localConversationId });
    } else {
      if (row.state !== 'running') return false;
      if (p.action === 'release') {
        db.prepare(`DELETE FROM started_here WHERE server_id=? AND device_id=? AND data_epoch=?
          AND ran_conversation_id=? AND ran_message_id=?`).run(p.serverId, p.deviceId, p.dataEpoch, p.localConversationId, p.messageId);
        dropRun({ root: rootOf(record), messageId: p.messageId });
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
