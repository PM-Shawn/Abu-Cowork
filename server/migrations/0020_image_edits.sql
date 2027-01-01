-- Schema version 20: the image edits people submitted with a message (`tasks.send`). `request_id`
-- is the id of that message. One edit is one paid request: 'started' is written before the
-- request leaves, with the tool use that sends it.
CREATE TABLE image_edits (
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  request_id TEXT NOT NULL,
  request TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'submitted' CHECK (state IN ('submitted', 'started', 'completed', 'failed')),
  tool_use_id TEXT,
  output_path TEXT,
  failure TEXT,
  PRIMARY KEY (conversation_id, request_id)
);
