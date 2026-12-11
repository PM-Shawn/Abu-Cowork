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
const { folderIdentity } = require('./folderIdentity.cjs');

const VERSION = 1;

function createUploadRecords(dataDir) {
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
    if (version !== 0 && version !== VERSION) throw new Error('Unsupported cloud transfer database version');
    db.exec(`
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
        loop_id TEXT NOT NULL,
        restoring_name TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS restore_copies (
        temporary TEXT PRIMARY KEY,
        parent_device TEXT NOT NULL,
        parent_inode TEXT NOT NULL
      ) STRICT;
    `);
    db.exec(`PRAGMA user_version = ${VERSION}; COMMIT;`);
    ready = true;
  } finally {
    if (!ready) db.close();
  }

  const decode = (row) => transferRecordSchema.parse(JSON.parse(row.body));

  return {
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
          parentIdentity: { device: row.parent_device, inode: row.parent_inode }, conversationId: row.conversation_id, loopId: row.loop_id,
          restoringName: row.restoring_name }));
    },
    /**
     * The name, beside `original`, a put-back copies the hidden entry to before renaming it to
     * `original`; null once that name is gone. Written before the copy exists, so a name left
     * at start names a copy that may not be whole.
     */
    setRestoring(hidden, name) {
      db.prepare('UPDATE removals SET restoring_name = ? WHERE hidden = ?').run(name, hidden);
    },
    forgetRemoval(hidden) {
      db.prepare('DELETE FROM removals WHERE hidden = ?').run(hidden);
    },
    /**
     * A copy an undo or put-back of a write-back's turn is writing at `temporary`, beside the
     * file it will be renamed to, in the folder with the identity `parentIdentity`. Written
     * before the copy exists and forgotten once the name is gone, so a row left at start names
     * a copy to delete.
     */
    addRestoreCopy(temporary, parentIdentity) {
      db.prepare('INSERT INTO restore_copies (temporary, parent_device, parent_inode) VALUES (?, ?, ?)')
        .run(temporary, parentIdentity.device, parentIdentity.inode);
    },
    restoreCopies() {
      return db.prepare('SELECT * FROM restore_copies ORDER BY rowid').all()
        .map((row) => ({ temporary: row.temporary, parentIdentity: { device: row.parent_device, inode: row.parent_inode } }));
    },
    forgetRestoreCopy(temporary) {
      db.prepare('DELETE FROM restore_copies WHERE temporary = ?').run(temporary);
    },
    close() {
      db.close();
    },
  };
}

module.exports = { createUploadRecords };
