import type { ConversationMeta } from '@/core/session/conversationStorage';
import type { CloudSnapshot } from './connection';

export type InterruptedEntry = Pick<ConversationMeta, 'title' | 'readOnly' | 'importedFrom'>;

export interface InterruptionPromptDeps {
  connection: { subscribe: (listener: () => void) => () => void; getSnapshot: () => Pick<CloudSnapshot, 'status'> };
  /** Conversations a sleep or a quit of this computer interrupted, as the main process recorded them. */
  list: () => Promise<string[]>;
  dismiss: (conversationId: string) => Promise<unknown>;
  /** Calls `listener` when the computer wakes up from sleep; returns the way to stop. */
  onWake: (listener: () => void) => () => void;
  entry: (conversationId: string) => Promise<InterruptedEntry | undefined>;
  canHandOff: (conversationId: string, entry: InterruptedEntry) => boolean;
  /** Offers 「交给云端继续」 for the conversation. */
  prompt: (conversationId: string, title: string) => void;
}

/**
 * Offers 「交给云端继续」 for each conversation a sleep or a quit interrupted, once the server is
 * connected: when the app opens, and when the computer wakes up. Every record is cleared once it is
 * decided with the connection unchanged since the check began, so each interruption is offered
 * once; with no server paired the records are cleared unoffered.
 */
export function watchInterruptions(deps: InterruptionPromptDeps): () => void {
  let stopped = false;
  let checks: Promise<void> = Promise.resolve();
  const check = async () => {
    const status = deps.connection.getSnapshot().status;
    if (stopped || (status !== 'connected' && status !== 'unpaired')) return;
    for (const id of await deps.list()) {
      if (stopped) return;
      const entry = status === 'connected' ? await deps.entry(id) : undefined;
      // A connection that changed meanwhile leaves the rest for the next check, where it is decided again.
      if (stopped || deps.connection.getSnapshot().status !== status) return;
      if (entry && deps.canHandOff(id, entry)) deps.prompt(id, entry.title);
      await deps.dismiss(id);
    }
  };
  // One check at a time, so a wake that arrives during a check offers nothing twice.
  const queue = () => {
    checks = checks.then(check, check);
  };
  let lastStatus = deps.connection.getSnapshot().status;
  const unsubscribe = deps.connection.subscribe(() => {
    const status = deps.connection.getSnapshot().status;
    if (status !== lastStatus && (status === 'connected' || status === 'unpaired')) queue();
    lastStatus = status;
  });
  const stopWake = deps.onWake(() => {
    if (deps.connection.getSnapshot().status === 'connected') queue();
  });
  queue();
  return () => {
    stopped = true;
    unsubscribe();
    stopWake();
  };
}
