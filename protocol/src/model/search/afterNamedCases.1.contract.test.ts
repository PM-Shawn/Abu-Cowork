import { expect, it } from 'vitest';
import { describeFailures } from '../world.ts';
import { searchShard } from './searches.ts';

// About 38 s alone on the development machine (2026-12-17); the timeout leaves room for parallel runs.
it('holds the invariants two steps after every state of the named cases (part 1 of 12)', { timeout: 180_000 }, () => {
  const result = searchShard('afterNamedCases', 1);
  expect(describeFailures(result)).toEqual([]);
  expect(result.checked).toBeGreaterThan(102_000);
});
