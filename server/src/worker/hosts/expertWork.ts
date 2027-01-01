import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';

/** The tool calls an expert has under way, and how many of them wait for the person. */
interface Expert { calls: number; waiting: number }

/**
 * Tells the server whether an expert is at work, so that it reads the files and the messages of a run whose page waits
 * for the person only once nothing changes them. An expert is at rest while every tool call it has under way waits for
 * the person. `written` settles once what the run has recorded so far is on disk.
 */
export function createExpertWork(report: (working: boolean) => void, written: () => Promise<void>) {
  const experts = new Set<Expert>();
  const current = new AsyncLocalStorage<Expert>();
  let reported = false;
  let changes = 0;
  let resting = false;

  const working = () => [...experts].some(expert => expert.calls === 0 || expert.waiting < expert.calls);

  async function rest(): Promise<void> {
    resting = true;
    for (let seen = -1; seen !== changes && !working();) {
      seen = changes;
      // The next expert of a batch starts in the turn that ends the one before it.
      await nextTurn();
      // A write that failed ends the run at its next save.
      await Promise.allSettled([written()]);
    }
    resting = false;
    if (working()) return;
    reported = false;
    report(false);
  }

  function changed(): void {
    changes += 1;
    if (!working()) {
      if (reported && !resting) void rest();
    } else if (!reported) {
      reported = true;
      report(true);
    }
  }

  async function counted<T>(expert: Expert, key: keyof Expert, task: () => Promise<T>): Promise<T> {
    expert[key] += 1;
    changed();
    try {
      return await task();
    } finally {
      expert[key] -= 1;
      changed();
    }
  }

  return {
    /** Runs one expert, with everything that is recorded about its end. */
    async during<T>(run: () => Promise<T>): Promise<T> {
      const expert: Expert = { calls: 0, waiting: 0 };
      experts.add(expert);
      changed();
      try {
        return await current.run(expert, run);
      } finally {
        experts.delete(expert);
        changed();
      }
    },
    /** Runs one tool call of the expert this is called in. */
    call<T>(task: () => Promise<T>): Promise<T> {
      const expert = current.getStore();
      if (!expert) throw new Error('A tool call of an expert started outside its expert');
      return counted(expert, 'calls', task);
    },
    /** Waits for the person, or for a turn with the person, in a tool call of an expert or of the conversation itself. */
    withPerson<T>(wait: () => Promise<T>): Promise<T> {
      const expert = current.getStore();
      return expert ? counted(expert, 'waiting', wait) : wait();
    },
  };
}

export type ExpertWork = ReturnType<typeof createExpertWork>;
