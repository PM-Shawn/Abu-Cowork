import { connectorEnvironmentLimits, environmentLimits } from '../env/driver';

// Memory reclaim before a run starts (tech plan §14). A paused environment keeps its
// processes in memory. When the running environments, the one about to start (each
// counted at its memory limit), any running or starting connector environments (each at
// its 1 GiB limit), waiting pages and the paused environments would not fit in the server's
// memory less 0.5 GiB, the processes of the environment paused longest are stopped
// first, its writable layer kept. The admission check covers task limits and resident
// pages (§6.11). Connector reservations affect how much to reclaim (§6.14), including
// on 4 GiB servers where a task with its own connector must run once none remain paused.

const HEADROOM_BYTES = 2 ** 29;

export function fitsTaskMemory(running: number, totalMemoryBytes: number, residentBytes: number): boolean {
  return (running + 1) * environmentLimits(totalMemoryBytes).memoryBytes + residentBytes <= totalMemoryBytes - HEADROOM_BYTES;
}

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
  residentBytes?: number;
  /** Running and starting connector environments, each counted at its fixed 1 GiB limit. */
  connectors?: number;
}): Promise<{ reclaimed: string[]; fits: boolean }> {
  const limit = environmentLimits(input.totalMemoryBytes).memoryBytes;
  const connectorLimit = connectorEnvironmentLimits().memoryBytes;
  const budget = input.totalMemoryBytes - HEADROOM_BYTES;
  const required = (input.running + 1) * limit + (input.residentBytes ?? 0);
  if (!fitsTaskMemory(input.running, input.totalMemoryBytes, input.residentBytes ?? 0)) return { reclaimed: [], fits: false };
  const paused = [...input.paused].sort((a, b) => a.pausedAt - b.pausedAt);
  const usage = await Promise.all(paused.map((environment) => environment.memoryCurrent()));
  const running = required + (input.connectors ?? 0) * connectorLimit;
  const reclaimed: string[] = [];
  for (const [index, environment] of paused.entries()) {
    const total = usage.reduce((sum, bytes, i) =>
      i < index || paused[i].isPaused?.() === false ? sum : sum + bytes, running);
    if (total <= budget) break;
    if (environment.isPaused?.() === false) continue;
    await environment.reclaim();
    reclaimed.push(environment.conversationId);
  }
  return { reclaimed, fits: true };
}
