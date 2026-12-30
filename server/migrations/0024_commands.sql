-- Schema version 24: every change of a conversation is a numbered command.

-- What devices asked of a conversation and what the server did to it, in order. A request sent
-- again is answered from its row, so the rows stay for as long as the data does.
CREATE TABLE commands (
  conversation_id TEXT NOT NULL,     -- A command may precede the conversation.
  seq INTEGER NOT NULL,              -- Starts at 1 in each conversation.
  device_id TEXT,                    -- NULL for server events.
  request_id TEXT,
  kind TEXT NOT NULL,
  digest TEXT,
  target_device_id TEXT,             -- The device that made the original request.
  target_request_id TEXT,
  outcome TEXT NOT NULL,             -- JSON: a result or a refusal.
  at INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, seq)
);
CREATE UNIQUE INDEX commands_by_request ON commands (device_id, request_id) WHERE request_id IS NOT NULL;
CREATE INDEX commands_by_target ON commands (target_device_id, target_request_id);

CREATE TABLE conversation_heads (
  conversation_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  foreign_seq INTEGER,               -- First accepted command other than creation.
  move_seq INTEGER,                  -- The open move request.
  package_version INTEGER,           -- The sequence at which the package became ready.
  deleted_seq INTEGER,
  hold TEXT NOT NULL DEFAULT 'none' CHECK (hold IN ('none','user','undecided')),
  writing_run_id TEXT                -- Run whose registered write awaits commit.
);
