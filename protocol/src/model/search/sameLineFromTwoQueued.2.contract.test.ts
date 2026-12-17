import { expect, it } from 'vitest';
import { describeFailures } from '../world.ts';
import { searchShard } from './searches.ts';

// About 39 s alone on the development machine (2026-12-17); the timeout leaves room for parallel runs.
it('holds the invariants after every sequence of up to 5 steps on one data line, from two waiting inputs (part 2 of 8)', { timeout: 180_000 }, () => {
  const result = searchShard('sameLineFromTwoQueued', 2);
  expect(describeFailures(result)).toEqual([]);
  expect(result.checked).toBeGreaterThan(85_000);
});
