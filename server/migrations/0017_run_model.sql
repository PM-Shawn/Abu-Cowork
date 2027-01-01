-- Schema version 17: the model a run works with, written when it first starts. The conversation's
-- model can change while the run is in progress or waits for the person; the run goes on with its own.
ALTER TABLE runs ADD COLUMN model TEXT;

UPDATE runs SET model = (SELECT model FROM conversations WHERE conversations.id = runs.conversation_id)
WHERE started_at IS NOT NULL;
