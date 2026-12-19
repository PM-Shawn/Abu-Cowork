import { CASES } from '../cases.ts';
import { runSequence } from '../runner.ts';
import {
  backedUpActiveGoal,
  backedUpAttachedQueued,
  backedUpMovedToB,
  backedUpUnconfirmedMove,
  cloudTaskRunning,
  committedBeforeRunEnd,
  crossDeviceInterruptedAttachment,
  emptyBackupToCloudRunning,
  emptyBackupWithOtherCopy,
  handedOverSavedCopy,
  heldWithAttachments,
  moveReady,
  persistedRefusedDelete,
  readOnlyCopyWithServerInputAndUnsentFollowUp,
  savedCopyOnA,
  twoQueued,
  writableMovedWithHeldAndGoal,
} from '../scenarios.ts';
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
  // The depth (1 or 2) at which valid opening branches are numbered and assigned to shards (`branch % shards`).
  splitAt: 1 | 2;
  shards: number;
}

/**
 * The exhaustive searches of `npm run check:cloud-model`. Every state reached within `depth` steps is checked
 * and brought to rest. Searches with one or two start states split at depth 2 (the first two steps); `afterNamedCases`
 * has thousands of start states and splits at depth 1 (the first step), keeping every shard file under 60 s alone.
 */
export const SEARCHES = {
  // Up to 5 steps on one data line, from an empty server and from a running task (split at depth 2).
  sameLineFromStart: { starts: () => [emptyWorld(), cloudTaskRunning()], depth: 5, options: { maxInFlight: 2, lines: false }, splitAt: 2, shards: 12 },
  // Up to 5 steps on one data line, from two waiting inputs in the cloud, and from two on the computer, the first
  // with attachment files, that the computer hands to the cloud (split at depth 2).
  sameLineFromTwoQueued: { starts: () => [twoQueued(), heldWithAttachments()], depth: 5, options: { maxInFlight: 2, lines: false }, splitAt: 2, shards: 18 },
  // Up to 5 steps on one data line, from a ready move back (split at depth 2).
  sameLineFromMoveReady: { starts: () => [moveReady()], depth: 5, options: { maxInFlight: 2, lines: false }, splitAt: 2, shards: 18 },
  // Up to 4 steps that may change the data line: backups, restores, removed devices, pairing and the user's choices (split at depth 2).
  dataLines: {
    starts: () => [
      emptyWorld(),
      cloudTaskRunning(),
      twoQueued(),
      moveReady(),
      backedUpMovedToB(),
      backedUpUnconfirmedMove(),
      backedUpActiveGoal(),
      backedUpAttachedQueued(),
      emptyBackupToCloudRunning(),
      writableMovedWithHeldAndGoal(),
      persistedRefusedDelete(),
      emptyBackupWithOtherCopy(),
      committedBeforeRunEnd(),
      crossDeviceInterruptedAttachment(),
      savedCopyOnA(),
      handedOverSavedCopy(),
      readOnlyCopyWithServerInputAndUnsentFollowUp(),
    ],
    depth: 4,
    options: { maxInFlight: 2, lines: true },
    splitAt: 2,
    shards: 108,
  },
  // Up to 2 further steps, the data line changing too, after every state the named cases pass through (split at depth 1).
  afterNamedCases: { starts: namedTrail, depth: 2, options: { maxInFlight: 3, lines: true }, splitAt: 1, shards: 44 },
} satisfies Record<string, Search>;

export type SearchName = keyof typeof SEARCHES;

/** One shard of one search: shard `part` of `SEARCHES[name].shards`, counted from 1 like the file names. */
export function searchShard(name: SearchName, part: number): Exploration {
  const s: Search = SEARCHES[name];
  return explore(s.starts(), s.depth, { ...s.options, settleDepth: s.depth, shard: { index: part - 1, count: s.shards, splitAt: s.splitAt } });
}

/** The file of each shard: `<search>.<part>.contract.test.ts`. */
export function shardFiles(): string[] {
  return Object.entries(SEARCHES).flatMap(([name, s]) => Array.from({ length: s.shards }, (_, n) => `${name}.${n + 1}.contract.test.ts`));
}
