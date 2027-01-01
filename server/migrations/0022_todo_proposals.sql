-- Schema version 22: the to-do proposals of cloud tasks (`create_todo`) that no computer has put
-- into its inbox yet. `id` comes from the tool use, so a step that runs again proposes once.
-- `device_id` is the computer whose inbox takes it; null for a run no computer started.
CREATE TABLE todo_proposals (
  id TEXT PRIMARY KEY,
  device_id TEXT,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX todo_proposals_device ON todo_proposals(device_id);
