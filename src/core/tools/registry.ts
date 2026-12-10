import { browserPermissionResourceFor, resolveBrowserPermissionConfig, type BrowserPermissionTarget } from '@/core/permissions/browserPermissionConfig';
import { evaluateBrowserPermissionGate } from '@/core/permissions/browserPermissionGate';
import { evaluatePlanGate, getPlanMode } from '../agent/planMode';
import { buildTeamConfirmationIdentity } from '../agent/teamConfirmationIdentity';
import type { ToolDefinition, ToolResult, ToolExecutionContext } from '../../types';
import { mcpManager } from '../mcp/client';
import { ENTERPRISE_SERVER_PREFIX, parseNamespacedToolName } from '../mcp/toolName';
import { analyzeCommand, type ConfirmationInfo, type DangerLevel } from './commandSafety';
import {
  checkReadPath,
  checkConversationResultRead,
  checkWritePath,
  checkListPath,
  authorizeWorkspace,
  scopedAuthorizeWorkspace,
  createAuthorizationScope,
  disposeAuthorizationScope,
  hasFullShellAuthorizationScope,
  isInScopedAuthorizedWorkspace,
  type AuthorizationScopeId,
} from './pathSafety';
import { getI18n, format } from '../../i18n';
import { offeredToolsHint } from './offeredToolsHint';
import { useMCPStore } from '@/stores/mcpStore';
import { mergeToolInventory, summarizeMcpConnectionError, type InventoryCandidate, type InventoryReason } from './toolInventory';
import { getSettingsReader } from '../agent/ports/settingsReader';
import { useChatStore } from '../../stores/chatStore';
import { getPermissionStrategy } from '../permissions/permissionMode';
import { effectivePermissionMode } from '../permissions/effectivePermissionMode';
import {
  answersPageDialog,
  browserToolTargetsPage,
  classifyBrowserTool,
  isScriptingBrowserTool,
  navigatesOnly,
  normalizeBrowserOrigin,
  refuseBrowserBatch,
  summarizeBrowserBatch,
  toLegacyBrowserToolConsequence,
  uploadsFile,
  type BrowserDenialReasonCode,
} from '../permissions/browserToolPolicy';
import {
  classifyPluginTool,
  hasPluginGrant,
  grantPluginServer,
  pluginServerOf,
} from '../permissions/pluginToolPolicy';
import {
  browserDenialReasonText as sharedBrowserDenialReasonText,
  browserUploadRefusalText,
} from '../permissions/browserDenialReasonText';
import {
  readFileIdPin,
  resolveUploadFiles,
  summarizeUploadFiles,
  type ApprovedUploadFile,
} from '../permissions/browserUploadFiles';
import { classifyHighRiskUrl } from '../permissions/highRiskSites';
import { isPaymentPagePath, isPaymentPageTitle } from '../permissions/governmentPaymentPage';
import { classifyConnectorAction, connectorServerWrites, type ConnectorActionKind, type ConnectorToolHints } from '../permissions/connectorActionPolicy';
import { describeConnectorTarget, shownRecipients } from '../permissions/connectorActionTarget';
import { grantTask, hasTaskGrant } from '../permissions/taskGrants';
import {
  notifyUnattendedDenial,
  resolveUnattendedConfirmation,
} from '../permissions/unattendedConfirmation';
import { deriveRunInteractionMode } from '../agent/runInteractionMode';
import { classifySelfExtension } from '../permissions/selfExtensionPolicy';
import { saveAgentWouldReplace } from './helpers/abuItemPaths';
import { saveTeamWouldReplace } from '../team/teamLookup';
import {
  analyzeCommandBoundary,
  resolveFullNoWorkspaceCommandWriteTargets,
  type CmdBoundary,
} from '../permissions/commandBoundary';
import { commandWritableDirectories, isInsideWorkingDirs } from '../permissions/workingDirs';
import { reviewAction } from '../safety/reviewer';
import { getLoopContext } from '../agent/permissionBridge';
import { homeDir } from '@tauri-apps/api/path';
import { lstat } from '@tauri-apps/plugin-fs';
import { TOOL_NAMES } from './toolNames';
import { applyOSPermissionGuideIfNeeded } from './osPermissionGuide';
import { isLabsFlagOn } from '../labs/resolve';
import { LABS_APPS, LABS_TODOS_INBOX } from '../labs/registry';
import {
  decideCommandUnderRunPermissionCeiling,
  decideFileUnderRunPermissionCeiling,
  decideStateChangingToolUnderRunPermissionCeiling,
  decideToolUnderRunPermissionCeiling,
  getRunPermissionCeilingFromContext,
} from '../permissions/runPermissionCeiling';
import { getLargeWriteBlockReason } from '../agent/hooks/largeWriteGuard';
import {
  browserChannelForTool,
  buildBrowserSignalContext,
  buildBrowserSignalRecord,
  classifyBlockedPage,
  classifyBrowserToolError,
  deriveTargetKey,
  detectFrameHint,
  getCachedTabOrigin,
  isBrowserToolResultError,
  jsDialogSignals,
  noteBrowserToolOutcome,
  noteTabOrigin,
  safeRecordBrowserSignal,
  type BrowserSignalEvent,
} from '../observability/browserSignals';
import { toolResultToString as browserSignalToolResultToString } from './toolResultToString';

/**
 * Builtin tools whose availability is gated on a Labs experiment. A gated-off
 * tool must be neither advertised (getAllTools) nor executable (executeAnyTool)
 * — the two checks below keep parity so toggling the flag off fully retracts
 * the tool, matching the old compile-time gate's fail-safe (the tool stays
 * registered, so this map is the single source of truth for "is it live").
 */
const LABS_GATED_TOOLS: Record<string, string> = {
  [TOOL_NAMES.CREATE_TODO]: LABS_TODOS_INBOX,
  [TOOL_NAMES.APP_PREPARE]: LABS_APPS,
};

/** Shared by inventory and execution; never duplicate the experiment gate map. */
export function isToolGatedOff(name: string): boolean {
  const experimentId = LABS_GATED_TOOLS[name];
  return experimentId !== undefined && !isLabsFlagOn(experimentId);
}

/** The Labs experiment id gating `name`, or undefined if `name` isn't
 *  Labs-gated at all. Single source of truth alongside `isToolGatedOff` —
 *  used by the shared inventory to explain why a tool is gated off. */
export function getToolLabsGateId(name: string): string | undefined {
  return LABS_GATED_TOOLS[name];
}
import {
  beginToolOperationAuthorization,
  captureFilePlanningGuard,
  captureFileOperationOwner,
  requiresHostFileOperations,
  freezeToolInput,
  type OperationAuthorizationDecision,
} from './operationAuthorization';
import { finalizeToolApproval, rememberToolApproval, filesForToolApproval, scopeForToolApproval, releaseToolApproval } from './approvalFinalization';
import { snapshotToolOutputs, type OutputCapture } from '../session/outputSnapshots';
import { FileOperationDenied, type ToolFileAccess } from '@/core/tools/fileOperation';
import { uint8ArrayToBase64 } from '@/core/tools/helpers/toolHelpers';
import { hasToolFileTargets, planToolFiles } from '@/core/tools/fileToolTargets';
import { parsePatchOperations, resolvePatchPath } from '@/core/tools/definitions/patchTools';
import { rewriteShellApplyPatch } from '@/core/tools/applyPatchCommand';
export { finalizeToolApproval } from './approvalFinalization';

// Cache home dir for command-boundary resolution (only resolved on first safe write command).
let cachedHomeDir: string | null = null;
async function getCachedHomeDir(): Promise<string> {
  if (cachedHomeDir === null) cachedHomeDir = await homeDir();
  return cachedHomeDir;
}

/**
 * Extract text-only representation from a ToolResult. Relocated to
 * `./toolResultToString` (P1-3B-3A item 2, a zero-import leaf module so the
 * sidecar's `ToolInvoker` shims can use the REAL implementation without
 * dragging this whole file's store/mcp/enterprise graph); re-exported here
 * for existing callers.
 */
export { toolResultToString } from './toolResultToString';

/**
 * Check if a ToolResult contains image content.
 */
export function toolResultHasImages(result: ToolResult): boolean {
  if (typeof result === 'string') return false;
  return result.some((c) => c.type === 'image');
}

/**
 * Validate tool input against its schema's required fields.
 * Only checks for missing/null/undefined — does NOT over-validate types
 * (LLMs may pass numbers as strings, etc., and that's usually fine).
 * Returns an error string if validation fails, null if OK.
 */
function validateToolInput(tool: ToolDefinition, input: Record<string, unknown>): string | null {
  // Detect tool call args that failed to parse as JSON. Note: when the LLM
  // hits max_tokens mid tool-call (finish_reason='length'), the openai-compatible
  // adapter now drops broken tool calls and signals stopReason='max_tokens' so
  // the agent loop's escalation can retry — that path no longer reaches here.
  // This branch covers the remaining cases: model genuinely produced invalid JSON.
  if ('_parse_error' in input) {
    const requiredFields = tool.inputSchema.required ?? [];
    const requiredHint = requiredFields.length > 0
      ? `\n该工具的必填参数：${requiredFields.join(', ')}`
      : '';
    return `Error: 工具 "${tool.name}" 的调用参数不是合法 JSON，无法解析。` +
      requiredHint +
      `\n请重新调用该工具，arguments 字段必须是严格序列化的 JSON 字符串。` +
      `如果连续多次失败，可能是模型本轮输出已达上限。`;
  }

  const required = tool.inputSchema.required;
  if (!required || required.length === 0) return null;

  const missing: string[] = [];
  for (const field of required) {
    if (input[field] === undefined || input[field] === null) {
      missing.push(field);
    }
  }

  if (missing.length === 0) return null;

  // Build actionable error message with expected schema
  const schemaHint = required.map(f => {
    const prop = tool.inputSchema.properties[f];
    const type = prop?.type ?? 'string';
    return `  ${f}: ${type}${prop?.description ? ` — ${prop.description}` : ''}`;
  }).join('\n');

  return `Error: tool "${tool.name}" is missing required parameter(s): ${missing.join(', ')}.\n` +
    `Expected parameters:\n${schemaHint}\n` +
    `Please retry with all required parameters.`;
}

class ToolRegistry {
  private tools: Map<string, ToolDefinition> = new Map();

  register(tool: ToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  getAll(): ToolDefinition[] {
    return Array.from(this.tools.values());
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  remove(name: string): void {
    this.tools.delete(name);
  }

  async execute(name: string, input: Record<string, unknown>, context?: ToolExecutionContext): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return `Error: Unknown tool "${name}"`;
    }

    // Validate required parameters before execution
    const validationError = validateToolInput(tool, input);
    if (validationError) {
      return validationError;
    }

    try {
      return await tool.execute(input, context);
    } catch (err) {
      return `Error executing tool "${name}": ${err instanceof Error ? err.message : String(err)}`;
    }
  }
}

export const toolRegistry = new ToolRegistry();

/**
 * Playwright browser tools that overlap with Abu's in-app browser or Chrome bridge.
 * When either Abu browser runtime is connected, these are filtered out to avoid
 * the LLM accidentally launching a separate Chromium instance.
 *
 * The shared inventory uses this list for both schema and diagnostic views.
 */
export const PLAYWRIGHT_BROWSER_TOOLS = new Set([
  'playwright__browser_tabs',
  'playwright__browser_tab_open',
  'playwright__browser_navigate',
  'playwright__browser_click',
  'playwright__browser_type',
  'playwright__browser_select_option',
  'playwright__browser_take_screenshot',
  'playwright__browser_snapshot',
  'playwright__browser_run_code',
  'playwright__browser_wait_for',
  'playwright__browser_tab_close',
  'playwright__browser_press_key',
  'playwright__browser_scroll',
  'playwright__browser_drag',
  'playwright__browser_hover',
  'playwright__browser_handle_dialog',
  'playwright__browser_file_upload',
]);

/**
 * What an MCP tool says about itself, for the connector gate: the server's
 * `destructiveHint` and `openWorldHint` when it said `true`, and its
 * description (read when the name says nothing).
 */
function mcpToolHints(name: string): ConnectorToolHints | undefined {
  const parsed = parseNamespacedToolName(name);
  if (!parsed) return undefined;
  // A server that is gone or blocked has an empty tool list; the name then decides.
  const serverTools = mcpManager.getServerTools(parsed.serverName);
  const tool = serverTools.find((candidate) => candidate.name === name);
  if (!tool) return undefined;
  return {
    ...(connectorServerWrites(serverTools.map((candidate) => ({
      name: candidate.name,
      ...(typeof candidate.description === 'string' && candidate.description !== '' ? { description: candidate.description } : {}),
      ...(candidate.mcpDestructiveHint === true ? { destructiveHint: true } : {}),
    }))) ? { serverWrites: true } : {}),
    ...(tool.mcpDestructiveHint === true ? { destructiveHint: true } : {}),
    ...(tool.mcpOpenWorldHint === true ? { openWorldHint: true } : {}),
    ...(typeof tool.description === 'string' && tool.description !== '' ? { description: tool.description } : {}),
  };
}

/** Explicitly disabled configuration wins even while its old connection remains. */
function isMcpServerDisabled(serverName: string): boolean {
  return useMCPStore.getState().servers[serverName]?.config.enabled === false;
}

function disabledMcpToolReason(name: string): string | undefined {
  // A builtin with a namespaced name is still a builtin, not that MCP server.
  if (toolRegistry.has(name) && !isToolGatedOff(name)) return undefined;
  const parsed = parseNamespacedToolName(name);
  if (!parsed || !isMcpServerDisabled(parsed.serverName)) return undefined;
  return `Error: ${format(getI18n().toolResult.capabilitySnapshot.reasonMcpDisabled, { server: parsed.serverName })}`;
}

function browserRunMode(toolContext?: ToolExecutionContext): 'attended' | 'unattended' {
  const conversation = toolContext?.conversationId
    ? useChatStore.getState().conversations[toolContext.conversationId] : undefined;
  const runPermissionCeiling = getRunPermissionCeilingFromContext(toolContext);
  const derivedMode = deriveRunInteractionMode({
    ...(toolContext?.authorizationScopeId !== undefined
      ? { authorizationScopeId: toolContext.authorizationScopeId } : {}),
    ...(runPermissionCeiling !== null ? { runPermissionCeiling } : {}),
    ...(conversation?.triggerId !== undefined ? { triggerId: conversation.triggerId } : {}),
    ...(conversation?.scheduledTaskId !== undefined ? { scheduledTaskId: conversation.scheduledTaskId } : {}),
    ...(toolContext?.initiatedBy !== undefined ? { initiatedBy: toolContext.initiatedBy } : {}),
  });
  return toolContext?.interactionMode === 'background' || derivedMode === 'background' ? 'unattended' : 'attended';
}

/** Disabled services must leave a refusal trace without contacting their browser. */
function recordBrowserBoundaryDenial(name: string, input: Record<string, unknown>, context?: ToolExecutionContext, reason: BrowserDenialReasonCode = 'server-disabled'): void {
  const opClass = classifyBrowserTool(name, input);
  if (opClass === null) return;
  safeRecordBrowserSignal(() => buildBrowserSignalRecord(
    { kind: 'gate_denied', tool: name, opClass, reason, runMode: browserRunMode(context) },
    buildBrowserSignalContext(browserChannelForTool(name) ?? 'builtin', context?.conversationId, Date.now(), context?.loopId),
  ));
}

/** Shared host inventory: live schemas plus known unavailable capabilities. */
export function getToolInventory(): InventoryCandidate[] {
  const candidates: InventoryCandidate[] = toolRegistry.getAll().map((tool) => {
    const experimentId = getToolLabsGateId(tool.name);
    return {
      name: tool.name, source: { kind: 'builtin' }, definition: tool,
      unavailableReasons: experimentId !== undefined && isToolGatedOff(tool.name)
        ? [{ kind: 'labs-gated', experimentId }] : [],
    };
  });
  const configured = useMCPStore.getState().servers;
  const connected = new Set(mcpManager.getConnectedServers());
  const hasAbuBrowser = ['abu-browser', 'abu-browser-bridge'].some(
    name => connected.has(name) && !isMcpServerDisabled(name),
  );
  const serverNames = new Set([...connected, ...Object.keys(configured)]);
  for (const server of serverNames) {
    const entry = configured[server];
    // getServerTools applies enterprise visibility and excludes app-only tools.
    const live = new Map((connected.has(server) ? mcpManager.getServerTools(server) : []).map(tool => [tool.name, tool]));
    // Connected runtimes own their current model-visible names. Cached names
    // may have been removed or hidden by visibility policy; do not relabel
    // those as a disconnected server or expose them through diagnostics.
    const knownOfflineNames = !connected.has(server) || entry?.config.enabled === false
      ? (entry?.tools ?? []).map(tool => `${server}__${tool.name}`) : [];
    const names = new Set([...live.keys(), ...knownOfflineNames]);
    for (const name of names) {
      const definition = live.get(name);
      const unavailableReasons: InventoryReason[] = [];
      if (entry?.config.enabled === false) {
        unavailableReasons.push({ kind: 'mcp-disabled', server });
      } else if (!definition) {
        unavailableReasons.push({
          kind: 'mcp-not-connected', server,
          status: entry && entry.status !== 'connected' ? entry.status : 'disconnected',
          error: summarizeMcpConnectionError(entry?.error),
        });
      } else if (hasAbuBrowser && PLAYWRIGHT_BROWSER_TOOLS.has(name)) {
        unavailableReasons.push({ kind: 'duplicate-browser-tool', server });
      }
      candidates.push({ name, source: { kind: 'mcp', server }, definition, unavailableReasons });
    }
  }
  return mergeToolInventory(candidates);
}

