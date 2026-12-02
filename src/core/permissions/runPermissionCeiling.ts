import type { IMCapabilityLevel } from '../../types/imChannel';
import type { TriggerAction, TriggerCapability, TriggerSource } from '../../types/trigger';
import { TOOL_NAMES } from '../tools/toolNames';
import { matchesToolPattern } from '../skill/toolFilter';
import type { CmdBoundary } from './commandBoundary';
import type { BrowserOperationState } from './browserToolPolicy';
import { READ_ONLY_TOOL_ALLOWLIST } from './readOnlyToolPolicy';

export type RunPermissionCeilingLevel = IMCapabilityLevel | TriggerCapability | 'scheduled';

export interface RunPermissionCeiling {
  version: 1;
  source: 'trigger' | 'im' | 'scheduler';
  capability: RunPermissionCeilingLevel;
  allowedTools?: readonly string[];
  allowedCommands?: readonly string[];
  /**
   * Set on the ceiling of every run of a trigger whose source is an IM
   * channel: the run was started by a chat message (or, from the desktop's
   * test button, by a sample one) and has no sender the owner marked as
   * trusted. Like the rest of the ceiling it only removes authority (`recall`
   * does not open past conversations in such a run).
   */
  eventSource?: 'im';
}

declare module '../../types' {
  interface ToolExecutionContext {
    /**
     * Host-owned upper bound for unattended execution. Unlike permissionMode,
     * this policy may only remove authority: ambient autonomous settings,
     * standing grants, callbacks, sidecars, and delegated agents must not widen
     * it.
     */
    runPermissionCeiling?: RunPermissionCeiling;
  }
}

export interface CeilingDecision {
  decision: 'allow' | 'deny';
  reason?: string;
}

export const SAFE_TOOL_ALLOWLIST: readonly string[] = [
  ...READ_ONLY_TOOL_ALLOWLIST,
  TOOL_NAMES.WRITE_FILE,
  TOOL_NAMES.EDIT_FILE,
  TOOL_NAMES.APPLY_PATCH,
  TOOL_NAMES.DELETE_FILE,
  // IM safe_tools may deliver a file it generated inside the run scope.
  // Registry maps this tool's path as a read so the roster does not become an
  // out-of-scope exfiltration bypass. Non-IM loops hide send_file separately.
  TOOL_NAMES.SEND_FILE,
];

export const DENY_ALL_TOOL_ALLOWLIST: readonly string[] = ['__run_permission_ceiling_no_tools__'];

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

type StringArraySanitization =
  | { status: 'missing' }
  | { status: 'malformed' }
  | { status: 'valid'; value: string[] };

function sanitizeStringArray(value: unknown): StringArraySanitization {
  if (value === undefined) return { status: 'missing' };
  if (!isStringArray(value)) return { status: 'malformed' };
  return { status: 'valid', value: [...value] };
}

function isTriggerCapability(value: unknown): value is TriggerCapability {
  return value === 'read_tools' || value === 'safe_tools' || value === 'full' || value === 'custom';
}

function isIMCapability(value: unknown): value is IMCapabilityLevel {
  return value === 'chat_only' || value === 'read_tools' || value === 'safe_tools' || value === 'full';
}

export function normalizeRunCapability(value: unknown): RunPermissionCeilingLevel {
  switch (value) {
    case 'chat_only':
    case 'read_tools':
    case 'safe_tools':
    case 'full':
    case 'custom':
    case 'scheduled':
      return value;
    default:
      return 'read_tools';
  }
}

export function normalizeTriggerRunCapability(value: unknown): TriggerCapability {
  return isTriggerCapability(value) ? value : 'read_tools';
}

export function normalizeIMRunCapability(value: unknown): IMCapabilityLevel {
  return isIMCapability(value) ? value : 'read_tools';
}

export function normalizeCustomRunToolAllowlist(value: unknown): string[] {
  const sanitized = sanitizeStringArray(value);
  if (sanitized.status === 'malformed') return [...DENY_ALL_TOOL_ALLOWLIST];
  if (sanitized.status === 'missing' || sanitized.value.length === 0) {
    return [...READ_ONLY_TOOL_ALLOWLIST];
  }
  return sanitized.value;
}

