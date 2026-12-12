import { randomUUID } from 'node:crypto';
import type { Notifier, NotifyKind } from '@/core/ports/notifier';
import type { EventLog } from '../link/events';
import type { Store } from '../store/store';
import { deliverToDesktops, type NotifyTarget } from './delivery';

export type { NotifyKind };

// Every notification the server sends goes through here: one `notifications` row per
// target, then the delivery to that target. Phase one routes every kind to the
// desktops' event stream; push registrations belong to phase two and are not read.

export interface NotificationRequest {
  kind: NotifyKind;
  conversationId: string;
  runId?: string;
  text: string;
}

const TARGETS: Record<NotifyKind, readonly NotifyTarget[]> = {
  done: ['desktopEvent'],
  action: ['desktopEvent'],
  failed: ['desktopEvent'],
  scheduleDone: ['desktopEvent'],
  retrying: ['desktopEvent'],
  goalStopped: ['desktopEvent'],
};

export class NotifyRouter {
  private readonly store: Store;
  private readonly events: () => EventLog;

  constructor(store: Store, events: () => EventLog) {
    this.store = store;
    this.events = events;
  }

  /** Stores and delivers the notification; returns its ids, one per target. */
  notify(request: NotificationRequest): string[] {
    return TARGETS[request.kind].map((target) => {
      const id = randomUUID();
      const createdAt = this.store.now();
      this.store.db.prepare(`INSERT INTO notifications (id, conversation_id, run_id, kind, target, state, created_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?)`).run(id, request.conversationId, request.runId ?? null, request.kind, target, createdAt);
      deliverToDesktops(this.store, this.events(), { id, createdAt, ...request });
      return id;
    });
  }

  /**
   * Stores a notification whose words cannot be written yet (no desktop has synced the
   * language), as `pending` rows that `deliverHeld` sends later; they survive a restart.
   */
  hold(request: Omit<NotificationRequest, 'text'>, objective?: string): void {
    for (const target of TARGETS[request.kind]) {
      const id = randomUUID();
      this.store.db.prepare(`INSERT INTO notifications (id, conversation_id, run_id, kind, target, state, created_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?)`).run(id, request.conversationId, request.runId ?? null, request.kind, target, this.store.now());
      // The person can clear or replace the blocked goal before the language arrives.
      if (objective !== undefined) this.store.db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)')
        .run('notification:objective:' + id, objective, this.store.now());
    }
  }

  /** Delivers every held notification of `kinds`, worded now by `text`. */
  deliverHeld(kinds: readonly NotifyKind[], text: (held: Omit<NotificationRequest, 'text'>, objective?: string) => string): void {
    const rows = this.store.db.prepare(`SELECT id, conversation_id, run_id, kind, created_at FROM notifications
      WHERE state = 'pending' AND kind IN (${kinds.map(() => '?').join(', ')}) ORDER BY rowid`).all(...kinds) as Array<{
      id: string; conversation_id: string; run_id: string | null; kind: NotifyKind; created_at: number;
    }>;
    for (const row of rows) {
      const held = { kind: row.kind, conversationId: row.conversation_id, ...(row.run_id === null ? {} : { runId: row.run_id }) };
      const key = 'notification:objective:' + row.id;
      const objective = row.kind === 'goalStopped' ? this.store.db.prepare('SELECT value FROM settings WHERE key=?').get(key) : undefined;
      deliverToDesktops(this.store, this.events(), { id: row.id, createdAt: row.created_at, ...held, text: text(held, objective && String(objective.value)) });
      if (objective) this.store.db.prepare('DELETE FROM settings WHERE key=?').run(key);
    }
  }

  /** The `Notifier` port of the goal driver; the run is the conversation's current one, if any. */
  notifier(currentRun: (conversationId: string) => string | undefined): Notifier {
    return {
      notify: ({ kind, conversationId, text }) => {
        const runId = currentRun(conversationId);
        this.notify({ kind, conversationId, text, ...(runId === undefined ? {} : { runId }) });
      },
    };
  }
}