/** Model-visible schemas never include disconnected or gated capabilities. */
export function getAllTools(): ToolDefinition[] {
  return getToolInventory().flatMap(entry =>
    entry.definition && entry.unavailableReasons.length === 0 ? [entry.definition] : [],
  );
}

/**
 * Callback type for command confirmation.
 *
 * `loopId` is not optional in practice — it is how the request is stamped with
 * the conversation that owns it. Without it `requestCommandConfirmation` falls
 * back to `getCurrentLoopContext()`, which returns the FIRST entry of the
 * global loop map; with a second loop registered the dialog is tagged with the
 * wrong conversation, `ChatView` filters it out, and the run waits forever on
 * an approval nobody can see. Mirrors `FilePermissionCallback` below.
 */
export type CommandConfirmCallback = (info: ConfirmationInfo, loopId?: string) => Promise<boolean>;

/**
 * Callback type for file permission requests
 */
export type FilePermissionCallback = (request: {
  teamIdentity?: import('../agent/teamConfirmationIdentity').TeamConfirmationIdentity;
  teamAuthorizationScopeId?: string;
  additionalCapabilities?: Array<'read' | 'write'>;
  path: string;
  capability: 'read' | 'write';
  toolName: string;
  /** Sub-agent stamped by the trusted executor, when known. */
  agentName?: string;
}, loopId?: string) => Promise<boolean>;

/**
 * Map of file-related tools to their path extraction logic
 */
// Use a definedness/type check, NOT a truthy check: an empty-string path is
// "present but invalid" and must still flow THROUGH the boundary check (which
// rejects it), not skip it. A truthy `i.path ?` treats '' as falsy → returns
// null → the whole permission/boundary block is bypassed for path: ''.
export interface FileToolPathTarget { path: string; capability: 'read' | 'write' }

export const FILE_TOOL_PATH_MAP: Record<string, (input: Record<string, unknown>) => FileToolPathTarget | FileToolPathTarget[] | null> = {
  [TOOL_NAMES.READ_FILE]:      (i) => typeof i.path === 'string' ? { path: i.path, capability: 'read' } : null,
  [TOOL_NAMES.LIST_DIRECTORY]: (i) => typeof i.path === 'string' ? { path: i.path, capability: 'read' } : null,
  [TOOL_NAMES.WRITE_FILE]:     (i) => typeof i.path === 'string' ? { path: i.path, capability: 'write' } : null,
  [TOOL_NAMES.EDIT_FILE]:      (i) => typeof i.path === 'string' ? { path: i.path, capability: 'write' } : null,
  // Every file section of the patch is a write target (a move writes its
  // destination and removes its source). The planner resolves the same list
  // when a host authorization provider is installed; this extractor serves
  // the path check when none is.
  [TOOL_NAMES.APPLY_PATCH]:    (i) => {
    const parsed = parsePatchOperations(typeof i.input === 'string' ? i.input : '');
    if ('error' in parsed) return null;
    return parsed.operations.flatMap((op): FileToolPathTarget[] => [
      { path: resolvePatchPath(op.path, null), capability: 'write' },
      ...(op.type === 'update' && op.moveTo ? [{ path: resolvePatchPath(op.moveTo, null), capability: 'write' as const }] : []),
    ]);
  },
  [TOOL_NAMES.DELETE_FILE]:    (i) => typeof i.path === 'string' ? { path: i.path, capability: 'write' } : null,
  [TOOL_NAMES.SEARCH_FILES]:   (i) => typeof i.path === 'string' ? { path: i.path, capability: 'read' } : null,
  [TOOL_NAMES.FIND_FILES]:     (i) => typeof i.path === 'string' ? { path: i.path, capability: 'read' } : null,
  // Uploading is a read of local data. It must pass the same path/scope gate as
  // read_file before any IM network side effect occurs.
  [TOOL_NAMES.SEND_FILE]:      (i) => typeof i.path === 'string' ? { path: i.path, capability: 'read' } : null,
};

/**
 * Result of {@link checkToolApproval} — the single source of truth for
 * "is this tool call allowed to execute". `reason` on a `'deny'` decision is
 * the EXACT `ToolResult` error string `executeAnyTool` used to return
 * directly before this function was extracted (P1-3d-3) — callers that
 * short-circuit on `'deny'` return `reason` verbatim to preserve behavior.
 */
/**
 * What the browser gate learned at APPROVAL time and the executor must carry
 * down to the browser host — the fix for the TOCTOU gap U5 closes.
 *
 * The gate resolves which page an action targets, then approves it. Between
 * that approval and the action landing, the page can move: a server redirect,
 * `window.location`, a meta refresh. Until now nothing rechecked, so a click
 * approved for `https://shop.example.com` could execute on whatever the tab
 * had drifted to. `expectedOrigin` travels with the call (over `_meta`, never
 * the model-visible tool schema) so the host can compare it against the view's
 * actual URL immediately before acting.
 *
 * `runMode` rides along because ONE of the host's two rules is scoped by run
 * mode, not both. The COMPARISON runs in both modes (review ruling I3): the
 * refusal only ever fires when the page genuinely drifted cross-origin between
 * approval and execution, which is a bug whoever is watching, and nobody
 * perceives a sub-second redirect landing before their approved click. What
 * stays unattended-only is the MISSING-value rule — a pinned action that
 * carried no `expectedOrigin` is refused when unattended (the gate never
 * approves one, so absence means the chain broke) while an attended call with
 * no pin keeps its exact pre-U5 path. See `assertOriginPin` in
 * `electron/browserHost.cjs`. `runMode` is also what `get_downloads` filtering
 * needs shell-side.
 */
export interface BrowserExecutionPin {
  runMode: 'attended' | 'unattended';
  /**
   * The origin the gate approved. Absent when the action targets no resolvable
   * page (`get_tabs`, `connection_status`, `get_downloads`, a history
   * navigation) — which for an UNATTENDED state-changing action is itself a
   * refusal at the host, since the gate never lets one of those through.
   */
  expectedOrigin?: string;
  /** One native popup during this approved top-level built-in browse action. */
  popupOrigin?: string;
  /**
   * `batch` only: the origin the gate approved for each embedded region the
   * batch's steps target, keyed by frame handle. The run re-checks each
   * frame-targeted step against its own entry — the page-level
   * `expectedOrigin` cannot stand in, because a third-party region navigating
   * away does not change the tab's address at all.
   */
  expectedFrameOrigins?: Record<string, string>;
  /**
   * U6 / F2.4 — the gate saw `authState: 'login_required'` for this action's
   * tab. Set only when true, and consumed SHELL-SIDE (an unattended run never
   * gets here — it was already refused), so an attended result can carry the
   * "sign in first" note the model needs. It is deliberately NOT forwarded to
   * the host: the host is where the fact came from, and re-sending it would
   * make a page-observable field look like an instruction to the host.
   */
  loginRequired?: true;
  /**
   * T5 — the files the gate resolved and the user confirmed for an
   * `upload_file` call: canonical path, base name, size.
   *
   * It travels for the same reason `expectedOrigin` does, one step further
   * along the same argument. The origin pin stops an approved action landing
   * on a page that moved; this stops an approved upload sending a FILE other
   * than the one the confirmation named. Both are facts the gate learned and
   * the model must not be able to restate: the runtime reads only this list,
   * and refuses outright when it is absent (`abu-browser-bridge/src/tools.ts`).
   */
  approvedUploadFiles?: ApprovedUploadFile[];
}

export interface ToolApprovalDecision {
  decision: 'allow' | 'deny';
  reason?: string;
  /** Canonical file path that the executor must use for an approved file tool. */
  executionPath?: string;
  /** Complete captured parameters; executors must consume this exact request. */
  executionInput?: Readonly<Record<string, unknown>>;
  /** Browser-only: approval-time facts the executor must carry to the host. */
  browserExecution?: BrowserExecutionPin;
}

/**
 * The full tool-call approval chain (P1-3d-3,
 * docs/2026-07-21-phase1-p3d-tool-migration-design.md §3): command safety
 * analysis (+ optional AI review + user confirmation), file-path permission
 * checks (`FILE_TOOL_PATH_MAP` → pathSafety, + optional AI review + user
 * permission prompt), and the enterprise policy pre-check — in that exact
 * order. This is a SURGICAL EXTRACTION of what used to be the first half of
 * `executeAnyTool`'s body (behavior-preserving refactor, no logic changed —
 * see `toolRegistry.integration.test.ts` for the regression coverage this
 * relies on). `executeAnyTool` calls this first and only proceeds to
 * `execute()` on `'allow'`.
 *
 * This is also the SINGLE SOURCE OF TRUTH the sidecar's `approval.check`
 * reverse-RPC handler (`agentLoopRunner.ts`'s `handleApprovalCheck`) calls
 * for tools the sidecar wants to run locally — never duplicate this chain,
 * always call through here (fail-closed: an approval decision made anywhere
 * else risks drifting from this one and silently reopening the exact policy
 * gap P1-3d-1 flagged).
 *
 * Every UI-facing callback (`onRequireConfirmation`/`onRequireFilePermission`)
 * and every side-effecting call (`authorizeWorkspace`, `showPolicyConfirm`)
 * stays exactly as it was — this function still runs shell-side only.
 */
/**
 * Resolve which page a browser action targets: both the exact `origin` (the
 * key every site verdict is stored under) and the FULL `url`.
 *
 * The full URL is what `highRiskSites.ts` needs — `/transfer`, `/checkout`
 * and their kin live in the path, which an origin throws away — and it is
 * deliberately kept alongside the origin rather than replacing it, so the
 * site-verdict lookup keeps its exact pre-U5 key.
 *
 * `navigate` carries the destination in its input; every other action only
 * carries a `tabId`, so we ask the same browser server for its tab list
 * (`get_tabs` returns each tab's URL) and match the id. Best-effort: any
 * failure resolves to nulls, which the gate treats as "unknown site" — the
 * action can still be approved, but only one conversation at a time, never
 * persistently.
 *
 * The same listing also carries `authState` (U6 / F2.4) when the browser host
 * has seen that origin ask for a login, so the login-expiry check costs no
 * extra round trip. A `navigate` resolves no `authState`: its destination has
 * not been visited yet, and the flag is about where a tab IS.
 */
interface BrowserActionTarget {
  /**
   * The origin the action will actually RUN at — the FRAME's origin when the
   * call names an embedded region, the tab's otherwise. This is the key every
   * site verdict is looked up under and the origin the execution pin carries,
   * so a frame-targeted action is authorized against the site whose document
   * it will touch, not against the page that embeds it.
   */
  origin: string | null;
  url: string | null;
  /**
   * `'login_required'` when the host flagged this tab's origin. ADVISORY: read
   * only on the deny side of the gate (see the U6 block below). A page cannot
   * author it — the built-in host derives it from HTTP status and navigation
   * URL, and the extension channel reports no `authState` at all — but even if
   * one could, widening is structurally impossible: nothing downstream turns
   * this value into an allow.
   */
  authState: 'login_required' | null;
  /**
   * The TAB's own origin, when the action targets a region inside it.
   *
   * Both have to pass: a region is authorized on its own account, and a page
   * the user blocked must not become operable through an iframe it embeds.
   * Absent when the action targets the main document, where the two are the
   * same thing.
   */
  topOrigin?: string | null;
  /** The tab's top-level URL, for the high-risk check when a frame is named. */
  topUrl?: string | null;
  /**
   * The tab's title, as the page wrote it. Read only to tighten: a title that
   * says the page takes a payment makes a government page ask every time
   * (`governmentPaymentPage.ts`); nothing a title says loosens anything.
   */
  topTitle?: string;
  /**
   * Distinct origins of the page's addressable embedded regions.
   *
   * Only regions the browser could confirm (`accessible`) are listed: the
   * shared type is explicit that an inaccessible region's origin is a hint the
   * embedding page could author, and this list is what a merged grant would be
   * written against. The user is asked about the page and its regions ONCE,
   * rather than region by region, which is how per-origin authorization stays
   * correct without becoming a wall of prompts.
   */
  embeddedOrigins?: string[];
  /** For a `batch`: the origin each region its steps target is showing now. */
  frameOrigins?: Record<string, string>;
  /** The URL of each named region, for the high-risk check. */
  frameUrls?: string[];
  /**
   * A region was named but the browser could not confirm what it is showing —
   * it is gone, unreachable on this channel, or not an ordinary web page.
   * `origin` is null in that case, which is what makes the call ask (attended)
   * or refuse (unattended) instead of falling back to the embedding page's
   * authorization.
   */
  frameUnverified?: true;
}

/** Only the one value the gate acts on; anything else is treated as absent. */
function parseTabAuthState(value: unknown): 'login_required' | null {
  return value === 'login_required' ? 'login_required' : null;
}

