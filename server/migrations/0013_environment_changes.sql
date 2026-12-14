ALTER TABLE runs RENAME COLUMN environment_loss TO previous_loss;
ALTER TABLE runs ADD COLUMN environment_loss TEXT CHECK (environment_loss IN ('missing', 'foreign', 'changed'));
UPDATE runs SET environment_loss=previous_loss WHERE previous_loss IS NOT NULL;
ALTER TABLE runs DROP COLUMN previous_loss;

ALTER TABLE task_environments RENAME COLUMN last_status TO previous_status;
ALTER TABLE task_environments ADD COLUMN last_status TEXT
  CHECK (last_status IN ('running', 'paused', 'reclaimed', 'missing', 'foreign', 'changed'));
UPDATE task_environments SET last_status=previous_status;
ALTER TABLE task_environments DROP COLUMN previous_status;

-- The only parameter changes are current limits for a recreation and the
-- driver's recorded parameters for a newly committed removal.
DROP TRIGGER task_environment_binding;
CREATE TRIGGER task_environment_binding
BEFORE UPDATE OF env_id, conversation_id, options ON task_environments
WHEN NEW.env_id != OLD.env_id OR NEW.conversation_id != OLD.conversation_id OR NOT (
  (OLD.state='ready' AND NEW.state='ready' AND NEW.operation IS 'recreate'
    AND json_remove(OLD.options,'$.limits')=json_remove(NEW.options,'$.limits'))
  OR (OLD.state!='deleting' AND NEW.state='deleting' AND NEW.last_status IS 'changed')
)
BEGIN
  SELECT RAISE(ABORT, 'Environment binding is immutable');
END;
