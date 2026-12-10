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
