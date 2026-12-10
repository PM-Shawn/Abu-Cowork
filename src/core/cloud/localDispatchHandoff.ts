const handoffs = new Map<string, symbol>();
const dispatches = new Map<string, Map<Promise<void>, Promise<void>>>();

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
  const active = dispatches.get(conversationId);
  return {
    prepared: Promise.all(active?.values() ?? []).then(() => undefined),
    settled: Promise.all(active?.keys() ?? []).then(() => undefined),
    release: () => {
      if (handoffs.get(conversationId) === handoff) handoffs.delete(conversationId);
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
