import { expect, it } from 'vitest';
import { describeFailures } from '../world.ts';
import { searchShard } from './searches.ts';

// About 41 s alone on the development machine (2026-12-17); the timeout leaves room for parallel runs.
it('holds the invariants after every sequence of up to 5 steps on one data line, from two waiting inputs (part 7 of 8)', { timeout: 180_000 }, () => {
  const result = searchShard('sameLineFromTwoQueued', 7);
  expect(describeFailures(result)).toEqual([]);
  expect(result.checked).toBeGreaterThan(81_000);
});
