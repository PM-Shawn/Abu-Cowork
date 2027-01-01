/**
 * The tools that describe the run itself: its environment, its tools and which
 * of them can be loaded on demand. The desktop and the cloud worker share the
 * definitions here and each supplies the facts, so this module imports no
 * registry and no store.
 */
import type { ToolDefinition, ToolResult } from '../../../types';
import { TOOL_NAMES } from '../toolNames';
import { resolveDeferredToolSearch } from '../toolSearch';
import type { CapabilitySnapshot, CapabilitySource, UnavailableReason } from '../capabilitySnapshot';
import { getI18n, format } from '../../../i18n';
import { isWindows } from '../../../utils/platform';
import { adaptComputerToolForTier } from './computerToolText';

export const systemInfoSpec: Omit<ToolDefinition, 'execute'> = {
  name: TOOL_NAMES.GET_SYSTEM_INFO,
  description: 'Get system environment information (home directory, desktop, documents, downloads, and other paths). Use when you first need to locate files. Returns the platform type and absolute paths to common directories.',
  inputSchema: {
    type: 'object',
    properties: {},
    required: [],
  },
  isConcurrencySafe: true,
};

export function formatSystemInfo(lines: ReadonlyArray<readonly [label: string, value: string]>): string {
  return ['System Information:', ...lines.map(([label, value]) => `- ${label}: ${value}`)].join('\n');
}

/**
 * tool_search — lets the LLM discover and load deferred tools on demand.
 *
 * When tools are deferred (only name + description in system prompt),
 * the LLM calls this tool to get the full input schema before invoking them.
 * The agent runtime promotes schemas confirmed in the successful result. This
 * execute function may run in a different process, so it deliberately keeps no
 * conversation catalog or promotion state of its own.
 */
export function createToolSearchTool(getTools: () => ToolDefinition[]): ToolDefinition {
  return {
    name: TOOL_NAMES.TOOL_SEARCH,
    description: 'Search for and load deferred tools. When you need to use a deferred tool listed in the system prompt, call this tool first to get its full parameter definition, then you can invoke that tool directly in subsequent turns.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search keywords — can be a tool name or a description of the desired capability',
        },
        max_results: {
          type: 'number',
          description: 'Maximum number of results to return (default 5)',
        },
      },
      required: ['query'],
    },
    isConcurrencySafe: true,
    async execute(input, context): Promise<ToolResult> {
      const ts = getI18n().toolResult.toolSearch;
      const query = typeof input.query === 'string' ? input.query : '';

      // Fail closed without a conversation scope. Searching the global registry
      // would re-return already loaded or policy-blocked tools and let the model
      // escape the exposure selected by the host for this turn.
      const deferredNames = Array.isArray(context?.deferredToolNames)
        ? new Set(context.deferredToolNames.filter((name): name is string => typeof name === 'string'))
        : new Set<string>();
      const deferredTools = context?.conversationId
        ? getTools().filter(tool => deferredNames.has(tool.name))
        : [];
      const matched = resolveDeferredToolSearch(input, deferredTools);

      if (matched.length === 0) {
        return format(ts.noResults, { query });
      }

      // The computer tool is shown in the version of this turn's model tier,
      // the same one the loop sends directly.
      const shownTools = matched.map((tool) => adaptComputerToolForTier(tool, context?.computerUseTier, isWindows()));
      const results = shownTools.map(tool => {
        const schema = JSON.stringify(tool.inputSchema, null, 2);
        return `### ${tool.name}\n${tool.description}\n\n${ts.schemaLabel}\n\`\`\`json\n${schema}\n\`\`\``;
      });

      return format(ts.resultsFound, { count: String(matched.length), results: results.join('\n\n---\n\n') });
    },
  };
}

function formatSource(ts: ReturnType<typeof getI18n>['toolResult']['capabilitySnapshot'], source: CapabilitySource): string {
  return source.kind === 'builtin' ? ts.sourceBuiltin : format(ts.sourceMcp, { server: source.server });
}

