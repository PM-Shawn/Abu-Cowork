import { CloudHostError, isConnectionLoss } from './bridge';
import type { CloudConnection } from './connection';

/**
 * Keeps a list of this computer the same on its server: sent after a connection, after each change
 * that `watch` tells of, and before a request that starts a run. `send` sends the list as it is
 * then, and may find that there is nothing to send.
 */
export interface ListSync {
  /** Resolves once the list as it is now has been sent, or could not be. */
  upToDate(): Promise<void>;
  stop(): void;
}

export function startListSync(connection: CloudConnection, { what, send, watch }: {
  /** The list, for the console. */
  what: string;
  send: () => Promise<void>;
  watch: (changed: () => void) => (() => void)[];
}): ListSync {
  let running: Promise<void> | undefined;
  let next: Promise<void> | undefined;

  /** A task starts with the list the server has when this one cannot be sent. */
  const report = (error: unknown) => {
    if (isConnectionLoss(error)) return;
    console.error(`[cloud] sending the ${what} of this computer failed`, error instanceof CloudHostError ? error.code : '', error);
  };

  function upToDate(): Promise<void> {
    // One that has begun may have read the list before the latest change.
    next ??= (running ?? Promise.resolve()).then(() => {
      next = undefined;
      running = send().then(undefined, report).finally(() => { running = undefined; });
      return running;
    });
    return next;
  }

  const changed = () => { void upToDate(); };
  let hello = connection.connectionClock()?.hello;
  const stops = [
    connection.beforeRuns(upToDate),
    connection.subscribe(() => {
      const now = connection.connectionClock()?.hello;
      if (now === hello) return;
      hello = now;
      if (now) changed();
    }),
    ...watch(changed),
  ];
  if (hello) changed();
  return { upToDate, stop: () => { for (const stop of stops) stop(); } };
}
