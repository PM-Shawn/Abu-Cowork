import { randomUUID } from 'node:crypto';
import type { Store } from './store';

export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;

export type PairingOutcome = 'paired' | 'wrongPassword' | 'expired' | 'replaced';

export interface PairingCodeRow {
  id: string;
  channel: string;
  password_ref: string | null;
  expires_at: number;
}

export interface ActiveCode {
  id: string;
  channel: string;
  password: string;
  expiresAt: number;
}

function close(store: Store, row: PairingCodeRow, outcome: PairingOutcome): void {
  store.db.prepare('UPDATE pairing_codes SET used_at = ?, outcome = ?, password_ref = NULL WHERE id = ?').run(store.now(), outcome, row.id);
  if (row.password_ref) store.secrets.delete(row.password_ref);
}

function outstanding(store: Store): PairingCodeRow[] {
  return store.db.prepare(
    "SELECT id, channel, password_ref, expires_at FROM pairing_codes WHERE kind = 'code' AND used_at IS NULL AND outcome IS NULL",
  ).all() as unknown as PairingCodeRow[];
}

/** Closes codes past their ten minutes; returns the channels that were closed. */
export function expirePairingCodes(store: Store): string[] {
  return store.transaction(() => {
    const expired = outstanding(store).filter((row) => row.expires_at <= store.now());
    for (const row of expired) close(store, row, 'expired');
    return expired.map((row) => row.channel);
  });
}

/** Stores a new code and replaces every code still outstanding; returns the replaced channels. */
export function createPairingCode(store: Store, channel: string, password: string, createdByDeviceId: string | null = null): {
  code: ActiveCode;
  replacedChannels: string[];
} {
  return store.transaction(() => {
    expirePairingCodes(store);
    const replaced = outstanding(store);
    for (const row of replaced) close(store, row, 'replaced');
    const id = randomUUID();
    const passwordRef = store.secrets.put('pairPassword', new TextEncoder().encode(password));
    const expiresAt = store.now() + PAIRING_CODE_TTL_MS;
    store.db.prepare(`
      INSERT INTO pairing_codes (id, kind, channel, password_ref, expires_at, used_at, outcome, created_by_device_id)
      VALUES (?, 'code', ?, ?, ?, NULL, NULL, ?)
    `).run(id, channel, passwordRef, expiresAt, createdByDeviceId);
    return { code: { id, channel, password, expiresAt }, replacedChannels: replaced.map((row) => row.channel) };
  });
}

/** The code waiting on a channel, or undefined when it does not exist, was used or has expired. */
export function activePairingCode(store: Store, channel: string): ActiveCode | undefined {
  expirePairingCodes(store);
  const row = outstanding(store).find((candidate) => candidate.channel === channel);
  if (!row) return undefined;
  return {
    id: row.id,
    channel: row.channel,
    password: new TextDecoder().decode(store.secrets.get(row.password_ref!)),
    expiresAt: row.expires_at,
  };
}

export function currentPairingCode(store: Store): ActiveCode | undefined {
  expirePairingCodes(store);
  const [row] = outstanding(store);
  return row && activePairingCode(store, row.channel);
}

export function activeChannels(store: Store): Set<string> {
  return new Set(outstanding(store).map((row) => row.channel));
}

/** Ends a code after a handshake. Only an outstanding code can end; a second ending throws. */
export function finishPairingCode(store: Store, id: string, outcome: 'paired' | 'wrongPassword'): void {
  store.transaction(() => {
    const row = outstanding(store).find((candidate) => candidate.id === id);
    if (!row) throw new Error('Pairing code is no longer outstanding');
    if (row.expires_at <= store.now()) throw new Error('Pairing code expired');
    close(store, row, outcome);
  });
}
