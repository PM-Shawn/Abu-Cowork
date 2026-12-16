import { namedTrail } from './cases.ts';
import type { Exploration } from './world.ts';
import { explore } from './world.ts';

export const CONTINUATION_SHARDS = 4;

/**
 * Searches every sequence of at most two further steps after each state the named cases pass through, with
 * changes of the data line, and brings each state reached to rest. The states are split over the shards so
 * that one test file stays within its time.
 */
export function exploreContinuations(shard: number): Exploration {
  // Neighbouring states of one case reach much the same states, so each shard is one run of consecutive states.
  const trail = namedTrail();
  const size = Math.ceil(trail.length / CONTINUATION_SHARDS);
  return explore(trail.slice(shard * size, (shard + 1) * size), 2, { maxInFlight: 3, lines: true, settleDepth: 2 });
}
