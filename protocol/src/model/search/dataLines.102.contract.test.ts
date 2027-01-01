import { expect, it } from 'vitest';
import { describeFailures } from '../world.ts';
import { searchShard } from './searches.ts';

// About 44 s alone on the development machine (2026-12-19); the timeout leaves room for parallel runs.
it('holds the invariants after every sequence of up to 4 steps that may change the data line (part 102 of 108)', { timeout: 180_000 }, () => {
  const result = searchShard('dataLines', 102);
  expect(describeFailures(result)).toEqual([]);
  expect(result.checked).toBeGreaterThan(34_000);
});
