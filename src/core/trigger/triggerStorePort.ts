import { createPortSlot } from '@/core/agent/ports/portSlot';
import type { Trigger, TriggerRun } from '@/types/trigger';

export type TriggerRunRecord = TriggerRun;

export interface TriggerStore {
  list(): Trigger[];
  get(id: string): Trigger | undefined;
  upsert(trigger: Trigger): void;
  remove(id: string): void;
  appendRun(run: TriggerRunRecord): void;
  updateRun(id: string, patch: Partial<TriggerRunRecord>): void;
}

const slot = createPortSlot<TriggerStore | undefined>(() => undefined);

export function installTriggerStore(store: TriggerStore): void {
  slot.set(store);
}

export function getTriggerStore(): TriggerStore {
  const store = slot.get();
  if (!store) throw new Error('TriggerStore is not installed');
  return store;
}
