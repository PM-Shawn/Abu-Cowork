import type { Store } from '../store/store';
import { itemsAwaitingReminder, markReminded, pendingItems, type PendingItem } from './waits';

// A wait is announced once when it starts and once more two hours later (tech plan §13).
// The second notice is due two hours after the first went out, a time computed from the
// records, so a server restart in between keeps it. A first notice held until a desktop
// synced its settings moves the second with it.

export const REMINDER_DELAY_MS = 2 * 60 * 60 * 1000;

export class Reminders {
  private readonly store: Store;
  /** Sends the second notice; false when it has to wait (no synced settings), and `scheduleAll` tries again. */
  private readonly remind: (item: PendingItem) => boolean;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(store: Store, remind: (item: PendingItem) => boolean) {
    this.store = store;
    this.remind = remind;
  }

  schedule(item: PendingItem): void {
    if (item.kind === 'outcome' || item.rereminded) return;
    const current = this.timers.get(item.id);
    if (current) clearTimeout(current);
    const delay = Math.max(0, (item.remindedAt ?? item.createdAt) + REMINDER_DELAY_MS - this.store.now());
    this.timers.set(item.id, setTimeout(() => this.fire(item), delay));
  }

  /** Every pending wait recorded before this start. */
  scheduleAll(): void {
    for (const item of itemsAwaitingReminder(this.store)) this.schedule(item);
  }

  private fire(item: PendingItem): void {
    this.timers.delete(item.id);
    const current = pendingItems(this.store, item.runId).find((pending) => pending.id === item.id);
    // A wait whose first notice is still held gets its second after that one.
    if (!current || current.rereminded || current.remindedAt === null) return;
    if (!this.remind(current)) return;
    markReminded(this.store, current, 'rereminded_at');
  }

  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
