import { AsyncLocalStorage } from 'node:async_hooks';

interface CurrentExpert {
  /** Its `expertKey`, which the daemon knows it by. */
  name: string;
  /** Aborts when the person stops this expert. */
  stopped: AbortSignal;
}

const current = new AsyncLocalStorage<CurrentExpert>();

/** The expert whose work calls this; undefined for the conversation's own agent. */
export function currentExpert(): CurrentExpert | undefined {
  return current.getStore();
}

/** The stops of single experts. `earlier` names the ones the person stopped in an earlier attempt of the run. */
export function createExpertStops(earlier: readonly string[] = []) {
  const controllers = new Map<string, AbortController>();
  function controllerOf(name: string): AbortController {
    const known = controllers.get(name);
    if (known) return known;
    const created = new AbortController();
    controllers.set(name, created);
    return created;
  }
  for (const name of earlier) controllerOf(name).abort();

  return {
    stop(name: string): void {
      controllerOf(name).abort();
    },
    /** Runs the expert `name`, whose work ends with `signal` or with its own stop. */
    during<T>(name: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
      const stopped = controllerOf(name).signal;
      return current.run({ name, stopped }, () => work(AbortSignal.any([signal, stopped])));
    },
  };
}

export type ExpertStops = ReturnType<typeof createExpertStops>;
