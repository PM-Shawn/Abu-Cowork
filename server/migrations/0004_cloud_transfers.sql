-- Schema version 4: the revision of a conversation's results, which a write-back receipt names;
-- uploads that are being committed and when each was last used; and every finished
-- cloudFolders.files.put.

ALTER TABLE conversations ADD COLUMN result_revision INTEGER NOT NULL DEFAULT 0 CHECK (result_revision >= 0);

CREATE TABLE uploads_next (
  id TEXT PRIMARY KEY,
  client_request_id TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('task', 'handoff', 'cloudFolder')),
  target_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('open', 'committing', 'committed', 'aborted')),
  total_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  committed_at INTEGER,
  last_active_at INTEGER NOT NULL
);
INSERT INTO uploads_next (id, client_request_id, device_id, purpose, target_id, state, total_bytes, created_at, committed_at, last_active_at)
  SELECT id, client_request_id, device_id, purpose, target_id, state, total_bytes, created_at, committed_at, created_at FROM uploads;
DROP TABLE uploads;
ALTER TABLE uploads_next RENAME TO uploads;

-- Kept for the life of its folder: a repeated request is answered from here and changes nothing.
-- `publishing` records the file's temporary name before the same-directory rename. The
-- temporary name is cleared once the file is `published`.
CREATE TABLE cloud_folder_puts (
  device_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  folder_id TEXT NOT NULL REFERENCES cloud_folders(id),
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  transfer_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('publishing', 'published')),
  temp_name TEXT CHECK ((state = 'publishing') = (temp_name IS NOT NULL)),
  PRIMARY KEY (device_id, request_id)
);
