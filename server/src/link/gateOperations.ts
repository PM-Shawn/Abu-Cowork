import type { Store } from '../store/store';
import type { Device } from '../store/devices';
import { createServerIdentity } from '../store/identity';
import { GateClient, selfDeployedGate } from './gate';

interface Operation {
  seq: number;
  device_id: string;
  public_key: string;
  action: 'add' | 'remove';
  attempts: number;
  relay_url: string;
}

export function enqueueGateOperation(store: Store, device: Device, action: Operation['action'], gate: GateClient): void {
  store.db.prepare('INSERT INTO gate_operations(device_id,public_key,action,relay_url) VALUES (?,?,?,?)')
    .run(device.deviceId, device.publicKey, action, gate.config.relayUrl);
}

const active = new WeakMap<Store, Map<string, Promise<void>>>();

/** Serial ordering per key keeps an earlier allow from racing a later revocation. */
export function flushGateKey(store: Store, key: string, current: GateClient | undefined): Promise<void> {
  const running = active.get(store) ?? new Map<string, Promise<void>>();
  active.set(store, running);
  const previous = running.get(key);
  const next = previous ? previous.then(drain, drain) : drain();
  const task = next.finally(() => {
    if (running.get(key) === task) running.delete(key);
  });
  running.set(key, task);
  return task;

  async function drain() {
    for (;;) {
      const row = store.db.prepare('SELECT * FROM gate_operations WHERE public_key=? ORDER BY seq LIMIT 1').get(key) as unknown as Operation | undefined;
      if (!row) return;
      const gate = current?.config.relayUrl === row.relay_url ? current :
        new GateClient(selfDeployedGate(row.relay_url), createServerIdentity(store).endpointKey, store.now);
      const [result] = await Promise.allSettled([row.action === 'add' ? gate.addDevice(key) : gate.removeDevice(key)]);
      if (result.status === 'fulfilled') {
        store.db.prepare('DELETE FROM gate_operations WHERE seq=?').run(row.seq);
        continue;
      }
      store.db.prepare('UPDATE gate_operations SET attempts=attempts+1,last_error=? WHERE seq=?').run(String(result.reason), row.seq);
      if (row.action === 'remove') throw result.reason;
      if (row.attempts < 2) continue;
      store.transaction(() => {
        store.db.prepare('UPDATE devices SET removed_at=? WHERE id=? AND removed_at IS NULL').run(store.now(), row.device_id);
        store.db.prepare("UPDATE gate_operations SET action='remove', attempts=0 WHERE seq=?").run(row.seq);
      });
      throw result.reason;
    }
  }
}

export async function flushGateOperations(store: Store, gate: GateClient | undefined): Promise<void> {
  const keys = store.db.prepare('SELECT DISTINCT public_key FROM gate_operations').all();
  const results = await Promise.allSettled(keys.map(row => flushGateKey(store, String(row.public_key), gate)));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}
