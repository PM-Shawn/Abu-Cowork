import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { addressLabelOf, endpointIdOf, generateEd25519, packKey, unpackKey, type Ed25519Key } from '../link/keys';
import { getSetting, setSetting } from './settings';
import type { Store } from './store';

export interface ServerIdentity {
  /** The server's iroh identity; its public key is the EndpointId. */
  endpointKey: Ed25519Key;
  endpointId: string;
  /** Separate key that owns the server's subdomain (tech plan §7). */
  addressKey: Ed25519Key;
  addressLabel: string;
  serverId: string;
  name: string;
  primaryRelay: string | undefined;
}

interface IdentityRow {
  endpoint_secret_ref: string;
  endpoint_id: string;
  address_key_ref: string;
  address_label: string;
  name: string;
  primary_relay: string | null;
}

function load(store: Store, row: IdentityRow): ServerIdentity {
  const endpointKey = unpackKey(store.secrets.get(row.endpoint_secret_ref));
  const addressKey = unpackKey(store.secrets.get(row.address_key_ref));
  if (endpointIdOf(endpointKey.publicKey) !== row.endpoint_id) throw new Error('Server identity key does not match its EndpointId');
  return {
    endpointKey,
    endpointId: row.endpoint_id,
    addressKey,
    addressLabel: row.address_label,
    serverId: row.endpoint_id,
    name: row.name,
    primaryRelay: row.primary_relay ?? undefined,
  };
}

/**
 * Returns the server identity, creating it on the first start: the iroh key, the address key,
 * the first address generation and the data epoch.
 */
export function createServerIdentity(store: Store, name = hostname()): ServerIdentity {
  return store.transaction(() => {
    const existing = store.db.prepare('SELECT * FROM server_identity WHERE id = 1').get() as IdentityRow | undefined;
    if (existing) return load(store, existing);

    const endpointKey = generateEd25519();
    const addressKey = generateEd25519();
    const endpointRef = store.secrets.put('endpointKey', packKey(endpointKey));
    const addressRef = store.secrets.put('addressKey', packKey(addressKey));
    store.db.prepare(`
      INSERT INTO server_identity (id, endpoint_secret_ref, endpoint_id, address_key_ref, address_label, name, primary_relay, created_at)
      VALUES (1, ?, ?, ?, ?, ?, NULL, ?)
    `).run(endpointRef, endpointIdOf(endpointKey.publicKey), addressRef, addressLabelOf(addressKey.publicKey), name, store.now());
    if (getSetting(store, 'dataEpoch') === undefined) setSetting(store, 'dataEpoch', randomUUID());
    if (getSetting(store, 'addressGeneration') === undefined) setSetting(store, 'addressGeneration', '1');
    return load(store, store.db.prepare('SELECT * FROM server_identity WHERE id = 1').get() as unknown as IdentityRow);
  });
}

export function setPrimaryRelay(store: Store, relay: string | null): void {
  store.db.prepare('UPDATE server_identity SET primary_relay = ? WHERE id = 1').run(relay);
}
