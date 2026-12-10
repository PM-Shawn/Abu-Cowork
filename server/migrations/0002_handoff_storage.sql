CREATE INDEX conversation_mirrors_by_device ON conversation_mirrors(device_id);

CREATE TABLE mirror_chunks (
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  transfer_id TEXT NOT NULL,
  offset INTEGER NOT NULL CHECK (offset>=0),
  data BLOB NOT NULL CHECK (length(data) BETWEEN 1 AND 6291456),
  PRIMARY KEY(device_id,conversation_id,offset)
);

CREATE TRIGGER remove_device_mirror_chunks AFTER UPDATE OF removed_at ON devices
WHEN NEW.removed_at IS NOT NULL
BEGIN
  DELETE FROM mirror_chunks WHERE device_id=NEW.id;
END;

CREATE TABLE handoff_receipts (
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('accepted','rejected','abandoned')),
  PRIMARY KEY(device_id,request_id)
);

CREATE TABLE handoff_packages (
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  offset INTEGER NOT NULL CHECK (offset>=0 AND offset<67108864 AND offset%8388608=0),
  data BLOB NOT NULL CHECK (length(data) BETWEEN 1 AND 8388608),
  PRIMARY KEY (conversation_id, offset)
);
