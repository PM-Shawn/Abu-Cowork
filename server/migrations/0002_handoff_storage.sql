ALTER TABLE conversation_mirrors ADD COLUMN ledger_bytes INTEGER;
CREATE INDEX conversation_mirrors_by_device ON conversation_mirrors(device_id);

CREATE TABLE handoff_packages (
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  offset INTEGER NOT NULL CHECK (offset>=0 AND offset<67108864 AND offset%8388608=0),
  data BLOB NOT NULL CHECK (length(data) BETWEEN 1 AND 8388608),
  PRIMARY KEY (conversation_id, offset)
);

-- Read persisted packages in 8 MiB chunks, up to 64 MiB per package.
WITH RECURSIVE offsets(offset) AS (
  VALUES(0) UNION ALL SELECT offset + 8388608 FROM offsets WHERE offset < 58720256
)
INSERT INTO handoff_packages(conversation_id, offset, data)
SELECT c.id, offsets.offset, substr(CAST(s.value AS BLOB), offsets.offset + 1, 8388608)
FROM settings s JOIN conversations c ON s.key='handoff:ready:' || c.id
CROSS JOIN offsets
WHERE length(CAST(s.value AS BLOB)) BETWEEN offsets.offset + 1 AND 67108864;

UPDATE settings SET value=CASE WHEN length(CAST(value AS BLOB)) <= 67108864 THEN 'ready' ELSE 'diskFull' END
WHERE key GLOB 'handoff:ready:*';

UPDATE events SET type='handoff.pendingChanged', payload=json_object(
  'conversationId', json_extract(payload, '$.conversationId'),
  'deviceId', json_extract(payload, '$.deviceId'),
  'requestId', json_extract(payload, '$.requestId')
) WHERE type='handoff.ready';
