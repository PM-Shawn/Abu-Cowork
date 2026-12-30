import { RpcErrorCode, type ConversationNow } from '@abu/protocol';
import { RpcFailure } from '../link/rpcFailure';
import { getDevice } from '../store/devices';
import { DATA_EPOCH_SQL, getSetting, locationRevisionKey } from '../store/settings';
import type { Store } from '../store/store';
import type { Hold } from './inputs';

export function locationRevision(store: Pick<Store, 'db'>, id: string): number {
  return Number(store.db.prepare('SELECT value FROM settings WHERE key=?').get(locationRevisionKey(id))?.value ?? 0);
}

/** A person's request to the conversation settles that it is here, where a restored backup only said so. */
export function confirmPlace(store: Pick<Store, 'db'>, id: string): void {
  store.db.prepare(`UPDATE conversations SET location_epoch=${DATA_EPOCH_SQL} WHERE id=? AND location='cloud'`).run(id);
}

/** Refuses a request to a conversation that is not in the cloud. */
export function requireHere(store: Pick<Store, 'db'>, id: string): void {
  if (!store.db.prepare("SELECT 1 FROM conversations WHERE id=? AND location='cloud' AND deleted_at IS NULL").get(id)) {
    throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
  }
}

/** Whether the conversation was deleted, one the server never had included. */
export function isDeleted(store: Pick<Store, 'db'>, id: string): boolean {
  return store.db.prepare(`SELECT 1 FROM conversations WHERE id=? AND deleted_at IS NOT NULL
    UNION ALL SELECT 1 FROM conversation_heads WHERE conversation_id=? AND deleted_seq IS NOT NULL`).get(id, id) !== undefined;
}

/** Part of the command that deletes the conversation: nothing makes one under this id any more. */
export function markDeleted(store: Pick<Store, 'db'>, id: string): void {
  store.db.prepare('UPDATE conversation_heads SET deleted_seq = COALESCE(deleted_seq, seq) WHERE conversation_id = ?').run(id);
}

interface Place { location: string; device_id: string | null; location_epoch: string | null; content_revision: number; deleted_at: number | null }
interface Head { seq: number; hold: Hold; deleted_seq: number | null }

function writerOf(place: Place | undefined, dataEpoch: string, deviceId: string): Pick<ConversationNow, 'writer' | 'fromBackup'> {
  if (!place) return { writer: 'none', fromBackup: false };
  const current = place.location_epoch === dataEpoch;
  if (place.location === 'cloud') return { writer: 'cloud', fromBackup: !current };
  if (place.device_id === deviceId) return { writer: current ? 'caller' : 'callerStale', fromBackup: false };
  return { writer: current ? 'other' : 'stale', fromBackup: false };
}

/** What the server knows about the conversation at this moment, as the device `deviceId` sees it. */
export function conversationNow(store: Store, deviceId: string, conversationId: string): ConversationNow {
  const { db } = store;
  const device = getDevice(store, deviceId);
  if (!device) throw new Error(`The device ${deviceId} is not paired`);
  const row = db.prepare('SELECT location, device_id, location_epoch, content_revision, deleted_at FROM conversations WHERE id = ?')
    .get(conversationId) as unknown as Place | undefined;
  const head = db.prepare('SELECT seq, hold, deleted_seq FROM conversation_heads WHERE conversation_id = ?').get(conversationId) as unknown as Head | undefined;
  const place = row?.deleted_at === null ? row : undefined;
  const dataEpoch = getSetting(store, 'dataEpoch')!;
  const holder = place?.location === 'device' && place.device_id !== null ? db.prepare('SELECT name FROM devices WHERE id = ?').get(place.device_id) : undefined;
  return {
    seq: head?.seq ?? 0,
    contentRevision: row?.content_revision ?? 0,
    locationRevision: locationRevision(store, conversationId),
    dataEpoch,
    pairing: { deviceId, pairedAt: device.pairedAt },
    ...writerOf(place, dataEpoch, deviceId),
    ...(holder && { deviceName: String(holder.name) }),
    hold: head?.hold ?? 'none',
    deleted: !place && (row !== undefined || (head?.deleted_seq ?? null) !== null),
  };
}
