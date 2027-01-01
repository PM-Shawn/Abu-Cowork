-- One allocation per conversation, including unfinished creates and removals.
CREATE TABLE task_environments (
  env_id TEXT PRIMARY KEY CHECK (env_id = conversation_id),
  conversation_id TEXT NOT NULL UNIQUE REFERENCES conversations(id),
  options TEXT NOT NULL CHECK (json_valid(options) AND json_type(options) = 'object'),
  state TEXT NOT NULL CHECK (state IN ('creating', 'ready', 'deleting'))
) STRICT;

CREATE TRIGGER task_environment_binding
BEFORE UPDATE OF env_id, conversation_id, options ON task_environments
BEGIN
  SELECT RAISE(ABORT, 'Environment binding is immutable');
END;

CREATE TRIGGER task_environment_removal
BEFORE UPDATE OF state ON task_environments
WHEN OLD.state = 'deleting' AND NEW.state != 'deleting'
BEGIN
  SELECT RAISE(ABORT, 'Environment removal is pending');
END;

-- The previous owner cannot regain a layer even if a round trip restores the same folder.
CREATE TRIGGER task_environment_owner_changed
AFTER UPDATE OF location, workspace_kind, workspace_id, deleted_at ON conversations
WHEN OLD.location IS NOT NEW.location OR OLD.workspace_kind IS NOT NEW.workspace_kind
  OR OLD.workspace_id IS NOT NEW.workspace_id OR OLD.deleted_at IS NOT NEW.deleted_at
BEGIN
  UPDATE task_environments SET state = 'deleting' WHERE conversation_id = NEW.id;
END;

-- Older flag-only entries need the runtime parameters available at startup.
INSERT INTO task_environments(env_id, conversation_id, options, state)
SELECT c.id, c.id, s.value, 'deleting' FROM conversations c
JOIN settings s ON s.key = 'run:remove-environment:' || c.id WHERE s.value != 'true';
DELETE FROM settings WHERE (key GLOB 'run:remove-environment:*' AND value != 'true') OR key = 'restoreEnvironmentCleanup';
