import { environmentLimits } from '../env/driver';

// Memory reclaim before a run starts (tech plan §14). A paused environment keeps its
// processes in memory. When the running environments, the one about to start (each
// counted at its memory limit) and the paused ones would not fit in the server's
// memory less 0.5 GiB, the processes of the environment paused longest are stopped
// first, its writable layer kept. A new environment must fit before it can start; when
// it would not fit even with every paused environment stopped, none is stopped.

const HEADROOM_BYTES = 2 ** 29;

export interface PausedEnvironment {
  conversationId: string;
  pausedAt: number;
  memoryCurrent(): Promise<number>;
  reclaim(): Promise<void>;
}

/** Stops paused environments as needed; returns the conversations whose environment was reclaimed. */
export async function reclaimForStart(input: { running: number; totalMemoryBytes: number; paused: PausedEnvironment[]; residentBytes?: number }) {
  const limit = environmentLimits(input.totalMemoryBytes).memoryBytes;
  const budget = input.totalMemoryBytes - HEADROOM_BYTES;
  const paused = [...input.paused].sort((a, b) => a.pausedAt - b.pausedAt);
  const usage = await Promise.all(paused.map((environment) => environment.memoryCurrent()));
  const required = (input.running + 1) * limit + (input.residentBytes ?? 0);
  if (required > budget) return { reclaimed: [], fits: false };
  let total = required + usage.reduce((sum, bytes) => sum + bytes, 0);
  const reclaimed: string[] = [];
  for (const [index, environment] of paused.entries()) {
    if (total <= budget) break;
    await environment.reclaim();
    total -= usage[index];
    reclaimed.push(environment.conversationId);
  }
  return { reclaimed, fits: total <= budget };
}
