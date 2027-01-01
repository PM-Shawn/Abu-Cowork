-- The server's `dataEpoch` when the conversation's location last changed. A location whose
-- number differs from the current one comes from the backup a restore installed.
ALTER TABLE conversations ADD COLUMN location_epoch TEXT;
-- The places of the conversations the server already holds were set under its current number;
-- a server with no number yet leaves them empty.
UPDATE conversations SET location_epoch=(SELECT value FROM settings WHERE key='dataEpoch');
