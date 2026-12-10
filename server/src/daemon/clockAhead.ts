import type { Hlc } from '../../../src/core/cloud/hlc';

/**
 * How far a desktop's HLC may run ahead of the server's clock. A desktop sets its clock
 * from the server's time when it connects (`createHlc().calibrate`), so its stamps stay
 * close to it; a stamp further ahead would win every later comparison.
 */
export const MAX_CLOCK_AHEAD_MS = 60 * 60 * 1000;

/** The failure reason of a stamp too far ahead of `now`, or undefined for one within the limit. */
export function clockAheadReason(hlc: Hlc, now: number): string | undefined {
  if (hlc.time <= now + MAX_CLOCK_AHEAD_MS) return undefined;
  return `clockAhead: the change is stamped ${hlc.time - now} ms after the server time; at most ${MAX_CLOCK_AHEAD_MS} ms is allowed`;
}
