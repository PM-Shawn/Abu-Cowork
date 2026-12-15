-- Schema version 14: numbers that grow with each change, whatever the server's clock says.

-- A conversation's revision grows with each event about it (new lines, run states) and with each
-- change of its title, state or time, so a computer reads its copy again exactly when it changed.
ALTER TABLE conversations ADD COLUMN content_revision INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER conversation_revision_event AFTER INSERT ON events
WHEN NEW.conversation_id IS NOT NULL
BEGIN
  UPDATE conversations SET content_revision = content_revision + 1 WHERE id = NEW.conversation_id;
END;

CREATE TRIGGER conversation_revision_change AFTER UPDATE OF title, status, updated_at ON conversations
BEGIN
  UPDATE conversations SET content_revision = content_revision + 1 WHERE id = NEW.id;
END;

-- A conversation with no permission mode of its own shows in its copy the one new tasks take: of
-- the paired desktops' synced settings, the one changed last. A desktop that syncs a permission
-- mode, changes or drops it, and a removed desktop that had synced one, change those copies.
-- Only a desktop's preferences are read as JSON; other settings hold plain text.
CREATE TRIGGER conversation_revision_permission_synced AFTER INSERT ON settings
WHEN CASE WHEN NEW.key GLOB 'migration:preferences:*'
  THEN json_extract(NEW.value, '$.items.permissionMode') IS NOT NULL ELSE 0 END
BEGIN
  UPDATE conversations SET content_revision = content_revision + 1 WHERE permission_mode IS NULL;
END;

CREATE TRIGGER conversation_revision_permission_changed AFTER UPDATE OF value ON settings
WHEN CASE WHEN NEW.key GLOB 'migration:preferences:*'
  THEN json_extract(NEW.value, '$.items.permissionMode') IS NOT json_extract(OLD.value, '$.items.permissionMode') ELSE 0 END
BEGIN
  UPDATE conversations SET content_revision = content_revision + 1 WHERE permission_mode IS NULL;
END;

CREATE TRIGGER conversation_revision_permission_deleted AFTER DELETE ON settings
WHEN CASE WHEN OLD.key GLOB 'migration:preferences:*'
  THEN json_extract(OLD.value, '$.items.permissionMode') IS NOT NULL ELSE 0 END
BEGIN
  UPDATE conversations SET content_revision = content_revision + 1 WHERE permission_mode IS NULL;
END;

CREATE TRIGGER conversation_revision_permission_device_removed AFTER UPDATE OF removed_at ON devices
WHEN OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL AND EXISTS (SELECT 1 FROM settings
  WHERE key = 'migration:preferences:' || NEW.id
    AND CASE WHEN key GLOB 'migration:preferences:*' THEN json_extract(value, '$.items.permissionMode') IS NOT NULL ELSE 0 END)
BEGIN
  UPDATE conversations SET content_revision = content_revision + 1 WHERE permission_mode IS NULL;
END;

-- The latest backup setting change and the latest update rollback when the device paired: a
-- device is told only of the later ones.
ALTER TABLE devices ADD COLUMN backup_change_at_pairing INTEGER NOT NULL DEFAULT 0;
ALTER TABLE devices ADD COLUMN rollback_at_pairing INTEGER NOT NULL DEFAULT 0;
