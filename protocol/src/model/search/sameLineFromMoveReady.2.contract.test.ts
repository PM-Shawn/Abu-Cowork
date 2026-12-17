import { expect, it } from 'vitest';
import { describeFailures } from '../world.ts';
import { searchShard } from './searches.ts';

// About 44 s alone on the development machine (2026-12-18); the timeout leaves room for parallel runs.
it('holds the invariants after every sequence of up to 5 steps on one data line, from a ready move back (part 2 of 9)', { timeout: 180_000 }, () => {
  const result = searchShard('sameLineFromMoveReady', 2);
  expect(describeFailures(result)).toEqual([]);
  expect(result.checked).toBeGreaterThan(72_000);
});
