import type { Store } from '../store/store';
import { itemsAwaitingReminder, markReminded, pendingItems, type PendingItem } from './waits';

// A wait is announced once when it starts and once more two hours later (tech plan §13).
// The second notice is due at a time computed from the record's creation, so a server
// restart in between keeps the original time.

export const REMINDER_DELAY_MS = 2 * 60 * 60 * 1000;

export class Reminders {
  private readonly store: Store;
  private readonly remind: (item: PendingItem) => void;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(store: Store, remind: (item: PendingItem) => void) {
    this.store = store;
    this.remind = remind;
  }

  schedule(item: PendingItem): void {
    if (item.kind === 'outcome' || item.rereminded || this.timers.has(item.id)) return;
    const delay = Math.max(0, item.createdAt + REMINDER_DELAY_MS - this.store.now());
    this.timers.set(item.id, setTimeout(() => this.fire(item), delay));
  }

  /** Every pending wait recorded before this start. */
  scheduleAll(): void {
    for (const item of itemsAwaitingReminder(this.store)) this.schedule(item);
  }

  private fire(item: PendingItem): void {
    this.timers.delete(item.id);
    const current = pendingItems(this.store, item.runId).find((pending) => pending.id === item.id);
    if (!current || current.rereminded) return;
    markReminded(this.store, current, 'rereminded_at');
    this.remind(current);
  }

  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
