-- Schema version 6: the goal a run started under, and the goal revision at which the person last
-- armed the conversation's goal. A run that started before that arming, under another goal or an
-- earlier revision, does not decide what the arming does when it ends.

ALTER TABLE runs ADD COLUMN goal_id TEXT;
ALTER TABLE runs ADD COLUMN goal_revision INTEGER;
ALTER TABLE goal_state ADD COLUMN armed_revision INTEGER;
