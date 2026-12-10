/**
 * Consecutive browser-authorization denial counter for ONE team task, or for
 * one run outside a team task. The runs of a team task share the count (see
 * `BrowserDenialStreak`), so approving a retry from the confirmation strip
 * does not wipe a streak of refusals.
 *
 * A model that keeps asking for browser actions the user keeps refusing is
 * not going to converge — it either misread the task or is looping on the
 * refusal. After `BROWSER_DENIAL_ABORT_THRESHOLD` refusals in a row the run
 * stops and hands the floor back to the user with a closing message, instead
 * of burning turns and dialogs.
 *
 * Only BROWSER authorization refusals count, and only INTERACTION-shaped ones:
 * a dialog answered "no", an IM approval denied or timed out, an ask that
 * fail-closed for lack of a channel. Standing configuration (master switch,
 * blocked site, policy 'deny', run-permission ceiling, unverifiable origin)
 * refuses without anyone refusing, so it never counts — otherwise the shipped
 * default (unattended browser off) would abort every unattended run that
 * touched the browser twice. An unrelated file or command refusal never
 * touches this counter either.
 *
 * Symmetrically, only a CONSENTED allow resets it: a dialog the user
 * confirmed, an IM approval, or a standing grant they created being applied.
 * A policy auto-allow must not reset, or the guard is dodged by alternating a
 * refused action with an auto-allowed read-only one. registry.ts owns both
 * classifications; this module only counts.
 *
 * One asymmetry inside "consented" (R1): a GRANT-consented allow does not
 * clear a streak containing a SCRIPTING refusal — see `BrowserAllowConsent`.
 *
 * The tracker is pure state: whoever owns the run (the shell-side RunSession
 * for a sidecar-hosted loop, agentLoop.ts for the in-process loop) passes
 * the abort action in and exposes ONLY the two report functions on the tool
 * context — never the AbortController itself.
 */

export const BROWSER_DENIAL_ABORT_THRESHOLD = 2;

/** Machine-readable cause recorded on the run result when the threshold trips. */
export type BrowserDenialAbortCause = 'consecutive_browser_denials';
export const BROWSER_DENIAL_ABORT_CAUSE: BrowserDenialAbortCause = 'consecutive_browser_denials';

/**
 * Which capability was refused. `'scripting'` (execute_js) is tracked apart
 * because of the R1 rule below; everything else is `'other'`.
 */
export type BrowserDenialKind = 'scripting' | 'other';

/**
 * How the user consented to an allow.
 *
 * - `'dialog'` — they answered THIS request (a confirmation dialog, an IM
 *   approval). Full consent, resets everything.
 * - `'grant'` — a standing site verdict or the conversation TTL grant applied
 *   without a new question. Real consent, but a NARROWER one: a browse or
 *   upload grant, or the conversation TTL grant, never covers `execute_js`;
 *   only the site's own script permission does. So a grant must not clear a
 *   streak that contains a SCRIPTING refusal — otherwise the guard is dodged
 *   by alternating `execute_js` (refused) with a click the grant waves
 *   through (R1, U4 re-review).
 */
export type BrowserAllowConsent = 'dialog' | 'grant';

export interface BrowserDenialTracker {
  /** A browser authorization refusal happened. May trigger the abort action. */
  reportDenial(kind?: BrowserDenialKind): void;
  /** A browser action passed the gate with the user's consent — see `BrowserAllowConsent`. */
  reportAllow(consent?: BrowserAllowConsent): void;
  /** Current streak length (test/diagnostic seam). */
  readonly consecutiveDenials: number;
  /** True once the threshold fired; the abort action runs at most once. */
  readonly tripped: boolean;
}

/**
 * The count itself, separate from the tracker that acts on it: the runs of
 * one team task share a streak (each run the confirmation strip starts
 * continues the task), while each run keeps its own tracker because the
 * abort action stops that run and no other.
 */
export interface BrowserDenialStreak {
  consecutiveDenials: number;
  /** Latches while the current streak contains at least one scripting refusal. */
  streakHasScripting: boolean;
}

export function createBrowserDenialStreak(): BrowserDenialStreak {
  return { consecutiveDenials: 0, streakHasScripting: false };
}

export function createBrowserDenialTracker(
  onThreshold: () => void,
  threshold: number = BROWSER_DENIAL_ABORT_THRESHOLD,
  streak: BrowserDenialStreak = createBrowserDenialStreak(),
  initiallyTripped = false,
): BrowserDenialTracker {
  let tripped = initiallyTripped;
  return {
    reportDenial(kind: BrowserDenialKind = 'other'): void {
      if (tripped) return;
      streak.consecutiveDenials += 1;
      if (kind === 'scripting') streak.streakHasScripting = true;
      if (streak.consecutiveDenials >= threshold) {
        tripped = true;
        onThreshold();
      }
    },
    reportAllow(consent: BrowserAllowConsent = 'dialog'): void {
      if (tripped) return;
      // R1: a grant cannot answer for a capability it can never cover.
      if (consent === 'grant' && streak.streakHasScripting) return;
      streak.consecutiveDenials = 0;
      streak.streakHasScripting = false;
    },
    get consecutiveDenials(): number {
      return streak.consecutiveDenials;
    },
    get tripped(): boolean {
      return tripped;
    },
  };
}
