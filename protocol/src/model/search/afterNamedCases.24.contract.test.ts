import { expect, it } from 'vitest';
import { describeFailures } from '../world.ts';
import { searchShard } from './searches.ts';

// About 43 s alone on the development machine (2026-12-18); the timeout leaves room for parallel runs.
it('holds the invariants two steps after every state of the named cases (part 24 of 30)', { timeout: 180_000 }, () => {
  const result = searchShard('afterNamedCases', 24);
  expect(describeFailures(result)).toEqual([]);
  expect(result.checked).toBeGreaterThan(61_000);
});