export function normalizeCustomRunCommandAllowlist(value: unknown): string[] | undefined {
  const sanitized = sanitizeStringArray(value);
  if (sanitized.status === 'missing') return undefined;
  if (sanitized.status === 'malformed') return [];
  return sanitized.value;
}

export function isRunPermissionCeiling(value: unknown): value is RunPermissionCeiling {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as {
    version?: unknown;
    source?: unknown;
    capability?: unknown;
    allowedTools?: unknown;
    allowedCommands?: unknown;
    eventSource?: unknown;
  };
  if (candidate.version !== 1) return false;
  if (candidate.eventSource !== undefined && (candidate.eventSource !== 'im' || candidate.source !== 'trigger')) return false;
  if (candidate.source !== 'trigger' && candidate.source !== 'im' && candidate.source !== 'scheduler') return false;
  if (normalizeRunCapability(candidate.capability) !== candidate.capability) return false;
  const capability = candidate.capability;
  if (candidate.source === 'trigger' && !isTriggerCapability(capability)) return false;
  if (candidate.source === 'im' && !isIMCapability(capability)) return false;
  if (candidate.source === 'scheduler' && capability !== 'scheduled') return false;
  if (candidate.source !== 'scheduler' && capability === 'scheduled') return false;
  if (capability !== 'custom' && capability !== 'scheduled' && candidate.allowedTools !== undefined) return false;
  if (capability !== 'custom' && candidate.allowedCommands !== undefined) return false;
  if (candidate.allowedTools !== undefined && !isStringArray(candidate.allowedTools)) return false;
  if (candidate.allowedCommands !== undefined && !isStringArray(candidate.allowedCommands)) return false;
  if (
    capability === 'custom'
    && (!isStringArray(candidate.allowedTools) || candidate.allowedTools.length === 0)
  ) return false;
  if (capability === 'scheduled' && !isStringArray(candidate.allowedTools)) return false;
  return true;
}

function freezeStringArray(value: string[] | undefined): readonly string[] | undefined {
  return value ? Object.freeze([...value]) : undefined;
}

function freezeCeiling(ceiling: RunPermissionCeiling): RunPermissionCeiling {
  return Object.freeze({
    ...ceiling,
    ...(ceiling.allowedTools ? { allowedTools: freezeStringArray([...ceiling.allowedTools]) } : {}),
    ...(ceiling.allowedCommands ? { allowedCommands: freezeStringArray([...ceiling.allowedCommands]) } : {}),
  });
}

const FALLBACK_READ_TRIGGER_CEILING = freezeCeiling({
  version: 1,
  source: 'trigger',
  capability: 'read_tools',
});

export function getReadOnlyRunToolAllowlist(): string[] {
  return [...READ_ONLY_TOOL_ALLOWLIST];
}

export function getSafeRunToolAllowlist(): string[] {
  return [...SAFE_TOOL_ALLOWLIST];
}

export function buildTriggerRunPermissionCeiling(
  action: TriggerAction,
  sourceType?: TriggerSource['type'],
): RunPermissionCeiling {
  const runtimeAction = action as TriggerAction & {
    capability?: unknown;
    permissions?: {
      allowedTools?: unknown;
      allowedCommands?: unknown;
    };
  };
  const capability = normalizeTriggerRunCapability(runtimeAction.capability);
  const customAllowedTools = capability === 'custom'
    ? normalizeCustomRunToolAllowlist(runtimeAction.permissions?.allowedTools)
    : undefined;
  const customAllowedCommands = capability === 'custom'
    ? normalizeCustomRunCommandAllowlist(runtimeAction.permissions?.allowedCommands)
    : undefined;
  return freezeCeiling({
    version: 1,
    source: 'trigger',
    capability,
    ...(sourceType === 'im' ? { eventSource: 'im' as const } : {}),
    ...(customAllowedTools ? { allowedTools: customAllowedTools } : {}),
    ...(customAllowedCommands !== undefined
      ? { allowedCommands: customAllowedCommands }
      : {}),
  });
}

