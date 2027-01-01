import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface SecretBox {
  browserInputDigest(content: string): string;
  put(kind: string, plaintext: Uint8Array): string;
  get(id: string): Uint8Array;
  delete(id: string): void;
}

// The data key is `secrets/master.key`, readable only by the server user (tech plan §3.3).
function loadMasterKey(dataDir: string): Buffer {
  const dir = join(dataDir, 'secrets');
  const path = join(dir, 'master.key');
  if (!existsSync(path)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(path, 'wx', 0o600);
    try {
      writeSync(fd, randomBytes(KEY_BYTES));
    } finally {
      closeSync(fd);
    }
  }
  const fd = openSync(path, 'r');
  try {
    const mode = fstatSync(fd).mode & 0o777;
    if (mode !== 0o600) throw new Error(`Refusing ${path}: permissions are ${mode.toString(8)}, expected 600`);
  } finally {
    closeSync(fd);
  }
  const key = readFileSync(path);
  if (key.length !== KEY_BYTES) throw new Error(`Refusing ${path}: expected ${KEY_BYTES} bytes`);
  return key;
}

// Binding the row id and kind as additional data keeps a ciphertext from being replayed under another row.
function aad(id: string, kind: string): Buffer {
  return Buffer.from(`abu-secret/1\n${id}\n${kind}`);
}

export function createSecretBox(db: DatabaseSync, dataDir: string, now: () => number): SecretBox {
  let key: Buffer | undefined;
  const masterKey = () => (key ??= loadMasterKey(dataDir));

  return {
    browserInputDigest(content) {
      const digestKey = createHmac('sha256', masterKey()).update('abu/browser-input-digest/v1').digest();
      return createHmac('sha256', digestKey).update(content).digest('hex');
    },
    put(kind, plaintext) {
      const id = randomUUID();
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv('aes-256-gcm', masterKey(), nonce, { authTagLength: TAG_BYTES });
      cipher.setAAD(aad(id, kind));
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
      db.prepare('INSERT INTO secrets (id, kind, nonce, ciphertext, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, kind, nonce, ciphertext, now());
      return id;
    },
    get(id) {
      const row = db.prepare('SELECT kind, nonce, ciphertext FROM secrets WHERE id = ?').get(id) as
        { kind: string; nonce: Uint8Array; ciphertext: Uint8Array } | undefined;
      if (!row) throw new Error(`Unknown secret ${id}`);
      const sealed = Buffer.from(row.ciphertext);
      const decipher = createDecipheriv('aes-256-gcm', masterKey(), row.nonce, { authTagLength: TAG_BYTES });
      decipher.setAAD(aad(id, row.kind));
      decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
      return new Uint8Array(Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)), decipher.final()]));
    },
    delete(id) {
      db.prepare('DELETE FROM secrets WHERE id = ?').run(id);
    },
  };
}
