import type { Store } from '../store/store';
import { endInput, unconfirmedInputs } from './inputs';
import { activeHandoff, pendingKey } from './moves';
import type { RunService } from './runs';

/** The conversations a device has a part in: those it holds, those moving to it, and those with messages it was given and has not confirmed. */
function conversationsOf({ db }: Pick<Store, 'db'>, deviceId: string): string[] {
  const moves = pendingKey('');
  return db.prepare(`SELECT id FROM conversations WHERE location = 'device' AND device_id = ? AND deleted_at IS NULL
    UNION SELECT substr(key, ?) FROM settings WHERE substr(key, 1, ?) = ? AND updated_by_device_id = ?
    UNION SELECT conversation_id FROM inputs WHERE state = 'handed' AND received_at IS NULL AND holder = ?`)
    .all(deviceId, moves.length + 1, moves.length, moves, deviceId, deviceId).map(row => String(row.id));
}

/**
 * The devices are about to be removed, in the caller's transaction: what each of them had a part in
 * waits for the person. Every other conversation goes on as it does. A deleted conversation keeps
 * nothing for a computer that will not come for it.
 */
export function leaveDevices(store: Store, runs: RunService, deviceIds: readonly string[]): void {
  for (const deviceId of deviceIds) {
    for (const id of conversationsOf(store, deviceId)) {
      const place = store.db.prepare('SELECT location, device_id, deleted_at FROM conversations WHERE id = ?').get(id);
      const unconfirmed = unconfirmedInputs(store, id, deviceId);
      if (!place || place.deleted_at !== null) {
        for (const row of unconfirmed) endInput(store, row);
        continue;
      }
      const holds = place.location === 'device' && place.device_id === deviceId;
      // The notice of a move that failed earlier is all that a finished one leaves.
      if (holds || unconfirmed.length > 0 || activeHandoff(store, id)?.deviceId === deviceId) runs.leaveDevice(id, deviceId);
    }
  }
}
