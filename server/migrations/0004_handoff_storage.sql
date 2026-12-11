CREATE INDEX conversation_mirrors_by_device ON conversation_mirrors(device_id);

CREATE TABLE mirror_chunks (
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  transfer_id TEXT NOT NULL,
  offset INTEGER NOT NULL CHECK (offset>=0),
  data BLOB NOT NULL CHECK (length(data) BETWEEN 1 AND 6291456),
  PRIMARY KEY(device_id,conversation_id,offset)
);

CREATE TRIGGER remove_device_mirror_chunks AFTER UPDATE OF removed_at ON devices
WHEN NEW.removed_at IS NOT NULL
BEGIN
  DELETE FROM mirror_chunks WHERE device_id=NEW.id;
END;

CREATE TABLE handoff_receipts (
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('accepted','rejected','abandoned')),
  -- The conversation `handoff.toCloud` carried, or the one `handoff.settle` named for a request that never arrived.
  conversation_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(device_id,request_id)
);

-- File changes of a conversation that follow a committed handoff change: written in its
-- transaction, carried out after the commit, and finished at the next start when a stop
-- came in between. Names are relative to the conversation's directory.
CREATE TABLE handoff_file_ops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('rename','remove')),
  source TEXT NOT NULL,
  target TEXT,
  CHECK ((kind = 'rename') = (target IS NOT NULL))
);

CREATE TABLE handoff_packages (
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  offset INTEGER NOT NULL CHECK (offset>=0 AND offset<67108864 AND offset%8388608=0),
  data BLOB NOT NULL CHECK (length(data) BETWEEN 1 AND 8388608),
  PRIMARY KEY (conversation_id, offset)
);

-- The texts of a run's end notice and of its restart decision, in the language of the settings
-- its last attempt started with: written in the transaction that starts the attempt, read when
-- the run ends or recovers without synced settings.
ALTER TABLE runs ADD COLUMN end_texts TEXT;
ALTER TABLE runs ADD COLUMN recovery_texts TEXT;

-- The server's `dataEpoch` when the conversation's location last changed. A location whose
-- number differs from the current one comes from the backup a restore installed.
ALTER TABLE conversations ADD COLUMN location_epoch TEXT;
-- The places of the conversations the server already holds were set under its current number;
-- a server with no number yet leaves them empty.
UPDATE conversations SET location_epoch=(SELECT value FROM settings WHERE key='dataEpoch');
