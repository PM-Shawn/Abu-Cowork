import { expect, it } from 'vitest';
import { describeFailures } from '../world.ts';
import { searchShard } from './searches.ts';

// About 39 s alone on the development machine (2026-12-17); the timeout leaves room for parallel runs.
it('holds the invariants after every sequence of up to 4 steps that may change the data line (part 10 of 15)', { timeout: 180_000 }, () => {
  const result = searchShard('dataLines', 10);
  expect(describeFailures(result)).toEqual([]);
  expect(result.checked).toBeGreaterThan(91_000);
});
