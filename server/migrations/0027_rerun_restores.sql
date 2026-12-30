-- Schema version 27: a conversation that runs again from an earlier message takes back what the later turns changed in its files.

-- The files a `tasks.rerun` restores. `restoring`: the files are written and the request has not
-- taken effect, so they go back at the next start. `awaitingComputer`: the request has taken
-- effect, and the computer the folder came from still has to restore its own files.
CREATE TABLE rerun_restores (
  conversation_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('restoring','awaitingComputer')),
  workspace_id TEXT NOT NULL,       -- The folder of the files, as `file_manifests` names it.
  files TEXT NOT NULL,              -- JSON: each path with what it held before and what it holds after.
  created_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, request_id)
);

-- The last run whose results the computer had written back, or had with the folder it sent.
ALTER TABLE conversations ADD COLUMN applied_run_id TEXT;
