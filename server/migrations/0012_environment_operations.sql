-- The driver may have changed the container before the daemon received its reply.
ALTER TABLE task_environments ADD COLUMN operation TEXT
  CHECK (operation IN ('create', 'recreate', 'resume'));
UPDATE task_environments SET operation='create' WHERE state='creating';
-- An interrupted first creation may have no run pointing at its container yet.
ALTER TABLE task_environments ADD COLUMN last_status TEXT
  CHECK (last_status IN ('running', 'paused', 'reclaimed', 'missing', 'foreign'));

-- A continuation cannot replace its lost layer, even after the allocation is removed.
ALTER TABLE runs ADD COLUMN environment_loss TEXT CHECK (environment_loss IN ('missing', 'foreign'));
