CREATE TABLE metadata (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_timestamp INTEGER NOT NULL,
    grant_count INTEGER NOT NULL
);
INSERT INTO metadata VALUES (1, 0, 0);
CREATE TABLE servers (owner TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE grants (
    owner TEXT NOT NULL REFERENCES servers(owner),
    device TEXT NOT NULL,
    PRIMARY KEY (owner, device)
) WITHOUT ROWID;
CREATE INDEX grants_by_device ON grants(device);
CREATE TRIGGER grant_added AFTER INSERT ON grants BEGIN
    UPDATE metadata SET grant_count = grant_count + 1 WHERE id = 1;
END;
CREATE TRIGGER grant_removed AFTER DELETE ON grants BEGIN
    UPDATE metadata SET grant_count = grant_count - 1 WHERE id = 1;
END;
CREATE TABLE domains (host TEXT PRIMARY KEY, record TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE nonces (nonce TEXT PRIMARY KEY, expiry INTEGER NOT NULL) WITHOUT ROWID;
CREATE INDEX nonces_by_expiry ON nonces(expiry);
PRAGMA user_version = 1;
