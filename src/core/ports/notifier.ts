import { createPortSlot } from '@/core/agent/ports/portSlot';

export type NotifyKind = 'done' | 'action' | 'failed' | 'scheduleDone' | 'retrying' | 'goalStopped';

export interface Notifier {
  notify(n: { kind: NotifyKind; conversationId: string; text: string }): void;
}

const slot = createPortSlot<Notifier | undefined>(() => undefined);

export function installNotifier(impl: Notifier): void {
  slot.set(impl);
}

export function getNotifier(): Notifier {
  const notifier = slot.get();
  if (!notifier) throw new Error('Notifier is not installed');
  return notifier;
}
