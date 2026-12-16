import { describe, expect, it } from 'vitest';
import { cloudTaskRunning, moveReady, twoQueued } from './scenarios.ts';
import { describeFailures, emptyWorld, explore } from './world.ts';

describe('the cloud conversation model, every sequence from the fixed starts', () => {
  // A synchronous search of about 25 s on the development machine.
  it('holds the invariants after every sequence of up to 4 steps that may change the data line', { timeout: 180_000 }, () => {
    const starts = [emptyWorld(), cloudTaskRunning(), twoQueued(), moveReady()];
    const result = explore(starts, 4, { maxInFlight: 2, lines: true, settleDepth: 4 });
    expect(describeFailures(result)).toEqual([]);
    expect(result.states).toBeGreaterThan(30_000);
  });
});
