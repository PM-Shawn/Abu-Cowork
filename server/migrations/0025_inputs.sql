-- Schema version 25: every message the server holds for a conversation is a record of its own.

-- One row per message, from the moment the server takes it. `fact` says whether it may have run and
-- only moves forward; `state` and `position` say where it waits. The words of an ended one are cleared.
CREATE TABLE inputs (
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  origin TEXT NOT NULL,              -- JSON: the records it was made from, the earliest first.
  source TEXT NOT NULL CHECK (source IN ('user','goal','schedule','trigger','handoff')),
  hidden INTEGER NOT NULL,
  goal_id TEXT,
  digest TEXT NOT NULL,              -- SHA-256 of its words and attachments.
  body TEXT,                         -- JSON: the words and what its run starts with.
  attachments TEXT NOT NULL,         -- JSON: name, size and SHA-256 of each file.
  fact TEXT NOT NULL CHECK (fact IN ('never','mayHaveRun','finished')),
  seen_fact TEXT CHECK (seen_fact IN ('never','mayHaveRun','finished')),
  ran_in TEXT,
  position INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','waiting','preparing','running','offered','handed','ended')),
  steer_run_id TEXT,                 -- The run whose next step may read it.
  holder TEXT,                       -- The device it was handed to.
  handoff_id TEXT,
  received_at INTEGER,
  run_id TEXT,                       -- The run that took it.
  brought_by TEXT,                   -- JSON: the device and the request that brought it.
  prep_attempt INTEGER NOT NULL DEFAULT 0 CHECK (prep_attempt BETWEEN 0 AND 3),
  prep_retry_at INTEGER,
  prep_reason TEXT,
  source_seq INTEGER NOT NULL,       -- The conversation's number when it came, and when it last changed.
  state_seq INTEGER NOT NULL,
  CHECK ((fact = 'never') = (ran_in IS NULL)),
  PRIMARY KEY (conversation_id, message_id)
);
CREATE INDEX inputs_by_run ON inputs (run_id);

-- The input a run was started for. A compaction has none.
ALTER TABLE runs ADD COLUMN input_id TEXT;

-- JSON `TurnResult`: what a turn that ended leaves beside its messages.
ALTER TABLE runs ADD COLUMN end_result TEXT;

-- The arguments as the model wrote them, for a browser operation a resumed run looks up before it asks again.
ALTER TABLE external_ops ADD COLUMN arguments_digest TEXT;

CREATE TABLE revocations (           -- One row per revoked input, retained across restores.
  device_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('create','send','toCloud','goalSet')),
  source_request_id TEXT NOT NULL,   -- The request that brought the input.
  mode TEXT NOT NULL CHECK (mode IN ('ifNotCommitted','always')),
  revoked_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, conversation_id, message_id)
);

CREATE TABLE released_uploads (      -- Releases by the request that began the upload survive restores.
  device_id TEXT NOT NULL,
  begin_request_id TEXT NOT NULL,
  released_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, begin_request_id)
);

ALTER TABLE uploads ADD COLUMN manifest_digest TEXT;
ALTER TABLE attachment_messages ADD COLUMN upload_id TEXT;
ALTER TABLE cloud_folder_puts ADD COLUMN conversation_id TEXT;
ALTER TABLE cloud_folder_puts ADD COLUMN message_id TEXT;
