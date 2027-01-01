import { expect, it } from 'vitest';
import { describeFailures } from '../world.ts';
import { searchShard } from './searches.ts';

// About 38 s alone on the development machine (2026-12-19); the timeout leaves room for parallel runs.
it('holds the invariants after every sequence of up to 5 steps on one data line, from an empty server and from a running task (part 10 of 12)', { timeout: 180_000 }, () => {
  const result = searchShard('sameLineFromStart', 10);
  expect(describeFailures(result)).toEqual([]);
  expect(result.checked).toBeGreaterThan(39_000);
});
