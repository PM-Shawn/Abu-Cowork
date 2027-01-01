-- Schema version 23: the expert teams each paired computer sends (`teams.sync`), and the team a cloud
-- conversation works with. `device_id` names no paired computer once that one is removed: the team
-- stays for the schedules that use it. `updated_at` is when the computer last changed the team.
CREATE TABLE teams (
  id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  definition TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (id, device_id)
);
CREATE INDEX teams_device ON teams(device_id);
ALTER TABLE conversations ADD COLUMN team_id TEXT;
