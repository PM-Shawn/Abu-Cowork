-- Schema version 4: when the files of a deleted conversation were removed. The storage sweep
-- takes up a deleted conversation only while this is NULL.

ALTER TABLE conversations ADD COLUMN files_deleted_at INTEGER;
