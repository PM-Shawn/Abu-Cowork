import { expect, it } from 'vitest';
import { describeFailures } from '../world.ts';
import { searchShard } from './searches.ts';

// About 40 s alone on the development machine (2026-12-19); the timeout leaves room for parallel runs.
it('holds the invariants after every sequence of up to 5 steps on one data line, from a ready move back (part 11 of 18)', { timeout: 180_000 }, () => {
  const result = searchShard('sameLineFromMoveReady', 11);
  expect(describeFailures(result)).toEqual([]);
  expect(result.checked).toBeGreaterThan(35_000);
});
