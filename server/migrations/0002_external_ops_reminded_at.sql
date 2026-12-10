-- Schema version 2: when the first notice of an operation waiting on the person went out.
-- NULL while it waits for a desktop to sync its settings, so the notice survives a restart.

ALTER TABLE external_ops ADD COLUMN reminded_at INTEGER;