async function resolveBrowserActionTarget(
  namespacedName: string,
  input: Record<string, unknown>,
  conversationId?: string,
  agentRunId?: string,
): Promise<BrowserActionTarget> {
  // Same shared parse as the gate that called us and the dispatcher that will
  // run this (U9 / C1) — never a second, local split. Callers only reach here
  // for a name `classifyBrowserTool` already accepted, so the null branch is
  // unreachable defense: an unresolvable target is "unknown origin", which
  // asks (attended) or refuses (unattended).
  const parsed = parseNamespacedToolName(namespacedName);
  if (parsed === null) return { origin: null, url: null, authState: null };
  const { serverName, toolName } = parsed;

  if (toolName === 'navigate' || toolName === 'create_tab') {
    // Only `goto` actually navigates to `input.url`. For back/forward/reload
    // the executor ignores `url` entirely, so trusting it here would let a
    // decoy url ride an allowed-site verdict while the browser goes somewhere
    // else (history/reload). Destination is unknowable → null → ask.
    const action = toolName === 'create_tab' ? 'goto' : (typeof input.action === 'string' ? input.action : 'goto');
    if (action !== 'goto') return { origin: null, url: null, authState: null };
    const url = typeof input.url === 'string' ? input.url : undefined;
    const origin = url ? normalizeBrowserOrigin(url) : null;
    // The url is reported only when it resolved to a real http(s) origin, so a
    // `javascript:`/`about:` string never reaches the high-risk classifier as
    // if it were a page address.
    return { origin, url: origin !== null ? (url ?? null) : null, authState: null };
  }

  const tabId = Number(input.tabId);
  if (!Number.isFinite(tabId)) return { origin: null, url: null, authState: null };
  // Which embedded regions this call names — one for a single action, possibly
  // several for a batch. Read here and not later because it decides whether
  // the listing has to carry the tab's frame tree at all.
  const namedFrames = framesNamedBy(toolName, input);
  try {
    // Approval must never hang on a wedged browser server: the MCP browser
    // timeout is 120s, so race a short deadline and fall back to "unknown
    // origin" (which just asks).
    //
    // The conversation id is REQUIRED here, not optional: every agent tab is
    // owned by the conversation that opened it, and a caller that sends none
    // is a legacy caller that can only see legacy tabs. Without it the gate
    // resolves null for every owned tab — the site the user explicitly
    // blocked stops being denied, persistent site grants stop applying, and
    // unattended runs deny everything.
    //
    // `createIfEmpty: false` keeps this probe read-only: the host's get_tabs
    // provisions an automation view when the caller owns none, and a *gate*
    // query must never be the thing that opens a tab (the action it is gating
    // may well be denied).
    const result = await Promise.race([
      mcpManager.callTool(serverName, 'get_tabs', {}, {
        conversationId,
        // The run id is as REQUIRED as the conversation id, and for the same
        // reason: the host owns tabs by the pair, so a probe that sent only the
        // conversation would list the MAIN loop's tabs and resolve null for
        // every tab a subagent opened — silently re-opening the exact fail-open
        // (blocked sites stop being denied, unattended runs deny everything)
        // that threading the conversation id closed.
        agentRunId,
        createBrowserTabIfEmpty: false,
        // The gate's ONLY probe. A frame-targeted action is authorized against
        // the frame's own origin, and the merged ask needs to know which
        // regions the page embeds, so the tree has to ride this listing rather
        // than cost a second round trip.
        framesForTabId: tabId,
      }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
    ]);
    if (result === null || typeof result !== 'string') return { origin: null, url: null, authState: null };
    const parsed = JSON.parse(result) as {
      windows?: Array<{
        tabs?: Array<{
          tabId?: number;
          url?: string;
          title?: unknown;
          authState?: unknown;
          frames?: unknown;
        }>;
      }>;
    };
    for (const win of parsed.windows ?? []) {
      for (const tab of win.tabs ?? []) {
        if (tab.tabId !== tabId) continue;
        const topOrigin = normalizeBrowserOrigin(tab.url);
        const topUrl = topOrigin !== null ? (tab.url ?? null) : null;
        const authState = parseTabAuthState(tab.authState);
        const topTitle = typeof tab.title === 'string' && tab.title !== '' ? { topTitle: tab.title } : {};
        const regions = readFrameNodes(tab.frames);
        const embeddedOrigins = embeddedOriginsOf(regions, topOrigin, namedFrames);
        if (namedFrames.length === 0) {
          return {
            origin: topOrigin,
            url: topUrl,
            authState,
            ...topTitle,
            ...(embeddedOrigins.length > 0 ? { embeddedOrigins } : {}),
          };
        }
        // Every named region has to resolve to an origin the BROWSER confirmed.
        // One that does not leaves `origin` null, which asks (attended) or
        // refuses (unattended) — never falls back to the embedding page's
        // authorization, which is the whole point of authorizing per region.
        const frameOrigins: Record<string, string> = {};
        let unverified = false;
        for (const frameId of namedFrames) {
          const node = regions.find((region) => region.frameId === frameId);
          if (!node || node.accessible !== true || !node.origin) {
            unverified = true;
            continue;
          }
          frameOrigins[frameId] = node.origin;
        }
        // A SINGLE action names one region, and that region is where it
        // executes — so it is the origin the pin has to carry.
        //
        // A `batch` is different, and getting this wrong is what made every
        // cross-region batch stop before step 0 (round-2 F1). Its page-level
        // pin is the PAGE's: the run compares it against the tab's own address
        // (`driftedBeforeStart` in `abu-browser-bridge/src/batch.ts`), which a
        // third-party region's origin can never equal, and every step's
        // payload inherited it and was refused by the target frame's own
        // `assertOriginPin`. The regions are already carried, per frame, in
        // `frameOrigins`, and the gate folds all of them into its verdict —
        // so the batch's authorized set is "the page + each named region",
        // and the pin set the run receives is exactly that same set.
        const forBatch = toolName === 'batch';
        const primary = !forBatch && namedFrames.length === 1
          ? frameOrigins[namedFrames[0]]
          : undefined;
        const frameUrl = !forBatch && namedFrames.length === 1
          ? regions.find((region) => region.frameId === namedFrames[0])?.url ?? null
          : null;
        const frameUrls = namedFrames
          .map((frameId) => regions.find((region) => region.frameId === frameId)?.url)
          .filter((url): url is string => typeof url === 'string');
        return {
          // ANY named region the browser could not confirm makes the whole call
          // origin-unknown, batch included: a run that fell back to the page's
          // origin would be judged against a site none of its steps touch.
          origin: unverified ? null : (primary ?? topOrigin),
          url: primary ? (frameUrl ?? null) : topUrl,
          authState,
          topOrigin,
          topUrl,
          ...topTitle,
          ...(embeddedOrigins.length > 0 ? { embeddedOrigins } : {}),
          // Present whenever the call NAMED a region, even when not one of them
          // could be confirmed (round-2 R2-G). Omitting the empty map let the
          // run fall back to `opening.frameOrigins` — the origins it observed
          // for itself — so a batch the user approved on an "unknown site"
          // dialog would then police itself against its own observations. An
          // empty map is the honest statement "the gate judged no region", and
          // the run reads a missing pin as `origin-unverifiable`.
          frameOrigins,
          ...(frameUrls.length > 0 ? { frameUrls } : {}),
          ...(unverified ? { frameUnverified: true as const } : {}),
        };
      }
    }
    return { origin: null, url: null, authState: null };
  } catch {
    return { origin: null, url: null, authState: null };
  }
}

/** The shape of one frame row in a `get_tabs` listing, as far as the gate reads it. */
interface GateFrameNode {
  frameId: string;
  origin: string | null;
  url?: string;
  sameOriginAsTop?: boolean;
  accessible?: boolean;
}

/** A frame handle, and nothing else. Mirrors `isFrameRef` in the shared types. */
function isFrameHandle(value: unknown): value is string {
  return typeof value === 'string' && /^f\d+$/.test(value);
}

/**
 * Which embedded regions a call names — `input.frameId` for a single action,
 * and every step's `frameId` for a `batch`.
 *
 * Reads the batch's steps as the model wrote them (a JSON string), the same
 * way `summarizeBrowserBatch` and `classifyBrowserTool` do: a step list this
 * function cannot parse yields no frames, which leaves the call judged against
 * the page — and the bridge refuses an unparseable step list outright, so
 * nothing reaches a region on the strength of a list the gate could not read.
 */
function framesNamedBy(toolName: string, input: Record<string, unknown>): string[] {
  const named = new Set<string>();
  if (isFrameHandle(input.frameId)) named.add(input.frameId);
  if (toolName === 'batch') {
    const raw = input.steps;
    let steps: unknown = raw;
    if (typeof raw === 'string') {
      try {
        steps = JSON.parse(raw);
      } catch {
        steps = null;
      }
    }
    if (Array.isArray(steps)) {
      for (const step of steps) {
        const frameId = (step as { frameId?: unknown } | null)?.frameId;
        if (isFrameHandle(frameId)) named.add(frameId);
      }
    }
  }
  return [...named];
}

/** The frame rows of a tab listing, ignoring anything that is not one. */
function readFrameNodes(value: unknown): GateFrameNode[] {
  if (!Array.isArray(value)) return [];
  const out: GateFrameNode[] = [];
  for (const row of value) {
    if (typeof row !== 'object' || row === null) continue;
    const node = row as Record<string, unknown>;
    if (!isFrameHandle(node.frameId)) continue;
    out.push({
      frameId: node.frameId,
      // Re-normalized here rather than trusted as sent: this is the key a site
      // verdict is looked up under, and one spelling has to win everywhere.
      origin: typeof node.origin === 'string' ? normalizeBrowserOrigin(node.origin) : null,
      ...(typeof node.url === 'string' ? { url: node.url } : {}),
      ...(typeof node.sameOriginAsTop === 'boolean' ? { sameOriginAsTop: node.sameOriginAsTop } : {}),
      ...(typeof node.accessible === 'boolean' ? { accessible: node.accessible } : {}),
    });
  }
  return out;
}

/**
 * The distinct third-party origins this page embeds — what a merged ask lists
 * and a merged grant is written against.
 *
 * Confirmed regions only, and never the page's own origin: a same-origin
 * region is already covered by the page's grant, and listing it would make the
 * prompt say "this page also contains content from itself".
 */
function embeddedOriginsOf(
  regions: GateFrameNode[],
  topOrigin: string | null,
  /**
   * The regions THIS call names, in the order it named them. They are listed
   * first (R2-C-①).
   *
   * The dialog lists at most five and grants exactly what it listed, and the
   * enumeration order is the page's DOM order — which the page's author
   * chooses. Left alone, a page could put whichever origin it wanted into the
   * five slots that a merged "always allow" covers. Ordering by what the call
   * actually addressed puts the sites the user is really about to act on at
   * the front, and leaves the page in charge only of the tail.
   */
  namedFrames: string[] = [],
): string[] {
  const out: string[] = [];
  const push = (region: GateFrameNode | undefined): void => {
    if (!region || region.accessible !== true || !region.origin) return;
    if (region.origin === topOrigin) return;
    if (!out.includes(region.origin)) out.push(region.origin);
  };
  for (const frameId of namedFrames) push(regions.find((region) => region.frameId === frameId));
  for (const region of regions) push(region);
  return out;
}

/**
 * Records the tool_call signal (+ any derived fallback_to_script/
 * repeat_action/blocked_page signals) for one browser MCP tool invocation,
 * at the execution boundary in `executeAnyTool` — after the approval gate,
 * around the actual `mcpManager.callTool` call. Never throws: every
 * `safeRecordBrowserSignal` call already swallows its own errors, and this
 * function performs no I/O of its own.
 *
 * `origin` is best-effort and NEVER does its own `get_tabs` round trip
 * (unlike `resolveBrowserActionOrigin` above, which the approval gate can
 * afford once per state-changing call) — resolving a bare `tabId` to an
 * origin for every read-only call too would double this app's browser
 * traffic just for telemetry. Instead: a successful `navigate` resolves its
 * own origin for free (its `url` input is right there), which is cached by
 * tabId (`noteTabOrigin`) so every LATER call against that same tab —
 * click, fill, extract_text, ... — can reuse it via `getCachedTabOrigin`
 * with zero additional round trips, giving `bySiteAndPlatform` real
 * per-site coverage beyond navigate calls alone.
 *
 * `frameHint`/`blockedClass` are only computed when the call FAILED (`!ok`):
 * a SUCCESSFUL result's content can legitimately contain "iframe" (a
 * snapshot's DOM tree), "429" (a price/item count), or "cloudflare" (a page
 * footer) without any of that meaning the page blocked the agent — see
 * `browserSignals.ts`'s `classifyBlockedPage`/`detectFrameHint` docs.
 */
/**
 * One `tool_call` event per step a batch actually ran, from the batch's own
 * result envelope. Returns null when the result is not a readable batch
 * envelope (an approval refusal, a transport error, a future shape change), so
 * the caller can fall back to recording the call itself rather than recording
 * nothing.
 *
 * The step's own name is used as the tool suffix, so a `click` inside a batch
 * is comparable with a standalone `click`.
 */
function batchStepSignals(
  namespacedName: string,
  resultText: string,
): Array<{ kind: 'tool_call'; tool: string; ok: boolean; durationMs: number; errorClass?: string }> | null {
  const separator = namespacedName.indexOf('__');
  const serverName = separator === -1 ? namespacedName : namespacedName.slice(0, separator);
  let envelope: unknown;
  try {
    envelope = JSON.parse(resultText);
  } catch {
    return null;
  }
  const { completedSteps, failedStep } = (envelope ?? {}) as {
    completedSteps?: unknown;
    failedStep?: unknown;
  };
  if (!Array.isArray(completedSteps)) return null;
  const steps = [...completedSteps, ...(failedStep ? [failedStep] : [])];
  const events: Array<{ kind: 'tool_call'; tool: string; ok: boolean; durationMs: number; errorClass?: string }> = [];
  for (const raw of steps) {
    const step = raw as { action?: unknown; ok?: unknown; durationMs?: unknown; error?: unknown };
    if (typeof step?.action !== 'string') return null;
    const stepOk = step.ok === true;
    events.push({
      kind: 'tool_call',
      tool: `${serverName}__${step.action}`,
      ok: stepOk,
      durationMs: typeof step.durationMs === 'number' ? step.durationMs : 0,
      ...(stepOk
        ? {}
        : { errorClass: classifyBrowserToolError(typeof step.error === 'string' ? step.error : '') ?? 'unknown_error' }),
    });
  }
  return events.length > 0 ? events : null;
}

/**
 * The file a finished `download` left on disk, as a signal — or null.
 *
 * Read from the tool's OWN result envelope (the same technique
 * `batchStepSignals` uses), and only when it says `complete`: a download still
 * in flight has a path nothing is at yet, and reporting it as a product of the
 * run would be a link to a file that is not there.
 */
function downloadSignal(
  bareToolName: string,
  resultText: string,
): Extract<BrowserSignalEvent, { kind: 'download_saved' }> | null {
  if (bareToolName !== 'download') return null;
  let envelope: unknown;
  try {
    envelope = JSON.parse(resultText);
  } catch {
    return null;
  }
  const { complete, download } = (envelope ?? {}) as { complete?: unknown; download?: unknown };
  if (complete !== true || typeof download !== 'object' || download === null) return null;
  const d = download as Record<string, unknown>;
  const path = typeof d.path === 'string' ? d.path : '';
  const name = typeof d.filename === 'string' ? d.filename : '';
  const downloadId = typeof d.downloadId === 'string' ? d.downloadId : '';
  if (path === '' || name === '' || downloadId === '') return null;
  return {
    kind: 'download_saved',
    downloadId,
    name,
    path,
    bytes: typeof d.size === 'number' && Number.isFinite(d.size) && d.size >= 0 ? d.size : 0,
    ...(typeof d.mime === 'string' && d.mime !== '' ? { mime: d.mime } : {}),
  };
}

function recordBrowserToolCallSignal(
  namespacedName: string,
  toolContext: ToolExecutionContext | undefined,
  input: Record<string, unknown>,
  startedAt: number,
  resultText: string,
): void {
  // Shared parse (U9 / C1). A name that does not round-trip never reaches
  // execution, so the fallback here is only for a bare builtin-shaped name.
  const bareToolName = parseNamespacedToolName(namespacedName)?.toolName ?? namespacedName;
  const durationMs = Date.now() - startedAt;
  const ok = !isBrowserToolResultError(resultText);
  const conversationId = toolContext?.conversationId;
  const targetKey = deriveTargetKey(bareToolName, input);
  const { repeat, fallback } = noteBrowserToolOutcome(conversationId, bareToolName, targetKey, ok);

  const tabIdRaw = input.tabId;
  const tabId = typeof tabIdRaw === 'number'
    ? tabIdRaw
    : typeof tabIdRaw === 'string' && tabIdRaw.trim() !== '' && Number.isFinite(Number(tabIdRaw))
      ? Number(tabIdRaw)
      : undefined;

  let origin: string | undefined;
  if (bareToolName === 'navigate' && typeof input.url === 'string') {
    origin = normalizeBrowserOrigin(input.url) ?? undefined;
    if (ok && origin && tabId !== undefined) noteTabOrigin(conversationId, tabId, origin);
  } else if (tabId !== undefined) {
    origin = getCachedTabOrigin(conversationId, tabId);
  }

  const context = buildBrowserSignalContext(
    browserChannelForTool(namespacedName) ?? 'builtin',
    conversationId,
    Date.now(),
    toolContext?.loopId,
  );
  // A `batch` is one TOOL CALL but N page ACTIONS. Recording it as a single
  // opaque `batch` event would blind this stream to exactly what batching
  // exists to do — an eight-field form would read as one browser interaction —
  // so a batch emits one event PER STEP instead of one for itself. (The "one
  // tool call" accounting lives in the conversation transcript, which is
  // unchanged.) A result that cannot be read falls back to the single event.
  const stepEvents = bareToolName === 'batch'
    ? batchStepSignals(namespacedName, resultText)
    : null;
  if (stepEvents !== null) {
    for (const event of stepEvents) {
      safeRecordBrowserSignal(() => buildBrowserSignalRecord(
        { ...event, ...(tabId !== undefined ? { tabId } : {}), ...(origin ? { origin } : {}) },
        context,
      ));
    }
  } else {
    safeRecordBrowserSignal(() => buildBrowserSignalRecord(
      {
        kind: 'tool_call',
        tool: namespacedName,
        ok,
        durationMs,
        ...(tabId !== undefined ? { tabId } : {}),
        ...(origin ? { origin } : {}),
        ...(!ok && detectFrameHint(resultText) ? { frameHint: true as const } : {}),
        // The fact, next to the guess: this call named an embedded region.
        // Read from the input rather than from the gate, so a read-only call
        // (which never resolves a target) is counted too.
        ...(isFrameHandle(input.frameId) ? { frameTargeted: true as const } : {}),
        ...(ok ? {} : { errorClass: classifyBrowserToolError(resultText) ?? 'unknown_error' }),
      },
      context,
    ));
  }

  // What the run PRODUCED, when it produced a file. Recorded next to the tool
  // call rather than instead of it: the call is still an action.
  const downloaded = ok ? downloadSignal(bareToolName, resultText) : null;
  if (downloaded) {
    safeRecordBrowserSignal(() => buildBrowserSignalRecord(downloaded, context));
  }

  // A dialog freezing a tab is its own failure mode: without this it shows up
  // in the bundle only as a scatter of failed clicks and fills, with nothing
  // saying they all died behind one confirm box.
  for (const event of jsDialogSignals(bareToolName, resultText)) {
    safeRecordBrowserSignal(() => buildBrowserSignalRecord(
      { ...event, ...(tabId !== undefined ? { tabId } : {}) } as typeof event,
      context,
    ));
  }

  if (fallback) {
    safeRecordBrowserSignal(() => buildBrowserSignalRecord({ kind: 'fallback_to_script' }, context));
  }
  if (repeat.shouldEmit) {
    safeRecordBrowserSignal(() => buildBrowserSignalRecord(
      { kind: 'repeat_action', tool: bareToolName, targetKey, count: repeat.count },
      context,
    ));
  }
  if (!ok) {
    const blockedClass = classifyBlockedPage(resultText);
    if (blockedClass) {
      safeRecordBrowserSignal(() => buildBrowserSignalRecord({ kind: 'blocked_page', className: blockedClass }, context));
    }
  }
}

/**
 * Why a scoped (unattended) run's non-read-only command was refused, so the
 * denial the model reads says what to change instead of just "no".
 *
 * `no-cwd` is the notable case: standard/smart runs fail closed and get an
 * actionable remedy. A trusted full/autonomous scope receives the one narrow
 * exception requested by the product decision; the distinct return value
 * below keeps its hard-floor preflight from affecting scoped runs that do
 * have a workspace.
 */
type ScopedCwdDecision = 'full-no-cwd' | 'no-cwd' | 'not-writable' | null;

async function scopedCommandCwdDenial(
  input: Record<string, unknown>,
  toolContext?: ToolExecutionContext,
): Promise<ScopedCwdDecision> {
  const scopeId = toolContext?.authorizationScopeId;
  if (scopeId === undefined) return null;
  const effectiveCwd = typeof input.cwd === 'string' && input.cwd.trim().length > 0
    ? input.cwd
    : toolContext?.workspacePath ?? undefined;
  if (!effectiveCwd) {
    return hasFullShellAuthorizationScope(scopeId) ? 'full-no-cwd' : 'no-cwd';
  }
  if (!isInsideWorkingDirs(effectiveCwd, await commandWritableDirectories(scopeId))) {
    return 'not-writable';
  }
  return (await checkWritePath(effectiveCwd, scopeId)).allowed ? null : 'not-writable';
}

async function fullNoWorkspaceCommandTargetDenial(
  command: string,
  cwd: string | undefined,
  scopeId: string | undefined,
): Promise<string | null> {
  if (!hasFullShellAuthorizationScope(scopeId)) return null;
  const targets = resolveFullNoWorkspaceCommandWriteTargets(
    command,
    cwd,
    await getCachedHomeDir(),
  );

  for (const target of targets) {
    const check = await checkWritePath(target, scopeId);
    // Autonomous approval is not a persistent path grant. Dialog-eligible
    // targets continue to the command sandbox with an empty scoped map; hard
    // blocks are the only path decisions enforced here.
    if (check.allowed || check.needsPermission) continue;
    return `Error: ${check.reason || getI18n().toolErrors.pathAccessDenied}`;
  }

  return null;
}

export async function checkToolApproval(
  name: string,
  input: Record<string, unknown>,
  toolContext?: ToolExecutionContext,
  onRequireConfirmation?: CommandConfirmCallback,
  onRequireFilePermission?: FilePermissionCallback,
  retainFileAccess = false,
): Promise<ToolApprovalDecision> {
  const operation = beginToolOperationAuthorization(name, input, toolContext);
  if (operation) input = operation.input;
  const filePlanning = operation && hasToolFileTargets(name) ? captureFilePlanningGuard() : undefined;
  let teamFileScope: string | undefined;
  let files: ToolFileAccess | undefined;
  let transferred = false;
  try {
  const inspectionBeforePlanning = operation?.authorization.inspect();
  if (inspectionBeforePlanning?.decision === 'deny') {
    recordBrowserBoundaryDenial(name, input, toolContext, 'enterprise-policy-denied');
    return { decision: 'deny', reason: inspectionBeforePlanning.reason };
  }
  const filePlan = operation ? await planToolFiles(name, input, toolContext) : null;
  filePlanning?.assertCurrent();
  if (filePlan && operation) {
    input = filePlan.input;
    for (const target of filePlan.targets) {
      const checked = await operation.authorization.authorizeFile({
        inputPath: target.inputPath, lexicalPath: target.path, canonicalPath: target.path,
        capability: target.purpose === 'write' || target.purpose === 'delete' ? 'write' : 'read',
        followFinalSymlink: target.followFinalSymlink, purpose: target.purpose, phase: 'lexical',
        pathContext: { homePath: filePlan.homePath, workspacePath: filePlan.workspacePath },
      });
      if (checked.decision === 'deny') {
        recordBrowserBoundaryDenial(name, input, toolContext, 'enterprise-policy-denied');
        return { decision: 'deny', reason: checked.reason };
      }
    }
    filePlanning?.assertCurrent();
    files = operation.authorization.createFiles?.(filePlan, {
      toolContext, getScopeId: () => teamFileScope ?? toolContext?.authorizationScopeId,
    });
  }
  const t = getI18n();
  const disabledReason = disabledMcpToolReason(name);
  if (disabledReason) {
    recordBrowserBoundaryDenial(name, input, toolContext);
    return { decision: 'deny', reason: disabledReason };
  }
  const conversation = toolContext?.conversationId
    ? useChatStore.getState().conversations[toolContext.conversationId]
    : undefined;
  const isTeam = Boolean(conversation?.teamId || toolContext?.teamRoster);
  // The shell execution boundary repeats the strict-team gate: a sidecar
  // reset or a reverse request cannot turn a mandatory plan into prompt text.
  if (toolContext?.teamRequirePlanApproval && toolContext.interactionMode !== 'background') {
    const gate = evaluatePlanGate({ toolName: name, toolReadOnly: undefined,
      planMode: getPlanMode(toolContext.conversationId ?? ''), requirePlanApproval: true });
    if (!gate.allow) return { decision: 'deny', reason: gate.reason };
  }
  // Capture parameters at the execution boundary, after tool hooks have run.
  // Neither a display label nor sidecar-supplied approval metadata is trusted.
  if (isTeam && onRequireConfirmation) {
    const confirm = onRequireConfirmation;
    onRequireConfirmation = async (info, loopId) => confirm({
      ...info,
      agentName: toolContext?.agentName,
      teamIdentity: await buildTeamConfirmationIdentity(name, input, toolContext, {
        origin: info.browserOrigin, pageOrigin: info.browserPageOrigin,
        embeddedOrigins: info.browserEmbeddedOrigins,
      }),
    }, loopId);
  }
  const permissionMode = effectivePermissionMode(conversation?.permissionMode);
  const strategy = getPermissionStrategy(permissionMode);
  const runPermissionCeiling = getRunPermissionCeilingFromContext(toolContext);
  const toolCeilingDecision = decideToolUnderRunPermissionCeiling(runPermissionCeiling, name, input);
  if (toolCeilingDecision.decision === 'deny') {
    return toolCeilingDecision;
  }
  // A background command returns after spawn, not after the OS child exits.
  // Scoped unattended runs must not release their authorization scope while
  // such a child can still be alive; abort_command is best-effort and has no
  // join contract. Keep foreground chat behavior unchanged and fail closed at
  // the shared approval boundary for every scoped execution venue.
  if (
    name === TOOL_NAMES.RUN_COMMAND
    && input.background !== undefined
    && input.background !== false
    && toolContext?.authorizationScopeId !== undefined
  ) {
    return {
      decision: 'deny',
      reason: 'Error: background commands are not allowed in scoped unattended runs',
    };
  }
  let largeWritePathAfterApproval: string | null = null;
  let approvedExecutionPath: string | undefined;
  /** Carried out of the browser block to the executor — see `BrowserExecutionPin`. */
  let browserExecutionPin: BrowserExecutionPin | undefined;
  /**
   * The browser block's own `recordGateDenial`, carried out so the LATER
   * enterprise-policy check can use it (U7 review / B3).
   *
   * That check runs after this block and refuses browser actions of its own,
   * but it sat outside the closure and so recorded nothing: the run result
   * said "[policy] ...", the report card said nothing, and the "blocked
   * actions" section under-reported by exactly those calls.
   *
   * Reusing the closure rather than rebuilding one keeps the record honest —
   * same `opClass`, same `runMode` derivation, same resolved origin — and it
   * scopes the recording for free: it stays `null` for a non-browser tool, so
   * a file or command refusal can never leak into the browser-domain buffer
   * the diagnostic bundle and the card read.
   */
  let recordBrowserGateDenial: ((reason: BrowserDenialReasonCode) => void) | null = null;
  let recheckBrowserPermission: (() => ToolApprovalDecision | null | Promise<ToolApprovalDecision | null>) | undefined;
  let reportBrowserConsent: (() => void) | undefined;

  // Safety check for run_command tool
  if (name === TOOL_NAMES.RUN_COMMAND) {
    const command = input.command as string;
    if (command) {
      // Relative paths in the command start from the folder it runs in
      // (`commandTools.ts`: the given cwd, else the workspace).
      const commandCwd = (input.cwd as string | undefined) || toolContext?.workspacePath || undefined;
      const analysis = analyzeCommand(command, { cwd: commandCwd });

      // Block dangerous commands — always enforced regardless of permission mode
      if (analysis.level === 'block') {
        return { decision: 'deny', reason: `Error: ${t.commandConfirm.blocked}: ${analysis.reason}` };
      }

      if (!analysis.readOnly) {
        const cwdDecision = await scopedCommandCwdDenial(input, toolContext);
        if (cwdDecision === 'no-cwd') {
          return {
            decision: 'deny',
            reason: t.toolErrors.scopedRunNoWorkspaceCommand,
          };
        }
        if (cwdDecision === 'not-writable') {
          return {
            decision: 'deny',
            reason: 'Error: command working directory is not write-authorized for this scoped run',
          };
        }
        if (cwdDecision === 'full-no-cwd') {
          const targetDenial = await fullNoWorkspaceCommandTargetDenial(
            command,
            undefined,
            toolContext?.authorizationScopeId,
          );
          if (targetDenial) {
            return { decision: 'deny', reason: targetDenial };
          }
        }
      }

      // Best-effort boundary check: only matters for safe, non-read-only commands
      // (risky commands already gate on content; autonomous never gates). Detects
      // commands that write outside the working dirs (e.g. `cp secret ~/Desktop/x`).
      let boundary: CmdBoundary = 'unknown';
      if (
        !analysis.readOnly &&
        analysis.level === 'safe' &&
        (permissionMode !== 'autonomous' || runPermissionCeiling !== null)
      ) {
        const cwd = (input.cwd as string | undefined) || toolContext?.workspacePath || undefined;
        boundary = await analyzeCommandBoundary(command, cwd, await getCachedHomeDir(), toolContext?.authorizationScopeId);
      }

      const commandCeilingDecision = decideCommandUnderRunPermissionCeiling(
        runPermissionCeiling,
        { command, level: analysis.level, reason: analysis.reason },
        analysis.readOnly,
        boundary,
      );
      if (commandCeilingDecision.decision === 'deny') {
        return commandCeilingDecision;
      }

      // Decide how this command is gated. 'review' (smart tier) routes to the AI reviewer.
      const decision = strategy.decideCommand(
        { command, level: analysis.level, reason: analysis.reason },
        analysis.readOnly,
        boundary,
      );
      let outcome: 'allow' | 'confirm' | 'deny' = decision === 'review' ? 'confirm' : decision;
      let reviewReason = '';
      if (decision === 'review') {
        const verdict = await reviewAction(
          {
            kind: 'command',
            detail: command,
            staticReason: analysis.reason || (boundary === 'outside' ? '写入工作区外' : ''),
            conversationId: toolContext?.conversationId,
          },
          toolContext?.loopId ? getLoopContext(toolContext.loopId)?.signal : undefined,
        );
        if (verdict.decision === 'deny') {
          return { decision: 'deny', reason: `${t.commandConfirm.aiDenied}: ${verdict.reason}` };
        }
        outcome = verdict.decision === 'allow' ? 'allow' : 'confirm';
        // Surface the reviewer's reasoning so an escalated confirm explains itself.
        reviewReason = verdict.reason;
      }
      if (outcome === 'confirm') {
        if (!onRequireConfirmation) {
          return {
            decision: 'deny',
            reason: 'Error: command confirmation is unavailable for this run',
          };
        }
        const confirmed = await onRequireConfirmation({
          command,
          level: analysis.level,
          reason: reviewReason || analysis.reason,
          agentName: toolContext?.agentName,
        }, toolContext?.loopId);
        if (!confirmed) {
          return { decision: 'deny', reason: isTeam ? t.commandConfirm.teamPendingConfirmation : t.commandConfirm.userCancelled };
        }
      }
    }
  }

  // File permission check for file-related tools
  const pathExtractor = FILE_TOOL_PATH_MAP[name];
  const plannedPaths = filePlan ? filePlan.targets.map(target => ({
    path: target.path,
    capability: target.purpose === 'write' || target.purpose === 'delete' ? 'write' as const : 'read' as const,
    listing: target.purpose === 'list' || target.purpose === 'traverse',
    followFinalSymlink: target.followFinalSymlink,
    deletes: target.purpose === 'delete',
  })) : [pathExtractor?.(input) ?? null].flat().filter((target): target is FileToolPathTarget => target != null)
    .map(target => ({
      ...target,
      listing: name === TOOL_NAMES.LIST_DIRECTORY,
      followFinalSymlink: name !== TOOL_NAMES.DELETE_FILE,
      deletes: name === TOOL_NAMES.DELETE_FILE,
    }));
  for (const pathInfo of plannedPaths) {
    if (pathInfo) {
      // Use the appropriate check function based on capability
      const checkFn = pathInfo.capability === 'write'
        ? (candidate: string, id?: AuthorizationScopeId) => checkWritePath(
          candidate,
          id,
          { followFinalSymlink: pathInfo.followFinalSymlink, purpose: pathInfo.deletes ? 'delete' : 'write' },
        )
        : async (candidate: string, id?: AuthorizationScopeId) => (
          await checkConversationResultRead(candidate, conversation ? toolContext?.conversationId : undefined)
          ?? await (pathInfo.listing ? checkListPath : checkReadPath)(candidate, id)
        );

      const scopeId = teamFileScope ?? toolContext?.authorizationScopeId;
      const resultRead = pathInfo.capability === 'read'
        ? await checkConversationResultRead(pathInfo.path, conversation ? toolContext?.conversationId : undefined)
        : null;
      const fileCeilingDecision = decideFileUnderRunPermissionCeiling(
        runPermissionCeiling,
        pathInfo.capability,
        resultRead?.allowed === true || isInScopedAuthorizedWorkspace(pathInfo.path, pathInfo.capability, scopeId),
      );
      if (fileCeilingDecision.decision === 'deny') {
        return fileCeilingDecision;
      }
      let pathCheck = await checkFn(pathInfo.path, scopeId);

      if (!pathCheck.allowed) {
        if (pathCheck.needsPermission && pathCheck.permissionPath) {
          if (toolContext?.allowPermissionPrompts === false) {
            return { decision: 'deny', reason: `Error: ${t.toolErrors.needsAuthorization} ${pathCheck.permissionPath}` };
          }
          // Decide gating based on permission mode.
          const cap = pathCheck.capability || pathInfo.capability;
          let fileDecision = strategy.decideFileAccess(cap, true, browserRunMode(toolContext) === 'unattended');
          // smart tier → AI reviewer resolves to allow / confirm / deny.
          if (fileDecision === 'review') {
            const verdict = await reviewAction(
              {
                kind: cap === 'read' ? 'file-read' : 'file-write',
                detail: pathCheck.permissionPath,
                staticReason: '访问工作区外路径',
                conversationId: toolContext?.conversationId,
              },
              toolContext?.loopId ? getLoopContext(toolContext.loopId)?.signal : undefined,
            );
            if (verdict.decision === 'deny') {
              return { decision: 'deny', reason: `${t.commandConfirm.aiDenied}: ${verdict.reason}` };
            }
            fileDecision = verdict.decision === 'allow' ? 'allow' : 'confirm';
          }
          if (fileDecision === 'confirm') {
            // Needs user permission — ask via callback
            if (onRequireFilePermission) {
              // The approved path exists only in this call's scope. A run rule
              // is re-evaluated on the next call; no path grant leaks to another
              // member, operation or conversation through the global store.
              if (isTeam) teamFileScope ??= createAuthorizationScope();
              const additionalCapabilities: Array<'read' | 'write'> = name === TOOL_NAMES.WRITE_FILE && cap === 'write' ? ['read'] : [];
              const granted = await onRequireFilePermission({
                  path: pathCheck.permissionPath,
                  capability: cap,
                  toolName: name,
                  agentName: toolContext?.agentName,
                  ...(isTeam ? {
                    teamIdentity: await buildTeamConfirmationIdentity(name, input, toolContext, { path: pathCheck.permissionPath, capabilities: [cap, ...additionalCapabilities], isFolder: pathCheck.permissionIsFolder === true }),
                    teamAuthorizationScopeId: teamFileScope,
                    additionalCapabilities,
                  } : {}),
                }, toolContext?.loopId);
              if (granted) pathCheck = await checkFn(pathInfo.path, teamFileScope ?? scopeId);
              if (!granted) {
                return {
                  decision: 'deny',
                  reason: isTeam
                    ? `${t.commandConfirm.teamPendingConfirmation} (${pathCheck.permissionPath})`
                    : `[${t.toolErrors.userDeniedAccess} ${pathCheck.permissionPath}]`,
                };
              }
              // Permission granted — re-check (should now pass since authorizeWorkspace was called)
              if (!pathCheck.allowed) {
                return { decision: 'deny', reason: `Error: ${pathCheck.reason || t.toolErrors.pathAccessDenied}` };
              }
            } else {
              // No callback available (shouldn't happen in normal flow)
              return { decision: 'deny', reason: `Error: ${t.toolErrors.needsAuthorization} ${pathCheck.permissionPath}` };
            }
          } else {
            // allow → auto-authorize the workspace for this path
            if (scopeId !== undefined) {
              scopedAuthorizeWorkspace(scopeId, pathCheck.permissionPath, [cap]);
            } else {
              authorizeWorkspace(pathCheck.permissionPath, [cap]);
            }
            // Pin the target only after the newly-created grant has been
            // checked against the path as it exists now. An auto-grant must
            // not turn a retargeted symlink into an unchecked allow.
            pathCheck = await checkFn(pathInfo.path, scopeId);
            if (!pathCheck.allowed) {
              return { decision: 'deny', reason: `Error: ${pathCheck.reason || t.toolErrors.pathAccessDenied}` };
            }
          }
        } else {
          // Hard blocked — always enforced regardless of permission mode
          return { decision: 'deny', reason: `Error: ${pathCheck.reason}` };
        }
      }

      if (!pathCheck.allowed || !pathCheck.resolvedPath) {
        return {
          decision: 'deny',
          reason: `Error: ${pathCheck.reason || t.toolErrors.pathAccessDenied}`,
        };
      }
      if (pathInfo.path === input.path) approvedExecutionPath = pathCheck.resolvedPath;

      if (name === TOOL_NAMES.WRITE_FILE) {
        // The overwrite-safety read-precheck below calls checkReadPath, which
        // is designed to receive the ORIGINAL (lexical) path and do its own
        // dual lexical+canonical resolution internally. Passing the already-
        // canonicalized resolvedPath (e.g. macOS $TMPDIR /var/folders/... →
        // /private/var/folders/...) breaks its lexical implicit-root match, so
        // a temp-dir write — allowed by checkWritePath's implicit-root match —
        // would dead-end at a read grant that can never be satisfied. Keep the
        // canonical form only for actual execution (approvedExecutionPath).
        largeWritePathAfterApproval = pathInfo.path;
      }
    }
  }

  filePlanning?.assertCurrent();
  await files?.prepare();

  // Browser automation acts inside the user's live, logged-in sessions — the
  // same consequence Computer Use already gates for browser apps, so the
  // cheaper mechanism must not be the ungated one.
  //
  // The decision is made per OPERATION CLASS (read-only / interactive /
  // scripting) and per RUN MODE (attended / unattended), because the two
  // columns are genuinely different questions: attended, a dialog can ask;
  // unattended, there is nobody to ask, so the run may act only where the
  // user pre-authorized it. Order of the checks below, all fail-closed:
  //   1. unattended master switch off        → deny the whole surface
  //   2. run-permission ceiling              → deny (routing the policy verdict)
  //   3. site explicitly blocked             → deny
  //   4. operation class configured to deny  → deny
  //   5. unattended: 'ask' → the confirmation seam; then require an
  //      'allowed' site for anything that changes page state
  //   6. attended: the shipped per-site + permission-mode gate, unchanged
  {
    // A `batch` carrying a page-script step (or one the gate cannot read as an
    // ordered list of allowed steps) is refused whole, BEFORE any classifying:
    // an all-reads batch never reaches the state-changing branch below, so a
    // script hidden among reads would otherwise sail straight past the gate.
    const batchRefusal = refuseBrowserBatch(name, input);
    if (batchRefusal !== null) {
      const reason = batchRefusal === 'scripting-step'
        ? t.commandConfirm.browserBatchScriptStep
        : batchRefusal === 'too-many-steps'
          ? t.commandConfirm.browserBatchTooManySteps
          : t.commandConfirm.browserBatchMalformed;
      return { decision: 'deny', reason: `Error: ${reason}` };
    }
    // `input` is read here because a batch's operation class IS its heaviest
    // step — the only tool whose class is not a property of its name.
    const opClass = classifyBrowserTool(name, input);
    if (opClass !== null) {
      const consequence = toLegacyBrowserToolConsequence(opClass);
      // Which column of the operation policy applies. `interactionMode` is the
      // flag the agent loop already derives for exactly this question, but it
      // is optional on the context, so re-derive from the provenance fields a
      // background run always carries and take the STRICTER of the two: a
      // context that lost its `interactionMode` on the way here must not be
      // read as "a human is watching".
      //
      // `initiatedBy` (shell-owned, like `interactionMode`) says WHO started
      // this run: a human typing into a scheduled task's conversation is
      // attended even though the conversation record carries the scheduler's
      // marker; the scheduler's own tick in that same conversation is not.
      // The derivation applies it with the scope/ceiling markers still
      // winning, so a stamped initiator can never strip a fenced run's mode.
      const runMode = browserRunMode(toolContext);

      /**
       * The run's consecutive-denial guard (browserDenialTracker.ts) measures
       * ONE thing: a model that keeps asking for browser actions a human keeps
       * refusing. So only an INTERACTION-shaped refusal is reported here —
       * an attended dialog answered "no", an IM approval denied or timed out,
       * and an ask that fail-closes because no channel could carry it (an
       * unanswerable ask IS the refusal). A standing-configuration refusal is
       * not an interaction and must NOT count: the master switch (off by
       * default), a blocked site, a policy 'deny' cell, the run-permission
       * ceiling and an unverifiable origin all refuse without anyone having
       * refused anything, and counting them would abort every unattended run
       * that touched the browser twice.
       *
       * Nothing outside this block reports at all — a file or command refusal
       * is a different conversation with the user.
       */
      const refusedByHuman = <T extends ToolApprovalDecision>(decision: T): T => {
        // The KIND matters to the tracker's R1 rule: a site grant can never
        // authorize execute_js, so it must not be able to clear a scripting
        // refusal. `opClass` is the gate's own classification of this call.
        toolContext?.reportBrowserDenial?.(opClass === 'scripting' ? 'scripting' : 'other');
        return decision;
      };
      /**
       * The mirror image on the allow side: only an allow the user CONSENTED
       * to clears the streak — a dialog they confirmed, an IM approval they
       * approved, or a standing grant they created being applied. A policy
       * auto-allow must not reset, or the guard is trivially dodged: with
       * attended read-only at its 'allow' default, a model could alternate
       * navigate (refused) / screenshot (auto-allowed, streak cleared) and
       * never trip. Set at the consent sites below, reported once at the end.
       *
       * WHICH kind of consent is carried too (R1): a `'grant'` is narrower
       * than a `'dialog'` — it was minted from approving a click and can never
       * cover `execute_js`, so the tracker refuses to let one clear a scripting
       * refusal. `null` means no consent happened.
       */
      let consented: 'dialog' | 'grant' | null = null;

      const settingsSnapshot = getSettingsReader().getSnapshot();
      const permissionResource = browserPermissionResourceFor(opClass);
      const toolTargetsPage = browserToolTargetsPage(name);
      // Every page read observes the same configured restrictions as actions.
      const resolvesTarget = toolTargetsPage;
      const consultsSiteVerdict = consequence === 'state-changing' || runMode === 'unattended';
      const target = resolvesTarget
        ? await resolveBrowserActionTarget(
          name,
          input,
          toolContext?.conversationId,
          toolContext?.agentRunId,
        )
        : { origin: null, url: null, authState: null };
      const origin = target.origin;
      /**
       * U6 / F2.4 — the site is asking for a login (an HTTP auth challenge or
       * a redirect onto a login page, both observed by the browser host, never
       * claimed by the page). ADVISORY: read below only to REFUSE or to append
       * a note; there is no branch anywhere that turns it into an allow.
       */
      const loginRequired = target.authState === 'login_required';
      /**
       * When a call names an embedded region, TWO sites are involved and both
       * have to pass: the region, on its own account, and the page embedding
       * it — a site the user blocked must not become operable through an
       * iframe it happens to embed, and a region the user has not authorized
       * must not ride the page's grant. The strictest across all of them is
       * what the decision is made on, which is why this is a fold and not the
       * single-origin `getSiteVerdict` the rest of the app reads.
       *
       * The fold is the whole of the collapse: `evaluateBrowserGate`'s
       * `consultsSite` decides what an attended read may READ out of this
       * value, so the full verdict goes in and the narrowing happens in one
       * place rather than two.
       */
      /**
       * The page this call happens on, when a region was named. `undefined`
       * `topOrigin` means the call targets the main document, where the page
       * and the target are the same site; a null one means the tab's address
       * did not parse, and an unknown page is no page — a scoped grant does
       * not reach it, which is the fail-safe direction.
       */
      const pageOrigin = target.topOrigin ?? null;
      /** The page a given origin is a REGION of, or null when it is the page. */
      const embeddedIn = (site: string | null): string | null =>
        (pageOrigin !== null && site !== null && site !== pageOrigin ? pageOrigin : null);
      const permissionTargets: BrowserPermissionTarget[] = [
        { origin, embeddedIn: embeddedIn(origin) },
        ...(target.topOrigin !== undefined ? [{ origin: target.topOrigin }] : []),
        ...Object.values(target.frameOrigins ?? {}).map((frameOrigin) => ({ origin: frameOrigin, embeddedIn: embeddedIn(frameOrigin) })),
      ];
      const configuredFor = (config: unknown) => toolTargetsPage
        ? resolveBrowserPermissionConfig(config, permissionResource, permissionTargets)
        : { decision: 'allow', source: 'default' } as const;
      const configuredPermission = configuredFor(settingsSnapshot.browserPermissionConfigV2);
      const storedVerdict = configuredPermission.source === 'site-block' ? 'denied' : 'default';
      /**
       * Money movement / government, decided from the target URL and NOTHING
       * else (see `highRiskSites.ts`'s URL-ONLY doc — page text claiming "this
       * is not a payment page" has no path into this).
       *
       * It OUTRANKS an 'allowed' grant on purpose: "always allow this bank" is
       * the exact artifact the control exists to prevent. It does NOT outrank
       * 'denied' — a site the user blocked stays blocked, and letting the
       * high-risk verdict replace it could only ever loosen things.
       */
      // Every URL this call touches, for the same reason every verdict counts:
      // a payment page embedded in an ordinary one, and an ordinary region on
      // a payment page, are both "this call touches money". `consultsSiteVerdict`
      // stays in front of it so a block on some unrelated site cannot change
      // the wording of an attended read-only confirmation.
      //
      // What counts as acting there: opening, keeping or closing a page is
      // not (`navigatesOnly`), and neither is reading it. A click, a fill, a
      // script, an upload or a download is. Unattended, a money page is
      // refused outright, reading included.
      const touchedUrls = [target.url, target.topUrl ?? null, ...(target.frameUrls ?? [])];
      const highRiskKinds = touchedUrls.map((url) => classifyHighRiskUrl(url)?.reason ?? null);
      const actsOnPage = consequence === 'state-changing' && !navigatesOnly(name);
      const considersRisk = consultsSiteVerdict && storedVerdict !== 'denied';
      /**
       * A government page that takes a payment (a tax, a fee: its path or its
       * title says so, `governmentPaymentPage.ts`). Acting there moves money,
       * so it asks every time like a money site, and the once-per-task grant
       * of the government site does not cover it. Reading it stays as on any
       * government page. The title belongs to the page the tab shows.
       */
      const topIndex = target.topUrl !== undefined ? 1 : 0;
      const actsOnGovernmentPayment = actsOnPage && touchedUrls.some((url, index) =>
        highRiskKinds[index] === 'government-domain'
        && (isPaymentPagePath(url) || (index === topIndex && isPaymentPageTitle(target.topTitle))));
      const highRisk = considersRisk && (
        (highRiskKinds.includes('money-domain') && (actsOnPage || runMode === 'unattended'))
        || actsOnGovernmentPayment
      );
      /**
       * Acting on a government site asks once per task: the first click or
       * fill of the task asks, and approving it covers the rest of the task on
       * that site (`taskGrants.ts`). Browsing and reading never ask. Keyed by
       * the government origins this call touches, so approving one site does
       * not cover another.
       */
      const governmentOrigins = [...new Set(touchedUrls
        .filter((_, index) => highRiskKinds[index] === 'government-domain')
        .map((url) => normalizeBrowserOrigin(url ?? undefined))
        .filter((value): value is string => value !== null))];
      const governmentAction = considersRisk && actsOnPage && governmentOrigins.length > 0 && !actsOnGovernmentPayment;
      const governmentTaskGranted = governmentAction && !isTeam
        && governmentOrigins.every((site) => hasTaskGrant('government-site', toolContext?.conversationId, site));
      // The ask whose answer covers the rest of the task: an ordinary click or
      // fill. A script or an upload there is asked about on its own row, and
      // approving one buys nothing for the task.
      const asksForGovernmentTask = governmentAction && !governmentTaskGranted && opClass === 'interactive';
      /**
       * The attended read resolved an origin only to fail. The read goes
       * ahead — a human is watching it, and failing closed on a screenshot
       * because the browser host was slow would break the path that runs
       * constantly to protect a block the user may not even have on this site
       * — but the one thing that must not happen is for that to be silent.
       * `evaluateBrowserGate` sees `'default'` and cannot tell the difference
       * between "not blocked" and "could not check", so the difference is
       * recorded here.
       */
      if (
        !consultsSiteVerdict
        && origin === null
        && browserToolTargetsPage(name)
      ) {
        safeRecordBrowserSignal(() => buildBrowserSignalRecord(
          { kind: 'site_check_unresolved', tool: name, opClass },
          buildBrowserSignalContext(
            browserChannelForTool(name) ?? 'builtin',
            toolContext?.conversationId,
            Date.now(),
            toolContext?.loopId,
          ),
        ));
      }

      const browserActionLabel = origin
        ? `${t.commandConfirm.browserAction}: ${name} (${origin})`
        : `${t.commandConfirm.browserAction}: ${name}`;
      /**
       * For a `batch` the user is approving N actions at once, so the dialog
       * has to say WHICH ones — a bare `…__batch (origin)` asks them to
       * consent to an unread list. Step KINDS and counts only: no locator, no
       * value, no page text (`summarizeBrowserBatch` enforces that, the same
       * rule `deriveTargetKey` follows in the signal collector).
       *
       * Only the ASK sites use it. A denial notice keeps the plain label: it
       * reports what was refused, and the step list adds nothing a user who
       * cannot approve it can act on.
       */
      const batchSummary = summarizeBrowserBatch(name, input);
      // `let`, because an upload's own summary — the file names and sizes —
      // can only be added once the gate has decided the call is worth asking
      // about and the paths have actually been resolved against the disk
      // (T5, below). A confirmation for an upload is not consent without it.
      let browserConfirmLabel = batchSummary
        ? `${browserActionLabel} — ${batchSummary}`
        : browserActionLabel;
      /**
       * WHY this call is being asked about — one sentence, one source, for
       * every channel that asks.
       *
       * R2-1 (2026-09-06 review): this gate has THREE ask sites, not two. Two
       * are attended (the state-changing one below, and the read-only row a
       * user set to 「每次询问」); the third is the UNATTENDED round-trip, which
       * puts the question in front of the reader who can see the least — a
       * person in a chat window, with no browser in front of them. That site
       * had grown its own two-way ternary, so it was the one channel that
       * never got the dialog sentence and was still promised 「允许后……不再
       * 询问」 — a promise F2 took away from `handle_dialog` (answering a
       * dialog mints no grant) and F8 took away from 「每次询问」, and one the
       * unattended path could never keep in the first place: it has no
       * conversation grant to mint.
       *
       * Not derived from `opClass`: `isScriptingBrowserTool` is the same
       * predicate the grant logic below consults, and a sentence that
       * disagrees with the rule it describes is worse than a generic one.
       */
      const browserAskReason = (): string => {
        if (isScriptingBrowserTool(name)) return t.commandConfirm.browserScriptReason;
        // AFTER the high-risk sentence (2026-09-07): an upload to a bank or a
        // government page is now asked about rather than refused outright, and
        // when both apply the page is the sharper warning — the file names and
        // sizes are in `browserConfirmLabel` either way, so nothing about the
        // file is lost by letting 「资金 / 政务」 have the sentence.
        if (highRisk) return t.commandConfirm.browserHighRiskReason;
        if (asksForGovernmentTask) return t.permission.rules.governmentReason;
        if (uploadsFile(name)) return t.commandConfirm.browserUploadReason;
        if (answersPageDialog(name)) {
          // Named, because "browser action: …__handle_dialog" tells a user
          // nothing about what they are agreeing to. The question the dialog
          // asks was written by the PAGE, so the box says so — but does not
          // QUOTE it: page text in an approval box is the attack this
          // branch's own summary rule already bans (TESTING §13,
          // "审批弹窗里回显页面内容").
          //
          // The two channels are not doing the same thing, so they do not get
          // the same sentence. The built-in browser ANSWERS a dialog it has
          // already intercepted; the Chrome extension cannot see a native
          // dialog at all, so it ARMS the next one — a blind signature on a
          // question nobody has read yet. Same tool name, materially
          // different consent.
          return browserChannelForTool(name) === 'chrome'
            ? t.commandConfirm.browserDialogArmReason
            : t.commandConfirm.browserDialogAnswerReason;
        }
        return t.commandConfirm.browserReason;
      };
      /**
       * U7 / G1 — leave a trace of the refusal.
       *
       * Every `return { decision: 'deny' }` in this block goes through here
       * first. Before U7 a refusal produced NO browser signal at all: the run
       * result got a sentence and the model got a diagnostic, but the
       * observability buffer — and therefore the unattended task report —
       * recorded an action that simply never happened. A morning report whose
       * "blocked" section is structurally always empty is worse than none.
       *
       * Recorded for attended runs too. It changes no behavior (the buffer is
       * write-only observability), and a gate that only records half its
       * decisions is a gate whose silence means nothing.
       */
      const recordGateDenial = (reason: BrowserDenialReasonCode): void => {
        safeRecordBrowserSignal(() => buildBrowserSignalRecord(
          {
            kind: 'gate_denied',
            tool: name,
            opClass,
            ...(origin !== null ? { origin } : {}),
            reason,
            runMode,
          },
          buildBrowserSignalContext(
            browserChannelForTool(name) ?? 'builtin',
            toolContext?.conversationId,
            Date.now(),
            toolContext?.loopId,
          ),
        ));
      };
      // Hand it to the enterprise-policy check further down (B3) — see the
      // declaration for why that check cannot build its own.
      recordBrowserGateDenial = recordGateDenial;

      /**
       * Refuse, and tell the run's own callback why so it can account for it.
       * The gate decides; the callback only records (see
       * `ConfirmationInfo.deniedNotice`). Without this, every unattended
       * browser refusal below would be invisible in the run result — a
       * scheduled task would report "failed" and nothing else, which is the
       * exact failure the scheduler's denial accounting exists to prevent.
       */
      const denyUnattendedBrowser = async (
        reason: BrowserDenialReasonCode,
        /** The approval channel's own sentence, when it knows something this
         *  gate's generic copy cannot say ("you declined this in chat" vs
         *  "nobody answered in five minutes"). The CODE stays the same either
         *  way — the taxonomy is what aggregates, the sentence is what reads. */
        userFacingOverride?: string,
      ): Promise<ToolApprovalDecision> => {
        const userFacingReason = userFacingOverride ?? browserDenialReasonText(reason);
        recordGateDenial(reason);
        await notifyUnattendedDenial(onRequireConfirmation, {
          command: browserActionLabel,
          level: 'warn',
          reason: userFacingReason,
          kind: 'browser',
          agentName: toolContext?.agentName,
          browserOperationClass: opClass,
            browserPermissionResource: permissionResource,
            browserPermissionTargets: permissionTargets,
          ...(origin !== null ? { browserOrigin: origin } : {}),
          allowPersistentGrant: false,
          deniedNotice: userFacingReason,
        }, toolContext?.loopId);
        return { decision: 'deny', reason: `Error: ${userFacingReason}` };
      };
      /** The one place a denial code becomes words. The report card localizes
       *  the SAME codes through its own namespace, so the run result and the
       *  morning card can never disagree about why something was blocked.
       *  Extracted (S12) so Settings' preview answers 「为什么」 with the same
       *  sentence this gate would. */
      const browserDenialReasonText = (reason: BrowserDenialReasonCode): string =>
        sharedBrowserDenialReasonText(t, reason);

      /**
       * ONE evaluation, shared with Settings' 「生效权限预览」 (S12).
       *
       * Everything from here down used to be an inline chain of ifs that mixed
       * the DECISION with the side effects carrying it out — the signal
       * records, the approval round-trips, the grant minting. The decision half
       * now lives in `browserGateEvaluation.ts` and this block does what that
       * function says. Not for tidiness: a preview that re-derived these rules
       * would be a second source of truth for the most consequential decision
       * in this app, and one that silently disagreed would teach the user a
       * wrong model of their own settings.
       * `browserGateEvaluation.contract.test.ts` drives THIS function against
       * that one across the whole matrix to keep them identical.
       *
       * An absent policy is the KNOWN-absent case (a store that predates v46),
       * so it takes the reviewed product default rather than
       * normalizeBrowserOperationPolicy's strictest-cell clamp, which is for a
       * present-but-malformed value (decideBrowserOperation applies that one).
       */
      const gateFacts = {
        opClass, runMode, permissionMode, runPermissionCeiling, toolTargetsPage,
        originResolved: origin !== null, answersPageDialog: answersPageDialog(name), loginRequired,
        confirmationChannelAvailable: Boolean(onRequireConfirmation), originKnown: origin !== null, highRisk,
        governmentAction, governmentTaskGranted,
        scriptInEmbeddedRegion: permissionResource === 'script' && permissionTargets.some((item) => item.embeddedIn),
      };
      const gate = evaluateBrowserPermissionGate({ ...gateFacts, configured: configuredPermission });

      /**
       * Refuse, with the wording each context has always used.
       *
       * The three attended sentences are NOT interchangeable and predate this
       * extraction: a cancelled dialog says so without an `Error:` prefix, and
       * "no confirmation channel" attended reads as `browserDenied` rather than
       * as the unattended channel's own copy.
       */
      const refuseBrowser = async (
        reason: BrowserDenialReasonCode,
      ): Promise<ToolApprovalDecision> => {
        if (runMode === 'unattended') return await denyUnattendedBrowser(reason);
        recordGateDenial(reason);
        if (reason === 'user-cancelled') {
          return { decision: 'deny', reason: isTeam ? t.commandConfirm.teamPendingConfirmation : t.commandConfirm.userCancelled };
        }
        const text = reason === 'approval-refused'
          ? t.commandConfirm.browserDenied
          : browserDenialReasonText(reason);
        return { decision: 'deny', reason: `Error: ${text}` };
      };

      // The run's capability ceiling refused. Returned VERBATIM: its reason is
      // the technical diagnostic the model and the tool result want, while the
      // user-facing notice below gets the localized sentence for the same code.
      if (gate.ceilingDecision !== null) {
        const ceilingCode = gate.denialReason as BrowserDenialReasonCode;
        recordGateDenial(ceilingCode);
        if (runMode === 'unattended') {
          const noticeReason = browserDenialReasonText(ceilingCode);
          await notifyUnattendedDenial(onRequireConfirmation, {
            command: browserActionLabel,
            level: 'warn',
            reason: noticeReason,
            kind: 'browser',
          agentName: toolContext?.agentName,
            browserOperationClass: opClass,
            browserPermissionResource: permissionResource,
            browserPermissionTargets: permissionTargets,
            ...(origin !== null ? { browserOrigin: origin } : {}),
            allowPersistentGrant: false,
            deniedNotice: noticeReason,
          }, toolContext?.loopId);
        }
        return gate.ceilingDecision;
      }

      /**
       * T5 — WHICH files this upload sends, resolved once and frozen.
       *
       * Placed here on purpose: after the gate has said an upload may be asked
       * about at all, and before anybody is asked. Earlier would touch the
       * filesystem for a call that is going to be refused anyway (unattended,
       * high-risk, the row set to 拒绝); later would mean asking the user to
       * approve 「上传文件」 with no idea what.
       *
       * The refusals it can produce are NOT `BrowserDenialReasonCode`s and do
       * not record a `gate_denied` signal: nothing about the SITE was decided
       * here. A path outside the authorized workspaces, a symlink, a missing
       * file or one over the ceiling is an argument that could not be honoured
       * — the same shape as `refuseBrowserBatch` above, which is also silent.
       */
      let approvedUploadFiles: ApprovedUploadFile[] | undefined;
      // The desktop dialog's own body and count — see the F5 note below. Unset
      // for every non-upload call, which is what keeps the generic dialog
      // generic.
      let browserUploadDialogLabel: string | undefined;
      let browserUploadFileCount: number | undefined;
      if (uploadsFile(name) && gate.outcome !== 'deny') {
        const resolved = await resolveUploadFiles(input, {
          checkReadPath: (candidate) =>
            checkReadPath(candidate, toolContext?.authorizationScopeId),
          lstat: async (candidate) => {
            const info = await (files ? files.stat(candidate) : lstat(candidate));
            // `mtime`/`ino`/`dev` are the identity pin (review F1): size alone
            // does not survive the window between this check and the read the
            // runtime does after the user has answered.
            const mtime = info.mtime instanceof Date ? info.mtime.getTime() : NaN;
            return {
              isFile: info.isFile === true,
              isSymlink: info.isSymlink === true,
              size: typeof info.size === 'number' ? info.size : 0,
              mtimeMs: Number.isFinite(mtime) ? Math.floor(mtime) : 0,
              // plugin-fs declares `ino` as `number | null`, and its
              // `parseFileInfo` copies across whatever the host actually put
              // on the field: the Electron and sidecar filesystem hosts write
              // the exact 64-bit id as a decimal string, the Tauri shell a
              // JSON number (see `ApprovedUploadFile.ino`). Read it as it
              // arrives rather than as the type declares it.
              ino: readFileIdPin((info as { ino?: unknown }).ino) ?? null,
              dev: readFileIdPin((info as { dev?: unknown }).dev) ?? null,
            };
          },
        });
        if (!resolved.ok) {
          return {
            decision: 'deny',
            reason: `Error: ${browserUploadRefusalText(t, resolved.code, resolved.detail)}`,
          };
        }
        approvedUploadFiles = resolved.files;
        // The names and sizes go INTO the question. `summarizeUploadFiles`
        // carries no directory: the confirmation asks whether to send this
        // file to this site, and a full path in a dialog is one screenshot
        // away from being somewhere it should not be.
        browserConfirmLabel = `${browserActionLabel} — ${summarizeUploadFiles(resolved.files)}`;
        /**
         * Acceptance F5 — what the DESKTOP dialog puts in its box.
         *
         * The label above still leads with `浏览器操作: abu-browser__upload_file
         * (origin)`, and in front of a person that reads as a stranger's tool
         * asking to run: it names an identifier only this codebase uses, and
         * says nothing about the thing that actually happens, which is that
         * files leave the machine. The dialog now carries the count and the
         * host in its TITLE and this list in its body, so the internal name
         * has no job left and is dropped.
         *
         * The IM label is deliberately unchanged: it is one line in a chat
         * message with no title above it to carry the site, so it still needs
         * `browserActionLabel`'s origin. Same file list, two carriers.
         */
        browserUploadDialogLabel = summarizeUploadFiles(resolved.files);
        browserUploadFileCount = resolved.files.length;
      }

      if (gate.ask?.channel === 'im') {
        // Nobody is in front of the screen: `onRequireConfirmation` here is the
        // entry point's own auto-deny, never a dialog. Route 'ask' through the
        // single seam that owns that question instead of the per-entry-point
        // callback.
        //
        // F1 (2026-09-05 review) — WHERE to ask, and what to call the run.
        //
        // The scheduler and the trigger engine compute both from the
        // automation's own IM output binding, but until now they could only
        // hand them to `createUnattendedConfirmation`, whose closure this
        // branch deliberately does not go through (it needs `audit.fresh` and
        // `userFacingReason`; a boolean callback carries neither). The seam
        // then fell back to "the IM session bound to this conversation", and an
        // automatic run mints a fresh conversation every time — so every
        // browser 「每次询问」 in a scheduled or triggered run refused itself as
        // `no_binding`, with nobody ever asked.
        //
        // Read off the RUN, through the same loop-context channel this file
        // already uses for the run's abort signal: shell-owned, never
        // serialized, and impossible for a tool input or a sidecar-supplied
        // context to forge. Absent (an interactive run, or an IM-inbound one
        // that already has a session binding) keeps the previous fallback
        // exactly as it was.
        const unattendedApproval = toolContext?.loopId !== undefined
          ? getLoopContext(toolContext.loopId)?.unattendedApproval
          : undefined;
        const approval = await resolveUnattendedConfirmation({
          info: {
            // The step list, for the reader who needs it most. A remote
            // approver has no browser in front of them, so a bare
            // `…__batch (origin)` asks them to consent to a list they cannot
            // read — the exact thing `browserConfirmLabel` exists to prevent
            // (R2-1). The IM channel's own `sanitizeUntrustedPromptField`
            // bounds and flattens it, so a 25-step batch cannot push the reply
            // instructions off a phone screen.
            command: browserConfirmLabel,
            level: 'warn',
            reason: browserAskReason(),
            kind: 'browser',
          agentName: toolContext?.agentName,
            browserOperationClass: opClass,
            browserPermissionResource: permissionResource,
            browserPermissionTargets: permissionTargets,
            ...(origin !== null ? { browserOrigin: origin } : {}),
            // R2-D — the page this is happening ON, from the SAME source the
            // desktop dialog reads it from below. The remote approver is the
            // reader who can see the least: without this, an action inside a
            // third-party region names only that region, and they are asked
            // about a site they have never visited.
            ...(target.topOrigin && target.topOrigin !== origin
              ? { browserPageOrigin: target.topOrigin }
              : {}),
            allowPersistentGrant: gate.ask.offersPersistentGrant,
          },
          // Provenance for whoever will deliver the approval. The conversation
          // carries the scheduler/trigger markers; anything else unattended
          // came in over a channel, so 'im' is the fallback rather than a
          // positive identification.
          source: conversation?.scheduledTaskId !== undefined
            ? 'scheduler'
            : conversation?.triggerId !== undefined ? 'trigger' : 'im',
          ...(toolContext?.conversationId !== undefined
            ? { conversationId: toolContext.conversationId }
            : {}),
          // Scopes the approval channel's coalescing and answer cache to THIS
          // run. Without it a chatty tool would push one approval message per
          // call, and an answer would have no boundary to expire at.
          ...(toolContext?.loopId !== undefined ? { runKey: toolContext.loopId } : {}),
          // Stop must reach an approval channel that can wait minutes for a
          // human. Without it, pressing Stop leaves a prompt live in a chat and
          // a later "同意" would be swallowed as the answer to a run that no
          // longer exists.
          ...(toolContext?.abortSignal !== undefined
            ? { abortSignal: toolContext.abortSignal }
            : {}),
          // See the `unattendedApproval` doc above. Spread field-by-field so an
          // absent target stays absent rather than becoming an explicit
          // `undefined` the seam would have to special-case.
          ...(unattendedApproval?.imTarget !== undefined
            ? { imTarget: unattendedApproval.imTarget }
            : {}),
          ...(unattendedApproval?.runLabel !== undefined
            ? { runLabel: unattendedApproval.runLabel }
            : {}),
        });
        /**
         * U7 / G2 — record the human decision.
         *
         * Gated on `fresh`: the approval channel coalesces a chatty tool's many
         * calls onto ONE prompt and replays the answer, so counting resolver
         * returns would report "you approved 14 times" for a single "同意".
         * Only the call that owned the round-trip reports one.
         *
         * `outcome` absent means no approval channel was involved at all (the
         * fail-closed default resolver never asked anyone) — the gate's own
         * `gate_denied` signal already covers that refusal, and claiming an IM
         * decision happened would be a lie.
         */
        if (approval.audit.fresh && approval.audit.outcome) {
          const approvalOutcome = approval.audit.outcome;
          safeRecordBrowserSignal(() => buildBrowserSignalRecord(
            {
              kind: 'approval',
              via: 'im',
              outcome: approvalOutcome,
              opClass,
              ...(origin !== null ? { origin } : {}),
            },
            buildBrowserSignalContext(
              browserChannelForTool(name) ?? 'builtin',
              toolContext?.conversationId,
              Date.now(),
              toolContext?.loopId,
            ),
          ));
        }
        if (!approval.approved) {
          // The channel's own sentence when it has one — "you declined this in
          // chat" and "nobody answered in 10 minutes" are different events, and
          // reporting both as "no confirmation channel" would be wrong about
          // what happened. The generic key stays the fallback for the
          // fail-closed default resolver, whose reason is an English
          // diagnostic.
          // Counted: this is the unattended stand-in for the dialog — a human
          // said no in chat, nobody answered in time, or there was no channel
          // to ask through at all.
          return refusedByHuman(await denyUnattendedBrowser(
            gate.ask.refusedReason,
            approval.userFacingReason,
          ));
        }
        // A human (or the channel standing in for one) said yes — an answer to
        // THIS request, so it is dialog-grade consent.
        consented = 'dialog';
      } else if (gate.ask?.channel === 'dialog') {
        // Only a state-changing ask is a `confirm_prompt` in the signal buffer;
        // an attended read-only row set to 「每次询问」 never recorded one and
        // does not start now.
        if (consequence === 'state-changing') {
          safeRecordBrowserSignal(() => buildBrowserSignalRecord(
            { kind: 'confirm_prompt', origin: origin ?? undefined },
            buildBrowserSignalContext(
              browserChannelForTool(name) ?? 'builtin',
              toolContext?.conversationId,
              Date.now(),
              toolContext?.loopId,
            ),
          ));
        }
        // Non-null by construction: `evaluateBrowserGate` refuses instead of
        // asking when `confirmationChannelAvailable` is false.
        const confirmed = await onRequireConfirmation?.({
          // An upload puts only the file list here: its question, its target
          // site and its verb all live in the dialog's own upload wording
          // (F5), so the tool name would be the one line on the box that
          // means nothing to the person reading it.
          command: browserUploadDialogLabel ?? browserConfirmLabel,
          level: 'warn',
          // Same sentence the unattended round-trip sends — see
          // `browserAskReason`. Two copies of this ternary is how the
          // unattended channel drifted into promising silence it could not
          // deliver (R2-1). The read-only row keeps the generic reason: it is
          // not a script, a page dialog or a bank page.
          reason: consequence === 'state-changing'
            ? browserAskReason()
            : t.commandConfirm.browserReason,
          // The one browser action whose consequence leaves the machine gets
          // its own question and its own verb (F5). Everything else about it
          // stays a browser ask — same origin fields, same site grant, same
          // block-this-site row.
          kind: browserUploadFileCount !== undefined ? 'browser-upload' : 'browser',
          ...(browserUploadFileCount !== undefined
            ? { browserUploadFileCount }
            : {}),
          // Team runs record WHICH member asked; the strip shows it and the
          // approval key binds it (F1).
          agentName: toolContext?.agentName,
          browserOperationClass: opClass,
            browserPermissionResource: permissionResource,
            browserPermissionTargets: permissionTargets,
          ...(toolTargetsPage
            ? { browserOrigin: origin ?? undefined }
            : {}),
          // The page this is happening ON, when it is not the same site as the
          // action's target — a click inside a third-party region otherwise
          // names only the region, and the user reads a site they never
          // navigated to with no mention of the page in front of them. Scoped
          // to the same branch as `browserOrigin`: a read-only ask names no
          // site at all, so it has no site to place.
          ...(toolTargetsPage && target.topOrigin && target.topOrigin !== origin
            ? { browserPageOrigin: target.topOrigin }
            : {}),
          // Named in the SAME ask, and granted in the same click, so
          // per-origin authorization does not cost one prompt per region.
          ...(permissionTargets.some((item) => item.embeddedIn)
            ? { browserEmbeddedOrigins: [...new Set(permissionTargets.filter((item) => item.embeddedIn).map((item) => item.origin!))] }
            : {}),
          // No "always allow this site" for a bank or a checkout page — the
          // standing grant is the artifact this control exists to prevent. Nor
          // under 「每次询问」 (F8): the grant it would mint is one this row now
          // ignores, so offering it would promise silence the next call does
          // not deliver. Decided once, by the shared evaluation.
          allowPersistentGrant: gate.ask.offersPersistentGrant,
        }, toolContext?.loopId);
        if (!confirmed) {
          return refusedByHuman(await refuseBrowser(gate.ask.refusedReason));
        }
        consented = 'dialog';
        // The answer the government sentence promised: the rest of this task
        // on these sites does not ask again. Never for a team member, whose
        // approval covers its one retried step.
        if (asksForGovernmentTask && !isTeam) {
          for (const site of governmentOrigins) grantTask('government-site', toolContext?.conversationId, site);
        }
      }

      recheckBrowserPermission = () => {
        const currentOperation = operation?.authorization.inspect();
        if (currentOperation?.decision === 'deny') {
          recordOperationDenial(currentOperation);
          return { decision: 'deny' as const, reason: currentOperation.reason };
        }
        if (toolContext?.abortSignal?.aborted) return refuseBrowser('user-cancelled');
        const freshGate = evaluateBrowserPermissionGate({ ...gateFacts,
          configured: configuredFor(getSettingsReader().getSnapshot().browserPermissionConfigV2),
        });
        if (freshGate.outcome === 'deny') return refuseBrowser(freshGate.denialReason ?? 'policy-denied');
        if (freshGate.ask && !consented) return refuseBrowser('approval-refused');
        return null;
      };

      if (gate.outcome === 'deny') {
        /**
         * Reached either straight away (a standing-configuration refusal) or
         * AFTER an ask that was approved and still could not pass — the
         * unattended 「每次询问」 on a site with no standing grant. The gate has
         * always behaved that way; the extraction reports it rather than
         * quietly changing it.
         *
         * Not counted as a human refusal: the master switch, a blocked site, a
         * policy 'deny' cell, the ceiling, an unverifiable origin and a missing
         * standing grant all refuse without anyone having refused anything, and
         * counting them would abort every unattended run that touched the
         * browser twice. The two codes that ARE an interaction
         * (`approval-refused` from a channel that could not carry the question,
         * `user-cancelled`) are counted at their own sites above; reaching them
         * here means no ask happened at all, which is the no-channel case.
         */
        const reason = gate.denialReason as BrowserDenialReasonCode;
        const decision = await refuseBrowser(reason);
        return reason === 'approval-refused' ? refusedByHuman(decision) : decision;
      }

      // Passing a default policy is not human consent and cannot reset the
      // refusal streak. Report an actual approval only after every gate passes.
      reportBrowserConsent = () => {
        if (consented) toolContext?.reportBrowserAllow?.(consented);
      };

      // Everything below this line has approved the call. Record what the gate
      // decided ON so the executor can pin it at the host — see
      // `BrowserExecutionPin`. Set on EVERY approved browser call, including
      // read-only and attended ones: the host decides what to enforce, and a
      // pin that is only attached sometimes is a pin whose absence means
      // nothing.
      const popupTool = parseNamespacedToolName(name);
      const permitsPopup = popupTool?.serverName === 'abu-browser'
        && ['click', 'keyboard'].includes(popupTool.toolName)
        && permissionResource === 'browse' && target.topOrigin === undefined
        && !input.frameId && !target.frameOrigins && origin !== null;
      browserExecutionPin = {
        runMode,
        ...(permitsPopup ? { popupOrigin: origin } : {}),
        ...(origin !== null ? { expectedOrigin: origin } : {}),
        // T5 — the files the user just confirmed, on their way to the runtime
        // (which uses this list and nothing else). Set only for an upload;
        // every other call's pin keeps its exact shape.
        ...(approvedUploadFiles !== undefined ? { approvedUploadFiles } : {}),
        // A batch's steps may each target a different region, and the page's
        // own pin says nothing about what a third-party region is showing —
        // so each region's approved origin goes to the run to be re-checked
        // before the step that targets it.
        ...(target.frameOrigins ? { expectedFrameOrigins: target.frameOrigins } : {}),
        ...(loginRequired ? { loginRequired: true as const } : {}),
      };
    }
  }

  /**
   * Connector actions that reach other people, delete in a connected service,
   * or move money (`connectorActionPolicy.ts`). Asked in every mode, autonomous
   * included: these are the actions the product promises to stop for. A send
   * approved once covers that tool's sends to the same recipients for the rest
   * of the task; a delete or a payment is asked every time. With nobody to
   * ask, the run's own channel answers (an unattended approval, or a refusal
   * it reports).
   */
  const connectorAction: ConnectorActionKind | null = classifyConnectorAction(name, mcpToolHints(name));
  // Who the call reaches, what it changes and what it carries: named in the
  // ask, and with the tool the key of a send's or a change's task grant, so an
  // approval for one recipient or one file does not cover another. A call whose
  // target cannot be identified has no key and is asked every time.
  const connectorTarget = connectorAction !== null ? describeConnectorTarget(input, connectorAction) : null;
  const connectorGrantSubject = connectorTarget?.grantKey != null ? JSON.stringify([name, connectorTarget.grantKey]) : null;
  const connectorGranted = connectorGrantSubject !== null && !isTeam
    && hasTaskGrant('connector-tool', toolContext?.conversationId, connectorGrantSubject);
  const connectorAsks = connectorAction !== null && !connectorGranted;

  // Plugin-contributed MCP tools. Without this block they would fall through
  // to `decideConsequentialTool(undefined)` → 'allow', i.e. third-party code
  // installed with one click would execute silently in all three permission
  // modes. Approval is per (conversation, server) so approving one plugin
  // never unlocks another.
  let pluginGrantPending: string | null = null;
  {
    const consequence = classifyPluginTool(name);
    if (consequence === 'state-changing') {
      const pluginCeilingDecision = decideStateChangingToolUnderRunPermissionCeiling(
        runPermissionCeiling,
        'plugin',
      );
      if (pluginCeilingDecision.decision === 'deny') {
        return pluginCeilingDecision;
      }
      const serverName = pluginServerOf(name) ?? '';
      const granted = !isTeam && hasPluginGrant(toolContext?.conversationId, serverName);
      const decision = strategy.decideOtherTool(consequence, granted);
      if (decision !== 'allow' && connectorAsks) {
        // The connector question below is asked about this very call; one
        // answer covers both, so the user is not asked twice in a row.
        pluginGrantPending = serverName;
      } else if (decision !== 'allow') {
        if (!onRequireConfirmation) {
          // Fail closed. A headless run must not be the cheap way to execute
          // plugin code the user never saw.
          return { decision: 'deny', reason: `Error: ${t.commandConfirm.pluginToolDenied}` };
        }
        const confirmed = await onRequireConfirmation({
          command: `${t.commandConfirm.pluginToolAction}: ${name}`,
          level: 'warn',
          reason: t.commandConfirm.pluginToolReason,
        }, toolContext?.loopId);
        if (!confirmed) {
          return { decision: 'deny', reason: t.commandConfirm.userCancelled };
        }
        if (!isTeam) grantPluginServer(toolContext?.conversationId, serverName);
      }
    }
  }

  if (connectorAsks && connectorAction !== null && connectorTarget !== null) {
    const rules = t.permission.rules;
    if (!onRequireConfirmation) {
      return { decision: 'deny', reason: `Error: ${rules.connectorDenied}` };
    }
    // Plain words, never the tool's own name: the connector as the user named
    // it (an organization's connector has only an id, so it goes unnamed).
    const serverName = parseNamespacedToolName(name)?.serverName ?? '';
    const connector = serverName && !serverName.startsWith(ENTERPRISE_SERVER_PREFIX)
      ? format(rules.connectorNamed, { name: serverName })
      : rules.connectorUnnamed;
    const { shown, more } = shownRecipients(connectorTarget);
    const recipients = shown.join(rules.connectorRecipientSeparator)
      + (more > 0 ? format(rules.connectorRecipientsMore, { count: String(more) }) : '');
    const action = connectorAction === 'send'
      ? (recipients ? format(rules.connectorSendToAction, { connector, recipients }) : format(rules.connectorSendAction, { connector }))
      : format(
        connectorAction === 'money' ? rules.connectorMoneyAction
          : connectorAction === 'change' ? rules.connectorChangeAction : rules.connectorDestructiveAction,
        { connector },
      );
    const preview = connectorTarget.preview ? format(rules.connectorContentPreview, { preview: connectorTarget.preview }) : '';
    // Only what the answer really does is promised: a send or a change keeps a
    // task grant when its target is named (`connectorGrantSubject`) and the run
    // is not a team's; otherwise it is asked every time and the text says nothing.
    const savesGrant = connectorGrantSubject !== null && !isTeam;
    const reason = connectorAction === 'send'
      ? rules.connectorSendReason + (savesGrant ? rules.connectorSendGrantNote : '')
      : connectorAction === 'money' ? rules.connectorMoneyReason
        : connectorAction === 'change' ? rules.connectorChangeReason + (savesGrant ? rules.connectorChangeGrantNote : '')
          : rules.connectorDestructiveReason;
    const confirmed = await onRequireConfirmation({
      command: `${action}${preview}`,
      // A sentence about what is about to happen, shown as plain text (the
      // dialog's sentence form), never as a command line.
      kind: 'self-extension',
      alwaysAsks: true,
      level: connectorAction === 'send' || connectorAction === 'change' ? 'warn' : 'danger',
      // One answer here also lets the plugin that serves this tool run for the
      // rest of the conversation (`pluginGrantPending`); the ask says so.
      reason: pluginGrantPending !== null && !isTeam ? `${reason}${rules.connectorPluginGrantNote}` : reason,
      agentName: toolContext?.agentName,
    }, toolContext?.loopId);
    if (!confirmed) {
      return { decision: 'deny', reason: isTeam ? t.commandConfirm.teamPendingConfirmation : t.commandConfirm.userCancelled };
    }
    if (!isTeam) {
      if (connectorGrantSubject !== null) grantTask('connector-tool', toolContext?.conversationId, connectorGrantSubject);
      if (pluginGrantPending !== null) grantPluginServer(toolContext?.conversationId, pluginGrantPending);
    }
  }

  // Self-extension: creating a subagent, installing an MCP server, rewriting
  // the persona, or changing a persistent automation writes durable state that
  // shapes later turns/runs. No per-conversation grant here — these are rare,
  // deliberate acts, each worth its own ask.
  {
    const selfExtension = classifySelfExtension(
      name,
      input,
      // A call carrying `overwrite: true` may replace an expert created while the
      // approval waits (e.g. over IM), so it is labelled as a replace too.
      name === TOOL_NAMES.SAVE_AGENT ? { saveAgentReplaces: input.overwrite === true || await saveAgentWouldReplace(input.name) }
        : name === TOOL_NAMES.SAVE_TEAM ? { saveTeamReplaces: saveTeamWouldReplace(input.name) }
        : {},
    );
    if (selfExtension) {
      const selfExtensionCeilingDecision = decideStateChangingToolUnderRunPermissionCeiling(
        runPermissionCeiling,
        'self-extension',
      );
      if (selfExtensionCeilingDecision.decision === 'deny') {
        return selfExtensionCeilingDecision;
      }
      const decision = strategy.decideOtherTool('state-changing', false);
      if (decision !== 'allow') {
        if (!onRequireConfirmation) {
          return { decision: 'deny', reason: `Error: ${t.commandConfirm.selfExtensionDenied}` };
        }
        const confirmed = await onRequireConfirmation({
          command: selfExtension.summary,
          level: 'warn',
          reason: t.commandConfirm.selfExtensionReason,
          kind: 'self-extension',
          agentName: toolContext?.agentName,
        }, toolContext?.loopId);
        if (!confirmed) {
          return { decision: 'deny', reason: isTeam ? t.commandConfirm.teamPendingConfirmation : t.commandConfirm.userCancelled };
        }
      }
    }
  }

  const recordOperationDenial = (decision: Exclude<OperationAuthorizationDecision, { decision: 'allow' }>): void => {
    recordBrowserGateDenial?.(decision.denialKind === 'user-cancelled' ? 'user-cancelled' : 'enterprise-policy-denied');
  };
  const inspection = operation?.authorization.inspect();
  if (inspection?.decision === 'deny') {
    recordOperationDenial(inspection);
    return { decision: 'deny', reason: inspection.reason };
  }

  if (largeWritePathAfterApproval) {
    // The preToolCall guard cannot inspect a path before approval: that would
    // turn exists/stat into a metadata oracle.  Enterprise policy must also
    // win before any probe.  Finally require an actual read grant — scoped
    // write and read capabilities are intentionally independent — and fail
    // closed if the run has only write authority.
    let readCheck = await checkReadPath(
      largeWritePathAfterApproval,
      teamFileScope ?? toolContext?.authorizationScopeId,
    );
    if (
      !readCheck.allowed
      && readCheck.needsPermission
      && readCheck.permissionPath
      && onRequireFilePermission
    ) {
      if (isTeam) teamFileScope ??= createAuthorizationScope();
      const granted = await onRequireFilePermission({
        ...(isTeam ? {
          teamAuthorizationScopeId: teamFileScope,
          teamIdentity: await buildTeamConfirmationIdentity(name, input, toolContext, { path: readCheck.permissionPath, capabilities: ['read'], isFolder: readCheck.permissionIsFolder === true }),
        } : {}),
        path: readCheck.permissionPath,
        capability: 'read',
        toolName: TOOL_NAMES.WRITE_FILE,
        agentName: toolContext?.agentName,
      }, toolContext?.loopId);
      if (granted) {
        readCheck = await checkReadPath(
          largeWritePathAfterApproval,
          teamFileScope ?? toolContext?.authorizationScopeId,
        );
      }
    }
    if (!readCheck.allowed) {
      return {
        decision: 'deny',
        reason: 'Error: write_file requires read authorization for its overwrite safety check; authorize read access to this path, then retry',
      };
    }
    const blockReason = await getLargeWriteBlockReason(largeWritePathAfterApproval, files);
    if (blockReason) {
      return { decision: 'deny', reason: blockReason };
    }
  }

  // Enterprise confirmation may wait while the user revokes browser access.
  const browserRevocation = await recheckBrowserPermission?.();
  if (browserRevocation) return browserRevocation;
  const executionInput = files?.executionInput ?? (operation ? freezeToolInput(approvedExecutionPath && FILE_TOOL_PATH_MAP[name]
    ? { ...input, path: approvedExecutionPath } : input) : undefined);
  if (operation && executionInput) {
    const authorized = await operation.authorization.authorize(executionInput);
    if (authorized.decision === 'deny') {
      recordOperationDenial(authorized);
      return { decision: 'deny', reason: authorized.reason };
    }
    const afterAuthorization = await recheckBrowserPermission?.();
    if (afterAuthorization) return afterAuthorization;
  }
  filePlanning?.assertCurrent();
  const decision: ToolApprovalDecision = {
    decision: 'allow',
    ...(executionInput ? { executionInput } : {}),
    ...(approvedExecutionPath ? { executionPath: approvedExecutionPath } : {}),
    ...(browserExecutionPin ? { browserExecution: browserExecutionPin } : {}),
  };
  if (operation || teamFileScope || files) {
    let reported = false;
    rememberToolApproval(decision, {
      authorization: operation?.authorization,
      input: executionInput ?? input,
      files: retainFileAccess ? files : undefined,
      release: retainFileAccess ? () => disposeAuthorizationScope(teamFileScope) : undefined,
      getScopeId: () => teamFileScope ?? toolContext?.authorizationScopeId,
      recordDenial: recordOperationDenial,
      checkPermissions: recheckBrowserPermission,
      reportConsent: () => {
        if (reported) return;
        reported = true;
        reportBrowserConsent?.();
      },
    });
    transferred = retainFileAccess;
  } else reportBrowserConsent?.();
  return decision;
  } catch (error) {
    if (error instanceof FileOperationDenied) return { decision: 'deny', reason: error.message };
    throw error;
  } finally {
    filePlanning?.dispose();
    if (!transferred) {
      try { await files?.dispose(); }
      finally { disposeAuthorizationScope(teamFileScope); }
    }
  }
}

/** Pageless listings cannot supply content from a site requiring consent.
 * Scope-only grants never authorize a top-level listing. Both run modes use
 * the same confirmed configuration; malformed results fail closed. */
export function filterDownloadsByOrigin(
  result: ToolResult,
  permissionConfig: unknown,
): ToolResult {
  if (typeof result !== 'string') return 'Error: invalid browser listing';
  // An error string ("Error: ...") is not a listing; leave it alone.
  if (result.startsWith('Error:')) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    // Neither run mode may expose content whose permission cannot be checked.
    return 'Error: the download list could not be verified against your browser permissions';
  }
  if (!Array.isArray(parsed)) return 'Error: invalid download list';
  const kept = parsed.filter((entry) => {
    const url = entry && typeof entry === 'object'
      ? (entry as { url?: unknown }).url
      : undefined;
    const origin = normalizeBrowserOrigin(typeof url === 'string' ? url : undefined);
    return resolveBrowserPermissionConfig(permissionConfig, 'browse', [{ origin }]).decision === 'allow';
  });
  if (kept.length === parsed.length) return result;
  return JSON.stringify(kept, null, 2);
}

