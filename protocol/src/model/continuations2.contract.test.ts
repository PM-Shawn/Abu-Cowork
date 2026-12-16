import { expect, it } from 'vitest';
import { exploreContinuations } from './continuations.ts';
import { describeFailures } from './world.ts';

// A synchronous search of about 25 s on the development machine.
it('the model holds its invariants two steps after every state of the named cases (part 2 of 4)', { timeout: 180_000 }, () => {
  const result = exploreContinuations(1);
  expect(describeFailures(result)).toEqual([]);
  expect(result.states).toBeGreaterThan(10_000);
});
