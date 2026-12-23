import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workLimit } from './workerDelegation';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('ends an expert after its working time and does not count the time a page is with the person', () => {
  let withPerson = false;
  const limit = workLimit(10_000, () => withPerson);
  vi.advanceTimersByTime(6_000);
  withPerson = true;
  vi.advanceTimersByTime(60_000);
  expect(limit.signal.aborted).toBe(false);
  withPerson = false;
  vi.advanceTimersByTime(3_000);
  expect(limit.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1_000);
  expect(limit.signal.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('leaves an expert that ended in time alone', () => {
  const limit = workLimit(10_000, () => false);
  vi.advanceTimersByTime(6_000);
  limit.clear();
  vi.advanceTimersByTime(60_000);
  expect(limit.signal.aborted).toBe(false);
});