/**
 * What replaces a blocked tab's `url`/`title`. English, like every other
 * LLM-facing string the model reads out of a tool result, and deliberately a
 * SENTENCE rather than an empty string: `''` is what the host itself writes
 * when Chrome supplies no url, so a silent blank would read as "this tab has
 * no address" instead of "you are not allowed to see this one".
 */
const REDACTED_TAB_FIELD = '[hidden: browser permissions]';

/** Preserve tab handles while hiding URL/title unless browsing is allowed.
 * A retained handle grants nothing: execution resolves and checks its origin. */
export function filterTabsBySitePermissions(
  result: ToolResult,
  permissionConfig: unknown,
): ToolResult {
  if (typeof result !== 'string') return 'Error: invalid browser listing';
  // An error string is not a listing; leave it alone.
  if (result.startsWith('Error:')) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    // Same fail-closed reading as an unverifiable download listing: an
    // unattended run does not get output that could not be checked.
    return 'Error: the tab list could not be verified against your site permissions, so it was withheld';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'Error: invalid tab list';
  const doc = parsed as { summary?: unknown; windows?: unknown };
  if (!Array.isArray(doc.windows)) return 'Error: invalid tab list';

  const record = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);
  if (doc.summary !== undefined && !record(doc.summary)) return 'Error: invalid tab summary';
  if (doc.windows.some((win) => !record(win) || !Array.isArray(win.tabs)
    || win.tabs.some((tab: unknown) => !record(tab)))) return 'Error: invalid tab rows';

  const isDenied = (url: unknown): boolean =>
    resolveBrowserPermissionConfig(permissionConfig, 'browse', [{ origin: normalizeBrowserOrigin(typeof url === 'string' ? url : undefined) }]).decision !== 'allow';
  // Keep only typed navigation handles/flags for denied pages. Unknown fields
  // (including nested frame URLs) cannot smuggle content around the gate.
  const handles = (value: Record<string, unknown>, numbers: string[], flags: string[]) => {
    const kept: Record<string, unknown> = {};
    for (const key of numbers) if (typeof value[key] === 'number' && Number.isFinite(value[key])) kept[key] = value[key];
    for (const key of flags) if (typeof value[key] === 'boolean') kept[key] = value[key];
    return kept;
  };
  const windows = doc.windows.map((raw) => {
    const win = raw as Record<string, unknown> & { tabs: Record<string, unknown>[] };
    return {
      ...handles(win, ['windowId'], ['isCurrentWindow', 'focused']),
      tabs: win.tabs.map((entry) => {
        const safe = handles(entry, ['tabId', 'windowId'], ['active', 'isCurrentTab', 'pinned', 'audible', 'discarded']);
        if (isDenied(entry.url)) return { ...safe, url: REDACTED_TAB_FIELD, title: REDACTED_TAB_FIELD };
        // Frames are resolved independently by the action gate, never exposed
        // through this pageless listing under a top-level grant.
        const { frames: _frames, ...allowed } = entry;
        return allowed;
      }),
    };
  });
  let summary: Record<string, unknown> | undefined;
  if (record(doc.summary)) {
    const current = doc.summary;
    summary = isDenied(current.currentTabUrl)
      ? { ...handles(current, ['totalWindows', 'totalTabs', 'currentWindowId', 'currentTabId'], []),
        currentTabUrl: REDACTED_TAB_FIELD, currentTabTitle: REDACTED_TAB_FIELD }
      : { ...current };
  }
  const sanitized = { ...(summary ? { summary } : {}), windows };
  if (JSON.stringify(sanitized) === JSON.stringify(parsed)) return result;
  return JSON.stringify(sanitized, null, 2);
}

