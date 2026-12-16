-- Schema version 15: when a backup archive was finished and saved, and the order backups were made in.

-- The time the archive was renamed into place; a manual backup is kept for a day from it.
ALTER TABLE backups ADD COLUMN completed_at INTEGER NOT NULL DEFAULT 0;
UPDATE backups SET completed_at = created_at;

-- The time a computer reported the manual backup saved where its user chose; the archive is then
-- removed once no download reads it.
ALTER TABLE backups ADD COLUMN saved_at INTEGER;

-- The computer that asked for a manual backup: the one that downloads it and reports it saved.
-- Automatic backups and those made on the server's command line name none.
ALTER TABLE backups ADD COLUMN device_id TEXT;

-- Each backup takes the next number of the setting `backupSequence`, which only grows: removing
-- backups or setting the clock back leaves it as it is, so the highest number is the newest backup.
ALTER TABLE backups ADD COLUMN sequence INTEGER NOT NULL DEFAULT 0;
UPDATE backups SET sequence = (
  SELECT numbered.position + COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'backupSequence'), 0)
  FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) AS position FROM backups) AS numbered
  WHERE numbered.id = backups.id
);
INSERT INTO settings (key, value, updated_at)
  SELECT 'backupSequence', CAST(MAX(sequence) AS TEXT), 0 FROM backups WHERE true HAVING COUNT(*) > 0
  ON CONFLICT (key) DO UPDATE SET value = CAST(MAX(CAST(value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT);
CREATE UNIQUE INDEX backups_sequence ON backups(sequence);
