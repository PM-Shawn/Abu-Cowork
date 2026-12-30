import type { EventLog } from '../link/events';
import type { Store } from '../store/store';
import type { NotifyKind } from './router';

// Delivery of one stored notification to one target. Phase one has a single target:
// an event on the server's event log, which every connected desktop receives at once
// and a desktop that connects later reads through `events.subscribe` with `since`.

export type NotifyTarget = 'desktopEvent';

export interface StoredNotification {
  id: string;
  kind: NotifyKind;
  conversationId: string;
  runId?: string;
  text: string;
  createdAt: number;
}

export function deliverToDesktops(store: Store, events: EventLog, notification: StoredNotification): void {
  events.publishEvent('notification', notification.conversationId, {
    notificationId: notification.id,
    conversationId: notification.conversationId,
    ...(notification.runId === undefined ? {} : { runId: notification.runId }),
    kind: notification.kind,
    text: notification.text,
    createdAt: notification.createdAt,
  });
  store.db.prepare("UPDATE notifications SET state = 'sent', sent_at = ? WHERE id = ?").run(store.now(), notification.id);
}