/** 工具名不存在：附上本轮给过模型的工具名，让它重选。 */
function unknownToolResult(name: string, context: ToolExecutionContext | undefined): string {
  const base = `Error: Unknown tool "${name}"`;
  const hint = offeredToolsHint(context?.offeredToolNames);
  return hint ? `${base}. ${hint}` : base;
}

/**
 * Execute a tool by name, checking both builtin and MCP tools
 * With optional dangerous command confirmation and file permission callbacks.
 * Respects the current permission mode (default/auto/strict).
 */
export async function executeAnyTool(
  name: string,
  input: Record<string, unknown>,
  onRequireConfirmation?: CommandConfirmCallback,
  onRequireFilePermission?: FilePermissionCallback,
  toolContext?: ToolExecutionContext,
): Promise<ToolResult> {
  // `apply_patch <<'EOF' … EOF` typed as a shell command becomes an
  // apply_patch call while the patch tool is offered (see applyPatchCommand.ts).
  ({ name, input } = rewriteShellApplyPatch(name, input, toolContext));
  if (toolContext || requiresHostFileOperations()) toolContext = {
    ...toolContext, files: undefined,
    operationOwner: toolContext?.operationOwner ?? captureFileOperationOwner(),
  };
  const outputPlanning = requiresHostFileOperations() ? captureFilePlanningGuard() : undefined;
  const throwIfAborted = (): void => {
    if (!toolContext?.abortSignal?.aborted) return;
    const error = new Error('Tool execution aborted');
    error.name = 'AbortError';
    throw error;
  };

  // P1-3d-3: approval chain extracted to checkToolApproval — see its doc.
  // Behavior-preserving: same deny-reason strings, same order, same callbacks.
  let initialApproval: ToolApprovalDecision | undefined;
  let outputCapture: OutputCapture | undefined;
  const assertOutputCurrent = (): void => {
    throwIfAborted();
    outputPlanning?.assertCurrent();
    if (outputCapture && toolContext?.operationOwner && !toolContext.operationOwner.isCurrent()) {
      throw new FileOperationDenied('Error: output capture owner changed');
    }
  };
  try {
  try {
  throwIfAborted();
  let approval = await checkToolApproval(name, input, toolContext, onRequireConfirmation, onRequireFilePermission, true);
  initialApproval = approval;
  while (true) {
    const finalized = finalizeToolApproval(approval);
    if (finalized instanceof Promise) {
      approval = await finalized;
      continue;
    }
    approval = finalized;
    break;
  }
  if (approval.decision === 'deny') {
    return approval.reason ?? `Error: tool "${name}" was denied`;
  }
  // Approval may await AI review, a user confirmation, or file permission.
  // Stop can win during any of those awaits; never consume a stale allow by
  // starting a builtin/MCP side effect after the run crossed its abort fence.
  throwIfAborted();

  const files = filesForToolApproval(initialApproval);
  if (files) {
    await files.assertCurrent();
    toolContext = { ...toolContext, files };
  }

  const executionInput = approval.executionInput ?? (approval.executionPath && FILE_TOOL_PATH_MAP[name]
    ? { ...input, path: approval.executionPath }
    : input);

  const captureOutputs = async (result: ToolResult): Promise<void> => {
    if (!outputPlanning) return;
    toolContext?.reportMetadata?.({ outputSnapshotsHandled: true });
    const assertActive = () => {
      outputPlanning.assertCurrent();
      throwIfAborted();
      if (toolContext?.operationOwner && !toolContext.operationOwner.isCurrent()) {
        throw new FileOperationDenied('Error: output capture owner changed');
      }
    };
    assertActive();
    if (!toolContext?.conversationId) return;
    outputCapture = await snapshotToolOutputs(toolContext.conversationId, {
      id: toolContext.toolCallId ?? '', name, input: executionInput,
      result: browserSignalToolResultToString(result),
    }, toolContext.workspacePath, {
      ...toolContext, authorizationScopeId: scopeForToolApproval(initialApproval!),
    }, { assertCurrent: async () => { assertActive(); }, assertActive }) ?? undefined;
  };

  // First check builtin tools. A Labs-gated-off tool stays in the registry but
  // is treated as absent here too, so a stale/hallucinated tool_use falls
  // through to the "Unknown tool" fail-safe instead of silently executing.
  if (toolRegistry.has(name) && !isToolGatedOff(name)) {
    const result = await toolRegistry.execute(name, executionInput, toolContext);
    await files?.assertCurrent();
    await captureOutputs(result);
    // File-tool OS-permission errors get a friendly grant-guide.
    // See applyOSPermissionGuideIfNeeded.
    return typeof result === 'string' ? applyOSPermissionGuideIfNeeded(name, result) : result;
  }

  // Check MCP tools (format: serverName__toolName).
  //
  // The parse is the SHARED one (U9 / C1) — the same function the browser
  // authorization layer classifies with. It used to be `split('__', 2)` here,
  // whose limit-2 TRUNCATION silently discarded everything after the second
  // separator: `abu-browser__execute_js__x` was gated as the unknown tool
  // `execute_js__x` (→ the weaker 'interactive' bucket) and then dispatched as
  // `execute_js`, so the door and the room disagreed about which tool this
  // was. A name that does not round-trip now falls through to the "Unknown
  // tool" fail-safe below — the same thing the builtin branch above already
  // does with a name it does not recognize, instead of the MCP branch's old
  // "any suffix is fine as long as the server is connected".
  const parsedName = parseNamespacedToolName(name);
  if (parsedName !== null) {
    const { serverName, toolName } = parsedName;
    // Recheck after an approval await: the user may have disabled the server.
    const disabledReason = disabledMcpToolReason(name);
    if (disabledReason) {
      recordBrowserBoundaryDenial(name, executionInput, toolContext);
      return disabledReason;
    }
    if (mcpManager.isConnected(serverName)) {
      const isBrowserTool = classifyBrowserTool(name) !== null;
      const startedAt = Date.now();
      let result: ToolResult;
      try {
        let uploads = approval.browserExecution?.approvedUploadFiles;
        if (files && uploads) {
          const captured: ApprovedUploadFile[] = [];
          for (const [index, file] of uploads.entries()) {
            const checkCapturedFile = async () => {
              const info = await files.stat(file.path);
              const mtime = info.mtime instanceof Date ? Math.floor(info.mtime.getTime()) : 0;
              if (!info.isFile || info.isSymlink || info.size !== file.size || mtime !== file.mtimeMs) {
                throw new FileOperationDenied('Error: upload file changed during operation');
              }
            };
            await checkCapturedFile();
            const bytes = await files.readFile(file.path);
            if (bytes.length !== file.size) throw new FileOperationDenied('Error: upload file changed during operation');
            await checkCapturedFile();
            captured.push(Object.freeze({ ...file, path: `memory:file-${index}`, base64: uint8ArrayToBase64(bytes) }));
          }
          await files.assertCurrent();
          uploads = captured;
        }
        result = await mcpManager.callTool(serverName, toolName, executionInput, {
          conversationId: toolContext?.conversationId,
          agentRunId: toolContext?.agentRunId,
          signal: toolContext?.abortSignal,
          ...(files ? { beforeDispatch: () => files.assertActive() } : {}),
          // Approval-time origin pin — rides `_meta`, never the tool schema, so
          // the model can neither read nor forge it. See `BrowserExecutionPin`.
          ...(approval.browserExecution?.expectedOrigin !== undefined
            ? { expectedOrigin: approval.browserExecution.expectedOrigin }
            : {}),
          ...(approval.browserExecution?.popupOrigin !== undefined
            ? { popupOrigin: approval.browserExecution.popupOrigin }
            : {}),
          ...(approval.browserExecution?.expectedFrameOrigins !== undefined
            ? { expectedFrameOrigins: approval.browserExecution.expectedFrameOrigins }
            : {}),
          // T5 — the approved file list. Absent for every tool but
          // `upload_file`, and its absence THERE is what makes the bridge
          // refuse rather than fall back to the model's own paths.
          ...(uploads !== undefined
            ? { approvedUploadFiles: uploads }
            : {}),
          ...(approval.browserExecution?.runMode === 'unattended'
            ? { unattended: true }
            : {}),
        });
      } catch (err) {
        if (isBrowserTool) {
          try {
            const message = err instanceof Error ? err.message : String(err);
            recordBrowserToolCallSignal(name, toolContext, executionInput, startedAt, `Error: ${message}`);
          } catch {
            // Observability must never change product behavior.
          }
        }
        throw err;
      }
      if (isBrowserTool) {
        try {
          recordBrowserToolCallSignal(name, toolContext, executionInput, startedAt, browserSignalToolResultToString(result));
        } catch {
          // Observability must never change product behavior.
        }
      }
      await files?.assertCurrent();
      if (toolName === 'get_downloads' && isBrowserTool) {
        const snapshot = getSettingsReader().getSnapshot();
        result = filterDownloadsByOrigin(
          result,
          snapshot.browserPermissionConfigV2,
        );
      }
      // The sibling leak (U9 / I1): `get_tabs` reports every tab's url and
      // title, including sites the user blocked. Same shell-side placement and
      // same fail-safe runMode default as the downloads filter above — and
      // deliberately AFTER the call, so the gate's own origin probe (which
      // calls mcpManager directly) still sees the unredacted truth.
      if ((toolName === 'get_tabs' || toolName === 'list_tabs') && isBrowserTool) {
        const snapshot = getSettingsReader().getSnapshot();
        result = filterTabsBySitePermissions(
          result,
          snapshot.browserPermissionConfigV2,
        );
      }
      // U6 / F2.4, the ATTENDED half of the login-expiry split. The action was
      // allowed and ran (a human is here, and they may well be signing in);
      // what changes is that the result now SAYS the session expired, so the
      // model asks the user to sign in instead of retrying into the wall.
      // Unattended never reaches this line — the gate refused above.
      if (isBrowserTool && approval.browserExecution?.loginRequired && typeof result === 'string') {
        result = `${result}\n\n${getI18n().commandConfirm.browserLoginRequiredHint}`;
      }
      await captureOutputs(result);
      return result;
    }
  }

  return unknownToolResult(name, toolContext);
  } finally {
    let completed = false;
    try {
      if (initialApproval) await releaseToolApproval(initialApproval);
      assertOutputCurrent();
      completed = true;
      await outputCapture?.commit();
    } finally {
      outputPlanning?.dispose();
      if (!completed) await outputCapture?.rollback();
    }
  }
  } catch (error) {
    if (error instanceof FileOperationDenied) return error.message;
    throw error;
  }
}

// ── OS Permission Error Detection ──
// The detection + guide logic lives in the pure, store-free `osPermissionGuide`
// module (re-exported here for existing importers) so the sidecar's local
// path can share it without dragging registry.ts → chatStore — see that
// module's doc. `FILE_TOOL_NAMES` there mirrors FILE_TOOL_PATH_MAP's keys; a
// registry.test.ts case asserts the two stay in sync.
export { applyOSPermissionGuideIfNeeded, FILE_TOOL_NAMES } from './osPermissionGuide';

// Re-export types for convenience
export type { ConfirmationInfo, DangerLevel };

// ── HMR: re-register builtin tools when this module is hot-reloaded ──
if (import.meta.hot) {
  import.meta.hot.accept(() => {
    // Module replaced — toolRegistry is now a fresh empty instance.
    // Re-register builtins so tools don't disappear during development.
    import('./builtins').then(({ registerBuiltinTools }) => {
      registerBuiltinTools();
      console.info('[HMR] Builtin tools re-registered');
    });
  });
}
