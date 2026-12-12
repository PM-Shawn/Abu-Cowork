import { connectorEnvironmentLimits, environmentLimits } from '../env/driver';

// Memory reclaim before a run starts (tech plan §14). A paused environment keeps its
// processes in memory. When the running environments, the one about to start (each
// counted at its memory limit), any running or starting connector environments (each at
// its 1 GiB limit) and the paused ones would not fit in the server's memory less
// 0.5 GiB, the processes of the environment paused longest are stopped first, its
// writable layer kept, until the total fits or nothing paused is left; the run then
// starts either way.

const HEADROOM_BYTES = 2 ** 29;

export interface PausedEnvironment {
  conversationId: string;
  pausedAt: number;
  isPaused?(): boolean;
  memoryCurrent(): Promise<number>;
  reclaim(): Promise<void>;
}

/** Stops paused environments as needed; returns the conversations whose environment was reclaimed. */
export async function reclaimForStart(input: {
  running: number;
  totalMemoryBytes: number;
  paused: PausedEnvironment[];
  /** Running and starting connector environments, each counted at its fixed 1 GiB limit. */
  connectors?: number;
}): Promise<string[]> {
  const limit = environmentLimits(input.totalMemoryBytes).memoryBytes;
  const connectorLimit = connectorEnvironmentLimits().memoryBytes;
  const budget = input.totalMemoryBytes - HEADROOM_BYTES;
  const paused = [...input.paused].sort((a, b) => a.pausedAt - b.pausedAt);
  const usage = await Promise.all(paused.map((environment) => environment.memoryCurrent()));
  const running = (input.running + 1) * limit + (input.connectors ?? 0) * connectorLimit;
  const reclaimed: string[] = [];
  for (const [index, environment] of paused.entries()) {
    const total = usage.reduce((sum, bytes, i) =>
      i < index || paused[i].isPaused?.() === false ? sum : sum + bytes, running);
    if (total <= budget) break;
    if (environment.isPaused?.() === false) continue;
    await environment.reclaim();
    reclaimed.push(environment.conversationId);
  }
  return reclaimed;
}