export function buildIMRunPermissionCeiling(level: unknown): RunPermissionCeiling {
  return freezeCeiling({
    version: 1,
    source: 'im',
    capability: normalizeIMRunCapability(level),
  });
}

/**
 * Freeze the tools that actually exist at dispatch time. This is a reachability
 * snapshot, not a new grant: command, path, browser-site, enterprise-policy,
 * and confirmation gates still decide whether a reachable tool may act.
 */
export function buildScheduledRunPermissionCeiling(
  availableToolNames: readonly string[],
): RunPermissionCeiling {
  return freezeCeiling({
    version: 1,
    source: 'scheduler',
    capability: 'scheduled',
    allowedTools: [...availableToolNames],
  });
}

export function getRunPermissionCeilingFromContext(context: unknown): RunPermissionCeiling | null {
  if (!context || typeof context !== 'object') return null;
  const candidate = context as {
    runPermissionCeiling?: unknown;
  };
  if (isRunPermissionCeiling(candidate.runPermissionCeiling)) {
    return candidate.runPermissionCeiling;
  }
  if (candidate.runPermissionCeiling !== undefined) {
    return FALLBACK_READ_TRIGGER_CEILING;
  }
  return null;
}

function matchCommandGlob(command: string, pattern: string): boolean {
  const regex = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${regex}$`, 'i').test(command);
}

function customCommandAllowed(ceiling: RunPermissionCeiling, command: string): boolean {
  const allowedCommands = ceiling.allowedCommands;
  return Boolean(
    allowedCommands?.length &&
    allowedCommands.some((pattern) => {
      const hasWildcard = pattern.includes('*') || pattern.includes('?');
      if (hasShellControlSyntax(command)) {
        return !hasWildcard && pattern.toLowerCase() === command.toLowerCase();
      }
      return matchCommandGlob(command, pattern);
    }),
  );
}

function hasShellControlSyntax(command: string): boolean {
  return /&&|\|\||[;&|<>`]|\$\(|[\r\n]/.test(command);
}

export function decideToolUnderRunPermissionCeiling(
  ceiling: RunPermissionCeiling | null,
  toolName: string,
  input: Record<string, unknown>,
): CeilingDecision {
  if (!ceiling || ceiling.capability === 'full') return { decision: 'allow' };
  if (ceiling.capability === 'chat_only') {
    return { decision: 'deny', reason: 'Error: tool use is disabled for this chat-only run' };
  }
  if (ceiling.capability === 'scheduled') {
    return ceiling.allowedTools?.includes(toolName)
      ? { decision: 'allow' }
      : {
          decision: 'deny',
          reason: `Error: tool "${toolName}" is outside this scheduled run's host roster`,
        };
  }

  const allowedTools =
    ceiling.capability === 'read_tools'
      ? READ_ONLY_TOOL_ALLOWLIST
      : ceiling.capability === 'custom'
        ? (ceiling.allowedTools?.length ? ceiling.allowedTools : READ_ONLY_TOOL_ALLOWLIST)
        : SAFE_TOOL_ALLOWLIST;

  if (!allowedTools.some((pattern) => matchesToolPattern(toolName, pattern, input))) {
    return {
      decision: 'deny',
      reason: `Error: tool "${toolName}" is outside this unattended run's capability ceiling`,
    };
  }
  return { decision: 'allow' };
}

