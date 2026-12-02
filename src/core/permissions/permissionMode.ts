/**
 * Permission Mode System — controls tool execution confirmation behavior.
 *
 * In a run someone is present for, reading a file does not ask in any mode: a
 * command can already read nearly everything (the sandbox only closes a short
 * list of paths), so a dialog on `read_file` protected little while being the
 * commonest prompt there was. The folder grant such a read leaves lasts until
 * the app restarts. An unattended run (scheduler, trigger, IM, background)
 * still asks for a read outside its scope, through its run tier's callback
 * (`decideFileAccess`). What has to stay closed to reads is closed by the
 * hard-block lists in `pathSafety.ts` (credential stores, browser profiles,
 * the app's own data), which apply before any mode is consulted.
 *
 * Three tiers along a single autonomy axis (the workspace is the boundary):
 * - standard:   Inside the workspace, read/write/commands run freely. Escalations
 *               (writes to new directories, dangerous commands) require confirmation.
 * - smart:      Same boundary as standard, but escalations are routed to an AI
 *               reviewer instead of the user. (Reviewer lands in Phase 2; until then
 *               the gate degrades 'review' to 'confirm'.)
 * - autonomous: Everything runs automatically. Block-level commands, sensitive-path
 *               hard-blocks and the content guard still apply — they are enforced
 *               independently of the mode, not via these strategies.
 */

import type { ConfirmationInfo } from '../tools/registry';
import type { CmdBoundary } from './commandBoundary';
import computerUsePolicy from '../tools/computerUsePolicy.json';

/** Permission mode determines how much autonomy the agent has before asking. */
export type PermissionMode = 'standard' | 'smart' | 'autonomous';

/** Every permission mode, ordered along the autonomy axis. */
export const PERMISSION_MODES: readonly PermissionMode[] = ['standard', 'smart', 'autonomous'];

/** Whether a value that did not come through the type system (a file on disk, an imported JSON) is a permission mode. */
export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value);
}

/**
 * Outcome of a permission decision:
 * - allow:   proceed without asking
 * - confirm: ask the user
 * - review:  route to the AI reviewer (Phase 2); degrades to 'confirm' until wired
 */
export type PermissionDecision = 'allow' | 'confirm' | 'review';
export type ComputerUseAppRisk = 'ordinary' | 'approval-required';
export type ComputerUseAppDecision = 'allow' | 'confirm';

/**
 * App identity is an independent Computer Use boundary inside the global
 * permission mode. High-consequence apps always require the user.
 */
export function decideComputerUseApp(
  mode: PermissionMode,
  risk: ComputerUseAppRisk,
): ComputerUseAppDecision {
  const safeMode: PermissionMode = mode === 'smart' || mode === 'autonomous'
    ? mode
    : 'standard';
  return computerUsePolicy.modePolicy[safeMode][risk] as ComputerUseAppDecision;
}

/**
 * Strategy interface for permission decisions.
 * Each mode implements this to decide how a tool call is gated.
 */
export interface PermissionStrategy {
  /**
   * Decide gating for the run_command tool.
   * @param boundary - whether the command writes outside the working dirs (best-effort)
   */
  decideCommand(info: ConfirmationInfo, readOnly: boolean, boundary?: CmdBoundary): PermissionDecision;

  /**
   * Decide gating for file tools (read_file, write_file, edit_file, etc.).
   * @param unattended - nobody is present to see the run (scheduler, trigger,
   *   IM, background). A read outside the run's scope then is never granted by
   *   the gate itself: it goes to the run tier's own callback, which refuses
   *   (`scheduled`, `safe_tools`) or grants it (`full`). Autonomous mode is the
   *   person's own choice to let runs act freely and is unchanged.
   */
  decideFileAccess(capability: 'read' | 'write', needsPermission: boolean, unattended?: boolean): PermissionDecision;

  /**
   * Decide gating for MCP/other tools.
   *
   * @param consequence - 'state-changing' for actions that act on the user's
   *   behalf inside a live session (browser click/fill/execute_js); 'read-only'
   *   for observation. Omitted for tools with no consequence classification,
   *   which stay ungated as before.
   * @param alreadyGranted - the user already approved this class for the
   *   current conversation, so the remaining actions of the task run freely
   *   (same shape as Computer Use's per-task grant).
   */
  decideOtherTool(
    consequence?: 'read-only' | 'state-changing',
    alreadyGranted?: boolean,
  ): PermissionDecision;
}

/**
 * Shared gate for consequence-classified non-command tools.
 * Mirrors `computerUsePolicy.modePolicy`'s `approval-required` row, which asks
 * in every mode — the browser is the same high-consequence surface whether it
 * is driven by Computer Use or by the automation tools.
 */
function decideConsequentialTool(
  consequence?: 'read-only' | 'state-changing',
  alreadyGranted?: boolean,
): PermissionDecision {
  if (consequence !== 'state-changing') return 'allow';
  return alreadyGranted ? 'allow' : 'confirm';
}

/** Whether a command's content classification counts as an escalation. */
function isRiskyCommand(level: ConfirmationInfo['level']): boolean {
  return level === 'danger' || level === 'warn';
}

/** standard: workspace-internal is free; escalations ask the user. Matches the old `default` behavior. */
const standardStrategy: PermissionStrategy = {
  decideCommand(info, readOnly, boundary) {
    if (readOnly) return 'allow';
    if (isRiskyCommand(info.level)) return 'confirm';
    // Safe content but writing outside the workspace → escalate.
    if (boundary === 'outside') return 'confirm';
    return 'allow';
  },
  decideFileAccess(capability, needsPermission, unattended) {
    if (capability === 'read' && !unattended) return 'allow';
    // needsPermission === true means the path isn't in an authorized working dir yet.
    return needsPermission ? 'confirm' : 'allow';
  },
  decideOtherTool(consequence, alreadyGranted) {
    return decideConsequentialTool(consequence, alreadyGranted);
  },
};

/** smart: same boundary as standard, but escalations go to the AI reviewer. */
const smartStrategy: PermissionStrategy = {
  decideCommand(info, readOnly, boundary) {
    if (readOnly) return 'allow';
    return (isRiskyCommand(info.level) || boundary === 'outside') ? 'review' : 'allow';
  },
  decideFileAccess(capability, needsPermission, unattended) {
    if (capability === 'read' && !unattended) return 'allow';
    if (capability === 'read') return needsPermission ? 'confirm' : 'allow';
    return needsPermission ? 'review' : 'allow';
  },
  decideOtherTool(consequence, alreadyGranted) {
    return decideConsequentialTool(consequence, alreadyGranted);
  },
};

/** autonomous: everything proceeds. Block-level/sensitive-path/content-guard floors are enforced elsewhere. */
const autonomousStrategy: PermissionStrategy = {
  decideCommand() {
    return 'allow';
  },
  decideFileAccess() {
    return 'allow';
  },
  // Even here the browser stays gated: `computerUsePolicy.modePolicy` keeps
  // `approval-required` at 'confirm' in autonomous for exactly this surface.
  decideOtherTool(consequence, alreadyGranted) {
    return decideConsequentialTool(consequence, alreadyGranted);
  },
};

/**
 * Get the permission strategy for a given mode. Unknown modes fall back to standard.
 */
export function getPermissionStrategy(mode: PermissionMode): PermissionStrategy {
  switch (mode) {
    case 'smart': return smartStrategy;
    case 'autonomous': return autonomousStrategy;
    case 'standard':
    default: return standardStrategy;
  }
}
