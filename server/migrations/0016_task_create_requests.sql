-- Schema version 16: the request each cloud task was created by, and the create requests their computer abandoned.

-- The `clientRequestId` of the `tasks.create` that made the conversation, with `origin_device_id`
-- the computer that sent it: a request sent again after its receipt expired finds its task here.
ALTER TABLE conversations ADD COLUMN create_request_id TEXT;
CREATE UNIQUE INDEX conversations_create_request ON conversations(origin_device_id, create_request_id)
  WHERE create_request_id IS NOT NULL;

-- `tasks.abandonCreate`: a `tasks.create` with this `clientRequestId` from this device creates no
-- task. Kept for as long as the server keeps its data, so neither the upload the request names nor
-- the task it may have made outlives the record.
CREATE TABLE abandoned_task_creates (
  device_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  abandoned_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, request_id)
);