function formatReason(ts: ReturnType<typeof getI18n>['toolResult']['capabilitySnapshot'], reason: UnavailableReason): string {
  switch (reason.kind) {
    case 'labs-gated':
      return format(ts.reasonLabsGated, { experimentId: reason.experimentId });
    case 'mcp-disabled':
      return format(ts.reasonMcpDisabled, { server: reason.server });
    case 'mcp-not-connected':
      return reason.error
        ? format(ts.reasonMcpError, { server: reason.server, error: reason.error })
        : format(ts.reasonMcpNotConnected, { server: reason.server, status: reason.status });
    case 'duplicate-browser-tool':
      return format(ts.reasonDuplicateBrowser, { server: reason.server });
    case 'policy-denied':
      return format(ts.reasonPolicyDenied, { reason: reason.reason ?? '' });
  }
}

/**
 * capability_snapshot — read-only inventory of the tools actually usable in
 * this session right now, and why any tool isn't (Labs gate, MCP connection
 * status, duplicate-browser filtering, enterprise policy). See
 * capabilitySnapshot.ts for how each judgment is derived from the real
 * gating logic. Modeled after Claude Code's `/context`.
 */
export function createCapabilitySnapshotTool(takeSnapshot: () => CapabilitySnapshot): ToolDefinition {
  return {
    name: TOOL_NAMES.CAPABILITY_SNAPSHOT,
    description: 'Report a read-only snapshot of which tools are actually usable in this session right now, and why any tool is unavailable (Labs experiment gate, MCP server connection status, duplicate-capability filtering, enterprise policy). Use when the user asks what you can do, why a tool seems missing, or wants a capability/permission overview.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
    isConcurrencySafe: true,
    async execute(): Promise<ToolResult> {
      const i18n = getI18n();
      const ts = i18n.toolResult.capabilitySnapshot;
      const snapshot = takeSnapshot();

      const active = snapshot.entries.filter((e) => e.unavailableReasons.length === 0);
      const unavailable = snapshot.entries.filter((e) => e.unavailableReasons.length > 0);

      const modeLabel = snapshot.permissionMode === 'autonomous'
        ? ts.permissionModeAutonomous
        : snapshot.permissionMode === 'smart'
          ? ts.permissionModeSmart
          : ts.permissionModeStandard;

      const header = format(ts.header, {
        mode: modeLabel,
        computerUse: snapshot.computerUseEnabled ? ts.computerUseOn : ts.computerUseOff,
        activeCount: String(active.length),
        unavailableCount: String(unavailable.length),
      });

      const activeLines = active.map((entry) => {
        let note = '';
        if (entry.policy.decision === 'confirm') {
          note += format(ts.notePolicyConfirm, { reason: entry.policy.reason ?? '' });
        }
        if (entry.concurrencySafety === 'input-dependent') {
          note += ts.noteConcurrencyInputDependent;
        }
        if (entry.name === TOOL_NAMES.COMPUTER && !snapshot.computerUseEnabled) {
          note += ts.noteComputerUseDisabled;
        }
        return format(ts.activeLine, {
          name: entry.name,
          source: formatSource(ts, entry.source),
          note,
        });
      });

      const unavailableLines = unavailable.map((entry) => format(ts.unavailableLine, {
        name: entry.name,
        source: formatSource(ts, entry.source),
        reasons: entry.unavailableReasons.map((r) => formatReason(ts, r)).join(i18n.toolResult.listSeparator),
      }));

      return [
        header,
        '',
        ts.activeSectionLabel,
        ...(activeLines.length > 0 ? activeLines : [ts.noneUnavailable]),
        '',
        ts.unavailableSectionLabel,
        ...(unavailableLines.length > 0 ? unavailableLines : [ts.noneUnavailable]),
      ].join('\n');
    },
  };
}
