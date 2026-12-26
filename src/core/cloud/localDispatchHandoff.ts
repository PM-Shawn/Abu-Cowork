import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useHandoffStore } from './handoffStore';

const handoffs = new Map<string, symbol>();
const listeners = new Set<() => void>();

export function subscribeToHandoffs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A cloud send or a move to the cloud that has not ended: the server may have the work, so a local run could repeat it. */
export function isCloudSendUnfinished(id: string, { sends, uploadRequests } = useCloudTaskStore.getState()): boolean {
  return Boolean(sends[id] || uploadRequests[id] || useHandoffStore.getState().handOvers[id]);
}

let reading: Promise<unknown> | undefined;

/** Until `read` has ended, this window does not know which conversations have an unfinished send. */
export function holdUntilSendsRead(read: Promise<unknown>): void {
  const settled = Promise.allSettled([read]).then(() => {
    if (reading === settled) reading = undefined;
  });
  reading = settled;
}

/** The first read of the unfinished sends after a start; undefined once it has ended. */
export const sendsBeingRead = (): Promise<unknown> | undefined => reading;

export function locallyWritable(id: string, conversation?: { readOnly?: boolean }, index?: { readOnly?: boolean }): boolean {
  return !isConversationHandoffActive(id) && !isCloudSendUnfinished(id) && !conversation?.readOnly && !index?.readOnly;
}

const dispatches = new Map<string, Map<Promise<void>, Promise<void>>>();

/** The end of what runs in the conversation on this computer now; undefined when nothing does. */
export function localRunEnd(conversationId: string): Promise<unknown> | undefined {
  const active = dispatches.get(conversationId);
  return active && Promise.all(active.keys());
}

export function isConversationHandoffActive(conversationId: string): boolean {
  return handoffs.has(conversationId);
}

export function beginConversationHandoff(conversationId: string): {
  prepared: Promise<void>;
  settled: Promise<void>;
  release: () => void;
} {
  if (handoffs.has(conversationId)) throw new Error('This conversation is already moving');
  const handoff = Symbol();
  handoffs.set(conversationId, handoff);
  for (const listener of listeners) listener();
  const active = dispatches.get(conversationId);
  return {
    prepared: Promise.all(active?.values() ?? []).then(() => undefined),
    settled: Promise.all(active?.keys() ?? []).then(() => undefined),
    release: () => {
      if (handoffs.get(conversationId) !== handoff) return;
      handoffs.delete(conversationId);
      for (const listener of listeners) listener();
    },
  };
}

/** Tracks the current turn's preparation through the parent dispatch's final writes. */
export function trackLocalDispatch(conversationId: string, settled: Promise<void>): (() => void) | null {
  if (handoffs.has(conversationId)) return null;
  let markPrepared!: () => void;
  const prepared = new Promise<void>(resolve => { markPrepared = resolve; });
  const active = dispatches.get(conversationId) ?? new Map<Promise<void>, Promise<void>>();
  if (!active.has(settled)) {
    void settled.then(() => {
      active.delete(settled);
      if (active.size === 0) dispatches.delete(conversationId);
    });
  }
  active.set(settled, prepared);
  dispatches.set(conversationId, active);
  return markPrepared;
}
