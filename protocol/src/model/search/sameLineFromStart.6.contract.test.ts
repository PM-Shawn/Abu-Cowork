import { expect, it } from 'vitest';
import { describeFailures } from '../world.ts';
import { searchShard } from './searches.ts';

// About 36 s alone on the development machine (2026-12-17); the timeout leaves room for parallel runs.
it('holds the invariants after every sequence of up to 5 steps on one data line, from an empty server and from a running task (part 6 of 6)', { timeout: 180_000 }, () => {
  const result = searchShard('sameLineFromStart', 6);
  expect(describeFailures(result)).toEqual([]);
  expect(result.checked).toBeGreaterThan(88_000);
});
