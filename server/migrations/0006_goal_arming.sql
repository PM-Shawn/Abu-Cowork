-- Schema version 6: the goal a run started under, the baseline of each automatic goal round
-- (when it started and how many non-manage_goal tool calls existed then), and the goal revision
-- at which the person last armed the conversation's goal.

ALTER TABLE runs ADD COLUMN goal_id TEXT;
ALTER TABLE runs ADD COLUMN goal_revision INTEGER;
ALTER TABLE runs ADD COLUMN goal_round_started_at INTEGER;
ALTER TABLE runs ADD COLUMN goal_round_tool_calls INTEGER;
ALTER TABLE goal_state ADD COLUMN armed_revision INTEGER;
