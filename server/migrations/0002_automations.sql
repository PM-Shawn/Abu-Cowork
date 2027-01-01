ALTER TABLE runs ADD COLUMN run_permission_ceiling TEXT;
ALTER TABLE triggers ADD COLUMN webhook_secret_id TEXT REFERENCES secrets(id);
ALTER TABLE schedules ADD COLUMN release_device_id TEXT;
ALTER TABLE triggers ADD COLUMN release_device_id TEXT;
ALTER TABLE trigger_runs ADD COLUMN record TEXT;
ALTER TABLE schedule_runs ADD COLUMN record TEXT;
CREATE INDEX schedules_due ON schedules(location, paused, next_run_at);
CREATE INDEX schedule_runs_history ON schedule_runs(schedule_id, started_at DESC);
CREATE INDEX trigger_runs_history ON trigger_runs(trigger_id, started_at DESC);