export function decideCommandUnderRunPermissionCeiling(
  ceiling: RunPermissionCeiling | null,
  info: { command: string; level: 'safe' | 'warn' | 'danger' | 'block'; reason?: string },
  readOnly: boolean,
  boundary: CmdBoundary,
): CeilingDecision {
  if (!ceiling || ceiling.capability === 'full') return { decision: 'allow' };
  // Scheduler uses the existing permissionMode strategy and headless-deny
  // callbacks for commands; this ceiling only prevents unreviewed tools from
  // reaching that strategy in the first place.
  if (ceiling.capability === 'scheduled') return { decision: 'allow' };
  if (ceiling.capability === 'chat_only' || ceiling.capability === 'read_tools') {
    return { decision: 'deny', reason: 'Error: command execution is outside this unattended run capability' };
  }
  if (ceiling.capability === 'safe_tools') {
    return { decision: 'deny', reason: 'Error: command execution is outside this safe_tools unattended run' };
  }
  if (info.level === 'block' || !customCommandAllowed(ceiling, info.command)) {
    return { decision: 'deny', reason: 'Error: command is not allowed by this custom unattended run' };
  }
  if (!readOnly && boundary !== 'inside') {
    return { decision: 'deny', reason: 'Error: command writes outside this unattended run scope' };
  }
  return { decision: 'allow' };
}

export function decideFileUnderRunPermissionCeiling(
  ceiling: RunPermissionCeiling | null,
  capability: 'read' | 'write',
  inRunScope: boolean,
): CeilingDecision {
  if (!ceiling || ceiling.capability === 'full') return { decision: 'allow' };
  // Scoped path authorization + permissionMode remain the scheduler's file
  // policy, including run-local grants that are disposed in its finally.
  if (ceiling.capability === 'scheduled') return { decision: 'allow' };
  if (ceiling.capability === 'chat_only') {
    return { decision: 'deny', reason: 'Error: file access is disabled for this chat-only run' };
  }
  if (ceiling.capability === 'read_tools' && capability === 'write') {
    return { decision: 'deny', reason: 'Error: write access is outside this read-only unattended run' };
  }
  if (!inRunScope) {
    return { decision: 'deny', reason: 'Error: file path is outside this unattended run scope' };
  }
  return { decision: 'allow' };
}

export function decideStateChangingToolUnderRunPermissionCeiling(
  ceiling: RunPermissionCeiling | null,
  kind: 'browser' | 'self-extension' | 'plugin',
  /**
   * The operation-class policy's verdict for this browser action, computed by
   * the caller (`registry.ts`) from `decideBrowserOperation`. Required for
   * `kind === 'browser'` under a scheduled ceiling — see below. Meaningless
   * for self-extension and plugin tools.
   */
  browserPolicyVerdict?: BrowserOperationState,
): CeilingDecision {
  if (!ceiling || ceiling.capability === 'full') return { decision: 'allow' };
  if (ceiling.capability === 'scheduled') {
    // Preserve pre-authorized browser-site behavior, but never allow an
    // unattended task to install/modify durable capabilities or identity.
    //
    // Plugin tools side with self-extension rather than browser: a browser
    // site the user pre-authorized is a bounded, named target, while a plugin
    // tool is arbitrary third-party code whose behavior nobody has bounded.
    // Letting one run unattended needs its own product decision — denying is
    // the loosenable default, allowing is not.
    //
    // Browser is no longer an UNCONDITIONAL allow either. It used to be, on
    // the reasoning that the per-site verdict downstream was the real gate.
    // That made the scheduled ceiling the one capability tier with no opinion
    // at all about browser automation — a scheduled task inherited whatever a
    // site grant happened to permit, including page scripting. It now routes
    // through the same operation-class decision every other run mode uses:
    // 'deny' stops here, and an omitted verdict is treated as a caller that
    // has not evaluated the policy (fail closed rather than assume allow).
    // 'ask' is allowed THROUGH — the confirmation seam, not this ceiling,
    // owns whether an unattended approval channel can answer it.
    if (kind !== 'browser') {
      return { decision: 'deny', reason: `Error: ${kind} is outside this scheduled run capability` };
    }
    return browserPolicyVerdict === 'allow' || browserPolicyVerdict === 'ask'
      ? { decision: 'allow' }
      : {
          decision: 'deny',
          reason: 'Error: browser action is not permitted by the unattended browser policy',
        };
  }
  return {
    decision: 'deny',
    reason: `Error: ${kind} action is outside this unattended run capability`,
  };
}
