-- Schema version 21: what the tools of a run write into the library (`library.commit`). The row is
-- saved before the first file changes, so a daemon that stops half way finishes the write when it
-- starts, and a step that runs again gets the result it had. `changes` holds the path, the digest
-- before and the digest after of every file; the contents wait in `library-staging/<run_id>/`.
CREATE TABLE library_commits (
  tool_use_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  input_digest TEXT NOT NULL,
  changes TEXT NOT NULL,
  result TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'started' CHECK (state IN ('started', 'completed')),
  created_at INTEGER NOT NULL
);
CREATE INDEX library_commits_run ON library_commits(run_id);
