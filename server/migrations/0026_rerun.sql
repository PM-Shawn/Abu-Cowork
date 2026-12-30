-- Schema version 26: a cloud conversation runs again from an earlier message of the person.

-- The message left the conversation when it ran again from that message or an earlier one.
ALTER TABLE inputs ADD COLUMN removed INTEGER NOT NULL DEFAULT 0;

-- The runs whose messages left a conversation, until the records of what they changed are gone.
CREATE TABLE forgotten_turns (
  conversation_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  PRIMARY KEY (conversation_id, run_id)
);

-- `source_kind` takes `rerun`.
CREATE TABLE revocations_next (
  device_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('create','send','toCloud','goalSet','rerun')),
  source_request_id TEXT NOT NULL,   -- The request that brought the input.
  mode TEXT NOT NULL CHECK (mode IN ('ifNotCommitted','always')),
  revoked_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, conversation_id, message_id)
);
INSERT INTO revocations_next (device_id, conversation_id, message_id, source_kind, source_request_id, mode, revoked_at)
  SELECT device_id, conversation_id, message_id, source_kind, source_request_id, mode, revoked_at FROM revocations ORDER BY rowid;
DROP TABLE revocations;
ALTER TABLE revocations_next RENAME TO revocations;
