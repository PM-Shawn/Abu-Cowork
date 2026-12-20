import { events, RpcErrorCode } from '@abu/protocol';
import type { z } from 'zod';
import { getSetting, setSetting } from '../store/settings';
import type { Store } from '../store/store';
import { RpcFailure } from './rpcFailure';
import { LiveViewers } from './liveOutput';

/** Events are kept for 7 days; a client that missed more re-reads its lists (tech plan §8.1). */
export const EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export type EventType = keyof typeof events;

export interface EventRecord {
  seq: number;
  type: string;
  conversationId?: string;
  payload: unknown;
}

export interface EventLog {
  viewers: LiveViewers;
  /** Stores the event and hands it to every listener; returns its `seq`. */
  publishEvent<T extends EventType>(type: T, conversationId: string | null, payload: z.input<(typeof events)[T]>): number;
  currentSeq(): number;
  /** Events after `since`; throws `eventsExpired` when some of them are no longer kept. */
  since(since: number): EventRecord[];
  listen(listener: (event: EventRecord) => void): () => void;
  prune(): void;
}

interface EventRow {
  seq: number;
  type: string;
  conversation_id: string | null;
  payload: string;
}

function toRecord(row: EventRow): EventRecord {
  return {
    seq: row.seq,
    type: row.type,
    ...(row.conversation_id === null ? {} : { conversationId: row.conversation_id }),
    payload: JSON.parse(row.payload),
  };
}

export function createEventLog(store: Store): EventLog {
  const listeners = new Set<(event: EventRecord) => void>();

  const currentSeq = () => {
    const row = store.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get() as { seq: number } | undefined;
    return row?.seq ?? 0;
  };

  const prune = () => {
    store.transaction(() => {
      const cutoff = store.now() - EVENT_RETENTION_MS;
      const last = store.db.prepare('SELECT MAX(seq) AS seq FROM events WHERE created_at < ?').get(cutoff) as { seq: number | null };
      if (last.seq === null) return;
      store.db.prepare('DELETE FROM events WHERE seq <= ?').run(last.seq);
      setSetting(store, 'eventsPrunedThrough', String(last.seq));
    });
  };

  return {
    viewers: new LiveViewers(),
    publishEvent(type, conversationId, payload) {
      const schema = events[type] as z.ZodType;
      if (!schema) throw new Error(`Unknown event type ${type}`);
      const checked = schema.parse(payload);
      // Sent to the devices connected now and not kept: a device that connects later reads the lists.
      if (type === 'conversation.output' || type === 'library.changed' || type === 'settings.changed' || type === 'device.remoteControlChanged') {
        const seq = currentSeq();
        for (const listener of listeners) listener({ seq, type, payload: checked,
          ...(type === 'conversation.output' && conversationId !== null ? { conversationId } : {}) });
        return seq;
      }
      return store.transaction(() => {
        const result = store.db.prepare('INSERT INTO events (type, conversation_id, payload, created_at) VALUES (?, ?, ?, ?)')
          .run(type, conversationId, JSON.stringify(checked), store.now());
        const record: EventRecord = {
          seq: Number(result.lastInsertRowid),
          type,
          ...(conversationId === null ? {} : { conversationId }),
          payload: checked,
        };
        // Register all deliveries before any listener can publish another event.
        for (const listener of listeners) {
          store.afterCommit(() => { if (listeners.has(listener)) listener(record); }, 'event');
        }
        return record.seq;
      });
    },
    currentSeq,
    since(since) {
      prune();
      const prunedThrough = Number(getSetting(store, 'eventsPrunedThrough') ?? '0');
      if (since < prunedThrough) {
        throw new RpcFailure(RpcErrorCode.eventsExpired, 'Events older than 7 days are gone; read the lists again');
      }
      return (store.db.prepare("SELECT seq, type, conversation_id, payload FROM events WHERE seq > ? AND type != 'library.changed' ORDER BY seq").all(since) as unknown as EventRow[])
        .map(toRecord);
    },
    listen(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    prune,
  };
}
