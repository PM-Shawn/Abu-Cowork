-- Schema version 28: the person can stop one expert of a run while the run goes on.

-- JSON array of the experts the person stopped, each as the worker names it. Every later attempt of the run gets it.
ALTER TABLE runs ADD COLUMN stopped_experts TEXT;

-- The expert whose tool call waits or acts; NULL for a call of the conversation's own agent.
ALTER TABLE approvals ADD COLUMN expert TEXT;
ALTER TABLE questions ADD COLUMN expert TEXT;
ALTER TABLE external_ops ADD COLUMN expert TEXT;
