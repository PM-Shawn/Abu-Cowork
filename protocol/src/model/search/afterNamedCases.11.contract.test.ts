import { expect, it } from 'vitest';
import { describeFailures } from '../world.ts';
import { searchShard } from './searches.ts';

// About 46 s alone on the development machine (2026-12-19); the timeout leaves room for parallel runs.
it('holds the invariants two steps after every state of the named cases (part 11 of 44)', { timeout: 180_000 }, () => {
  const result = searchShard('afterNamedCases', 11);
  expect(describeFailures(result)).toEqual([]);
  expect(result.checked).toBeGreaterThan(46_000);
});
