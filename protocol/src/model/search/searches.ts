import { CASES } from '../cases.ts';
import { runSequence } from '../runner.ts';
import { cloudTaskRunning, heldWithAttachments, moveReady, twoQueued } from '../scenarios.ts';
import type { World } from '../types.ts';
import type { Exploration, ExploreOptions } from '../world.ts';
import { emptyWorld, explore } from '../world.ts';

/** Every state the named cases pass through on the model, in order. */
export function namedTrail(): World[] {
  return CASES.flatMap((named) => runSequence(named));
}

interface Search {
  starts: () => World[];
  depth: number;
  options: ExploreOptions;
  // Each shard reaches every state of the search and checks and brings to rest its own share of them.
  shards: number;
}

/**
 * The exhaustive searches of `npm run check:cloud-model`. Every state reached within `depth` steps is checked
 * and brought to rest. A search is split into shard files so that each file stays under a minute alone.
 */
export const SEARCHES = {
  // Up to 5 steps on one data line, from an empty server and from a running task.
  sameLineFromStart: { starts: () => [emptyWorld(), cloudTaskRunning()], depth: 5, options: { maxInFlight: 2, lines: false }, shards: 3 },
  // Up to 5 steps on one data line, from two waiting inputs in the cloud, and from two on the computer, the first
  // with attachment files, that the computer hands to the cloud.
  sameLineFromTwoQueued: { starts: () => [twoQueued(), heldWithAttachments()], depth: 5, options: { maxInFlight: 2, lines: false }, shards: 4 },
  // Up to 5 steps on one data line, from a ready move back.
  sameLineFromMoveReady: { starts: () => [moveReady()], depth: 5, options: { maxInFlight: 2, lines: false }, shards: 4 },
  // Up to 4 steps that may change the data line: backups, restores, removed devices, pairing and the user's choices.
  dataLines: { starts: () => [emptyWorld(), cloudTaskRunning(), twoQueued(), moveReady()], depth: 4, options: { maxInFlight: 2, lines: true }, shards: 2 },
  // Up to 2 further steps, the data line changing too, after every state the named cases pass through.
  afterNamedCases: { starts: namedTrail, depth: 2, options: { maxInFlight: 3, lines: true }, shards: 4 },
} satisfies Record<string, Search>;

export type SearchName = keyof typeof SEARCHES;

/** One shard of one search: shard `part` of `SEARCHES[name].shards`, counted from 1 like the file names. */
export function searchShard(name: SearchName, part: number): Exploration {
  const s: Search = SEARCHES[name];
  return explore(s.starts(), s.depth, { ...s.options, settleDepth: s.depth, shard: { index: part - 1, count: s.shards } });
}

/** The file of each shard: `<search>.<part>.contract.test.ts`. */
export function shardFiles(): string[] {
  return Object.entries(SEARCHES).flatMap(([name, s]) => Array.from({ length: s.shards }, (_, n) => `${name}.${n + 1}.contract.test.ts`));
}
