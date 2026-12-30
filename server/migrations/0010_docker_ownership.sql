-- Schema version 10: the data directory identity and ownership of existing Docker environments.
INSERT INTO settings(key, value, updated_at) VALUES ('dataDirectoryId', lower(hex(randomblob(16))), 0);

ALTER TABLE conversations ADD COLUMN docker_legacy_name INTEGER NOT NULL DEFAULT 0 CHECK (docker_legacy_name IN (0, 1));

-- Only environments recorded before this migration may own an unqualified Docker name.
UPDATE conversations SET docker_legacy_name = 1
WHERE id IN (SELECT conversation_id FROM runs WHERE env_state != 'none');
