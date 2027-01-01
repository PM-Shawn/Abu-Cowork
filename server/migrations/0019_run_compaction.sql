-- A run that compacts its conversation (`tasks.compact`): 'running' until it ends, then how it
-- ended. NULL for every other run.
ALTER TABLE runs ADD COLUMN compaction TEXT CHECK (compaction IN ('running', 'done', 'tooFew', 'failed', 'stopped'));
