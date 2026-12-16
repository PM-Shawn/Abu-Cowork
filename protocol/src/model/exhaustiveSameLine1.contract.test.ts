import { expect, it } from 'vitest';
import { cloudTaskRunning } from './scenarios.ts';
import { describeFailures, emptyWorld, explore } from './world.ts';

// A synchronous search of about 25 s on the development machine.
it('the model holds its invariants after every sequence of up to 5 steps on one data line, from an empty server and from a running task', { timeout: 180_000 }, () => {
  const result = explore([emptyWorld(), cloudTaskRunning()], 5, { maxInFlight: 2, lines: false, settleDepth: 5 });
  expect(describeFailures(result)).toEqual([]);
  expect(result.states).toBeGreaterThan(10_000);
});
