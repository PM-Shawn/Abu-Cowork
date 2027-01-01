/** A team schedule pauses after this many failed runs in a row. */
export const TEAM_SCHEDULE_MAX_FAILURES = 2;

/**
 * Consecutive most-recent failed runs (runs are unshifted, newest first).
 * Drives the fail-loud auto-pause for unattended team dispatch.
 */
export function countLeadingErrorRuns(runs: Array<{ status: string }>): number {
  let count = 0;
  for (const run of runs) {
    if (run.status === 'error') count += 1;
    else if (run.status === 'running') continue; // an unrelated in-flight run doesn't break the streak
    else break;
  }
  return count;
}
