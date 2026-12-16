-- Schema version 16: the request each cloud task was created by, the create requests their
-- computer abandoned, and the method and the upload of each request receipt.

-- The `tasks.create` that made a conversation: the computer that sent it, its `clientRequestId`
-- and the digest of the whole request. Written once with the task and never changed, also while
-- the task moves between computers: a request sent again after its receipt expired, and an
-- abandon of it, find the task here.
CREATE TABLE task_create_requests (
  device_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  conversation_id TEXT NOT NULL UNIQUE REFERENCES conversations(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, request_id)
);

-- `tasks.abandonCreate`: a `tasks.create` with this `clientRequestId` from this device creates no
-- task. Kept for as long as the server keeps its data, so neither the upload the request names nor
-- the task it may have made outlives the record.
CREATE TABLE abandoned_task_creates (
  device_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  abandoned_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, request_id)
);

-- The method a receipt answers, and the upload an `uploads.*` receipt belongs to: an abandon
-- removes the receipt of its create request only, and a restore removes the receipts of uploads
-- the restored data does not hold.
ALTER TABLE request_results ADD COLUMN method TEXT;
ALTER TABLE request_results ADD COLUMN upload_id TEXT;
