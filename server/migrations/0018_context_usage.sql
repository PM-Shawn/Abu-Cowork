-- Schema version 18: what the last model request of a cloud conversation took of the context
-- window (JSON, `contextUsage` of the protocol), so a computer that opens it later shows the same.
ALTER TABLE conversations ADD COLUMN context_usage TEXT;
