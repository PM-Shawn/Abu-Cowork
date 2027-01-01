import type { DaemonChannel } from '../daemonChannel';

/** Tells the daemon of the time in which files of the conversation are written; writes that overlap count as one. */
export function createWriteRegistration(daemon: Pick<DaemonChannel, 'request'>): (work: () => Promise<void>) => Promise<void> {
  let writing = 0;
  let registered: Promise<unknown> = Promise.resolve();
  return async (work) => {
    if (writing++ === 0) registered = daemon.request('ledger.writing', {});
    try {
      await registered;
      await work();
    } finally {
      if (--writing === 0) await daemon.request('ledger.written', {});
    }
  };
}
