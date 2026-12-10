CREATE INDEX conversation_mirrors_by_device ON conversation_mirrors(device_id);

CREATE TABLE mirror_chunks (
  device_id TEXT NOT NULL REFERENCES devices(id),
  transfer_id TEXT NOT NULL,
  offset INTEGER NOT NULL CHECK (offset>=0),
  data BLOB NOT NULL CHECK (length(data) BETWEEN 1 AND 6291456),
  PRIMARY KEY(device_id,offset)
);

CREATE TABLE handoff_packages (
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  offset INTEGER NOT NULL CHECK (offset>=0 AND offset<67108864 AND offset%8388608=0),
  data BLOB NOT NULL CHECK (length(data) BETWEEN 1 AND 8388608),
  PRIMARY KEY (conversation_id, offset)
);
