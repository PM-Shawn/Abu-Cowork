-- Message folders of attachments committed into a conversation (`.abu-attachments/<message_id>/`).
-- `sent_at` is set by the `tasks.send` that names them; a folder no message named is removed
-- with its manifest rows once it has waited as long as an idle upload (`UPLOAD_IDLE_MS`).
CREATE TABLE attachment_messages (
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  committed_at INTEGER NOT NULL,
  sent_at INTEGER,
  PRIMARY KEY (conversation_id, message_id)
);
