import { getI18n } from '@/i18n';
import { TOOL_NAMES } from '@/core/tools/toolNames';

/**
 * A single Labs (experimental features) entry.
 *
 * Everything registered here is "实验中" — there is deliberately NO maturity
 * state machine (Alpha/Beta/Stable). "Graduation" is a code action, not a
 * stored tier: delete the entry here, drop its `if (labsFlag)` gate, and the
 * feature becomes default behavior. Removing the entry also auto-drops any
 * orphaned `settings.labs[id]` value, since the UI only renders registered ids.
 *
 * See docs/superpowers/specs/2026-07-04-labs-experimental-features-design.md.
 */
export interface LabsExperiment {
  /** Stable key persisted in `settings.labs` — never rename or reuse. */
  id: string;
  /** i18n title, resolved lazily at render (not at module load). */
  title: () => string;
  /** i18n description, resolved lazily at render. */
  description: () => string;
  /**
   * i18n "where to find it once enabled" hint, resolved lazily at render.
   * Shown on the card so users aren't left hunting after flipping the toggle.
   */
  locationHint: () => string;
  /** Effective value when the user has never toggled it. Almost always false. */
  defaultEnabled: boolean;
  /**
   * `YYYY-MM-DD` review-by date. Forces a periodic lifecycle review so flags
   * don't rot into Chrome-flags-style zombies — by this date the experiment
   * should have graduated (removed) or been renewed.
   */
  expiresAfter: string;
}

/**
 * Stable id for the Todos + Inbox experiment. Import this constant at every
 * gate site instead of re-typing the raw string — a rename then becomes a
 * compile error rather than a silent feature disable (resolveLabsFlag fails
 * unknown ids safe to `false`).
 */
export const LABS_TODOS_INBOX = 'todos-inbox';

/**
 * Stable id for the Desktop Pet experiment. An *unlock* flag stored in
 * settings.labs like any other experiment: turning it on reveals the 桌宠 entry
 * in System Settings (where the pet is actually enabled/configured); it does NOT
 * spawn the floating pet. Turning it off tears down a running pet (see LabsSection).
 */
export const LABS_PET = 'pet';

/**
 * Stable id for the Apps experiment: the app switcher, the app market, apps
 * the user added or created, and everything bound to them. Organization apps
 * an enterprise pushes down stay visible whatever this flag says
 * (`visibleApps` and `useAppsVisible` in `src/stores/appStore.ts`).
 */
export const LABS_APPS = 'apps';

export const LABS_EXPERIMENTS: readonly LabsExperiment[] = [
  {
    id: LABS_APPS,
    title: () => getI18n().settings.labsExpAppsTitle,
    description: () => getI18n().settings.labsExpAppsDesc,
    locationHint: () => getI18n().settings.labsExpAppsWhere,
    defaultEnabled: true,
    expiresAfter: '2027-01-31',
  },
  {
    id: LABS_PET,
    title: () => getI18n().settings.petEnable,
    description: () => getI18n().settings.labsExpPetDesc,
    locationHint: () => getI18n().settings.labsExpPetWhere,
    defaultEnabled: false,
    expiresAfter: '2026-10-01',
  },
  // Todos + Inbox are a linked cluster, surfaced as one experiment. Held back
  // from the v0.25.0 release — not exposed in Labs yet. The LABS_TODOS_INBOX
  // constant + its gate sites stay (resolveLabsFlag returns false for the
  // unregistered id), so the feature is simply off & hidden until we re-add
  // this entry in a later release.
  // {
  //   id: LABS_TODOS_INBOX,
  //   title: () => getI18n().settings.labsExpTodosInboxTitle,
  //   description: () => getI18n().settings.labsExpTodosInboxDesc,
  //   locationHint: () => getI18n().settings.labsExpTodosInboxWhere,
  //   defaultEnabled: false,
  //   expiresAfter: '2026-10-01',
  // },
];

export function getLabsExperiment(id: string): LabsExperiment | undefined {
  return LABS_EXPERIMENTS.find((e) => e.id === id);
}

/**
 * Effective value of a Labs flag: stored user override first, else the
 * registry default, else `false`. An `id` with no registry entry (an orphan
 * left behind by a graduated/removed experiment) resolves to `false`.
 */
export function resolveLabsFlag(id: string, stored: Record<string, boolean>): boolean {
  const exp = getLabsExperiment(id);
  // No registry entry → not a real (or no-longer-a) experiment. Fail safe to
  // off, ignoring any stale stored value a graduated experiment left behind.
  if (!exp) return false;
  // `=== true` enforces the boolean invariant the type claims: a corrupted or
  // non-boolean persisted value resolves to off rather than truthy-on.
  if (Object.prototype.hasOwnProperty.call(stored, id)) return stored[id] === true;
  return exp.defaultEnabled;
}

/**
 * Builtin tools whose availability is gated on a Labs experiment, on this
 * computer and in a cloud task. A gated-off tool must be neither advertised
 * nor executable, so toggling the flag off fully retracts it.
 */
export const LABS_GATED_TOOLS: Readonly<Record<string, string | undefined>> = {
  [TOOL_NAMES.CREATE_TODO]: LABS_TODOS_INBOX,
  [TOOL_NAMES.APP_PREPARE]: LABS_APPS,
};
